import { describe, expect, it, vi } from "vitest";
import {
  applyMetricStreamEventsToClickHouse,
  type ClickHouseMetricStreamRow,
} from "./clickhouse-sink.ts";
import { MOTION_SAMPLE_EVIDENCE_TABLE } from "./clickhouse-table.ts";
import {
  createMetricStreamDeletedEvent,
  createMetricStreamEvent,
  type MetricStreamRedpandaEvent,
} from "./events.ts";
import { parseMetricStreamArchiveObjectKey } from "./r2-replay.ts";
import type {
  MetricStreamConsumerBatchContext,
  MetricStreamKafkaMessage,
} from "./redpanda-consumer.ts";
import { runMetricStreamEventConsumer } from "./redpanda-consumer.ts";
import { makeEmptyGenerationQuery } from "./test-helpers.ts";

const operationRevision = "1000000000000000";
const userId = "00000000-0000-4000-8000-000000000001";
// 2026-06-06T12:00:00.000Z / 12:00:03.000Z / 12:00:05.000Z in Kafka ms timestamps.
const ts0 = "1780747200000";
const ts1 = "1780747201000";
const ts2 = "1780747202000";
const ts3 = "1780747203000";
const ts5 = "1780747205000";

function createImuEvent(externalId: string, recordedAt: string) {
  return createMetricStreamEvent(
    {
      recordedAt,
      userId,
      providerId: "whoop",
      externalId,
      sourceType: "api",
      channel: "imu",
      metadata: { motionDeviceType: "whoop" },
    },
    operationRevision,
  );
}

function makeInsertCapture() {
  const inserted: { table: string; values: ClickHouseMetricStreamRow[] }[] = [];
  const insert = vi.fn(
    async (options: { table: string; values: readonly ClickHouseMetricStreamRow[] }) => {
      inserted.push({ table: options.table, values: [...options.values] });
    },
  );
  return { insert, inserted };
}

function motionRows(inserted: { table: string; values: ClickHouseMetricStreamRow[] }[]) {
  return inserted.filter((i) => i.table === MOTION_SAMPLE_EVIDENCE_TABLE).flatMap((i) => i.values);
}

describe("Kafka transport coordinates for motion_sample_evidence", () => {
  it("stamps exact consumer coordinates onto motion-evidence rows, skipping quarantined/null gaps", async () => {
    const good1 = createImuEvent("imu-1", "2026-06-06T15:00:00.000Z");
    const good2 = createImuEvent("imu-2", "2026-06-06T15:01:00.000Z");

    let capturedEvents: MetricStreamRedpandaEvent[] | undefined;
    let capturedContext: MetricStreamConsumerBatchContext | undefined;
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async (options) => {
        await options.eachBatch({
          batch: {
            topic: "metric-stream-v1",
            partition: 2,
            highWatermark: "110",
            messages: [
              { offset: "100", timestamp: ts0, value: Buffer.from(JSON.stringify(good1)) },
              { offset: "101", timestamp: ts1, value: null },
              { offset: "102", timestamp: ts2, value: Buffer.from("not-json") },
              { offset: "103", timestamp: ts3, value: Buffer.from(JSON.stringify(good2)) },
            ] satisfies MetricStreamKafkaMessage[],
          },
          commitOffsetsIfNecessary: vi.fn(async () => undefined),
          heartbeat: vi.fn(async () => undefined),
          resolveOffset: vi.fn(),
        });
      }),
    };

    const quarantine = {
      connect: vi.fn(async () => undefined),
      write: vi.fn(async () => undefined),
    };

    await runMetricStreamEventConsumer({
      consumer,
      handleEvents: async (events, context) => {
        capturedEvents = events;
        capturedContext = context;
      },
      quarantine,
      topic: "metric-stream-v1",
    });

    expect(capturedContext).toBeDefined();
    expect(capturedContext?.topic).toBe("metric-stream-v1");
    expect(capturedContext?.partition).toBe(2);
    expect(capturedContext?.eventOffsets).toEqual(["100", "103"]);
    // Per-event transport coordinates must be aligned with events/eventOffsets,
    // skipping the null (offset 101) and quarantined (offset 102) messages.
    expect(capturedContext?.eventTransports).toEqual([{ timestamp: ts0 }, { timestamp: ts3 }]);

    const { insert, inserted } = makeInsertCapture();
    const client = { insert, query: makeEmptyGenerationQuery() };
    await applyMetricStreamEventsToClickHouse(client, capturedEvents ?? [], capturedContext);

    const rows = motionRows(inserted);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      external_id: "imu-1",
      kafka_topic: "metric-stream-v1",
      kafka_partition: 2,
      kafka_offset: "100",
      kafka_recorded_at: "2026-06-06T12:00:00.000Z",
    });
    expect(rows[1]).toMatchObject({
      external_id: "imu-2",
      kafka_topic: "metric-stream-v1",
      kafka_partition: 2,
      kafka_offset: "103",
      kafka_recorded_at: "2026-06-06T12:00:03.000Z",
    });
  });

  it("preserves alignment when a delete event forces a flush between row events", async () => {
    const ev1 = createImuEvent("imu-a", "2026-06-06T15:00:00.000Z");
    const ev2 = createImuEvent("imu-b", "2026-06-06T15:01:00.000Z");
    const del = createMetricStreamDeletedEvent(
      { activityId: "20000000-0000-4000-8000-000000000099" },
      operationRevision,
    );

    const { insert, inserted } = makeInsertCapture();
    const command = vi.fn(async () => undefined);
    const query = vi.fn(async () => ({ json: async () => [] }));
    const client = { insert, command, query };

    const context: MetricStreamConsumerBatchContext = {
      topic: "metric-stream-v1",
      partition: 3,
      eventOffsets: ["200", "201", "202"],
      eventTransports: [{ timestamp: ts0 }, { timestamp: ts1 }, { timestamp: ts5 }],
      heartbeat: vi.fn(async () => undefined),
    };

    await applyMetricStreamEventsToClickHouse(client, [ev1, del, ev2], context);

    const rows = motionRows(inserted);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ external_id: "imu-a", kafka_offset: "200" });
    // ev2 is event index 2, so it must get offset 202 and ts5 — not the delete's 201/ts1.
    expect(rows[1]).toMatchObject({
      external_id: "imu-b",
      kafka_offset: "202",
      kafka_recorded_at: "2026-06-06T12:00:05.000Z",
    });
  });

  it("leaves legacy rows without coordinates when no context is provided", async () => {
    const ev = createImuEvent("imu-legacy", "2026-06-06T15:00:00.000Z");
    const { insert, inserted } = makeInsertCapture();
    const client = { insert, query: makeEmptyGenerationQuery() };
    await applyMetricStreamEventsToClickHouse(client, [ev]);

    const rows = motionRows(inserted);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kafka_topic ?? null).toBeNull();
    expect(rows[0]?.kafka_partition ?? null).toBeNull();
    expect(rows[0]?.kafka_offset ?? null).toBeNull();
    expect(rows[0]?.kafka_recorded_at ?? null).toBeNull();
  });
});

describe("archive coordinate matching", () => {
  const noon2026 = new Date("2026-06-06T12:00:00.000Z");

  it("matches a row to a Kafka archive key when topic/partition/offset/date/hour all align", async () => {
    const { matchesMetricStreamArchiveKey } = await import("./r2-replay.ts");
    const key = parseMetricStreamArchiveObjectKey(
      "metric-stream/v1/date=2026-06-06/hour=12/metric-stream-v1-2-100-199.jsonl.gz",
    );
    const base = { topic: "metric-stream-v1", partition: 2, recordedAt: noon2026 };
    expect(matchesMetricStreamArchiveKey(key, { ...base, offset: 150n })).toBe(true);
    // Inclusive endpoints.
    expect(matchesMetricStreamArchiveKey(key, { ...base, offset: 100n })).toBe(true);
    expect(matchesMetricStreamArchiveKey(key, { ...base, offset: 199n })).toBe(true);
  });

  it("rejects wrong-row candidates (offset outside range, wrong partition/topic/hour)", async () => {
    const { matchesMetricStreamArchiveKey } = await import("./r2-replay.ts");
    const key = parseMetricStreamArchiveObjectKey(
      "metric-stream/v1/date=2026-06-06/hour=12/metric-stream-v1-2-100-199.jsonl.gz",
    );
    const base = {
      topic: "metric-stream-v1",
      partition: 2,
      offset: 150n,
      recordedAt: noon2026,
    };
    expect(matchesMetricStreamArchiveKey(key, { ...base, offset: 99n })).toBe(false);
    expect(matchesMetricStreamArchiveKey(key, { ...base, offset: 200n })).toBe(false);
    expect(matchesMetricStreamArchiveKey(key, { ...base, partition: 3 })).toBe(false);
    expect(matchesMetricStreamArchiveKey(key, { ...base, topic: "other-topic" })).toBe(false);
    expect(
      matchesMetricStreamArchiveKey(key, {
        ...base,
        recordedAt: new Date("2026-06-06T13:00:00.000Z"),
      }),
    ).toBe(false);
    // Missing coordinates never match.
    expect(matchesMetricStreamArchiveKey(key, { ...base, offset: null })).toBe(false);
    expect(matchesMetricStreamArchiveKey(key, { ...base, recordedAt: null })).toBe(false);
    expect(matchesMetricStreamArchiveKey(key, { ...base, topic: null })).toBe(false);
    expect(matchesMetricStreamArchiveKey(key, { ...base, partition: null })).toBe(false);
  });

  it("never matches Pulsar (native) archive keys from Kafka coordinates", async () => {
    const { matchesMetricStreamArchiveKey } = await import("./r2-replay.ts");
    const key = parseMetricStreamArchiveObjectKey(
      "metric-stream/v1/date=2026-06-06/hour=12/pulsar/epoch=epoch-1/topic=persistent%3A%2F%2Fpublic%2Fdefault%2Fsensor-partition-2/first=ff/last=00.jsonl.gz",
    );
    expect(
      matchesMetricStreamArchiveKey(key, {
        topic: "metric-stream-v1",
        partition: 2,
        offset: 150n,
        recordedAt: noon2026,
      }),
    ).toBe(false);
  });
});
