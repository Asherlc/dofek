import { afterEach, describe, expect, it, vi } from "vitest";
import { applyMetricStreamEventsToClickHouse } from "./clickhouse-sink.ts";
import {
  METRIC_STREAM_DELETE_SCOPE_TABLE,
  METRIC_STREAM_TABLE,
  MOTION_SAMPLE_EVIDENCE_TABLE,
  PROVIDER_DATA_GENERATION_TABLE,
} from "./clickhouse-table.ts";
import {
  createMetricStreamBatchCompletedEvent,
  type MetricStreamDeletedEventV1,
  type MetricStreamEventV1,
} from "./events.ts";
import {
  expectMetricStreamInsert,
  heartRateEvent,
  makeEmptyGenerationQuery,
} from "./test-helpers.ts";

const captureException = vi.hoisted(() => vi.fn());

vi.mock("../lib/error-reporting.ts", () => ({
  captureException,
}));

afterEach(() => {
  vi.useRealTimers();
  captureException.mockClear();
  vi.resetModules();
});

describe("applyMetricStreamEventsToClickHouse", () => {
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
});
