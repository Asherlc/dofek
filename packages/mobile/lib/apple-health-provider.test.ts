import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ManualHealthKitCheckpoint } from "./health-kit-manual-checkpoint";
import {
  HealthKitManualSyncController,
  type HealthKitManualSyncDependencies,
} from "./health-kit-manual-sync";
import { HealthKitManualSyncProvider } from "./health-kit-manual-sync-context";
import type { ManualHealthKitSyncContext, SyncResult } from "./health-kit-sync-types";
import { ManualHealthKitSyncInterruptedError } from "./health-kit-sync-types";

vi.mock("expo-crypto", () => ({ randomUUID: () => "test-uuid" }));
vi.mock("expo-network", () => ({
  addNetworkStateListener: vi.fn(() => ({ remove: vi.fn() })),
  getNetworkStateAsync: vi.fn(async () => ({ isConnected: true, isInternetReachable: true })),
}));
vi.mock("../modules/background-refresh", () => ({
  addHealthKitSyncExpirationListener: vi.fn(() => ({ remove: vi.fn() })),
  completeHealthKitSync: vi.fn(),
  startHealthKitSync: vi.fn(async () => ({ supported: true })),
  updateHealthKitSyncProgress: vi.fn(),
}));

vi.mock("../modules/health-kit", () => ({
  completeAnchoredQuery: vi.fn(async () => true),
  getRequestStatus: vi.fn(async () => "shouldRequest"),
  hasEverAuthorized: vi.fn(() => false),
  isAvailable: vi.fn(() => true),
  queryAnchoredSamples: vi.fn(async () => ({
    queryId: null,
    samples: [],
    deletedUUIDs: [],
  })),
  queryDailyStatistics: vi.fn(async () => []),
  queryCategorySamples: vi.fn(async () => []),
  queryQuantitySamples: vi.fn(async () => []),
  querySleepSamples: vi.fn(async () => []),
  queryWorkoutRoutes: vi.fn(async () => []),
  queryRunningStepSamples: vi.fn().mockResolvedValue({ workouts: [], samples: [] }),
  queryRunningStepChanges: vi.fn().mockResolvedValue({
    hasMore: false,
    workouts: [],
    samples: [],
    deletedUUIDs: [],
    queryId: null,
  }),
  queryWorkouts: vi.fn(async () => []),
  requestPermissions: vi.fn(async () => true),
}));

import {
  queryDailyStatistics,
  queryRunningStepSamples,
  querySleepSamples,
} from "../modules/health-kit";
import {
  type AppleHealthAuthorizationNative,
  AppleHealthAuthorizationService,
  AppleHealthAuthorizationState,
  AppleHealthProviderModel,
  type AppleHealthSyncFunction,
  AppleHealthSyncService,
  type AppleHealthTrpcClient,
  useAppleHealthProviderModel,
} from "./apple-health-provider";

const mockCaptureException = vi.hoisted(() => vi.fn());

vi.mock("./telemetry", () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

function createNative(overrides: Partial<AppleHealthAuthorizationNative> = {}) {
  return {
    isAvailable: vi.fn(() => true),
    hasEverAuthorized: vi.fn(() => false),
    getRequestStatus: vi.fn(async () => "shouldRequest" as const),
    requestPermissions: vi.fn(async () => true),
    ...overrides,
  };
}

function createTrpcClient(): AppleHealthTrpcClient {
  return {
    healthKitSync: {
      recordSync: {
        mutate: vi.fn(async () => ({ recorded: true })),
      },
      deleteQuantitySamples: {
        mutate: vi.fn(async () => ({ deleted: 0 })),
      },
      pushQuantitySamples: {
        mutate: vi.fn(async () => ({ inserted: 0, errors: [] })),
      },
      pushRunningStepSamples: { mutate: vi.fn().mockResolvedValue({ inserted: 0 }) },
      pushWorkouts: {
        mutate: vi.fn(async () => ({ inserted: 0 })),
      },
      pushWorkoutRoutes: {
        mutate: vi.fn(async () => ({ inserted: 0 })),
      },
      pushSleepSamples: {
        mutate: vi.fn(async () => ({ inserted: 0 })),
      },
    },
  };
}

const manualExecution: ManualHealthKitSyncContext = {
  startDate: "2026-07-01T00:00:00.000Z",
  endDate: "2026-07-31T23:59:59.999Z",
  nextStage: "additive-and-category",
  onStageComplete: vi.fn(async () => {}),
  assertCanContinue: vi.fn(async () => {}),
  shouldRetryWorkoutRouteError: vi.fn(() => false),
};

describe("AppleHealthAuthorizationState", () => {
  it("is connected when the current HealthKit request is unnecessary even if the legacy marker is false", () => {
    const state = new AppleHealthAuthorizationState({
      available: true,
      hasCompletedAuthorizationFlow: false,
      requestStatus: "unnecessary",
    });

    expect(state.isConnected()).toBe(true);
    expect(state.canAttemptSync()).toBe(true);
    expect(state.needsPermissionUpdate()).toBe(false);
  });

  it("is not connected when HealthKit still needs an initial authorization request", () => {
    const state = new AppleHealthAuthorizationState({
      available: true,
      hasCompletedAuthorizationFlow: false,
      requestStatus: "shouldRequest",
    });

    expect(state.isConnected()).toBe(false);
    expect(state.canAttemptSync()).toBe(true);
    expect(state.needsPermissionUpdate()).toBe(false);
  });

  it("needs a permission update when a previously authorized user has new permission types", () => {
    const state = new AppleHealthAuthorizationState({
      available: true,
      hasCompletedAuthorizationFlow: true,
      requestStatus: "shouldRequest",
    });

    expect(state.isConnected()).toBe(true);
    expect(state.needsPermissionUpdate()).toBe(true);
  });

  it("cannot attempt sync when HealthKit is unavailable", () => {
    const state = new AppleHealthAuthorizationState({
      available: false,
      hasCompletedAuthorizationFlow: true,
      requestStatus: "unavailable",
    });

    expect(state.isConnected()).toBe(false);
    expect(state.canAttemptSync()).toBe(false);
  });
});

describe("AppleHealthAuthorizationService", () => {
  it("leaves interrupted initial authorization disconnected and permits an explicit retry", async () => {
    const requestPermissions = vi.fn(async () => false);
    const getRequestStatus = vi.fn<AppleHealthAuthorizationNative["getRequestStatus"]>(
      async () => "shouldRequest",
    );
    const native = createNative({
      hasEverAuthorized: vi.fn(() => false),
      getRequestStatus,
      requestPermissions,
    });
    const service = new AppleHealthAuthorizationService(native);

    const interrupted = await service.requestPermissions();
    expect(interrupted.granted).toBe(false);
    expect(interrupted.state.isConnected()).toBe(false);
    expect(interrupted.state.requestStatus).toBe("shouldRequest");

    requestPermissions.mockResolvedValueOnce(true);
    getRequestStatus.mockResolvedValueOnce("unnecessary");
    const retry = await service.requestPermissions();
    expect(native.requestPermissions).toHaveBeenCalledTimes(2);
    expect(retry.granted).toBe(true);
    expect(retry.state.isConnected()).toBe(true);
  });

  it("resolves unavailable state without requesting HealthKit status", async () => {
    const native = createNative({ isAvailable: vi.fn(() => false) });
    const service = new AppleHealthAuthorizationService(native);

    const state = await service.resolve();

    expect(state.available).toBe(false);
    expect(state.requestStatus).toBe("unavailable");
    expect(native.getRequestStatus).not.toHaveBeenCalled();
  });

  it("resolves marker and current request status when HealthKit is available", async () => {
    const native = createNative({
      hasEverAuthorized: vi.fn(() => false),
      getRequestStatus: vi.fn(async () => "unnecessary" as const),
    });
    const service = new AppleHealthAuthorizationService(native);

    const state = await service.resolve();

    expect(state.hasCompletedAuthorizationFlow).toBe(false);
    expect(state.requestStatus).toBe("unnecessary");
    expect(state.isConnected()).toBe(true);
  });

  it("requests permissions and returns refreshed authorization state", async () => {
    const native = createNative({
      hasEverAuthorized: vi.fn(() => true),
      getRequestStatus: vi.fn(async () => "unnecessary" as const),
    });
    const service = new AppleHealthAuthorizationService(native);

    const result = await service.requestPermissions();

    expect(native.requestPermissions).toHaveBeenCalledOnce();
    expect(result.granted).toBe(true);
    expect(result.state.isConnected()).toBe(true);
  });
});

describe("AppleHealthSyncService", () => {
  beforeEach(() => {
    mockCaptureException.mockClear();
  });

  function makeManualController(
    trpcClient: AppleHealthTrpcClient,
    syncFunction: AppleHealthSyncFunction,
  ) {
    const service = new AppleHealthSyncService({
      trpcClient,
      loadDeviceErasureCutoff: vi.fn(async () => null),
      syncFunction,
    });
    let checkpoint: ManualHealthKitCheckpoint | null = null;
    let nextId = 0;
    const deps: HealthKitManualSyncDependencies = {
      loadCheckpoint: vi.fn(async () => checkpoint),
      saveCheckpoint: vi.fn(async (next) => {
        checkpoint = next;
      }),
      clearCheckpoint: vi.fn(async (_userId, requestId) => {
        if (checkpoint?.requestId === requestId) checkpoint = null;
      }),
      purgeCheckpoint: vi.fn(async () => {
        checkpoint = null;
      }),
      startNative: vi.fn(async () => ({ supported: true })),
      completeNative: vi.fn(),
      listenForExpiration: vi.fn(() => ({ remove: vi.fn() })),
      listenForAppState: vi.fn(() => ({ remove: vi.fn() })),
      isForeground: vi.fn(() => true),
      waitUntilForegroundConnected: vi.fn(async () => undefined),
      runSync: (input) => service.syncManualCheckpointed(input),
      recordOutcome: (result, error, durationMs) =>
        service.recordManualOutcome(result, error, durationMs),
      updateProgress: vi.fn(),
      createId: () => `service-controller-${++nextId}`,
    };
    return {
      controller: new HealthKitManualSyncController({
        userId: "user-1",
        trpcClient,
        deps,
      }),
      deps,
      checkpoint: () => checkpoint,
    };
  }

  it("records the successful terminal outcome for a resumable manual sync", async () => {
    const trpcClient = createTrpcClient();
    const syncResult: SyncResult = {
      deleted: 3,
      inserted: 39,
      errors: [],
    };
    const service = new AppleHealthSyncService({ trpcClient });

    await service.recordManualOutcome(syncResult, null, 42);

    expect(trpcClient.healthKitSync.recordSync.mutate).toHaveBeenCalledWith({
      status: "success",
      recordCount: 42,
      durationMs: 42,
      origin: "manual",
    });
  });

  it("propagates a failed required manual outcome recording", async () => {
    const trpcClient = createTrpcClient();
    const recordError = new Error("Sync history unavailable");
    trpcClient.healthKitSync.recordSync.mutate = vi.fn().mockRejectedValue(recordError);
    const syncResult: SyncResult = { deleted: 0, inserted: 2, errors: [] };
    const service = new AppleHealthSyncService({
      trpcClient,
      loadDeviceErasureCutoff: vi.fn(async () => null),
      syncFunction: vi.fn<AppleHealthSyncFunction>(async () => syncResult),
    });

    await expect(service.recordManualOutcome(syncResult, null, 42)).rejects.toBe(recordError);
  });

  it("settles the native task unsuccessfully when the actual service cannot record completed data", async () => {
    const trpcClient = createTrpcClient();
    const recordError = new Error("Sync history unavailable");
    trpcClient.healthKitSync.recordSync.mutate = vi.fn().mockRejectedValue(recordError);
    const result: SyncResult = { deleted: 0, inserted: 2, errors: [] };
    const syncFunction = vi.fn<AppleHealthSyncFunction>(async () => result);
    const { controller, deps, checkpoint } = makeManualController(trpcClient, syncFunction);

    await expect(controller.start(7)).rejects.toThrow(
      /^Apple Health data synced, but sync history could not be saved\.$/,
    );

    expect(syncFunction).toHaveBeenCalledOnce();
    expect(checkpoint()).toBeNull();
    expect(controller.getSnapshot()).toMatchObject({
      status: "error",
      error: expect.stringMatching(/sync history could not be saved\.$/i),
    });
    expect(deps.completeNative).toHaveBeenCalledWith("service-controller-2", false);
    expect(mockCaptureException).toHaveBeenCalledWith(recordError, {
      source: "apple-health-sync-log",
      origin: "manual",
      syncLogOutcome: "success",
    });
  });

  it("settles native failure when the actual service cannot record a terminal sync error", async () => {
    const trpcClient = createTrpcClient();
    const recordError = new Error("Sync history unavailable");
    trpcClient.healthKitSync.recordSync.mutate = vi.fn().mockRejectedValue(recordError);
    const syncError = new Error("HealthKit upload failed");
    const syncFunction = vi.fn<AppleHealthSyncFunction>(async () => {
      throw syncError;
    });
    const { controller, deps } = makeManualController(trpcClient, syncFunction);

    await expect(controller.start(7)).rejects.toBe(syncError);

    expect(syncFunction).toHaveBeenCalledOnce();
    expect(controller.getSnapshot()).toMatchObject({
      status: "error",
      error: "Apple Health sync failed: HealthKit upload failed. Sync history could not be saved.",
    });
    expect(deps.completeNative).toHaveBeenCalledWith("service-controller-2", false);
    expect(mockCaptureException).toHaveBeenCalledWith(syncError, {
      source: "apple-health-sync",
      origin: "manual",
    });
    expect(mockCaptureException).toHaveBeenCalledWith(recordError, {
      source: "apple-health-sync-log",
      origin: "manual",
      syncLogOutcome: "error",
    });
  });

  it("records the error outcome after a resumable manual sync fails", async () => {
    const trpcClient = createTrpcClient();
    const syncError = new Error("HealthKit upload failed");
    const service = new AppleHealthSyncService({ trpcClient });

    await service.recordManualOutcome(null, syncError, 42);
    expect(trpcClient.healthKitSync.recordSync.mutate).toHaveBeenCalledWith({
      status: "error",
      recordCount: 0,
      durationMs: 42,
      errorMessage: "HealthKit upload failed",
      origin: "manual",
    });
  });

  it("does not record or capture a manual pause as a failed sync", async () => {
    const trpcClient = createTrpcClient();
    const interrupted = new ManualHealthKitSyncInterruptedError();
    const service = new AppleHealthSyncService({
      trpcClient,
      loadDeviceErasureCutoff: vi.fn(async () => null),
      syncFunction: vi.fn<AppleHealthSyncFunction>().mockRejectedValue(interrupted),
    });

    await expect(
      service.syncManualCheckpointed({ syncRangeDays: null, manualExecution }),
    ).rejects.toBe(interrupted);
    expect(trpcClient.healthKitSync.recordSync.mutate).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("does not record or capture observer work interrupted by account retirement", async () => {
    const trpcClient = createTrpcClient();
    const interrupted = new ManualHealthKitSyncInterruptedError();
    const service = new AppleHealthSyncService({
      trpcClient,
      loadDeviceErasureCutoff: vi.fn(async () => null),
      syncFunction: vi.fn<AppleHealthSyncFunction>(),
    });

    await expect(
      service.syncObserverChanges({
        typeIdentifiers: ["HKQuantityTypeIdentifierHeartRate"],
        assertCanContinue: async () => {
          throw interrupted;
        },
      }),
    ).rejects.toBe(interrupted);
    expect(trpcClient.healthKitSync.recordSync.mutate).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("does not record observer success after retirement during the final upload", async () => {
    vi.mocked(querySleepSamples).mockClear();
    const trpcClient = createTrpcClient();
    const upload = Promise.withResolvers<{ inserted: number }>();
    const retirement = new ManualHealthKitSyncInterruptedError();
    let retired = false;
    vi.mocked(querySleepSamples).mockResolvedValueOnce([
      {
        uuid: "sleep-1",
        startDate: "2026-03-22T22:00:00Z",
        endDate: "2026-03-23T06:00:00Z",
        value: "asleep",
        sourceName: "Apple Watch",
      },
    ]);
    trpcClient.healthKitSync.pushSleepSamples.mutate.mockReturnValueOnce(upload.promise);
    const service = new AppleHealthSyncService({
      trpcClient,
      loadDeviceErasureCutoff: vi.fn(async () => null),
    });
    const sync = service.syncObserverChanges({
      typeIdentifiers: ["HKCategoryTypeIdentifierSleepAnalysis"],
      assertCanContinue: async () => {
        if (retired) throw retirement;
      },
    });
    await vi.waitFor(() =>
      expect(trpcClient.healthKitSync.pushSleepSamples.mutate).toHaveBeenCalledOnce(),
    );
    retired = true;
    upload.resolve({ inserted: 1 });

    await expect(sync).rejects.toBe(retirement);
    expect(trpcClient.healthKitSync.recordSync.mutate).not.toHaveBeenCalled();
  });

  it("does not record an observer query failure that settles after retirement", async () => {
    vi.mocked(querySleepSamples).mockClear();
    const trpcClient = createTrpcClient();
    const query = Promise.withResolvers<Awaited<ReturnType<typeof querySleepSamples>>>();
    const retirement = new ManualHealthKitSyncInterruptedError();
    let retired = false;
    vi.mocked(querySleepSamples).mockReturnValueOnce(query.promise);
    const service = new AppleHealthSyncService({
      trpcClient,
      loadDeviceErasureCutoff: vi.fn(async () => null),
    });
    const sync = service.syncObserverChanges({
      typeIdentifiers: ["HKCategoryTypeIdentifierSleepAnalysis"],
      assertCanContinue: async () => {
        if (retired) throw retirement;
      },
    });
    await vi.waitFor(() => expect(querySleepSamples).toHaveBeenCalledOnce());
    retired = true;
    query.reject(new Error("late HealthKit query failure"));

    await expect(sync).rejects.toBe(retirement);
    expect(trpcClient.healthKitSync.recordSync.mutate).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("propagates retirement detected at the observer error-record guard", async () => {
    vi.mocked(querySleepSamples).mockClear();
    const trpcClient = createTrpcClient();
    const interrupted = new ManualHealthKitSyncInterruptedError();
    let ownershipChecks = 0;
    vi.mocked(querySleepSamples).mockRejectedValueOnce(
      new Error("fetch failed: The request timed out."),
    );
    const service = new AppleHealthSyncService({
      trpcClient,
      loadDeviceErasureCutoff: vi.fn(async () => null),
    });

    await expect(
      service.syncObserverChanges({
        typeIdentifiers: ["HKCategoryTypeIdentifierSleepAnalysis"],
        assertCanContinue: async () => {
          ownershipChecks += 1;
          if (ownershipChecks === 3) throw interrupted;
        },
      }),
    ).rejects.toBe(interrupted);

    expect(ownershipChecks).toBe(3);
    expect(trpcClient.healthKitSync.recordSync.mutate).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("records a partial manual sync as degraded with its errors", async () => {
    const trpcClient = createTrpcClient();
    const service = new AppleHealthSyncService({ trpcClient });

    await service.recordManualOutcome(
      { deleted: 0, inserted: 4, errors: ["Route query failed"] },
      null,
      42,
    );

    expect(trpcClient.healthKitSync.recordSync.mutate).toHaveBeenCalledWith({
      status: "degraded",
      recordCount: 4,
      durationMs: 42,
      errorMessage: "Route query failed",
      origin: "manual",
    });
  });

  it("records a deferred observer running-step authorization as degraded with its record count", async () => {
    const trpcClient = createTrpcClient();
    const service = new AppleHealthSyncService({
      trpcClient,
      loadDeviceErasureCutoff: vi.fn(async () => null),
      syncFunction: vi.fn(),
    });
    vi.mocked(queryRunningStepSamples).mockRejectedValueOnce(
      Object.assign(new Error("Authorization not determined"), {
        code: "HEALTHKIT_AUTHORIZATION_NOT_DETERMINED",
      }),
    );
    vi.mocked(queryDailyStatistics).mockResolvedValueOnce([{ date: "2026-07-27", value: 1000 }]);
    trpcClient.healthKitSync.pushQuantitySamples.mutate.mockResolvedValueOnce({
      inserted: 3,
      errors: [],
    });

    const result = await service.syncObserverChanges({
      typeIdentifiers: ["HKQuantityTypeIdentifierStepCount"],
    });

    expect(result).toEqual({
      deleted: 0,
      inserted: 3,
      errors: [],
      runningStepAuthorizationPending: true,
    });
    expect(trpcClient.healthKitSync.recordSync.mutate).toHaveBeenCalledWith({
      status: "degraded",
      recordCount: 3,
      durationMs: expect.any(Number),
      origin: "unknown",
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it("keeps observer success while reporting a failed sync log write", async () => {
    const trpcClient = createTrpcClient();
    const recordError = new Error("Sync history unavailable");
    trpcClient.healthKitSync.recordSync.mutate = vi.fn().mockRejectedValue(recordError);
    const service = new AppleHealthSyncService({
      trpcClient,
      loadDeviceErasureCutoff: vi.fn(async () => null),
      syncFunction: vi.fn(),
    });

    const result = await service.syncObserverChanges({ typeIdentifiers: [] });

    expect(result).toEqual({ deleted: 0, inserted: 0, errors: [] });
    expect(mockCaptureException).toHaveBeenCalledWith(recordError, {
      source: "apple-health-sync-log",
      origin: "unknown",
      syncLogOutcome: "success",
    });
  });

  it("keeps the observer failure while reporting a failed sync log write", async () => {
    const trpcClient = createTrpcClient();
    const recordError = new Error("Sync history unavailable");
    trpcClient.healthKitSync.recordSync.mutate = vi.fn().mockRejectedValue(recordError);
    const syncError = new Error("HealthKit query failed");
    const service = new AppleHealthSyncService({
      trpcClient,
      loadDeviceErasureCutoff: vi.fn().mockRejectedValue(syncError),
      syncFunction: vi.fn(),
    });

    await expect(service.syncObserverChanges({ typeIdentifiers: [] })).rejects.toBe(syncError);
    expect(mockCaptureException).toHaveBeenCalledWith(recordError, {
      source: "apple-health-sync-log",
      origin: "unknown",
      syncLogOutcome: "error",
    });
  });

  it("delegates a resumable sync with the shared native adapter and tRPC client", async () => {
    const trpcClient = createTrpcClient();
    const syncResult: SyncResult = { deleted: 0, inserted: 2, errors: [] };
    const syncFunction = vi.fn<AppleHealthSyncFunction>(async () => syncResult);
    const service = new AppleHealthSyncService({
      loadDeviceErasureCutoff: vi.fn(async () => "2026-07-26T12:00:00.000Z"),
      trpcClient,
      healthKit: {
        queryDailyStatistics: vi.fn(async () => []),
        queryCategorySamples: vi.fn(async () => []),
        queryQuantitySamples: vi.fn(async () => []),
        queryRunningStepSamples: vi.fn().mockResolvedValue({ workouts: [], samples: [] }),
        queryRunningStepChanges: vi.fn().mockResolvedValue({
          hasMore: false,
          workouts: [],
          samples: [],
          deletedUUIDs: [],
          queryId: null,
        }),
        queryWorkouts: vi.fn(async () => []),
        querySleepSamples: vi.fn(async () => []),
        queryWorkoutRoutes: vi.fn(async () => []),
      },
      syncFunction,
    });
    const result = await service.syncManualCheckpointed({
      syncRangeDays: 1,
      manualExecution,
    });

    expect(result).toEqual(syncResult);
    expect(syncFunction).toHaveBeenCalledWith(
      expect.objectContaining({
        syncRangeDays: 1,
        minimumSampleDate: "2026-07-26T12:00:00.000Z",
        manualExecution,
        trpcClient: expect.objectContaining({
          healthKitSync: expect.objectContaining({
            pushWorkouts: expect.objectContaining({ mutate: expect.any(Function) }),
          }),
        }),
      }),
    );
  });

  it("fails closed without querying HealthKit when the cutoff cannot be loaded", async () => {
    const syncFunction = vi.fn<AppleHealthSyncFunction>();
    const service = new AppleHealthSyncService({
      loadDeviceErasureCutoff: vi.fn().mockRejectedValue(new Error("SecureStore unavailable")),
      syncFunction,
      trpcClient: createTrpcClient(),
    });

    await expect(
      service.syncManualCheckpointed({ syncRangeDays: 1, manualExecution }),
    ).rejects.toThrow("SecureStore unavailable");
    expect(syncFunction).not.toHaveBeenCalled();
  });
});

describe("AppleHealthProviderModel", () => {
  it("creates connected provider card and display provider state from authorization", () => {
    const state = new AppleHealthAuthorizationState({
      available: true,
      hasCompletedAuthorizationFlow: false,
      requestStatus: "unnecessary",
    });
    const model = new AppleHealthProviderModel({
      authorizationState: state,
      authorizationService: new AppleHealthAuthorizationService(createNative()),
    });

    expect(model.toProviderCard()).toEqual(
      expect.objectContaining({
        id: "apple_health",
        label: "Apple Health",
        enabled: true,
        authStatus: "connected",
        recentLogs: [],
      }),
    );
    expect(model.toDisplayProvider()).toEqual(
      expect.objectContaining({
        id: "apple_health",
        name: "Apple Health",
        authorized: true,
      }),
    );
  });

  it("includes native sync history in the provider card state", () => {
    const model = new AppleHealthProviderModel({
      authorizationState: AppleHealthAuthorizationState.unknown(),
      authorizationService: new AppleHealthAuthorizationService(createNative()),
    });
    const syncLog = {
      id: "apple-health-sync-1",
      providerId: "apple_health",
      dataType: "sync",
      status: "success",
      recordCount: 42,
      durationMs: 1_250,
      errorMessage: null,
      authFailureReason: null,
      syncedAt: "2026-09-12T15:00:00Z",
    };

    expect(
      model.toProviderCard({
        lastSyncAt: syncLog.syncedAt,
        lastSuccessfulSyncAt: syncLog.syncedAt,
        recentLogs: [syncLog],
      }),
    ).toEqual(
      expect.objectContaining({
        lastSyncAt: syncLog.syncedAt,
        lastSuccessfulSyncAt: syncLog.syncedAt,
        recentLogs: [syncLog],
      }),
    );
  });
});

describe("useAppleHealthProviderModel", () => {
  beforeEach(() => {
    mockCaptureException.mockClear();
  });

  it("refreshes authorization state on mount", async () => {
    const native = createNative({
      getRequestStatus: vi.fn(async () => "unnecessary" as const),
    });

    const { result } = renderHook(() =>
      useAppleHealthProviderModel({
        authorizationService: new AppleHealthAuthorizationService(native),
      }),
    );

    await waitFor(() => {
      expect(result.current.authorizationState.isConnected()).toBe(true);
    });
  });

  it("reports and handles mount-time authorization refresh failures", async () => {
    const authorizationError = new Error("HealthKit status failed");
    const onAuthorizationError = vi.fn();
    const native = createNative({
      getRequestStatus: vi.fn(async () => {
        throw authorizationError;
      }),
    });

    renderHook(() =>
      useAppleHealthProviderModel({
        authorizationService: new AppleHealthAuthorizationService(native),
        onAuthorizationError,
      }),
    );

    await waitFor(() => {
      expect(mockCaptureException).toHaveBeenCalledWith(authorizationError, {
        source: "apple-health-authorization-refresh",
      });
    });
    expect(onAuthorizationError).toHaveBeenCalledWith(authorizationError);
  });

  it("routes manual sync through the authenticated root controller", async () => {
    const syncResult = { deleted: 0, inserted: 3, errors: [] };
    const idleSnapshot = {
      status: "idle" as const,
      message: null,
      completedStageCount: 0,
      totalStageCount: 0,
      error: null,
    };
    const controller = {
      getSnapshot: () => idleSnapshot,
      subscribe: () => () => undefined,
      start: vi.fn(async () => syncResult),
    } satisfies NonNullable<Parameters<typeof HealthKitManualSyncProvider>[0]["controller"]>;
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(HealthKitManualSyncProvider, { controller }, children);
    const { result } = renderHook(() => useAppleHealthProviderModel({}), {
      wrapper,
    });

    await waitFor(async () => {
      await expect(result.current.sync({ syncRangeDays: 7 })).resolves.toEqual(syncResult);
      expect(controller.start).toHaveBeenCalledWith(7);
    });
  });
});
