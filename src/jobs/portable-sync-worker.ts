import { createServer } from "node:http";
import { createDatabaseFromEnv } from "../db/index.ts";
import { startInstrumentation } from "../instrumentation.ts";
import { captureException } from "../lib/error-reporting.ts";
import { initProductionSentry } from "../lib/sentry.ts";
import { logger } from "../logger.ts";
import { getEnabledSyncProviders } from "../providers/index.ts";
import { prepareProviderWorker } from "./account-erasure-startup.ts";
import { createAccountErasureWorkLockPoolFromEnv } from "./account-erasure-work-guard.ts";
import { runPortableSyncQueues } from "./portable-sync-queues.ts";
import { createPortableSyncSlot } from "./portable-sync-slot.ts";
import {
  getConfiguredProviderIds,
  getProviderQueueConfig,
  parseSyncWorkerProviders,
} from "./provider-queue-config.ts";
import { createProviderSyncProcessor } from "./provider-sync-processor.ts";
import { closeAllQueueResources, getRedisConnection, getSharedRedisConnection } from "./queues.ts";

function eligibleProviderIds(allowed: string[]): string[] {
  const configuredQueues = new Set(getConfiguredProviderIds());
  const enabled = new Set(getEnabledSyncProviders().map(({ id }) => id));
  const unsupported = allowed.filter((id) => !configuredQueues.has(id) || !enabled.has(id));
  if (unsupported.length) {
    throw new Error(`SYNC_WORKER_PROVIDERS includes unavailable queues: ${unsupported.join(", ")}`);
  }
  const limited = allowed.filter((id) => getProviderQueueConfig(id).limiter !== undefined);
  if (limited.length) {
    throw new Error(`SYNC_WORKER_PROVIDERS includes rate-limited queues: ${limited.join(", ")}`);
  }
  return allowed;
}

const allowed = [...parseSyncWorkerProviders(process.env.SYNC_WORKER_PROVIDERS)];
if (allowed.length === 0) throw new Error("SYNC_WORKER_PROVIDERS is required");
if (!process.env.REDIS_URL) throw new Error("REDIS_URL is required");

const sdk = startInstrumentation(process.env, { shutdownOnSignal: false, exportPostHog: false });
initProductionSentry(process.env.SENTRY_DSN || process.env.SENTRY_DSN_unencrypted, {
  exitOnUncaughtException: true,
});
const db = createDatabaseFromEnv();
const workLockPool = createAccountErasureWorkLockPoolFromEnv();
const shutdown = new AbortController();
const readiness = createServer((_request, response) => {
  response.writeHead(shutdown.signal.aborted ? 503 : 200).end();
});
let readinessClosing: Promise<void> | undefined;
const closeReadiness = () => {
  readinessClosing ??= new Promise<void>((resolve, reject) => {
    readiness.close((error?: NodeJS.ErrnoException) => {
      if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
      else resolve();
    });
  });
  return readinessClosing;
};
const stop = () => {
  // Stop serving immediately. Final cleanup awaits this same close promise.
  void closeReadiness().catch(() => undefined);
  shutdown.abort();
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);

let failure: { error: unknown } | undefined;
try {
  await prepareProviderWorker(db);
  const providerIds = eligibleProviderIds(allowed);
  logger.info(`[portable-sync-worker] Eligible queues: ${providerIds.join(", ")}`);
  await runPortableSyncQueues({
    providerIds,
    connection: getRedisConnection(),
    processor: createProviderSyncProcessor(db, workLockPool),
    signal: shutdown.signal,
    slot: createPortableSyncSlot(await getSharedRedisConnection().client),
    onReady: () => readiness.listen(3002, "::"),
  });
} catch (error) {
  failure = { error };
}

const closeResource = async (phase: string, close: () => unknown) => {
  try {
    await close();
  } catch (error) {
    if (failure) {
      try {
        captureException(error, { tags: { source: "portable-sync-worker", phase } });
      } catch {
        // Redis errors can carry command arguments and server-provided text.
        logger.error("[portable-sync-worker] Failed to report cleanup error", { phase });
      }
    } else {
      failure = { error };
    }
  }
};

await Promise.all([
  closeResource("close-readiness", closeReadiness),
  closeResource("close-queue-connections", closeAllQueueResources),
  closeResource("close-work-lock-pool", () => workLockPool.close()),
  closeResource("close-database", () => db.$client.end()),
]);
await closeResource("shutdown-telemetry", () => sdk?.shutdown());
if (failure) throw failure.error;
