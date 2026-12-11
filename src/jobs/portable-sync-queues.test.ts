import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runPortableSyncQueues } from "./portable-sync-queues.ts";
import { createPortableSyncSlot } from "./portable-sync-slot.ts";

const mocks = vi.hoisted(() => ({
  closeQueue: vi.fn(),
  closeWorker: vi.fn(),
  runWorker: vi.fn(),
  getJobCounts: vi.fn(),
  captureException: vi.fn(),
}));

vi.mock("bullmq", async () => ({
  ...(await vi.importActual<typeof import("bullmq")>("bullmq")),
  Worker: class extends EventEmitter {
    run = mocks.runWorker;
    close() {
      return mocks.closeWorker(this);
    }
  },
}));

vi.mock("./queues.ts", () => ({
  createProviderSyncQueue: (provider: string) => ({
    name: `sync-${provider}`,
    setGlobalConcurrency: async () => undefined,
    getJobCounts: mocks.getJobCounts,
    getDelayedCount: async () => 0,
    close: () => mocks.closeQueue(provider),
  }),
}));

vi.mock("../lib/error-reporting.ts", () => ({ captureException: mocks.captureException }));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.closeQueue.mockResolvedValue(undefined);
  mocks.closeWorker.mockResolvedValue(undefined);
  mocks.getJobCounts.mockResolvedValue({ wait: 0, prioritized: 0 });
});

function runWithCandidate(controller = new AbortController()) {
  mocks.getJobCounts.mockResolvedValueOnce({ wait: 1, prioritized: 0 });
  return runPortableSyncQueues({
    providerIds: ["kilter"],
    connection: {},
    processor: vi.fn(),
    signal: controller.signal,
    slot: createPortableSyncSlot({
      eval: vi.fn().mockResolvedValueOnce("idle").mockResolvedValue(1),
    }),
    onReady: vi.fn(),
  });
}

describe("portable sync cleanup", () => {
  it("preserves the first failure when the slot-release EVAL times out", async () => {
    const initialError = new Error("Slot renewal failed");
    const releaseTimeout = new Error("Command timed out");
    const slot = createPortableSyncSlot({
      eval: vi.fn().mockRejectedValueOnce(initialError).mockRejectedValueOnce(releaseTimeout),
    });

    await expect(
      runPortableSyncQueues({
        providerIds: ["kilter", "tension"],
        connection: {},
        processor: vi.fn(),
        signal: new AbortController().signal,
        slot,
        onReady: vi.fn(),
      }),
    ).rejects.toBe(initialError);

    expect(mocks.closeQueue.mock.calls).toEqual([["kilter"], ["tension"]]);
    expect(mocks.captureException).toHaveBeenCalledWith(releaseTimeout, {
      tags: { source: "portable-sync-selector", phase: "release-slot", redis_command: "EVAL" },
    });
  });

  it("rejects when only the final slot release fails", async () => {
    const controller = new AbortController();
    const releaseTimeout = new Error("Command timed out");
    const slot = createPortableSyncSlot({ eval: vi.fn().mockRejectedValueOnce(releaseTimeout) });

    await expect(
      runPortableSyncQueues({
        providerIds: ["kilter"],
        connection: {},
        processor: vi.fn(),
        signal: controller.signal,
        slot,
        onReady: () => controller.abort(),
      }),
    ).rejects.toBe(releaseTimeout);
  });

  it("preserves the worker run failure when closing the worker also fails", async () => {
    const initialError = new Error("Provider worker run failed");
    const closeError = new Error("Provider worker close failed");
    mocks.runWorker.mockRejectedValueOnce(initialError);
    mocks.closeWorker.mockRejectedValueOnce(closeError);

    await expect(runWithCandidate()).rejects.toBe(initialError);

    expect(mocks.captureException).toHaveBeenCalledWith(closeError, {
      tags: { source: "portable-sync-selector", phase: "close-worker", queue: "sync-kilter" },
    });
  });

  it("reports a close error once when BullMQ re-emits the run error and resolves close", async () => {
    const runError = new Error("Provider worker run failed");
    const closeError = new Error("Provider worker close failed");
    mocks.runWorker.mockRejectedValueOnce(runError);
    mocks.closeWorker.mockImplementationOnce(async (worker: EventEmitter) => {
      worker.emit("error", runError);
      worker.emit("error", closeError);
      worker.emit("error", closeError);
    });

    await expect(runWithCandidate()).rejects.toBe(runError);
    expect(mocks.captureException.mock.calls).toEqual([
      [
        closeError,
        { tags: { source: "portable-sync-selector", phase: "close-worker", queue: "sync-kilter" } },
      ],
    ]);
  });

  it("propagates a close-only error emitted by BullMQ during a normal drain", async () => {
    const controller = new AbortController();
    const closeError = new Error("Provider worker close failed");
    mocks.runWorker.mockImplementationOnce(async () => controller.abort());
    mocks.closeWorker.mockImplementationOnce(async (worker: EventEmitter) => {
      worker.emit("error", closeError);
    });

    await expect(runWithCandidate(controller)).rejects.toBe(closeError);
    expect(mocks.closeQueue).toHaveBeenCalledOnce();
  });

  it("propagates a failed blocking disconnect without waiting for a stranded run", async () => {
    const controller = new AbortController();
    const closeError = new Error("Blocking disconnect failed");
    let finishRun = () => {};
    mocks.runWorker.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishRun = resolve;
      }),
    );
    let finishClose = () => {};
    const closed = new Promise<void>((resolve) => {
      finishClose = resolve;
    });
    mocks.closeWorker.mockImplementationOnce(async (worker: EventEmitter) => {
      controller.abort();
      worker.emit("error", closeError);
      finishClose();
    });

    let reason: unknown;
    const result = runWithCandidate(controller).catch((error: unknown) => {
      reason = error;
    });
    try {
      await closed;
      await setImmediate();
      expect(reason).toBe(closeError);
      expect(mocks.closeQueue).toHaveBeenCalledOnce();
    } finally {
      finishRun();
      await result;
    }
  });

  it.each([undefined, new Error("Worker failed during drain")])(
    "waits for the worker run during a drain with error %s",
    async (runError) => {
      const controller = new AbortController();
      mocks.runWorker.mockImplementationOnce(async () => {
        controller.abort();
        if (runError) throw runError;
      });

      const result = expect(runWithCandidate(controller));
      if (runError) await result.rejects.toBe(runError);
      else await result.resolves.toBeUndefined();
      expect(mocks.closeWorker).toHaveBeenCalledOnce();
    },
  );

  it("keeps a run error that arrives after the claim window expires", async () => {
    const controller = new AbortController();
    const runError = new Error("Worker failed after the claim window");
    let failRun = () => {};
    mocks.runWorker.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        failRun = () => reject(runError);
      }),
    );
    mocks.closeWorker.mockImplementationOnce(async () => {
      controller.abort();
      failRun();
    });

    await expect(runWithCandidate(controller)).rejects.toBe(runError);
  });

  it("keeps the run failure when reporting worker cleanup fails", async () => {
    const runError = new Error("Provider worker run failed");
    const closeError = new Error("Provider worker close failed");
    mocks.runWorker.mockRejectedValueOnce(runError);
    mocks.closeWorker.mockRejectedValueOnce(closeError);
    mocks.captureException.mockImplementationOnce(() => {
      throw new Error("Reporting failed");
    });

    await expect(runWithCandidate()).rejects.toBe(runError);
    expect(mocks.closeQueue).toHaveBeenCalledOnce();
  });
});
