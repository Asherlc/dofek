import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { S3Client } from "@aws-sdk/client-s3";
import { and, eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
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

function sample(activityId?: string) {
  return createMetricStreamEvent(
    {
      ...(activityId ? { activityId } : {}),
      userId: TEST_USER_ID,
      providerId,
      externalId: randomUUID(),
      sourceType: "api",
      deviceId: "Ankle",
      recordedAt,
      channel: "imu",
      vector: [0, 0, 1, 0, 1, 0],
    },
    "1000000000000000",
  );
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
  await expect(
    completeActivityImuReconciliation(context.db, activityId, initial.revision),
  ).resolves.toBe(true);
  await context.db
    .update(activity)
    .set({ endedAt: new Date("2026-09-10T14:00:00Z") })
    .where(eq(activity.id, activityId));
  await expect(
    completeActivityImuReconciliation(context.db, activityId, initial.revision),
  ).resolves.toBe(false);
});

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
