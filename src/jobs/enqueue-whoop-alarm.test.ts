import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWhoopAlarmQueue, enqueueWhoopAlarm } from "./enqueue-whoop-alarm.ts";

const mocks = vi.hoisted(() => {
  const events = { name: "whoop-alarm-events" };
  const listenerConnection = { port: 6379 };
  const commandConnection = { port: 6380 };
  const waitUntilFinished = vi.fn();
  const add = vi.fn(async () => ({ waitUntilFinished }));
  const setGlobalConcurrency = vi.fn();
  return {
    events,
    listenerConnection,
    commandConnection,
    waitUntilFinished,
    add,
    setGlobalConcurrency,
    Queue: vi.fn(function vitestConstructor() {
      return { add, setGlobalConcurrency };
    }),
    QueueEvents: vi.fn(function vitestConstructor() {
      return events;
    }),
  };
});

vi.mock("bullmq", () => ({ Queue: mocks.Queue, QueueEvents: mocks.QueueEvents }));
vi.mock("./queues.ts", () => ({
  getRedisCommandConnection: () => mocks.commandConnection,
  getRedisConnection: () => mocks.listenerConnection,
}));

describe("WHOOP alarm queue", () => {
  const userId = "20000000-0000-4000-8000-000000000002";
  const operation = { action: "read", timezone: "America/Los_Angeles" } as const;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-30T14:30:00Z"));
  });

  afterEach(() => vi.useRealTimers());

  it("accepts an explicit Redis connection for the producer", () => {
    const connection = { port: 6381 };
    createWhoopAlarmQueue(connection);
    expect(mocks.Queue).toHaveBeenCalledExactlyOnceWith("whoop-alarm", { connection });
  });

  it("serializes alarm jobs, bounds their lifetime, and reuses the queue and listener", async () => {
    const result = { error: "scheduleChanged" };
    mocks.waitUntilFinished.mockResolvedValue(result);
    await expect(enqueueWhoopAlarm(userId, operation)).resolves.toEqual(result);
    await expect(enqueueWhoopAlarm(userId, operation)).resolves.toEqual(result);

    expect(mocks.Queue).toHaveBeenCalledExactlyOnceWith("whoop-alarm", {
      connection: mocks.commandConnection,
    });
    expect(mocks.QueueEvents).toHaveBeenCalledExactlyOnceWith("whoop-alarm", {
      connection: mocks.listenerConnection,
    });
    expect(mocks.setGlobalConcurrency).toHaveBeenCalledWith(1);
    expect(mocks.setGlobalConcurrency).toHaveBeenCalledBefore(mocks.add);
    expect(mocks.add).toHaveBeenCalledWith(
      "read",
      { userId, operation, expiresAt: Date.now() + 20_000 },
      { removeOnComplete: { age: 60 }, removeOnFail: { age: 60 } },
    );
    expect(mocks.waitUntilFinished).toHaveBeenCalledWith(mocks.events, 20_000);
  });

  it("rejects a malformed job result from the worker", async () => {
    mocks.waitUntilFinished.mockResolvedValueOnce({ error: "unrecognized" });
    await expect(enqueueWhoopAlarm(userId, operation)).rejects.toThrow();
  });
});
