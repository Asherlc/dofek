import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunPortableSyncQueuesInput } from "./portable-sync-queues.ts";

const mocks = vi.hoisted(() => ({
  listen: vi.fn(),
  closeReadiness: vi.fn((callback?: (error?: NodeJS.ErrnoException) => void) => callback?.()),
  healthStatus: vi.fn<() => number>(),
  closeQueues: vi.fn(async () => undefined),
  closeLockPool: vi.fn(async () => undefined),
  closeDatabase: vi.fn(async () => undefined),
  shutdownInstrumentation: vi.fn(async () => undefined),
  prepare: vi.fn(async () => undefined),
  run: vi.fn<(input: RunPortableSyncQueuesInput) => Promise<void>>(),
  initProductionSentry: vi.fn(),
  captureException: vi.fn(),
  logError: vi.fn(),
}));

vi.mock("node:http", () => ({
  createServer(
    respond: (request: undefined, response: { writeHead(status: number): { end(): void } }) => void,
  ) {
    mocks.healthStatus.mockImplementation(() => {
      let status = 0;
      respond(undefined, {
        writeHead(value) {
          status = value;
          return { end: vi.fn() };
        },
      });
      return status;
    });
    return { listen: mocks.listen, close: mocks.closeReadiness };
  },
}));
vi.mock("../db/index.ts", () => ({
  createDatabaseFromEnv: vi.fn(() => ({ $client: { end: mocks.closeDatabase } })),
}));
vi.mock("../instrumentation.ts", () => ({
  startInstrumentation: vi.fn(() => ({ shutdown: mocks.shutdownInstrumentation })),
}));
vi.mock("../lib/sentry.ts", () => ({ initProductionSentry: mocks.initProductionSentry }));
vi.mock("../lib/error-reporting.ts", () => ({ captureException: mocks.captureException }));
vi.mock("../logger.ts", () => ({ logger: { info: vi.fn(), error: mocks.logError } }));
vi.mock("../providers/index.ts", () => ({
  getEnabledSyncProviders: vi.fn(() => [{ id: "kilter" }, { id: "tension" }, { id: "strava" }]),
}));
vi.mock("./account-erasure-startup.ts", () => ({ prepareProviderWorker: mocks.prepare }));
vi.mock("./account-erasure-work-guard.ts", () => ({
  createAccountErasureWorkLockPoolFromEnv: vi.fn(() => ({ close: mocks.closeLockPool })),
}));
vi.mock("./portable-sync-queues.ts", () => ({ runPortableSyncQueues: mocks.run }));
vi.mock("./portable-sync-slot.ts", () => ({ createPortableSyncSlot: vi.fn() }));
vi.mock("./provider-sync-processor.ts", () => ({ createProviderSyncProcessor: vi.fn() }));
vi.mock("./queues.ts", () => ({
  getRedisConnection: vi.fn(() => ({})),
  getSharedRedisConnection: vi.fn(() => ({ client: Promise.resolve({}) })),
  closeAllQueueResources: mocks.closeQueues,
}));

const terminationSignals = ["SIGINT", "SIGTERM"] as const;
const previousListeners = new Map<(typeof terminationSignals)[number], Set<unknown>>();

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv("REDIS_URL", "redis://fixture");
  for (const signal of terminationSignals) {
    previousListeners.set(signal, new Set(process.listeners(signal)));
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const signal of terminationSignals) {
    for (const listener of process.listeners(signal)) {
      if (!previousListeners.get(signal)?.has(listener)) process.off(signal, listener);
    }
  }
});

function signalShutdown() {
  const stop = process.listeners("SIGTERM").find((listener) => {
    return !previousListeners.get("SIGTERM")?.has(listener);
  });
  if (!stop) throw new Error("The worker did not register a shutdown handler");
  stop("SIGTERM");
}

describe("portable sync worker startup", () => {
  it("starts only the configured queues, then drains and flushes on shutdown", async () => {
    vi.stubEnv("SYNC_WORKER_PROVIDERS", "kilter,tension,kilter");
    mocks.run.mockImplementationOnce(async ({ providerIds, signal, onReady }) => {
      expect(mocks.prepare).toHaveBeenCalledOnce();
      expect(providerIds).toEqual(["kilter", "tension"]);
      onReady();
      expect(mocks.listen).toHaveBeenCalledWith(3002, "::");
      expect(mocks.healthStatus()).toBe(200);
      signalShutdown();
      expect(signal.aborted).toBe(true);
      expect(mocks.healthStatus()).toBe(503);
    });

    await import("./portable-sync-worker.ts");

    expect(mocks.closeReadiness).toHaveBeenCalledOnce();
    expect(mocks.closeQueues).toHaveBeenCalledOnce();
    expect(mocks.closeLockPool).toHaveBeenCalledOnce();
    expect(mocks.closeDatabase).toHaveBeenCalledOnce();
    expect(mocks.shutdownInstrumentation).toHaveBeenCalledOnce();
    expect(mocks.closeQueues).toHaveBeenCalledBefore(mocks.shutdownInstrumentation);
  });

  it("opts the portable worker into Sentry's fatal exit while keeping graceful signal shutdown", async () => {
    vi.stubEnv("SYNC_WORKER_PROVIDERS", "kilter");
    vi.stubEnv("SENTRY_DSN", "https://key@sentry.example/456");

    await import("./portable-sync-worker.ts");

    expect(mocks.initProductionSentry).toHaveBeenCalledWith("https://key@sentry.example/456", {
      exitOnUncaughtException: true,
    });
    for (const signal of terminationSignals) {
      const added = process.listeners(signal).filter((listener) => {
        return !previousListeners.get(signal)?.has(listener);
      });
      expect(added).toHaveLength(1);
    }
  });

  it.each([new Error("Portable selector failed"), undefined])(
    "preserves a selector failure of %s when closing Redis times out",
    async (initialError) => {
      vi.stubEnv("SYNC_WORKER_PROVIDERS", "kilter");
      const quitTimeout = new Error("Command timed out");
      mocks.run.mockRejectedValueOnce(initialError);
      mocks.closeQueues.mockRejectedValueOnce(quitTimeout);

      await expect(import("./portable-sync-worker.ts")).rejects.toBe(initialError);

      expect(mocks.captureException).toHaveBeenCalledWith(quitTimeout, {
        tags: { source: "portable-sync-worker", phase: "close-queue-connections" },
      });
      expect(mocks.closeLockPool).toHaveBeenCalledOnce();
      expect(mocks.closeDatabase).toHaveBeenCalledOnce();
      expect(mocks.shutdownInstrumentation).toHaveBeenCalledOnce();
    },
  );

  it("waits for other resource closures and keeps a cleanup-only failure fatal", async () => {
    vi.stubEnv("SYNC_WORKER_PROVIDERS", "kilter");
    let finishDatabase = () => {};
    const database = new Promise<undefined>((resolve) => {
      finishDatabase = () => resolve(undefined);
    });
    const quitTimeout = new Error("Command timed out");
    const shutdownError = new Error("Telemetry shutdown failed");
    mocks.closeQueues.mockRejectedValueOnce(quitTimeout);
    mocks.closeDatabase.mockReturnValueOnce(database);
    mocks.shutdownInstrumentation.mockRejectedValueOnce(shutdownError);

    const result = import("./portable-sync-worker.ts").then(
      () => ({ status: "fulfilled" }),
      (reason: unknown) => ({ status: "rejected", reason }),
    );
    try {
      await vi.waitFor(() => expect(mocks.closeDatabase).toHaveBeenCalledOnce());
      expect(mocks.shutdownInstrumentation).not.toHaveBeenCalled();
    } finally {
      finishDatabase();
    }

    expect(await result).toEqual({ status: "rejected", reason: quitTimeout });
    expect(mocks.captureException).toHaveBeenCalledWith(shutdownError, {
      tags: { source: "portable-sync-worker", phase: "shutdown-telemetry" },
    });
  });

  it("keeps the selector error and flushes the SDK when cleanup reporting throws", async () => {
    vi.stubEnv("SYNC_WORKER_PROVIDERS", "kilter");
    const initialError = new Error("Portable selector failed");
    const quitTimeout = new Error("Command timed out");
    mocks.run.mockRejectedValueOnce(initialError);
    mocks.closeQueues.mockRejectedValueOnce(quitTimeout);
    mocks.captureException.mockImplementationOnce(() => {
      throw new Error("Reporting unavailable");
    });

    await expect(import("./portable-sync-worker.ts")).rejects.toBe(initialError);
    expect(mocks.logError.mock.calls).toEqual([
      [
        "[portable-sync-worker] Failed to report cleanup error",
        { phase: "close-queue-connections" },
      ],
    ]);
    expect(mocks.closeLockPool).toHaveBeenCalledOnce();
    expect(mocks.closeDatabase).toHaveBeenCalledOnce();
    expect(mocks.shutdownInstrumentation).toHaveBeenCalledOnce();
  });

  it("stops readiness on SIGTERM and waits for its callback before SDK shutdown", async () => {
    vi.stubEnv("SYNC_WORKER_PROVIDERS", "kilter");
    let finishReadiness: (() => void) | undefined;
    mocks.closeReadiness.mockImplementationOnce((callback) => {
      finishReadiness = callback;
    });
    mocks.run.mockImplementationOnce(async ({ onReady }) => {
      onReady();
      signalShutdown();
      expect(mocks.closeReadiness).toHaveBeenCalledOnce();
    });

    const result = import("./portable-sync-worker.ts");
    try {
      await vi.waitFor(() => expect(mocks.closeDatabase).toHaveBeenCalledOnce());
      expect(mocks.closeReadiness).toHaveBeenCalledOnce();
      expect(mocks.shutdownInstrumentation).not.toHaveBeenCalled();
    } finally {
      finishReadiness?.();
      await result;
    }
    expect(mocks.shutdownInstrumentation).toHaveBeenCalledOnce();
  });

  it("still flushes when readiness was never started", async () => {
    vi.stubEnv("SYNC_WORKER_PROVIDERS", "kilter");
    const notRunning = Object.assign(new Error("Server is not running"), {
      code: "ERR_SERVER_NOT_RUNNING",
    });
    mocks.closeReadiness.mockImplementationOnce((callback) => callback?.(notRunning));
    const initialError = new Error("Startup failed before readiness");
    mocks.prepare.mockRejectedValueOnce(initialError);

    await expect(import("./portable-sync-worker.ts")).rejects.toBe(initialError);
    expect(mocks.closeReadiness).toHaveBeenCalledWith(expect.any(Function));
    expect(mocks.captureException).not.toHaveBeenCalled();
    expect(mocks.shutdownInstrumentation).toHaveBeenCalledOnce();
  });

  it.each([
    ["", "SYNC_WORKER_PROVIDERS is required"],
    ["not-a-provider", "SYNC_WORKER_PROVIDERS includes unavailable queues: not-a-provider"],
    ["strava", "SYNC_WORKER_PROVIDERS includes rate-limited queues: strava"],
  ])("fails before starting a worker for invalid configuration %j", async (providers, message) => {
    vi.stubEnv("SYNC_WORKER_PROVIDERS", providers);
    await expect(import("./portable-sync-worker.ts")).rejects.toThrow(message);
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.listen).not.toHaveBeenCalled();
  });

  it("requires a Redis endpoint before opening a worker", async () => {
    vi.stubEnv("SYNC_WORKER_PROVIDERS", "kilter");
    vi.stubEnv("REDIS_URL", undefined);
    await expect(import("./portable-sync-worker.ts")).rejects.toThrow("REDIS_URL is required");
    expect(mocks.prepare).not.toHaveBeenCalled();
  });
});
