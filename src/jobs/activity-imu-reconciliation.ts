import { Readable } from "node:stream";
import { GetObjectCommand, ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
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
  type ActivityImuReplayCursor,
  type ActivityImuWindow,
  type ActivityImuWork,
  completeActivityImuReconciliation,
  fetchActivityImuWindow,
  listPendingActivityImuReconciliations,
  markActivityImuReconciliationAttempted,
  normalizeActivityImuReplayCursor,
  readActivityImuProviderGenerations,
  updateActivityImuReconciliationCursor,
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
const archivePassTimeoutMs = 30_000;
const archiveListPageLimit = 8;

export class S3ActivityImuArchiveStorage {
  readonly #bucket: string;
  readonly #client: S3Client;

  constructor(client: S3Client, bucket: string) {
    this.#client = client;
    this.#bucket = bucket;
  }

  async listKeyPage(
    prefix: string,
    options: { startAfter?: string; continuationToken?: string; signal?: AbortSignal } = {},
  ): Promise<{ keys: string[]; isTruncated: boolean; nextContinuationToken?: string }> {
    const page = await this.#client.send(
      new ListObjectsV2Command({
        Bucket: this.#bucket,
        Prefix: prefix,
        ...(options.continuationToken
          ? { ContinuationToken: options.continuationToken }
          : options.startAfter
            ? { StartAfter: options.startAfter }
            : {}),
      }),
      { abortSignal: options.signal },
    );
    return {
      keys: (page.Contents ?? [])
        .map((object) => object.Key)
        .filter((key): key is string => Boolean(key)),
      isTruncated: page.IsTruncated ?? false,
      nextContinuationToken: page.NextContinuationToken,
    };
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
  evidence_recorded_at: z.string(),
});

type Candidate = ReturnType<typeof toCandidate>;

function toCandidate(row: z.infer<typeof candidateSchema>) {
  const recordedAt = new Date(`${row.kafka_recorded_at.replace(" ", "T")}Z`);
  return {
    id: row.id,
    evidenceRecordedAt: row.evidence_recorded_at,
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
  candidateAfter: { recordedAt: string; id: string } | null = null,
): Promise<Candidate[]> {
  const cursorCondition = candidateAfter
    ? `AND (evidence.recorded_at, evidence.id) > (parseDateTime64BestEffort({cursorRecordedAt:String}, 6, 'UTC'), {cursorId:UUID})`
    : "";
  const result = await client.query({
    query: `WITH
      parseDateTime64BestEffort({startedAt:String}, 6, 'UTC') AS start_time,
      parseDateTime64BestEffort({endedAt:String}, 6, 'UTC') AS end_time
      SELECT evidence.id AS id, toString(evidence.version) AS version,
        toString(evidence.generation) AS generation, evidence.kafka_topic AS kafka_topic,
        evidence.kafka_partition AS kafka_partition, toString(evidence.kafka_offset) AS kafka_offset,
        toString(evidence.kafka_recorded_at) AS kafka_recorded_at,
        toString(evidence.recorded_at) AS evidence_recorded_at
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
        ${cursorCondition}
        AND (served.id IS NULL OR served.latest_version < evidence.version)
      ORDER BY evidence.recorded_at, evidence.id
      LIMIT {limit:UInt32}
      SETTINGS join_use_nulls = 1`,
    query_params: {
      ...window,
      limit,
      ...(candidateAfter
        ? { cursorRecordedAt: candidateAfter.recordedAt, cursorId: candidateAfter.id }
        : {}),
    },
    format: "JSONEachRow",
  });
  return candidateSchema
    .array()
    .parse(await result.json())
    .map(toCandidate);
}

function passSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(archivePassTimeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// Each started LIST or GET gets a fresh hard timeout plus shutdown. The pass
// signal above only gates starting the next request, so a healthy request
// that began before the gate closed keeps its result.
function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(archivePassTimeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

type ArchiveAfter = { prefix: string; key: string | null; continuationToken?: string };

// Offsets in a prefix group are sorted once. The only candidate that can fall
// in a key's offset range is the lower bound of its first offset, which the
// exact archive-key matcher then verifies.
function matchesPrefixCandidate(
  sortedByOffset: readonly Candidate[],
  key: ReturnType<typeof parseMetricStreamArchiveObjectKey>,
): boolean {
  if ("transport" in key) return false;
  let low = 0;
  let high = sortedByOffset.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const candidate = sortedByOffset[mid];
    if (candidate && candidate.coordinates.offset < key.firstOffset) low = mid + 1;
    else high = mid;
  }
  const candidate = sortedByOffset[low];
  return (
    candidate !== undefined &&
    candidate.coordinates.offset <= key.lastOffset &&
    matchesMetricStreamArchiveKey(key, candidate.coordinates)
  );
}

interface ArchiveScan {
  samples: Map<string, MetricStreamEventV2>;
  // True when every prefix from the resume point was attempted, including
  // prefixes whose LIST failed or stalled. False when the pass stopped before
  // attempting the remaining prefixes (LIST page budget, matching-object cap,
  // or the shared deadline interrupting a prefix other than the last one).
  // Attempted-but-failed prefixes are retried by follow-up sweeps, so they do
  // not block advancing past a full candidate page.
  complete: boolean;
  // Resume point for an incomplete scan. Null when traversal finished, which
  // wraps to the first prefix so failed prefixes are retried on the next sweep.
  lastScanned: ArchiveAfter | null;
}

async function readArchiveCandidates(
  { storage, clickhouse, signal }: ReconciliationOptions,
  userId: string,
  candidates: readonly Candidate[],
  resume: ArchiveAfter | null,
): Promise<ArchiveScan> {
  const byPrefix = new Map<string, Candidate[]>();
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  for (const candidate of candidates) {
    const prefix = archivePrefix(candidate);
    const group = byPrefix.get(prefix);
    if (group) group.push(candidate);
    else byPrefix.set(prefix, [candidate]);
  }
  for (const group of byPrefix.values()) {
    group.sort((left, right) =>
      left.coordinates.offset < right.coordinates.offset
        ? -1
        : left.coordinates.offset > right.coordinates.offset
          ? 1
          : 0,
    );
  }

  const samples = new Map<string, MetricStreamEventV2>();
  // The pass budget gates starting new requests. Each started LIST/GET gets
  // a fresh request deadline, so a request begun before the gate closes
  // finishes with its result instead of being cancelled by earlier work.
  const pass = passSignal(signal);
  let objectsRead = 0;
  let pagesScanned = 0;
  let complete = true;
  let lastScanned: ArchiveAfter | null = resume;
  let stopped = false;
  let timeoutLogged = false;
  const logPassTimeout = () => {
    if (timeoutLogged) return;
    timeoutLogged = true;
    logger.error(
      `[activity-imu-reconciliation] Archive pass timed out after ${archivePassTimeoutMs}ms; resuming from the saved cursor`,
    );
  };
  // Stops the pass before the remaining prefixes are attempted. Without a
  // resume point the current lastScanned (last processed key, or the prefix
  // resume point) is preserved, so a GET timeout resumes after its key.
  const stopPass = (resumePoint?: ArchiveAfter | null) => {
    complete = false;
    stopped = true;
    if (resumePoint !== undefined) lastScanned = resumePoint;
  };
  const sortedPrefixes = [...byPrefix.keys()].sort();
  const startIndex = resume ? sortedPrefixes.findIndex((prefix) => prefix >= resume.prefix) : 0;
  if (startIndex === -1) return { samples, complete: true, lastScanned: null };

  for (let index = startIndex; index < sortedPrefixes.length; index++) {
    const prefix = sortedPrefixes[index];
    if (!prefix) break;
    const entryKey = resume?.prefix === prefix ? resume.key : null;
    const entryToken = resume?.prefix === prefix ? resume.continuationToken : undefined;
    const nextPrefix = sortedPrefixes[index + 1];
    const group = byPrefix.get(prefix) ?? [];
    let startAfter = entryKey ?? undefined;
    let continuationToken = entryToken;
    const seenContinuationTokens = new Set(entryToken ? [entryToken] : []);
    let progressKey = entryKey;
    let prefixDone = false;
    // A continuation token is used for every valid same-pass continuation,
    // but persisted only when necessary: the entry token has not yet been
    // consumed by a fetched page, or the last fetched page was empty and
    // exposed no new key. After a nonempty page the last key is an exact
    // StartAfter resume point, so a token that later expires or fails does
    // not strand the cursor. Mid-page stops keep only the last key.
    let persistContinuationToken = Boolean(entryToken);
    const resumePoint = (): ArchiveAfter =>
      persistContinuationToken && continuationToken
        ? { prefix, key: progressKey, continuationToken }
        : { prefix, key: progressKey };
    for (;;) {
      if (pagesScanned >= archiveListPageLimit) {
        stopPass(resumePoint());
        break;
      }
      signal?.throwIfAborted();
      if (pass.aborted) {
        logPassTimeout();
        stopPass(resumePoint());
        break;
      }
      const listSignal = requestSignal(signal);
      pagesScanned++;
      const requestToken = continuationToken;
      const progressed = () => progressKey !== entryKey || requestToken !== entryToken;
      let page: Awaited<ReturnType<S3ActivityImuArchiveStorage["listKeyPage"]>>;
      try {
        page = await storage.listKeyPage(prefix, {
          signal: listSignal,
          ...(requestToken ? { continuationToken: requestToken } : { startAfter }),
        });
      } catch (error: unknown) {
        signal?.throwIfAborted();
        if (listSignal.aborted) {
          logPassTimeout();
          if (progressed()) {
            stopPass(resumePoint());
          } else if (nextPrefix) {
            // Attempted but stalled: resume on the next prefix next pass
            // instead of retrying this prefix at the head of every pass.
            stopPass({ prefix: nextPrefix, key: null });
          } else {
            prefixDone = true;
          }
          break;
        }
        captureException(error, { tags: { source: "activity-imu-archive-list" } });
        logger.error(
          `[activity-imu-reconciliation] Failed to list archive prefix ${prefix}: ${String(error)}`,
        );
        if (progressed()) {
          // The prefix progressed this pass by key or by continuation token,
          // so preserve that resume point and retry it with a fresh budget
          // on the next pass.
          stopPass(resumePoint());
        } else {
          // No progress since the entry key: the prefix was attempted, so
          // advance instead of blocking every later pass on it. A later
          // full sweep revisits it.
          prefixDone = true;
        }
        break;
      }
      // A truncated page continues with its token on the following request.
      // An empty truncated page still advances when the token is new. A
      // missing or repeated token on an empty page ends this prefix for this
      // sweep, so a later sweep revisits it instead of looping here. A
      // non-empty page without a usable token falls back to StartAfter on
      // progressKey at the bottom of the loop.
      const nextToken =
        page.isTruncated &&
        page.nextContinuationToken &&
        !seenContinuationTokens.has(page.nextContinuationToken)
          ? page.nextContinuationToken
          : undefined;
      if (page.isTruncated && page.keys.length === 0 && !nextToken) {
        const error = new Error(
          "Empty truncated listing returned a missing or repeated continuation token",
        );
        captureException(error, { tags: { source: "activity-imu-archive-list" } });
        logger.error(`[activity-imu-reconciliation] ${error.message} for archive prefix ${prefix}`);
        prefixDone = true;
        break;
      }
      if (nextToken) seenContinuationTokens.add(nextToken);
      continuationToken = nextToken;
      persistContinuationToken = page.keys.length === 0;
      if (page.keys.length === 0) {
        if (!page.isTruncated) {
          prefixDone = true;
          break;
        }
        continue;
      }
      for (const key of page.keys) {
        signal?.throwIfAborted();
        let matches = false;
        try {
          matches = matchesPrefixCandidate(group, parseMetricStreamArchiveObjectKey(key));
        } catch (error: unknown) {
          signal?.throwIfAborted();
          progressKey = key;
          lastScanned = { prefix, key };
          captureException(error, { tags: { source: "activity-imu-archive-read" } });
          logger.error(
            `[activity-imu-reconciliation] Failed to read archive object ${key}: ${String(error)}`,
          );
          continue;
        }
        if (!matches) {
          progressKey = key;
          lastScanned = { prefix, key };
          continue;
        }
        if (objectsRead > 0 && pass.aborted) {
          logPassTimeout();
          stopPass({ prefix, key: progressKey });
          break;
        }
        // The first matching GET in a loaded page may proceed even when
        // listing consumed the pass budget; later requests defer.
        progressKey = key;
        lastScanned = { prefix, key };
        objectsRead++;
        const getSignal = requestSignal(signal);
        try {
          const contents = await readActivityImuArchive(
            await storage.readObject(key, getSignal),
            userId,
            getSignal,
          );
          await requireArchivedImuDeletesApplied(clickhouse, contents.deleteIds, getSignal);
          for (const sample of contents.samples) {
            if (matchesReceipt(byId.get(sample.id), sample)) samples.set(sample.id, sample);
          }
        } catch (error: unknown) {
          signal?.throwIfAborted();
          if (getSignal.aborted) {
            // lastScanned already points at this key, so the next pass
            // resumes after the object whose read timed out.
            logPassTimeout();
            stopPass();
            break;
          }
          captureException(error, { tags: { source: "activity-imu-archive-read" } });
          logger.error(
            `[activity-imu-reconciliation] Failed to read archive object ${key}: ${String(error)}`,
          );
        }
        if (samples.size === candidates.length && candidates.length > 0) {
          return { samples, complete: true, lastScanned };
        }
        if (objectsRead >= matchingObjectLimit) {
          stopPass();
          break;
        }
      }
      if (stopped) break;
      if (!page.isTruncated) {
        prefixDone = true;
        break;
      }
      startAfter = progressKey ?? undefined;
    }
    if (stopped) break;
    if (prefixDone) {
      lastScanned = nextPrefix ? { prefix: nextPrefix, key: null } : null;
    }
  }
  return { samples, complete, lastScanned };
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

  const originalCursor = normalizeActivityImuReplayCursor(work.replayCursor);
  let effectiveCandidateAfter = originalCursor?.candidateAfter ?? null;
  let effectiveArchiveAfter = originalCursor?.archiveAfter ?? null;

  const persistCursor = async (
    userId: string,
    next: ActivityImuReplayCursor | null,
  ): Promise<boolean> => {
    if (JSON.stringify(normalizeActivityImuReplayCursor(next)) === JSON.stringify(originalCursor)) {
      return true;
    }
    try {
      return await withAccountErasureUserWriteFence(database, userId, (transaction) =>
        updateActivityImuReconciliationCursor(transaction, work, next),
      );
    } catch (error: unknown) {
      if (
        error instanceof AccountErasureUserFencedError ||
        (error instanceof Error &&
          error.cause instanceof DatabaseError &&
          error.cause.code === "55P03")
      ) {
        return false;
      }
      throw error;
    }
  };

  // The live sink uses the same owner for its activity lookup and receipt write.
  // A snapshot ordered after the sink sees its receipts. A sink ordered after
  // the snapshot sees the committed activity.
  const snapshot = await withReplayPublicationOwner(options, async ({ client }) => {
    const window = await fetchActivityImuWindow(database, work);
    if (!window) return { window: null, candidates: [] satisfies Candidate[] };
    const candidates = await readMissingCandidates(
      client,
      window,
      candidateLimit,
      effectiveCandidateAfter,
    );
    if (candidates.length > 0 || effectiveCandidateAfter === null) {
      return { window, candidates };
    }
    effectiveCandidateAfter = null;
    effectiveArchiveAfter = null;
    const wrapped = await readMissingCandidates(client, window, candidateLimit, null);
    return { window, candidates: wrapped };
  });
  if (!snapshot.window || snapshot.candidates.length === 0) {
    const completed = await completeActivityImuReconciliation(
      database,
      work.activityId,
      work.revision,
      originalCursor,
    );
    return { ...unchanged, completed };
  }

  // The archive may trail live receipts. Leave pending work and release the
  // publication owner throughout listing, downloading, and delete verification.
  const { userId } = snapshot.window;
  signal?.throwIfAborted();
  const scan = await readArchiveCandidates(
    options,
    userId,
    snapshot.candidates,
    effectiveArchiveAfter,
  );
  const nextCursor = (): ActivityImuReplayCursor | null => {
    if (!scan.complete) {
      return { candidateAfter: effectiveCandidateAfter, archiveAfter: scan.lastScanned };
    }
    if (snapshot.candidates.length >= candidateLimit) {
      const last = snapshot.candidates[snapshot.candidates.length - 1];
      if (last) {
        return {
          candidateAfter: { recordedAt: last.evidenceRecordedAt, id: last.id },
          archiveAfter: null,
        };
      }
    }
    return null;
  };
  if (scan.samples.size === 0) {
    signal?.throwIfAborted();
    await persistCursor(userId, nextCursor());
    return unchanged;
  }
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
        const fresh = await readMissingCandidates(
          client,
          window,
          candidateLimit,
          effectiveCandidateAfter,
        );
        const pending: MetricStreamEventV2[] = [];
        for (const candidate of fresh) {
          const sample = scan.samples.get(candidate.id);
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

        const remaining = await readMissingCandidates(client, window, 1, null);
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

  if (signal?.aborted) {
    return { completed: false, publishedNewVectors: publication.publishedNewVectors };
  }
  // Keep the durable work available until the publication owner has released.
  if (publication.drained) {
    const completed = await completeActivityImuReconciliation(
      database,
      work.activityId,
      work.revision,
      originalCursor,
    );
    return { completed, publishedNewVectors: publication.publishedNewVectors };
  }
  await persistCursor(userId, nextCursor());
  return { completed: false, publishedNewVectors: publication.publishedNewVectors };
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
