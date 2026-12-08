import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { S3Client } from "@aws-sdk/client-s3";
import { and, eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  completeActivityImuReconciliation,
  listPendingActivityImuReconciliations,
} from "../db/activity-imu-reconciliation.ts";
import { type ClickHouseClient, createClickHouseClientFromEnv } from "../db/clickhouse.ts";
import { buildSensorMotionSampleTableSql } from "../db/clickhouse-motion-sample.ts";
import { createProviderDataDeletionRequest } from "../db/provider-data-deletion.ts";
import { readModelSql, renderDbtModelSql } from "../db/read-model-sql-test-helpers.ts";
import { activity } from "../db/schema/activity.ts";
import { TEST_USER_ID } from "../db/schema/core.ts";
import { providerDataDeletionOutbox, providerDataGeneration } from "../db/schema/events.ts";
import { setupTestDatabase, type TestContext } from "../db/test-helpers.ts";
import { ensureProvider } from "../db/tokens.ts";
import { logger } from "../logger.ts";
import { selectActivityImuEvents } from "../metric-stream/activity-imu-scope.ts";
import {
  applyMetricStreamEventsToClickHouse,
  markMetricStreamScopeDeletedInClickHouse,
} from "../metric-stream/clickhouse-sink.ts";
import {
  buildAccountErasureFenceTableSql,
  buildIngestMetricStreamCreateTableSql,
  buildMetricStreamDeleteAcknowledgementTableSql,
  buildMetricStreamDeleteScopeTableSql,
  buildMotionSampleEvidenceTableSql,
  buildProviderDataGenerationTableSql,
  METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE,
  METRIC_STREAM_DELETE_SCOPE_TABLE,
  METRIC_STREAM_TABLE,
  MOTION_SAMPLE_EVIDENCE_TABLE,
  PROVIDER_DATA_GENERATION_TABLE,
} from "../metric-stream/clickhouse-table.ts";
import {
  createMetricStreamDeletedEvent,
  createMetricStreamEvent,
} from "../metric-stream/events.ts";
import {
  dispatchActivityImuReconciliation,
  S3ActivityImuArchiveStorage,
} from "./activity-imu-reconciliation.ts";

const providerId = "motion-reconciliation-test";
const topic = "metric-stream-live-kafka-test";
const recordedAt = "2026-09-10T12:15:00.002Z";
const startedAt = new Date("2026-09-10T12:00:00Z");
const endedAt = new Date("2026-09-10T13:00:00Z");
const prefix = `metric-stream/v1/date=2026-10-11/hour=03/${topic}-4-`;
const archiveKey = `${prefix}10000-10000.jsonl.gz`;
const testSchema = `motion_reconciliation_${randomUUID().replaceAll("-", "")}`;
const mockServer = setupServer();
const objectStorage = new S3Client({
  endpoint: "http://motion-archive.test",
  region: "auto",
  forcePathStyle: true,
  credentials: { accessKeyId: "test", secretAccessKey: "test" },
});
const storage = new S3ActivityImuArchiveStorage(objectStorage, "archive");
const clickhouse = createClickHouseClientFromEnv();
const rawInsert = clickhouse.insert?.bind(clickhouse);
if (!rawInsert) throw new Error("Expected insert-capable ClickHouse");
const move = (query: string) => query.replaceAll("ingest.", `${testSchema}.`);
const scopedClickHouse = {
  ...clickhouse,
  insert: (options) => rawInsert({ ...options, table: move(options.table) }),
  command: (options) => clickhouse.command({ ...options, query: move(options.query) }),
  query: (options) => clickhouse.query({ ...options, query: move(options.query) }),
  exec: (options) => clickhouse.exec({ ...options, query: move(options.query) }),
} satisfies ClickHouseClient;
let context: TestContext;

beforeAll(async () => {
  mockServer.listen({ onUnhandledFrame: "bypass" });
  context = await setupTestDatabase();
  await ensureProvider(context.db, providerId, "Motion reconciliation test");
  await clickhouse.command({ query: `CREATE DATABASE ${testSchema}` });
  for (const ddl of [
    buildIngestMetricStreamCreateTableSql(),
    buildMotionSampleEvidenceTableSql(),
    buildAccountErasureFenceTableSql(),
    buildMetricStreamDeleteScopeTableSql(),
    buildMetricStreamDeleteAcknowledgementTableSql(),
    buildProviderDataGenerationTableSql(),
  ]) {
    await scopedClickHouse.command({ query: ddl });
  }
}, 60_000);

afterAll(async () => {
  mockServer.close();
  objectStorage.destroy();
  await clickhouse.command({ query: `DROP DATABASE IF EXISTS ${testSchema} SYNC` });
  await clickhouse.close?.();
  await context?.cleanup();
});

afterEach(async () => {
  mockServer.resetHandlers();
  await context.db.delete(activity).where(eq(activity.providerId, providerId));
  await context.db
    .delete(providerDataDeletionOutbox)
    .where(
      and(
        eq(providerDataDeletionOutbox.providerId, providerId),
        eq(providerDataDeletionOutbox.userId, TEST_USER_ID),
      ),
    );
  await context.db
    .delete(providerDataGeneration)
    .where(
      and(
        eq(providerDataGeneration.providerId, providerId),
        eq(providerDataGeneration.userId, TEST_USER_ID),
      ),
    );
  await scopedClickHouse.command({ query: `TRUNCATE TABLE ${METRIC_STREAM_TABLE}` });
  await scopedClickHouse.command({ query: `TRUNCATE TABLE ${MOTION_SAMPLE_EVIDENCE_TABLE}` });
  await scopedClickHouse.command({
    query: `TRUNCATE TABLE ${METRIC_STREAM_DELETE_SCOPE_TABLE}`,
  });
  await scopedClickHouse.command({
    query: `TRUNCATE TABLE ${METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE}`,
  });
  await scopedClickHouse.command({ query: `TRUNCATE TABLE ${PROVIDER_DATA_GENERATION_TABLE}` });
});

async function insertActivity(end: Date | null = endedAt) {
  const [row] = await context.db
    .insert(activity)
    .values({
      providerId,
      userId: TEST_USER_ID,
      externalId: randomUUID(),
      canonicalType: "cycling",
      providerType: "cycling",
      startedAt,
      endedAt: end,
    })
    .returning({ id: activity.id });
  if (!row) throw new Error("Expected activity fixture");
  return row.id;
}

function sample(activityId?: string, at: string = recordedAt) {
  return createMetricStreamEvent(
    {
      ...(activityId ? { activityId } : {}),
      userId: TEST_USER_ID,
      providerId,
      externalId: randomUUID(),
      sourceType: "api",
      deviceId: "Ankle",
      recordedAt: at,
      channel: "imu",
      vector: [0, 0, 1, 0, 1, 0],
    },
    "1000000000000000",
  );
}

// MSW invokes each handler twice per request in this harness, so collapse
// consecutive duplicates before asserting on downloaded objects.
function downloadLog(downloads: string[]): string[] {
  return downloads.filter((key, index) => key !== downloads[index - 1]);
}

async function receiveReading(
  reading: ReturnType<typeof sample>,
  offset: string,
  transportAt = "2026-10-11T03:07:00Z",
) {
  return applyMetricStreamEventsToClickHouse(
    scopedClickHouse,
    [reading],
    {
      topic,
      partition: 4,
      eventOffsets: [offset],
      eventTransports: [{ timestamp: String(Date.parse(transportAt)) }],
      heartbeat: async () => undefined,
    },
    { select: (events) => selectActivityImuEvents(context.db, events) },
  );
}

function dispatchReconciliation(archiveStorage = storage) {
  return dispatchActivityImuReconciliation({
    database: context.db,
    clickhouse: scopedClickHouse,
    storage: archiveStorage,
    requestAnalyticsRefresh: async () => undefined,
  });
}

it("preserves queued work revisions across no-op writes and a stale completion", async () => {
  const activityId = await insertActivity(null);
  await expect(listPendingActivityImuReconciliations(context.db, 20)).resolves.toEqual([]);
  await context.db.update(activity).set({ endedAt }).where(eq(activity.id, activityId));
  const [initial] = await listPendingActivityImuReconciliations(context.db, 20);
  if (!initial) throw new Error("Expected queued activity");
  await context.db.update(activity).set({ endedAt }).where(eq(activity.id, activityId));
  expect((await listPendingActivityImuReconciliations(context.db, 20))[0]?.revision).toBe(
    initial.revision,
  );
  const replayCursor = {
    candidateAfter: { recordedAt: "2026-09-10 12:15:00.002000", id: randomUUID() },
    archiveAfter: { prefix, key: archiveKey },
  };
  await context.db.$client.query(
    "UPDATE fitness.activity_imu_reconciliation_outbox SET replay_cursor = $1::jsonb WHERE activity_id = $2",
    [JSON.stringify(replayCursor), activityId],
  );
  await context.db.update(activity).set({ endedAt }).where(eq(activity.id, activityId));
  const preserved = (await listPendingActivityImuReconciliations(context.db, 20))[0];
  expect(preserved?.revision).toBe(initial.revision);
  expect(preserved?.replayCursor).toEqual(replayCursor);
  await context.db
    .update(activity)
    .set({ endedAt: new Date("2026-09-10T14:00:00Z") })
    .where(eq(activity.id, activityId));
  const revised = (await listPendingActivityImuReconciliations(context.db, 20))[0];
  expect(revised?.revision).not.toBe(initial.revision);
  expect(revised?.replayCursor).toBeNull();
  await expect(
    completeActivityImuReconciliation(context.db, activityId, initial.revision),
  ).resolves.toBe(false);
  expect((await listPendingActivityImuReconciliations(context.db, 20))[0]?.revision).toBe(
    revised?.revision,
  );
});

it("resumes archive scan past 50 unreadable objects and retries them on the next cycle", async () => {
  const early = sample(undefined, "2026-09-10T12:15:00.002Z");
  const late = sample(undefined, "2026-09-10T12:16:00.002Z");
  await receiveReading(early, "5000");
  await receiveReading(late, "9000");
  const activityId = await insertActivity();
  const goodKey = `${prefix}9000-9000.jsonl.gz`;
  const broadKeys = Array.from(
    { length: 50 },
    (_, index) => `${prefix}${1000 + index}-9000.jsonl.gz`,
  );
  const canonicalKeys = [...broadKeys, goodKey].sort();
  const downloads: string[] = [];
  let repaired = false;
  mockServer.use(
    http.get("http://motion-archive.test/archive", ({ request }) => {
      const url = new URL(request.url);
      const startAfter = url.searchParams.get("start-after") ?? url.searchParams.get("startAfter");
      const keys = startAfter ? canonicalKeys.filter((key) => key > startAfter) : canonicalKeys;
      return archiveListing(keys);
    }),
    http.get("http://motion-archive.test/archive/*", ({ request }) => {
      const key = decodeURIComponent(new URL(request.url).pathname.slice("/archive/".length));
      downloads.push(key);
      if (broadKeys.includes(key) && !repaired) return new HttpResponse("Damaged gzip");
      const reading = broadKeys.includes(key) ? early : late;
      return new HttpResponse(new Uint8Array(gzipSync(JSON.stringify(reading))));
    }),
  );
  const reconcile = () => dispatchReconciliation();
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 0 });
  expect(downloadLog(downloads)).toEqual(broadKeys);
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 1 });
  expect(downloadLog(downloads)).toEqual([...broadKeys, goodKey]);
  repaired = true;
  await expect(reconcile()).resolves.toMatchObject({ completed: 1, publishedNewVectors: 1 });
  await expect(listPendingActivityImuReconciliations(context.db, 20)).resolves.toEqual([]);
  const result = await scopedClickHouse.query({
    query: `SELECT id FROM ${METRIC_STREAM_TABLE} FINAL WHERE is_deleted = 0`,
    format: "JSONEachRow",
  });
  expect(await result.json()).toEqual(expect.arrayContaining([{ id: early.id }, { id: late.id }]));
  expect(activityId).toBeTruthy();
}, 60_000);

it("wraps an exhausted candidate page to the beginning when earlier work remains", async () => {
  const early = sample(undefined, "2026-09-10T12:15:00.002Z");
  const late = sample(undefined, "2026-09-10T12:16:00.002Z");
  await receiveReading(early, "5000");
  await receiveReading(late, "10000");
  const activityId = await insertActivity();
  const behavior = await scopedClickHouse.query({
    query: `SELECT toString(recorded_at) AS recorded_at FROM ${MOTION_SAMPLE_EVIDENCE_TABLE} FINAL WHERE id = {id:UUID}`,
    query_params: { id: late.id },
    format: "JSONEachRow",
  });
  const evidenceRows = z.array(z.object({ recorded_at: z.string() })).parse(await behavior.json());
  const cursor = {
    candidateAfter: { recordedAt: evidenceRows[0]?.recorded_at, id: late.id },
    archiveAfter: null,
  };
  await context.db.$client.query(
    "UPDATE fitness.activity_imu_reconciliation_outbox SET replay_cursor = $1::jsonb WHERE activity_id = $2",
    [JSON.stringify(cursor), activityId],
  );
  const damagedKey = `${prefix}5000-5000.jsonl.gz`;
  const downloads: string[] = [];
  let repaired = false;
  mockServer.use(
    http.get("http://motion-archive.test/archive", ({ request }) => {
      const url = new URL(request.url);
      const startAfter = url.searchParams.get("start-after") ?? url.searchParams.get("startAfter");
      const keys = [damagedKey, archiveKey].filter((key) => !startAfter || key > startAfter);
      return archiveListing(keys);
    }),
    http.get("http://motion-archive.test/archive/*", ({ request }) => {
      const key = decodeURIComponent(new URL(request.url).pathname.slice("/archive/".length));
      downloads.push(key);
      if (key === damagedKey && !repaired) return new HttpResponse("Damaged gzip");
      const reading = key === damagedKey ? early : late;
      return new HttpResponse(new Uint8Array(gzipSync(JSON.stringify(reading))));
    }),
  );
  const reconcile = () => dispatchReconciliation();
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 1 });
  expect(downloadLog(downloads)).toEqual([damagedKey, archiveKey]);
  repaired = true;
  await expect(reconcile()).resolves.toMatchObject({ completed: 1, publishedNewVectors: 1 });
  await expect(listPendingActivityImuReconciliations(context.db, 20)).resolves.toEqual([]);
}, 60_000);

it("advances past a full first candidate page from a null cursor to a later good receipt", async () => {
  await scopedClickHouse.command({
    query: `INSERT INTO ${MOTION_SAMPLE_EVIDENCE_TABLE}
      (id, activity_id, user_id, recorded_at, channel, provider_id, external_id, device_id,
       source_type, scalar, vector, point, metadata, version, generation,
       kafka_topic, kafka_partition, kafka_offset, kafka_recorded_at)
      SELECT generateUUIDv4(), NULL, {userId:UUID},
        toDateTime64('2026-09-10 12:15:00.002', 6, 'UTC'), 'imu', {providerId:String},
        NULL, NULL, NULL, NULL, [], '', 'null', 1, 0,
        {topic:String}, 4, 5000, toDateTime64('2026-10-11 03:07:00', 6, 'UTC')
      FROM numbers(25000)`,
    query_params: { userId: TEST_USER_ID, providerId, topic },
  });
  const late = sample(undefined, "2026-09-10T12:16:00.002Z");
  await receiveReading(late, "9000");
  const activityId = await insertActivity();
  expect((await listPendingActivityImuReconciliations(context.db, 20))[0]?.replayCursor).toBeNull();
  const damagedKey = `${prefix}5000-5000.jsonl.gz`;
  const goodKey = `${prefix}9000-9000.jsonl.gz`;
  const downloads: string[] = [];
  mockServer.use(
    http.get("http://motion-archive.test/archive", ({ request }) => {
      const url = new URL(request.url);
      const startAfter = url.searchParams.get("start-after") ?? url.searchParams.get("startAfter");
      const keys = [damagedKey, goodKey].filter((key) => !startAfter || key > startAfter);
      return archiveListing(keys);
    }),
    http.get("http://motion-archive.test/archive/*", ({ request }) => {
      const key = decodeURIComponent(new URL(request.url).pathname.slice("/archive/".length));
      downloads.push(key);
      if (key === damagedKey) return new HttpResponse("Damaged gzip");
      return new HttpResponse(new Uint8Array(gzipSync(JSON.stringify(late))));
    }),
  );
  const reconcile = () => dispatchReconciliation();
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 0 });
  expect(downloadLog(downloads)).toEqual([damagedKey]);
  const advanced = (await listPendingActivityImuReconciliations(context.db, 20))[0];
  expect(advanced?.activityId).toBe(activityId);
  expect(advanced?.replayCursor?.candidateAfter?.recordedAt).toBe("2026-09-10 12:15:00.002000");
  expect(advanced?.replayCursor?.archiveAfter).toBeNull();
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 1 });
  expect(downloadLog(downloads)).toEqual([damagedKey, goodKey]);
  const result = await scopedClickHouse.query({
    query: `SELECT id FROM ${METRIC_STREAM_TABLE} FINAL WHERE is_deleted = 0`,
    format: "JSONEachRow",
  });
  expect(await result.json()).toEqual([{ id: late.id }]);
}, 120_000);

it("advances past a full first candidate page when its LIST fails to a later good receipt", async () => {
  await scopedClickHouse.command({
    query: `INSERT INTO ${MOTION_SAMPLE_EVIDENCE_TABLE}
      (id, activity_id, user_id, recorded_at, channel, provider_id, external_id, device_id,
       source_type, scalar, vector, point, metadata, version, generation,
       kafka_topic, kafka_partition, kafka_offset, kafka_recorded_at)
      SELECT generateUUIDv4(), NULL, {userId:UUID},
        toDateTime64('2026-09-10 12:15:00.002', 6, 'UTC'), 'imu', {providerId:String},
        NULL, NULL, NULL, NULL, [], '', 'null', 1, 0,
        {topic:String}, 4, 5000, toDateTime64('2026-10-11 00:07:00', 6, 'UTC')
      FROM numbers(25000)`,
    query_params: { userId: TEST_USER_ID, providerId, topic },
  });
  const late = sample(undefined, "2026-09-10T12:16:00.002Z");
  await receiveReading(late, "9000");
  const activityId = await insertActivity();
  expect((await listPendingActivityImuReconciliations(context.db, 20))[0]?.replayCursor).toBeNull();
  const goodKey = `${prefix}9000-9000.jsonl.gz`;
  const downloads: string[] = [];
  mockServer.use(
    http.get("http://motion-archive.test/archive", ({ request }) => {
      const url = new URL(request.url);
      if ((url.searchParams.get("prefix") ?? "").includes("hour=00")) {
        return HttpResponse.xml(
          "<Error><Code>InvalidRequest</Code><Message>listing unavailable</Message></Error>",
          { status: 400 },
        );
      }
      const startAfter = url.searchParams.get("start-after") ?? url.searchParams.get("startAfter");
      const keys = [goodKey].filter((key) => !startAfter || key > startAfter);
      return archiveListing(keys);
    }),
    http.get("http://motion-archive.test/archive/*", ({ request }) => {
      const key = decodeURIComponent(new URL(request.url).pathname.slice("/archive/".length));
      downloads.push(key);
      return new HttpResponse(new Uint8Array(gzipSync(JSON.stringify(late))));
    }),
  );
  const reconcile = () => dispatchReconciliation();
  // The failed LIST attempts the only prefix of the full first page, so the
  // candidate cursor advances instead of retrying that page forever.
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 0 });
  expect(downloadLog(downloads)).toEqual([]);
  const advanced = (await listPendingActivityImuReconciliations(context.db, 20))[0];
  expect(advanced?.activityId).toBe(activityId);
  expect(advanced?.replayCursor?.candidateAfter?.recordedAt).toBe("2026-09-10 12:15:00.002000");
  expect(advanced?.replayCursor?.archiveAfter).toBeNull();
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 1 });
  expect(downloadLog(downloads)).toEqual([goodKey]);
  const result = await scopedClickHouse.query({
    query: `SELECT id FROM ${METRIC_STREAM_TABLE} FINAL WHERE is_deleted = 0`,
    format: "JSONEachRow",
  });
  expect(await result.json()).toEqual([{ id: late.id }]);
}, 120_000);

it("resumes on the next prefix when a stalled LIST hits its request deadline", async () => {
  const stalledReading = sample(undefined, "2026-09-10T12:15:00.002Z");
  const late = sample(undefined, "2026-09-10T12:16:00.002Z");
  await receiveReading(stalledReading, "5000", "2026-10-11T00:07:00Z");
  await receiveReading(late, "9000", "2026-10-11T01:07:00Z");
  const activityId = await insertActivity();
  const hour01Prefix = `metric-stream/v1/date=2026-10-11/hour=01/${topic}-4-`;
  const goodKey = `${hour01Prefix}9000-9000.jsonl.gz`;
  let notifyStalled: () => void = () => undefined;
  const stalled = new Promise<void>((resolve) => {
    notifyStalled = resolve;
  });
  class StalledListStorage extends S3ActivityImuArchiveStorage {
    override async listKeyPage(
      listPrefix: string,
      options: { startAfter?: string; continuationToken?: string; signal?: AbortSignal } = {},
    ): Promise<{ keys: string[]; isTruncated: boolean }> {
      const signal = options.signal;
      if (listPrefix.includes("hour=00")) {
        notifyStalled();
        await new Promise<never>((_resolve, reject) => {
          if (!signal) {
            reject(new Error("Expected the per-request signal"));
            return;
          }
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return { keys: [goodKey], isTruncated: false };
    }

    override async readObject(_key: string, _signal?: AbortSignal): Promise<Readable> {
      return Readable.from([gzipSync(JSON.stringify(late))]);
    }
  }
  const fakeStorage = new StalledListStorage(objectStorage, "archive");
  const timeoutControllers: AbortController[] = [];
  const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const controller = new AbortController();
    timeoutControllers.push(controller);
    return controller.signal;
  });
  const errorLog = vi.spyOn(logger, "error");
  const reconcile = () => dispatchReconciliation(fakeStorage);
  try {
    const firstPass = reconcile();
    await stalled;
    timeoutControllers.at(-1)?.abort();
    await expect(firstPass).resolves.toMatchObject({ completed: 0, publishedNewVectors: 0 });
    const timeoutLogs = errorLog.mock.calls.filter((call) =>
      String(call[0]).includes("Archive pass timed out"),
    );
    expect(timeoutLogs).toHaveLength(1);
  } finally {
    timeoutSpy.mockRestore();
    errorLog.mockRestore();
  }
  const pending = (await listPendingActivityImuReconciliations(context.db, 20))[0];
  expect(pending?.activityId).toBe(activityId);
  expect(pending?.replayCursor).toEqual({
    candidateAfter: null,
    archiveAfter: { prefix: hour01Prefix, key: null },
  });
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 1 });
  const result = await scopedClickHouse.query({
    query: `SELECT id FROM ${METRIC_STREAM_TABLE} FINAL WHERE is_deleted = 0`,
    format: "JSONEachRow",
  });
  expect(await result.json()).toEqual([{ id: late.id }]);
}, 60_000);

it("allows the first matching GET when listing consumed the pass budget", async () => {
  const late = sample(undefined, "2026-09-10T12:16:00.002Z");
  await receiveReading(late, "9000");
  const activityId = await insertActivity();
  const goodKey = `${prefix}9000-9000.jsonl.gz`;
  const downloads: string[] = [];
  const timeoutControllers: AbortController[] = [];
  class LateListStorage extends S3ActivityImuArchiveStorage {
    override async listKeyPage(
      _listPrefix: string,
      options: { startAfter?: string; continuationToken?: string; signal?: AbortSignal } = {},
    ): Promise<{ keys: string[]; isTruncated: boolean }> {
      // Listing consumed the pass budget: abort every timeout signal created
      // so far except this LIST's own fresh per-request signal.
      for (const controller of timeoutControllers) {
        if (controller.signal !== options.signal) controller.abort();
      }
      return { keys: [goodKey], isTruncated: false };
    }

    override async readObject(key: string, _signal?: AbortSignal): Promise<Readable> {
      downloads.push(key);
      return Readable.from([gzipSync(JSON.stringify(late))]);
    }
  }
  const fakeStorage = new LateListStorage(objectStorage, "archive");
  const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const controller = new AbortController();
    timeoutControllers.push(controller);
    return controller.signal;
  });
  const reconcile = () => dispatchReconciliation(fakeStorage);
  try {
    await expect(reconcile()).resolves.toMatchObject({ completed: 1, publishedNewVectors: 1 });
  } finally {
    timeoutSpy.mockRestore();
  }
  expect(downloads).toEqual([goodKey]);
  expect(activityId).toBeTruthy();
  const result = await scopedClickHouse.query({
    query: `SELECT id FROM ${METRIC_STREAM_TABLE} FINAL WHERE is_deleted = 0`,
    format: "JSONEachRow",
  });
  expect(await result.json()).toEqual([{ id: late.id }]);
}, 60_000);

it("preserves the last scanned key when a continuation LIST fails after progress and advances when it fails again immediately", async () => {
  const late = sample(undefined, "2026-09-10T12:16:00.002Z");
  await receiveReading(late, "9000");
  const activityId = await insertActivity();
  const firstKey = `${prefix}1000-1000.jsonl.gz`;
  const lastKey = `${prefix}2000-2000.jsonl.gz`;
  const goodKey = `${prefix}9000-9000.jsonl.gz`;
  let phase = 1;
  const startsAfter: (string | undefined)[] = [];
  class ContinuationListStorage extends S3ActivityImuArchiveStorage {
    override async listKeyPage(
      _listPrefix: string,
      options: { startAfter?: string; continuationToken?: string; signal?: AbortSignal } = {},
    ): Promise<{ keys: string[]; isTruncated: boolean }> {
      const startAfter = options.startAfter;
      startsAfter.push(startAfter);
      if (phase === 1) {
        if (!startAfter) return { keys: [firstKey, lastKey], isTruncated: true };
        throw new Error("continuation listing unavailable");
      }
      if (phase === 2) throw new Error("continuation listing unavailable");
      return { keys: [goodKey], isTruncated: false };
    }

    override async readObject(_key: string, _signal?: AbortSignal): Promise<Readable> {
      return Readable.from([gzipSync(JSON.stringify(late))]);
    }
  }
  const fakeStorage = new ContinuationListStorage(objectStorage, "archive");
  const reconcile = () => dispatchReconciliation(fakeStorage);
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 0 });
  expect(startsAfter).toEqual([undefined, lastKey]);
  let pending = (await listPendingActivityImuReconciliations(context.db, 20))[0];
  expect(pending?.activityId).toBe(activityId);
  expect(pending?.replayCursor).toEqual({
    candidateAfter: null,
    archiveAfter: { prefix, key: lastKey },
  });
  phase = 2;
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 0 });
  pending = (await listPendingActivityImuReconciliations(context.db, 20))[0];
  expect(pending?.activityId).toBe(activityId);
  expect(pending?.replayCursor).toBeNull();
  phase = 3;
  await expect(reconcile()).resolves.toMatchObject({ publishedNewVectors: 1 });
  expect(startsAfter).toEqual([undefined, lastKey, lastKey, undefined]);
}, 60_000);

it("continues past empty truncated listings and retains the token at the pass budget", async () => {
  const late = sample(undefined, "2026-09-10T12:16:00.002Z");
  await receiveReading(late, "9000");
  const activityId = await insertActivity();
  const goodKey = `${prefix}9000-9000.jsonl.gz`;
  const listTokens: string[] = [];
  const downloads: string[] = [];
  mockServer.use(
    http.get("http://motion-archive.test/archive", ({ request }) => {
      const url = new URL(request.url);
      const token =
        url.searchParams.get("continuation-token") ?? url.searchParams.get("continuationToken");
      listTokens.push(token ?? "");
      if (token === "page-8") return archiveListing([goodKey]);
      const nextToken = token ? `page-${Number(token.slice("page-".length)) + 1}` : "page-1";
      return HttpResponse.xml(
        "<ListBucketResult><IsTruncated>true</IsTruncated>" +
          `<NextContinuationToken>${nextToken}</NextContinuationToken></ListBucketResult>`,
      );
    }),
    http.get("http://motion-archive.test/archive/*", ({ request }) => {
      const key = decodeURIComponent(new URL(request.url).pathname.slice("/archive/".length));
      downloads.push(key);
      return new HttpResponse(new Uint8Array(gzipSync(JSON.stringify(late))));
    }),
  );
  const reconcile = () => dispatchReconciliation();
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 0 });
  const pending = (await listPendingActivityImuReconciliations(context.db, 20))[0];
  expect(pending?.activityId).toBe(activityId);
  expect(pending?.replayCursor).toEqual({
    candidateAfter: null,
    archiveAfter: { prefix, key: null, continuationToken: "page-8" },
  });
  await expect(reconcile()).resolves.toMatchObject({ completed: 1, publishedNewVectors: 1 });
  expect(downloadLog(downloads)).toEqual([goodKey]);
  expect(downloadLog(listTokens)).toEqual([
    "",
    "page-1",
    "page-2",
    "page-3",
    "page-4",
    "page-5",
    "page-6",
    "page-7",
    "page-8",
  ]);
  const result = await scopedClickHouse.query({
    query: `SELECT id FROM ${METRIC_STREAM_TABLE} FINAL WHERE is_deleted = 0`,
    format: "JSONEachRow",
  });
  expect(await result.json()).toEqual([{ id: late.id }]);
}, 60_000);

it("resumes by last key without a token after a nonempty truncated page", async () => {
  const late = sample(undefined, "2026-09-10T12:16:00.002Z");
  await receiveReading(late, "9000");
  const activityId = await insertActivity();
  const firstKey = `${prefix}1000-1000.jsonl.gz`;
  const lastKey = `${prefix}2000-2000.jsonl.gz`;
  const goodKey = `${prefix}9000-9000.jsonl.gz`;
  let phase = 1;
  const requests: { startAfter?: string; continuationToken?: string }[] = [];
  class NonemptyTokenStorage extends S3ActivityImuArchiveStorage {
    override async listKeyPage(
      _listPrefix: string,
      options: { startAfter?: string; continuationToken?: string; signal?: AbortSignal } = {},
    ): Promise<{ keys: string[]; isTruncated: boolean; nextContinuationToken?: string }> {
      requests.push({
        startAfter: options.startAfter,
        continuationToken: options.continuationToken,
      });
      if (phase === 1) {
        if (!options.startAfter && !options.continuationToken) {
          return { keys: [firstKey, lastKey], isTruncated: true, nextContinuationToken: "token-1" };
        }
        throw new Error("continuation listing unavailable");
      }
      return { keys: [goodKey], isTruncated: false };
    }

    override async readObject(_key: string, _signal?: AbortSignal): Promise<Readable> {
      return Readable.from([gzipSync(JSON.stringify(late))]);
    }
  }
  const fakeStorage = new NonemptyTokenStorage(objectStorage, "archive");
  const reconcile = () => dispatchReconciliation(fakeStorage);
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 0 });
  const pending = (await listPendingActivityImuReconciliations(context.db, 20))[0];
  expect(pending?.activityId).toBe(activityId);
  expect(pending?.replayCursor).toEqual({
    candidateAfter: null,
    archiveAfter: { prefix, key: lastKey },
  });
  phase = 2;
  await expect(reconcile()).resolves.toMatchObject({ completed: 1, publishedNewVectors: 1 });
  expect(requests).toEqual([
    { startAfter: undefined, continuationToken: undefined },
    { startAfter: undefined, continuationToken: "token-1" },
    { startAfter: lastKey, continuationToken: undefined },
  ]);
}, 60_000);

it("bounds listing to eight pages and resumes at the next prefix past empty and failed prefixes", async () => {
  const activityId = await insertActivity();
  const readings = Array.from({ length: 10 }, (_, hour) =>
    sample(undefined, `2026-09-10T12:${String(15 + hour).padStart(2, "0")}:00.002Z`),
  );
  await scopedClickHouse.command({
    query: `INSERT INTO ${MOTION_SAMPLE_EVIDENCE_TABLE}
      (id, activity_id, user_id, recorded_at, channel, provider_id, external_id, device_id,
       source_type, scalar, vector, point, metadata, version, generation,
       kafka_topic, kafka_partition, kafka_offset, kafka_recorded_at) VALUES ${readings
         .map(
           (_reading, hour) =>
             `({id${hour}:UUID}, NULL, {userId:UUID}, toDateTime64({recordedAt${hour}:String}, 6, 'UTC'), 'imu', {providerId:String}, NULL, NULL, NULL, NULL, [], '', 'null', 1, 0, {topic:String}, 4, ${5000 + hour * 1000}, toDateTime64('2026-10-11 ${String(hour).padStart(2, "0")}:07:00', 6, 'UTC'))`,
         )
         .join(", ")}`,
    query_params: {
      userId: TEST_USER_ID,
      providerId,
      topic,
      ...Object.fromEntries(
        readings.map((reading, hour) => [
          `recordedAt${hour}`,
          reading.recordedAt.replace("T", " ").slice(0, -1),
        ]),
      ),
      ...Object.fromEntries(readings.map((reading, hour) => [`id${hour}`, reading.id])),
    },
  });
  // The failed hour=00 LIST consumes one of the eight LIST requests, so the
  // budget stops the first pass before hour=08 rather than hour=09.
  const resumedPrefix = `metric-stream/v1/date=2026-10-11/hour=08/${topic}-4-`;
  mockServer.use(
    http.get("http://motion-archive.test/archive", ({ request }) => {
      const listedPrefix = new URL(request.url).searchParams.get("prefix") ?? "";
      if (listedPrefix.includes("hour=00")) {
        return HttpResponse.xml(
          "<Error><Code>InvalidRequest</Code><Message>listing unavailable</Message></Error>",
          { status: 400 },
        );
      }
      return archiveListing([]);
    }),
  );
  const reconcile = () => dispatchReconciliation();
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 0 });
  let pending = (await listPendingActivityImuReconciliations(context.db, 20))[0];
  expect(pending?.activityId).toBe(activityId);
  expect(pending?.replayCursor).toEqual({
    candidateAfter: null,
    archiveAfter: { prefix: resumedPrefix, key: null },
  });
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 0 });
  pending = (await listPendingActivityImuReconciliations(context.db, 20))[0];
  expect(pending?.replayCursor).toBeNull();
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 0 });
  pending = (await listPendingActivityImuReconciliations(context.db, 20))[0];
  expect(pending?.replayCursor).toEqual({
    candidateAfter: null,
    archiveAfter: { prefix: resumedPrefix, key: null },
  });
}, 60_000);

function archiveListing(keys: string[]) {
  return HttpResponse.xml(
    "<ListBucketResult><IsTruncated>false</IsTruncated>" +
      keys.map((key) => `<Contents><Key>${key}</Key></Contents>`).join("") +
      "</ListBucketResult>",
  );
}

it("recovers sample-first motion after archive delivery and keeps the activity-first live path idempotent", async () => {
  const late = sample();
  const damaged = sample();
  const damagedKey = `${prefix}9000-9000.jsonl.gz`;
  const receive = (reading: ReturnType<typeof sample>, offset: string) =>
    applyMetricStreamEventsToClickHouse(
      scopedClickHouse,
      [reading],
      {
        topic,
        partition: 4,
        eventOffsets: [offset],
        eventTransports: [{ timestamp: String(Date.parse("2026-10-11T03:07:00Z")) }],
        heartbeat: async () => undefined,
      },
      { select: (events) => selectActivityImuEvents(context.db, events) },
    );

  await receive(damaged, "9000");
  await receive(late, "10000");
  const activityId = await insertActivity();
  const live = sample(activityId);
  await receive(live, "10001");
  const unrelated = Array.from(
    { length: 55 },
    (_, index) => `${prefix + (1000 + index)}-${1000 + index}.jsonl.gz`,
  );
  const prefixes: (string | null)[] = [];
  const downloads: string[] = [];
  let archived = false;
  let repaired = false;
  let refreshes = 0;
  let guardedWrites = 0;
  mockServer.use(
    http.get("http://motion-archive.test/archive", ({ request }) => {
      prefixes.push(new URL(request.url).searchParams.get("prefix"));
      const keys = archived ? [...unrelated, damagedKey, archiveKey] : unrelated;
      return archiveListing(keys);
    }),
    http.get("http://motion-archive.test/archive/*", ({ request }) => {
      const key = decodeURIComponent(new URL(request.url).pathname.slice("/archive/".length));
      downloads.push(key);
      if (key === damagedKey && !repaired) return new HttpResponse("Damaged gzip");
      const reading = key === damagedKey ? damaged : late;
      return new HttpResponse(new Uint8Array(gzipSync(JSON.stringify(reading))));
    }),
  );
  const reconcile = () =>
    dispatchActivityImuReconciliation({
      database: context.db,
      clickhouse: {
        ...scopedClickHouse,
        async insert(options) {
          if (options.table === METRIC_STREAM_TABLE) {
            await expect(
              context.db.$client.query(
                "SELECT id FROM fitness.activity WHERE id = $1 FOR UPDATE NOWAIT",
                [activityId],
              ),
            ).rejects.toMatchObject({ code: "55P03" });
            guardedWrites++;
          }
          return scopedClickHouse.insert(options);
        },
      },
      storage,
      requestAnalyticsRefresh: async () => {
        refreshes++;
      },
    });
  await reconcile();
  expect(
    (await listPendingActivityImuReconciliations(context.db, 20)).map((row) => row.activityId),
  ).toEqual([activityId]);
  expect(downloads).toEqual([]);
  archived = true;
  const editor = await context.db.$client.connect();
  try {
    await editor.query("BEGIN");
    await editor.query("SET LOCAL idle_in_transaction_session_timeout = '5s'");
    await editor.query("SELECT id FROM fitness.activity WHERE id = $1 FOR UPDATE", [activityId]);
    await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 0 });
  } finally {
    await editor.query("ROLLBACK");
    editor.release();
  }
  await expect(reconcile()).resolves.toMatchObject({ completed: 0, publishedNewVectors: 1 });
  repaired = true;
  await expect(reconcile()).resolves.toMatchObject({ completed: 1, publishedNewVectors: 1 });
  await expect(reconcile()).resolves.toMatchObject({ processed: 0, publishedNewVectors: 0 });
  expect(new Set(prefixes)).toEqual(new Set([prefix]));
  expect(new Set(downloads)).toEqual(new Set([damagedKey, archiveKey]));
  expect(refreshes).toBe(2);
  expect(guardedWrites).toBe(2);
  const result = await scopedClickHouse.query({
    query: `SELECT id FROM ${METRIC_STREAM_TABLE} FINAL WHERE is_deleted = 0`,
    format: "JSONEachRow",
  });
  const rows = await result.json();
  expect(rows).toHaveLength(3);
  expect(rows).toEqual(
    expect.arrayContaining([{ id: live.id }, { id: late.id }, { id: damaged.id }]),
  );
  await clickhouse.command({
    query: buildSensorMotionSampleTableSql().replace("analytics.", `${testSchema}.`),
  });
  const model = renderDbtModelSql(readModelSql("sensor_motion_sample.sql"), {
    isIncremental: false,
  }).replaceAll("{{ source('ingest', 'metric_stream_freshness') }}", `${testSchema}.metric_stream`);
  await clickhouse.command({ query: `INSERT INTO ${testSchema}.sensor_motion_sample ${model}` });
  const playback = await clickhouse.query({
    query: `SELECT id, vector FROM ${testSchema}.sensor_motion_sample FINAL
      WHERE _peerdb_is_deleted = 0 ORDER BY id`,
    format: "JSONEachRow",
  });
  expect(await playback.json()).toEqual(
    expect.arrayContaining([
      { id: live.id, vector: live.vector },
      { id: late.id, vector: late.vector },
      { id: damaged.id, vector: damaged.vector },
    ]),
  );
}, 60_000);

it.each(["activity window narrowed", "sample deleted", "provider generation advanced"] as const)(
  "does not publish a stale archive sample when the %s during download",
  async (change) => {
    const activityId = await insertActivity();
    const reading = sample(activityId);
    await applyMetricStreamEventsToClickHouse(scopedClickHouse, [reading], {
      topic,
      partition: 4,
      eventOffsets: ["10000"],
      eventTransports: [{ timestamp: String(Date.parse("2026-10-11T03:07:00Z")) }],
      heartbeat: async () => undefined,
    });

    let changed = false;
    mockServer.use(
      http.get("http://motion-archive.test/archive", () => archiveListing([archiveKey])),
      http.get("http://motion-archive.test/archive/*", async () => {
        if (!changed) {
          changed = true;
          if (change === "activity window narrowed") {
            await context.db
              .update(activity)
              .set({ endedAt: new Date("2026-09-10T12:10:00Z") })
              .where(eq(activity.id, activityId));
          } else if (change === "sample deleted") {
            const deletion = createMetricStreamDeletedEvent(
              { userId: TEST_USER_ID, providerId, channel: "imu", externalId: reading.externalId },
              "1000000000000001",
            );
            await markMetricStreamScopeDeletedInClickHouse(
              scopedClickHouse,
              deletion.scope,
              deletion.eventId,
              deletion.operationRevision,
            );
          } else {
            await createProviderDataDeletionRequest(
              context.db,
              TEST_USER_ID,
              providerId,
              randomUUID(),
            );
          }
        }
        return new HttpResponse(new Uint8Array(gzipSync(JSON.stringify(reading))));
      }),
    );
    const reconcile = () =>
      dispatchActivityImuReconciliation({
        database: context.db,
        clickhouse: scopedClickHouse,
        storage,
        requestAnalyticsRefresh: async () => {
          throw new Error("Unexpected refresh");
        },
      });
    await expect(reconcile()).resolves.toMatchObject({ publishedNewVectors: 0 });
    expect(changed).toBe(true);
    if (change === "provider generation advanced") {
      await scopedClickHouse.command({
        query: `INSERT INTO ${PROVIDER_DATA_GENERATION_TABLE}
          (user_id, provider_id, generation, updated_at) VALUES ({userId:UUID}, {providerId:String}, 1, now64(9))`,
        query_params: { userId: TEST_USER_ID, providerId },
      });
    }
    await expect(reconcile()).resolves.toMatchObject({ publishedNewVectors: 0 });
    await expect(listPendingActivityImuReconciliations(context.db, 20)).resolves.toEqual([]);
    const result = await scopedClickHouse.query({
      query: `SELECT id FROM ${METRIC_STREAM_TABLE} FINAL WHERE is_deleted = 0`,
      format: "JSONEachRow",
    });
    expect(await result.json()).toEqual([]);
  },
);
