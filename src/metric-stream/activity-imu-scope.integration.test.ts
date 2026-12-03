import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createClickHouseClientFromEnv } from "../db/clickhouse.ts";
import { buildSensorMotionSampleTableSql } from "../db/clickhouse-motion-sample.ts";
import { readModelSql, renderDbtModelSql } from "../db/read-model-sql-test-helpers.ts";
import { activity } from "../db/schema/activity.ts";
import { TEST_USER_ID } from "../db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../db/test-helpers.ts";
import { ensureProvider } from "../db/tokens.ts";
import {
  planArchivedImuBatch,
  readActivityImuArchive,
  requireArchivedImuDeletesApplied,
} from "./activity-imu-archive.ts";
import { selectActivityImuEvents } from "./activity-imu-scope.ts";
import {
  applyMetricStreamEventsToClickHouse,
  type ClickHouseMetricStreamInsertClient,
  mapMetricStreamEventToClickHouseRow,
  markMetricStreamScopeDeletedInClickHouse,
} from "./clickhouse-sink.ts";
import {
  buildAccountErasureFenceTableSql,
  buildIngestMetricStreamCreateTableSql,
  buildMetricStreamDeleteAcknowledgementTableSql,
  buildMetricStreamDeleteScopeTableSql,
  buildMotionSampleEvidenceTableSql,
  buildProviderDataGenerationTableSql,
  METRIC_STREAM_TABLE,
  MOTION_SAMPLE_EVIDENCE_TABLE,
} from "./clickhouse-table.ts";
import {
  createMetricStreamDeletedEvent,
  createMetricStreamEvent,
  type MetricStreamRowInput,
} from "./events.ts";

let context: TestContext;
let activityId: string;
let groupId: string;
const providerId = "activity-imu-scope-test";

beforeAll(async () => {
  context = await setupTestDatabase();
  await ensureProvider(context.db, providerId, "Motion scope test");
  const [completed] = await context.db
    .insert(activity)
    .values({
      providerId,
      userId: TEST_USER_ID,
      externalId: randomUUID(),
      canonicalType: "cycling",
      providerType: "cycling",
      startedAt: new Date("2026-09-10T12:00:00Z"),
      endedAt: new Date("2026-09-10T13:00:00Z"),
    })
    .returning({ id: activity.id, groupId: activity.groupId });
  if (!completed) throw new Error("Expected completed activity fixture");
  activityId = completed.id;
  groupId = completed.groupId;
  await context.db.insert(activity).values({
    providerId,
    userId: TEST_USER_ID,
    externalId: randomUUID(),
    canonicalType: "cycling",
    providerType: "cycling",
    startedAt: new Date("2026-09-10T14:00:00Z"),
    endedAt: null,
  });
}, 60_000);

afterAll(async () => {
  await context?.cleanup();
});

function reading(overrides: Partial<MetricStreamRowInput> = {}) {
  return createMetricStreamEvent(
    {
      userId: TEST_USER_ID,
      providerId,
      externalId: randomUUID(),
      sourceType: "api",
      deviceId: "Wrist",
      recordedAt: "2026-09-10T12:15:00Z",
      channel: "imu",
      vector: [0, 0, 1, 0, 0, 1],
      ...overrides,
    },
    "1000000000000000",
  );
}

it("admits only internally attributed or continuous readings within an owned completed activity", async () => {
  const attached = reading({ activityId, recordedAt: "2026-09-10T13:00:00Z" });
  const continuous = reading();

  const selected = await selectActivityImuEvents(context.db, [
    attached,
    continuous,
    reading({ activityId: randomUUID() }),
    reading({ userId: randomUUID() }),
    reading({ recordedAt: "2026-09-10T11:59:59.999Z" }),
    reading({ recordedAt: "2026-09-10T13:00:00.001Z" }),
    reading({ recordedAt: "2026-09-10T14:15:00Z" }),
    reading({ channel: "accel", vector: [0, 0, 1] }),
  ]);

  expect(selected).toEqual(new Set([attached, continuous]));
});

it("limits archive admission to the selected activity group for the selected owner", async () => {
  const sample = reading();
  await expect(
    selectActivityImuEvents(context.db, [sample], { userId: TEST_USER_ID, groupId }),
  ).resolves.toEqual(new Set([sample]));
  await expect(
    selectActivityImuEvents(context.db, [sample], { userId: TEST_USER_ID, groupId: randomUUID() }),
  ).resolves.toEqual(new Set());
  await expect(
    selectActivityImuEvents(context.db, [sample], { userId: randomUUID(), groupId }),
  ).resolves.toEqual(new Set());
});

it("keeps scoped IMU replay and narrow live evidence consistent through deletion and archive retry", async () => {
  const clickHouse = createClickHouseClientFromEnv();
  if (!clickHouse.insert) throw new Error("Expected ClickHouse insert client");
  const rawInsert = clickHouse.insert.bind(clickHouse);
  const testSchema = `activity_imu_${randomUUID().replaceAll("-", "")}`;
  const move = (query: string) => query.replaceAll("ingest.", `${testSchema}.`);
  const sink = {
    command: (options) => clickHouse.command({ ...options, query: move(options.query) }),
    query: (options) => clickHouse.query({ ...options, query: move(options.query) }),
    insert: (options) => rawInsert({ ...options, table: move(options.table) }),
  } satisfies ClickHouseMetricStreamInsertClient;
  try {
    await clickHouse.command({ query: `CREATE DATABASE ${testSchema}` });
    for (const ddl of [
      buildIngestMetricStreamCreateTableSql(),
      buildMotionSampleEvidenceTableSql(),
      buildAccountErasureFenceTableSql(),
      buildMetricStreamDeleteScopeTableSql(),
      buildMetricStreamDeleteAcknowledgementTableSql(),
      buildProviderDataGenerationTableSql(),
      buildSensorMotionSampleTableSql().replace("analytics.", "ingest."),
    ]) {
      await clickHouse.command({ query: move(ddl) });
    }
    const live = reading({ activityId });
    const outside = reading({ recordedAt: "2026-09-10T15:00:00Z" });
    const archived = reading({ deviceId: "Ankle", recordedAt: "2026-09-10T12:20:00Z" });
    const deleted = reading({ deviceId: "Deleted", externalId: "retired-imu-row" });
    const withdrawnLive = reading({
      externalId: "retired-imu-row",
      recordedAt: "2026-09-10T12:17:00Z",
    });
    const deletion = createMetricStreamDeletedEvent(
      { userId: TEST_USER_ID, providerId, channel: "imu", externalId: "retired-imu-row" },
      "1000000000000001",
    );
    const conflictingArchiveCopy = { ...live, vector: [1, 0, 0, 0, 0, 1] };
    const bytes = gzipSync(
      [archived, deleted, deletion, conflictingArchiveCopy]
        .map((event) => JSON.stringify(event))
        .join("\n"),
    );
    await applyMetricStreamEventsToClickHouse(sink, [live, outside, withdrawnLive], undefined, {
      select: (batch) => selectActivityImuEvents(context.db, batch),
    });
    const { samples, deleteIds } = await readActivityImuArchive(Readable.from(bytes), TEST_USER_ID);
    await expect(requireArchivedImuDeletesApplied(sink, deleteIds)).rejects.toThrow(
      "Wait for the metric stream sink to apply archived IMU deletes before replay",
    );
    await markMetricStreamScopeDeletedInClickHouse(
      sink,
      deletion.scope,
      deletion.eventId,
      deletion.operationRevision,
    );
    await requireArchivedImuDeletesApplied(sink, deleteIds);
    // Simulate a previous replay that inserted the old row before its delete check completed.
    await sink.insert({
      table: METRIC_STREAM_TABLE,
      values: [mapMetricStreamEventToClickHouseRow(deleted)],
      format: "JSONEachRow",
      clickhouse_settings: { date_time_input_format: "best_effort" },
    });
    const eligible = await selectActivityImuEvents(context.db, samples, {
      userId: TEST_USER_ID,
      groupId,
    });
    const { reconcile, inserts } = await planArchivedImuBatch(sink.query, TEST_USER_ID, eligible);
    await applyMetricStreamEventsToClickHouse(sink, reconcile, undefined, {
      select: async () => new Set(reconcile),
      archiveInserts: inserts,
    });
    const model = renderDbtModelSql(readModelSql("sensor_motion_sample.sql"), {
      isIncremental: false,
    }).replaceAll(
      "{{ source('ingest', 'metric_stream_freshness') }}",
      `${testSchema}.metric_stream`,
    );
    await clickHouse.command({ query: `INSERT INTO ${testSchema}.sensor_motion_sample ${model}` });
    const result = await clickHouse.query({
      query: `SELECT id, activity_id, vector FROM ${testSchema}.sensor_motion_sample
        FINAL WHERE _peerdb_is_deleted = 0 ORDER BY recorded_at`,
      format: "JSONEachRow",
    });
    expect(await result.json()).toEqual([
      { id: live.id, activity_id: activityId, vector: live.vector },
      { id: archived.id, activity_id: null, vector: archived.vector },
    ]);
    const evidence = await sink.query({
      query: `SELECT id, vector FROM ${MOTION_SAMPLE_EVIDENCE_TABLE}
        FINAL WHERE is_deleted = 0 ORDER BY recorded_at`,
      format: "JSONEachRow",
    });
    expect(await evidence.json()).toEqual([
      { id: live.id, vector: [] },
      { id: outside.id, vector: [] },
    ]);
  } finally {
    await clickHouse.command({ query: `DROP DATABASE IF EXISTS ${testSchema} SYNC` });
    await clickHouse.close?.();
  }
});
