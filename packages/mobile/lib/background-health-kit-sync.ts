import type { EventSubscription } from "expo";
import {
  addSampleUpdateListener,
  completeObserverUpdates,
  setObserverSyncInProgress,
  setupBackgroundObservers,
  takeAnchorSaveMetrics,
  teardownBackgroundObservers,
} from "../modules/health-kit";
import { AppleHealthAuthorizationService, AppleHealthSyncService } from "./apple-health-provider";
import {
  HEALTHKIT_BACKGROUND_SENTRY_SOURCE,
  isBackgroundHealthKitTransientNetworkError,
  isHealthKitDatabaseInaccessible,
  isTransientNetworkErrorMessage,
} from "./health-kit-errors";
import type { HealthKitManualSyncController } from "./health-kit-manual-sync";
import { BACKGROUND_HEALTH_KIT_TYPES } from "./health-kit-sync";
import type { HealthKitSyncStage, SyncTrpcClient } from "./health-kit-sync-types";
import { ManualHealthKitSyncInterruptedError } from "./health-kit-sync-types";
import { captureException, logger } from "./telemetry";

const TAG = HEALTHKIT_BACKGROUND_SENTRY_SOURCE;

interface SyncContext {
  onSyncComplete?: () => void | Promise<void>;
  manualController?: Pick<
    HealthKitManualSyncController,
    "assertAccountCurrent" | "runObserverAttempt"
  >;
  trpcClient: SyncTrpcClient;
  lifetime: AbortSignal;
  readonly pendingCatchUp: Set<string>;
}

let subscription: EventSubscription | null = null;
let currentSyncContext: SyncContext | undefined;
const pendingUpdates = new Map<string, string>();
let syncing: true | undefined;
let observerLifecycle: Promise<void> = Promise.resolve();
let observerSetupPending = 0;

function enqueueObserverLifecycle(operation: () => Promise<void> | void): Promise<void> {
  const next = observerLifecycle.then(operation, operation);
  observerLifecycle = next.then(
    () => undefined,
    (error: unknown) => {
      captureException(error, { source: TAG, operation: "observer-lifecycle" });
    },
  );
  return next;
}

type BackgroundHealthKitSyncStage =
  | HealthKitSyncStage
  | {
      operation: "postSyncCallback";
    };

function createStageTelemetry() {
  let active:
    | {
        stage: BackgroundHealthKitSyncStage;
        startedAt: number;
      }
    | undefined;

  function complete(outcome: "completed" | "deferred" | "failed"): void {
    if (!active) {
      return;
    }
    logger.info(TAG, "Sync stage completed", {
      ...active.stage,
      durationMs: performance.now() - active.startedAt,
      outcome,
    });
    active = undefined;
  }

  return {
    start(stage: BackgroundHealthKitSyncStage): void {
      complete("completed");
      active = {
        stage,
        startedAt: performance.now(),
      };
      logger.info(TAG, "Sync stage started", { ...stage });
    },
    complete,
  };
}
async function performHealthKitSync(
  trpcClient: SyncTrpcClient,
  typeIdentifiers: readonly string[],
  onTypeComplete: (typeIdentifier: string) => void,
  onSyncComplete?: () => void | Promise<void>,
  manualController?: Pick<
    HealthKitManualSyncController,
    "assertAccountCurrent" | "runObserverAttempt"
  >,
): Promise<boolean> {
  const startedAt = performance.now();
  const stageTelemetry = createStageTelemetry();
  logger.info(TAG, "Starting sync");
  let result: Awaited<ReturnType<AppleHealthSyncService["syncObserverChanges"]>>;
  try {
    const run = () =>
      new AppleHealthSyncService({ trpcClient }).syncObserverChanges({
        typeIdentifiers,
        onTypeComplete,
        onStage: stageTelemetry.start,
        assertCanContinue: manualController
          ? async () => manualController.assertAccountCurrent()
          : undefined,
      });
    result = manualController ? await manualController.runObserverAttempt(run) : await run();
  } catch (error) {
    stageTelemetry.complete("failed");
    const message = error instanceof Error ? error.message : String(error);
    // HealthKit encrypts data at rest while the device is locked. This is a
    // known transient condition (the next foreground event will succeed),
    // not an actionable error, so log it but don't send it to Sentry.
    if (isHealthKitDatabaseInaccessible(error)) {
      logger.info(TAG, "Device locked, skipping sync");
      return false;
    }
    if (error instanceof ManualHealthKitSyncInterruptedError) {
      logger.info(TAG, "Observer sync was interrupted; retaining catch-up work");
      return false;
    }
    if (isBackgroundHealthKitTransientNetworkError(error)) {
      logger.info(TAG, "Background HealthKit transport failed. Retrying on next delivery.");
    } else {
      logger.warn(TAG, `Sync failed: ${message}`);
    }
    captureException(error, { source: TAG });
    return false;
  }

  const authorizationPending = result.runningStepAuthorizationPending === true;
  if (authorizationPending) {
    stageTelemetry.complete("deferred");
  }

  try {
    if (
      onSyncComplete &&
      ((!authorizationPending && result.errors.length === 0) ||
        result.inserted > 0 ||
        result.deleted > 0)
    ) {
      stageTelemetry.start({ operation: "postSyncCallback" });
      await onSyncComplete();
      stageTelemetry.complete("completed");
    }
  } catch (error) {
    stageTelemetry.complete("failed");
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(TAG, `Sync completion callback failed: ${message}`);
    captureException(error, { source: TAG });
  }

  if (result.errors.length > 0) {
    const actionableErrors: string[] = [];
    for (const message of result.errors) {
      if (isTransientNetworkErrorMessage(message)) {
        captureException(message, { source: TAG });
      } else {
        actionableErrors.push(message);
      }
    }
    if (actionableErrors.length === 0) {
      stageTelemetry.complete("failed");
      logger.info(TAG, "Background HealthKit transport failed. Retrying on next delivery.");
      return false;
    }
    stageTelemetry.complete("failed");
    const error = new Error(
      `HealthKit observer sync completed with ${actionableErrors.length} error(s): ${actionableErrors.join("; ")}`,
    );
    logger.warn(TAG, error.message);
    captureException(error, {
      errorCount: actionableErrors.length,
      source: TAG,
    });
    return false;
  }

  if (authorizationPending) {
    logger.info(
      TAG,
      "Running step authorization not determined; deferring catch-up until the next delivery",
      {
        deleted: result.deleted,
        inserted: result.inserted,
      },
    );
    return false;
  }

  stageTelemetry.complete("completed");
  logger.info(
    TAG,
    `Sync complete: ${result.inserted} inserted, ${result.deleted} deleted, ${result.errors.length} errors`,
    {
      deleted: result.deleted,
      durationMs: performance.now() - startedAt,
      errorCount: result.errors.length,
      inserted: result.inserted,
    },
  );
  const anchorMetrics = takeAnchorSaveMetrics();
  logger.info(TAG, "Observer processing complete", {
    anonymous: true,
    durationMs: performance.now() - startedAt,
    ...anchorMetrics,
  });
  return true;
}

function acknowledgeObserverUpdates(updateIds: string[], succeeded: boolean): void {
  try {
    completeObserverUpdates(updateIds, succeeded);
  } catch (error) {
    captureException(error, {
      source: TAG,
      operation: "completeObserverUpdates",
      updateCount: updateIds.length,
    });
  }
}

async function drainSyncQueue(): Promise<void> {
  const context = currentSyncContext;
  if (syncing || !context) {
    return;
  }

  if (context.pendingCatchUp.size === 0 && pendingUpdates.size === 0) {
    return;
  }

  const updateIds = Array.from(pendingUpdates.keys());
  const unfinished = new Set([...context.pendingCatchUp, ...pendingUpdates.values()]);
  context.pendingCatchUp.clear();
  pendingUpdates.clear();

  syncing = true;
  setObserverSyncInProgress(true);
  let succeeded = false;
  try {
    succeeded = await performHealthKitSync(
      context.trpcClient,
      [...unfinished],
      (typeIdentifier) => unfinished.delete(typeIdentifier),
      context.onSyncComplete
        ? async () => {
            if (isCurrentContext(context)) {
              await context.onSyncComplete?.();
            }
          }
        : undefined,
      context.manualController,
    );
  } catch (error) {
    captureException(error, {
      source: TAG,
      operation: "drainSyncQueue",
    });
  } finally {
    if (isCurrentContext(context)) {
      if (!succeeded) {
        for (const typeIdentifier of unfinished) context.pendingCatchUp.add(typeIdentifier);
      }
      if (updateIds.length > 0) acknowledgeObserverUpdates(updateIds, succeeded);
    }
    syncing = undefined;
    setObserverSyncInProgress(
      Boolean(currentSyncContext?.pendingCatchUp.size) || pendingUpdates.size > 0,
    );
  }

  if (succeeded || pendingUpdates.size > 0 || !isCurrentContext(context)) await drainSyncQueue();
}

/**
 * Initialize background HealthKit sync.
 * Sets up observer queries that fire when new health samples arrive,
 * then serializes syncs of the last 24 hours of data to the server.
 *
 * Call this once after authentication is established.
 */
export async function initBackgroundHealthKitSync(
  trpcClient: SyncTrpcClient,
  onSyncComplete?: () => void | Promise<void>,
  manualController?: Pick<
    HealthKitManualSyncController,
    "assertAccountCurrent" | "runObserverAttempt"
  >,
  lifetime: AbortSignal = new AbortController().signal,
) {
  const authorizationState = await new AppleHealthAuthorizationService().resolve();
  if (lifetime.aborted) return;
  if (!authorizationState.canAttemptSync()) {
    logger.info(TAG, "HealthKit not available, skipping init");
    return;
  }

  // Clean up any existing listener
  if (currentSyncContext || subscription) {
    logger.info(TAG, "Removing previous listener before re-init");
    teardownBackgroundHealthKitSync();
  }

  const context: SyncContext = {
    trpcClient,
    onSyncComplete,
    manualController,
    lifetime,
    pendingCatchUp: new Set(),
  };
  currentSyncContext = context;

  // Listen before registering native observers so an immediate HealthKit
  // delivery can never race ahead of the JavaScript callback.
  subscription = addSampleUpdateListener((event) => {
    if (!isCurrentContext(context)) {
      return;
    }
    logger.info(TAG, "Sample update event received, queueing type-scoped sync", {
      typeIdentifier: event.typeIdentifier,
    });
    pendingUpdates.set(event.updateId, event.typeIdentifier);
    setObserverSyncInProgress(true);
    void drainSyncQueue();
  });

  try {
    observerSetupPending++;
    await enqueueObserverLifecycle(async () => {
      try {
        if (!isCurrentContext(context)) return;
        await setupBackgroundObservers();
      } finally {
        observerSetupPending--;
      }
    });
  } catch (error) {
    captureException(error, {
      source: TAG,
      operation: "setupBackgroundObservers",
    });
    teardownContext(context);
    throw error;
  }
  if (!isCurrentContext(context)) return;
  logger.info(TAG, "Background observers registered");
  for (const typeIdentifier of BACKGROUND_HEALTH_KIT_TYPES) {
    context.pendingCatchUp.add(typeIdentifier);
  }
  void drainSyncQueue();

  logger.info(TAG, "Init complete, listening for HealthKit updates");
}

/** Clean up background sync listeners and observers. */
export function teardownBackgroundHealthKitSync(owner?: SyncContext["manualController"]) {
  const context = currentSyncContext;
  if (owner && context?.manualController !== owner) return;
  teardownContext(context);
}

function isCurrentContext(context: SyncContext): boolean {
  return currentSyncContext === context && !context.lifetime.aborted;
}

function teardownContext(context: SyncContext | undefined) {
  if (context && currentSyncContext !== context) return;
  if (context) currentSyncContext = undefined;
  if (subscription) {
    logger.info(TAG, "Tearing down: removing listener");
    subscription.remove();
    subscription = null;
  }
  pendingUpdates.clear();
  const tearDown = () => {
    try {
      teardownBackgroundObservers();
    } catch (error) {
      captureException(error, { source: TAG, operation: "teardownBackgroundObservers" });
    }
  };
  tearDown();
  if (observerSetupPending > 0) void enqueueObserverLifecycle(tearDown);
}
