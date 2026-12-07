import { withAccountErasureUserWriteFence } from "../db/account-erasure.ts";
import { loadUserHomeTimezone } from "../db/home-timezone.ts";
import { runWithProviderUserIngestContext } from "../db/provider-ingest-context.ts";
import { logSync } from "../db/sync-log.ts";
import { ensureProvider, loadTokens } from "../db/tokens.ts";
import { invalidateAllUserQueries } from "../lib/cache.ts";
import { providerRequiresStoredTokens } from "../lib/custom-auth-providers.ts";
import { captureException } from "../lib/error-reporting.ts";
import { shouldReportProviderError } from "../lib/provider-error-reporting.ts";
import { isMetricsOnlyUpstreamHttpFailure } from "../lib/upstream-http-metrics.ts";
import { logger } from "../logger.ts";
import { ProviderAccessDeniedError } from "../providers/auth-errors.ts";
import { isPushProvider, isWebhookProvider, type SyncProvider } from "../providers/types.ts";
import { syncDuration, syncOperationsTotal, syncRecordsTotal } from "../sync-metrics.ts";
import { accountErasureAllowsQueuedUserWork } from "./account-erasure-work-guard.ts";
import { scheduleDelayedSyncJob } from "./enqueue-sync-job.ts";
import {
  providerCooldownLabel,
  providerRateLimitCooldownStore,
} from "./provider-rate-limit-cooldown.ts";
import type { SyncJobContext } from "./sync-job-context.ts";
import { SyncProcessingOperation } from "./sync-processing-operation.ts";
import {
  firstAuthFailureReason,
  handleSyncProviderFailure,
  providerSyncDeferralErrors,
  providerSyncFailureEvent,
  recordProviderSyncFailures,
  reportSyncResultErrors,
  throwRetryableSyncResultError,
} from "./sync-provider-failure.ts";

/** Executes a provider attempt; false stops the shared job after its write guard closes. */
export async function executeSyncProvider(
  context: SyncJobContext,
  provider: SyncProvider,
): Promise<boolean> {
  const { job, db, signal } = context;
  const { since, until } = context.syncWindow;
  signal?.throwIfAborted();
  context.providerStatus[provider.id] = { status: "running" };
  await job.updateProgress({
    providers: context.providerStatus,
    percentage: context.percentage(0),
  });

  const requiresTokens = providerRequiresStoredTokens(provider);
  if (requiresTokens) {
    const tokens = await loadTokens(db, provider.id, job.data.userId);
    if (!tokens) {
      logger.info(`[worker] Skipping ${provider.name}: not connected`);
      context.completedCount++;
      context.providerStatus[provider.id] = { status: "done", message: "Skipped — not connected" };
      await job.updateProgress({
        providers: context.providerStatus,
        percentage: context.percentage(0),
      });
      return true;
    }
  }

  await ensureProvider(db, provider.id, provider.name, undefined, job.data.userId);

  const activeCooldown = await providerRateLimitCooldownStore.getActive(
    provider.id,
    job.data.userId,
  );
  if (activeCooldown) {
    const retryAt = await withAccountErasureUserWriteFence(db, job.data.userId, async () => {
      signal?.throwIfAborted();
      const scheduledRetryAt = await scheduleDelayedSyncJob(
        {
          ...job.data,
          providerId: provider.id,
          sinceIso: since.toISOString(),
          untilIso: until.toISOString(),
        },
        activeCooldown,
      );
      signal?.throwIfAborted();
      return scheduledRetryAt;
    });
    signal?.throwIfAborted();
    context.completedCount++;
    context.providerStatus[provider.id] = {
      status: "running",
      message: `${providerCooldownLabel(activeCooldown)}; retry scheduled for ${retryAt}`,
    };
    await job.updateProgress({
      providers: context.providerStatus,
      percentage: context.percentage(0),
    });
    logger.info(`[worker] ${provider.name} sync deferred until ${retryAt}`);
    return true;
  }

  const processingOperation = await SyncProcessingOperation.start(job, db, provider);
  const syncStart = Date.now();
  let attemptStartedAt: number | undefined;

  try {
    if (!(await accountErasureAllowsQueuedUserWork(db, job.data.userId, `${provider.name} sync`))) {
      return false;
    }
    attemptStartedAt = performance.now();
    logger.info(`[worker] Starting ${provider.name}...`);
    const homeTimezone = await loadUserHomeTimezone(db, job.data.userId);
    const result = await runWithProviderUserIngestContext(
      job.data.userId,
      { homeTimezone },
      async () => {
        const event = job.data.webhookEvent;
        if (event && isPushProvider(provider)) {
          return provider.syncWebhookEvent(db, event, {
            userId: job.data.userId,
            signal,
            metricStreamPublisher: processingOperation.metricStreamPublisher,
          });
        }
        if (event && isWebhookProvider(provider) && provider.syncWebhookEvent) {
          try {
            return await provider.syncWebhookEvent(db, event, {
              userId: job.data.userId,
              metricStreamPublisher: processingOperation.metricStreamPublisher,
            });
          } catch (error) {
            if (providerSyncDeferralErrors(error).length > 0) throw error;
            recordProviderSyncFailures(provider.id, job.data.origin ?? "unknown", [error]);
            if (shouldReportProviderError(error)) {
              captureException(error, {
                tags: { provider: provider.id, webhookPhase: "targeted-sync" },
              });
            }
            logger.warn(
              `[worker] ${provider.name} targeted webhook sync failed; running full sync: ${error}`,
            );
          }
        }
        return provider.sync(
          context.createRun(provider, processingOperation.metricStreamPublisher),
        );
      },
    );
    // The provider returned its terminal HTTP outcomes. Record them before writes can fail.
    for (const error of result.errors) isMetricsOnlyUpstreamHttpFailure(error.cause);
    if (result.recordsSynced > 0) {
      if (
        !(await accountErasureAllowsQueuedUserWork(db, job.data.userId, "sync cache invalidation"))
      ) {
        return false;
      }
      await invalidateAllUserQueries(job.data.userId);
    }
    if (result.continued) {
      reportSyncResultErrors(provider, result.errors);
      recordProviderSyncFailures(
        provider.id,
        job.data.origin ?? "unknown",
        result.errors.map((error) => error.cause ?? error.message),
      );
      context.syncRunContinued = true;
      context.providerStatus[provider.id] = {
        status: "running",
        message: `${result.recordsSynced} synced so far`,
      };
      await job.updateProgress({
        providers: context.providerStatus,
        percentage: context.percentage(50),
      });
      return true;
    }
    throwRetryableSyncResultError(result.errors);
    if (isPushProvider(provider) && job.data.webhookEvent && result.errors.length > 0) {
      const failure = result.errors[0];
      throw failure?.cause ?? new Error(result.errors.map((error) => error.message).join("; "));
    }
    const authFailureReason = firstAuthFailureReason(result.errors);
    const firstError = result.errors[0];
    const failureEvent = providerSyncFailureEvent(
      provider.name,
      authFailureReason,
      provider.pushOnly,
      firstError?.cause instanceof ProviderAccessDeniedError
        ? firstError.cause
        : firstError?.message,
    );
    context.completedCount++;
    const hasErrors = result.errors.length > 0;
    await processingOperation.recordOutputs(result.recordsSynced);
    const parts = [`${result.recordsSynced} synced`];
    if (hasErrors) parts.push(`${result.errors.length} errors`);

    context.providerStatus[provider.id] = {
      status: hasErrors ? "error" : "done",
      message: parts.join(", "),
    };
    await job.updateProgress({
      providers: context.providerStatus,
      percentage: context.percentage(0),
    });

    reportSyncResultErrors(provider, result.errors);

    await processingOperation.finish(hasErrors ? failureEvent : undefined);

    const durationMs = Date.now() - syncStart;
    await logSync(db, {
      providerId: provider.id,
      dataType: "sync",
      status: hasErrors ? "error" : "success",
      recordCount: result.recordsSynced,
      errorMessage: hasErrors ? result.errors.map((e) => e.message).join("; ") : undefined,
      errorCauses: hasErrors
        ? result.errors.map((error) => error.cause ?? new Error(error.message))
        : undefined,
      authFailureReason,
      durationMs,
      userId: job.data.userId,
      origin: job.data.origin ?? "unknown",
    });

    const status = hasErrors ? "error" : "success";
    syncRecordsTotal.add(result.recordsSynced, {
      provider: provider.id,
      data_type: "sync",
      status,
    });
    syncOperationsTotal.add(1, { provider: provider.id, data_type: "sync", status });
    syncDuration.record(durationMs, { provider: provider.id, data_type: "sync" });
    if (hasErrors) {
      recordProviderSyncFailures(
        provider.id,
        job.data.origin ?? "unknown",
        result.errors.map((error) => error.cause ?? error.message),
      );
    }
  } catch (err: unknown) {
    await handleSyncProviderFailure(context, provider, processingOperation, syncStart, err);
    // Push data cannot be recovered through polling; retain its original job for retry.
    // Rate-limit handling already schedules a durable replacement carrying that event.
    if (
      isPushProvider(provider) &&
      job.data.webhookEvent &&
      providerSyncDeferralErrors(err).length === 0
    ) {
      throw err;
    }
  } finally {
    if (attemptStartedAt !== undefined) {
      logger.info("provider.sync_attempt", {
        provider: provider.id,
        duration_ms: Math.round(performance.now() - attemptStartedAt),
      });
    }
  }
  return true;
}
