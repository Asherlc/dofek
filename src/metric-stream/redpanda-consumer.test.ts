import type { ConsumerConfig } from "kafkajs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMetricStreamDeletedEvent, createMetricStreamEvent } from "./events.ts";
import {
  createKafkaMetricStreamConsumerFromEnv,
  runMetricStreamEventConsumer,
} from "./redpanda-consumer.ts";

const captureException = vi.hoisted(() => vi.fn());
const loggerError = vi.hoisted(() => vi.fn());
const loggerInfo = vi.hoisted(() => vi.fn());
const operationRevision = "1000000000000000";
const kafkaConsumerConnect = vi.hoisted(() => vi.fn(async () => undefined));
const kafkaConsumerOn = vi.hoisted(() => vi.fn());
const kafkaConsumerSubscribe = vi.hoisted(() => vi.fn(async () => undefined));
const kafkaConsumerRun = vi.hoisted(() => vi.fn(async () => undefined));
const kafkaConsumerStop = vi.hoisted(() => vi.fn(async (): Promise<void> => undefined));
const kafkaConsumerDisconnect = vi.hoisted(() => vi.fn(async (): Promise<void> => undefined));
const kafkaAdminConnect = vi.hoisted(() => vi.fn(async () => undefined));
const kafkaAdminCreateTopics = vi.hoisted(() => vi.fn(async () => true));
const kafkaAdminDescribeConfigs = vi.hoisted(() =>
  vi.fn(async (options: { resources: { name: string }[] }) => ({
    resources: [
      {
        resourceName: options.resources[0]?.name,
        resourceType: 2,
        errorCode: 0,
        errorMessage: null,
        configEntries: [
          { configName: "cleanup.policy", configValue: "delete" },
          { configName: "retention.ms", configValue: "604800000" },
          { configName: "retention.bytes", configValue: "1073741824" },
        ],
      },
    ],
    throttleTime: 0,
  })),
);

const kafkaAdminDisconnect = vi.hoisted(() => vi.fn(async () => undefined));
const kafkaProducerConnect = vi.hoisted(() => vi.fn(async () => undefined));
const kafkaProducerDisconnect = vi.hoisted(() => vi.fn(async () => undefined));
const kafkaProducerSend = vi.hoisted(() => vi.fn(async () => undefined));
const kafkaConsumerFactory = vi.hoisted(() =>
  vi.fn((_config: ConsumerConfig) => ({
    connect: kafkaConsumerConnect,
    events: {
      CRASH: "consumer.crash",
      DISCONNECT: "consumer.disconnect",
      GROUP_JOIN: "consumer.group_join",
      REBALANCING: "consumer.rebalancing",
      STOP: "consumer.stop",
    },
    on: kafkaConsumerOn,
    subscribe: kafkaConsumerSubscribe,
    run: kafkaConsumerRun,
    stop: kafkaConsumerStop,
    disconnect: kafkaConsumerDisconnect,
  })),
);
const kafkaConstructor = vi.hoisted(() =>
  vi.fn(function vitestConstructor() {
    return {
      admin: () => ({
        describeConfigs: kafkaAdminDescribeConfigs,
        connect: kafkaAdminConnect,
        createTopics: kafkaAdminCreateTopics,
        disconnect: kafkaAdminDisconnect,
      }),
      consumer: kafkaConsumerFactory,
      producer: () => ({
        connect: kafkaProducerConnect,
        disconnect: kafkaProducerDisconnect,
        send: kafkaProducerSend,
      }),
    };
  }),
);

vi.mock("kafkajs", () => ({
  default: {
    ConfigResourceTypes: { TOPIC: 2 },
  },
  Kafka: kafkaConstructor,
}));
vi.mock("@sentry/node", () => ({
  captureException,
}));
vi.mock("../logger.ts", () => ({
  logger: {
    error: loggerError,
    info: loggerInfo,
  },
}));

const event = createMetricStreamEvent(
  {
    recordedAt: "2026-06-06T19:00:00.000Z",
    userId: "00000000-0000-0000-0000-000000000001",
    providerId: "apple_health",
    externalId: "hk:heart-rate-1",
    deviceId: "Apple Watch",
    sourceType: "api",
    channel: "heart_rate",
    scalar: 72,
  },
  operationRevision,
);

beforeEach(() => {
  captureException.mockClear();
  loggerError.mockClear();
  loggerInfo.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runMetricStreamEventConsumer", () => {
  it("reports lag, sink latency, and deletion throughput for each consumed batch", async () => {
    vi.spyOn(performance, "now")
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(1_100)
      .mockReturnValueOnce(1_200)
      .mockReturnValueOnce(2_200)
      .mockReturnValueOnce(2_400)
      .mockReturnValueOnce(3_200);
    const deleteEvent = createMetricStreamDeletedEvent(
      { activityId: "20000000-0000-4000-8000-000000000001" },
      operationRevision,
    );
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async (options) => {
        await options.eachBatch({
          batch: {
            topic: "metric-stream-v1",
            partition: 2,
            highWatermark: "30",
            messages: [
              { offset: "20", value: Buffer.from(JSON.stringify(deleteEvent)) },
              { offset: "21", value: Buffer.from(JSON.stringify(event)) },
            ],
          },
          commitOffsetsIfNecessary: vi.fn(async () => undefined),
          heartbeat: vi.fn(async () => undefined),
          resolveOffset: vi.fn(),
        });
        await options.eachBatch({
          batch: {
            topic: "metric-stream-v1",
            partition: 2,
            highWatermark: "50",
            messages: [{ offset: "22", value: Buffer.from(JSON.stringify(event)) }],
          },
          commitOffsetsIfNecessary: vi.fn(async () => undefined),
          heartbeat: vi.fn(async () => undefined),
          resolveOffset: vi.fn(),
        });
      }),
    };

    await runMetricStreamEventConsumer({
      consumer,
      handleEvents: vi.fn(async () => undefined),
      quarantine: {
        connect: vi.fn(async () => undefined),
        write: vi.fn(async () => undefined),
      },
      topic: "metric-stream-v1",
    });

    expect(loggerInfo).toHaveBeenCalledWith(
      "metric_stream.consumer_batch",
      expect.objectContaining({
        topic: "metric-stream-v1",
        partition: 2,
        first_offset: "20",
        last_offset: "21",
        high_watermark: "30",
        consumer_lag: 8,
        consumer_lag_growth_per_second: null,
        event_count: 2,
        deletion_event_count: 1,
        sink_duration_ms: 100,
        average_batch_event_cost_ms: 50,
        deletion_events_per_second: 10,
      }),
    );
    expect(loggerInfo).toHaveBeenLastCalledWith(
      "metric_stream.consumer_batch",
      expect.objectContaining({
        consumer_lag: 27,
        consumer_lag_growth_per_second: 9.5,
      }),
    );
  });

  it("reports oldest record age from the minimum valid message timestamp across the batch", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_006_000);
    const value = Buffer.from(JSON.stringify(event));
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async (options) => {
        await options.eachBatch({
          batch: {
            topic: "metric-stream-v1",
            partition: 2,
            messages: [
              { offset: "20", timestamp: "1700000003000", value },
              { offset: "21", timestamp: "1700000001000", value: null },
              { offset: "22", timestamp: "not-a-number", value },
              { offset: "23", timestamp: "-1000", value },
              { offset: "24", timestamp: "", value },
              { offset: "25", value },
              { offset: "26", timestamp: "1700000009000", value },
              { offset: "27", timestamp: "1700000000000", value: Buffer.from("{not-json") },
            ],
          },
          commitOffsetsIfNecessary: vi.fn(async () => undefined),
          heartbeat: vi.fn(async () => undefined),
          resolveOffset: vi.fn(),
        });
      }),
    };

    await runMetricStreamEventConsumer({
      consumer,
      handleEvents: vi.fn(async () => undefined),
      quarantine: {
        connect: vi.fn(async () => undefined),
        write: vi.fn(async () => undefined),
      },
      topic: "metric-stream-v1",
    });

    expect(loggerInfo).toHaveBeenCalledWith(
      "metric_stream.consumer_batch",
      expect.objectContaining({ oldest_record_age_ms: 6_000 }),
    );
  });

  it("clamps a future oldest timestamp to zero and reports null when no timestamp is valid", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_006_000);
    const value = Buffer.from(JSON.stringify(event));
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async (options) => {
        for (const messages of [
          [{ offset: "30", timestamp: "1700000011000", value }],
          [
            { offset: "31", timestamp: "Infinity", value },
            { offset: "32", timestamp: "-1", value },
            { offset: "33", value },
            { offset: "34", timestamp: "", value: null },
          ],
        ]) {
          await options.eachBatch({
            batch: { topic: "metric-stream-v1", partition: 2, messages },
            commitOffsetsIfNecessary: vi.fn(async () => undefined),
            heartbeat: vi.fn(async () => undefined),
            resolveOffset: vi.fn(),
          });
        }
      }),
    };

    await runMetricStreamEventConsumer({
      consumer,
      handleEvents: vi.fn(async () => undefined),
      quarantine: {
        connect: vi.fn(async () => undefined),
        write: vi.fn(async () => undefined),
      },
      topic: "metric-stream-v1",
    });

    expect(loggerInfo).toHaveBeenCalledWith(
      "metric_stream.consumer_batch",
      expect.objectContaining({ oldest_record_age_ms: 0 }),
    );
    expect(loggerInfo).toHaveBeenLastCalledWith(
      "metric_stream.consumer_batch",
      expect.objectContaining({ oldest_record_age_ms: null }),
    );
  });

  it("reports oldest record age for a large batch without spreading its messages", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_005_000);
    const message = { offset: "0", timestamp: "1700000000000", value: null };
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async (options) => {
        await options.eachBatch({
          batch: {
            topic: "metric-stream-v1",
            partition: 2,
            messages: Array.from({ length: 200_000 }, () => message),
          },
          commitOffsetsIfNecessary: vi.fn(async () => undefined),
          heartbeat: vi.fn(async () => undefined),
          resolveOffset() {},
        });
      }),
    };

    await runMetricStreamEventConsumer({
      consumer,
      handleEvents: vi.fn(async () => undefined),
      quarantine: {
        connect: vi.fn(async () => undefined),
        write: vi.fn(async () => undefined),
      },
      topic: "metric-stream-v1",
    });

    expect(loggerInfo).toHaveBeenCalledWith(
      "metric_stream.consumer_batch",
      expect.objectContaining({ oldest_record_age_ms: 5_000 }),
    );
  });

  it("reports lag from the consumed offset when a tombstone follows valid data", async () => {
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async (options) => {
        await options.eachBatch({
          batch: {
            topic: "metric-stream-v1",
            partition: 4,
            highWatermark: "30",
            messages: [
              { offset: "20", value: Buffer.from(JSON.stringify(event)) },
              { offset: "21", value: null },
            ],
          },
          commitOffsetsIfNecessary: vi.fn(async () => undefined),
          heartbeat: vi.fn(async () => undefined),
          resolveOffset: vi.fn(),
        });
      }),
    };

    await runMetricStreamEventConsumer({
      consumer,
      handleEvents: vi.fn(async () => undefined),
      quarantine: { connect: vi.fn(async () => undefined), write: vi.fn(async () => undefined) },
      topic: "metric-stream-v1",
    });

    expect(loggerInfo).toHaveBeenCalledWith(
      "metric_stream.consumer_batch",
      expect.objectContaining({ last_offset: "21", consumer_lag: 8 }),
    );
  });

  it("reports lag for a tombstone-only batch without fabricating sink cost", async () => {
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async (options) => {
        await options.eachBatch({
          batch: {
            topic: "metric-stream-v1",
            partition: 5,
            highWatermark: "31",
            messages: [{ offset: "25", value: null }],
          },
          commitOffsetsIfNecessary: vi.fn(async () => undefined),
          heartbeat: vi.fn(async () => undefined),
          resolveOffset: vi.fn(),
        });
      }),
    };

    await runMetricStreamEventConsumer({
      consumer,
      handleEvents: vi.fn(async () => undefined),
      quarantine: { connect: vi.fn(async () => undefined), write: vi.fn(async () => undefined) },
      topic: "metric-stream-v1",
    });

    expect(loggerInfo).toHaveBeenCalledWith(
      "metric_stream.consumer_batch",
      expect.objectContaining({
        last_offset: "25",
        consumer_lag: 5,
        event_count: 0,
        sink_duration_ms: null,
        average_batch_event_cost_ms: null,
        deletion_events_per_second: null,
      }),
    );
  });

  it("subscribes to the metric stream topic and handles parsed events before resolving offsets", async () => {
    const connect = vi.fn(async () => undefined);
    const subscribe = vi.fn(async () => undefined);
    const resolveOffset = vi.fn();
    const heartbeat = vi.fn(async () => undefined);
    const commitOffsetsIfNecessary = vi.fn(async () => undefined);
    const handleEvents = vi.fn(async () => undefined);
    const quarantine = {
      connect: vi.fn(async () => undefined),
      write: vi.fn(async () => undefined),
    };
    const consumer = {
      connect,
      subscribe,
      run: vi.fn(async (options) => {
        await options.eachBatch({
          batch: {
            topic: "metric-stream-v1",
            partition: 2,
            messages: [
              {
                offset: "12",
                value: Buffer.from(JSON.stringify(event)),
              },
            ],
          },
          commitOffsetsIfNecessary,
          heartbeat,
          resolveOffset,
        });
      }),
    };

    await runMetricStreamEventConsumer({
      consumer,
      handleEvents,
      quarantine,
      topic: "metric-stream-v1",
    });

    expect(quarantine.connect).toHaveBeenCalledOnce();
    expect(quarantine.write).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalled();
    expect(subscribe).toHaveBeenCalledWith({ topic: "metric-stream-v1", fromBeginning: true });
    expect(handleEvents).toHaveBeenCalledWith([event], {
      topic: "metric-stream-v1",
      partition: 2,
      eventOffsets: ["12"],
      eventTransports: [{ timestamp: null }],
      heartbeat,
    });
    expect(resolveOffset).toHaveBeenCalledWith("12");
    expect(commitOffsetsIfNecessary).toHaveBeenCalled();
  });

  it("registers a supplied lifecycle listener before consuming events", async () => {
    const observeGroupLifecycle = vi.fn();
    const lifecycleListener = {
      markGroupJoined: vi.fn(),
      markUnavailable: vi.fn(),
    };
    const consumer = {
      connect: vi.fn(async () => undefined),
      observeGroupLifecycle,
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async () => undefined),
    };

    await runMetricStreamEventConsumer({
      consumer,
      handleEvents: vi.fn(async () => undefined),
      lifecycleListener,
      quarantine: {
        connect: vi.fn(async () => undefined),
        write: vi.fn(async () => undefined),
      },
      topic: "metric-stream-v1",
    });

    expect(observeGroupLifecycle).toHaveBeenCalledWith(lifecycleListener);
    expect(observeGroupLifecycle.mock.invocationCallOrder[0]).toBeLessThan(
      consumer.run.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("does not register the consumer lifecycle observer without a listener", async () => {
    const observeGroupLifecycle = vi.fn();
    const consumer = {
      connect: vi.fn(async () => undefined),
      observeGroupLifecycle,
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async () => undefined),
    };

    await runMetricStreamEventConsumer({
      consumer,
      handleEvents: vi.fn(async () => undefined),
      quarantine: {
        connect: vi.fn(async () => undefined),
        write: vi.fn(async () => undefined),
      },
      topic: "metric-stream-v1",
    });

    expect(observeGroupLifecycle).not.toHaveBeenCalled();
  });

  it("passes delete events to sinks in Redpanda batch order", async () => {
    const deleteEvent = createMetricStreamDeletedEvent(
      { activityId: "20000000-0000-4000-8000-000000000001" },
      operationRevision,
    );
    const handleEvents = vi.fn(async () => undefined);
    const heartbeat = vi.fn(async () => undefined);
    const quarantine = {
      connect: vi.fn(async () => undefined),
      write: vi.fn(async () => undefined),
    };
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async (options) => {
        await options.eachBatch({
          batch: {
            topic: "metric-stream-v1",
            partition: 2,
            messages: [
              {
                offset: "20",
                value: Buffer.from(JSON.stringify(deleteEvent)),
              },
              {
                offset: "21",
                value: Buffer.from(JSON.stringify(event)),
              },
            ],
          },
          commitOffsetsIfNecessary: vi.fn(async () => undefined),
          heartbeat,
          resolveOffset: vi.fn(),
        });
      }),
    };

    await runMetricStreamEventConsumer({
      consumer,
      handleEvents,
      quarantine,
      topic: "metric-stream-v1",
    });

    expect(handleEvents).toHaveBeenCalledWith([deleteEvent, event], {
      topic: "metric-stream-v1",
      partition: 2,
      eventOffsets: ["20", "21"],
      eventTransports: [{ timestamp: null }, { timestamp: null }],
      heartbeat,
    });
  });

  it("does not resolve offsets when the handler fails", async () => {
    const resolveOffset = vi.fn();
    const handleEvents = vi.fn(async () => {
      throw new Error("sink failed");
    });
    const quarantine = {
      connect: vi.fn(async () => undefined),
      write: vi.fn(async () => undefined),
    };
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async (options) => {
        await options.eachBatch({
          batch: {
            topic: "metric-stream-v1",
            partition: 2,
            messages: [
              {
                offset: "12",
                value: Buffer.from(JSON.stringify(event)),
              },
            ],
          },
          commitOffsetsIfNecessary: vi.fn(async () => undefined),
          heartbeat: vi.fn(async () => undefined),
          resolveOffset,
        });
      }),
    };

    await expect(
      runMetricStreamEventConsumer({
        consumer,
        handleEvents,
        quarantine,
        topic: "metric-stream-v1",
      }),
    ).rejects.toThrow("sink failed");

    expect(resolveOffset).not.toHaveBeenCalled();
    expect(loggerInfo).not.toHaveBeenCalled();
  });

  it("skips tombstone messages and does not call the handler for empty batches", async () => {
    const resolveOffset = vi.fn();
    const handleEvents = vi.fn(async () => undefined);
    const commitOffsetsIfNecessary = vi.fn(async () => undefined);
    const heartbeat = vi.fn(async () => undefined);
    const quarantine = {
      connect: vi.fn(async () => undefined),
      write: vi.fn(async () => undefined),
    };
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async (options) => {
        expect(options.eachBatchAutoResolve).toBe(false);
        await options.eachBatch({
          batch: {
            topic: "metric-stream-v1",
            partition: 2,
            messages: [{ offset: "13", value: null }],
          },
          commitOffsetsIfNecessary,
          heartbeat,
          resolveOffset,
        });
      }),
    };

    await runMetricStreamEventConsumer({
      consumer,
      handleEvents,
      quarantine,
      topic: "metric-stream-v1",
    });

    expect(handleEvents).not.toHaveBeenCalled();
    expect(quarantine.write).not.toHaveBeenCalled();
    expect(resolveOffset).toHaveBeenCalledWith("13");
    expect(heartbeat).toHaveBeenCalledOnce();
    expect(commitOffsetsIfNecessary).toHaveBeenCalledOnce();
  });

  it("leaves the complete batch uncommitted when durable quarantine fails", async () => {
    const resolveOffset = vi.fn();
    const handleEvents = vi.fn(async () => undefined);
    const commitOffsetsIfNecessary = vi.fn(async () => undefined);
    const heartbeat = vi.fn(async () => undefined);
    const quarantineError = new Error("quarantine unavailable");
    const quarantine = {
      connect: vi.fn(async () => undefined),
      write: vi.fn(async () => {
        throw quarantineError;
      }),
    };
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async (options) => {
        await options.eachBatch({
          batch: {
            topic: "metric-stream-v1",
            partition: 2,
            messages: [{ offset: "14", value: Buffer.from("{not-json") }],
          },
          commitOffsetsIfNecessary,
          heartbeat,
          resolveOffset,
        });
      }),
    };

    await expect(
      runMetricStreamEventConsumer({
        consumer,
        handleEvents,
        quarantine,
        topic: "metric-stream-v1",
      }),
    ).rejects.toThrow("quarantine unavailable");

    expect(handleEvents).not.toHaveBeenCalled();
    expect(quarantine.write).toHaveBeenCalledWith({
      error: expect.anything(),
      offset: "14",
      partition: 2,
      payload: Buffer.from("{not-json"),
      topic: "metric-stream-v1",
    });
    expect(loggerError).toHaveBeenCalledWith(
      expect.stringContaining("Rejecting malformed Redpanda message at offset 14"),
    );
    expect(captureException).toHaveBeenCalledWith(
      expect.any(SyntaxError),
      expect.objectContaining({
        extra: {
          offset: "14",
          valueBytes: Buffer.byteLength("{not-json"),
        },
        tags: expect.objectContaining({
          metricStreamFailure: "malformed-message",
        }),
      }),
    );
    expect(resolveOffset).not.toHaveBeenCalled();
    expect(heartbeat).not.toHaveBeenCalled();
    expect(commitOffsetsIfNecessary).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(quarantineError, {
      extra: {
        offset: "14",
        partition: 2,
        topic: "metric-stream-v1",
        valueBytes: Buffer.byteLength("{not-json"),
      },
      tags: {
        metricStreamConsumer: "redpanda",
        metricStreamFailure: "quarantine-write",
      },
    });
  });

  it("does not let a later valid message bypass an earlier unhandled offset", async () => {
    const resolveOffset = vi.fn();
    const handleEvents = vi.fn(async () => undefined);
    const quarantine = {
      connect: vi.fn(async () => undefined),
      write: vi.fn(async () => {
        throw new Error("quarantine unavailable");
      }),
    };
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async (options) => {
        await options.eachBatch({
          batch: {
            topic: "metric-stream-v1",
            partition: 2,
            messages: [
              { offset: "14", value: Buffer.from("{not-json") },
              { offset: "15", value: Buffer.from(JSON.stringify(event)) },
            ],
          },
          commitOffsetsIfNecessary: vi.fn(async () => undefined),
          heartbeat: vi.fn(async () => undefined),
          resolveOffset,
        });
      }),
    };

    await expect(
      runMetricStreamEventConsumer({
        consumer,
        handleEvents,
        quarantine,
        topic: "metric-stream-v1",
      }),
    ).rejects.toThrow("quarantine unavailable");

    expect(handleEvents).not.toHaveBeenCalled();
    expect(resolveOffset).not.toHaveBeenCalled();
  });

  it("writes malformed payloads durably before handling later events and committing", async () => {
    const order: string[] = [];
    const resolveOffset = vi.fn((offset: string) => order.push(`resolve:${offset}`));
    const heartbeat = vi.fn(async () => undefined);
    const handleEvents = vi.fn(async () => {
      order.push("handle");
    });
    const quarantine = {
      connect: vi.fn(async () => undefined),
      write: vi.fn(async () => {
        order.push("quarantine");
      }),
    };
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async (options) => {
        await options.eachBatch({
          batch: {
            topic: "metric-stream-v1",
            partition: 2,
            messages: [
              {
                offset: "12",
                timestamp: "1780747200000",
                value: Buffer.from(JSON.stringify(event)),
              },
              { offset: "13", timestamp: "1780747201000", value: null },
              { offset: "14", timestamp: "1780747202000", value: Buffer.from("{not-json") },
              {
                offset: "15",
                timestamp: "1780747203000",
                value: Buffer.from(JSON.stringify(event)),
              },
            ],
          },
          commitOffsetsIfNecessary: vi.fn(async () => {
            order.push("commit");
          }),
          heartbeat,
          resolveOffset,
        });
      }),
    };

    await runMetricStreamEventConsumer({
      consumer,
      handleEvents,
      quarantine,
      topic: "metric-stream-v1",
    });

    expect(quarantine.write).toHaveBeenCalledWith({
      error: expect.anything(),
      offset: "14",
      partition: 2,
      payload: Buffer.from("{not-json"),
      topic: "metric-stream-v1",
    });
    expect(handleEvents).toHaveBeenCalledWith([event, event], {
      topic: "metric-stream-v1",
      partition: 2,
      eventOffsets: ["12", "15"],
      eventTransports: [{ timestamp: "1780747200000" }, { timestamp: "1780747203000" }],
      heartbeat,
    });
    expect(order).toEqual([
      "quarantine",
      "handle",
      "resolve:12",
      "resolve:13",
      "resolve:14",
      "resolve:15",
      "commit",
    ]);
  });
});

describe("createKafkaMetricStreamConsumerFromEnv", () => {
  beforeEach(() => {
    kafkaConstructor.mockClear();
    kafkaConsumerFactory.mockClear();
    kafkaConsumerConnect.mockClear();
    kafkaConsumerOn.mockClear();
    kafkaConsumerSubscribe.mockClear();
    kafkaConsumerRun.mockClear();
    kafkaConsumerStop.mockClear();
    kafkaConsumerDisconnect.mockClear();
    kafkaAdminConnect.mockClear();
    kafkaAdminCreateTopics.mockClear();
    kafkaAdminDescribeConfigs.mockClear();
    kafkaAdminDisconnect.mockClear();
    kafkaProducerConnect.mockClear();
    kafkaProducerDisconnect.mockClear();
    kafkaProducerSend.mockClear();
  });

  it("requires Redpanda brokers", () => {
    expect(() =>
      createKafkaMetricStreamConsumerFromEnv({
        METRIC_STREAM_CONSUMER_GROUP: "history-sink",
        METRIC_STREAM_TOPIC: "metric-stream-v1",
      }),
    ).toThrow("REDPANDA_BROKERS is required");
  });

  it("requires a metric stream topic", () => {
    expect(() =>
      createKafkaMetricStreamConsumerFromEnv({
        METRIC_STREAM_CONSUMER_GROUP: "history-sink",
        REDPANDA_BROKERS: "redpanda:9092",
      }),
    ).toThrow("METRIC_STREAM_TOPIC is required");
  });

  it("rejects broker lists that only contain separators and whitespace", () => {
    expect(() =>
      createKafkaMetricStreamConsumerFromEnv({
        METRIC_STREAM_CONSUMER_GROUP: "history-sink",
        METRIC_STREAM_TOPIC: "metric-stream-v1",
        REDPANDA_BROKERS: " , ",
      }),
    ).toThrow("REDPANDA_BROKERS must contain at least one broker");
  });

  it.each([undefined, ""])("requires a consumer group when configured as %s", (groupId) => {
    expect(() =>
      createKafkaMetricStreamConsumerFromEnv({
        METRIC_STREAM_TOPIC: "metric-stream-history-v1",
        METRIC_STREAM_CONSUMER_GROUP: groupId,
        REDPANDA_BROKERS: "redpanda:9092",
      }),
    ).toThrow("METRIC_STREAM_CONSUMER_GROUP is required");
    expect(kafkaConstructor).not.toHaveBeenCalled();
  });

  it.each([
    { topic: "metric-stream-live-v1", groupId: "live-sink" },
    { topic: "metric-stream-history-v1", groupId: "history-sink" },
  ])(
    "uses the configured $groupId identity and $topic subscription",
    async ({ topic, groupId }) => {
      const configured = createKafkaMetricStreamConsumerFromEnv({
        METRIC_STREAM_TOPIC: topic,
        METRIC_STREAM_CONSUMER_GROUP: groupId,
        REDPANDA_BROKERS: "redpanda:9092",
      });

      await runMetricStreamEventConsumer({
        ...configured,
        handleEvents: vi.fn(async () => undefined),
      });

      expect(kafkaConsumerFactory).toHaveBeenCalledWith(
        expect.objectContaining({ groupId, retry: expect.any(Object) }),
      );
      expect(kafkaConsumerSubscribe).toHaveBeenCalledWith({ topic, fromBeginning: true });
    },
  );

  it("trims broker lists and adapts KafkaJS consumer methods", async () => {
    const { consumer, quarantine, topic } = createKafkaMetricStreamConsumerFromEnv({
      METRIC_STREAM_CONSUMER_GROUP: "metric-stream-clickhouse-sink",
      METRIC_STREAM_TOPIC: "metric-stream-v1",
      REDPANDA_BROKERS: " redpanda:9092 , redpanda:9093 ",
    });

    expect(topic).toBe("metric-stream-v1");
    expect(kafkaConstructor).toHaveBeenCalledWith({
      brokers: ["redpanda:9092", "redpanda:9093"],
      clientId: "dofek-metric-stream-consumer",
    });
    expect(kafkaConsumerFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: "metric-stream-clickhouse-sink",
        retry: expect.any(Object),
      }),
    );

    await consumer.connect();
    await consumer.subscribe({ topic: "metric-stream-v1", fromBeginning: false });
    await consumer.run({
      eachBatchAutoResolve: false,
      eachBatch: async () => undefined,
    });
    await consumer.stop();
    await consumer.disconnect();

    expect(kafkaConsumerConnect).toHaveBeenCalledOnce();
    expect(kafkaConsumerSubscribe).toHaveBeenCalledWith({
      topic: "metric-stream-v1",
      fromBeginning: false,
    });
    expect(kafkaConsumerRun).toHaveBeenCalledWith({
      eachBatchAutoResolve: false,
      eachBatch: expect.any(Function),
    });
    expect(kafkaConsumerStop).toHaveBeenCalledOnce();
    expect(kafkaConsumerDisconnect).toHaveBeenCalledOnce();

    await quarantine.connect();
    await quarantine.disconnect();
    expect(kafkaAdminCreateTopics).toHaveBeenCalledWith({
      topics: [
        {
          configEntries: [
            { name: "cleanup.policy", value: "delete" },
            { name: "retention.ms", value: "604800000" },
            { name: "retention.bytes", value: "1073741824" },
          ],
          topic: "metric-stream-v1.quarantine.v1",
        },
      ],
      waitForLeaders: true,
    });
    expect(kafkaAdminDescribeConfigs).toHaveBeenCalledWith({
      includeSynonyms: false,
      resources: [
        {
          configNames: ["cleanup.policy", "retention.ms", "retention.bytes"],
          name: "metric-stream-v1.quarantine.v1",
          type: 2,
        },
      ],
    });
    expect(kafkaProducerConnect).toHaveBeenCalledOnce();
    expect(kafkaProducerDisconnect).toHaveBeenCalledOnce();
  });

  it.each(["stop", "disconnect"] as const)(
    "prevents KafkaJS restart recovery as soon as public %s begins",
    async (method) => {
      let resolveNativeOperation: (() => void) | undefined;
      const nativeOperation = new Promise<void>((resolve) => {
        resolveNativeOperation = resolve;
      });
      const nativeMethod = method === "stop" ? kafkaConsumerStop : kafkaConsumerDisconnect;
      nativeMethod.mockReturnValueOnce(nativeOperation);

      const { consumer } = createKafkaMetricStreamConsumerFromEnv({
        METRIC_STREAM_CONSUMER_GROUP: "metric-stream-clickhouse-sink",
        METRIC_STREAM_TOPIC: "metric-stream-v1",
        REDPANDA_BROKERS: "redpanda:9092",
      });
      const consumerConfig = kafkaConsumerFactory.mock.calls[0]?.[0];
      const restartOnFailure = consumerConfig?.retry?.restartOnFailure;

      expect(restartOnFailure).toBeTypeOf("function");
      await expect(restartOnFailure?.(new Error("consumer crashed"))).resolves.toBe(true);

      const shutdown = method === "stop" ? consumer.stop() : consumer.disconnect();

      expect(nativeMethod).toHaveBeenCalledOnce();
      await expect(restartOnFailure?.(new Error("consumer crashed"))).resolves.toBe(false);

      resolveNativeOperation?.();
      await shutdown;

      await expect(restartOnFailure?.(new Error("consumer crashed"))).resolves.toBe(false);
    },
  );

  it("forwards Kafka group lifecycle events to sink readiness", () => {
    const { consumer } = createKafkaMetricStreamConsumerFromEnv({
      METRIC_STREAM_CONSUMER_GROUP: "metric-stream-clickhouse-sink",
      METRIC_STREAM_TOPIC: "metric-stream-v1",
      REDPANDA_BROKERS: "redpanda:9092",
    });
    const readiness = {
      markGroupJoined: vi.fn(),
      markUnavailable: vi.fn(),
    };

    consumer.observeGroupLifecycle?.(readiness);

    expect(kafkaConsumerOn).toHaveBeenCalledWith("consumer.group_join", expect.any(Function));
    expect(kafkaConsumerOn).toHaveBeenCalledWith("consumer.rebalancing", expect.any(Function));
    expect(kafkaConsumerOn).toHaveBeenCalledWith("consumer.disconnect", expect.any(Function));
    expect(kafkaConsumerOn).toHaveBeenCalledWith("consumer.stop", expect.any(Function));
    expect(kafkaConsumerOn).toHaveBeenCalledWith("consumer.crash", expect.any(Function));

    const groupJoinListener = kafkaConsumerOn.mock.calls.find(
      ([eventName]) => eventName === "consumer.group_join",
    )?.[1];
    const unavailableListeners = kafkaConsumerOn.mock.calls
      .filter(
        ([eventName]) =>
          eventName === "consumer.rebalancing" ||
          eventName === "consumer.disconnect" ||
          eventName === "consumer.stop" ||
          eventName === "consumer.crash",
      )
      .map(([, listener]) => listener);
    if (
      typeof groupJoinListener !== "function" ||
      unavailableListeners.length !== 4 ||
      unavailableListeners.some((listener) => typeof listener !== "function")
    ) {
      throw new Error("expected Kafka lifecycle listeners");
    }

    groupJoinListener();
    for (const unavailableListener of unavailableListeners) {
      unavailableListener();
    }

    expect(readiness.markGroupJoined).toHaveBeenCalledOnce();
    expect(readiness.markUnavailable).toHaveBeenCalledTimes(4);
  });

  it("keeps automatic recovery enabled when KafkaJS reports a crash", async () => {
    const { consumer } = createKafkaMetricStreamConsumerFromEnv({
      METRIC_STREAM_CONSUMER_GROUP: "metric-stream-clickhouse-sink",
      METRIC_STREAM_TOPIC: "metric-stream-v1",
      REDPANDA_BROKERS: "redpanda:9092",
    });
    const restartOnFailure = kafkaConsumerFactory.mock.calls[0]?.[0].retry?.restartOnFailure;

    consumer.observeGroupLifecycle?.({
      markGroupJoined: vi.fn(),
      markUnavailable: vi.fn(),
    });
    const crashListener = kafkaConsumerOn.mock.calls.find(
      ([eventName]) => eventName === "consumer.crash",
    )?.[1];
    if (typeof crashListener !== "function") {
      throw new Error("expected Kafka crash listener");
    }
    crashListener();

    await expect(restartOnFailure?.(new Error("consumer crashed"))).resolves.toBe(true);
  });
});
