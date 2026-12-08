import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  applyMetricStreamEventsToClickHouse,
  mapMetricStreamEventToClickHouseRow,
  markMetricStreamScopeDeletedInClickHouse,
  markMetricStreamScopesDeletedInClickHouse,
} from "./clickhouse-sink.ts";
import {
  ACCOUNT_ERASURE_FENCE_TABLE,
  METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE,
  METRIC_STREAM_DELETE_SCOPE_TABLE,
  METRIC_STREAM_PROCESSING_ACKNOWLEDGEMENT_TABLE,
  METRIC_STREAM_TABLE,
  MOTION_SAMPLE_EVIDENCE_TABLE,
  PROVIDER_DATA_GENERATION_TABLE,
} from "./clickhouse-table.ts";
import {
  createMetricStreamBatchCompletedEvent,
  createMetricStreamDeletedEvent,
  type MetricStreamDeletedEventV1,
  type MetricStreamDeleteScopeInput,
  type MetricStreamEventV1,
} from "./events.ts";
import {
  createProcessingMarker,
  expectDeletionAcknowledgementQuery,
  expectMetricStreamInsert,
  firstCommandQuery,
  insertedValues,
  makeActiveGenerationQuery,
  makeEmptyGenerationQuery,
  parseDeletionAcknowledgementInsert,
  processingMarkerFailureCases,
  replacementScopeTestCases,
} from "./test-helpers.ts";

const captureException = vi.hoisted(() => vi.fn());

vi.mock("../lib/error-reporting.ts", () => ({
  captureException,
}));

const heartRateEvent = {
  version: 1,
  id: "10000000-0000-4000-8000-000000000001",
  recordedAt: "2026-06-06T19:00:00.000Z",
  userId: "00000000-0000-4000-8000-000000000001",
  providerId: "apple_health",
  generation: 0,
  externalId: "hk:heart-rate-1",
  deviceId: "Apple Watch",
  sourceType: "api",
  channel: "heart_rate",
  activityId: null,
  scalar: 72,
  vector: null,
  point: null,
  metadata: null,
} satisfies MetricStreamEventV1;

const operationRevision = "1000000000000000";

function createCurrentMetricStreamDeletedEvent(scope: MetricStreamDeleteScopeInput) {
  return createMetricStreamDeletedEvent(scope, operationRevision);
}

afterEach(() => {
  vi.useRealTimers();
  captureException.mockClear();
  vi.doUnmock("../db/clickhouse.ts");
  vi.doUnmock("../db/index.ts");
  vi.doUnmock("../analytics/analytics-query-owner.ts");
  vi.doUnmock("./consumer-readiness.ts");
  vi.doUnmock("./redpanda-consumer.ts");
  vi.resetModules();
});

describe("mapMetricStreamEventToClickHouseRow", () => {
  it("maps optional nullable fields and vector fields into ClickHouse rows", () => {
    const row = mapMetricStreamEventToClickHouseRow({
      ...heartRateEvent,
      activityId: "20000000-0000-4000-8000-000000000001",
      vector: [1, 2, 3],
      point: '{"type":"Point","coordinates":[-122.4,37.8]}',
      metadata: { source: "test" },
    });

    expect(row.external_id).toBe("hk:heart-rate-1");
    expect(row.device_id).toBe("Apple Watch");
    expect(row.activity_id).toBe("20000000-0000-4000-8000-000000000001");
    expect(row.scalar).toBe(72);
    expect(row.vector).toEqual([1, 2, 3]);
    expect(row.metadata).toBe('{"source":"test"}');
    expect(row.point).toBe('{"type":"Point","coordinates":[-122.4,37.8]}');
    expect(row.generation).toBe(0);
    expect(row.version).toBe(0);
  });

  it("normalizes EWKT point events into the GeoJSON string ClickHouse read models expect", () => {
    const row = mapMetricStreamEventToClickHouseRow({
      ...heartRateEvent,
      point: "SRID=4326;POINT(-122.4 37.8)",
    });

    expect(row.point).toBe('{"type":"Point","coordinates":[-122.4,37.8]}');
  });

  it.each([
    {
      label: "omitted optional fields",
      event: {
        version: 1 as const,
        id: "10000000-0000-4000-8000-000000000003",
        recordedAt: "2026-06-06T19:00:00.000Z",
        userId: "00000000-0000-0000-0000-000000000001",
        providerId: "apple_health",
        generation: 0,
        sourceType: "api",
        channel: "heart_rate",
      },
      expectNullable: true,
    },
    { label: "explicit null vector and metadata", event: heartRateEvent, expectNullable: false },
  ])("maps $label into ClickHouse values", ({ event, expectNullable }) => {
    const row = mapMetricStreamEventToClickHouseRow(event);
    expect(row.vector).toEqual([]);
    expect(row.metadata).toBe("null");
    if (expectNullable) {
      expect(row.external_id).toBeNull();
      expect(row.device_id).toBeNull();
      expect(row.activity_id).toBeNull();
      expect(row.scalar).toBeNull();
      expect(row.point).toBeNull();
    }
  });
});

describe("applyMetricStreamEventsToClickHouse", () => {
  it("keeps Kafka heartbeats alive while a ClickHouse write is pending", async () => {
    vi.useFakeTimers();
    let resolveInsert: (() => void) | undefined;
    const insertion = new Promise<void>((resolve) => {
      resolveInsert = resolve;
    });
    const insert = vi.fn(() => insertion);
    const heartbeat = vi.fn(async () => undefined);
    const applying = applyMetricStreamEventsToClickHouse(
      { insert, query: makeEmptyGenerationQuery() },
      [heartRateEvent],
      {
        topic: "metric-stream-v1",
        partition: 2,
        eventOffsets: ["42"],
        heartbeat,
      },
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(insert).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(heartbeat).toHaveBeenCalledOnce();

    resolveInsert?.();
    await applying;

    const heartbeatsAfterCompletion = heartbeat.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(heartbeat).toHaveBeenCalledTimes(heartbeatsAfterCompletion);
  });

  it("fails after a keepalive heartbeat fails during a pending ClickHouse write", async () => {
    vi.useFakeTimers();
    let resolveInsert: (() => void) | undefined;
    const insertion = new Promise<void>((resolve) => {
      resolveInsert = resolve;
    });
    const heartbeatFailure = new Error("Kafka heartbeat failed");
    const heartbeat = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(heartbeatFailure)
      .mockResolvedValue(undefined);
    const applying = applyMetricStreamEventsToClickHouse(
      { insert: vi.fn(() => insertion), query: makeEmptyGenerationQuery() },
      [heartRateEvent],
      {
        topic: "metric-stream-v1",
        partition: 2,
        eventOffsets: ["42"],
        heartbeat,
      },
    );

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(heartbeat).toHaveBeenCalledOnce();
    resolveInsert?.();

    await expect(applying).rejects.toThrow(heartbeatFailure.message);
    expect(captureException).toHaveBeenCalledWith(heartbeatFailure, {
      tags: {
        metricStreamConsumer: "clickhouse-sink",
        metricStreamFailure: "heartbeat",
      },
    });
  });

  it("does not overlap keepalive heartbeats while a previous heartbeat is pending", async () => {
    vi.useFakeTimers();
    let resolveInsert: (() => void) | undefined;
    let resolveHeartbeat: (() => void) | undefined;
    const insertion = new Promise<void>((resolve) => {
      resolveInsert = resolve;
    });
    const pendingHeartbeat = new Promise<void>((resolve) => {
      resolveHeartbeat = resolve;
    });
    const heartbeat = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => pendingHeartbeat)
      .mockResolvedValue(undefined);
    const applying = applyMetricStreamEventsToClickHouse(
      { insert: vi.fn(() => insertion), query: makeEmptyGenerationQuery() },
      [heartRateEvent],
      {
        topic: "metric-stream-v1",
        partition: 2,
        eventOffsets: ["42"],
        heartbeat,
      },
    );

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(heartbeat).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(heartbeat).toHaveBeenCalledOnce();

    resolveHeartbeat?.();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(heartbeat).toHaveBeenCalledTimes(2);

    resolveInsert?.();
    await applying;
  });

  it("applies events without Kafka context", async () => {
    const insert = vi.fn(async () => undefined);

    await expect(
      applyMetricStreamEventsToClickHouse({ insert, query: makeEmptyGenerationQuery() }, [
        heartRateEvent,
      ]),
    ).resolves.toBe(1);
    expect(insert).toHaveBeenCalledOnce();
  });

  it("keeps motion evidence narrow and separate from heart-rate rows", async () => {
    const insert = vi.fn(async () => undefined);
    const motionEvent = {
      ...heartRateEvent,
      id: "10000000-0000-4000-8000-000000000002",
      channel: "imu",
      scalar: 42,
      vector: [1, 2, 3, 4, 5, 6],
      point: '{"type":"Point","coordinates":[-122.4,37.8]}',
      metadata: { motionDeviceType: "whoop", privateAttribute: "omit" },
    } satisfies MetricStreamEventV1;

    const applied = await applyMetricStreamEventsToClickHouse(
      { insert, query: makeEmptyGenerationQuery() },
      [heartRateEvent, motionEvent],
    );

    expect(applied).toBe(1);
    expect(insert).toHaveBeenCalledTimes(2);

    expectMetricStreamInsert(insert, [
      expect.objectContaining({ id: heartRateEvent.id, channel: "heart_rate", scalar: 72 }),
    ]);

    expect(insert).toHaveBeenCalledWith({
      table: MOTION_SAMPLE_EVIDENCE_TABLE,
      values: [
        expect.objectContaining({
          id: motionEvent.id,
          channel: "imu",
          scalar: null,
          vector: [],
          point: "",
          metadata: '{"motionDeviceType":"whoop"}',
        }),
      ],
      format: "JSONEachRow",
      clickhouse_settings: { date_time_input_format: "best_effort" },
    });
  });

  it("binds exact Kafka coordinates to motion evidence by batch position across flushes", async () => {
    const insert = vi.fn(async () => undefined);
    const command = vi.fn(async () => undefined);
    const heartbeat = vi.fn(async () => undefined);
    const firstImu = {
      ...heartRateEvent,
      id: "10000000-0000-4000-8000-000000000002",
      channel: "imu",
    } satisfies MetricStreamEventV1;
    const secondImu = {
      ...heartRateEvent,
      id: "10000000-0000-4000-8000-000000000003",
      channel: "imu",
    } satisfies MetricStreamEventV1;
    const deleted = {
      version: 1,
      eventType: "metric_stream_deleted",
      scope: { activityId: "20000000-0000-4000-8000-000000000001" },
      partitionKey: "activity:20000000-0000-4000-8000-000000000001",
    } satisfies MetricStreamDeletedEventV1;
    const marker = createMetricStreamBatchCompletedEvent(
      {
        operationId: "30000000-0000-4000-8000-000000000001",
        batchId: "mixed-batch",
        datasetKeys: ["recovery"],
      },
      2,
    );
    const firstKafkaTimestamp = String(Date.parse("2026-06-06T12:00:00.000Z"));

    const applied = await applyMetricStreamEventsToClickHouse(
      { command, insert, query: makeEmptyGenerationQuery() },
      [deleted, heartRateEvent, firstImu, marker, secondImu],
      {
        topic: "metric-stream-v1-2026-12",
        partition: 3,
        eventOffsets: ["10", "11", "12", "13", "14"],
        eventTransports: [
          { timestamp: firstKafkaTimestamp },
          { timestamp: firstKafkaTimestamp },
          { timestamp: firstKafkaTimestamp },
          { timestamp: firstKafkaTimestamp },
          { timestamp: String(Number(firstKafkaTimestamp) + 5_000) },
        ],
        heartbeat,
      },
    );

    expect(applied).toBe(1);
    expect(insert).toHaveBeenCalledTimes(3);
    expect(insert).toHaveBeenCalledWith({
      table: MOTION_SAMPLE_EVIDENCE_TABLE,
      values: [
        expect.objectContaining({
          id: firstImu.id,
          recorded_at: heartRateEvent.recordedAt,
          kafka_topic: "metric-stream-v1-2026-12",
          kafka_partition: 3,
          kafka_offset: "12",
          kafka_recorded_at: "2026-06-06T12:00:00.000Z",
        }),
      ],
      format: "JSONEachRow",
      clickhouse_settings: { date_time_input_format: "best_effort" },
    });
    expect(insert).toHaveBeenCalledWith({
      table: MOTION_SAMPLE_EVIDENCE_TABLE,
      values: [
        expect.objectContaining({
          id: secondImu.id,
          kafka_topic: "metric-stream-v1-2026-12",
          kafka_partition: 3,
          kafka_offset: "14",
          kafka_recorded_at: "2026-06-06T12:00:05.000Z",
        }),
      ],
      format: "JSONEachRow",
      clickhouse_settings: { date_time_input_format: "best_effort" },
    });
  });

  it("keeps partition zero and epoch-zero Kafka coordinates", async () => {
    const insert = vi.fn(async () => undefined);
    const motionEvent = {
      ...heartRateEvent,
      id: "10000000-0000-4000-8000-000000000002",
      channel: "imu",
    } satisfies MetricStreamEventV1;

    await applyMetricStreamEventsToClickHouse(
      { insert, query: makeEmptyGenerationQuery() },
      [motionEvent],
      {
        topic: "metric-stream-v1",
        partition: 0,
        eventOffsets: ["0"],
        eventTransports: [{ timestamp: "0" }],
        heartbeat: vi.fn(async () => undefined),
      },
    );

    expect(insert).toHaveBeenCalledWith({
      table: MOTION_SAMPLE_EVIDENCE_TABLE,
      values: [
        expect.objectContaining({
          kafka_topic: "metric-stream-v1",
          kafka_partition: 0,
          kafka_offset: "0",
          kafka_recorded_at: "1970-01-01T00:00:00.000Z",
        }),
      ],
      format: "JSONEachRow",
      clickhouse_settings: { date_time_input_format: "best_effort" },
    });
  });

  it.each([
    { label: "missing", timestamp: null },
    { label: "negative", timestamp: "-1000" },
    { label: "non-numeric", timestamp: "not-a-timestamp" },
    { label: "non-finite", timestamp: "Infinity" },
  ])("leaves kafka_recorded_at null for a $label Kafka timestamp", async ({ timestamp }) => {
    const insert = vi.fn(async () => undefined);
    const motionEvent = {
      ...heartRateEvent,
      id: "10000000-0000-4000-8000-000000000002",
      channel: "imu",
    } satisfies MetricStreamEventV1;

    await applyMetricStreamEventsToClickHouse(
      { insert, query: makeEmptyGenerationQuery() },
      [motionEvent],
      {
        topic: "metric-stream-v1",
        partition: 3,
        eventOffsets: ["42"],
        eventTransports: [{ timestamp }],
        heartbeat: vi.fn(async () => undefined),
      },
    );

    expect(insert).toHaveBeenCalledWith({
      table: MOTION_SAMPLE_EVIDENCE_TABLE,
      values: [
        expect.objectContaining({
          kafka_topic: "metric-stream-v1",
          kafka_partition: 3,
          kafka_offset: "42",
          kafka_recorded_at: null,
        }),
      ],
      format: "JSONEachRow",
      clickhouse_settings: { date_time_input_format: "best_effort" },
    });
  });

  it("does not fabricate Kafka coordinates without a transport position", async () => {
    const insert = vi.fn(async () => undefined);
    const heartbeat = vi.fn(async () => undefined);
    const motionEvent = {
      ...heartRateEvent,
      id: "10000000-0000-4000-8000-000000000002",
      channel: "imu",
    } satisfies MetricStreamEventV1;
    const kafkaTimestamp = String(Date.parse("2026-06-06T12:00:00.000Z"));
    const cases = [
      {
        label: "missing offset",
        context: {
          topic: "metric-stream-v1",
          partition: 3,
          eventOffsets: [],
          eventTransports: [{ timestamp: kafkaTimestamp }],
          heartbeat,
        },
        expected: {
          kafka_topic: null,
          kafka_partition: null,
          kafka_offset: null,
          kafka_recorded_at: null,
        },
      },
      {
        label: "missing transport entry",
        context: {
          topic: "metric-stream-v1",
          partition: 3,
          eventOffsets: ["42"],
          eventTransports: [],
          heartbeat,
        },
        expected: {
          kafka_topic: "metric-stream-v1",
          kafka_partition: 3,
          kafka_offset: "42",
          kafka_recorded_at: null,
        },
      },
      {
        label: "no Kafka context",
        context: undefined,
        expected: {
          kafka_topic: null,
          kafka_partition: null,
          kafka_offset: null,
          kafka_recorded_at: null,
        },
      },
    ];

    for (const { context, expected } of cases) {
      insert.mockClear();
      await applyMetricStreamEventsToClickHouse(
        { insert, query: makeEmptyGenerationQuery() },
        [motionEvent],
        context,
      );
      expect(insert).toHaveBeenCalledWith({
        table: MOTION_SAMPLE_EVIDENCE_TABLE,
        values: [expect.objectContaining(expected)],
        format: "JSONEachRow",
        clickhouse_settings: { date_time_input_format: "best_effort" },
      });
    }
  });

  it("omits full WHOOP wire packets while keeping sensor records and decoded motion evidence", async () => {
    const insert = vi.fn(async () => undefined);
    const sensorRecord = { ...heartRateEvent, providerId: "whoop_ble", channel: "sensor_record" };
    const source = { ...heartRateEvent, providerId: "whoop_ble", scalar: null };
    const packet = { ...source, id: "10000000-0000-4000-8000-000000000002", channel: "imu_packet" };
    const sample = { ...source, id: "10000000-0000-4000-8000-000000000003", channel: "imu" };

    await expect(
      applyMetricStreamEventsToClickHouse({ insert, query: makeEmptyGenerationQuery() }, [
        packet,
        sensorRecord,
        sample,
      ]),
    ).resolves.toBe(1);
    expectMetricStreamInsert(insert, [expect.objectContaining({ channel: "sensor_record" })]);
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        table: MOTION_SAMPLE_EVIDENCE_TABLE,
        values: [expect.objectContaining({ id: sample.id, channel: "imu" })],
      }),
    );
    expect(insert).toHaveBeenCalledTimes(2);
  });

  it("does not schedule heartbeats when Kafka context is absent", async () => {
    vi.useFakeTimers();
    let resolveInsert: (() => void) | undefined;
    const insertion = new Promise<void>((resolve) => {
      resolveInsert = resolve;
    });
    const applying = applyMetricStreamEventsToClickHouse(
      { insert: vi.fn(() => insertion), query: makeEmptyGenerationQuery() },
      [heartRateEvent],
    );

    await vi.advanceTimersByTimeAsync(3_000);
    resolveInsert?.();

    await expect(applying).resolves.toBe(1);
  });

  it("does not query ClickHouse for an empty batch", async () => {
    const insert = vi.fn(async () => undefined);
    const query = makeEmptyGenerationQuery();

    await expect(applyMetricStreamEventsToClickHouse({ insert, query }, [])).resolves.toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    { channel: "imu", tables: [METRIC_STREAM_TABLE, MOTION_SAMPLE_EVIDENCE_TABLE] },
    { channel: "heart_rate", tables: [METRIC_STREAM_TABLE] },
  ])("tombstones $channel only in its possible storage tables", async ({ channel, tables }) => {
    const command = vi.fn(async () => undefined);
    await markMetricStreamScopeDeletedInClickHouse(
      { command, insert: vi.fn(async () => undefined) },
      { userId: heartRateEvent.userId, channel },
    );
    expect(command).toHaveBeenCalledTimes(tables.length);
    for (const [index, table] of tables.entries()) {
      expect(command).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({ query: expect.stringContaining(`INSERT INTO ${table} (`) }),
      );
    }
  });

  it("rechecks deletion scopes for already inserted archive rows without inserting them again", async () => {
    const insert = vi.fn(async () => undefined);
    const query = makeEmptyGenerationQuery();
    const previous = {
      ...heartRateEvent,
      id: "10000000-0000-4000-8000-000000000002",
      channel: "imu",
      externalId: "archived-previous",
    } satisfies MetricStreamEventV1;
    const next = {
      ...previous,
      id: "10000000-0000-4000-8000-000000000006",
      externalId: "archived-next",
    };

    await applyMetricStreamEventsToClickHouse({ insert, query }, [previous, next], undefined, {
      select: async () => new Set([previous, next]),
      archiveInserts: new Set([next]),
    });

    expect(insert).toHaveBeenCalledOnce();
    expectMetricStreamInsert(insert, [expect.objectContaining({ id: next.id })]);
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        query_params: expect.objectContaining({
          external_ids: ["archived-previous", "archived-next"],
        }),
      }),
    );
  });

  it.each([
    {
      label: "partly",
      deletedIndexes: [0],
      survivingIds: ["10000000-0000-4000-8000-000000000006"],
    },
    { label: "fully", deletedIndexes: [0, 1], survivingIds: [] },
  ])(
    "rejects $label deleted archived inserts before publishing them",
    async ({ deletedIndexes, survivingIds }) => {
      const insert = vi.fn(async () => undefined);
      const previous = {
        ...heartRateEvent,
        id: "10000000-0000-4000-8000-000000000002",
        channel: "imu",
        externalId: "archived-previous",
      } satisfies MetricStreamEventV1;
      const next = {
        ...previous,
        id: "10000000-0000-4000-8000-000000000006",
        externalId: "archived-next",
      };
      const events = [previous, next];
      let deleteScopeCalls = 0;
      const query = vi.fn(
        async (options: { query: string; query_params?: Record<string, unknown> }) => {
          if (!options.query.includes(METRIC_STREAM_DELETE_SCOPE_TABLE)) {
            return { json: async () => [] };
          }
          deleteScopeCalls += 1;
          return {
            json: async () =>
              deleteScopeCalls === 1
                ? deletedIndexes.map((row_index) => ({ row_index, version: "2" }))
                : [],
          };
        },
      );

      const applied = await applyMetricStreamEventsToClickHouse(
        { insert, query },
        events,
        undefined,
        {
          select: async () => new Set(events),
          archiveInserts: new Set(events),
        },
      );

      expect(applied).toBe(survivingIds.length);
      if (survivingIds.length === 0) {
        expect(insert).not.toHaveBeenCalled();
      } else {
        expectMetricStreamInsert(insert, [expect.objectContaining({ id: survivingIds[0] })]);
      }
      expect(deleteScopeCalls).toBe(2);
      const firstDeleteScopeCall = query.mock.calls
        .map(([options]) => options)
        .filter((options) => options.query.includes(METRIC_STREAM_DELETE_SCOPE_TABLE))[0];
      expect(firstDeleteScopeCall?.query_params).toEqual({
        row_indexes: [0, 1],
        row_user_ids: [heartRateEvent.userId, heartRateEvent.userId],
        provider_ids: [heartRateEvent.providerId, heartRateEvent.providerId],
        activity_ids: [null, null],
        channels: ["imu", "imu"],
        external_ids: ["archived-previous", "archived-next"],
        recorded_ats: [heartRateEvent.recordedAt, heartRateEvent.recordedAt],
        versions: ["0", "0"],
        user_ids: [heartRateEvent.userId],
      });
    },
  );

  it("rechecks tombstones without probing an empty archive insert batch", async () => {
    const insert = vi.fn(async () => undefined);
    const deleteScopeParams: unknown[] = [];
    const query = vi.fn(
      async (options: { query: string; query_params?: Record<string, unknown> }) => {
        if (options.query.includes(METRIC_STREAM_DELETE_SCOPE_TABLE)) {
          deleteScopeParams.push(options.query_params);
        }
        return { json: async () => [] };
      },
    );
    const previous = {
      ...heartRateEvent,
      id: "10000000-0000-4000-8000-000000000002",
      channel: "imu",
      externalId: "archived-previous",
    } satisfies MetricStreamEventV1;

    const applied = await applyMetricStreamEventsToClickHouse(
      { insert, query },
      [previous],
      undefined,
      {
        select: async () => new Set([previous]),
        archiveInserts: new Set(),
      },
    );

    expect(applied).toBe(0);
    expect(insert).not.toHaveBeenCalled();
    expect(deleteScopeParams).toEqual([expect.objectContaining({ row_indexes: [0] })]);
  });

  it("counts only archived inserts that remain in the current generation", async () => {
    const insert = vi.fn(async () => undefined);
    const command = vi.fn(async () => undefined);
    let generationCalls = 0;
    const query = vi.fn(async (options: { query: string }) => {
      if (!options.query.includes(PROVIDER_DATA_GENERATION_TABLE)) {
        return { json: async () => [] };
      }
      generationCalls += 1;
      return {
        json: async () =>
          generationCalls === 1
            ? []
            : [
                {
                  generation: 1,
                  provider_id: heartRateEvent.providerId,
                  user_id: heartRateEvent.userId,
                },
              ],
      };
    });
    const archived = {
      ...heartRateEvent,
      id: "10000000-0000-4000-8000-000000000002",
      channel: "imu",
      externalId: "archived-stale",
    } satisfies MetricStreamEventV1;

    const applied = await applyMetricStreamEventsToClickHouse(
      { command, insert, query },
      [archived],
      undefined,
      {
        select: async () => new Set([archived]),
        archiveInserts: new Set([archived]),
      },
    );

    expect(applied).toBe(0);
    expectMetricStreamInsert(insert, [expect.objectContaining({ id: archived.id })]);
    expect(command).toHaveBeenCalledWith({
      query: expect.stringContaining(`INSERT INTO ${METRIC_STREAM_TABLE} (`),
      query_params: { row_ids: [archived.id] },
    });
  });

  it("flushes rows at the maximum write size before processing the next event", async () => {
    const insert = vi.fn(async () => undefined);
    const heartbeat = vi.fn(async () => undefined);
    const events = Array.from({ length: 1001 }, (_, index) => ({
      ...heartRateEvent,
      id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    }));

    await applyMetricStreamEventsToClickHouse(
      { insert, query: makeEmptyGenerationQuery() },
      events,
      {
        topic: "metric-stream-v1",
        partition: 2,
        eventOffsets: events.map((_, index) => String(index)),
        heartbeat,
      },
    );

    expect(insert).toHaveBeenCalledTimes(2);
    expect(insertedValues(insert, 0)).toHaveLength(1000);
    expect(insertedValues(insert, 1)).toHaveLength(1);
    expect(heartbeat).toHaveBeenCalledTimes(2);
  });

  it("acknowledges a correlated batch only after its rows are applied", async () => {
    const command = vi.fn(async () => undefined);
    const insert = vi.fn(async () => undefined);
    const heartbeat = vi.fn(async () => undefined);
    const query = makeEmptyGenerationQuery();
    const marker = createMetricStreamBatchCompletedEvent(
      {
        operationId: "30000000-0000-4000-8000-000000000001",
        batchId: "heart-rate-1",
        datasetKeys: ["recovery"],
      },
      1,
    );

    const applied = await applyMetricStreamEventsToClickHouse(
      { command, insert, query },
      [heartRateEvent, marker],
      {
        topic: "metric-stream-v1",
        partition: 2,
        eventOffsets: ["41", "42"],
        heartbeat,
      },
    );

    expect(applied).toBe(1);
    expect(insert.mock.invocationCallOrder[0]).toBeLessThan(
      command.mock.invocationCallOrder[0] ?? 0,
    );
    expect(heartbeat.mock.invocationCallOrder[0]).toBeLessThan(
      command.mock.invocationCallOrder[0] ?? 0,
    );
    expect(command).toHaveBeenCalledWith({
      query: expect.stringContaining(
        `INSERT INTO ${METRIC_STREAM_PROCESSING_ACKNOWLEDGEMENT_TABLE}`,
      ),
      query_params: {
        operation_id: "30000000-0000-4000-8000-000000000001",
        batch_id: "heart-rate-1",
        dataset_keys: ["recovery"],
        expected_event_count: 1,
        topic: "metric-stream-v1",
        partition: 2,
        marker_offset: "42",
      },
    });
  });

  const processingMarker = createProcessingMarker();
  it.each(processingMarkerFailureCases)(
    "requires $reason before acknowledging a correlated batch",
    async ({ client, context, error }) => {
      await expect(
        applyMetricStreamEventsToClickHouse(client, [processingMarker], context),
      ).rejects.toThrow(error);
    },
  );

  it("does not acknowledge a correlated batch fenced by account erasure", async () => {
    const command = vi.fn(async () => undefined);
    const query = vi.fn(async () => ({ json: async () => [{ operation_hash: "f".repeat(64) }] }));
    const marker = createMetricStreamBatchCompletedEvent(
      {
        operationId: "30000000-0000-4000-8000-000000000001",
        batchId: "heart-rate-1",
        datasetKeys: ["recovery"],
      },
      1,
    );

    await expect(
      applyMetricStreamEventsToClickHouse(
        { command, insert: vi.fn(async () => undefined), query },
        [marker],
        {
          topic: "metric-stream-v1",
          partition: 2,
          eventOffsets: ["42"],
          heartbeat: vi.fn(async () => undefined),
        },
      ),
    ).resolves.toBe(0);

    expect(query).toHaveBeenCalledOnce();
    expect(command).not.toHaveBeenCalled();
  });

  it("tombstones an event when the provider generation fence advances during insertion", async () => {
    const command = vi.fn(async () => undefined);
    const insert = vi.fn(async () => undefined);
    const query = makeActiveGenerationQuery("1", heartRateEvent.providerId, heartRateEvent.userId);

    const applied = await applyMetricStreamEventsToClickHouse({ command, insert, query }, [
      heartRateEvent,
    ]);

    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        values: [expect.objectContaining({ id: heartRateEvent.id, generation: 0 })],
      }),
    );
    expect(insert.mock.invocationCallOrder[0]).toBeLessThan(query.mock.invocationCallOrder[1] ?? 0);
    expect(command).toHaveBeenCalledWith({
      query: expect.stringContaining(`INSERT INTO ${METRIC_STREAM_TABLE}`),
      query_params: {
        row_ids: [heartRateEvent.id],
      },
    });
    expect(applied).toBe(0);
  });

  it("never writes events for an account with an active erasure fence", async () => {
    const command = vi.fn(async () => undefined);
    const insert = vi.fn(async () => undefined);
    const query = vi.fn(async () => ({
      json: async () => [
        {
          user_hash: createHash("sha256").update(heartRateEvent.userId).digest("hex"),
        },
      ],
    }));

    const applied = await applyMetricStreamEventsToClickHouse({ command, insert, query }, [
      heartRateEvent,
    ]);

    expect(insert).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
    expect(applied).toBe(0);
  });

  it("tombstones events older than the active provider generation fence", async () => {
    const command = vi.fn(async () => undefined);
    const insert = vi.fn(async () => undefined);
    const query = makeActiveGenerationQuery("2", heartRateEvent.providerId, heartRateEvent.userId);

    const applied = await applyMetricStreamEventsToClickHouse({ command, insert, query }, [
      { ...heartRateEvent, generation: 1 },
      {
        ...heartRateEvent,
        generation: 2,
        id: "10000000-0000-4000-8000-000000000005",
      },
    ]);

    expect(applied).toBe(1);
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        values: [
          expect.objectContaining({ generation: 1 }),
          expect.objectContaining({ generation: 2 }),
        ],
      }),
    );
    expect(command).toHaveBeenCalledWith({
      query: expect.stringContaining(`INSERT INTO ${METRIC_STREAM_TABLE}`),
      query_params: {
        row_ids: [heartRateEvent.id],
      },
    });
  });

  it("replays archived v1 deletes without a v2 acknowledgement", async () => {
    const command = vi.fn(async () => undefined);
    const insert = vi.fn(async () => undefined);
    const query = makeEmptyGenerationQuery();
    const archivedDeleteEvent = {
      version: 1,
      eventType: "metric_stream_deleted",
      scope: { activityId: "20000000-0000-4000-8000-000000000001" },
      partitionKey: "activity:20000000-0000-4000-8000-000000000001",
    } satisfies MetricStreamDeletedEventV1;

    const applied = await applyMetricStreamEventsToClickHouse({ command, insert, query }, [
      archivedDeleteEvent,
    ]);

    expect(applied).toBe(0);
    expect(command).toHaveBeenCalledTimes(2);
    expect(firstCommandQuery(command)).toContain(`INSERT INTO ${METRIC_STREAM_TABLE}`);
    expect(firstCommandQuery(command)).toContain(
      `lower(hex(SHA256(toString(latest_row.2)))) NOT IN`,
    );
    expect(firstCommandQuery(command)).toContain(`FROM ${ACCOUNT_ERASURE_FENCE_TABLE} FINAL`);
    expect(insert).not.toHaveBeenCalled();
  });

  it("skips an acknowledged current delete during consumer redelivery", async () => {
    const command = vi.fn(async () => undefined);
    const insert = vi.fn(async () => undefined);
    const query = vi.fn(
      async (_options: {
        query: string;
        query_params?: Record<string, unknown>;
        format: "JSONEachRow";
      }) => ({ json: async () => [{ event_id: deleteEvent.eventId }] }),
    );
    const deleteEvent = createCurrentMetricStreamDeletedEvent({
      userId: heartRateEvent.userId,
      providerId: "garmin-dump",
    });

    const applied = await applyMetricStreamEventsToClickHouse({ command, insert, query }, [
      deleteEvent,
    ]);

    expect(applied).toBe(0);
    expectDeletionAcknowledgementQuery(query, [deleteEvent.eventId]);
    expect(query.mock.calls[0]?.[0]?.query).not.toContain("FINAL");
    expect(command).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });

  it.each([
    { label: "partial", eventCount: 3, acknowledgedIndexes: [1] },
    { label: "fully", eventCount: 3, acknowledgedIndexes: [0, 1, 2] },
    { label: "100-event boundary", eventCount: 100, acknowledgedIndexes: [] },
    { label: "101-event boundary", eventCount: 101, acknowledgedIndexes: [] },
  ])(
    "replays exact unacknowledged IDs for a $label v3 run",
    async ({ eventCount, acknowledgedIndexes }) => {
      const deletes = Array.from({ length: eventCount }, (_, index) =>
        createCurrentMetricStreamDeletedEvent({
          userId: heartRateEvent.userId,
          providerId: heartRateEvent.providerId,
          externalId: `ack-boundary-${index}`,
        }),
      );
      const acknowledgedIds = new Set(
        deletes
          .filter((_, index) => acknowledgedIndexes.includes(index))
          .map(({ eventId }) => eventId),
      );
      const lookups: string[][] = [];
      const query = vi.fn(async (options: { query_params?: Record<string, unknown> }) => ({
        json: async () => {
          const ids = z.array(z.uuid()).parse(options.query_params?.event_ids);
          lookups.push(ids);
          return ids.filter((id) => acknowledgedIds.has(id)).map((event_id) => ({ event_id }));
        },
      }));
      const command = vi.fn(async (_options: { query: string }) => undefined);

      await applyMetricStreamEventsToClickHouse(
        { command, insert: vi.fn(async () => undefined), query },
        deletes,
      );

      const eventIds = deletes.map(({ eventId }) => eventId);
      const expectedLookupBatches = Array.from(
        { length: Math.ceil(eventCount / 100) },
        (_, batch) => eventIds.slice(batch * 100, (batch + 1) * 100),
      );
      const expectedReceiptBatches = expectedLookupBatches
        .map((batch) => batch.filter((eventId) => !acknowledgedIds.has(eventId)))
        .filter((batch) => batch.length > 0);
      expect(lookups).toEqual(expectedLookupBatches);
      expect(
        command.mock.calls
          .map(([options]) => options.query)
          .filter((query) => query.includes(METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE))
          .map(parseDeletionAcknowledgementInsert),
      ).toEqual(expectedReceiptBatches);
      expect(query).toHaveBeenCalledTimes(expectedLookupBatches.length);
      if (expectedReceiptBatches.length === 0) expect(command).not.toHaveBeenCalled();
    },
  );

  it("applies a current delete when no acknowledgement exists", async () => {
    const command = vi.fn(async () => undefined);
    const insert = vi.fn(async () => undefined);
    const query = vi.fn(async () => ({ json: async () => [] }));
    const deleteEvent = createCurrentMetricStreamDeletedEvent({
      activityId: "20000000-0000-4000-8000-000000000001",
    });

    await applyMetricStreamEventsToClickHouse({ command, insert, query }, [deleteEvent]);

    expect(command).toHaveBeenCalledTimes(4);
    expect(command).toHaveBeenNthCalledWith(1, {
      query: `INSERT INTO ${METRIC_STREAM_DELETE_SCOPE_TABLE} FORMAT JSONEachRow\n${JSON.stringify({
        user_id: null,
        provider_id: null,
        activity_id: "20000000-0000-4000-8000-000000000001",
        channel: null,
        external_id: null,
        external_id_set: 0,
        recorded_at_start: null,
        recorded_at_end: null,
        operation_revision: operationRevision,
      })}`,
      clickhouse_settings: { date_time_input_format: "best_effort" },
    });
    expect(firstCommandQuery(command)).toContain(`INSERT INTO ${METRIC_STREAM_TABLE}`);
  });

  it.each([
    { label: "older", scopeVersion: "1", tombstoned: true },
    { label: "equal", scopeVersion: "0", tombstoned: false },
  ])(
    "tombstones an $label row only when its persisted delete scope is newer",
    async ({ scopeVersion, tombstoned }) => {
      const insert = vi.fn(async () => undefined);
      const query = vi.fn(async (options: { query: string }) => ({
        json: async () =>
          options.query.includes(METRIC_STREAM_DELETE_SCOPE_TABLE)
            ? [{ row_index: 0, version: scopeVersion }]
            : [],
      }));

      await applyMetricStreamEventsToClickHouse({ insert, query }, [heartRateEvent]);

      expect(query).toHaveBeenCalledWith({
        query: expect.stringContaining(`FROM ${METRIC_STREAM_DELETE_SCOPE_TABLE} FINAL`),
        query_params: {
          row_indexes: [0],
          row_user_ids: [heartRateEvent.userId],
          provider_ids: [heartRateEvent.providerId],
          activity_ids: [null],
          channels: [heartRateEvent.channel],
          external_ids: [heartRateEvent.externalId],
          recorded_ats: [heartRateEvent.recordedAt],
          versions: ["0"],
          user_ids: [heartRateEvent.userId],
        },
        format: "JSONEachRow",
      });
      if (tombstoned) {
        expectMetricStreamInsert(
          insert,
          [expect.objectContaining({ id: heartRateEvent.id, is_deleted: 1, version: "1" })],
          2,
        );
      } else {
        expect(insert).toHaveBeenCalledOnce();
      }
    },
  );

  it("rejects an invalid persisted delete-scope version", async () => {
    const query = vi.fn(async (options: { query: string }) => ({
      json: async () =>
        options.query.includes(METRIC_STREAM_DELETE_SCOPE_TABLE)
          ? [{ row_index: 0, version: "invalid-version" }]
          : [],
    }));

    await expect(
      applyMetricStreamEventsToClickHouse({ insert: vi.fn(async () => undefined), query }, [
        heartRateEvent,
      ]),
    ).rejects.toThrow();
  });

  it("requires a query-capable client to enforce persisted delete scopes", async () => {
    await expect(
      applyMetricStreamEventsToClickHouse({ insert: vi.fn(async () => undefined) }, [
        heartRateEvent,
      ]),
    ).rejects.toThrow("ClickHouse metric-stream ingestion requires a query-capable client");
  });

  it("batches compatible delete scopes into one stream-table scan", async () => {
    const command = vi.fn(async () => undefined);
    const firstDelete = createCurrentMetricStreamDeletedEvent({
      userId: heartRateEvent.userId,
      providerId: heartRateEvent.providerId,
      externalId: "hk:heart-rate-1",
    });
    const secondDelete = createCurrentMetricStreamDeletedEvent({
      userId: heartRateEvent.userId,
      providerId: heartRateEvent.providerId,
      externalId: "hk:heart-rate-2",
    });

    await markMetricStreamScopesDeletedInClickHouse({ command }, [firstDelete, secondDelete]);

    expect(command).toHaveBeenCalledTimes(4);
    expect(firstCommandQuery(command)).toContain(
      "WHERE (candidate_row.user_id = {user_id_0:UUID} AND candidate_row.provider_id = {provider_id_0:String} AND candidate_row.external_id = {external_id_0:String}) OR (candidate_row.user_id = {user_id_1:UUID} AND candidate_row.provider_id = {provider_id_1:String} AND candidate_row.external_id = {external_id_1:String})\n          GROUP BY candidate_row.id, candidate_row.user_id,\n            candidate_row.provider_id, candidate_row.recorded_at",
    );
    expect(firstCommandQuery(command)).toContain("latest_row.2 = {user_id_0:UUID}");
    expect(firstCommandQuery(command)).toContain("latest_row.6 = {external_id_0:String}");
    expect(command).toHaveBeenNthCalledWith(2, {
      query: expect.stringContaining(`INSERT INTO ${METRIC_STREAM_TABLE}`),
      query_params: {
        external_id_0: "hk:heart-rate-1",
        external_id_1: "hk:heart-rate-2",
        provider_id_0: heartRateEvent.providerId,
        provider_id_1: heartRateEvent.providerId,
        replacement_version: "2000000000000000",
        user_id_0: heartRateEvent.userId,
        user_id_1: heartRateEvent.userId,
      },
    });
  });

  it("batches adjacent current deletes with the same revision while consuming", async () => {
    const command = vi.fn(async () => undefined);
    const query = vi.fn(async () => ({ json: async () => [] }));
    const firstDelete = createCurrentMetricStreamDeletedEvent({
      userId: heartRateEvent.userId,
      providerId: heartRateEvent.providerId,
      externalId: "hk:heart-rate-1",
    });
    const secondDelete = createCurrentMetricStreamDeletedEvent({
      userId: heartRateEvent.userId,
      providerId: heartRateEvent.providerId,
      externalId: "hk:heart-rate-2",
    });

    await applyMetricStreamEventsToClickHouse(
      { command, insert: vi.fn(async () => undefined), query },
      [firstDelete, secondDelete],
    );

    expect(command).toHaveBeenCalledTimes(4);
    expect(firstCommandQuery(command)).toContain("external_id_0");
    expect(firstCommandQuery(command)).toContain("external_id_1");
  });

  it("leaves a failed delete chunk unacknowledged and stops before replacement rows", async () => {
    const deletes = Array.from({ length: 101 }, (_, index) =>
      createCurrentMetricStreamDeletedEvent({
        userId: heartRateEvent.userId,
        providerId: heartRateEvent.providerId,
        externalId: `chunk-failure-${index}`,
      }),
    );
    const acknowledgedIds: string[] = [];
    let streamWrites = 0;
    const command = vi.fn(
      async (options: { query: string; query_params?: Record<string, unknown> }) => {
        if (options.query.startsWith(`INSERT INTO ${METRIC_STREAM_TABLE} (`)) {
          streamWrites += 1;
          if (streamWrites === 2) throw new Error("second chunk rejected");
        } else if (options.query.includes(METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE)) {
          acknowledgedIds.push(...parseDeletionAcknowledgementInsert(options.query));
        }
      },
    );
    const insert = vi.fn(async () => undefined);
    const query = makeEmptyGenerationQuery();

    await expect(
      applyMetricStreamEventsToClickHouse({ command, insert, query }, [...deletes, heartRateEvent]),
    ).rejects.toThrow("second chunk rejected");

    expect(streamWrites).toBe(2);
    expect(acknowledgedIds).toEqual(deletes.slice(0, 100).map((event) => event.eventId));
    expect(insert).not.toHaveBeenCalled();
  });

  it.each([MOTION_SAMPLE_EVIDENCE_TABLE, METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE])(
    "stops before following rows when writing %s fails",
    async (table) => {
      const deleteEvent = createCurrentMetricStreamDeletedEvent({
        userId: heartRateEvent.userId,
        providerId: heartRateEvent.providerId,
      });
      const command = vi.fn(async (options: { query: string }) => {
        if (options.query.startsWith(`INSERT INTO ${table}`)) throw new Error("write rejected");
      });
      const insert = vi.fn(async () => undefined);

      await expect(
        applyMetricStreamEventsToClickHouse(
          { command, insert, query: makeEmptyGenerationQuery() },
          [deleteEvent, heartRateEvent],
        ),
      ).rejects.toThrow("write rejected");

      expect(command).toHaveBeenCalledTimes(table === MOTION_SAMPLE_EVIDENCE_TABLE ? 3 : 4);
      expect(insert).not.toHaveBeenCalled();
    },
  );

  it("does not batch adjacent current deletes from different revisions", async () => {
    const command = vi.fn(async () => undefined);
    const query = vi.fn(async () => ({ json: async () => [] }));
    const firstDelete = createMetricStreamDeletedEvent(
      { userId: heartRateEvent.userId, providerId: heartRateEvent.providerId },
      operationRevision,
    );
    const secondDelete = createMetricStreamDeletedEvent(
      { userId: heartRateEvent.userId, providerId: heartRateEvent.providerId },
      "1000000000000001",
    );

    await applyMetricStreamEventsToClickHouse(
      { command, insert: vi.fn(async () => undefined), query },
      [firstDelete, secondDelete],
    );

    expect(command).toHaveBeenCalledTimes(8);
    expect(command).toHaveBeenNthCalledWith(2, {
      query: expect.stringContaining(`INSERT INTO ${METRIC_STREAM_TABLE}`),
      query_params: expect.objectContaining({
        replacement_version: "2000000000000000",
      }),
    });
    expect(command).toHaveBeenNthCalledWith(6, {
      query: expect.stringContaining(`INSERT INTO ${METRIC_STREAM_TABLE}`),
      query_params: expect.objectContaining({
        replacement_version: "2000000000000002",
      }),
    });
  });

  it("does not batch same-revision deletes across a replacement row", async () => {
    const command = vi.fn(async () => undefined);
    const query = makeEmptyGenerationQuery();
    const firstDelete = createCurrentMetricStreamDeletedEvent({
      userId: heartRateEvent.userId,
      providerId: heartRateEvent.providerId,
      externalId: "hk:heart-rate-1",
    });
    const secondDelete = createCurrentMetricStreamDeletedEvent({
      userId: heartRateEvent.userId,
      providerId: heartRateEvent.providerId,
      externalId: "hk:heart-rate-2",
    });

    await applyMetricStreamEventsToClickHouse(
      { command, insert: vi.fn(async () => undefined), query },
      [firstDelete, heartRateEvent, secondDelete],
    );

    expect(command).toHaveBeenCalledTimes(8);
    expect(firstCommandQuery(command)).toContain("{external_id:String}");
    expect(firstCommandQuery(command)).not.toContain("external_id_0");
    expect(command).toHaveBeenNthCalledWith(6, {
      query: expect.stringContaining("{external_id:String}"),
      query_params: expect.any(Object),
    });
    expect(command).toHaveBeenNthCalledWith(6, {
      query: expect.not.stringContaining("external_id_0"),
      query_params: expect.any(Object),
    });
  });

  it("marks matching ClickHouse rows deleted before inserting replacement rows", async () => {
    const command = vi.fn(async () => undefined);
    const insert = vi.fn(async () => undefined);
    const query = makeEmptyGenerationQuery();
    const deleteEvent = createCurrentMetricStreamDeletedEvent({
      activityId: "20000000-0000-4000-8000-000000000001",
    });

    const applied = await applyMetricStreamEventsToClickHouse({ command, insert, query }, [
      deleteEvent,
      { ...heartRateEvent, activityId: "20000000-0000-4000-8000-000000000001" },
    ]);

    expect(applied).toBe(1);
    for (const [index, table] of [METRIC_STREAM_TABLE, MOTION_SAMPLE_EVIDENCE_TABLE].entries()) {
      expect(command).toHaveBeenNthCalledWith(index + 2, {
        query: expect.stringContaining(`INSERT INTO ${table}`),
        query_params: {
          activity_id: "20000000-0000-4000-8000-000000000001",
          replacement_version: "2000000000000000",
        },
      });
    }
    expect(String(firstCommandQuery(command))).toContain("1 AS is_deleted");
    expect(String(firstCommandQuery(command))).toContain(
      "candidate_row.activity_id = {activity_id:UUID}",
    );
    expect(String(firstCommandQuery(command))).toContain("latest_row.1 = {activity_id:UUID}");
    expect(command).toHaveBeenNthCalledWith(4, {
      query: `INSERT INTO ${METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE} (event_id)\n        FORMAT JSONEachRow\n${JSON.stringify({ event_id: deleteEvent.eventId })}`,
    });
    expectMetricStreamInsert(insert, [expect.objectContaining({ id: heartRateEvent.id })]);
  });

  it("flushes row batches on both sides of a replacement delete", async () => {
    const command = vi.fn(async () => undefined);
    const insert = vi.fn(async () => undefined);
    const query = makeEmptyGenerationQuery();
    const secondHeartRateEvent = {
      ...heartRateEvent,
      id: "10000000-0000-4000-8000-000000000004",
      recordedAt: "2026-06-06T19:01:00.000Z",
    } satisfies MetricStreamEventV1;

    const applied = await applyMetricStreamEventsToClickHouse({ command, insert, query }, [
      heartRateEvent,
      createCurrentMetricStreamDeletedEvent({
        activityId: "20000000-0000-4000-8000-000000000001",
      }),
      secondHeartRateEvent,
    ]);

    expect(applied).toBe(2);
    expect(insert).toHaveBeenCalledTimes(2);
    expectMetricStreamInsert(insert, [expect.objectContaining({ id: heartRateEvent.id })], 1);
    expectMetricStreamInsert(insert, [expect.objectContaining({ id: secondHeartRateEvent.id })], 2);
    expect(command).toHaveBeenCalledTimes(4);
  });

  it.each(replacementScopeTestCases)(
    "renders $label replacement scope predicates",
    async ({ scope, params, candidate, latest, accountFence }) => {
      const command = vi.fn(async () => undefined);
      const insert = vi.fn(async () => undefined);
      await applyMetricStreamEventsToClickHouse(
        { command, insert, query: makeEmptyGenerationQuery() },
        [createCurrentMetricStreamDeletedEvent(scope)],
      );

      expect(insert).not.toHaveBeenCalled();
      expect(command).toHaveBeenCalledWith({
        query: expect.stringContaining(`INSERT INTO ${METRIC_STREAM_TABLE}`),
        query_params: { ...params, replacement_version: "2000000000000000" },
      });
      const query = firstCommandQuery(command);
      for (const predicate of candidate) expect(query).toContain(predicate);
      for (const predicate of latest) expect(query).toContain(predicate);
      if (accountFence) expect(query).toContain(`FROM ${ACCOUNT_ERASURE_FENCE_TABLE} FINAL`);
    },
  );

  it("rejects replacement delete scopes that produce no ClickHouse conditions", async () => {
    await expect(
      markMetricStreamScopeDeletedInClickHouse(
        { command: vi.fn(async () => undefined), insert: vi.fn(async () => undefined) },
        {},
      ),
    ).rejects.toThrow("Metric stream delete scope produced no ClickHouse conditions");
  });

  it("requires a command-capable client before applying replacement deletes", async () => {
    await expect(
      applyMetricStreamEventsToClickHouse({ insert: vi.fn(async () => undefined) }, [
        createCurrentMetricStreamDeletedEvent({
          activityId: "20000000-0000-4000-8000-000000000001",
        }),
      ]),
    ).rejects.toThrow("ClickHouse metric-stream deletion requires a command-capable client");
  });
});
