import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deleteExpiredPreparations: vi.fn(async () => 0),
  enqueue: vi.fn(async () => undefined),
  listPending: vi.fn(async () => [
    { id: "10000000-0000-4000-8000-000000001994" },
    { id: "20000000-0000-4000-8000-000000001994" },
  ]),
  loggerError: vi.fn(),
  loggerInfo: vi.fn(),
  markDispatched: vi.fn(async () => undefined),
  markOverdue: vi.fn(async () => 0),
}));

vi.mock("../db/account-erasure-processing.ts", () => ({
  deleteExpiredAccountErasurePreparations: mocks.deleteExpiredPreparations,
  listPendingAccountErasureRequests: mocks.listPending,
  markAccountErasureDispatched: mocks.markDispatched,
  markOverdueAccountErasureRequests: mocks.markOverdue,
}));

vi.mock("./queues.ts", () => ({
  enqueueAccountErasure: mocks.enqueue,
}));

vi.mock("../logger.ts", () => ({
  logger: {
    error: mocks.loggerError,
    info: mocks.loggerInfo,
  },
}));

vi.mock("@sentry/node", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

import * as Sentry from "@sentry/node";
import {
  dispatchAccountErasureOutbox,
  startAccountErasureOutboxDispatcher,
} from "./account-erasure-outbox.ts";

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("account-erasure outbox", () => {
  const database = { execute: vi.fn(async () => []) };
  const queue = { add: vi.fn(async () => undefined) };

  it("enqueues each due request before marking its durable row dispatched", async () => {
    await expect(dispatchAccountErasureOutbox(database, queue)).resolves.toBe(2);

    expect(mocks.deleteExpiredPreparations).toHaveBeenCalledWith(database, 100);
    expect(mocks.enqueue).toHaveBeenNthCalledWith(
      1,
      { id: "10000000-0000-4000-8000-000000001994" },
      queue,
    );
    expect(mocks.markDispatched).toHaveBeenNthCalledWith(
      1,
      database,
      "10000000-0000-4000-8000-000000001994",
    );
    expect(mocks.enqueue).toHaveBeenNthCalledWith(
      2,
      { id: "20000000-0000-4000-8000-000000001994" },
      queue,
    );
  });

  it.each([
    "deleteExpiredPreparations",
    "markOverdue",
    "listPending",
    "enqueue",
    "markDispatched",
  ] as const)("reports %s safely and stops the batch", async (stage) => {
    const cause = { code: stage === "enqueue" ? "private" : "57P03" };
    const error = Object.assign(new Error("private message", { cause }), { name: "private name" });
    mocks[stage].mockRejectedValueOnce(error);
    const dispatcher = startAccountErasureOutboxDispatcher(database, queue);
    await dispatcher.close();

    const fields = { stage, failureClass: stage === "enqueue" ? "unknown" : "infrastructure" };
    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(
      new Error("Account erasure outbox dispatch failed"),
      { tags: { source: "account-erasure-outbox", ...fields } },
    );
    const reported = vi.mocked(Sentry.captureException).mock.calls[0]?.[0];
    expect(reported).toBeInstanceOf(Error);
    expect(reported).not.toHaveProperty("cause");
    expect(JSON.stringify(vi.mocked(Sentry.captureException).mock.calls)).not.toContain("private");
    expect(mocks.loggerError).toHaveBeenCalledExactlyOnceWith(
      "[account-erasure-outbox] Dispatch failed",
      fields,
    );
    expect(mocks.enqueue).toHaveBeenCalledTimes(
      stage === "enqueue" || stage === "markDispatched" ? 1 : 0,
    );
    expect(mocks.markDispatched).toHaveBeenCalledTimes(stage === "markDispatched" ? 1 : 0);
  });

  it("rejects direct dispatch with the original failure", async () => {
    const error = new Error("private");
    mocks.listPending.mockRejectedValueOnce(error);
    await expect(dispatchAccountErasureOutbox(database, queue)).rejects.toBe(error);
  });

  it("starts each poll at cleanup even after a successful batch", async () => {
    vi.useFakeTimers();
    mocks.deleteExpiredPreparations
      .mockResolvedValueOnce(0)
      .mockRejectedValueOnce(new Error("private"));
    const dispatcher = startAccountErasureOutboxDispatcher(database, queue, 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    await dispatcher.close();
    expect(mocks.loggerError).toHaveBeenCalledExactlyOnceWith(
      "[account-erasure-outbox] Dispatch failed",
      {
        stage: "deleteExpiredPreparations",
        failureClass: "unknown",
      },
    );
  });

  it("resumes on the next poll after failure", async () => {
    vi.useFakeTimers();
    mocks.listPending.mockRejectedValueOnce(new Error("private"));
    const dispatcher = startAccountErasureOutboxDispatcher(database, queue, 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    await dispatcher.close();
    expect(Sentry.captureException).toHaveBeenCalledOnce();
    expect(mocks.enqueue).toHaveBeenCalledTimes(2);
    expect(mocks.markDispatched).toHaveBeenCalledTimes(2);
  });
});
