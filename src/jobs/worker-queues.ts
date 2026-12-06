import { Job, UnrecoverableError, Worker } from "bullmq";
import { createActivityImageJobDependencies } from "../activity-images/acquire.ts";
import { isRetryableCatalogueSearchError } from "../climbing-catalogue.ts";
import { loadActivityImageWork } from "../db/activity-images.ts";
import type { createClickHouseClientFromEnv } from "../db/clickhouse.ts";
import type { createDatabaseFromEnv } from "../db/index.ts";
import { runWithProviderUserIngestContext } from "../db/provider-ingest-context.ts";
import type { createRefitSensorStore } from "../db/refit-sensor-store.ts";
import type { createImportUploadStorageFromEnv } from "../file-upload-storage.ts";
import { queryCache } from "../lib/cache.ts";
import { jobContext, logger } from "../logger.ts";
import type { createAccountErasureRuntime } from "./account-erasure-runtime.ts";
import {
  accountErasureAllowsQueuedUserWork,
  type createAccountErasureWorkLockPoolFromEnv,
  runQueuedUserWorkUnlessAccountErasing,
} from "./account-erasure-work-guard.ts";
import { createAccountErasureWorker } from "./account-erasure-worker.ts";
import { WHOOP_ALARM_QUEUE } from "./enqueue-whoop-alarm.ts";
import { createPortableSyncSlot, yieldSyncToPortableWorker } from "./portable-sync-slot.ts";
import { processActivityDeleteAnalyticsJob } from "./process-activity-delete-analytics-job.ts";
import {
  loadActivityImageBackfillProvider,
  processActivityImageBackfillJob,
} from "./process-activity-image-backfill-job.ts";
import { processActivityImageJob } from "./process-activity-image-job.ts";
import { processExportJob } from "./process-export-job.ts";
import { processFileUploadImportJob } from "./process-file-upload-import-job.ts";
import { processFitFileImportBatchJob } from "./process-fit-file-import-batch-job.ts";
import { processFitFileImportJob } from "./process-fit-file-import-job.ts";
import {
  type GhostRouteLabelsJobConfig,
  processGhostRouteClimbsJob,
  processGhostRouteLabelsJob,
} from "./process-ghost-route-labels-job.ts";
import { processPostSyncJob } from "./process-post-sync-job.ts";
import { processProviderDataDeletionJob } from "./process-provider-data-deletion-job.ts";
import { processScheduledSyncJob } from "./process-scheduled-sync-job.ts";
import { processSyncJob } from "./process-sync-job.ts";
import {
  isWhoopAlarmNetworkFailure,
  processWhoopAlarmJob,
  recordWhoopAlarmNetworkFailure,
  type WhoopAlarmJobData,
  type WhoopAlarmJobResult,
  WhoopAlarmNetworkFailure,
} from "./process-whoop-alarm-job.ts";
import { processZipEntryExtractJob } from "./process-zip-entry-extract-job.ts";
import { createProviderDataDeletionDependencies } from "./provider-data-deletion-dependencies.ts";
import {
  getConfiguredProviderIds,
  getProviderQueueConfig,
  parseSyncWorkerProviders,
} from "./provider-queue-config.ts";
import { createProviderSyncProcessor } from "./provider-sync-processor.ts";
import {
  ACTIVITY_DELETE_ANALYTICS_QUEUE,
  ACTIVITY_IMAGE_QUEUE,
  type ActivityAnalyticsJobData,
  type ActivityImageJobData,
  DAILY_SCHEDULED_SYNC_QUEUE,
  EXPORT_QUEUE,
  type ExportJobData,
  FIT_FILE_IMPORT_BATCH_QUEUE,
  FIT_FILE_IMPORT_QUEUE,
  type FitFileImportBatchJobData,
  type FitFileImportJobData,
  type getRedisConnection,
  getSharedRedisConnection,
  IMPORT_QUEUE,
  type ImportJobData,
  POST_SYNC_QUEUE,
  type PostSyncJobData,
  PROVIDER_DATA_DELETION_QUEUE,
  type ProviderDataDeletionJobData,
  providerDataDeletionJobDataSchema,
  providerSyncQueueName,
  SCHEDULED_SYNC_QUEUE,
  type ScheduledSyncJobData,
  SYNC_QUEUE,
  type SyncJobData,
  ZIP_ENTRY_EXTRACT_QUEUE,
  type ZipEntryExtractJobData,
} from "./queues.ts";

export function createWorkerQueues({
  db,
  connection,
  accountErasureWorkLockPool,
  getImportUploadStorage,
  getClickHouseClient,
  getRefitSensorStore,
  refreshPostSyncBodyMeasurements,
  accountErasureLeaseOwner,
  accountErasureRuntime,
  ghostRouteLabelsConfig,
}: {
  db: ReturnType<typeof createDatabaseFromEnv>;
  connection: ReturnType<typeof getRedisConnection>;
  accountErasureWorkLockPool: ReturnType<typeof createAccountErasureWorkLockPoolFromEnv>;
  getImportUploadStorage: () => ReturnType<typeof createImportUploadStorageFromEnv>;
  getClickHouseClient: () => ReturnType<typeof createClickHouseClientFromEnv>;
  getRefitSensorStore: () => ReturnType<typeof createRefitSensorStore>;
  refreshPostSyncBodyMeasurements: () => Promise<void>;
  accountErasureLeaseOwner: string;
  accountErasureRuntime: Awaited<ReturnType<typeof createAccountErasureRuntime>>;
  ghostRouteLabelsConfig?: GhostRouteLabelsJobConfig;
}) {
  // ── Per-provider sync workers ──

  const providerWorkers = new Map<string, Worker<SyncJobData>>();
  const providerSyncProcessor = createProviderSyncProcessor(db, accountErasureWorkLockPool);
  const portableProviders = parseSyncWorkerProviders(process.env.SYNC_WORKER_PROVIDERS);

  for (const providerId of getConfiguredProviderIds()) {
    const config = getProviderQueueConfig(providerId);
    const worker: Worker<SyncJobData> = new Worker<SyncJobData>(
      providerSyncQueueName(providerId),
      async (job, token, signal) => {
        if (portableProviders.has(providerId) && !config.limiter) {
          await yieldSyncToPortableWorker(
            async () => createPortableSyncSlot(await getSharedRedisConnection().client),
            worker,
            providerId,
            job,
            token,
          );
        }
        return providerSyncProcessor(job, token, signal);
      },
      {
        autorun: false,
        connection,
        concurrency: config.concurrency,
        ...(config.limiter ? { limiter: config.limiter } : {}),
      },
    );
    providerWorkers.set(providerId, worker);
  }

  logger.info(`[worker] Created ${providerWorkers.size} per-provider sync workers`);

  // ── Shared sync worker (CLI queue) ──

  const sharedSyncWorker = new Worker<SyncJobData>(
    SYNC_QUEUE,
    (job, _token, signal) =>
      jobContext.run(job, () =>
        runQueuedUserWorkUnlessAccountErasing(
          accountErasureWorkLockPool,
          db,
          job.data.userId,
          "CLI provider sync",
          () => processSyncJob(job, db, signal),
          job.data.providerId,
        ),
      ),
    { autorun: false, connection },
  );

  // ── Other workers ──

  const importWorker: Worker<ImportJobData> = new Worker<ImportJobData>(
    IMPORT_QUEUE,
    (job, token) =>
      jobContext.run(job, () =>
        runQueuedUserWorkUnlessAccountErasing(
          accountErasureWorkLockPool,
          db,
          job.data.userId,
          "file import",
          () =>
            processFileUploadImportJob(
              importJobWithLockExtender(job, token, importWorker),
              db,
              getImportUploadStorage(),
            ),
          job.data.importType === "fit-file" || job.data.importType === "garmin-dump"
            ? job.data.importType
            : undefined,
        ),
      ),
    { autorun: false, connection },
  );
  const exportWorker = new Worker<ExportJobData>(
    EXPORT_QUEUE,
    (job) =>
      jobContext.run(job, () =>
        runQueuedUserWorkUnlessAccountErasing(
          accountErasureWorkLockPool,
          db,
          job.data.userId,
          "data export",
          () => processExportJob(job, db),
        ),
      ),
    { autorun: false, connection },
  );
  const fitFileImportWorker = new Worker<FitFileImportJobData>(
    FIT_FILE_IMPORT_QUEUE,
    (job) =>
      jobContext.run(job, () =>
        runQueuedUserWorkUnlessAccountErasing(
          accountErasureWorkLockPool,
          db,
          job.data.userId,
          "FIT file import",
          () => processFitFileImportJob(job, db),
          job.data.providerId,
        ),
      ),
    { autorun: false, connection, concurrency: 2 },
  );
  const fitFileImportBatchWorker = new Worker<FitFileImportBatchJobData>(
    FIT_FILE_IMPORT_BATCH_QUEUE,
    (job) =>
      jobContext.run(job, () =>
        runQueuedUserWorkUnlessAccountErasing(
          accountErasureWorkLockPool,
          db,
          job.data.userId,
          "FIT file import batch",
          () => processFitFileImportBatchJob(job),
        ),
      ),
    { autorun: false, connection, concurrency: 1 },
  );
  const zipEntryExtractWorker = new Worker<ZipEntryExtractJobData>(
    ZIP_ENTRY_EXTRACT_QUEUE,
    (job) =>
      jobContext.run(job, () =>
        runQueuedUserWorkUnlessAccountErasing(
          accountErasureWorkLockPool,
          db,
          job.data.userId,
          "ZIP entry extraction",
          () => processZipEntryExtractJob(job),
        ),
      ),
    { autorun: false, connection, concurrency: 2 },
  );
  const scheduledSyncWorkers = [SCHEDULED_SYNC_QUEUE, DAILY_SCHEDULED_SYNC_QUEUE].map(
    (queueName) =>
      new Worker<ScheduledSyncJobData>(
        queueName,
        (job) => jobContext.run(job, () => processScheduledSyncJob(job, db)),
        { autorun: false, connection },
      ),
  );
  const postSyncWorker = new Worker<PostSyncJobData>(
    POST_SYNC_QUEUE,
    (job, _token, signal) =>
      jobContext.run(job, async () => {
        if (job.data.type === "global-maintenance") {
          return processPostSyncJob(job, db, getRefitSensorStore, refreshPostSyncBodyMeasurements);
        }
        try {
          return await runQueuedUserWorkUnlessAccountErasing(
            accountErasureWorkLockPool,
            db,
            job.data.userId,
            job.data.type === "ghost-route-labels" || job.data.type === "ghost-route-climbs"
              ? job.data.type
              : "post-sync refit",
            () => {
              const dependencies = [
                job,
                db,
                getRefitSensorStore,
                refreshPostSyncBodyMeasurements,
              ] as const;
              if (job.data.type !== "ghost-route-labels" && job.data.type !== "ghost-route-climbs")
                return processPostSyncJob(...dependencies);
              return processPostSyncJob(...dependencies, async (data) => {
                if (data.type === "ghost-route-labels" && !ghostRouteLabelsConfig) return;
                const route = {
                  db,
                  clickhouse: getClickHouseClient(),
                  cache: queryCache,
                  signal,
                };
                if (data.type === "ghost-route-climbs")
                  await processGhostRouteClimbsJob(data, route);
                else if (ghostRouteLabelsConfig)
                  await processGhostRouteLabelsJob(data, {
                    ...route,
                    config: ghostRouteLabelsConfig,
                  });
              });
            },
          );
        } catch (error) {
          if (job.data.type !== "climbing-catalogue" || isRetryableCatalogueSearchError(error))
            throw error;
          const failure = new UnrecoverableError(
            error instanceof Error ? error.message : String(error),
          );
          failure.cause = error;
          throw failure;
        }
      }),
    { autorun: false, connection, concurrency: 1 },
  );
  const activityDeleteAnalyticsWorker = new Worker<ActivityAnalyticsJobData>(
    ACTIVITY_DELETE_ANALYTICS_QUEUE,
    (job) =>
      jobContext.run(job, () =>
        processActivityDeleteAnalyticsJob(job, db, accountErasureWorkLockPool),
      ),
    { autorun: false, connection, concurrency: 1 },
  );
  const providerDataDeletionWorker = new Worker<ProviderDataDeletionJobData>(
    PROVIDER_DATA_DELETION_QUEUE,
    (job) => {
      try {
        job.data = providerDataDeletionJobDataSchema.parse(job.data);
      } catch (error) {
        throw new UnrecoverableError(error instanceof Error ? error.message : String(error));
      }
      return jobContext.run(job, () =>
        runQueuedUserWorkUnlessAccountErasing(
          accountErasureWorkLockPool,
          db,
          job.data.userId,
          "provider data deletion",
          () =>
            processProviderDataDeletionJob(
              job,
              createProviderDataDeletionDependencies(db, getClickHouseClient(), (workKind) =>
                accountErasureAllowsQueuedUserWork(db, job.data.userId, workKind),
              ),
            ),
          job.data.providerId,
        ),
      );
    },
    { autorun: false, connection, concurrency: 1 },
  );
  const accountErasureWorker = createAccountErasureWorker(
    db,
    accountErasureLeaseOwner,
    accountErasureRuntime.phaseRunner,
    { connection },
  );

  const imageWorker = new Worker<ActivityImageJobData>(
    ACTIVITY_IMAGE_QUEUE,
    async (job) => {
      const providerId =
        "workId" in job.data
          ? (await loadActivityImageWork(db, job.data.workId, job.data.userId))?.providerId
          : await loadActivityImageBackfillProvider(db, job.data.backfillId, job.data.userId);
      if (!providerId) return;
      await jobContext.run(job, () =>
        runQueuedUserWorkUnlessAccountErasing(
          accountErasureWorkLockPool,
          db,
          job.data.userId,
          "activity images",
          () =>
            runWithProviderUserIngestContext(job.data.userId, { homeTimezone: null }, async () => {
              if ("workId" in job.data)
                await processActivityImageJob(job.data, createActivityImageJobDependencies(db));
              else await processActivityImageBackfillJob(db, job.data);
            }),
          providerId,
        ),
      );
    },
    { autorun: false, connection, concurrency: 4 },
  );
  const whoopAlarmWorker = new Worker<WhoopAlarmJobData, WhoopAlarmJobResult>(
    WHOOP_ALARM_QUEUE,
    (job) =>
      jobContext.run(job, async (): Promise<WhoopAlarmJobResult> => {
        try {
          const result = await runQueuedUserWorkUnlessAccountErasing(
            accountErasureWorkLockPool,
            db,
            job.data.userId,
            "WHOOP alarm changes",
            () => processWhoopAlarmJob(job.data, db),
            "whoop",
          );
          return result ?? { error: "accountUnavailable" };
        } catch (error) {
          // Classify before BullMQ replaces the typed error with a message.
          if (isWhoopAlarmNetworkFailure(error)) {
            recordWhoopAlarmNetworkFailure("worker");
            throw new WhoopAlarmNetworkFailure();
          }
          throw error;
        }
      }),
    { autorun: false, connection },
  );
  const allWorkers: Worker[] = [
    ...providerWorkers.values(),
    sharedSyncWorker,
    importWorker,
    exportWorker,
    fitFileImportWorker,
    fitFileImportBatchWorker,
    zipEntryExtractWorker,
    ...scheduledSyncWorkers,
    postSyncWorker,
    activityDeleteAnalyticsWorker,
    providerDataDeletionWorker,
    accountErasureWorker,
    imageWorker,
    whoopAlarmWorker,
  ];
  return { allWorkers, fitFileImportWorker, providerDataDeletionWorker };
}
function importJobWithLockExtender(
  job: Job<ImportJobData>,
  token: string | undefined,
  worker: Worker<ImportJobData>,
) {
  const jobId = job.id;
  if (!jobId) {
    throw new Error("BullMQ import job ID missing");
  }

  const requireToken = (): string => {
    if (!token) {
      throw new Error("BullMQ import job lock token missing");
    }
    return token;
  };

  return {
    id: jobId,
    queueQualifiedName: job.queueQualifiedName,
    data: job.data,
    updateProgress: (data: object) => job.updateProgress(data),
    updateData: (data: ImportJobData) => job.updateData(data),
    moveToWaitingChildren: () => job.moveToWaitingChildren(requireToken()),
    getChildrenValues: () => job.getChildrenValues<unknown>(),
    getIgnoredChildrenFailures: () => job.getIgnoredChildrenFailures(),
    log: async (message: string) => {
      await Job.addJobLog(worker, jobId, message, 500);
    },
    extendLock: async (durationMs: number) => {
      const extendedLockCount = await job.extendLock(requireToken(), durationMs);
      if (extendedLockCount !== 1) {
        throw new Error(`BullMQ import job lock is no longer owned: ${jobId}`);
      }
    },
  };
}
