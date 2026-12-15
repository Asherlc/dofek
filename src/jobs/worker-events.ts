import { CatalogueSearchError } from "@dofek/climbing-catalogue";
import { Job, UnrecoverableError, type Worker } from "bullmq";
import { ANALYTICS_REFRESH_ABORTED_MESSAGE } from "../analytics-worker.ts";
import type { createDatabaseFromEnv } from "../db/index.ts";
import { markProviderDataDeletionFailed } from "../db/provider-data-deletion.ts";
import { captureException } from "../lib/error-reporting.ts";
import { shouldReportProviderError } from "../lib/provider-error-reporting.ts";
import {
  isRetryingOpenBetaTransportFailure,
  isRetryingZeppHttp500ServiceUnavailableError,
} from "../lib/provider-transport-error.ts";
import { logger } from "../logger.ts";
import { WHOOP_ALARM_QUEUE } from "./enqueue-whoop-alarm.ts";
import { isImportValidationError } from "./import-validation-error.ts";
import { WhoopAlarmNetworkFailure } from "./process-whoop-alarm-job.ts";
import {
  ACCOUNT_ERASURE_QUEUE,
  ACTIVITY_DELETE_ANALYTICS_QUEUE,
  type ActivityAnalyticsJobData,
  FIT_FILE_IMPORT_QUEUE,
  IMPORT_QUEUE,
  POST_SYNC_QUEUE,
  type ProviderDataDeletionJobData,
  SYNC_QUEUE,
  SYNC_QUEUE_PREFIX,
} from "./queues.ts";

const ACTIVITY_ANALYTICS_JOB_TYPES = [
  "activity-delete-analytics-refresh",
  "activity-restore-analytics-refresh",
  "activity-recompute-analytics-refresh",
  "provider-delete-analytics-refresh",
] as const satisfies readonly ActivityAnalyticsJobData["type"][];
const ACTIVITY_ANALYTICS_ABORT_HEADER = `Error: ${ANALYTICS_REFRESH_ABORTED_MESSAGE}\n`;
const ACTIVITY_ANALYTICS_FOLLOW_UP_SIGNAL = "Activity analytics follow-up queue outcome";

type ActivityAnalyticsOutcome =
  | "aborted_retrying"
  | "aborted_terminal"
  | "terminal_after_abort"
  | "queue_completed";

function hasActivityAnalyticsAbortHistory(job: Job): boolean {
  return (
    job.stacktrace?.some((trace) => trace.startsWith(ACTIVITY_ANALYTICS_ABORT_HEADER)) ?? false
  );
}

export function attachWorkerEvents(
  allWorkers: Worker[],
  db: ReturnType<typeof createDatabaseFromEnv>,
  providerDataDeletionWorker: Worker<ProviderDataDeletionJobData>,
) {
  async function persistProviderDataDeletionFailure(
    job: Job<ProviderDataDeletionJobData>,
    failure: Error,
  ): Promise<void> {
    try {
      await markProviderDataDeletionFailed(
        db,
        job.data.eventId,
        failure.message || "Provider data deletion failed",
      );
    } catch (error: unknown) {
      captureException(error, {
        tags: { providerDataDeletionStep: "persistFailure" },
        extra: { eventId: job.data.eventId },
      });
      logger.error(
        `[provider-data-deletion] Failed to persist terminal failure for ${job.data.eventId}: ${String(error)}`,
      );
    }
  }

  providerDataDeletionWorker.on("failed", (job, error) => {
    if (!job) return;
    if (error instanceof UnrecoverableError) {
      void persistProviderDataDeletionFailure(job, error);
      return;
    }
    const configuredAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < configuredAttempts) return;

    void job
      .retry("failed", { resetAttemptsMade: true, resetAttemptsStarted: true })
      .catch(async (redriveError: unknown) => {
        captureException(redriveError, {
          tags: { providerDataDeletionStep: "redrive" },
          extra: { eventId: job.data.eventId },
        });
        logger.error(
          `[provider-data-deletion] Failed to redrive terminal job ${job.data.eventId}: ${String(redriveError)}`,
        );
        await persistProviderDataDeletionFailure(job, error);
      });
  });
  function reportActivityAnalyticsFollowUp(job: Job, outcome: ActivityAnalyticsOutcome): void {
    const jobType = ACTIVITY_ANALYTICS_JOB_TYPES.find((type) => type === job.name) ?? "unknown";
    const signal = `[worker] Activity analytics follow-up: type=${jobType} outcome=${outcome}`;
    if (outcome === "queue_completed") {
      logger.info(signal);
      return;
    }
    captureException(new Error(ACTIVITY_ANALYTICS_FOLLOW_UP_SIGNAL), {
      tags: {
        bullmqEvent: "failed",
        queue: ACTIVITY_DELETE_ANALYTICS_QUEUE,
        jobType,
        outcome,
      },
    });
    logger.warn(signal);
  }

  function reportAccountErasureWorkerEvent(
    event: "error" | "failed" | "lockRenewalFailed" | "stalled",
    message: string,
  ): void {
    captureException(new Error(message), {
      tags: {
        bullmqEvent: event,
        queue: ACCOUNT_ERASURE_QUEUE,
      },
    });
    logger.error(`[worker] ${message}`);
  }

  for (const worker of allWorkers) {
    if (worker.name === ACTIVITY_DELETE_ANALYTICS_QUEUE) {
      // BullMQ reconstructs each failed attempt's Error as `Error: <message>\n` at the head of
      // job.stacktrace, and sets finishedOn only for terminal (non-retried) failures.
      worker.on("completed", (job) => {
        if (!hasActivityAnalyticsAbortHistory(job)) return;
        reportActivityAnalyticsFollowUp(job, "queue_completed");
      });
    }

    worker.on("failed", (job, err) => {
      if (worker.name === ACCOUNT_ERASURE_QUEUE) {
        reportAccountErasureWorkerEvent("failed", "Account erasure job failed");
        return;
      }
      if (worker.name === ACTIVITY_DELETE_ANALYTICS_QUEUE && job) {
        if (err.message === ANALYTICS_REFRESH_ABORTED_MESSAGE) {
          reportActivityAnalyticsFollowUp(
            job,
            job.finishedOn ? "aborted_terminal" : "aborted_retrying",
          );
          return;
        }
        if (job.finishedOn && hasActivityAnalyticsAbortHistory(job)) {
          reportActivityAnalyticsFollowUp(job, "terminal_after_abort");
          return;
        }
      }
      // FIT file import batch children fail as UnrecoverableError — that's expected
      // for invalid files. Suppress per-file capture to avoid flooding Sentry and
      // rely on the batch/parent job to report grouped error causes once.
      const isFitBatchChildFailure =
        worker.name === FIT_FILE_IMPORT_QUEUE &&
        job?.parentKey &&
        err instanceof UnrecoverableError;
      const isImportValidationFailure =
        worker.name === IMPORT_QUEUE && isImportValidationError(err);
      const isZeppRetry =
        job !== undefined &&
        isRetryingZeppHttp500ServiceUnavailableError(err, job.attemptsMade, job.opts.attempts);
      const isOpenBetaRetry =
        job !== undefined &&
        isRetryingOpenBetaTransportFailure(err, job.attemptsMade, job.opts.attempts);
      // The catalogue service owns reporting for provider search errors.
      const isCatalogueSearchFailure =
        worker.name === POST_SYNC_QUEUE &&
        job?.name === "climbing-catalogue" &&
        (err instanceof CatalogueSearchError ||
          (err instanceof UnrecoverableError && err.cause instanceof CatalogueSearchError));
      const isCatalogueRetry =
        isCatalogueSearchFailure &&
        !(err instanceof UnrecoverableError) &&
        job.attemptsMade < (job.opts.attempts ?? 1);
      // Provider sync queues already record exhausted operational failures as
      // metrics and user-facing status; only unexpected failures need an alert.
      const isSyncQueue =
        worker.name === SYNC_QUEUE || worker.name.startsWith(`${SYNC_QUEUE_PREFIX}-`);
      const isKnownSyncProviderFailure = isSyncQueue && !shouldReportProviderError(err);
      if (worker.name === WHOOP_ALARM_QUEUE && err instanceof WhoopAlarmNetworkFailure) {
        return;
      }
      if (
        !isFitBatchChildFailure &&
        !isImportValidationFailure &&
        !isZeppRetry &&
        !isOpenBetaRetry &&
        !isCatalogueSearchFailure &&
        !isKnownSyncProviderFailure
      ) {
        captureException(err);
      }
      if (isZeppRetry || isOpenBetaRetry || isCatalogueRetry) {
        logger.warn(`[worker] Job retrying after provider service unavailable: ${err.message}`);
      } else {
        logger.error(`[worker] Job failed: ${err.message}`);
      }
      // BullMQ removes terminal jobs before emitting `failed` when requested.
      const removedOnFailure =
        job?.opts.removeOnFail === true &&
        (err instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1));
      if (job?.id && !removedOnFailure) {
        const message = `BullMQ job failed: queue=${worker.name} jobId=${job.id} cause=${err.message}`;
        void Job.addJobLog(worker, job.id, `[error] ${message}`, 100).catch((logError: unknown) => {
          captureException(logError, {
            tags: { bullmqEvent: "failed", queue: worker.name },
            extra: { jobId: job.id, operation: "addJobLog" },
          });
          logger.error(
            `[worker] Failed to append failed job log: queue=${worker.name} jobId=${job.id}: ${String(logError)}`,
          );
        });
      }
    });

    worker.on("stalled", (jobId, previousState) => {
      if (worker.name === ACCOUNT_ERASURE_QUEUE) {
        reportAccountErasureWorkerEvent("stalled", "Account erasure BullMQ job stalled");
        return;
      }
      const message = `BullMQ job stalled: queue=${worker.name} jobId=${jobId} previousState=${previousState}`;
      const error = new Error(message);
      captureException(error, {
        tags: { bullmqEvent: "stalled", queue: worker.name },
      });
      logger.error(`[worker] ${message}`);
      void Job.addJobLog(worker, jobId, `[error] ${message}`, 100).catch((logError: unknown) => {
        captureException(logError);
        logger.error(`[worker] Failed to append stalled job log: ${String(logError)}`);
      });
    });

    worker.on("lockRenewalFailed", (jobIds) => {
      if (worker.name === ACCOUNT_ERASURE_QUEUE) {
        reportAccountErasureWorkerEvent(
          "lockRenewalFailed",
          "Account erasure BullMQ lock renewal failed",
        );
        return;
      }
      const message = `BullMQ lock renewal failed: queue=${worker.name} jobIds=${jobIds.join(",")}`;
      const error = new Error(message);
      captureException(error, {
        tags: { bullmqEvent: "lockRenewalFailed", queue: worker.name },
        extra: { jobIds },
      });
      logger.error(`[worker] ${message}`);
      for (const jobId of jobIds) {
        void Job.addJobLog(worker, jobId, `[error] ${message}`, 100).catch((logError: unknown) => {
          captureException(logError, {
            tags: { bullmqEvent: "lockRenewalFailed", queue: worker.name },
            extra: { jobId, operation: "addJobLog" },
          });
          logger.error(
            `[worker] Failed to append lock renewal failure job log: queue=${worker.name} jobId=${jobId}: ${String(logError)}`,
          );
        });
      }
    });

    worker.on("error", (err) => {
      if (worker.name === ACCOUNT_ERASURE_QUEUE) {
        reportAccountErasureWorkerEvent("error", "Account erasure worker error");
        return;
      }
      captureException(err);
      logger.error(`[worker] Worker error: ${err.message}`);
    });
  }
}
