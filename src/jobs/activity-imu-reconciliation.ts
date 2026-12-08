import { Readable } from "node:stream";
import { GetObjectCommand, paginateListObjectsV2, type S3Client } from "@aws-sdk/client-s3";
import { DatabaseError } from "pg";
import { z } from "zod";
import {
  ANALYTICS_PUBLICATION_RESOURCE,
  type AnalyticsQueryOwner,
  withAnalyticsQueryOwner,
} from "../analytics/analytics-query-owner.ts";
import {
  AccountErasureUserFencedError,
  withAccountErasureUserWriteFence,
} from "../db/account-erasure.ts";
import {
  type ActivityImuWindow,
  type ActivityImuWork,
  completeActivityImuReconciliation,
  fetchActivityImuWindow,
  listPendingActivityImuReconciliations,
  markActivityImuReconciliationAttempted,
  readActivityImuProviderGenerations,
} from "../db/activity-imu-reconciliation.ts";
import type { ClickHouseClient } from "../db/clickhouse.ts";
import type { Database } from "../db/index.ts";
import { captureException } from "../lib/error-reporting.ts";
import { logger } from "../logger.ts";
import {
  planArchivedImuBatch,
  readActivityImuArchive,
  requireArchivedImuDeletesApplied,
} from "../metric-stream/activity-imu-archive.ts";
import { selectActivityImuEvents } from "../metric-stream/activity-imu-scope.ts";
import { applyMetricStreamEventsToClickHouse } from "../metric-stream/clickhouse-sink.ts";
import {
  METRIC_STREAM_TABLE,
  MOTION_SAMPLE_EVIDENCE_TABLE,
  PROVIDER_DATA_GENERATION_TABLE,
} from "../metric-stream/clickhouse-table.ts";
import type { MetricStreamEventV2 } from "../metric-stream/events.ts";
import {
  matchesMetricStreamArchiveKey,
  parseMetricStreamArchiveObjectKey,
} from "../metric-stream/r2-replay.ts";
import { createR2Client, requiredR2EnvironmentVariable } from "../r2-storage.ts";

const activityBatchSize = 10;
const candidateLimit = 25_000;
const matchingObjectLimit = 50;
const insertBatchSize = 1_000;
const pollIntervalMs = 30_000;

export class S3ActivityImuArchiveStorage {
  readonly #bucket: string;
  readonly #client: S3Client;

  constructor(client: S3Client, bucket: string) {
    this.#client = client;
    this.#bucket = bucket;
  }

  async *listKeys(prefix: string, signal?: AbortSignal): AsyncIterable<string> {
    for await (const page of paginateListObjectsV2(
      { client: this.#client, stopOnSameToken: true },
      { Bucket: this.#bucket, Prefix: prefix },
      { abortSignal: signal },
    )) {
      for (const object of page.Contents ?? []) {
        if (object.Key) yield object.Key;
      }
    }
  }

  async readObject(key: string, signal?: AbortSignal): Promise<Readable> {
    const response = await this.#client.send(
      new GetObjectCommand({ Bucket: this.#bucket, Key: key }),
      { abortSignal: signal },
    );
    if (!(response.Body instanceof Readable)) {
      throw new Error(`R2 archive object ${key} is missing a readable body`);
    }
    return response.Body;
  }
}

const candidateSchema = z.object({
  id: z.uuid(),
  version: z.string(),
  generation: z.string(),
  kafka_topic: z.string(),
  kafka_partition: z.number(),
  kafka_offset: z.string(),
  kafka_recorded_at: z.string(),
});

type Candidate = ReturnType<typeof toCandidate>;

function toCandidate(row: z.infer<typeof candidateSchema>) {
  const recordedAt = new Date(`${row.kafka_recorded_at.replace(" ", "T")}Z`);
  return {
    id: row.id,
    version: BigInt(row.version),
    generation: row.generation,
    coordinates: {
      topic: row.kafka_topic,
      partition: row.kafka_partition,
      offset: BigInt(row.kafka_offset),
      recordedAt,
    },
  };
}

function archivePrefix({ coordinates }: Candidate): string {
  const uploadTime = coordinates.recordedAt.toISOString();
  return `metric-stream/v1/date=${uploadTime.slice(0, 10)}/hour=${uploadTime.slice(11, 13)}/${coordinates.topic}-${coordinates.partition}-`;
}

function matchesReceipt(candidate: Candidate | undefined, sample: MetricStreamEventV2): boolean {
  return (
    candidate !== undefined &&
    candidate.version === 2n * BigInt(sample.operationRevision) + 1n &&
    candidate.generation === String(sample.generation)
  );
}

interface ReconciliationOptions {
  database: Database;
  clickhouse: ClickHouseClient;
  storage: S3ActivityImuArchiveStorage;
  requestAnalyticsRefresh: () => Promise<void>;
  signal?: AbortSignal;
}

async function withReplayPublicationOwner<Result>(
  { database, clickhouse }: ReconciliationOptions,
  operation: (owner: AnalyticsQueryOwner) => Promise<Result>,
): Promise<Result> {
  const outcome = await withAnalyticsQueryOwner(
    database,
    clickhouse,
    { resourceId: ANALYTICS_PUBLICATION_RESOURCE, intentId: "activity-imu-reconciliation" },
    async (owner) => {
      try {
        return { value: await operation(owner) };
      } catch (error: unknown) {
        // The outbox retains retryable work. The owner still rejects return
        // when a ClickHouse request has an unknown outcome.
        return { error };
      }
    },
  );
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}

async function readMissingCandidates(
  client: AnalyticsQueryOwner["client"],
  window: ActivityImuWindow,
  limit: number,
): Promise<Candidate[]> {
  const result = await client.query({
    query: `WITH
      parseDateTime64BestEffort({startedAt:String}, 6, 'UTC') AS start_time,
      parseDateTime64BestEffort({endedAt:String}, 6, 'UTC') AS end_time
      SELECT evidence.id AS id, toString(evidence.version) AS version,
        toString(evidence.generation) AS generation, evidence.kafka_topic AS kafka_topic,
        evidence.kafka_partition AS kafka_partition, toString(evidence.kafka_offset) AS kafka_offset,
        toString(evidence.kafka_recorded_at) AS kafka_recorded_at
      FROM ${MOTION_SAMPLE_EVIDENCE_TABLE} AS evidence FINAL
      LEFT JOIN (
        SELECT provider_id, max(generation) AS generation
        FROM ${PROVIDER_DATA_GENERATION_TABLE}
        WHERE user_id = {userId:UUID} GROUP BY provider_id
      ) AS current_generation ON current_generation.provider_id = evidence.provider_id
      LEFT JOIN (
        SELECT settled.id AS id, max(settled.version) AS latest_version
        FROM ${METRIC_STREAM_TABLE} AS settled FINAL
        WHERE settled.user_id = {userId:UUID} AND settled.channel = 'imu'
          AND settled.recorded_at BETWEEN start_time AND end_time
          AND (settled.activity_id IS NULL OR settled.activity_id = {activityId:UUID})
        GROUP BY settled.id
      ) AS served ON served.id = evidence.id
      WHERE evidence.user_id = {userId:UUID} AND evidence.channel = 'imu'
        AND (evidence.activity_id IS NULL OR evidence.activity_id = {activityId:UUID})
        AND evidence.recorded_at BETWEEN start_time AND end_time
        AND evidence.kafka_topic IS NOT NULL AND evidence.kafka_partition IS NOT NULL
        AND evidence.kafka_offset IS NOT NULL AND evidence.kafka_recorded_at IS NOT NULL
        AND evidence.is_deleted = 0
        AND evidence.generation >= ifNull(current_generation.generation, 0)
        AND (served.id IS NULL OR served.latest_version < evidence.version)
      ORDER BY evidence.recorded_at, evidence.id
      LIMIT {limit:UInt32}
      SETTINGS join_use_nulls = 1`,
    query_params: { ...window, limit },
    format: "JSONEachRow",
  });
  return candidateSchema
    .array()
    .parse(await result.json())
    .map(toCandidate);
}

async function readArchiveCandidates(
  { storage, clickhouse, signal }: ReconciliationOptions,
  userId: string,
  candidates: readonly Candidate[],
) {
  const byPrefix = new Map<string, Candidate[]>();
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  for (const candidate of candidates) {
    const prefix = archivePrefix(candidate);
    const group = byPrefix.get(prefix);
    if (group) group.push(candidate);
    else byPrefix.set(prefix, [candidate]);
  }

  const samples = new Map<string, MetricStreamEventV2>();
  let objectsRead = 0;
  for (const [prefix, group] of byPrefix) {
    try {
      for await (const key of storage.listKeys(prefix, signal)) {
        signal?.throwIfAborted();
        try {
          const parsed = parseMetricStreamArchiveObjectKey(key);
          if (
            !group.some(({ coordinates }) => matchesMetricStreamArchiveKey(parsed, coordinates))
          ) {
            continue;
          }
          objectsRead++;
          const contents = await readActivityImuArchive(
            await storage.readObject(key, signal),
            userId,
            signal,
          );
          await requireArchivedImuDeletesApplied(clickhouse, contents.deleteIds);
          for (const sample of contents.samples) {
            if (matchesReceipt(byId.get(sample.id), sample)) samples.set(sample.id, sample);
          }
        } catch (error: unknown) {
          signal?.throwIfAborted();
          captureException(error, { tags: { source: "activity-imu-archive-read" } });
          logger.error(
            `[activity-imu-reconciliation] Failed to read archive object ${key}: ${String(error)}`,
          );
        }
        if (objectsRead === matchingObjectLimit || samples.size === candidates.length)
          return samples;
      }
    } catch (error: unknown) {
      signal?.throwIfAborted();
      captureException(error, { tags: { source: "activity-imu-archive-list" } });
      logger.error(
        `[activity-imu-reconciliation] Failed to list archive prefix ${prefix}: ${String(error)}`,
      );
    }
  }
  return samples;
}

async function reconcileActivity(options: ReconciliationOptions, work: ActivityImuWork) {
  const { database, signal } = options;
  const unchanged = { completed: false, publishedNewVectors: 0 };
  try {
    // The outbox write trigger takes the user fence. Acquire it before
    // touching the outbox row, matching provider deletion's lock order.
    const attempted = await withAccountErasureUserWriteFence(database, work.userId, (transaction) =>
      markActivityImuReconciliationAttempted(transaction, work),
    );
    if (!attempted) return unchanged;
  } catch (error: unknown) {
    if (error instanceof AccountErasureUserFencedError) return unchanged;
    throw error;
  }

  // The live sink uses the same owner for its activity lookup and receipt write.
  // A snapshot ordered after the sink sees its receipts. A sink ordered after
  // the snapshot sees the committed activity.
  const snapshot = await withReplayPublicationOwner(options, async ({ client }) => {
    const window = await fetchActivityImuWindow(database, work);
    const candidates = window ? await readMissingCandidates(client, window, candidateLimit) : [];
    return { window, candidates };
  });
  if (!snapshot.window || snapshot.candidates.length === 0) {
    const completed = await completeActivityImuReconciliation(
      database,
      work.activityId,
      work.revision,
    );
    return { ...unchanged, completed };
  }

  // The archive may trail live receipts. Leave pending work and release the
  // publication owner throughout listing, downloading, and delete verification.
  const { userId } = snapshot.window;
  signal?.throwIfAborted();
  const samples = await readArchiveCandidates(options, userId, snapshot.candidates);
  if (samples.size === 0) return unchanged;
  signal?.throwIfAborted();

  const publication = await withReplayPublicationOwner(options, async ({ client }) => {
    try {
      // Provider deletion requests take this same user lock before advancing
      // the authoritative generation. The activity row lock keeps edits from
      // overtaking admission. Neither lock is held while downloading objects.
      return await withAccountErasureUserWriteFence(database, userId, async (transaction) => {
        const window = await fetchActivityImuWindow(transaction, work, true);
        if (!window) return { drained: false, publishedNewVectors: 0 };
        const generations = await readActivityImuProviderGenerations(transaction, userId);
        const fresh = await readMissingCandidates(client, window, candidateLimit);
        const pending: MetricStreamEventV2[] = [];
        for (const candidate of fresh) {
          const sample = samples.get(candidate.id);
          if (
            sample &&
            matchesReceipt(candidate, sample) &&
            sample.generation >= (generations.get(sample.providerId) ?? 0)
          ) {
            pending.push(sample);
          }
        }

        let publishedNewVectors = 0;
        for (let offset = 0; offset < pending.length; offset += insertBatchSize) {
          const batch = pending.slice(offset, offset + insertBatchSize);
          const eligible = await selectActivityImuEvents(transaction, batch, window);
          const { reconcile, inserts } = await planArchivedImuBatch(
            client.query.bind(client),
            window.userId,
            eligible,
          );
          publishedNewVectors += await applyMetricStreamEventsToClickHouse(
            client,
            reconcile,
            undefined,
            { select: async () => new Set(reconcile), archiveInserts: inserts },
          );
        }

        const remaining = await readMissingCandidates(client, window, 1);
        return { drained: remaining.length === 0, publishedNewVectors };
      });
    } catch (error: unknown) {
      if (
        error instanceof AccountErasureUserFencedError ||
        (error instanceof Error &&
          error.cause instanceof DatabaseError &&
          error.cause.code === "55P03")
      ) {
        // An activity edit may already hold the row and be waiting for the
        // user fence. Release both locks and leave the revision queued.
        return { drained: false, publishedNewVectors: 0 };
      }
      throw error;
    }
  });

  // Keep the durable work available until the publication owner has released.
  const completed =
    publication.drained &&
    (await completeActivityImuReconciliation(database, work.activityId, work.revision));
  return { completed, publishedNewVectors: publication.publishedNewVectors };
}

export async function dispatchActivityImuReconciliation(options: ReconciliationOptions) {
  const work = await listPendingActivityImuReconciliations(options.database, activityBatchSize);
  let completed = 0;
  let publishedNewVectors = 0;
  for (const row of work) {
    if (options.signal?.aborted) break;
    try {
      const result = await reconcileActivity(options, row);
      completed += Number(result.completed);
      publishedNewVectors += result.publishedNewVectors;
    } catch (error: unknown) {
      if (options.signal?.aborted && error === options.signal.reason) break;
      captureException(error, { tags: { source: "activity-imu-reconciliation" } });
      logger.error(
        `[activity-imu-reconciliation] Failed for activity ${row.activityId}: ${String(error)}`,
      );
    }
  }

  if (publishedNewVectors > 0) await options.requestAnalyticsRefresh();
  return { processed: work.length, completed, publishedNewVectors };
}

export function startActivityImuReconciliationDispatcher(
  options: Omit<ReconciliationOptions, "storage" | "signal">,
) {
  const bucket = requiredR2EnvironmentVariable("METRIC_STREAM_R2_BUCKET");
  const client = createR2Client();
  const storage = new S3ActivityImuArchiveStorage(client, bucket);
  const controller = new AbortController();
  let running: Promise<void> | null = null;
  const dispatch = () => {
    if (running || controller.signal.aborted) return;
    running = dispatchActivityImuReconciliation({ ...options, storage, signal: controller.signal })
      .then(({ publishedNewVectors }) => {
        if (publishedNewVectors > 0) {
          logger.info(`[activity-imu-reconciliation] Restored ${publishedNewVectors} samples`);
        }
      })
      .catch((error: unknown) => {
        captureException(error, { tags: { source: "activity-imu-reconciliation" } });
        logger.error(`[activity-imu-reconciliation] Dispatch failed: ${String(error)}`);
      })
      .finally(() => {
        running = null;
      });
  };

  dispatch();
  const timer = setInterval(dispatch, pollIntervalMs);
  return {
    async close() {
      clearInterval(timer);
      controller.abort();
      await running;
      client.destroy();
    },
  };
}
