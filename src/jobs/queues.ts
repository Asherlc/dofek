import { createHash } from "node:crypto";
import { ACTIVITY_MODALITIES, CANONICAL_ACTIVITY_TYPES } from "@dofek/training/activity-types";
import { type CatalogueSeed, catalogueSeedSchema } from "@dofek/training/climbing-catalogue";
import type { ConnectionOptions, Job, JobsOptions } from "bullmq";
import { FlowProducer, Queue, QueueEvents, RedisConnection } from "bullmq";
import { z } from "zod";
import type {} from "../bullmq-redis-client.ts";
import type { DataExportRequest } from "../db/data-export.ts";
import type { ProviderDataDeletionRequest } from "../db/provider-data-deletion.ts";
import type { SyncLogOrigin } from "../db/schema/events.ts";
import type { WebhookEvent } from "../webhook-event.ts";
import type { ProviderPollingCadence } from "./provider-queue-config.ts";

// ── Job payload types ──

export interface SyncJobData {
  /** Absent only on jobs enqueued before origin tracking; those logs remain unknown. */
  origin?: Exclude<SyncLogOrigin, "unknown">;
  providerId?: string;
  /** Stable instant when a scheduled request was created, preserved across retries. */
  requestedAtIso?: string;
  sinceDays?: number;
  sinceIso?: string;
  untilIso?: string;
  targetRefreshWindow?:
    | { type: "full" }
    | { type: "days"; days: number }
    | { type: "range"; sinceIso: string; untilIso: string };
  userId: string;
  checkpoint?: unknown;
  /** Targeted provider event; absent for a regular window sync. */
  webhookEvent?: WebhookEvent;
  processingOperationIds?: Record<string, string>;
}

/** Minimal Job interface — only the subset processSyncJob actually uses. */
export interface SyncJob {
  id?: string;
  timestamp: number;
  token?: string;
  queueQualifiedName: string;
  getDependencies: Job<SyncJobData>["getDependencies"];
  moveToWaitingChildren: Job<SyncJobData>["moveToWaitingChildren"];
  attemptsMade: number;
  opts: { attempts?: number };
  data: SyncJobData;
  updateProgress: (data: object) => Promise<void>;
  updateData: (data: SyncJobData) => Promise<void>;
}

export interface ImportJobData {
  uploadId: string;
  userId: string;
  importType:
    | "apple-health"
    | "strong-csv"
    | "cronometer-csv"
    | "kaya-export"
    | "crimpd"
    | "eight-a"
    | "moonboard"
    | "zos-app"
    | "garmin-dump"
    | "fit-file";
  checkpoint?: unknown;
}

export interface FileUploadImportQueue {
  add(name: string, data: ImportJobData, options?: JobsOptions): Promise<unknown>;
}

export const fitFileImportActivitySummarySchema = z.object({
  externalId: z.string(),
  activityType: z.object({
    canonicalType: z.enum(CANONICAL_ACTIVITY_TYPES),
    providerType: z.string().min(1),
    modality: z.enum(ACTIVITY_MODALITIES).nullable(),
  }),
  startedAtIso: z.string(),
  endedAtIso: z.string().optional(),
  name: z.string(),
  raw: z.unknown().optional(),
});

export const fitFileImportJobDataSchema = z.object({
  filePath: z.string().optional(),
  originalPath: z.string(),
  retainedArtifactKey: z.string().optional(),
  userId: z.string(),
  providerId: z.string(),
  sourceName: z.string().optional(),
  activitySummary: fitFileImportActivitySummarySchema.optional(),
  deleteFileAfterImport: z.boolean().optional(),
});

export type FitFileImportActivitySummary = z.infer<typeof fitFileImportActivitySummarySchema>;
export type FitFileImportJobData = z.infer<typeof fitFileImportJobDataSchema>;

export const fitFileImportJobResultSchema = z.object({
  recordsSynced: z.number().int().nonnegative(),
  errors: z.array(z.object({ message: z.string() })),
});

export type FitFileImportJobResult = z.infer<typeof fitFileImportJobResultSchema>;

export const zipEntryExtractJobDataSchema = z.object({
  archivePath: z.string(),
  entryPath: z.array(z.string()).min(1),
  outputDirectory: z.string().optional(),
  outputExtension: z.string().regex(/^[A-Za-z0-9]+$/),
  maxBytes: z.number().int().positive().optional(),
  nestedArchiveMaxBytes: z.number().int().positive().optional(),
  userId: z.uuid(),
});

export type ZipEntryExtractJobData = z.infer<typeof zipEntryExtractJobDataSchema>;

export interface FitFileImportBatchJobData {
  type: "fit-file-import-batch";
  userId: string;
}

export interface ExportJobData {
  exportId: string;
  userId: string;
}

export interface DataExportQueue {
  add(name: string, data: ExportJobData, options?: JobsOptions): Promise<unknown>;
}

export interface ScheduledSyncJobData {
  /** Marker to distinguish from regular sync jobs */
  type: "scheduled-sync-all";
  /** Legacy jobs without a cadence run on the regular schedule. */
  cadence?: ProviderPollingCadence;
}

export interface AnalyticsRefreshJobData {
  type: "analytics-refresh";
}

export interface GlobalMaintenancePostSyncJobData {
  type: "global-maintenance";
}

export interface UserRefitPostSyncJobData {
  type: "user-refit";
  userId: string;
}

export const ghostRouteLabelsJobDataSchema = z.strictObject({
  type: z.literal("ghost-route-labels"),
  userId: z.uuid(),
  activityId: z.uuid(),
  sourceVersion: z.string().regex(/^[a-f0-9]{64}$/),
  consentRevision: z.iso.datetime({ precision: 6 }),
  prepareOnly: z.boolean().optional(),
});
export type GhostRouteLabelsJobData = z.infer<typeof ghostRouteLabelsJobDataSchema>;

export const ghostRouteClimbsJobDataSchema = ghostRouteLabelsJobDataSchema
  .omit({ consentRevision: true, prepareOnly: true })
  .extend({ type: z.literal("ghost-route-climbs") });
export type GhostRouteClimbsJobData = z.infer<typeof ghostRouteClimbsJobDataSchema>;

export const climbingCatalogueJobDataSchema = z
  .strictObject({
    type: z.literal("climbing-catalogue"),
    userId: z.string().min(1),
    logEntryId: z.string().min(1),
    seed: catalogueSeedSchema,
  })
  .refine((job) => job.seed.userId === job.userId && job.seed.logEntryId === job.logEntryId, {
    message: "Catalogue refresh seed must belong to the queued user and log.",
  });
export type ClimbingCatalogueJobData = z.infer<typeof climbingCatalogueJobDataSchema>;
export type PostSyncJobData =
  | GlobalMaintenancePostSyncJobData
  | UserRefitPostSyncJobData
  | GhostRouteLabelsJobData
  | GhostRouteClimbsJobData
  | ClimbingCatalogueJobData;

export interface ActivityDeleteAnalyticsJobData {
  type: "activity-delete-analytics-refresh";
  userId: string;
  activityIds: string[];
}

export interface ActivityRestoreAnalyticsJobData {
  type: "activity-restore-analytics-refresh";
  userId: string;
  activityIds: string[];
}

export interface ActivityRecomputeAnalyticsJobData {
  type: "activity-recompute-analytics-refresh";
  userId: string;
  activityIds: string[];
}

export interface ProviderDeleteAnalyticsJobData {
  type: "provider-delete-analytics-refresh";
  userId: string;
  providerId: string;
  deletionEventId: string;
}

export const providerDataDeletionJobDataSchema = z.object({
  type: z.literal("provider-data-deletion"),
  eventId: z.uuid(),
  generation: z.number().int().positive(),
  providerId: z.string().min(1),
  userId: z.uuid(),
  checkpoint: z
    .object({
      batches: z.number().int().nonnegative(),
      deletedRows: z.number().int().nonnegative(),
      examinedRows: z.number().int().nonnegative().optional(),
      lastGeneration: z.number().int().nonnegative().default(0),
      lastId: z.uuid(),
    })
    .optional(),
});

export type ProviderDataDeletionJobData = z.infer<typeof providerDataDeletionJobDataSchema>;
export type ProviderDataDeletionContinuationJobData = ProviderDataDeletionJobData & {
  checkpoint: NonNullable<ProviderDataDeletionJobData["checkpoint"]>;
};

export interface ProviderDataDeletionQueue {
  add(name: string, data: ProviderDataDeletionJobData, options?: JobsOptions): Promise<unknown>;
}

export const accountErasureJobDataSchema = z
  .object({
    type: z.literal("account-erasure"),
    requestId: z.uuid(),
  })
  .strict();

export type AccountErasureJobData = z.infer<typeof accountErasureJobDataSchema>;

export interface AccountErasureQueue {
  add(name: string, data: AccountErasureJobData, options?: JobsOptions): Promise<unknown>;
}

export type ActivityAnalyticsJobData =
  | ActivityDeleteAnalyticsJobData
  | ActivityRestoreAnalyticsJobData
  | ActivityRecomputeAnalyticsJobData
  | ProviderDeleteAnalyticsJobData;

// ── Queue names ──

export const SYNC_QUEUE = "sync";
export const SYNC_QUEUE_PREFIX = "sync";
export const IMPORT_QUEUE = "import";
export const FIT_FILE_IMPORT_QUEUE = "fit-file-import";
export const FIT_FILE_IMPORT_BATCH_QUEUE = "fit-file-import-batch";
export const ZIP_ENTRY_EXTRACT_QUEUE = "zip-entry-extract";
export const EXPORT_QUEUE = "export";
export const SCHEDULED_SYNC_QUEUE = "scheduled-sync";
export const DAILY_SCHEDULED_SYNC_QUEUE = "scheduled-sync-daily";
export const POST_SYNC_QUEUE = "post-sync";
export const ANALYTICS_REFRESH_QUEUE = "analytics-refresh";
export const PROVIDER_DATA_DELETION_QUEUE = "provider-data-deletion";
export const ACCOUNT_ERASURE_QUEUE = "account-erasure";
export const ACTIVITY_DELETE_ANALYTICS_QUEUE = "activity-delete-analytics";
export const POST_SYNC_DEBOUNCE_MS = 10_000;
export const SYNC_JOB_RETRY_OPTIONS = {
  attempts: 288,
  backoff: { type: "fixed", delay: 300_000 },
  removeOnComplete: { age: 86_400, count: 1_000 },
  removeOnFail: { age: 604_800, count: 1_000 },
} satisfies JobsOptions;

const GLOBAL_POST_SYNC_JOB_NAME = "global-maintenance";
const USER_REFIT_POST_SYNC_JOB_NAME = "user-refit";
const ACTIVITY_DELETE_ANALYTICS_JOB_NAME = "activity-delete-analytics-refresh";
const ACTIVITY_RESTORE_ANALYTICS_JOB_NAME = "activity-restore-analytics-refresh";
const ACTIVITY_RECOMPUTE_ANALYTICS_JOB_NAME = "activity-recompute-analytics-refresh";
const PROVIDER_DELETE_ANALYTICS_JOB_NAME = "provider-delete-analytics-refresh";
const PROVIDER_DATA_DELETION_JOB_NAME = "provider-data-deletion";
const ACCOUNT_ERASURE_JOB_NAME = "account-erasure";
const DATA_EXPORT_JOB_NAME = "export";
const GLOBAL_POST_SYNC_DEDUPLICATION_ID = "post-sync:global-maintenance";

function providerDataDeletionJobOptions(jobId: string): JobsOptions {
  return {
    attempts: 20,
    backoff: { type: "fixed", delay: 30_000 },
    jobId,
    removeOnComplete: { age: 604_800, count: 1_000 },
    removeOnFail: { age: 2_592_000, count: 1_000 },
  };
}

function activityRecomputeAnalyticsJobId(userId: string, activityIds: string[]): string {
  const activitySetHash = createHash("sha256")
    .update([...activityIds].sort().join("\n"))
    .digest("hex")
    .slice(0, 16);
  return `${ACTIVITY_RECOMPUTE_ANALYTICS_JOB_NAME}-${userId}-${activitySetHash}`;
}

/** Get the per-provider queue name for a given provider ID. */
export function providerSyncQueueName(providerId: string): string {
  return `${SYNC_QUEUE_PREFIX}-${providerId}`;
}

// ── Shared Redis connection config ──

export function getRedisConnection(): ConnectionOptions {
  const url = process.env.REDIS_URL ?? "redis://localhost:6379";
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: parseInt(parsed.port || "6379", 10),
    password: parsed.password || undefined,
    maxRetriesPerRequest: null,
    connectTimeout: 5000,
    lazyConnect: true,
  };
}

export function getRedisCommandConnection(): ConnectionOptions {
  return { ...getRedisConnection(), commandTimeout: 5000 };
}

// ── Shared Redis connection ──

let sharedRedisConnection: RedisConnection | null = null;

/** Get the singleton RedisConnection shared across all modules in this process. */
export function getSharedRedisConnection(): RedisConnection {
  if (!sharedRedisConnection) {
    sharedRedisConnection = new RedisConnection(getRedisCommandConnection(), {
      blocking: false,
      skipVersionCheck: true,
    });
  }
  return sharedRedisConnection;
}

// ── Queue factories ──

/** Creates the shared sync queue used by the CLI and queue dashboard. */
export function createSyncQueue(connection?: ConnectionOptions): Queue<SyncJobData> {
  return new Queue(SYNC_QUEUE, { connection: connection ?? getRedisConnection() });
}

let cachedSyncQueue: Queue<SyncJobData> | null = null;

export function getSyncQueue(): Queue<SyncJobData> {
  cachedSyncQueue ??= createSyncQueue();
  return cachedSyncQueue;
}

/** Create a per-provider sync queue (e.g., sync:strava, sync:garmin). */
export function createProviderSyncQueue(
  providerId: string,
  connection?: ConnectionOptions,
): Queue<SyncJobData> {
  return new Queue(providerSyncQueueName(providerId), {
    connection: connection ?? getRedisCommandConnection(),
  });
}

/** Cache of per-provider queue instances to avoid creating new Redis connections. */
const cachedProviderQueues = new Map<string, Queue<SyncJobData>>();

/** Get or create a cached per-provider sync queue. Reuses the same Queue (and Redis connection) across calls. */
export function getProviderSyncQueue(providerId: string): Queue<SyncJobData> {
  let queue = cachedProviderQueues.get(providerId);
  if (!queue) {
    queue = createProviderSyncQueue(providerId);
    cachedProviderQueues.set(providerId, queue);
  }
  return queue;
}

export function createImportQueue(connection?: ConnectionOptions): Queue<ImportJobData> {
  return new Queue(IMPORT_QUEUE, { connection: connection ?? getRedisConnection() });
}

export async function enqueueFileUploadImport(
  request: import("../db/file-upload.ts").FileUploadOutboxRequest,
  queue: FileUploadImportQueue,
): Promise<void> {
  await queue.add(
    request.importType,
    {
      uploadId: request.uploadId,
      userId: request.userId,
      importType: request.importType,
    },
    { jobId: request.importJobId },
  );
}

export function createFitFileImportQueue(
  connection?: ConnectionOptions,
): Queue<FitFileImportJobData, FitFileImportJobResult> {
  return new Queue(FIT_FILE_IMPORT_QUEUE, { connection: connection ?? getRedisConnection() });
}

export function createFitFileImportBatchQueue(
  connection?: ConnectionOptions,
): Queue<FitFileImportBatchJobData> {
  return new Queue(FIT_FILE_IMPORT_BATCH_QUEUE, { connection: connection ?? getRedisConnection() });
}

export function createZipEntryExtractQueue(
  connection?: ConnectionOptions,
): Queue<ZipEntryExtractJobData> {
  return new Queue(ZIP_ENTRY_EXTRACT_QUEUE, { connection: connection ?? getRedisConnection() });
}

export function createFlowProducer(connection?: ConnectionOptions): FlowProducer {
  return new FlowProducer({ connection: connection ?? getRedisConnection() });
}

export function createExportQueue(connection?: ConnectionOptions): Queue<ExportJobData> {
  return new Queue(EXPORT_QUEUE, { connection: connection ?? getRedisConnection() });
}

export async function enqueueDataExport(
  request: DataExportRequest,
  queue: DataExportQueue = getDataExportQueue(),
): Promise<void> {
  await queue.add(
    DATA_EXPORT_JOB_NAME,
    { exportId: request.exportId, userId: request.userId },
    {
      jobId: request.exportId,
      removeOnComplete: true,
      removeOnFail: true,
    },
  );
}

export function createScheduledSyncQueue(
  connection?: ConnectionOptions,
  cadence: ProviderPollingCadence = "regular",
): Queue<ScheduledSyncJobData> {
  const name = cadence === "daily" ? DAILY_SCHEDULED_SYNC_QUEUE : SCHEDULED_SYNC_QUEUE;
  return new Queue(name, { connection: connection ?? getRedisConnection() });
}

export function createPostSyncQueue(connection?: ConnectionOptions): Queue<PostSyncJobData> {
  return new Queue(POST_SYNC_QUEUE, { connection: connection ?? getRedisConnection() });
}

export function createActivityDeleteAnalyticsQueue(
  connection?: ConnectionOptions,
): Queue<ActivityAnalyticsJobData> {
  return new Queue(ACTIVITY_DELETE_ANALYTICS_QUEUE, {
    connection: connection ?? getRedisCommandConnection(),
  });
}

export function createProviderDataDeletionQueue(
  connection?: ConnectionOptions,
): Queue<ProviderDataDeletionJobData> {
  return new Queue(PROVIDER_DATA_DELETION_QUEUE, {
    connection: connection ?? getRedisConnection(),
  });
}

export function createAccountErasureQueue(
  connection?: ConnectionOptions,
): Queue<AccountErasureJobData> {
  return new Queue(ACCOUNT_ERASURE_QUEUE, {
    connection: connection ?? getRedisConnection(),
  });
}

let cachedPostSyncQueue: Queue<PostSyncJobData> | null = null;
let cachedActivityDeleteAnalyticsQueue: Queue<ActivityAnalyticsJobData> | null = null;
let cachedProviderDataDeletionQueue: Queue<ProviderDataDeletionJobData> | null = null;
let cachedAccountErasureQueue: Queue<AccountErasureJobData> | null = null;
let cachedImportQueue: Queue<ImportJobData> | null = null;
let cachedDataExportQueue: Queue<ExportJobData> | null = null;
let cachedFitFileImportQueue: Queue<FitFileImportJobData, FitFileImportJobResult> | null = null;
let cachedFitFileImportQueueEvents: QueueEvents | null = null;
let cachedAnalyticsRefreshQueue: Queue<AnalyticsRefreshJobData> | null = null;
let cachedAnalyticsRefreshQueueEvents: QueueEvents | null = null;
let analyticsRefreshWaitController = new AbortController();

export function getAnalyticsRefreshWaitSignal(): AbortSignal {
  return analyticsRefreshWaitController.signal;
}
let cachedFlowProducer: FlowProducer | null = null;

export function createAnalyticsRefreshQueue(
  connection?: ConnectionOptions,
): Queue<AnalyticsRefreshJobData> {
  return new Queue(ANALYTICS_REFRESH_QUEUE, {
    connection: connection ?? getRedisCommandConnection(),
  });
}

export function getAnalyticsRefreshQueue(): Queue<AnalyticsRefreshJobData> {
  cachedAnalyticsRefreshQueue ??= createAnalyticsRefreshQueue();
  return cachedAnalyticsRefreshQueue;
}

export function getAnalyticsRefreshQueueEvents(): QueueEvents {
  cachedAnalyticsRefreshQueueEvents ??= new QueueEvents(ANALYTICS_REFRESH_QUEUE, {
    connection: getRedisConnection(),
  });
  return cachedAnalyticsRefreshQueueEvents;
}

export function getImportQueue(): Queue<ImportJobData> {
  if (!cachedImportQueue) {
    cachedImportQueue = createImportQueue();
  }
  return cachedImportQueue;
}

export function getDataExportQueue(): Queue<ExportJobData> {
  if (!cachedDataExportQueue) {
    cachedDataExportQueue = createExportQueue();
  }
  return cachedDataExportQueue;
}

export function getFitFileImportQueue(): Queue<FitFileImportJobData, FitFileImportJobResult> {
  if (!cachedFitFileImportQueue) {
    cachedFitFileImportQueue = createFitFileImportQueue();
  }
  return cachedFitFileImportQueue;
}

export function getFitFileImportQueueEvents(): QueueEvents {
  if (!cachedFitFileImportQueueEvents) {
    cachedFitFileImportQueueEvents = new QueueEvents(FIT_FILE_IMPORT_QUEUE, {
      connection: getRedisConnection(),
    });
  }
  return cachedFitFileImportQueueEvents;
}

export function getFlowProducer(): FlowProducer {
  if (!cachedFlowProducer) {
    cachedFlowProducer = createFlowProducer();
  }
  return cachedFlowProducer;
}

export function getPostSyncQueue(): Queue<PostSyncJobData> {
  if (!cachedPostSyncQueue) {
    cachedPostSyncQueue = createPostSyncQueue();
  }
  return cachedPostSyncQueue;
}

export function getActivityDeleteAnalyticsQueue(): Queue<ActivityAnalyticsJobData> {
  if (!cachedActivityDeleteAnalyticsQueue) {
    cachedActivityDeleteAnalyticsQueue = createActivityDeleteAnalyticsQueue();
  }
  return cachedActivityDeleteAnalyticsQueue;
}

export function getProviderDataDeletionQueue(): Queue<ProviderDataDeletionJobData> {
  if (!cachedProviderDataDeletionQueue) {
    cachedProviderDataDeletionQueue = createProviderDataDeletionQueue();
  }
  return cachedProviderDataDeletionQueue;
}

export function getAccountErasureQueue(): Queue<AccountErasureJobData> {
  cachedAccountErasureQueue ??= createAccountErasureQueue();
  return cachedAccountErasureQueue;
}

export async function enqueueAccountErasure(
  request: { id: string },
  queue: AccountErasureQueue = getAccountErasureQueue(),
): Promise<void> {
  await queue.add(
    ACCOUNT_ERASURE_JOB_NAME,
    {
      type: "account-erasure",
      requestId: request.id,
    },
    {
      attempts: 1,
      jobId: request.id,
      removeOnComplete: true,
      removeOnFail: true,
    },
  );
}

export async function enqueueProviderDataDeletion(
  request: ProviderDataDeletionRequest,
  queue: ProviderDataDeletionQueue = getProviderDataDeletionQueue(),
): Promise<void> {
  await queue.add(
    PROVIDER_DATA_DELETION_JOB_NAME,
    {
      type: "provider-data-deletion",
      eventId: request.eventId,
      generation: request.generation,
      providerId: request.providerId,
      userId: request.userId,
    },
    providerDataDeletionJobOptions(request.eventId),
  );
}

export async function enqueueProviderDataDeletionContinuation(
  data: ProviderDataDeletionContinuationJobData,
  queue: ProviderDataDeletionQueue = getProviderDataDeletionQueue(),
): Promise<void> {
  await queue.add(
    PROVIDER_DATA_DELETION_JOB_NAME,
    data,
    providerDataDeletionJobOptions(`${data.eventId}-batch-${data.checkpoint.batches}`),
  );
}

export async function enqueueActivityDeleteAnalyticsRefresh(
  userId: string,
  activityIds: string[],
  queue: Queue<ActivityAnalyticsJobData> = getActivityDeleteAnalyticsQueue(),
): Promise<void> {
  const uniqueActivityIds = [...new Set(activityIds)];
  if (uniqueActivityIds.length === 0) return;

  await queue.add(
    ACTIVITY_DELETE_ANALYTICS_JOB_NAME,
    {
      type: "activity-delete-analytics-refresh",
      userId,
      activityIds: uniqueActivityIds,
    },
    {
      removeOnComplete: true,
      removeOnFail: { age: 604_800, count: 100 },
      attempts: 5,
      backoff: { type: "fixed", delay: 30_000 },
    },
  );
}

export async function enqueueProviderDeleteAnalyticsRefresh(
  userId: string,
  providerId: string,
  deletionEventId: string,
  queue: Queue<ActivityAnalyticsJobData> = getActivityDeleteAnalyticsQueue(),
): Promise<void> {
  await queue.add(
    PROVIDER_DELETE_ANALYTICS_JOB_NAME,
    {
      type: "provider-delete-analytics-refresh",
      userId,
      providerId,
      deletionEventId,
    },
    {
      jobId: `${PROVIDER_DELETE_ANALYTICS_JOB_NAME}-${deletionEventId}`,
      removeOnComplete: { age: 604_800, count: 1_000 },
      removeOnFail: { age: 604_800, count: 100 },
      attempts: 5,
      backoff: { type: "fixed", delay: 30_000 },
    },
  );
}

export async function enqueueActivityRestoreAnalyticsRefresh(
  userId: string,
  activityIds: string[],
  queue: Queue<ActivityAnalyticsJobData> = getActivityDeleteAnalyticsQueue(),
): Promise<string | null> {
  const uniqueActivityIds = [...new Set(activityIds)];
  if (uniqueActivityIds.length === 0) return null;

  const job = await queue.add(
    ACTIVITY_RESTORE_ANALYTICS_JOB_NAME,
    {
      type: "activity-restore-analytics-refresh",
      userId,
      activityIds: uniqueActivityIds,
    },
    {
      removeOnComplete: { age: 604_800, count: 1_000 },
      removeOnFail: { age: 604_800, count: 100 },
      attempts: 5,
      backoff: { type: "fixed", delay: 30_000 },
    },
  );
  return job.id ?? null;
}

export async function enqueueActivityRecomputeAnalyticsRefresh(
  userId: string,
  activityIds: string[],
  queue: Queue<ActivityAnalyticsJobData> = getActivityDeleteAnalyticsQueue(),
): Promise<string | null> {
  const uniqueActivityIds = [...new Set(activityIds)];
  if (uniqueActivityIds.length === 0) return null;

  // BullMQ ignores an add whose custom id already exists, so a retained terminal
  // job must go before a new recompute can run. An unfinished job stays and
  // deduplicates the request.
  const jobId = activityRecomputeAnalyticsJobId(userId, uniqueActivityIds);
  const previousJob = await queue.getJob(jobId);
  const previousState = await previousJob?.getState();
  if (previousState === "completed" || previousState === "failed") {
    await queue.remove(jobId);
  }

  const job = await queue.add(
    ACTIVITY_RECOMPUTE_ANALYTICS_JOB_NAME,
    {
      type: "activity-recompute-analytics-refresh",
      userId,
      activityIds: uniqueActivityIds,
    },
    {
      removeOnComplete: { age: 604_800, count: 1_000 },
      removeOnFail: { age: 604_800, count: 100 },
      attempts: 5,
      backoff: { type: "fixed", delay: 30_000 },
      jobId,
    },
  );
  return job.id ?? null;
}

export async function enqueueDebouncedPostSyncMaintenance(
  queue: Queue<PostSyncJobData> = getPostSyncQueue(),
): Promise<void> {
  await queue.add(
    GLOBAL_POST_SYNC_JOB_NAME,
    { type: "global-maintenance" },
    {
      ...SYNC_JOB_RETRY_OPTIONS,
      delay: POST_SYNC_DEBOUNCE_MS,
      deduplication: {
        id: GLOBAL_POST_SYNC_DEDUPLICATION_ID,
        ttl: POST_SYNC_DEBOUNCE_MS,
        extend: true,
        replace: true,
      },
      removeOnComplete: true,
    },
  );
}

function climbingCatalogueJobId(userId: string, logEntryId: string): string {
  return `climbing-catalogue-${userId}-${logEntryId}`;
}

export async function getClimbingCatalogueRefreshState(
  userId: string,
  logEntryId: string,
  queue: Pick<Queue<PostSyncJobData>, "getJob"> = getPostSyncQueue(),
): Promise<"pending" | null> {
  const job = await queue.getJob(climbingCatalogueJobId(userId, logEntryId));
  if (!job) return null;
  const state = await job.getState();
  return ["waiting", "active", "delayed", "prioritized", "waiting-children"].includes(state)
    ? "pending"
    : null;
}

export async function enqueueClimbingCatalogueRefresh(
  seed: CatalogueSeed,
  queue: Pick<Queue<PostSyncJobData>, "add"> = getPostSyncQueue(),
): Promise<void> {
  const data = climbingCatalogueJobDataSchema.parse({
    type: "climbing-catalogue",
    userId: seed.userId,
    logEntryId: seed.logEntryId,
    seed,
  });
  await queue.add("climbing-catalogue", data, {
    attempts: 2,
    backoff: { type: "fixed", delay: 60_000 },
    removeOnComplete: true,
    removeOnFail: true,
    jobId: climbingCatalogueJobId(seed.userId, seed.logEntryId),
  });
}

export function ghostRouteLabelsRevisionDigest(
  data: Pick<GhostRouteLabelsJobData, "sourceVersion" | "consentRevision">,
): string {
  return createHash("sha256")
    .update(JSON.stringify([data.sourceVersion, data.consentRevision]))
    .digest("hex");
}

export async function enqueueGhostRouteLabels(
  input: Omit<GhostRouteLabelsJobData, "type">,
  queue: Pick<Queue<PostSyncJobData>, "add"> = getPostSyncQueue(),
): Promise<void> {
  const data = ghostRouteLabelsJobDataSchema.parse({ type: "ghost-route-labels", ...input });
  await queue.add(data.type, data, {
    jobId: `ghost-route-labels-${data.userId}-${data.activityId}-${ghostRouteLabelsRevisionDigest(data)}`,
    removeOnComplete: true,
    removeOnFail: true,
  });
}

export async function enqueueGhostRouteClimbs(
  input: Omit<GhostRouteClimbsJobData, "type">,
  queue: Pick<Queue<PostSyncJobData>, "add"> = getPostSyncQueue(),
): Promise<void> {
  const data = ghostRouteClimbsJobDataSchema.parse({ type: "ghost-route-climbs", ...input });
  await queue.add(data.type, data, {
    jobId: `ghost-route-climbs-${data.userId}-${data.activityId}-${data.sourceVersion}`,
    removeOnComplete: true,
    removeOnFail: true,
  });
}

export async function enqueueDebouncedUserRefit(
  userId: string,
  queue: Queue<PostSyncJobData> = getPostSyncQueue(),
): Promise<void> {
  await queue.add(
    USER_REFIT_POST_SYNC_JOB_NAME,
    { type: "user-refit", userId },
    {
      ...SYNC_JOB_RETRY_OPTIONS,
      delay: POST_SYNC_DEBOUNCE_MS,
      deduplication: {
        id: `post-sync:user-refit:${userId}`,
        ttl: POST_SYNC_DEBOUNCE_MS,
        extend: true,
        replace: true,
      },
      removeOnComplete: true,
    },
  );
}

/** Close all cached queues, flow producers, and the shared Redis connection. */
/** Cancel read-only analytics waits before draining the workers awaiting them. */
export async function closeAnalyticsRefreshWaiters(): Promise<void> {
  analyticsRefreshWaitController.abort(
    new Error("Analytics refresh wait cancelled because the worker is shutting down"),
  );
}

export async function closeAllQueueResources(): Promise<void> {
  if (cachedActivityImageQueue) {
    await cachedActivityImageQueue.close();
    cachedActivityImageQueue = null;
  }
  const closePromises: Array<Promise<unknown>> = [];

  for (const queue of cachedProviderQueues.values()) {
    closePromises.push(queue.close());
  }
  cachedProviderQueues.clear();

  if (cachedSyncQueue) closePromises.push(cachedSyncQueue.close());
  if (cachedPostSyncQueue) closePromises.push(cachedPostSyncQueue.close());
  if (cachedActivityDeleteAnalyticsQueue)
    closePromises.push(cachedActivityDeleteAnalyticsQueue.close());
  if (cachedProviderDataDeletionQueue) closePromises.push(cachedProviderDataDeletionQueue.close());
  if (cachedAccountErasureQueue) closePromises.push(cachedAccountErasureQueue.close());
  if (cachedImportQueue) closePromises.push(cachedImportQueue.close());
  if (cachedDataExportQueue) closePromises.push(cachedDataExportQueue.close());
  if (cachedFitFileImportQueue) closePromises.push(cachedFitFileImportQueue.close());
  if (cachedFitFileImportQueueEvents) closePromises.push(cachedFitFileImportQueueEvents.close());
  if (cachedFlowProducer) closePromises.push(cachedFlowProducer.close());
  if (cachedAnalyticsRefreshQueue) closePromises.push(cachedAnalyticsRefreshQueue.close());
  if (cachedAnalyticsRefreshQueueEvents)
    closePromises.push(cachedAnalyticsRefreshQueueEvents.close());

  cachedPostSyncQueue = null;
  cachedSyncQueue = null;
  cachedActivityDeleteAnalyticsQueue = null;
  cachedProviderDataDeletionQueue = null;
  cachedAccountErasureQueue = null;
  cachedImportQueue = null;
  cachedDataExportQueue = null;
  cachedFitFileImportQueue = null;
  cachedFitFileImportQueueEvents = null;
  cachedFlowProducer = null;
  await Promise.allSettled(closePromises);

  cachedAnalyticsRefreshQueue = null;
  cachedAnalyticsRefreshQueueEvents = null;
  analyticsRefreshWaitController = new AbortController();

  if (sharedRedisConnection) {
    await sharedRedisConnection.close();
    sharedRedisConnection = null;
  }
}

export type ActivityImageJobData = { userId: string } & (
  | { workId: string }
  | { backfillId: string }
);
export const ACTIVITY_IMAGE_QUEUE = "activity-images";
let cachedActivityImageQueue: Queue<ActivityImageJobData> | null = null;
export function createActivityImageQueue(
  connection?: ConnectionOptions,
): Queue<ActivityImageJobData> {
  return new Queue(ACTIVITY_IMAGE_QUEUE, { connection: connection ?? getRedisCommandConnection() });
}
export function getActivityImageQueue(): Queue<ActivityImageJobData> {
  cachedActivityImageQueue ??= createActivityImageQueue();
  return cachedActivityImageQueue;
}
