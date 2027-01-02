import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("expo-crypto", () => ({ randomUUID: () => "test-uuid" }));

const mockSetupBackgroundObservers = vi.fn().mockResolvedValue(true);
const mockAddSampleUpdateListener = vi.fn().mockReturnValue({ remove: vi.fn() });
const mockCompleteObserverUpdates = vi.fn().mockReturnValue(0);
const mockTakeAnchorSaveMetrics = vi.fn().mockReturnValue(undefined);
const mockSetObserverSyncInProgress = vi.fn();
const mockTeardownBackgroundObservers = vi.fn().mockReturnValue(0);
const mockHasEverAuthorized = vi.fn().mockReturnValue(true);
const mockIsAvailable = vi.fn().mockReturnValue(true);
const mockGetRequestStatus = vi.fn().mockResolvedValue("unnecessary");
const mockRequestPermissions = vi.fn().mockResolvedValue(true);
const mockQueryAnchoredSamples = vi.fn().mockResolvedValue({
  queryId: "query-1",
  samples: [],
  deletedUUIDs: [],
});
const mockCompleteAnchoredQuery = vi.fn().mockResolvedValue(true);
const mockCaptureException = vi.fn();
const mockLoggerInfo = vi.fn();
const mockLoggerWarn = vi.fn();
const mockLoggerError = vi.fn();
const mockLoadDeviceErasureCutoff = vi.fn().mockResolvedValue(null);

vi.mock("../modules/health-kit", () => ({
  isAvailable: (...args: unknown[]) => mockIsAvailable(...args),
  hasEverAuthorized: (...args: unknown[]) => mockHasEverAuthorized(...args),
  getRequestStatus: (...args: unknown[]) => mockGetRequestStatus(...args),
  requestPermissions: (...args: unknown[]) => mockRequestPermissions(...args),
  queryAnchoredSamples: (...args: unknown[]) => mockQueryAnchoredSamples(...args),
  completeAnchoredQuery: (...args: unknown[]) => mockCompleteAnchoredQuery(...args),
  setupBackgroundObservers: (...args: unknown[]) => mockSetupBackgroundObservers(...args),
  addSampleUpdateListener: (...args: unknown[]) => mockAddSampleUpdateListener(...args),
  completeObserverUpdates: (...args: unknown[]) => mockCompleteObserverUpdates(...args),
  takeAnchorSaveMetrics: (...args: unknown[]) => mockTakeAnchorSaveMetrics(...args),
  setObserverSyncInProgress: (...args: unknown[]) => mockSetObserverSyncInProgress(...args),
  teardownBackgroundObservers: (...args: unknown[]) => mockTeardownBackgroundObservers(...args),
  queryDailyStatistics: vi.fn().mockResolvedValue([]),
  queryCategorySamples: vi.fn().mockResolvedValue([]),
  queryQuantitySamples: vi.fn().mockResolvedValue([]),
  queryRunningStepSamples: vi.fn().mockResolvedValue({ workouts: [], samples: [] }),
  queryRunningStepChanges: vi.fn().mockResolvedValue({
    hasMore: false,
    workouts: [],
    samples: [],
    deletedUUIDs: [],
    queryId: null,
  }),
  queryWorkouts: vi.fn().mockResolvedValue([]),
  queryWorkoutRoutes: vi.fn().mockResolvedValue([]),
  querySleepSamples: vi.fn().mockResolvedValue([]),
}));

vi.mock("./telemetry", () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
  logger: {
    info: (...args: unknown[]) => mockLoggerInfo(...args),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    error: (...args: unknown[]) => mockLoggerError(...args),
  },
}));

vi.mock("./device-erasure-cutoff", async (importOriginal) => {
  const original = await importOriginal<typeof import("./device-erasure-cutoff")>();
  return {
    ...original,
    loadDeviceErasureCutoff: (...args: unknown[]) => mockLoadDeviceErasureCutoff(...args),
  };
});

import {
  type HealthKitSample,
  queryDailyStatistics,
  queryRunningStepSamples,
  querySleepSamples,
  queryWorkoutRoutes,
  queryWorkouts,
} from "../modules/health-kit";
import {
  initBackgroundHealthKitSync,
  teardownBackgroundHealthKitSync,
} from "./background-health-kit-sync";
import { ManualHealthKitSyncInterruptedError } from "./health-kit-sync-types";

function createMockClient() {
  return {
    healthKitSync: {
      recordSync: {
        mutate: vi.fn().mockResolvedValue({ recorded: true }),
      },
      pushQuantitySamples: {
        mutate: vi.fn().mockResolvedValue({ inserted: 0, errors: [] }),
      },
      deleteQuantitySamples: {
        mutate: vi.fn().mockResolvedValue({ deleted: 0 }),
      },
      pushRunningStepSamples: { mutate: vi.fn().mockResolvedValue({ inserted: 0 }) },
      pushWorkouts: {
        mutate: vi.fn().mockResolvedValue({ inserted: 0 }),
      },
      pushWorkoutRoutes: {
        mutate: vi.fn().mockResolvedValue({ inserted: 0 }),
      },
      pushSleepSamples: {
        mutate: vi.fn().mockResolvedValue({ inserted: 0 }),
      },
    },
  };
}

function createDeferred<T>() {
  let resolve: ((value: T) => void) | undefined;
  let reject: ((error: unknown) => void) | undefined;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  if (!resolve || !reject) {
    throw new Error("deferred resolver was not initialized");
  }
  return { promise, resolve, reject };
}

function createManualObserverOwner() {
  return {
    assertAccountCurrent: vi.fn(),
    runObserverAttempt: vi.fn(async <Result>(operation: () => Promise<Result>) => operation()),
  } satisfies NonNullable<Parameters<typeof initBackgroundHealthKitSync>[2]>;
}

describe("initBackgroundHealthKitSync", () => {
  beforeEach(() => {
    teardownBackgroundHealthKitSync();
    vi.clearAllMocks();
    mockLoadDeviceErasureCutoff.mockResolvedValue(null);
  });

  afterEach(() => {
    teardownBackgroundHealthKitSync();
  });

  it("sets up native observer queries", async () => {
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);

    expect(mockSetupBackgroundObservers).toHaveBeenCalledTimes(1);
  });

  it("registers a sample update listener", async () => {
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);

    expect(mockAddSampleUpdateListener).toHaveBeenCalledTimes(1);
    expect(typeof mockAddSampleUpdateListener.mock.calls[0][0]).toBe("function");
  });

  it("registers the sample listener before starting native observers", async () => {
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);

    expect(mockAddSampleUpdateListener.mock.invocationCallOrder[0]).toBeLessThan(
      mockSetupBackgroundObservers.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("does not install an initializer whose authorization resolves after its owner is cancelled", async () => {
    const oldAuthorization = createDeferred<"shouldRequest">();
    mockGetRequestStatus.mockReturnValueOnce(oldAuthorization.promise);
    const oldOwner = createManualObserverOwner();
    const oldLifetime = new AbortController();
    const oldInit = initBackgroundHealthKitSync(
      createMockClient(),
      undefined,
      oldOwner,
      oldLifetime.signal,
    );
    await vi.waitFor(() => expect(mockGetRequestStatus).toHaveBeenCalledOnce());
    oldLifetime.abort();

    await initBackgroundHealthKitSync(
      createMockClient(),
      undefined,
      createManualObserverOwner(),
      new AbortController().signal,
    );
    oldAuthorization.resolve("unnecessary");
    await oldInit;

    expect(mockAddSampleUpdateListener).toHaveBeenCalledOnce();
    expect(mockSetupBackgroundObservers).toHaveBeenCalledOnce();
  });

  it("does not let a cancelled initializer's late setup failure tear down its replacement", async () => {
    const oldSetup = createDeferred<boolean>();
    const oldRemoval = vi.fn();
    const replacementRemoval = vi.fn();
    mockAddSampleUpdateListener
      .mockReturnValueOnce({ remove: oldRemoval })
      .mockReturnValueOnce({ remove: replacementRemoval });
    mockSetupBackgroundObservers.mockReturnValueOnce(oldSetup.promise);
    const oldOwner = createManualObserverOwner();
    const oldLifetime = new AbortController();
    const oldInit = initBackgroundHealthKitSync(
      createMockClient(),
      undefined,
      oldOwner,
      oldLifetime.signal,
    );
    await vi.waitFor(() => expect(mockSetupBackgroundObservers).toHaveBeenCalledOnce());

    oldLifetime.abort();
    teardownBackgroundHealthKitSync(oldOwner);
    const replacementInit = initBackgroundHealthKitSync(
      createMockClient(),
      undefined,
      createManualObserverOwner(),
      new AbortController().signal,
    );
    oldSetup.reject(new Error("old observer setup failed late"));
    await expect(oldInit).rejects.toThrow("old observer setup failed late");
    await replacementInit;

    expect(oldRemoval).toHaveBeenCalledOnce();
    expect(replacementRemoval).not.toHaveBeenCalled();
    expect(mockTeardownBackgroundObservers.mock.invocationCallOrder.at(-1)).toBeLessThan(
      mockSetupBackgroundObservers.mock.invocationCallOrder.at(-1) ?? Number.POSITIVE_INFINITY,
    );
  });

  it("runs an immediate catch-up sync when initialized", async () => {
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);

    await vi.waitFor(() => {
      expect(client.healthKitSync.pushWorkouts.mutate).toHaveBeenCalledTimes(1);
    });
  });

  it("cancels a replaced observer before processing workout routes", async () => {
    const oldClient = createMockClient();
    const oldOwner = createManualObserverOwner();
    const oldLifetime = new AbortController();
    const workoutUpload = createDeferred<{ inserted: number }>();
    oldClient.healthKitSync.pushWorkouts.mutate.mockReturnValueOnce(workoutUpload.promise);
    const workouts = [
      {
        uuid: "workout-1",
        activityType: 1,
        startDate: "2026-03-22T10:00:00Z",
        endDate: "2026-03-22T11:00:00Z",
        duration: 3600,
        totalDistance: 10000,
        sourceName: "Apple Watch",
      },
    ];
    vi.mocked(queryWorkouts).mockResolvedValueOnce(workouts).mockResolvedValueOnce(workouts);
    vi.mocked(queryWorkoutRoutes).mockResolvedValueOnce([
      { date: "2026-03-22T10:00:00Z", lat: 37.77, lng: -122.42 },
    ]);
    mockSetupBackgroundObservers.mockImplementationOnce(async () => {
      mockAddSampleUpdateListener.mock.calls[0][0]({
        typeIdentifier: "HKWorkoutTypeIdentifier",
        updateId: "old-update",
      });
      return true;
    });

    const replacementClient = createMockClient();
    try {
      await initBackgroundHealthKitSync(oldClient, undefined, oldOwner, oldLifetime.signal);
      await vi.waitFor(() => {
        expect(oldClient.healthKitSync.pushWorkouts.mutate).toHaveBeenCalledOnce();
      });
      oldLifetime.abort();
      teardownBackgroundHealthKitSync(oldOwner);
      oldOwner.assertAccountCurrent.mockImplementation(() => {
        throw new ManualHealthKitSyncInterruptedError();
      });
      await initBackgroundHealthKitSync(replacementClient, undefined, createManualObserverOwner());
    } finally {
      workoutUpload.resolve({ inserted: 1 });
    }

    await vi.waitFor(() => {
      expect(replacementClient.healthKitSync.recordSync.mutate).toHaveBeenCalledWith(
        expect.objectContaining({ status: "success" }),
      );
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(queryWorkoutRoutes).toHaveBeenCalledExactlyOnceWith("workout-1");
    expect(oldClient.healthKitSync.pushWorkoutRoutes.mutate).not.toHaveBeenCalled();
    expect(
      replacementClient.healthKitSync.pushWorkoutRoutes.mutate,
    ).toHaveBeenCalledExactlyOnceWith({
      routes: [
        {
          workoutUuid: "workout-1",
          sourceName: "Apple Watch",
          locations: [{ date: "2026-03-22T10:00:00Z", lat: 37.77, lng: -122.42 }],
        },
      ],
    });
    expect(mockCompleteObserverUpdates).not.toHaveBeenCalledWith(["old-update"], true);
  });

  it("records the background catch-up sync in provider history", async () => {
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);

    await vi.waitFor(() => {
      expect(client.healthKitSync.recordSync.mutate).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "success",
          origin: "unknown",
          recordCount: 0,
        }),
      );
    });
  });

  it("retries unfinished catch-up work together with the next delivered type", async () => {
    const client = createMockClient();
    vi.mocked(queryWorkouts).mockRejectedValueOnce(new Error("Workouts unavailable"));
    await initBackgroundHealthKitSync(client);
    await vi.waitFor(() => {
      expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), {
        source: "bg-healthkit-sync",
      });
    });
    vi.mocked(queryDailyStatistics).mockClear();
    mockQueryAnchoredSamples.mockClear();
    mockAddSampleUpdateListener.mock.calls[0][0]({
      typeIdentifier: "HKQuantityTypeIdentifierHeartRate",
      updateId: "heart-rate",
    });

    await vi.waitFor(() => {
      expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["heart-rate"], true);
    });
    expect(vi.mocked(queryDailyStatistics).mock.calls.map(([type]) => type)).toEqual([
      "HKQuantityTypeIdentifierStepCount",
    ]);
    expect(mockQueryAnchoredSamples.mock.calls.map(([type]) => type)).toEqual([
      "HKQuantityTypeIdentifierHeartRate",
    ]);
    expect(queryWorkouts).toHaveBeenCalledTimes(2);
    expect(querySleepSamples).toHaveBeenCalledTimes(1);
  });

  it("retains startup catch-up when a registration delivery fails after setup", async () => {
    const workouts = createDeferred<Awaited<ReturnType<typeof queryWorkouts>>>();
    vi.mocked(queryWorkouts).mockReturnValueOnce(workouts.promise);
    mockSetupBackgroundObservers.mockImplementationOnce(async () => {
      mockAddSampleUpdateListener.mock.calls[0][0]({
        typeIdentifier: "HKWorkoutTypeIdentifier",
        updateId: "during-registration",
      });
      return true;
    });
    await initBackgroundHealthKitSync(createMockClient());
    workouts.reject(new Error("Workout delivery failed"));
    await vi.waitFor(() => {
      expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["during-registration"], false);
    });
    mockAddSampleUpdateListener.mock.calls[0][0]({
      typeIdentifier: "HKQuantityTypeIdentifierHeartRate",
      updateId: "next-delivery",
    });
    await vi.waitFor(() => {
      expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["next-delivery"], true);
    });
    expect(queryDailyStatistics).toHaveBeenCalledWith(
      "HKQuantityTypeIdentifierStepCount",
      expect.any(String),
      expect.any(String),
    );
    expect(querySleepSamples).toHaveBeenCalledOnce();
  });

  it("logs monotonic structured stage duration and context", async () => {
    vi.useFakeTimers();
    const firstStage = createDeferred<[]>();
    vi.mocked(queryDailyStatistics).mockReturnValueOnce(firstStage.promise);
    const wallClock = vi.spyOn(Date, "now");

    try {
      await initBackgroundHealthKitSync(createMockClient());

      expect(mockLoggerInfo).toHaveBeenCalledWith("bg-healthkit-sync", "Sync stage started", {
        operation: "queryDailyStatistics",
        typeIdentifier: "HKQuantityTypeIdentifierStepCount",
      });

      wallClock.mockReturnValue(0);
      await vi.advanceTimersByTimeAsync(250);
      firstStage.resolve([]);
      await vi.waitFor(() => {
        expect(mockLoggerInfo).toHaveBeenCalledWith(
          "bg-healthkit-sync",
          "Sync stage completed",
          expect.objectContaining({
            operation: "queryDailyStatistics",
            typeIdentifier: "HKQuantityTypeIdentifierStepCount",
            outcome: "completed",
          }),
        );
      });
      const completion = mockLoggerInfo.mock.calls.find(
        ([, message, data]) =>
          message === "Sync stage completed" &&
          data?.typeIdentifier === "HKQuantityTypeIdentifierStepCount",
      );
      expect(completion?.[2]?.durationMs).toBeGreaterThanOrEqual(250);
    } finally {
      wallClock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("sets up sync even when the legacy authorization flag is false", async () => {
    mockHasEverAuthorized.mockReturnValueOnce(false);
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);

    expect(mockSetupBackgroundObservers).toHaveBeenCalledTimes(1);
    expect(mockAddSampleUpdateListener).toHaveBeenCalledTimes(1);
  });

  it("proceeds with sync when previously authorized even if new types need permission", async () => {
    mockHasEverAuthorized.mockReturnValue(true);
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);

    expect(mockSetupBackgroundObservers).toHaveBeenCalledTimes(1);
    expect(mockAddSampleUpdateListener).toHaveBeenCalledTimes(1);
  });

  it("calls onSyncComplete after successful sync", async () => {
    const client = createMockClient();
    const onSyncComplete = vi.fn();
    await initBackgroundHealthKitSync(client, onSyncComplete);
    await vi.waitFor(() => expect(onSyncComplete).toHaveBeenCalledOnce());

    const listener = mockAddSampleUpdateListener.mock.calls[0][0];
    listener({
      typeIdentifier: "HKQuantityTypeIdentifierStepCount",
      updateId: "update-1",
    });

    await vi.waitFor(() => {
      expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["update-1"], true);
    });
    expect(onSyncComplete).toHaveBeenCalledTimes(2);
  });

  it("does not call onSyncComplete on sync failure", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const onSyncComplete = vi.fn();
    await initBackgroundHealthKitSync(client, onSyncComplete);
    await vi.runAllTimersAsync();
    onSyncComplete.mockClear();
    vi.mocked(queryDailyStatistics).mockResolvedValueOnce([{ date: "2026-03-22", value: 1_000 }]);
    client.healthKitSync.pushQuantitySamples.mutate.mockRejectedValueOnce(new Error("network"));

    const listener = mockAddSampleUpdateListener.mock.calls[0][0];
    listener({
      typeIdentifier: "HKQuantityTypeIdentifierStepCount",
      updateId: "update-1",
    });

    await vi.advanceTimersByTimeAsync(5000);
    await vi.runAllTimersAsync();

    expect(onSyncComplete).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("reports asynchronous completion callback failures to Sentry", async () => {
    const client = createMockClient();
    const invalidationError = new Error("cache invalidation failed");

    await initBackgroundHealthKitSync(client, () => Promise.reject(invalidationError));

    await vi.waitFor(() => {
      expect(mockCaptureException).toHaveBeenCalledWith(invalidationError, {
        source: "bg-healthkit-sync",
      });
    });
  });

  it("reports sync failures to Sentry", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);
    await vi.runAllTimersAsync();
    mockCaptureException.mockClear();
    vi.mocked(queryWorkouts).mockResolvedValueOnce([
      {
        uuid: "workout-1",
        activityType: 1,
        startDate: "2026-03-22T10:00:00Z",
        endDate: "2026-03-22T11:00:00Z",
        duration: 3600,
        totalDistance: 10000,
        sourceName: "Apple Watch",
      },
    ]);
    const networkError = new Error("network timeout");
    client.healthKitSync.pushWorkouts.mutate.mockRejectedValueOnce(networkError);

    const listener = mockAddSampleUpdateListener.mock.calls[0][0];
    listener({
      typeIdentifier: "HKWorkoutTypeIdentifier",
      updateId: "update-1",
    });

    await vi.advanceTimersByTimeAsync(5000);
    await vi.runAllTimersAsync();

    expect(mockCaptureException).toHaveBeenCalledWith(networkError, {
      source: "bg-healthkit-sync",
    });
    vi.useRealTimers();
  });

  it("does not report locked-device errors to Sentry", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);
    await vi.runAllTimersAsync();
    await vi.waitFor(() => {
      expect(mockLoggerInfo).toHaveBeenCalledWith(
        "bg-healthkit-sync",
        expect.stringContaining("Sync complete:"),
        expect.objectContaining({
          errorCount: 0,
          inserted: 0,
        }),
      );
    });
    mockCaptureException.mockClear();
    mockCompleteObserverUpdates.mockClear();
    vi.mocked(queryWorkouts).mockRejectedValueOnce(
      Object.assign(new Error("HealthKit data is unavailable while the device is locked"), {
        code: "HEALTHKIT_DATABASE_INACCESSIBLE",
      }),
    );

    const listener = mockAddSampleUpdateListener.mock.calls[0][0];
    listener({
      typeIdentifier: "HKWorkoutTypeIdentifier",
      updateId: "update-1",
    });

    await vi.advanceTimersByTimeAsync(5000);
    await vi.runAllTimersAsync();

    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      "bg-healthkit-sync",
      "Device locked, skipping sync",
    );
    expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["update-1"], false);
    vi.useRealTimers();
  });

  it("forwards background fetch timeouts to the telemetry classifier (DOFEK-MOBILE-19)", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);
    await vi.runAllTimersAsync();
    mockCaptureException.mockClear();
    vi.mocked(queryDailyStatistics).mockResolvedValueOnce([{ date: "2026-03-22", value: 1_000 }]);
    const timeout = new Error("fetch failed: UnexpectedException: The request timed out.");
    client.healthKitSync.pushQuantitySamples.mutate.mockRejectedValueOnce(timeout);

    const listener = mockAddSampleUpdateListener.mock.calls[0][0];
    listener({
      typeIdentifier: "HKQuantityTypeIdentifierStepCount",
      updateId: "update-1",
    });

    await vi.advanceTimersByTimeAsync(5000);
    await vi.runAllTimersAsync();

    expect(mockCaptureException).toHaveBeenCalledExactlyOnceWith(timeout, {
      source: "bg-healthkit-sync",
    });
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      "bg-healthkit-sync",
      "Background HealthKit transport failed. Retrying on next delivery.",
    );
    expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["update-1"], false);
    vi.useRealTimers();
  });

  it.each([
    ["native fetch timeout", "fetch failed: UnexpectedException: The request timed out."],
    [
      "non-JSON HTTP 408 upload diagnostic",
      "Non-JSON tRPC response from healthKitSync.pushQuantitySamples: 408 request timed out, content-type absent, ",
    ],
  ])(
    "forwards a wrapped %s to the telemetry classifier (DOFEK-MOBILE-19/37)",
    async (_label, diagnosticMessage) => {
      vi.useFakeTimers();
      try {
        const client = createMockClient();
        await initBackgroundHealthKitSync(client);
        await vi.runAllTimersAsync();
        mockCaptureException.mockClear();
        vi.mocked(queryDailyStatistics).mockResolvedValueOnce([
          { date: "2026-03-22", value: 1_000 },
        ]);
        const failure = new Error("TRPCClientError", { cause: new Error(diagnosticMessage) });
        client.healthKitSync.pushQuantitySamples.mutate.mockRejectedValueOnce(failure);

        const listener = mockAddSampleUpdateListener.mock.calls[0][0];
        listener({
          typeIdentifier: "HKQuantityTypeIdentifierStepCount",
          updateId: "update-1",
        });

        await vi.advanceTimersByTimeAsync(5000);
        await vi.runAllTimersAsync();

        expect(mockCaptureException).toHaveBeenCalledExactlyOnceWith(failure, {
          source: "bg-healthkit-sync",
        });
        expect(mockLoggerInfo).toHaveBeenCalledWith(
          "bg-healthkit-sync",
          "Background HealthKit transport failed. Retrying on next delivery.",
        );
        expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["update-1"], false);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    "fetch failed: UnexpectedException: The request timed out.",
    "fetch failed: Could not connect to the server.",
    "fetch failed: A server with the specified hostname could not be found.",
  ])("forwards a transient observer sync result error: %s", async (message) => {
    vi.useFakeTimers();
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);
    await vi.runAllTimersAsync();
    mockCaptureException.mockClear();
    vi.mocked(queryWorkouts).mockResolvedValueOnce([
      {
        uuid: "workout-1",
        activityType: 1,
        startDate: "2026-03-22T10:00:00Z",
        endDate: "2026-03-22T11:00:00Z",
        duration: 3600,
        totalDistance: 10000,
        sourceName: "Apple Watch",
      },
    ]);
    vi.mocked(queryWorkoutRoutes).mockResolvedValueOnce([
      { date: "2026-03-22T10:00:00Z", lat: 37.77, lng: -122.42 },
    ]);
    client.healthKitSync.pushWorkoutRoutes.mutate.mockRejectedValueOnce(new Error(message));

    const listener = mockAddSampleUpdateListener.mock.calls[0][0];
    listener({
      typeIdentifier: "HKWorkoutTypeIdentifier",
      updateId: "update-1",
    });

    await vi.advanceTimersByTimeAsync(5000);
    await vi.runAllTimersAsync();

    expect(mockCaptureException).toHaveBeenCalledExactlyOnceWith(
      `Push workout routes: ${message}`,
      {
        source: "bg-healthkit-sync",
      },
    );
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      "bg-healthkit-sync",
      "Background HealthKit transport failed. Retrying on next delivery.",
    );
    expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["update-1"], false);
    vi.useRealTimers();
  });

  it.each(["Route service unavailable", "fetch failed: The request timed out."])(
    "refreshes queries after partial writes while retaining failed observer acknowledgement: %s",
    async (message) => {
      vi.useFakeTimers();
      try {
        const client = createMockClient();
        const refreshQueries = vi.fn();
        await initBackgroundHealthKitSync(client, refreshQueries);
        await vi.runAllTimersAsync();
        refreshQueries.mockClear();
        vi.mocked(queryDailyStatistics).mockResolvedValueOnce([
          { date: "2026-03-22", value: 1000 },
        ]);
        client.healthKitSync.pushQuantitySamples.mutate.mockResolvedValueOnce({
          inserted: 1,
          errors: [message],
        });
        const listener = mockAddSampleUpdateListener.mock.calls[0][0];
        listener({
          typeIdentifier: "HKQuantityTypeIdentifierStepCount",
          updateId: "partial-update",
        });
        await vi.advanceTimersByTimeAsync(5000);
        await vi.runAllTimersAsync();
        expect(refreshQueries).toHaveBeenCalledTimes(1);
        expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["partial-update"], false);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("marks native observer sync lifecycle while draining deliveries (DOFEK-MOBILE-1C)", async () => {
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);
    await vi.waitFor(() => {
      expect(mockSetObserverSyncInProgress).toHaveBeenCalledWith(true);
      expect(mockSetObserverSyncInProgress).toHaveBeenCalledWith(false);
    });
  });

  it("does not report locked-device route errors and marks the observer sync unsuccessful", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);
    await vi.runAllTimersAsync();
    mockCaptureException.mockClear();
    mockCompleteObserverUpdates.mockClear();
    vi.mocked(queryWorkouts).mockResolvedValueOnce([
      {
        uuid: "workout-1",
        activityType: 1,
        startDate: "2026-03-22T10:00:00Z",
        endDate: "2026-03-22T11:00:00Z",
        duration: 3600,
        totalDistance: 10000,
        sourceName: "Apple Watch",
      },
    ]);
    vi.mocked(queryWorkoutRoutes).mockRejectedValueOnce(
      Object.assign(new Error("HealthKit data is unavailable while the device is locked"), {
        code: "HEALTHKIT_DATABASE_INACCESSIBLE",
      }),
    );

    const listener = mockAddSampleUpdateListener.mock.calls[0][0];
    listener({
      typeIdentifier: "HKWorkoutTypeIdentifier",
      updateId: "update-1",
    });

    await vi.advanceTimersByTimeAsync(5000);
    await vi.runAllTimersAsync();

    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      "bg-healthkit-sync",
      "Device locked, skipping sync",
    );
    expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["update-1"], false);
    vi.useRealTimers();
  });

  it("defers incomplete running-step authorization without capturing or acknowledging success", async () => {
    vi.useFakeTimers();
    try {
      const client = createMockClient();
      const refreshQueries = vi.fn();
      await initBackgroundHealthKitSync(client, refreshQueries);
      await vi.runAllTimersAsync();
      refreshQueries.mockClear();
      mockCaptureException.mockClear();
      mockCompleteObserverUpdates.mockClear();
      mockLoggerInfo.mockClear();
      vi.mocked(queryDailyStatistics).mockClear();
      mockQueryAnchoredSamples.mockClear();
      vi.mocked(queryRunningStepSamples).mockClear();
      vi.mocked(queryDailyStatistics).mockResolvedValueOnce([{ date: "2026-03-22", value: 1000 }]);
      client.healthKitSync.pushQuantitySamples.mutate.mockResolvedValueOnce({
        inserted: 2,
        errors: [],
      });
      vi.mocked(queryRunningStepSamples).mockRejectedValueOnce(
        Object.assign(new Error("Authorization not determined"), {
          code: "HEALTHKIT_AUTHORIZATION_NOT_DETERMINED",
        }),
      );

      const listener = mockAddSampleUpdateListener.mock.calls[0][0];
      listener({
        typeIdentifier: "HKQuantityTypeIdentifierStepCount",
        updateId: "steps-auth-pending",
      });
      await vi.advanceTimersByTimeAsync(5000);
      await vi.runAllTimersAsync();

      expect(client.healthKitSync.recordSync.mutate).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "degraded",
          recordCount: 2,
          origin: "unknown",
        }),
      );
      expect(refreshQueries).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(mockCompleteObserverUpdates).toHaveBeenCalledExactlyOnceWith(
        ["steps-auth-pending"],
        false,
      );
      expect(mockLoggerInfo).toHaveBeenCalledWith(
        "bg-healthkit-sync",
        "Sync stage completed",
        expect.objectContaining({
          operation: "queryRunningStepSamples",
          outcome: "deferred",
        }),
      );
      expect(mockLoggerInfo).toHaveBeenCalledWith(
        "bg-healthkit-sync",
        "Running step authorization not determined; deferring catch-up until the next delivery",
        { deleted: 0, inserted: 2 },
      );
      expect(vi.mocked(queryRunningStepSamples)).toHaveBeenCalledTimes(1);

      mockCompleteObserverUpdates.mockClear();
      vi.mocked(queryDailyStatistics).mockClear();
      mockQueryAnchoredSamples.mockClear();
      vi.mocked(queryRunningStepSamples).mockClear();
      vi.mocked(queryRunningStepSamples).mockResolvedValueOnce({ workouts: [], samples: [] });
      listener({
        typeIdentifier: "HKQuantityTypeIdentifierHeartRate",
        updateId: "heart-rate-catch-up",
      });
      await vi.advanceTimersByTimeAsync(5000);
      await vi.runAllTimersAsync();

      expect(vi.mocked(queryDailyStatistics).mock.calls.map(([type]) => type)).toEqual([
        "HKQuantityTypeIdentifierStepCount",
      ]);
      expect(mockQueryAnchoredSamples.mock.calls.map(([type]) => type)).toEqual([
        "HKQuantityTypeIdentifierHeartRate",
      ]);
      expect(vi.mocked(queryRunningStepSamples)).toHaveBeenCalledTimes(1);
      expect(mockCompleteObserverUpdates).toHaveBeenCalledExactlyOnceWith(
        ["heart-rate-catch-up"],
        true,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports partial sync errors without labeling completed stages as succeeded", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const onSyncComplete = vi.fn();
    await initBackgroundHealthKitSync(client, onSyncComplete);
    await vi.runAllTimersAsync();
    mockLoggerInfo.mockClear();
    mockCaptureException.mockClear();
    mockCompleteObserverUpdates.mockClear();
    onSyncComplete.mockClear();
    vi.mocked(queryWorkouts).mockResolvedValueOnce([
      {
        uuid: "workout-1",
        activityType: 1,
        startDate: "2026-03-22T10:00:00Z",
        endDate: "2026-03-22T11:00:00Z",
        duration: 3600,
        totalDistance: 10000,
        sourceName: "Apple Watch",
      },
    ]);
    vi.mocked(queryWorkoutRoutes).mockRejectedValueOnce(new Error("Route permission denied"));

    const listener = mockAddSampleUpdateListener.mock.calls[0][0];
    listener({
      typeIdentifier: "HKWorkoutTypeIdentifier",
      updateId: "update-1",
    });

    await vi.advanceTimersByTimeAsync(5000);
    await vi.runAllTimersAsync();

    expect(mockLoggerInfo).toHaveBeenCalledWith(
      "bg-healthkit-sync",
      "Sync stage completed",
      expect.objectContaining({
        operation: "queryRunningStepChanges",
        outcome: "failed",
      }),
    );
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      "bg-healthkit-sync",
      expect.stringContaining("HealthKit observer sync completed with 1 error"),
    );
    expect(mockLoggerInfo).not.toHaveBeenCalledWith(
      "bg-healthkit-sync",
      "Sync stage completed",
      expect.objectContaining({
        outcome: "succeeded",
      }),
    );
    expect(onSyncComplete).not.toHaveBeenCalled();
    expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["update-1"], false);
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("HealthKit observer sync completed with 1 error"),
      }),
      {
        errorCount: 1,
        source: "bg-healthkit-sync",
      },
    );
    vi.useRealTimers();
  });

  it.each([null, "locked", { code: "OTHER_ERROR" }])(
    "reports a non-HealthKit database error to Sentry: %j",
    async (syncError) => {
      vi.mocked(queryWorkouts).mockRejectedValueOnce(syncError);

      await initBackgroundHealthKitSync(createMockClient());

      await vi.waitFor(() => {
        expect(mockCaptureException).toHaveBeenCalledWith(syncError, {
          source: "bg-healthkit-sync",
        });
      });
    },
  );

  it("skips init when HealthKit is not available", async () => {
    mockIsAvailable.mockReturnValueOnce(false);
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);

    expect(mockSetupBackgroundObservers).not.toHaveBeenCalled();
    expect(mockAddSampleUpdateListener).not.toHaveBeenCalled();
  });

  it("removes previous listener on re-init", async () => {
    const mockRemove = vi.fn();
    mockAddSampleUpdateListener.mockReturnValue({ remove: mockRemove });

    const client = createMockClient();
    await initBackgroundHealthKitSync(client);
    await initBackgroundHealthKitSync(client);

    expect(mockRemove).toHaveBeenCalledTimes(1);
  });

  it("uses the latest client and callback when re-initialized during a running sync", async () => {
    const firstClient = createMockClient();
    const firstSync = createDeferred<{ inserted: number }>();
    firstClient.healthKitSync.pushWorkouts.mutate.mockReturnValueOnce(firstSync.promise);
    vi.mocked(queryWorkouts).mockResolvedValue([
      {
        activityType: 1,
        startDate: "2026-03-22T10:00:00Z",
        endDate: "2026-03-22T11:00:00Z",
        duration: 3600,
        totalDistance: 10000,
      },
    ]);
    const firstOnSyncComplete = vi.fn();
    await initBackgroundHealthKitSync(firstClient, firstOnSyncComplete);
    await vi.waitFor(() => {
      expect(firstClient.healthKitSync.pushWorkouts.mutate).toHaveBeenCalledTimes(1);
    });

    const secondClient = createMockClient();
    const secondOnSyncComplete = vi.fn();
    await initBackgroundHealthKitSync(secondClient, secondOnSyncComplete);
    const secondListener = mockAddSampleUpdateListener.mock.calls[1][0];
    secondListener({
      typeIdentifier: "HKQuantityTypeIdentifierBodyMass",
      updateId: "second-context-update",
    });
    expect(secondClient.healthKitSync.pushWorkouts.mutate).not.toHaveBeenCalled();

    firstSync.resolve({ inserted: 1 });
    await vi.waitFor(() => {
      expect(secondClient.healthKitSync.pushWorkouts.mutate).toHaveBeenCalledTimes(1);
      expect(secondOnSyncComplete).toHaveBeenCalledOnce();
      expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["second-context-update"], true);
    });

    expect(firstClient.healthKitSync.pushWorkouts.mutate).toHaveBeenCalledTimes(1);
    expect(firstOnSyncComplete).not.toHaveBeenCalled();
  });

  it("tears down and reports an observer registration failure", async () => {
    const registrationError = new Error("observer registration failed");
    const mockRemove = vi.fn();
    mockAddSampleUpdateListener.mockReturnValueOnce({ remove: mockRemove });
    mockSetupBackgroundObservers.mockRejectedValueOnce(registrationError);

    await expect(initBackgroundHealthKitSync(createMockClient())).rejects.toBe(registrationError);

    expect(mockRemove).toHaveBeenCalledOnce();
    expect(mockTeardownBackgroundObservers).toHaveBeenCalledOnce();
    expect(mockCaptureException).toHaveBeenCalledWith(registrationError, {
      source: "bg-healthkit-sync",
      operation: "setupBackgroundObservers",
    });
  });

  it("queues an observer update delivered during the initial catch-up sync", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const catchUp = createDeferred<{ inserted: number }>();
    client.healthKitSync.pushWorkouts.mutate.mockReturnValueOnce(catchUp.promise);
    vi.mocked(queryWorkouts).mockResolvedValueOnce([
      {
        activityType: 1,
        startDate: "2026-03-22T10:00:00Z",
        endDate: "2026-03-22T11:00:00Z",
        duration: 3600,
        totalDistance: 10000,
      },
    ]);
    await initBackgroundHealthKitSync(client);

    const listener = mockAddSampleUpdateListener.mock.calls[0][0];
    listener({
      typeIdentifier: "HKWorkoutTypeIdentifier",
      updateId: "update-1",
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(mockCompleteObserverUpdates).not.toHaveBeenCalled();

    catchUp.resolve({ inserted: 1 });
    await vi.waitFor(() => {
      expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["update-1"], true);
    });
    vi.useRealTimers();
  });

  it("preserves an observer update delivered while native registration is finishing", async () => {
    vi.useFakeTimers();
    mockSetupBackgroundObservers.mockImplementationOnce(async () => {
      const listener = mockAddSampleUpdateListener.mock.calls[0][0];
      listener({
        typeIdentifier: "HKQuantityTypeIdentifierStepCount",
        updateId: "registration-update",
      });
      return true;
    });

    await initBackgroundHealthKitSync(createMockClient());
    await vi.advanceTimersByTimeAsync(500);
    await vi.runAllTimersAsync();

    expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["registration-update"], true);
    vi.useRealTimers();
  });

  it("keeps one observer update outstanding until its sync settles", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);
    await vi.runAllTimersAsync();
    mockCompleteObserverUpdates.mockClear();

    const sync = createDeferred<{ inserted: number }>();
    client.healthKitSync.pushWorkouts.mutate.mockReturnValueOnce(sync.promise);
    vi.mocked(queryWorkouts).mockResolvedValueOnce([
      {
        activityType: 1,
        startDate: "2026-03-22T10:00:00Z",
        endDate: "2026-03-22T11:00:00Z",
        duration: 3600,
        totalDistance: 10000,
      },
    ]);

    const listener = mockAddSampleUpdateListener.mock.calls[0][0];
    listener({
      typeIdentifier: "HKWorkoutTypeIdentifier",
      updateId: "update-1",
    });
    await vi.advanceTimersByTimeAsync(5000);

    expect(mockCompleteObserverUpdates).not.toHaveBeenCalled();

    sync.resolve({ inserted: 1 });
    await vi.waitFor(() => {
      expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["update-1"], true);
    });
    vi.useRealTimers();
  });

  it("starts observer sync without waiting for a background timer (DOFEK-MOBILE-1C)", async () => {
    const client = createMockClient();
    mockTakeAnchorSaveMetrics.mockReturnValueOnce({ anchorSaveCount: 3, anchorDataBytes: 512 });
    await initBackgroundHealthKitSync(client);
    await vi.waitFor(() => {
      expect(mockLoggerInfo).toHaveBeenCalledWith(
        "bg-healthkit-sync",
        "Observer processing complete",
        {
          anonymous: true,
          anchorSaveCount: 3,
          anchorDataBytes: 512,
          durationMs: expect.any(Number),
        },
      );
    });
    const startingSyncCount = mockLoggerInfo.mock.calls.filter(
      ([, message]) => message === "Starting sync",
    ).length;
    mockSetObserverSyncInProgress.mockClear();

    const listener = mockAddSampleUpdateListener.mock.calls[0][0];
    listener({
      typeIdentifier: "HKQuantityTypeIdentifierStepCount",
      updateId: "update-1",
    });

    expect(mockSetObserverSyncInProgress).toHaveBeenCalledWith(true);
    expect(
      mockLoggerInfo.mock.calls.filter(([, message]) => message === "Starting sync"),
    ).toHaveLength(startingSyncCount + 1);
    await vi.waitFor(() => {
      expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["update-1"], true);
    });
  });

  it("keeps observer sync in progress while catch-up is pending", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    const workoutSync = createDeferred<{ inserted: number }>();
    client.healthKitSync.pushWorkouts.mutate.mockReturnValueOnce(workoutSync.promise);
    mockSetupBackgroundObservers.mockImplementationOnce(async () => {
      const listener = mockAddSampleUpdateListener.mock.calls[0][0];
      listener({
        typeIdentifier: "HKWorkoutTypeIdentifier",
        updateId: "update-during-setup",
      });
      return true;
    });
    mockSetObserverSyncInProgress.mockClear();

    const initPromise = initBackgroundHealthKitSync(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(mockSetObserverSyncInProgress).toHaveBeenCalledWith(true);
    expect(mockSetObserverSyncInProgress).not.toHaveBeenCalledWith(false);

    await initPromise;
    expect(mockSetObserverSyncInProgress).not.toHaveBeenCalledWith(false);

    workoutSync.resolve({ inserted: 0 });
    await vi.waitFor(() => {
      expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["update-during-setup"], true);
    });
    vi.useRealTimers();
  });

  it("serializes observer updates and completes every callback once", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);
    await vi.runAllTimersAsync();
    mockCompleteObserverUpdates.mockClear();

    const listener = mockAddSampleUpdateListener.mock.calls[0][0];
    listener({
      typeIdentifier: "HKQuantityTypeIdentifierStepCount",
      updateId: "update-1",
    });
    await vi.advanceTimersByTimeAsync(400);
    listener({
      typeIdentifier: "HKQuantityTypeIdentifierHeartRate",
      updateId: "update-2",
    });
    await vi.advanceTimersByTimeAsync(500);
    await vi.runAllTimersAsync();

    expect(mockCompleteObserverUpdates).toHaveBeenCalledTimes(2);
    expect(mockCompleteObserverUpdates).toHaveBeenNthCalledWith(1, ["update-1"], true);
    expect(mockCompleteObserverUpdates).toHaveBeenNthCalledWith(2, ["update-2"], true);
    expect(client.healthKitSync.pushWorkouts.mutate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(queryDailyStatistics)).toHaveBeenCalledWith(
      "HKQuantityTypeIdentifierStepCount",
      expect.any(String),
      expect.any(String),
    );
    expect(mockQueryAnchoredSamples).toHaveBeenCalledWith(
      "HKQuantityTypeIdentifierHeartRate",
      expect.any(String),
    );
    vi.useRealTimers();
  });

  it.each([true, false])(
    "runs a queued update immediately after a sync with success %s",
    async (succeeded) => {
      vi.useFakeTimers();
      const client = createMockClient();
      await initBackgroundHealthKitSync(client);
      await vi.runAllTimersAsync();
      mockCompleteObserverUpdates.mockClear();

      const firstSync = createDeferred<{
        queryId: string | null;
        samples: HealthKitSample[];
        deletedUUIDs: string[];
      }>();
      mockQueryAnchoredSamples.mockReturnValueOnce(firstSync.promise);

      const listener = mockAddSampleUpdateListener.mock.calls[0][0];
      listener({
        typeIdentifier: "HKQuantityTypeIdentifierHeartRate",
        updateId: "update-1",
      });
      listener({
        typeIdentifier: "HKQuantityTypeIdentifierStepCount",
        updateId: "update-2",
      });

      expect(mockCompleteObserverUpdates).not.toHaveBeenCalled();
      if (succeeded) {
        firstSync.resolve({ queryId: "queued-query", samples: [], deletedUUIDs: [] });
      } else {
        firstSync.reject(new Error("First observer sync failed"));
      }
      await vi.waitFor(() => {
        expect(mockCompleteObserverUpdates).toHaveBeenCalledTimes(2);
      });
      expect(mockCompleteObserverUpdates).toHaveBeenNthCalledWith(1, ["update-1"], succeeded);
      expect(mockCompleteObserverUpdates).toHaveBeenLastCalledWith(["update-2"], true);
      vi.useRealTimers();
    },
  );

  it("completes a failed observer batch unsuccessfully and reports the error", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);
    await vi.runAllTimersAsync();
    mockCaptureException.mockClear();
    mockCompleteObserverUpdates.mockClear();

    const networkError = new Error("network timeout");
    client.healthKitSync.pushWorkouts.mutate.mockRejectedValueOnce(networkError);
    vi.mocked(queryWorkouts).mockResolvedValueOnce([
      {
        activityType: 1,
        startDate: "2026-03-22T10:00:00Z",
        endDate: "2026-03-22T11:00:00Z",
        duration: 3600,
        totalDistance: 10000,
      },
    ]);

    const listener = mockAddSampleUpdateListener.mock.calls[0][0];
    listener({
      typeIdentifier: "HKWorkoutTypeIdentifier",
      updateId: "update-1",
    });
    await vi.advanceTimersByTimeAsync(5000);
    await vi.runAllTimersAsync();

    expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["update-1"], false);
    expect(mockCaptureException).toHaveBeenCalledWith(networkError, {
      source: "bg-healthkit-sync",
    });
    vi.useRealTimers();
  });

  it("reports a native observer acknowledgement failure", async () => {
    vi.useFakeTimers();
    const client = createMockClient();
    await initBackgroundHealthKitSync(client);
    await vi.runAllTimersAsync();
    mockCaptureException.mockClear();
    const acknowledgementError = new Error("native acknowledgement failed");
    mockCompleteObserverUpdates.mockImplementationOnce(() => {
      throw acknowledgementError;
    });

    const listener = mockAddSampleUpdateListener.mock.calls[0][0];
    listener({
      typeIdentifier: "HKQuantityTypeIdentifierStepCount",
      updateId: "update-1",
    });
    await vi.advanceTimersByTimeAsync(500);
    await vi.runAllTimersAsync();

    expect(mockCaptureException).toHaveBeenCalledWith(acknowledgementError, {
      source: "bg-healthkit-sync",
      operation: "completeObserverUpdates",
      updateCount: 1,
    });
    vi.useRealTimers();
  });
});

describe("teardownBackgroundHealthKitSync", () => {
  beforeEach(() => {
    teardownBackgroundHealthKitSync();
    vi.clearAllMocks();
  });

  afterEach(() => {
    teardownBackgroundHealthKitSync();
  });

  it("removes the listener and drains pending native callbacks", async () => {
    vi.useFakeTimers();
    const mockRemove = vi.fn();
    mockAddSampleUpdateListener.mockReturnValue({ remove: mockRemove });

    const client = createMockClient();
    await initBackgroundHealthKitSync(client);
    const listener = mockAddSampleUpdateListener.mock.calls[0][0];
    listener({
      typeIdentifier: "HKQuantityTypeIdentifierStepCount",
      updateId: "update-1",
    });
    teardownBackgroundHealthKitSync();
    expect(vi.getTimerCount()).toBe(0);
    await vi.runAllTimersAsync();

    expect(mockRemove).toHaveBeenCalledTimes(1);
    expect(mockTeardownBackgroundObservers).toHaveBeenCalledTimes(1);
    expect(mockCompleteObserverUpdates).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("reports a native observer teardown failure", () => {
    const teardownError = new Error("native teardown failed");
    mockTeardownBackgroundObservers.mockImplementationOnce(() => {
      throw teardownError;
    });

    teardownBackgroundHealthKitSync();

    expect(mockCaptureException).toHaveBeenCalledWith(teardownError, {
      source: "bg-healthkit-sync",
      operation: "teardownBackgroundObservers",
    });
  });

  it("keeps observer type work pending while its native callback expires behind the manual gate", async () => {
    const gate = createDeferred<void>();
    const enteredGate = createDeferred<void>();
    let attempts = 0;
    const manualController = {
      assertAccountCurrent: vi.fn(),
      runObserverAttempt: vi.fn(async <Result>(operation: () => Promise<Result>) => {
        attempts += 1;
        if (attempts === 1) {
          enteredGate.resolve();
          await gate.promise;
        }
        return operation();
      }),
    } satisfies NonNullable<Parameters<typeof initBackgroundHealthKitSync>[2]>;
    await initBackgroundHealthKitSync(createMockClient(), undefined, manualController);
    await enteredGate.promise;

    const observerListener = mockAddSampleUpdateListener.mock.calls[0][0];
    observerListener({
      typeIdentifier: "HKQuantityTypeIdentifierHeartRate",
      updateId: "expired-update",
    });
    mockCompleteObserverUpdates(["expired-update"], false);
    gate.resolve();

    await vi.waitFor(() => expect(manualController.runObserverAttempt).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(mockQueryAnchoredSamples).toHaveBeenCalledWith(
        "HKQuantityTypeIdentifierHeartRate",
        expect.any(String),
      ),
    );
    expect(
      mockQueryAnchoredSamples.mock.calls.filter(
        ([type]) => type === "HKQuantityTypeIdentifierHeartRate",
      ),
    ).toHaveLength(2);
    await vi.waitFor(() =>
      expect(mockCompleteObserverUpdates).toHaveBeenCalledWith(["expired-update"], true),
    );
  });
});
