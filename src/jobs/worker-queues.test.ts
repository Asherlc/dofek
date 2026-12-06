import "./worker-test/test-helpers.ts";
import { CatalogueSearchError } from "@dofek/climbing-catalogue";
import { KayaCatalogueUnavailableError } from "@dofek/climbing-catalogue/kaya";
import { ProviderServiceUnavailableError } from "@dofek/provider-http/rate-limit";
import { describe, expect, it, vi } from "vitest";
import { queryCache } from "../lib/cache.ts";
import { runQueuedUserWorkUnlessAccountErasing } from "./account-erasure-work-guard.ts";
import { createPortableSyncSlot, yieldSyncToPortableWorker } from "./portable-sync-slot.ts";
import {
  processGhostRouteClimbsJob,
  processGhostRouteLabelsJob,
} from "./process-ghost-route-labels-job.ts";
import { processSyncJob } from "./process-sync-job.ts";
import {
  processWhoopAlarmJob,
  recordWhoopAlarmNetworkFailure,
  WHOOP_ALARM_NETWORK_FAILURE_MESSAGE,
  WhoopAlarmNetworkFailure,
} from "./process-whoop-alarm-job.ts";
import { getConfiguredProviderIds, getProviderQueueConfig } from "./provider-queue-config.ts";
import { createWorkerQueues } from "./worker-queues.ts";
import {
  EXPECTED_WORKER_COUNT,
  hoisted,
  invokeProcessor,
  mockAddJobLog,
  mockClickHouseClient,
  mockDatabase,
  processorArity,
  workerProcessors,
  workerQueueDependencies,
} from "./worker-test/test-helpers.ts";

const dependencies = await workerQueueDependencies();
createWorkerQueues(dependencies);

vi.mock("./portable-sync-slot.ts", () => ({
  createPortableSyncSlot: vi.fn(),
  yieldSyncToPortableWorker: vi.fn(),
}));
vi.mock("./process-ghost-route-labels-job.ts", () => ({
  processGhostRouteClimbsJob: vi.fn(),
  processGhostRouteLabelsJob: vi.fn(),
}));
vi.mock("./process-whoop-alarm-job.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./process-whoop-alarm-job.ts")>();
  return {
    ...actual,
    processWhoopAlarmJob: vi.fn(),
    recordWhoopAlarmNetworkFailure: vi.fn(),
  };
});

describe("worker queues", () => {
  it("creates per-provider workers plus standard workers", async () => {
    const { Worker } = await import("bullmq");
    vi.mocked(Worker).mockClear();
    createWorkerQueues(dependencies);
    expect(Worker).toHaveBeenCalledTimes(EXPECTED_WORKER_COUNT);
    // Per-provider workers
    expect(Worker).toHaveBeenCalledWith("sync-strava", expect.any(Function), expect.any(Object));
    expect(Worker).toHaveBeenCalledWith("sync-garmin", expect.any(Function), expect.any(Object));
    // Legacy sync worker
    expect(Worker).toHaveBeenCalledWith("sync-queue", expect.any(Function), expect.any(Object));
    // Standard workers
    expect(Worker).toHaveBeenCalledWith("whoop-alarm", expect.any(Function), {
      autorun: false,
      connection: dependencies.connection,
    });
    expect(Worker).toHaveBeenCalledWith("import-queue", expect.any(Function), expect.any(Object));
    expect(Worker).toHaveBeenCalledWith(
      "fit-file-import-queue",
      expect.any(Function),
      expect.objectContaining({ concurrency: 2 }),
    );
    expect(Worker).toHaveBeenCalledWith(
      "fit-file-import-batch-queue",
      expect.any(Function),
      expect.objectContaining({ concurrency: 1 }),
    );
    expect(Worker).toHaveBeenCalledWith(
      "zip-entry-extract-queue",
      expect.any(Function),
      expect.objectContaining({ concurrency: 2 }),
    );
    expect(Worker).toHaveBeenCalledWith("export-queue", expect.any(Function), expect.any(Object));
    expect(Worker).toHaveBeenCalledWith(
      "scheduled-sync-queue",
      expect.any(Function),
      expect.any(Object),
    );
    expect(Worker).toHaveBeenCalledWith(
      "daily-scheduled-sync-queue",
      expect.any(Function),
      expect.any(Object),
    );
    expect(Worker).toHaveBeenCalledWith(
      "post-sync-queue",
      expect.any(Function),
      expect.any(Object),
    );
    expect(Worker).toHaveBeenCalledWith(
      "activity-delete-analytics-queue",
      expect.any(Function),
      expect.objectContaining({ concurrency: 1 }),
    );
    expect(Worker).toHaveBeenCalledWith(
      "provider-data-deletion-queue",
      expect.any(Function),
      expect.objectContaining({ concurrency: 1 }),
    );
    expect(Worker).toHaveBeenCalledWith(
      "account-erasure-queue",
      expect.any(Function),
      expect.objectContaining({ concurrency: 1 }),
    );
  });

  it("returns the WHOOP alarm job result through the account erasure guard", async () => {
    const processor = workerProcessors["whoop-alarm"];
    if (!processor) throw new Error("WHOOP alarm processor was not registered");
    const data = {
      userId: "user-1",
      operation: { action: "read", timezone: "America/Los_Angeles" },
    };
    const job = { id: "alarm-job", data };
    const result = { error: "requestExpired" } as const;
    vi.mocked(processWhoopAlarmJob).mockResolvedValueOnce(result);

    await expect(processor(job)).resolves.toEqual(result);
    expect(runQueuedUserWorkUnlessAccountErasing).toHaveBeenLastCalledWith(
      dependencies.accountErasureWorkLockPool,
      mockDatabase,
      data.userId,
      "WHOOP alarm changes",
      expect.any(Function),
      "whoop",
    );
    expect(processWhoopAlarmJob).toHaveBeenLastCalledWith(data, mockDatabase);
  });

  it("records and throws a typed WHOOP network failure before BullMQ serializes it", async () => {
    const processor = workerProcessors["whoop-alarm"];
    if (!processor) throw new Error("WHOOP alarm processor was not registered");
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:6379"), {
      code: "ECONNREFUSED",
    });
    const failure = new TypeError("fetch failed", { cause });
    vi.mocked(processWhoopAlarmJob).mockRejectedValueOnce(failure);
    vi.mocked(recordWhoopAlarmNetworkFailure).mockClear();

    await expect(processor({ id: "alarm-job", data: { userId: "user-1" } })).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof WhoopAlarmNetworkFailure &&
        error.message === WHOOP_ALARM_NETWORK_FAILURE_MESSAGE,
    );
    expect(recordWhoopAlarmNetworkFailure).toHaveBeenCalledExactlyOnceWith("worker");
  });

  it("counts a late confirmed WHOOP network failure independently of waiter timing", async () => {
    const processor = workerProcessors["whoop-alarm"];
    if (!processor) throw new Error("WHOOP alarm processor was not registered");
    const cause = Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT" });
    vi.mocked(processWhoopAlarmJob).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new TypeError("fetch failed", { cause })), 20_001);
        }),
    );
    vi.mocked(recordWhoopAlarmNetworkFailure).mockClear();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const promise = processor({
        id: "alarm-job",
        data: {
          userId: "user-1",
          expiresAt: Date.now() + 20_000,
          operation: { action: "read", timezone: "America/Los_Angeles" },
        },
      });
      const assertion = expect(promise).rejects.toBeInstanceOf(WhoopAlarmNetworkFailure);
      await vi.advanceTimersByTimeAsync(20_001);
      await assertion;
      expect(recordWhoopAlarmNetworkFailure).toHaveBeenCalledExactlyOnceWith("worker");
    } finally {
      vi.useRealTimers();
    }
  });

  it("propagates an unknown WHOOP processor rejection to BullMQ", async () => {
    const processor = workerProcessors["whoop-alarm"];
    if (!processor) throw new Error("WHOOP alarm processor was not registered");
    const failure = new Error("WHOOP alarm failed unexpectedly");
    vi.mocked(processWhoopAlarmJob).mockRejectedValueOnce(failure);

    await expect(processor({ id: "alarm-job", data: { userId: "user-1" } })).rejects.toBe(failure);
  });

  it("reports an unavailable account when the erasure guard declines WHOOP alarm work", async () => {
    const processor = workerProcessors["whoop-alarm"];
    if (!processor) throw new Error("WHOOP alarm processor was not registered");
    vi.mocked(processWhoopAlarmJob).mockClear();
    vi.mocked(runQueuedUserWorkUnlessAccountErasing).mockResolvedValueOnce(null);

    await expect(processor({ data: { userId: "user-1" } })).resolves.toEqual({
      error: "accountUnavailable",
    });
    expect(processWhoopAlarmJob).not.toHaveBeenCalled();
  });

  it("rejects invalid provider deletion jobs at the Redis boundary", () => {
    const processor = workerProcessors["provider-data-deletion-queue"];
    if (!processor) throw new Error("provider deletion processor was not registered");
    const data = {
      type: "provider-data-deletion",
      eventId: "10000000-0000-4000-8000-000000000001",
      generation: 2,
      providerId: "garmin",
      userId: "20000000-0000-4000-8000-000000000002",
      checkpoint: {
        batches: 1,
        deletedRows: 10_000,
        lastId: "30000000-0000-4000-8000-000000000003",
      },
    };
    const invalidJob = {
      data: { ...data, generation: "2" },
      updateData: vi.fn(async () => undefined),
      updateProgress: vi.fn(async () => undefined),
    };

    expect(() => processor(invalidJob)).toThrow(hoisted.MockUnrecoverableError);
  });

  it("passes limiter config to per-provider workers", async () => {
    const { Worker } = await import("bullmq");
    expect(Worker).toHaveBeenCalledWith(
      "sync-strava",
      expect.any(Function),
      expect.objectContaining({ limiter: { max: 10, duration: 1000 } }),
    );
  });

  it("registers sync processors with BullMQ's cancellation-signal arity", async () => {
    expect(await processorArity("sync-strava")).toBeGreaterThanOrEqual(3);
    expect(await processorArity("sync-queue")).toBeGreaterThanOrEqual(3);
  });

  it("per-provider sync processor delegates to processSyncJob with cancellation", async () => {
    const { processSyncJob } = await import("./process-sync-job.ts");
    vi.mocked(processSyncJob).mockClear();
    const signal = new AbortController().signal;

    await invokeProcessor(
      "sync-strava",
      { providerId: "strava", userId: "user-1" },
      undefined,
      undefined,
      signal,
    );

    expect(processSyncJob).toHaveBeenCalledWith(expect.any(Object), mockDatabase, signal);
  });

  it.each([
    { configured: "kilter", limited: false, yielded: true },
    { configured: "tension, kilter, ", limited: false, yielded: true },
    { configured: "tension", limited: false, yielded: false },
    { configured: "kilter", limited: true, yielded: false },
  ])(
    "offers only configured queues without a limiter ($configured, limited=$limited)",
    async ({ configured, limited, yielded }) => {
      const { Worker } = await import("bullmq");
      vi.mocked(Worker).mockClear();
      vi.mocked(processSyncJob).mockClear();
      vi.mocked(createPortableSyncSlot).mockClear();
      vi.mocked(yieldSyncToPortableWorker).mockClear();
      vi.stubEnv("SYNC_WORKER_PROVIDERS", configured);
      vi.mocked(getConfiguredProviderIds).mockReturnValueOnce(["kilter"]);
      vi.mocked(getProviderQueueConfig).mockReturnValueOnce({
        concurrency: 1,
        syncTier: "daily",
        limiter: limited ? { max: 1, duration: 1000 } : undefined,
      });
      const handoff = new Error("job returned to the queue");
      if (yielded) {
        vi.mocked(yieldSyncToPortableWorker).mockImplementationOnce(async (getSlot) => {
          await getSlot();
          throw handoff;
        });
      }

      try {
        createWorkerQueues(dependencies);
        const job = invokeProcessor(
          "sync-kilter",
          { providerId: "kilter", userId: "fixture" },
          "claim",
        );
        if (yielded) {
          await expect(job).rejects.toBe(handoff);
          expect(createPortableSyncSlot).toHaveBeenCalledOnce();
          expect(yieldSyncToPortableWorker).toHaveBeenCalledWith(
            expect.any(Function),
            expect.objectContaining({ name: "sync-kilter" }),
            "kilter",
            expect.objectContaining({ data: { providerId: "kilter", userId: "fixture" } }),
            "claim",
          );
          expect(processSyncJob).not.toHaveBeenCalled();
        } else {
          await job;
          expect(yieldSyncToPortableWorker).not.toHaveBeenCalled();
          expect(processSyncJob).toHaveBeenCalledOnce();
        }
      } finally {
        vi.unstubAllEnvs();
        vi.mocked(Worker).mockClear();
        createWorkerQueues(dependencies);
      }
    },
  );

  it("shared sync processor delegates to processSyncJob with cancellation", async () => {
    const { processSyncJob } = await import("./process-sync-job.ts");
    vi.mocked(processSyncJob).mockClear();
    const signal = new AbortController().signal;

    await invokeProcessor(
      "sync-queue",
      { providerId: "wahoo", userId: "user-1" },
      undefined,
      undefined,
      signal,
    );

    expect(processSyncJob).toHaveBeenCalledWith(expect.any(Object), mockDatabase, signal);
  });

  it.each([
    { source: "manual", origin: "manual" },
    { source: "scheduled", origin: "scheduled" },
    { source: "MCP", origin: "manual" },
    { source: "reconnect", origin: "manual" },
  ])("scopes $source provider executions at both worker boundaries", async ({ origin }) => {
    const { runQueuedUserWorkUnlessAccountErasing } = await import(
      "./account-erasure-work-guard.ts"
    );
    for (const queue of ["sync-strava", "sync-queue"]) {
      vi.mocked(runQueuedUserWorkUnlessAccountErasing).mockClear();
      await invokeProcessor(queue, { providerId: "strava", userId: "user-1", origin });
      expect(runQueuedUserWorkUnlessAccountErasing).toHaveBeenCalledWith(
        dependencies.accountErasureWorkLockPool,
        mockDatabase,
        "user-1",
        expect.any(String),
        expect.any(Function),
        "strava",
      );
    }
  });

  it("propagates BullMQ waiting-children control flow from the coordinator", async () => {
    const { WaitingChildrenError } = await import("bullmq");
    const { processSyncJob } = await import("./process-sync-job.ts");
    const error = new WaitingChildrenError();
    vi.mocked(processSyncJob).mockRejectedValueOnce(error);
    await expect(invokeProcessor("sync-queue", { userId: "user-1" })).rejects.toBe(error);
  });

  it("propagates ordinary coordinator failures to BullMQ", async () => {
    const { processSyncJob } = await import("./process-sync-job.ts");
    const error = new Error("Provider dispatch failed");
    vi.mocked(processSyncJob).mockRejectedValueOnce(error);
    await expect(invokeProcessor("sync-queue", { userId: "user-1" })).rejects.toBe(error);
  });

  it("import processor delegates to processFileUploadImportJob", async () => {
    const { processFileUploadImportJob } = await import("./process-file-upload-import-job.ts");
    vi.mocked(processFileUploadImportJob).mockClear();
    hoisted.mockCreateImportUploadStorage.mockClear();

    await invokeProcessor("import-queue", {
      filePath: "/tmp/f",
      since: "2026-01-01",
      userId: "u",
      importType: "apple-health",
    });

    expect(processFileUploadImportJob).toHaveBeenCalled();
    expect(processFileUploadImportJob).toHaveBeenCalledWith(
      expect.any(Object),
      mockDatabase,
      hoisted.mockImportUploadStorage,
    );
    expect(hoisted.mockCreateImportUploadStorage).not.toHaveBeenCalled();
  });

  it.each(["fit-file", "garmin-dump"])(
    "fences %s uploads with their archive provider before processing",
    async (importType) => {
      const { runQueuedUserWorkUnlessAccountErasing } = await import(
        "./account-erasure-work-guard.ts"
      );
      await invokeProcessor("import-queue", { uploadId: "upload-1", userId: "user-1", importType });
      expect(runQueuedUserWorkUnlessAccountErasing).toHaveBeenLastCalledWith(
        dependencies.accountErasureWorkLockPool,
        mockDatabase,
        "user-1",
        "file import",
        expect.any(Function),
        importType,
      );
    },
  );

  it.each(["wahoo", "garmin-dump"])(
    "fences %s child FIT imports with the archive provider",
    async (providerId) => {
      const { runQueuedUserWorkUnlessAccountErasing } = await import(
        "./account-erasure-work-guard.ts"
      );
      await invokeProcessor("fit-file-import-queue", {
        userId: "user-1",
        providerId,
        filePath: "/tmp/activity.fit",
        originalPath: "activity.fit",
      });
      expect(runQueuedUserWorkUnlessAccountErasing).toHaveBeenLastCalledWith(
        dependencies.accountErasureWorkLockPool,
        mockDatabase,
        "user-1",
        "FIT file import",
        expect.any(Function),
        providerId,
      );
    },
  );

  it("import processor fails loudly when BullMQ omits the job ID", async () => {
    const { processFileUploadImportJob } = await import("./process-file-upload-import-job.ts");
    vi.mocked(processFileUploadImportJob).mockClear();

    await expect(
      invokeProcessor(
        "import-queue",
        {
          filePath: "/tmp/f",
          since: "2026-01-01",
          userId: "u",
          importType: "garmin-dump",
        },
        "token-1",
        { id: undefined },
      ),
    ).rejects.toThrow("BullMQ import job ID missing");

    expect(processFileUploadImportJob).not.toHaveBeenCalled();
  });

  it("import processor passes a token-backed lock extender to processFileUploadImportJob", async () => {
    const { processFileUploadImportJob } = await import("./process-file-upload-import-job.ts");
    vi.mocked(processFileUploadImportJob).mockClear();
    const extendLock = vi.fn().mockResolvedValue(1);

    await invokeProcessor(
      "import-queue",
      {
        filePath: "/tmp/f",
        since: "2026-01-01",
        userId: "u",
        importType: "garmin-dump",
      },
      "token-1",
      { extendLock },
    );

    const processCall = vi.mocked(processFileUploadImportJob).mock.calls[0];
    const job = processCall?.[0];
    expect(job).toBeDefined();
    if (!job) {
      throw new Error("processFileUploadImportJob was not called");
    }

    await job.extendLock(600_000);

    expect(extendLock).toHaveBeenCalledWith("token-1", 600_000);
  });

  it("import processor exposes token-bound durable flow operations to processFileUploadImportJob", async () => {
    const { processFileUploadImportJob } = await import("./process-file-upload-import-job.ts");
    vi.mocked(processFileUploadImportJob).mockClear();
    const updateProgress = vi.fn().mockResolvedValue(undefined);
    const updateData = vi.fn().mockResolvedValue(undefined);
    const moveToWaitingChildren = vi.fn().mockResolvedValue(true);
    const getChildrenValues = vi.fn().mockResolvedValue({ "bull:fit-batch:batch-1": {} });
    const getIgnoredChildrenFailures = vi.fn().mockResolvedValue({});
    const nextData = {
      uploadId: "00000000-0000-4000-8000-0000000000f6",
      userId: "u",
      importType: "garmin-dump" as const,
      checkpoint: { version: 1 },
    };

    await invokeProcessor(
      "import-queue",
      {
        filePath: "/tmp/f",
        since: "2026-01-01",
        userId: "u",
        importType: "garmin-dump",
      },
      "token-1",
      {
        queueQualifiedName: "bull:import-queue",
        updateProgress,
        updateData,
        moveToWaitingChildren,
        getChildrenValues,
        getIgnoredChildrenFailures,
      },
    );

    const processCall = vi.mocked(processFileUploadImportJob).mock.calls[0];
    const durableJob = processCall?.[0];
    expect(durableJob).toBeDefined();
    if (!durableJob) {
      throw new Error("processFileUploadImportJob was not called");
    }

    expect(durableJob.id).toBe("test-job-1");
    expect(durableJob.queueQualifiedName).toBe("bull:import-queue");
    await durableJob.updateProgress({ percentage: 25 });
    await durableJob.updateData(nextData);
    await expect(durableJob.moveToWaitingChildren()).resolves.toBe(true);
    await expect(durableJob.getChildrenValues()).resolves.toEqual({
      "bull:fit-batch:batch-1": {},
    });
    await expect(durableJob.getIgnoredChildrenFailures()).resolves.toEqual({});
    mockAddJobLog.mockClear();
    await durableJob.log("[phase] prepared");

    expect(updateProgress).toHaveBeenCalledWith({ percentage: 25 });
    expect(updateData).toHaveBeenCalledWith(nextData);
    expect(moveToWaitingChildren).toHaveBeenCalledWith("token-1");
    expect(getChildrenValues).toHaveBeenCalledOnce();
    expect(getIgnoredChildrenFailures).toHaveBeenCalledOnce();
    expect(mockAddJobLog).toHaveBeenCalledWith(
      expect.objectContaining({ name: "import-queue" }),
      "test-job-1",
      "[phase] prepared",
      500,
    );
  });

  it("import processor lock extender fails loudly when BullMQ omits the token", async () => {
    const { processFileUploadImportJob } = await import("./process-file-upload-import-job.ts");
    vi.mocked(processFileUploadImportJob).mockClear();
    const extendLock = vi.fn().mockResolvedValue(1);

    await invokeProcessor(
      "import-queue",
      {
        filePath: "/tmp/f",
        since: "2026-01-01",
        userId: "u",
        importType: "garmin-dump",
      },
      undefined,
      { extendLock },
    );

    const processCall = vi.mocked(processFileUploadImportJob).mock.calls[0];
    const job = processCall?.[0];
    expect(job).toBeDefined();
    if (!job) {
      throw new Error("processFileUploadImportJob was not called");
    }

    await expect(job.extendLock(600_000)).rejects.toThrow("BullMQ import job lock token missing");
    expect(extendLock).not.toHaveBeenCalled();
  });

  it("import processor lock extender fails when BullMQ no longer owns the lock", async () => {
    const { processFileUploadImportJob } = await import("./process-file-upload-import-job.ts");
    vi.mocked(processFileUploadImportJob).mockClear();
    const extendLock = vi.fn().mockResolvedValue(0);

    await invokeProcessor(
      "import-queue",
      {
        filePath: "/tmp/f",
        since: "2026-01-01",
        userId: "u",
        importType: "garmin-dump",
      },
      "stale-token",
      { extendLock },
    );

    const processCall = vi.mocked(processFileUploadImportJob).mock.calls[0];
    const job = processCall?.[0];
    expect(job).toBeDefined();
    if (!job) {
      throw new Error("processFileUploadImportJob was not called");
    }

    await expect(job.extendLock(600_000)).rejects.toThrow(
      "BullMQ import job lock is no longer owned: test-job-1",
    );
    expect(extendLock).toHaveBeenCalledWith("stale-token", 600_000);
  });

  it("export processor delegates to processExportJob", async () => {
    const { processExportJob } = await import("./process-export-job.ts");
    vi.mocked(processExportJob).mockClear();

    await invokeProcessor("export-queue", { exportId: "export-1", userId: "u" });

    expect(processExportJob).toHaveBeenCalled();
  });

  it("FIT file import processor delegates to processFitFileImportJob", async () => {
    const { processFitFileImportJob } = await import("./process-fit-file-import-job.ts");
    vi.mocked(processFitFileImportJob).mockClear();

    await invokeProcessor("fit-file-import-queue", {
      filePath: "/tmp/activity.fit",
      originalPath: "activity.fit",
      userId: "u",
      providerId: "garmin-dump",
      sourceName: "Garmin Dump",
    });

    expect(processFitFileImportJob).toHaveBeenCalled();
  });

  it("FIT file import batch processor delegates to processFitFileImportBatchJob", async () => {
    const { processFitFileImportBatchJob } = await import("./process-fit-file-import-batch-job.ts");
    vi.mocked(processFitFileImportBatchJob).mockClear();

    await invokeProcessor("fit-file-import-batch-queue", { type: "fit-file-import-batch" });

    expect(processFitFileImportBatchJob).toHaveBeenCalled();
  });

  it("ZIP entry extract processor delegates to processZipEntryExtractJob", async () => {
    const { processZipEntryExtractJob } = await import("./process-zip-entry-extract-job.ts");
    vi.mocked(processZipEntryExtractJob).mockClear();

    await invokeProcessor("zip-entry-extract-queue", {
      archivePath: "/tmp/archive.zip",
      entryPath: ["activity.fit"],
      outputExtension: "fit",
    });

    expect(processZipEntryExtractJob).toHaveBeenCalled();
  });

  it("scheduled-sync processor delegates to processScheduledSyncJob", async () => {
    const { processScheduledSyncJob } = await import("./process-scheduled-sync-job.ts");
    vi.mocked(processScheduledSyncJob).mockClear();

    await invokeProcessor("scheduled-sync-queue", { type: "scheduled-sync-all" });

    expect(processScheduledSyncJob).toHaveBeenCalled();
  });

  it("post-sync processor delegates to processPostSyncJob", async () => {
    const { processPostSyncJob } = await import("./process-post-sync-job.ts");
    vi.mocked(processPostSyncJob).mockClear();

    await invokeProcessor("post-sync-queue", { type: "user-refit", userId: "u" });

    expect(processPostSyncJob).toHaveBeenCalled();
    expect(runQueuedUserWorkUnlessAccountErasing).toHaveBeenLastCalledWith(
      dependencies.accountErasureWorkLockPool,
      mockDatabase,
      "u",
      "post-sync refit",
      expect.any(Function),
    );
  });

  it.each([
    { type: "ghost-route-labels", labelsEnabled: true },
    { type: "ghost-route-labels", labelsEnabled: false },
    { type: "ghost-route-climbs", labelsEnabled: false },
  ] as const)(
    "routes $type with optional label configuration $labelsEnabled",
    async ({ type, labelsEnabled }) => {
      const { Worker } = await import("bullmq");
      const { processPostSyncJob } = await import("./process-post-sync-job.ts");
      const signal = new AbortController().signal;
      const getClickHouseClient = vi.fn(dependencies.getClickHouseClient);
      const config = {
        provider: { apiKey: "fixture", region: "global" },
        resultTtlMs: 60_000,
      } as const;
      const identity = {
        userId: "00000000-0000-4000-8000-000000000001",
        activityId: "00000000-0000-4000-8000-000000000002",
        sourceVersion: "a".repeat(64),
      };
      const data =
        type === "ghost-route-labels"
          ? { type, ...identity, consentRevision: "2026-11-24T12:00:00.123456Z" }
          : { type, ...identity };
      const route = {
        db: mockDatabase,
        clickhouse: mockClickHouseClient,
        cache: queryCache,
        signal,
      };

      vi.mocked(processGhostRouteLabelsJob).mockClear();
      vi.mocked(processGhostRouteClimbsJob).mockClear();
      vi.mocked(Worker).mockClear();
      createWorkerQueues({
        ...dependencies,
        getClickHouseClient,
        ghostRouteLabelsConfig: labelsEnabled ? config : undefined,
      });
      try {
        expect(await processorArity("post-sync-queue")).toBeGreaterThanOrEqual(3);
        await vi.mocked(processPostSyncJob).withImplementation(
          async (_job, _database, _getSensorStore, _refresh, prepare) => {
            if (!prepare) throw new Error("Ghost preparation callback was not registered");
            await prepare(data);
          },
          async () => {
            await invokeProcessor("post-sync-queue", data, undefined, undefined, signal);
          },
        );
      } finally {
        vi.mocked(processPostSyncJob).mockReset();
        vi.mocked(Worker).mockClear();
        createWorkerQueues(dependencies);
      }

      expect(runQueuedUserWorkUnlessAccountErasing).toHaveBeenLastCalledWith(
        dependencies.accountErasureWorkLockPool,
        mockDatabase,
        data.userId,
        type,
        expect.any(Function),
      );
      if (type === "ghost-route-climbs") {
        expect(processGhostRouteClimbsJob).toHaveBeenCalledExactlyOnceWith(data, route);
      } else {
        expect(processGhostRouteClimbsJob).not.toHaveBeenCalled();
      }
      if (labelsEnabled) {
        expect(processGhostRouteLabelsJob).toHaveBeenCalledExactlyOnceWith(data, {
          ...route,
          config,
        });
      } else {
        expect(processGhostRouteLabelsJob).not.toHaveBeenCalled();
      }
      expect(getClickHouseClient).toHaveBeenCalledTimes(
        type === "ghost-route-climbs" || labelsEnabled ? 1 : 0,
      );
    },
  );

  it("runs global maintenance without a per-user work lock", async () => {
    const { runQueuedUserWorkUnlessAccountErasing } = await import(
      "./account-erasure-work-guard.ts"
    );
    const { processPostSyncJob } = await import("./process-post-sync-job.ts");
    vi.mocked(runQueuedUserWorkUnlessAccountErasing).mockClear();
    vi.mocked(processPostSyncJob).mockClear();
    await invokeProcessor("post-sync-queue", { type: "global-maintenance" });
    expect(processPostSyncJob).toHaveBeenCalledWith(
      expect.objectContaining({ data: { type: "global-maintenance" } }),
      mockDatabase,
      expect.any(Function),
      expect.any(Function),
    );
    expect(runQueuedUserWorkUnlessAccountErasing).not.toHaveBeenCalled();
  });

  it("lets BullMQ apply the usual retry policy to refit lock failures", async () => {
    const { runQueuedUserWorkUnlessAccountErasing } = await import(
      "./account-erasure-work-guard.ts"
    );
    const failure = new Error("Account-erasure work lock unavailable");
    vi.mocked(runQueuedUserWorkUnlessAccountErasing).mockRejectedValueOnce(failure);
    await expect(
      invokeProcessor("post-sync-queue", { type: "user-refit", userId: "u" }),
    ).rejects.toBe(failure);
  });

  it("ends catalogue work immediately when the account-erasure guard fails", async () => {
    const { runQueuedUserWorkUnlessAccountErasing } = await import(
      "./account-erasure-work-guard.ts"
    );
    const { processPostSyncJob } = await import("./process-post-sync-job.ts");
    vi.mocked(processPostSyncJob).mockClear();
    const failure = new Error("Account-erasure work lock unavailable");
    vi.mocked(runQueuedUserWorkUnlessAccountErasing).mockRejectedValueOnce(failure);
    const result = invokeProcessor("post-sync-queue", { type: "climbing-catalogue", userId: "u" });
    await expect(result).rejects.toBeInstanceOf(hoisted.MockUnrecoverableError);
    await expect(result).rejects.toHaveProperty("cause", failure);
    expect(processPostSyncJob).not.toHaveBeenCalled();
  });

  it.each([
    { kayaFailure: new KayaCatalogueUnavailableError(), retryable: true },
    { kayaFailure: new Error("Kaya rejected request"), retryable: false },
  ])(
    "checks whether all catalogue failures are temporary ($retryable)",
    async ({ kayaFailure, retryable }) => {
      const { processPostSyncJob } = await import("./process-post-sync-job.ts");
      const outage = new ProviderServiceUnavailableError({
        providerId: "openbeta",
        statusCode: 502,
        message: "OpenBeta temporarily unavailable",
        responseBody: "gateway failure",
      });
      const error = new CatalogueSearchError(
        [
          { providerId: "openbeta", error: outage },
          { providerId: "kaya", error: kayaFailure },
        ],
        [],
      );
      vi.mocked(processPostSyncJob).mockRejectedValueOnce(error);
      const result = invokeProcessor("post-sync-queue", {
        type: "climbing-catalogue",
        userId: "u",
      });
      if (retryable) {
        await expect(result).rejects.toBe(error);
      } else {
        await expect(result).rejects.toBeInstanceOf(hoisted.MockUnrecoverableError);
        await expect(result).rejects.toHaveProperty("cause", error);
      }
    },
  );

  it("activity-delete-analytics processor delegates to processActivityDeleteAnalyticsJob", async () => {
    const { processActivityDeleteAnalyticsJob } = await import(
      "./process-activity-delete-analytics-job.ts"
    );
    vi.mocked(processActivityDeleteAnalyticsJob).mockClear();
    const { runQueuedUserWorkUnlessAccountErasing } = await import(
      "./account-erasure-work-guard.ts"
    );
    vi.mocked(runQueuedUserWorkUnlessAccountErasing).mockClear();

    await invokeProcessor("activity-delete-analytics-queue", {
      type: "activity-delete-analytics-refresh",
      userId: "user-1",
      activityIds: ["00000000-0000-0000-0000-000000000001"],
    });

    expect(processActivityDeleteAnalyticsJob).toHaveBeenCalledWith(
      expect.anything(),
      mockDatabase,
      dependencies.accountErasureWorkLockPool,
    );
    expect(runQueuedUserWorkUnlessAccountErasing).not.toHaveBeenCalled();
  });

  it("provider-data-deletion processor delegates to processProviderDataDeletionJob", async () => {
    const { runQueuedUserWorkUnlessAccountErasing } = await import(
      "./account-erasure-work-guard.ts"
    );
    const { markProviderDataDeletionCompleted } = await import("../db/provider-data-deletion.ts");
    const { processProviderDataDeletionJob } = await import(
      "./process-provider-data-deletion-job.ts"
    );
    const { enqueueProviderDeleteAnalyticsRefresh } = await import("./queues.ts");
    vi.mocked(markProviderDataDeletionCompleted).mockClear();
    vi.mocked(processProviderDataDeletionJob).mockClear();

    await invokeProcessor("provider-data-deletion-queue", {
      type: "provider-data-deletion",
      eventId: "30000000-0000-4000-8000-000000000003",
      generation: 2,
      providerId: "garmin",
      userId: "00000000-0000-4000-8000-000000000004",
    });

    expect(processProviderDataDeletionJob).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        clickHouseClient: mockClickHouseClient,
        enqueueAnalyticsRefresh: enqueueProviderDeleteAnalyticsRefresh,
        markCompleted: expect.any(Function),
      }),
    );
    expect(runQueuedUserWorkUnlessAccountErasing).toHaveBeenLastCalledWith(
      dependencies.accountErasureWorkLockPool,
      mockDatabase,
      "00000000-0000-4000-8000-000000000004",
      "provider data deletion",
      expect.any(Function),
      "garmin",
    );
    const deletionDependencies = vi.mocked(processProviderDataDeletionJob).mock.calls[0]?.[1];
    if (!deletionDependencies) throw new Error("provider deletion dependencies were not passed");
    await deletionDependencies.markCompleted("30000000-0000-4000-8000-000000000003");
    expect(markProviderDataDeletionCompleted).toHaveBeenCalledWith(
      mockDatabase,
      "30000000-0000-4000-8000-000000000003",
    );
  });

  it("account-erasure processor validates and delegates to the durable phase runner", async () => {
    const requestId = "50000000-0000-4000-8000-000000001994";
    hoisted.mockProcessAccountErasureRequest.mockClear();

    await invokeProcessor("account-erasure-queue", {
      type: "account-erasure",
      requestId,
    });

    expect(hoisted.mockProcessAccountErasureRequest).toHaveBeenCalledWith(
      mockDatabase,
      requestId,
      expect.stringMatching(/^account-erasure-worker:/),
      hoisted.mockAccountErasurePhaseRunner,
    );
  });

  it("rejects invalid account-erasure payloads without disclosing their contents", async () => {
    const privateEmail = "private@example.com";
    hoisted.mockProcessAccountErasureRequest.mockClear();

    await expect(
      invokeProcessor("account-erasure-queue", {
        type: "account-erasure",
        requestId: 1994,
        privateEmail,
      }),
    ).rejects.toThrow("Invalid account erasure job payload");
    await expect(
      invokeProcessor("account-erasure-queue", {
        type: "account-erasure",
        requestId: 1994,
        privateEmail,
      }),
    ).rejects.not.toThrow(privateEmail);
    expect(hoisted.mockProcessAccountErasureRequest).not.toHaveBeenCalled();
  });
});

vi.mock("../db/activity-images.ts", async (original) => ({
  ...(await original<typeof import("../db/activity-images.ts")>()),
  loadActivityImageWork: vi.fn(async () => ({ providerId: "strava" })),
}));
vi.mock("../activity-images/acquire.ts", () => ({
  createActivityImageJobDependencies: vi.fn(() => ({ marker: "image dependencies" })),
}));
vi.mock("./process-activity-image-job.ts", () => ({
  processActivityImageJob: vi.fn(async () => undefined),
}));
vi.mock("./process-activity-image-backfill-job.ts", () => ({
  loadActivityImageBackfillProvider: vi.fn(async () => "peloton"),
  processActivityImageBackfillJob: vi.fn(async () => undefined),
}));

describe("activity image worker routing", () => {
  it("guards acquisitions with the source provider and processes their immutable work ID", async () => {
    const { loadActivityImageWork } = await import("../db/activity-images.ts");
    const { processActivityImageJob } = await import("./process-activity-image-job.ts");
    const { runQueuedUserWorkUnlessAccountErasing } = await import(
      "./account-erasure-work-guard.ts"
    );
    const data = { userId: "owner", workId: "work" };
    await invokeProcessor("activity-images", data);
    expect(loadActivityImageWork).toHaveBeenCalledWith(mockDatabase, "work", "owner");
    expect(runQueuedUserWorkUnlessAccountErasing).toHaveBeenLastCalledWith(
      expect.anything(),
      mockDatabase,
      "owner",
      "activity images",
      expect.any(Function),
      "strava",
    );
    expect(processActivityImageJob).toHaveBeenCalledWith(data, { marker: "image dependencies" });
  });
  it("routes historical discovery through the provider-specific erasure guard", async () => {
    const { loadActivityImageBackfillProvider, processActivityImageBackfillJob } = await import(
      "./process-activity-image-backfill-job.ts"
    );
    const { runQueuedUserWorkUnlessAccountErasing } = await import(
      "./account-erasure-work-guard.ts"
    );
    const data = { userId: "owner", backfillId: "backfill" };
    await invokeProcessor("activity-images", data);
    expect(loadActivityImageBackfillProvider).toHaveBeenCalledWith(
      mockDatabase,
      "backfill",
      "owner",
    );
    expect(runQueuedUserWorkUnlessAccountErasing).toHaveBeenLastCalledWith(
      expect.anything(),
      mockDatabase,
      "owner",
      "activity images",
      expect.any(Function),
      "peloton",
    );
    expect(processActivityImageBackfillJob).toHaveBeenCalledWith(mockDatabase, data);
  });
  it("ignores work which no longer resolves to an owned provider", async () => {
    const { loadActivityImageWork } = await import("../db/activity-images.ts");
    const { processActivityImageJob } = await import("./process-activity-image-job.ts");
    vi.mocked(loadActivityImageWork).mockResolvedValueOnce(null);
    vi.mocked(processActivityImageJob).mockClear();
    await invokeProcessor("activity-images", { userId: "owner", workId: "gone" });
    expect(processActivityImageJob).not.toHaveBeenCalled();
  });
  it("requires manual startup and bounds image concurrency", async () => {
    const { Worker } = await import("bullmq");
    expect(Worker).toHaveBeenCalledWith(
      "activity-images",
      expect.any(Function),
      expect.objectContaining({ autorun: false, concurrency: 4 }),
    );
  });
});
