import { describe, expect, it, vi } from "vitest";
import {
  createKafkaMetricStreamEventPublisherForRoute,
  KafkaMetricStreamEventPublisher,
  type KafkaProducerLike,
  type KafkaProducerSendInput,
} from "./redpanda-producer.ts";

const kafkaProducerConnect = vi.hoisted(() => vi.fn(async () => undefined));
const kafkaProducerDisconnect = vi.hoisted(() => vi.fn(async () => undefined));
const kafkaProducerSend = vi.hoisted(() =>
  vi.fn(async (_input: KafkaProducerSendInput) => undefined),
);
const kafkaProducerFactory = vi.hoisted(() =>
  vi.fn(() => ({
    connect: kafkaProducerConnect,
    disconnect: kafkaProducerDisconnect,
    send: kafkaProducerSend,
  })),
);
const kafkaConstructor = vi.hoisted(() =>
  vi.fn(function vitestConstructor() {
    return { producer: kafkaProducerFactory };
  }),
);
const captureException = vi.hoisted(() => vi.fn());

vi.mock("kafkajs", () => ({
  Kafka: kafkaConstructor,
}));
vi.mock("../lib/error-reporting.ts", () => ({
  captureException,
}));

const metricStreamRow = {
  recordedAt: "2026-06-06T12:00:00-07:00",
  userId: "00000000-0000-0000-0000-000000000001",
  providerId: "apple_health",
  externalId: "hk:heart-rate-1",
  deviceId: "Apple Watch",
  sourceType: "api",
  channel: "heart_rate",
  scalar: 72,
};
const operationRevision = "1000000000000000";

function makeProducer() {
  const connect = vi.fn(async () => undefined);
  const disconnect = vi.fn(async () => undefined);
  const send = vi.fn(async (_input: KafkaProducerSendInput) => undefined);
  const producer: KafkaProducerLike = { connect, disconnect, send };
  return { connect, disconnect, producer, send };
}

describe("KafkaMetricStreamEventPublisher", () => {
  it("publishes versioned metric stream events keyed by event ID", async () => {
    const { producer, send } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");

    const events = await publisher.publishRows([metricStreamRow], { operationRevision });

    expect(events).toHaveLength(1);
    expect(events[0]?.version).toBe(2);
    expect(events[0]?.operationRevision).toBe(operationRevision);
    expect(events[0]?.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(events[0]?.recordedAt).toBe("2026-06-06T19:00:00.000Z");
    expect(send).toHaveBeenCalledWith({
      topic: "metric-stream-v1",
      messages: [
        {
          key: events[0]?.id,
          value: JSON.stringify(events[0]),
        },
      ],
    });
  });

  it("does not send an empty batch", async () => {
    const { producer, send } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");

    await expect(publisher.publishRows([], { operationRevision })).resolves.toEqual([]);

    expect(send).not.toHaveBeenCalled();
  });

  it("publishes a trailing processing marker on the same partition as every row", async () => {
    const { producer, send } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");

    const events = await publisher.publishRows([metricStreamRow], {
      operationRevision,
      processing: {
        operationId: "30000000-0000-4000-8000-000000000001",
        batchId: "heart-rate-1",
        datasetKeys: ["recovery"],
      },
    });

    const sentMessages = send.mock.calls.flatMap((call) => call[0].messages);
    const marker = JSON.parse(sentMessages[1]?.value ?? "{}");
    expect(sentMessages).toEqual([
      {
        key: "processing:30000000-0000-4000-8000-000000000001:heart-rate-1",
        value: JSON.stringify(events[0]),
      },
      {
        key: "processing:30000000-0000-4000-8000-000000000001:heart-rate-1",
        value: JSON.stringify(marker),
      },
    ]);
    expect(marker).toMatchObject({
      eventType: "metric_stream_batch_completed",
      operationId: "30000000-0000-4000-8000-000000000001",
      batchId: "heart-rate-1",
      datasetKeys: ["recovery"],
      expectedEventCount: 1,
    });
  });

  it("keeps the processing marker last when a correlated batch is chunked", async () => {
    const { producer, send } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");
    const rows = [0, 1].map((index) => ({
      ...metricStreamRow,
      externalId: `hk:correlated-${index}`,
      metadata: { blob: "x".repeat(500_000) },
    }));

    await publisher.publishRows(rows, {
      operationRevision,
      processing: {
        operationId: "30000000-0000-4000-8000-000000000001",
        batchId: "heart-rate-1",
        datasetKeys: ["recovery"],
      },
    });

    const sentMessages = send.mock.calls.flatMap((call) => call[0].messages);
    expect(send.mock.calls.length).toBeGreaterThan(1);
    expect(JSON.parse(sentMessages.at(-1)?.value ?? "{}").eventType).toBe(
      "metric_stream_batch_completed",
    );
    expect(new Set(sentMessages.map((message) => message.key))).toEqual(
      new Set(["processing:30000000-0000-4000-8000-000000000001:heart-rate-1"]),
    );
  });

  it("does not publish a processing marker for an empty row batch", async () => {
    const { producer, send } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");

    await publisher.publishRows([], {
      operationRevision,
      processing: {
        operationId: "30000000-0000-4000-8000-000000000001",
        batchId: "heart-rate-1",
        datasetKeys: ["recovery"],
      },
    });

    expect(send).not.toHaveBeenCalled();
  });

  it("publishes row batches on a supplied replacement partition key", async () => {
    const { producer, send } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");

    const events = await publisher.publishRows([metricStreamRow], {
      operationRevision,
      partitionKey:
        "provider:00000000-0000-0000-0000-000000000001:apple_health:*:*:2026-06-01T00:00:00.000Z:*",
    });

    expect(send).toHaveBeenCalledWith({
      topic: "metric-stream-v1",
      messages: [
        {
          key: "provider:00000000-0000-0000-0000-000000000001:apple_health:*:*:2026-06-01T00:00:00.000Z:*",
          value: JSON.stringify(events[0]),
        },
      ],
    });
  });

  it("publishes scoped replacements with a delete event before row events on the same key", async () => {
    const { producer, send } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");

    const events = await publisher.replaceRows(
      { activityId: "20000000-0000-4000-8000-000000000001" },
      [metricStreamRow],
      operationRevision,
    );

    expect(events.deleted.partitionKey).toBe("activity:20000000-0000-4000-8000-000000000001");
    expect(events.rows).toHaveLength(1);
    expect(send).toHaveBeenCalledWith({
      topic: "metric-stream-v1",
      messages: [
        {
          key: "activity:20000000-0000-4000-8000-000000000001",
          value: JSON.stringify(events.deleted),
        },
        {
          key: "activity:20000000-0000-4000-8000-000000000001",
          value: JSON.stringify(events.rows[0]),
        },
      ],
    });
  });

  it("publishes a processing marker after a scoped replacement", async () => {
    const { producer, send } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");

    const result = await publisher.replaceRows(
      { activityId: "20000000-0000-4000-8000-000000000001" },
      [metricStreamRow],
      operationRevision,
      {
        operationId: "30000000-0000-4000-8000-000000000001",
        batchId: "activity-replacement-1",
        datasetKeys: ["activity"],
      },
    );

    const sentMessages = send.mock.calls.flatMap((call) => call[0].messages);
    expect(sentMessages).toHaveLength(3);
    expect(JSON.parse(sentMessages[0]?.value ?? "{}")).toEqual(result.deleted);
    expect(JSON.parse(sentMessages[1]?.value ?? "{}")).toEqual(result.rows[0]);
    expect(JSON.parse(sentMessages[2]?.value ?? "{}")).toMatchObject({
      eventType: "metric_stream_batch_completed",
      operationId: "30000000-0000-4000-8000-000000000001",
      batchId: "activity-replacement-1",
      datasetKeys: ["activity"],
      expectedEventCount: 2,
      partitionKey: "activity:20000000-0000-4000-8000-000000000001",
    });
    expect(new Set(sentMessages.map((message) => message.key))).toEqual(
      new Set(["activity:20000000-0000-4000-8000-000000000001"]),
    );
  });

  it("splits oversized publish batches into multiple produce requests", async () => {
    const { producer, send } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");

    // Each event ~500KB of metadata; two together exceed the ~900KB request cap.
    const bigMetadata = { blob: "x".repeat(500_000) };
    const rows = [0, 1, 2].map((index) => ({
      ...metricStreamRow,
      externalId: `hk:big-${index}`,
      metadata: bigMetadata,
    }));

    const events = await publisher.publishRows(rows, { operationRevision });

    expect(events).toHaveLength(3);
    // Cap forces one event per request here (2 x 500KB > 900KB).
    expect(send.mock.calls.length).toBeGreaterThan(1);
    const sentMessages = send.mock.calls.flatMap((call) => call[0].messages);
    expect(sentMessages).toHaveLength(3);
    expect(sentMessages.map((message) => message.value)).toEqual(
      events.map((event) => JSON.stringify(event)),
    );
  });

  it("throws when a single message exceeds the produce size cap", async () => {
    const { producer, send } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");

    // One event whose JSON alone exceeds the cap — atomic, so it can never be sent.
    const oversized = { ...metricStreamRow, metadata: { blob: "x".repeat(1_000_000) } };

    await expect(publisher.publishRows([oversized], { operationRevision })).rejects.toThrow(
      /over the \d+-byte produce limit/,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects a single event whose UTF-8 partition key puts it over the produce budget", async () => {
    const { producer, send } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");

    // 225,000 four-byte emojis are 900,000 UTF-8 bytes in the supplied key
    // alone. The JSON value stays small, so value-only accounting misses it.
    const multiByteKey = "😀".repeat(225_000);

    // key 900,000 + JSON 398 + batch/record framing 93 = 900,491 bytes. The
    // exact message proves the size is reported and the full key is omitted.
    await expect(
      publisher.publishRows([metricStreamRow], { operationRevision, partitionKey: multiByteKey }),
    ).rejects.toMatchObject({
      message: `metric stream message #1 key "${"😀".repeat(60)}" is 900491 bytes, over the 900000-byte produce limit`,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects a late oversized record before any replace chunk is sent", async () => {
    const { producer, send } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");

    const bigMetadata = { blob: "x".repeat(500_000) };
    const rows = [0, 1].map((index) => ({
      ...metricStreamRow,
      externalId: `hk:preflight-${index}`,
      metadata: bigMetadata,
    }));
    const lateOversized = {
      ...metricStreamRow,
      externalId: "hk:preflight-late",
      metadata: { blob: "x".repeat(1_000_000) },
    };

    // The delete plus first valid record already form a sendable chunk, and
    // the second record overflows it, so a streaming loop would publish a
    // partial replace before noticing the final oversized record.
    await expect(
      publisher.replaceRows(
        { activityId: "20000000-0000-4000-8000-000000000001" },
        [...rows, lateOversized],
        operationRevision,
      ),
    ).rejects.toThrow(/over the \d+-byte produce limit/);

    expect(send).not.toHaveBeenCalled();
  });

  it("splits a batch that goes over-budget only when framing is included", async () => {
    const { producer, send } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");

    // Keys plus values total 899,936 bytes — under the 900,000-byte bound on
    // their own. The 61-byte batch and two 32-byte record allowances push the
    // encoded batch over it, so this fixture catches either being omitted.
    // See https://kafka.apache.org/44/implementation/message-format/.
    const rows = [0, 1].map((index) => ({
      ...metricStreamRow,
      externalId: `hk:framing-${index}`,
      metadata: { blob: "x".repeat(449_530) },
    }));

    const events = await publisher.publishRows(rows, { operationRevision });
    const keyAndValueBytes = events.reduce(
      (total, event) =>
        total +
        Buffer.byteLength(event.id, "utf8") +
        Buffer.byteLength(JSON.stringify(event), "utf8"),
      0,
    );
    expect(keyAndValueBytes).toBe(899_936);

    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.flatMap((call) => call[0].messages)).toEqual(
      events.map((event) => ({ key: event.id, value: JSON.stringify(event) })),
    );
  });

  it("keeps the delete event first when a scoped replacement is chunked", async () => {
    const { producer, send } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");

    const bigMetadata = { blob: "x".repeat(500_000) };
    const rows = [0, 1].map((index) => ({
      ...metricStreamRow,
      externalId: `hk:repl-${index}`,
      metadata: bigMetadata,
    }));

    await publisher.replaceRows(
      { activityId: "20000000-0000-4000-8000-000000000001" },
      rows,
      operationRevision,
    );

    expect(send.mock.calls.length).toBeGreaterThan(1);
    const firstMessage = send.mock.calls[0]?.[0].messages[0];
    expect(JSON.parse(firstMessage?.value ?? "{}").eventType).toBe("metric_stream_deleted");
  });

  it("disconnects the KafkaJS producer when disposed", async () => {
    const { disconnect, producer } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");

    await publisher.disconnect();

    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("rejects empty strings for absent text values", async () => {
    const { producer } = makeProducer();
    const publisher = new KafkaMetricStreamEventPublisher(producer, "metric-stream-v1");

    await expect(
      publisher.publishRows(
        [
          {
            ...metricStreamRow,
            externalId: "",
          },
        ],
        { operationRevision },
      ),
    ).rejects.toThrow();
  });
});

describe("getDefaultMetricStreamEventPublisher", () => {
  it("rejects when the live metric stream topic is absent", async () => {
    const liveTopic = process.env.METRIC_STREAM_LIVE_TOPIC;
    delete process.env.METRIC_STREAM_LIVE_TOPIC;
    try {
      vi.resetModules();
      const { getDefaultMetricStreamEventPublisher } = await import("./redpanda-producer.ts");

      await expect(getDefaultMetricStreamEventPublisher()).rejects.toThrow(
        "METRIC_STREAM_LIVE_TOPIC is required",
      );
    } finally {
      if (liveTopic === undefined) delete process.env.METRIC_STREAM_LIVE_TOPIC;
      else process.env.METRIC_STREAM_LIVE_TOPIC = liveTopic;
    }
  });
});

describe("createKafkaMetricStreamEventPublisherForRoute", () => {
  it("requires Redpanda brokers", async () => {
    await expect(
      createKafkaMetricStreamEventPublisherForRoute("live", {
        METRIC_STREAM_LIVE_TOPIC: "metric-stream-live-v1",
      }),
    ).rejects.toThrow("REDPANDA_BROKERS is required");
  });

  it("requires a live metric stream topic", async () => {
    await expect(
      createKafkaMetricStreamEventPublisherForRoute("live", {
        REDPANDA_BROKERS: "redpanda:9092",
      }),
    ).rejects.toThrow("METRIC_STREAM_LIVE_TOPIC is required");
  });

  it("rejects broker lists that only contain separators and whitespace", async () => {
    await expect(
      createKafkaMetricStreamEventPublisherForRoute("live", {
        METRIC_STREAM_LIVE_TOPIC: "metric-stream-live-v1",
        REDPANDA_BROKERS: " , ",
      }),
    ).rejects.toThrow("REDPANDA_BROKERS must contain at least one broker");
  });

  it("trims broker lists, connects the producer, and returns a publisher for valid env", async () => {
    kafkaConstructor.mockClear();
    kafkaProducerFactory.mockClear();
    kafkaProducerConnect.mockClear();

    const publisher = await createKafkaMetricStreamEventPublisherForRoute("live", {
      METRIC_STREAM_LIVE_TOPIC: "metric-stream-live-v1",
      REDPANDA_BROKERS: " redpanda:9092 , redpanda:9093 ",
    });

    expect(publisher).toBeInstanceOf(KafkaMetricStreamEventPublisher);
    expect(kafkaConstructor).toHaveBeenCalledWith({
      brokers: ["redpanda:9092", "redpanda:9093"],
      clientId: "dofek-metric-stream-producer",
    });
    expect(kafkaProducerFactory).toHaveBeenCalledOnce();
    expect(kafkaProducerConnect).toHaveBeenCalledOnce();
  });

  it("creates independent cached publishers for the configured metric-stream routes", async () => {
    vi.resetModules();
    kafkaProducerConnect.mockClear();
    kafkaProducerSend.mockClear();

    const { createKafkaMetricStreamEventPublisherForRoute } = await import(
      "./redpanda-producer.ts"
    );
    const env = {
      METRIC_STREAM_LIVE_TOPIC: "metric-stream-live-v1",
      METRIC_STREAM_HISTORY_TOPIC: "metric-stream-history-v1",
      REDPANDA_BROKERS: "redpanda:9092",
    };
    const historyPublisher = await createKafkaMetricStreamEventPublisherForRoute("history", env);
    const livePublisher = await createKafkaMetricStreamEventPublisherForRoute("live", env);
    const repeatedHistoryPublisher = await createKafkaMetricStreamEventPublisherForRoute(
      "history",
      env,
    );

    expect(repeatedHistoryPublisher).toBe(historyPublisher);
    expect(livePublisher).not.toBe(historyPublisher);
    expect(kafkaProducerConnect).toHaveBeenCalledTimes(2);

    await historyPublisher.publishRows([metricStreamRow], { operationRevision });
    await livePublisher.publishRows([metricStreamRow], { operationRevision });

    expect(kafkaProducerSend).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ topic: "metric-stream-history-v1" }),
    );
    expect(kafkaProducerSend).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ topic: "metric-stream-live-v1" }),
    );
  });

  it("does not reuse a route publisher for a different resolved Kafka configuration", async () => {
    vi.resetModules();
    kafkaConstructor.mockClear();
    kafkaProducerConnect.mockClear();
    kafkaProducerSend.mockClear();

    const { createKafkaMetricStreamEventPublisherForRoute } = await import(
      "./redpanda-producer.ts"
    );
    const firstPublisher = await createKafkaMetricStreamEventPublisherForRoute("live", {
      METRIC_STREAM_LIVE_TOPIC: "metric-stream-live-one",
      REDPANDA_BROKERS: "redpanda-one:9092",
    });
    const secondPublisher = await createKafkaMetricStreamEventPublisherForRoute("live", {
      METRIC_STREAM_LIVE_TOPIC: "metric-stream-live-two",
      REDPANDA_BROKERS: "redpanda-two:9092",
    });

    expect(secondPublisher).not.toBe(firstPublisher);
    expect(kafkaProducerConnect).toHaveBeenCalledTimes(2);

    await secondPublisher.publishRows([metricStreamRow], { operationRevision });

    expect(kafkaConstructor).toHaveBeenNthCalledWith(2, {
      brokers: ["redpanda-two:9092"],
      clientId: "dofek-metric-stream-producer",
    });
    expect(kafkaProducerSend).toHaveBeenLastCalledWith(
      expect.objectContaining({ topic: "metric-stream-live-two" }),
    );
  });

  it("retries publisher initialization after a connection failure", async () => {
    vi.resetModules();
    kafkaProducerConnect.mockClear();
    captureException.mockClear();
    kafkaProducerConnect.mockRejectedValueOnce(new Error("Redpanda unavailable"));

    const { createKafkaMetricStreamEventPublisherForRoute } = await import(
      "./redpanda-producer.ts"
    );
    const env = {
      METRIC_STREAM_LIVE_TOPIC: "metric-stream-live-v1",
      REDPANDA_BROKERS: "redpanda:9092",
    };

    await expect(createKafkaMetricStreamEventPublisherForRoute("live", env)).rejects.toThrow(
      "Redpanda unavailable",
    );
    const retriedPublisher = await createKafkaMetricStreamEventPublisherForRoute("live", env);
    expect(retriedPublisher.publishRows).toBeTypeOf("function");

    expect(kafkaProducerConnect).toHaveBeenCalledTimes(2);
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Redpanda unavailable" }),
      expect.objectContaining({
        tags: {
          metricStreamProducer: "redpanda",
          metricStreamFailure: "publisher-connect",
        },
      }),
    );
  });
});
