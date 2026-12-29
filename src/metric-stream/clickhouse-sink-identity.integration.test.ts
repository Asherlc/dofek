import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { type ClickHouseClient, createClickHouseClientFromEnv } from "../db/clickhouse.ts";
import { buildClickHouseBootstrapStatementsForNativeMetricStream } from "../db/clickhouse-metric-stream-bootstrap.ts";
import {
  applyMetricStreamEventsToClickHouse,
  type ClickHouseMetricStreamInsertClient,
  mapMetricStreamEventToClickHouseRow,
  markMetricStreamScopesDeletedInClickHouse,
} from "./clickhouse-sink.ts";
import {
  ACCOUNT_ERASURE_FENCE_TABLE,
  METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE,
  METRIC_STREAM_DELETE_SCOPE_TABLE,
  METRIC_STREAM_TABLE,
  MOTION_SAMPLE_EVIDENCE_TABLE,
  PROVIDER_DATA_GENERATION_TABLE,
} from "./clickhouse-table.ts";
import {
  createMetricStreamDeletedEvent,
  createMetricStreamEvent,
  type MetricStreamRowInput,
  metricStreamEventV2Schema,
} from "./events.ts";

const operationRevision = "1000000000000000";
function createCurrentMetricStreamEvent(
  row: MetricStreamRowInput & { id?: string },
  revision = operationRevision,
) {
  return row.id === undefined
    ? createMetricStreamEvent(row, revision)
    : metricStreamEventV2Schema.parse({ ...row, version: 2, operationRevision: revision });
}
const createCurrentMetricStreamDeletedEvent = (
  scope: Parameters<typeof createMetricStreamDeletedEvent>[0],
  revision = operationRevision,
) => createMetricStreamDeletedEvent(scope, revision);
function assertInsertCapable(
  client: ClickHouseClient,
): asserts client is ClickHouseClient & ClickHouseMetricStreamInsertClient {
  if (typeof client.insert !== "function") throw new Error("ClickHouse client must support insert");
}

describe("metric stream scoped deletion identity (integration)", () => {
  const client = createClickHouseClientFromEnv();
  assertInsertCapable(client);
  beforeAll(async () => {
    for (const statement of buildClickHouseBootstrapStatementsForNativeMetricStream(""))
      await client.command({ query: statement });
  });
  afterAll(async () => {
    await client.close?.();
  });

  it("keeps six-axis evidence narrow and applies exact deletion, replay, and write fences", async () => {
    const userId = randomUUID();
    const fencedUserId = randomUUID();
    const fencedUserHash = createHash("sha256").update(fencedUserId).digest("hex");
    const providerId = "apple_motion";
    const activityId = randomUUID();
    const sample = (overrides: Partial<MetricStreamRowInput> = {}) =>
      createCurrentMetricStreamEvent({
        userId,
        providerId,
        generation: 1,
        activityId,
        deviceId: "motion-sensor",
        externalId: "motion:1",
        recordedAt: "2026-12-03T12:00:00.001Z",
        sourceType: "ble",
        channel: "imu",
        vector: [1, 2, 3, 4, 5, 6],
        scalar: 42,
        point: "SRID=4326;POINT(1 2)",
        metadata: { motionDeviceType: "whoop", privateAttribute: "omit" },
        ...overrides,
      });
    const removed = sample();
    const sibling = sample({
      externalId: "motion:2",
      recordedAt: "2026-12-03T12:00:00.021Z",
      metadata: { motionDeviceType: "unrecognized" },
    });
    const stale = sample({ externalId: "motion:stale", generation: 0 });
    const fenced = sample({ userId: fencedUserId });
    const late = sample({ recordedAt: "2026-12-03T12:00:00.041Z" });
    const deletion = createCurrentMetricStreamDeletedEvent(
      { userId, providerId, channel: "imu", externalId: removed.externalId },
      "1000000000000001",
    );
    const readEvidence = async (isDeleted: 0 | 1) => {
      const result = await client.query({
        query: `SELECT id, user_id, provider_id, toString(generation) AS generation, channel,
          activity_id, external_id, device_id, source_type, toString(recorded_at) AS recorded_at,
          toString(version) AS version, scalar, vector, point, metadata
          FROM ${MOTION_SAMPLE_EVIDENCE_TABLE} FINAL
          WHERE user_id IN {userIds:Array(UUID)} AND is_deleted = {isDeleted:Int8}
          ORDER BY recorded_at`,
        query_params: { userIds: [userId, fencedUserId], isDeleted },
        format: "JSONEachRow",
      });
      return result.json();
    };

    try {
      expect(await applyMetricStreamEventsToClickHouse(client, [removed, sibling])).toBe(0);
      expect(await applyMetricStreamEventsToClickHouse(client, [removed])).toBe(0);
      const canonical = await client.query({
        query: `SELECT id FROM ${METRIC_STREAM_TABLE} WHERE user_id = {userId:UUID}`,
        query_params: { userId },
        format: "JSONEachRow",
      });
      expect(await canonical.json()).toEqual([]);
      const expected = {
        id: removed.id,
        user_id: userId,
        provider_id: providerId,
        generation: "1",
        activity_id: activityId,
        channel: "imu",
        external_id: removed.externalId,
        device_id: removed.deviceId,
        source_type: "ble",
        recorded_at: "2026-12-03 12:00:00.001000",
        version: "2000000000000001",
        scalar: null,
        vector: [],
        point: "",
        metadata: '{"motionDeviceType":"whoop"}',
      };
      const expectedSibling = {
        ...expected,
        id: sibling.id,
        external_id: sibling.externalId,
        recorded_at: "2026-12-03 12:00:00.021000",
        metadata: "null",
      };
      expect(await readEvidence(0)).toEqual([expected, expectedSibling]);
      for (const invalidPayload of [
        { scalar: 42 },
        { vector: [1, 2, 3, 4, 5, 6] },
        { point: "SRID=4326;POINT(1 2)" },
        { metadata: '{"motionDeviceType":"whoop","privateAttribute":"omit"}' },
        { channel: "accelerometer" },
      ]) {
        await expect(
          client.insert({
            table: MOTION_SAMPLE_EVIDENCE_TABLE,
            format: "JSONEachRow",
            values: [{ ...expected, ...invalidPayload }],
          }),
        ).rejects.toThrow("narrow_motion_payload");
      }

      await applyMetricStreamEventsToClickHouse(client, [deletion]);
      expect(await readEvidence(0)).toEqual([expectedSibling]);
      await applyMetricStreamEventsToClickHouse(client, [removed, late]);
      expect(await readEvidence(0)).toEqual([expectedSibling]);

      await client.command({
        query: `INSERT INTO ${PROVIDER_DATA_GENERATION_TABLE} (user_id, provider_id, generation)
          VALUES ({userId:UUID}, {providerId:String}, 1)`,
        query_params: { userId, providerId },
      });
      await client.command({
        query: `INSERT INTO ${ACCOUNT_ERASURE_FENCE_TABLE} (user_hash) VALUES ({hash:String})`,
        query_params: { hash: fencedUserHash },
      });
      await applyMetricStreamEventsToClickHouse(client, [stale, fenced]);
      expect(await readEvidence(0)).toEqual([expectedSibling]);
      const tombstones = z.array(z.object({ id: z.uuid() })).parse(await readEvidence(1));
      expect(tombstones.map(({ id }) => id).sort()).toEqual([removed.id, late.id, stale.id].sort());
    } finally {
      for (const table of [METRIC_STREAM_TABLE, MOTION_SAMPLE_EVIDENCE_TABLE]) {
        await client.command({
          query: `ALTER TABLE ${table}
            DELETE WHERE user_id IN {userIds:Array(UUID)} SETTINGS mutations_sync = 1`,
          query_params: { userIds: [userId, fencedUserId] },
        });
      }
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_DELETE_SCOPE_TABLE}
          DELETE WHERE user_id = {userId:UUID} SETTINGS mutations_sync = 1`,
        query_params: { userId },
      });
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE}
          DELETE WHERE event_id = {eventId:UUID} SETTINGS mutations_sync = 1`,
        query_params: { eventId: deletion.eventId },
      });
      await client.command({
        query: `ALTER TABLE ${PROVIDER_DATA_GENERATION_TABLE}
          DELETE WHERE user_id = {userId:UUID} SETTINGS mutations_sync = 1`,
        query_params: { userId },
      });
      await client.command({
        query: `ALTER TABLE ${ACCOUNT_ERASURE_FENCE_TABLE}
          DELETE WHERE user_hash = {hash:String} SETTINGS mutations_sync = 1`,
        query_params: { hash: fencedUserHash },
      });
    }
  });

  it("prunes unrelated identities while applying a scoped deletion", async () => {
    const userId = randomUUID();
    const otherUserId = randomUUID();
    const activityId = randomUUID();
    const queryId = randomUUID();
    const fixtureRows = 65_536;
    try {
      await client.command({
        query: `INSERT INTO ${METRIC_STREAM_TABLE}
          (id, user_id, activity_id, provider_id, recorded_at, channel, scalar)
          SELECT reinterpretAsUUID(MD5(concat(toString({userId:UUID}), toString(number)))),
            if(number % 16 = 0, {userId:UUID}, {otherUserId:UUID}),
            {activityId:UUID}, 'identity-pruning-test',
            toDateTime64('2026-06-08 12:00:00', 6), 'heart_rate', 72
          FROM numbers(${fixtureRows})`,
        query_params: { userId, otherUserId, activityId },
      });
      await markMetricStreamScopesDeletedInClickHouse(
        {
          command: (options) =>
            client.command({
              ...options,
              ...(options.query.startsWith(`INSERT INTO ${METRIC_STREAM_TABLE} (`)
                ? {
                    query_id: queryId,
                    clickhouse_settings: {
                      ...options.clickhouse_settings,
                      log_query_views: 1,
                    },
                  }
                : {}),
            }),
        },
        [createCurrentMetricStreamDeletedEvent({ userId, activityId })],
      );
      const result = await client.query({
        query: `SELECT user_id, countIf(is_deleted = 1) AS deleted,
            countIf(is_deleted = 0) AS live
          FROM ${METRIC_STREAM_TABLE} FINAL
          WHERE user_id IN {users:Array(UUID)} GROUP BY user_id`,
        query_params: { users: [userId, otherUserId] },
        format: "JSONEachRow",
      });
      const counts = z
        .array(
          z.object({
            user_id: z.string(),
            deleted: z.coerce.number(),
            live: z.coerce.number(),
          }),
        )
        .parse(await result.json());
      expect(counts).toEqual(
        expect.arrayContaining([
          { user_id: userId, deleted: fixtureRows / 16, live: 0 },
          { user_id: otherUserId, deleted: 0, live: (fixtureRows * 15) / 16 },
        ]),
      );

      await client.command({ query: "SYSTEM FLUSH LOGS" });
      // query_log read_rows includes materialized-view reads; subtract query_views_log to measure source rows only.
      const stats = await client.query({
        query: `SELECT read_rows - (SELECT sum(read_rows) FROM system.query_views_log WHERE initial_query_id={queryId:String} AND status='QueryFinish') AS source_rows
          FROM system.query_log WHERE query_id={queryId:String} AND type='QueryFinish'`,
        query_params: { queryId },
        format: "JSONEachRow",
      });
      const reads = z
        .array(z.object({ source_rows: z.coerce.number().positive() }))
        .parse(await stats.json());
      expect(reads).toHaveLength(1);
      expect(reads[0]?.source_rows).toBeLessThan(fixtureRows / 2);
    } finally {
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_TABLE} DELETE
          WHERE user_id IN {users:Array(UUID)} SETTINGS mutations_sync = 1`,
        query_params: { users: [userId, otherUserId] },
      });
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_DELETE_SCOPE_TABLE} DELETE
          WHERE user_id = {userId:UUID} SETTINGS mutations_sync = 1`,
        query_params: { userId },
      });
    }
  });

  it("bounds candidate reads for a multi-scope deletion", async () => {
    const userId = randomUUID();
    const providerId = `candidate-read-bound-${userId}`;
    const fixtureRows = 8_192;
    const deleteScopes = 101;
    const queryIds: string[] = [];
    const rows = Array.from({ length: fixtureRows }, (_, index) =>
      createCurrentMetricStreamEvent({
        userId,
        providerId,
        externalId: index < deleteScopes ? `scope-${index}` : `unmatched-${index}`,
        recordedAt: "2026-06-08T12:00:00.000Z",
        sourceType: "api",
        channel: "heart_rate",
        scalar: index,
      }),
    );
    const deletes = Array.from({ length: deleteScopes }, (_, index) =>
      createCurrentMetricStreamDeletedEvent(
        { userId, providerId, externalId: `scope-${index}` },
        "1000000000000001",
      ),
    );
    const profiledClient: ClickHouseMetricStreamInsertClient = {
      command: (options) => {
        if (options.query.startsWith(`INSERT INTO ${METRIC_STREAM_TABLE} (`)) {
          const ownedQueryId =
            "query_id" in options && typeof options.query_id === "string"
              ? options.query_id
              : undefined;
          const queryId = ownedQueryId ?? randomUUID();
          queryIds.push(queryId);
          return client.command({
            ...options,
            ...(ownedQueryId === undefined ? { query_id: queryId } : {}),
            clickhouse_settings: {
              ...options.clickhouse_settings,
              log_queries: 1,
              log_profile_events: 1,
            },
          });
        }
        return client.command(options);
      },
      insert: (options) => client.insert(options),
    };

    try {
      await applyMetricStreamEventsToClickHouse(client, rows);
      await markMetricStreamScopesDeletedInClickHouse(profiledClient, deletes);
      const result = await client.query({
        query: `SELECT countIf(is_deleted = 1) AS deleted, countIf(is_deleted = 0) AS live
          FROM ${METRIC_STREAM_TABLE} FINAL WHERE user_id = {userId:UUID}`,
        query_params: { userId },
        format: "JSONEachRow",
      });
      expect(
        z
          .array(z.object({ deleted: z.coerce.number(), live: z.coerce.number() }))
          .parse(await result.json()),
      ).toEqual([{ deleted: deleteScopes, live: fixtureRows - deleteScopes }]);
      const states = await client.query({
        query: `SELECT id, is_deleted FROM ${METRIC_STREAM_TABLE} FINAL
          WHERE user_id = {userId:UUID} ORDER BY id`,
        query_params: { userId },
        format: "JSONEachRow",
      });
      const actualStates = z
        .array(z.object({ id: z.uuid(), is_deleted: z.number() }))
        .parse(await states.json());
      const actualDeletedIds = actualStates
        .filter(({ is_deleted }) => is_deleted === 1)
        .map(({ id }) => id)
        .sort();
      const actualPreservedIds = actualStates
        .filter(({ is_deleted }) => is_deleted === 0)
        .map(({ id }) => id)
        .sort();
      expect(actualDeletedIds).toEqual(
        rows
          .slice(0, deleteScopes)
          .map(({ id }) => id)
          .sort(),
      );
      expect(actualPreservedIds).toEqual(
        rows
          .slice(deleteScopes)
          .map(({ id }) => id)
          .sort(),
      );

      expect(queryIds).toHaveLength(2);
      expect(new Set(queryIds).size).toBe(queryIds.length);
      await client.command({ query: "SYSTEM FLUSH LOGS" });
      const profile = await client.query({
        query: `SELECT query_id, read_rows FROM system.query_log
          WHERE query_id IN {queryIds:Array(String)} AND type = 'QueryFinish'`,
        query_params: { queryIds },
        format: "JSONEachRow",
      });
      const profiles = z
        .array(z.object({ query_id: z.string().min(1), read_rows: z.coerce.number().positive() }))
        .parse(await profile.json());
      expect(profiles).toHaveLength(queryIds.length);
      expect(new Set(profiles.map(({ query_id }) => query_id))).toEqual(new Set(queryIds));
      expect(
        profiles.reduce((total, { read_rows }) => total + read_rows, 0),
        JSON.stringify({ queryIds, profiles }),
      ).toBeLessThanOrEqual(fixtureRows * 6);
    } finally {
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_TABLE} DELETE
          WHERE user_id = {userId:UUID} SETTINGS mutations_sync = 1`,
        query_params: { userId },
      });
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_DELETE_SCOPE_TABLE} DELETE
          WHERE user_id = {userId:UUID} SETTINGS mutations_sync = 1`,
        query_params: { userId },
      });
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE} DELETE
          WHERE event_id IN {ids:Array(UUID)} SETTINGS mutations_sync = 1`,
        query_params: { ids: deletes.map((event) => event.eventId) },
      });
    }
  });

  it("keeps combined deletion scopes bound to their matching latest identities", async () => {
    const userId = randomUUID();
    const providerId = `combined-scope-${userId}`;
    const deletionRevision = "1000000000000001";
    const makeRow = (
      channel: string,
      externalId: string | null,
      recordedAt = "2026-06-08T12:00:00.000Z",
      id = randomUUID(),
    ) =>
      createCurrentMetricStreamEvent(
        { id, userId, providerId, channel, externalId, recordedAt, sourceType: "api", scalar: 72 },
        operationRevision,
      );
    const deleted = [
      makeRow("A", "X"),
      makeRow("B", "Y"),
      makeRow("nullable", null),
      makeRow("bounded", "at-start", "2026-06-08T12:00:00.000Z"),
      makeRow("overlap", "overlap-id"),
    ];
    const preserved = [
      makeRow("A", "Y"),
      makeRow("B", "X"),
      makeRow("bounded", "at-end", "2026-06-08T12:00:01.000Z"),
    ];
    const movedOutId = randomUUID();
    const movedOutBefore = makeRow("A", "X", undefined, movedOutId);
    const movedOutAfter = makeRow("C", "outside", undefined, movedOutId);
    const movedOut = [movedOutBefore, movedOutAfter];
    const movedInId = randomUUID();
    const movedInBefore = makeRow("C", "outside", undefined, movedInId);
    const movedInAfter = makeRow("B", "Y", undefined, movedInId);
    const movedIn = [movedInBefore, movedInAfter];
    const rows = [...deleted, ...preserved, ...movedOut, ...movedIn];
    const deleteScopes = [
      { userId, providerId, channel: "A", externalId: "X" },
      { userId, providerId, channel: "B", externalId: "Y" },
      { userId, providerId, channel: "nullable", externalId: null },
      {
        userId,
        providerId,
        channel: "bounded",
        recordedAtStart: "2026-06-08T12:00:00.000Z",
        recordedAtEnd: "2026-06-08T12:00:01.000Z",
      },
      { userId, providerId, channel: "overlap" },
      { userId, providerId, externalId: "overlap-id" },
    ].map((scope) => createCurrentMetricStreamDeletedEvent(scope, deletionRevision));

    try {
      await client.insert({
        table: METRIC_STREAM_TABLE,
        values: rows.map((row, index) => ({
          ...mapMetricStreamEventToClickHouseRow(row),
          ingested_at: `2026-06-08T12:00:00.${String(index).padStart(9, "0")}Z`,
        })),
        format: "JSONEachRow",
        clickhouse_settings: { date_time_input_format: "best_effort" },
      });
      await markMetricStreamScopesDeletedInClickHouse(client, deleteScopes);
      const result = await client.query({
        query: `SELECT id, argMax(is_deleted, tuple(version, ingested_at)) AS is_deleted
          FROM ${METRIC_STREAM_TABLE} WHERE user_id = {userId:UUID}
          GROUP BY id ORDER BY id`,
        query_params: { userId },
        format: "JSONEachRow",
      });
      const actual = z
        .array(z.object({ id: z.uuid(), is_deleted: z.number() }))
        .parse(await result.json());
      const actualDeleted = actual
        .filter(({ is_deleted }) => is_deleted === 1)
        .map(({ id }) => id)
        .sort();
      const actualPreserved = actual
        .filter(({ is_deleted }) => is_deleted === 0)
        .map(({ id }) => id)
        .sort();
      expect(actualDeleted).toEqual([...deleted, movedInAfter].map(({ id }) => id).sort());
      expect(actualPreserved).toEqual([...preserved, movedOutAfter].map(({ id }) => id).sort());
    } finally {
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_TABLE} DELETE
          WHERE user_id = {userId:UUID} SETTINGS mutations_sync = 1`,
        query_params: { userId },
      });
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_DELETE_SCOPE_TABLE} DELETE
          WHERE user_id = {userId:UUID} SETTINGS mutations_sync = 1`,
        query_params: { userId },
      });
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE} DELETE
          WHERE event_id IN {ids:Array(UUID)} SETTINGS mutations_sync = 1`,
        query_params: { ids: deleteScopes.map((event) => event.eventId) },
      });
    }
  });

  it.each(["channel", "externalId", "scalar"] as const)(
    "resolves the latest %s correction with native timestamp precision",
    async (field) => {
      const userId = randomUUID();
      const event = createCurrentMetricStreamEvent({
        id: randomUUID(),
        userId,
        providerId: "identity-correction-test",
        recordedAt: "2026-06-08T12:00:00.000001Z",
        sourceType: "api",
        channel: "heart_rate",
        externalId: "original",
        scalar: 72,
      });
      const changes = { channel: "power", externalId: "moved", scalar: 81 };
      const latest = { ...event, [field]: changes[field] };
      const scope = {
        userId,
        providerId: event.providerId,
        channel: event.channel,
        externalId: event.externalId,
        recordedAtStart: "2026-06-08T12:00:00.000Z",
        recordedAtEnd: "2026-06-08T12:00:01.000Z",
      };
      await client.command({ query: `SYSTEM STOP MERGES ${METRIC_STREAM_TABLE}` });
      try {
        for (const [index, row] of [event, latest].entries()) {
          await client.insert({
            table: METRIC_STREAM_TABLE,
            values: [
              {
                ...mapMetricStreamEventToClickHouseRow(row),
                version: 3,
                ingested_at: `2026-06-08T12:00:00.00000000${index}Z`,
              },
            ],
            format: "JSONEachRow",
            clickhouse_settings: { date_time_input_format: "best_effort" },
          });
        }
        await markMetricStreamScopesDeletedInClickHouse(client, [
          createCurrentMetricStreamDeletedEvent(scope),
        ]);
        const result = await client.query({
          query: `SELECT latest.1 AS channel, latest.2 AS external_id,
              latest.3 AS scalar, latest.4 AS is_deleted,
              toString(toUnixTimestamp64Micro(latest.5)) AS recorded_microseconds,
              deleted_count
            FROM (SELECT argMax(tuple(channel, external_id, scalar, is_deleted, recorded_at),
                tuple(version, ingested_at)) AS latest,
                countIf(is_deleted = 1) AS deleted_count
              FROM ${METRIC_STREAM_TABLE} WHERE id = {id:UUID})`,
          query_params: { id: event.id },
          format: "JSONEachRow",
        });
        const rows = z
          .array(
            z.object({
              channel: z.string(),
              external_id: z.string(),
              scalar: z.number(),
              is_deleted: z.number(),
              recorded_microseconds: z.string(),
              deleted_count: z.coerce.number(),
            }),
          )
          .parse(await result.json());
        expect(rows).toEqual([
          {
            channel: latest.channel,
            external_id: latest.externalId,
            scalar: latest.scalar,
            is_deleted: field === "scalar" ? 1 : 0,
            recorded_microseconds: (
              BigInt(Date.parse("2026-06-08T12:00:00Z")) * 1000n +
              1n
            ).toString(),
            deleted_count: field === "scalar" ? 1 : 0,
          },
        ]);
      } finally {
        await client.command({ query: `SYSTEM START MERGES ${METRIC_STREAM_TABLE}` });
        await client.command({
          query: `ALTER TABLE ${METRIC_STREAM_TABLE} DELETE
            WHERE user_id = {userId:UUID} SETTINGS mutations_sync = 1`,
          query_params: { userId },
        });
        await client.command({
          query: `ALTER TABLE ${METRIC_STREAM_DELETE_SCOPE_TABLE} DELETE
            WHERE user_id = {userId:UUID} SETTINGS mutations_sync = 1`,
          query_params: { userId },
        });
      }
    },
  );

  it("applies an activity-only scope across users in a mixed scope batch", async () => {
    const activityId = randomUUID();
    const specificUser = randomUUID();
    const events = [0, 1].map((index) =>
      createCurrentMetricStreamEvent(
        {
          userId: randomUUID(),
          providerId: `mixed-scope-${index}`,
          activityId,
          recordedAt: "2026-06-08T12:00:00Z",
          externalId: "sample",
          sourceType: "api",
          channel: "heart_rate",
          scalar: 72,
        },
        "999999999999999",
      ),
    );
    const deletes = [
      createCurrentMetricStreamDeletedEvent({ userId: specificUser, providerId: "unrelated" }),
      createCurrentMetricStreamDeletedEvent({ activityId }),
    ];
    try {
      await applyMetricStreamEventsToClickHouse(client, events);
      await markMetricStreamScopesDeletedInClickHouse(client, deletes);
      const result = await client.query({
        query: `SELECT countIf(is_deleted = 1) AS deleted
          FROM ${METRIC_STREAM_TABLE} FINAL WHERE id IN {ids:Array(UUID)}`,
        query_params: { ids: events.map((event) => event.id) },
        format: "JSONEachRow",
      });
      expect(z.array(z.object({ deleted: z.coerce.number() })).parse(await result.json())).toEqual([
        { deleted: 2 },
      ]);
      const acknowledgements = await client.query({
        query: `SELECT count() AS count FROM ${METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE} FINAL
          WHERE event_id IN {ids:Array(UUID)}`,
        query_params: { ids: deletes.map((event) => event.eventId) },
        format: "JSONEachRow",
      });
      expect(
        z.array(z.object({ count: z.coerce.number() })).parse(await acknowledgements.json()),
      ).toEqual([{ count: 2 }]);
    } finally {
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_TABLE} DELETE
          WHERE activity_id = {activityId:UUID} SETTINGS mutations_sync = 1`,
        query_params: { activityId },
      });
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_DELETE_SCOPE_TABLE} DELETE
          WHERE activity_id = {activityId:UUID} OR user_id = {specificUser:UUID}
          SETTINGS mutations_sync = 1`,
        query_params: { activityId, specificUser },
      });
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE} DELETE
          WHERE event_id IN {ids:Array(UUID)} SETTINGS mutations_sync = 1`,
        query_params: { ids: deletes.map((event) => event.eventId) },
      });
    }
  });

  it("fences only older writes in a mixed batch around a delete revision, even on replay", async () => {
    const userId = randomUUID();
    const providerId = "prewhere-real-test";
    const deletionRevision = "2000000000000001";
    const olderRevision = "2000000000000000";
    const newerRevision = "2000000000000002";
    const deletion = createCurrentMetricStreamDeletedEvent(
      { userId, providerId, channel: "heart_rate", externalId: "scope-1" },
      deletionRevision,
    );
    const older = createCurrentMetricStreamEvent(
      {
        id: randomUUID(),
        userId,
        providerId,
        externalId: "scope-1",
        recordedAt: "2026-06-08T12:00:00.000Z",
        sourceType: "api",
        channel: "heart_rate",
        scalar: 72,
      },
      olderRevision,
    );
    const newer = createCurrentMetricStreamEvent(
      {
        id: randomUUID(),
        userId,
        providerId,
        externalId: "scope-1",
        recordedAt: "2026-06-08T12:00:00.000Z",
        sourceType: "api",
        channel: "heart_rate",
        scalar: 73,
      },
      newerRevision,
    );
    const readStates = async () => {
      const result = await client.query({
        query: `SELECT id, is_deleted FROM ${METRIC_STREAM_TABLE} FINAL
          WHERE id IN {ids:Array(UUID)} ORDER BY id`,
        query_params: { ids: [older.id, newer.id] },
        format: "JSONEachRow",
      });
      const rows = z
        .array(z.object({ id: z.uuid(), is_deleted: z.number() }))
        .parse(await result.json());
      const byId = new Map(rows.map((row) => [row.id, row.is_deleted]));
      return { older: byId.get(older.id), newer: byId.get(newer.id) };
    };

    try {
      await applyMetricStreamEventsToClickHouse(client, [deletion]);
      await applyMetricStreamEventsToClickHouse(client, [older, newer]);
      expect(await readStates()).toEqual({ older: 1, newer: 0 });

      await applyMetricStreamEventsToClickHouse(client, [older, newer]);
      expect(await readStates()).toEqual({ older: 1, newer: 0 });
    } finally {
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_TABLE} DELETE
          WHERE user_id = {userId:UUID} SETTINGS mutations_sync = 1`,
        query_params: { userId },
      });
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_DELETE_SCOPE_TABLE} DELETE
          WHERE user_id = {userId:UUID} SETTINGS mutations_sync = 1`,
        query_params: { userId },
      });
      await client.command({
        query: `ALTER TABLE ${METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE} DELETE
          WHERE event_id = {eventId:UUID} SETTINGS mutations_sync = 1`,
        query_params: { eventId: deletion.eventId },
      });
    }
  });
});
