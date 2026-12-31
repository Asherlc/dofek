import { act, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { AppState, type AppStateStatus } from "react-native";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  disableCollectionNotifications,
  enableCollectionNotifications,
} from "../modules/background-refresh";

// Suite-local, hoisted so the mock factory keeps one mutable object across
// vi.resetModules(); tests flip isDevice to exercise the simulator path.
const deviceMock = vi.hoisted(() => ({ isDevice: true }));
vi.mock("expo-device", () => ({
  get isDevice() {
    return deviceMock.isDevice;
  },
}));

const { mockRegisterQueryLifecycle, mockCleanupQueryLifecycle } = vi.hoisted(() => {
  const cleanup = vi.fn();
  return { mockRegisterQueryLifecycle: vi.fn(() => cleanup), mockCleanupQueryLifecycle: cleanup };
});
vi.mock("../lib/mobile-query-lifecycle", () => ({
  registerMobileQueryLifecycle: mockRegisterQueryLifecycle,
}));

const mockHttpBatchLink = vi.fn((options: unknown) => ({ type: "batch", options }));
const mockHttpLink = vi.fn((options: unknown) => (_runtime: unknown) => (_operation: unknown) => ({
  type: "single",
  options,
}));
const mockSplitLink = vi.fn((options: unknown) => ({ type: "split", options }));
const mockCreateClient = vi.fn();
const mockInitBackgroundHealthKitSync = vi.fn().mockResolvedValue(undefined);
const mockTeardownBackgroundHealthKitSync = vi.fn();
const mockManualSyncControllers = vi.hoisted<
  Array<{
    userId: string;
    dispose: ReturnType<typeof vi.fn>;
    retire: ReturnType<typeof vi.fn>;
  }>
>(() => []);
const mockInvalidateSyncedHealthData = vi.fn().mockResolvedValue(undefined);
const mockInitBackgroundAccelerometerSync = vi.fn().mockResolvedValue(undefined);
const mockTeardownBackgroundAccelerometerSync = vi.fn();
const mockInitBackgroundWatchSync = vi.fn().mockResolvedValue(undefined);
const mockTeardownBackgroundWatchSync = vi.fn();
const mockTeardownBackgroundWhoopBleSync = vi.fn();
const mockInitBackgroundWhoopBleSync = vi.fn().mockResolvedValue(undefined);
const mockUseWhoopBleSync = vi.fn();
const mockUseBleHeartRateSync = vi.fn();
const mockRefreshRemove = vi.fn();
const {
  mockCreateRefreshDiagnostics,
  mockReportRefreshDiagnostics,
  mockRemoveRefreshDiagnostics,
  mockAddRefreshListener,
} = vi.hoisted(() => {
  const report = vi.fn();
  const remove = vi.fn();
  return {
    mockCreateRefreshDiagnostics: vi.fn(() => ({ report, remove })),
    mockReportRefreshDiagnostics: report,
    mockRemoveRefreshDiagnostics: remove,
    mockAddRefreshListener: vi.fn(),
  };
});
vi.mock("../lib/background-refresh-diagnostics", () => ({
  createBackgroundRefreshDiagnostics: mockCreateRefreshDiagnostics,
}));
const mockLoadStatusCapability = vi.fn();
const mockLoadPreparation = vi.fn();
let rootAppStateCallback: ((state: AppStateStatus) => void) | null = null;
interface StackScreenRegistration {
  name: string;
  options?: { title?: string; headerShown?: boolean };
}

const { mockPathname, mockRouterReplace, mockStackScreen, mockSegments } = vi.hoisted(() => {
  const segments: { value: string[] } = { value: [] };
  return {
    mockPathname: { value: "/" },
    mockRouterReplace: vi.fn(),
    mockStackScreen: vi.fn<(props: StackScreenRegistration) => void>(),
    mockSegments: segments,
  };
});
const {
  mockFinishStartupPhase,
  mockMarkAppInteractive,
  mockStartStartupPhase,
  mockStartStartupTelemetry,
  mockSetTelemetryRoute,
} = vi.hoisted(() => ({
  mockFinishStartupPhase: vi.fn(),
  mockMarkAppInteractive: vi.fn(),
  mockStartStartupPhase: vi.fn(),
  mockStartStartupTelemetry: vi.fn(),
  mockSetTelemetryRoute: vi.fn(),
}));
interface MockAuthStateValue {
  accountErasureCleanupInProgress?: boolean;
  accountSessionOwnerNonce?: string | null;
  isCurrentSessionOwner?: (nonce: string | null) => boolean;
  user: { id: string; name?: string } | null;
  serverUrl: string;
  isLoading: boolean;
  sessionToken: string | null;
  bootstrapError: string | null;
  logout: () => Promise<void>;
  retryBootstrap: () => Promise<void>;
}

const { mockAuthState, mockLogout, mockRetryBootstrap, mockHealthKitAuthRejectionTracker } =
  vi.hoisted(() => {
    const logout = vi.fn(async () => undefined);
    const retryBootstrap = vi.fn(async () => undefined);
    const ownerNonce = "11111111-1111-4111-8111-111111111111";
    const authState: { value: MockAuthStateValue } = {
      value: {
        accountSessionOwnerNonce: ownerNonce,
        isCurrentSessionOwner: (nonce) => nonce !== null && nonce === ownerNonce,
        user: { id: "user-1" },
        serverUrl: "https://dofek.test",
        isLoading: false,
        sessionToken: "session-token",
        bootstrapError: null,
        logout,
        retryBootstrap,
      },
    };
    const healthKitAuthRejectionTracker = {
      wrap: vi.fn(async <T,>(_operation: string, run: () => Promise<T>, _clientIdentity: unknown) =>
        run(),
      ),
      observeSessionSnapshot: vi.fn(),
    };
    return {
      mockAuthState: authState,
      mockLogout: logout,
      mockRetryBootstrap: retryBootstrap,
      mockHealthKitAuthRejectionTracker: healthKitAuthRejectionTracker,
    };
  });
const { mockPreventAutoHideAsync, mockHideAsync } = vi.hoisted(() => ({
  mockPreventAutoHideAsync: vi.fn(() => Promise.resolve()),
  mockHideAsync: vi.fn(() => Promise.resolve()),
}));

vi.mock("@sentry/react-native", () => ({
  init: vi.fn(),
  captureException: vi.fn(),
  wrap: vi.fn((component: unknown) => component),
}));

vi.mock("@trpc/client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@trpc/client")>();
  return {
    ...original,
    httpBatchLink: (...args: unknown[]) => mockHttpBatchLink(...args),
    httpLink: (...args: unknown[]) => mockHttpLink(...args),
    splitLink: (...args: unknown[]) => mockSplitLink(...args),
  };
});

vi.mock("expo-router", async () => {
  const React = await import("react");

  const Stack = ({ children }: { children: ReactNode }) =>
    React.createElement("Stack", { "data-testid": "app-navigation" }, children);
  Stack.Screen = (props: StackScreenRegistration) => {
    mockStackScreen(props);
    return null;
  };

  return {
    Stack,
    usePathname: () => mockPathname.value,
    useSegments: () => mockSegments.value,
    useRouter: () => ({ push: vi.fn(), replace: mockRouterReplace, back: vi.fn() }),
  };
});

vi.mock("expo-splash-screen", () => ({
  preventAutoHideAsync: (...args: unknown[]) => mockPreventAutoHideAsync(...args),
  hideAsync: (...args: unknown[]) => mockHideAsync(...args),
}));

vi.mock("../lib/auth-context", () => ({
  AuthProvider: ({ children }: { children: ReactNode }) => children,
  useAuth: () => ({
    isCurrentSessionOwner: (nonce: string | null) =>
      nonce !== null && nonce === mockAuthState.value.accountSessionOwnerNonce,
    healthKitAuthRejectionTracker: mockHealthKitAuthRejectionTracker,
    ...mockAuthState.value,
  }),
}));

vi.mock("../lib/account-erasure-storage", () => ({
  loadAnyMobileAccountErasurePreparation: (...args: unknown[]) => mockLoadPreparation(...args),
  loadMobileAccountErasureStatusCapability: (...args: unknown[]) =>
    mockLoadStatusCapability(...args),
}));

vi.mock("../components/AccountDeletionStatusScreen", async () => {
  const React = await import("react");
  return {
    AccountDeletionStatusScreen: () => React.createElement("div", null, "Account deletion status"),
  };
});

vi.mock("../lib/background-health-kit-sync", () => ({
  initBackgroundHealthKitSync: (...args: unknown[]) => mockInitBackgroundHealthKitSync(...args),
  teardownBackgroundHealthKitSync: (...args: unknown[]) =>
    mockTeardownBackgroundHealthKitSync(...args),
}));

vi.mock("../lib/health-kit-manual-sync", () => ({
  HealthKitManualSyncController: class {
    userId: string;
    dispose = vi.fn();
    retire = vi.fn(async () => undefined);
    constructor({ userId }: { userId: string }) {
      this.userId = userId;
      mockManualSyncControllers.push(this);
    }
  },
}));

vi.mock("../lib/health-kit-manual-sync-context", () => ({
  HealthKitManualSyncProvider: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("../lib/invalidate-synced-health-data", () => ({
  invalidateSyncedHealthData: (...args: unknown[]) => mockInvalidateSyncedHealthData(...args),
}));

vi.mock("../lib/background-accelerometer-sync", () => ({
  initBackgroundAccelerometerSync: (...args: unknown[]) =>
    mockInitBackgroundAccelerometerSync(...args),
  teardownBackgroundAccelerometerSync: (...args: unknown[]) =>
    mockTeardownBackgroundAccelerometerSync(...args),
}));

vi.mock("../lib/background-watch-inertial-measurement-unit-sync", () => ({
  initBackgroundWatchInertialMeasurementUnitSync: (...args: unknown[]) =>
    mockInitBackgroundWatchSync(...args),
  teardownBackgroundWatchInertialMeasurementUnitSync: (...args: unknown[]) =>
    mockTeardownBackgroundWatchSync(...args),
  createWatchSyncClient: (client: unknown) => client,
}));

vi.mock("../lib/background-whoop-ble-sync", () => ({
  initBackgroundWhoopBleSync: (...args: unknown[]) => mockInitBackgroundWhoopBleSync(...args),
  syncWhoopBle: vi.fn(),
  teardownBackgroundWhoopBleSync: (...args: unknown[]) =>
    mockTeardownBackgroundWhoopBleSync(...args),
}));

vi.mock("../lib/background-ble-heart-rate-sync", () => ({
  syncBleHeartRate: vi.fn(),
}));

vi.mock("../lib/server", () => ({
  getTrpcUrl: () => "https://dofek.test/api/trpc",
}));

vi.mock("../lib/telemetry", () => ({
  initTelemetry: vi.fn(),
  captureException: vi.fn(),
  setTelemetryRoute: mockSetTelemetryRoute,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../lib/startup-telemetry", () => ({
  finishStartupPhase: mockFinishStartupPhase,
  markAppInteractive: mockMarkAppInteractive,
  startStartupPhase: mockStartStartupPhase,
  startStartupTelemetry: mockStartStartupTelemetry,
}));

vi.mock("../lib/trpc", () => ({
  trpc: {
    createClient: (...args: unknown[]) => mockCreateClient(...args),
    Provider: ({ children }: { children: ReactNode }) => children,
  },
}));

vi.mock("../lib/useWhoopBleSync", () => ({
  useWhoopBleSync: (...args: unknown[]) => mockUseWhoopBleSync(...args),
}));

vi.mock("../lib/useBleHeartRateSync", () => ({
  useBleHeartRateSync: (...args: unknown[]) => mockUseBleHeartRateSync(...args),
}));

vi.mock("../lib/version-headers", () => ({
  getVersionHeaders: () => ({
    "x-app-version": "1.0.0",
    "x-assets-version": "test-update-id",
  }),
}));

vi.mock("../modules/background-refresh", () => ({
  enableCollectionNotifications: vi.fn(() => Promise.resolve(true)),
  disableCollectionNotifications: vi.fn(),
  addBackgroundRefreshListener: (...args: unknown[]) => {
    mockAddRefreshListener(...args);
    return { remove: mockRefreshRemove };
  },
  scheduleRefresh: vi.fn(),
}));

vi.mock("../modules/whoop-ble", () => ({
  configureUpload: vi.fn().mockResolvedValue(undefined),
  disableUploads: vi.fn().mockResolvedValue(undefined),
  flushUploads: vi.fn().mockResolvedValue(undefined),
  addCaptureErrorListener: vi.fn(),
  retryConnection: vi.fn(),
  getDataPathStats: vi.fn(),
  getDeviceSummary: vi.fn().mockResolvedValue({
    id: "whoop-123",
    name: "WHOOP 4.0",
    connectionState: "connected",
    imuBufferedSamples: 0,
    realtimeBufferedSamples: 0,
    managedHistoryEnabled: true,
    fullHistoryRecordingEnabled: true,
    fullHistoryRecordingStatus: "accepted",
  }),
  addDeviceStateListener: vi.fn(() => ({ remove: vi.fn() })),
  addConnectionStateListener: vi.fn(),
  confirmRealtimeDataDrain: vi.fn(),
  confirmSamplesDrain: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  findWhoop: vi.fn(),
  isBluetoothAvailable: vi.fn(),
  peekBufferedRealtimeData: vi.fn(),
  peekBufferedSamples: vi.fn(),
  startImuStreaming: vi.fn(),
  stopImuStreaming: vi.fn(),
}));

vi.mock("../modules/ble-heart-rate", () => ({
  addConnectionStateListener: vi.fn(),
  addHeartRateListener: vi.fn(),
  disconnectAndClearBufferedSamples: vi.fn(() => Promise.resolve()),
  confirmSamplesDrain: vi.fn(),
  disconnect: vi.fn(),
  isBluetoothAvailable: vi.fn(),
  peekBufferedSamples: vi.fn(),
  scanAndConnect: vi.fn(),
}));

const mockGetRequestStatus = vi.fn<() => Promise<string>>();
const mockIsHealthKitAvailable = vi.fn<() => boolean>();
const mockHasEverAuthorized = vi.fn<() => boolean>();
const mockRequestPermissions = vi.fn<() => Promise<boolean>>();

vi.mock("../modules/health-kit", async () => {
  const { createEmptyAnchoredQueryResult } = await import("../modules/health-kit/test-helpers");
  return {
    getRequestStatus: (...args: unknown[]) => mockGetRequestStatus(...args),
    isAvailable: (...args: unknown[]) => mockIsHealthKitAvailable(...args),
    hasEverAuthorized: (...args: unknown[]) => mockHasEverAuthorized(...args),
    requestPermissions: (...args: unknown[]) => mockRequestPermissions(...args),
    completeAnchoredQuery: vi.fn().mockResolvedValue(true),
    queryAnchoredSamples: vi.fn().mockResolvedValue(createEmptyAnchoredQueryResult()),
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
    querySleepSamples: vi.fn().mockResolvedValue([]),
    queryWorkoutRoutes: vi.fn().mockResolvedValue([]),
  };
});

vi.mock("../app/login", () => ({
  default: () => "Sign in",
}));

mockCreateClient.mockImplementation(() => ({
  healthKitSync: {
    recordSync: { mutate: vi.fn().mockResolvedValue({ recorded: true }) },
    deleteQuantitySamples: { mutate: vi.fn().mockResolvedValue({ deleted: 0 }) },
    pushQuantitySamples: { mutate: vi.fn() },
    pushRunningStepSamples: { mutate: vi.fn().mockResolvedValue({ inserted: 0 }) },
    pushWorkouts: { mutate: vi.fn() },
    pushWorkoutRoutes: { mutate: vi.fn() },
    pushSleepSamples: { mutate: vi.fn() },
  },
  inertialMeasurementUnitSync: {
    pushSamples: { mutate: vi.fn() },
  },
  watchAltitudeSync: {
    pushSamples: { mutate: vi.fn() },
  },
  whoopBleSync: {
    pushRealtimeData: { mutate: vi.fn() },
  },
  bleHeartRateSync: {
    pushSamples: { mutate: vi.fn() },
  },
}));

async function importRootLayout(platformOS: "ios" | "android" | "web" = "ios") {
  vi.resetModules();
  const { Platform } = await import("react-native");
  Platform.OS = platformOS;
  return (await import("../app/_layout")).default;
}

describe("RootLayout background cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("__DEV__", true);
    deviceMock.isDevice = true;
    mockManualSyncControllers.length = 0;
    mockUseWhoopBleSync.mockReset();
    mockGetRequestStatus.mockResolvedValue("shouldRequest");
    mockIsHealthKitAvailable.mockReturnValue(false);
    mockHasEverAuthorized.mockReturnValue(false);
    mockRequestPermissions.mockResolvedValue(true);
    mockAuthState.value = {
      accountSessionOwnerNonce: "11111111-1111-4111-8111-111111111111",
      isCurrentSessionOwner: (nonce) =>
        nonce !== null && nonce === "11111111-1111-4111-8111-111111111111",
      user: { id: "user-1" },
      serverUrl: "https://dofek.test",
      isLoading: false,
      sessionToken: "session-token",
      bootstrapError: null,
      logout: mockLogout,
      retryBootstrap: mockRetryBootstrap,
    };
    mockPathname.value = "/settings";
    mockSegments.value = [];
    mockLoadStatusCapability.mockResolvedValue(null);
    mockLoadPreparation.mockResolvedValue(null);
    rootAppStateCallback = null;
    vi.mocked(AppState.addEventListener).mockImplementation((_event, callback) => {
      rootAppStateCallback = callback;
      return { remove: vi.fn() };
    });
  });

  it("passes the authenticated owner and transport headers to native WHOOP sync", async () => {
    const RootLayout = await importRootLayout();
    const rendered = render(<RootLayout />);
    await waitFor(() => expect(mockUseWhoopBleSync).toHaveBeenCalled());
    expect(mockUseWhoopBleSync).toHaveBeenLastCalledWith(
      {
        userId: "user-1",
        token: "session-token",
        serverURL: "https://dofek.test",
        headers: expect.objectContaining({
          "x-app-version": expect.any(String),
          "x-assets-version": expect.any(String),
          "x-timezone": expect.any(String),
        }),
      },
      expect.objectContaining({
        configureUpload: (await import("../lib/whoop-upload-session")).configureWhoopUploads,
        flushUploads: (await import("../modules/whoop-ble")).flushUploads,
      }),
    );
    rendered.unmount();
  });

  it("forwards the Expo Router file-template route to hang telemetry when authenticated", async () => {
    mockSegments.value = ["activity", "[id]"];
    const RootLayout = await importRootLayout();
    const { recordHangTelemetryRoute } = await import("../modules/app-hang-telemetry");
    const rendered = render(<RootLayout />);

    await waitFor(() => expect(recordHangTelemetryRoute).toHaveBeenCalledWith("activity/[id]"));

    const callCount = vi.mocked(recordHangTelemetryRoute).mock.calls.length;
    mockSegments.value = ["activity", "[id]"];
    rendered.rerender(<RootLayout />);

    expect(vi.mocked(recordHangTelemetryRoute).mock.calls.length).toBe(callCount);
    rendered.unmount();
  });

  it("records the effective login route for signed-out sessions", async () => {
    mockAuthState.value = { ...mockAuthState.value, user: null, sessionToken: null };
    mockSegments.value = ["activity", "[id]"];
    const RootLayout = await importRootLayout();
    const { recordHangTelemetryRoute } = await import("../modules/app-hang-telemetry");
    const rendered = render(<RootLayout />);

    await waitFor(() => expect(recordHangTelemetryRoute).toHaveBeenCalledWith("login"));
    expect(recordHangTelemetryRoute).not.toHaveBeenCalledWith("activity/[id]");
    rendered.unmount();
  });

  it.each([true, false])(
    "does not start automatic WHOOP BLE sync on a simulator (__DEV__=%s)",
    async (isDev) => {
      vi.stubGlobal("__DEV__", isDev);
      deviceMock.isDevice = false;
      const RootLayout = await importRootLayout();
      const rendered = render(<RootLayout />);

      await waitFor(() => expect(mockInitBackgroundHealthKitSync).toHaveBeenCalledOnce());
      expect(mockUseWhoopBleSync).not.toHaveBeenCalled();
      // Unrelated startup remains active on the simulator.
      expect(mockUseBleHeartRateSync).toHaveBeenCalled();
      expect(mockCreateRefreshDiagnostics).toHaveBeenCalledOnce();
      rendered.unmount();
    },
  );

  it.each(["android", "web"] as const)(
    "starts automatic WHOOP BLE sync on %s even when the device reports an emulator",
    async (platformOS) => {
      deviceMock.isDevice = false;
      const RootLayout = await importRootLayout(platformOS);
      const rendered = render(<RootLayout />);

      await waitFor(() => expect(mockUseWhoopBleSync).toHaveBeenCalled());
      // Simulator-only suppression must not change Android/Web behavior.
      expect(mockUseBleHeartRateSync).toHaveBeenCalled();
      rendered.unmount();
    },
  );

  it("keeps WHOOP owned by its mounted hook when the auth cleanup nonce changes", async () => {
    const { useWhoopBleSync } =
      await vi.importActual<typeof import("../lib/useWhoopBleSync")>("../lib/useWhoopBleSync");
    mockUseWhoopBleSync.mockImplementation(useWhoopBleSync);
    const RootLayout = await importRootLayout();
    const rendered = render(<RootLayout />);
    await waitFor(() => expect(mockInitBackgroundWhoopBleSync).toHaveBeenCalledOnce());
    await waitFor(() => expect(mockInitBackgroundHealthKitSync).toHaveBeenCalledOnce());
    expect(mockManualSyncControllers).toHaveLength(1);
    const previousController = mockManualSyncControllers[0];
    const previousLifetime = mockInitBackgroundHealthKitSync.mock.calls[0]?.[3];
    expect(previousLifetime).toBeInstanceOf(AbortSignal);

    mockAuthState.value.accountSessionOwnerNonce = "22222222-2222-4222-8222-222222222222";
    await act(async () => rendered.rerender(<RootLayout />));

    expect(mockInitBackgroundHealthKitSync).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(mockManualSyncControllers.length).toBeGreaterThanOrEqual(2));
    expect(previousController?.dispose).toHaveBeenCalledOnce();
    expect(previousController?.retire).not.toHaveBeenCalled();
    expect(previousLifetime?.aborted).toBe(true);
    expect(mockTeardownBackgroundHealthKitSync).toHaveBeenCalledWith(previousController);
    expect(mockManualSyncControllers.every((controller) => controller.userId === "user-1")).toBe(
      true,
    );
    expect(mockInitBackgroundWhoopBleSync).toHaveBeenCalledOnce();
    expect(mockTeardownBackgroundWhoopBleSync).not.toHaveBeenCalled();
    rendered.unmount();
    expect(mockTeardownBackgroundWhoopBleSync).toHaveBeenCalledOnce();
    mockUseWhoopBleSync.mockReset();
  });

  it("retires only the previous account controller when auth changes users", async () => {
    const RootLayout = await importRootLayout();
    const rendered = render(<RootLayout />);
    await waitFor(() => expect(mockManualSyncControllers).toHaveLength(1));
    const previous = mockManualSyncControllers[0];

    mockAuthState.value = { ...mockAuthState.value, user: { id: "user-2" } };
    await act(async () => rendered.rerender(<RootLayout />));
    await waitFor(() => expect(mockManualSyncControllers.length).toBeGreaterThanOrEqual(2));

    expect(previous?.retire).toHaveBeenCalledOnce();
    expect(
      mockManualSyncControllers.slice(1).every((controller) => controller.userId === "user-2"),
    ).toBe(true);
    rendered.unmount();
  });

  it("binds the HealthKit client to its captured session so a replaced client's late call is superseded", async () => {
    const RootLayout = await importRootLayout();
    const rendered = render(<RootLayout />);
    await waitFor(() => expect(mockInitBackgroundHealthKitSync).toHaveBeenCalledOnce());
    const previousClient = mockInitBackgroundHealthKitSync.mock.calls[0]?.[0];
    const rejectionError = Object.assign(new Error("Unauthorized"), {
      data: { code: "UNAUTHORIZED", healthKitRejectionId: "550e8400-e29b-41d4-a716-446655440000" },
    });
    mockCreateClient.mock.results[0]?.value.healthKitSync.pushWorkouts.mutate.mockRejectedValue(
      rejectionError,
    );

    mockAuthState.value = {
      ...mockAuthState.value,
      user: { id: "user-2" },
      sessionToken: "session-token-2",
      accountSessionOwnerNonce: "22222222-2222-4222-8222-222222222222",
    };
    await act(async () => rendered.rerender(<RootLayout />));
    await waitFor(() => expect(mockInitBackgroundHealthKitSync).toHaveBeenCalledTimes(2));
    const currentClient = mockInitBackgroundHealthKitSync.mock.calls[1]?.[0];

    await expect(previousClient.healthKitSync.pushWorkouts.mutate({})).rejects.toBe(rejectionError);
    // The previous client passes its captured (now stale) identity; the
    // tracker, not _layout, decides it is superseded at dispatch.
    expect(mockHealthKitAuthRejectionTracker.wrap).toHaveBeenCalledWith(
      "pushWorkouts",
      expect.any(Function),
      expect.objectContaining({
        userId: "user-1",
        sessionToken: "session-token",
        sessionOwnerNonce: "11111111-1111-4111-8111-111111111111",
      }),
    );

    await currentClient.healthKitSync.pushWorkouts.mutate({});
    expect(mockHealthKitAuthRejectionTracker.wrap).toHaveBeenLastCalledWith(
      "pushWorkouts",
      expect.any(Function),
      expect.objectContaining({
        userId: "user-2",
        sessionToken: "session-token-2",
        sessionOwnerNonce: "22222222-2222-4222-8222-222222222222",
      }),
    );
    rendered.unmount();
  });

  it("dismisses splash and updates navigation while WHOOP restart cleanup is blocked", async () => {
    const RootLayout = await importRootLayout();
    const [store, native, sync, hook] = await Promise.all([
      import("expo-secure-store"),
      import("../modules/whoop-ble"),
      vi.importActual<typeof import("../lib/background-whoop-ble-sync")>(
        "../lib/background-whoop-ble-sync",
      ),
      vi.importActual<typeof import("../lib/useWhoopBleSync")>("../lib/useWhoopBleSync"),
    ]);
    await store.setItemAsync("dofek_whoop_cleanup_intent_v1", "interrupted-cleanup");
    let finishCleanup!: () => void;
    vi.mocked(native.disableUploads).mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishCleanup = resolve)),
    );
    mockUseWhoopBleSync.mockImplementation(hook.useWhoopBleSync);
    mockInitBackgroundWhoopBleSync.mockImplementationOnce(sync.initBackgroundWhoopBleSync);
    mockTeardownBackgroundWhoopBleSync.mockImplementationOnce(sync.teardownBackgroundWhoopBleSync);
    const rendered = render(<RootLayout />);
    try {
      await waitFor(() => expect(native.disableUploads).toHaveBeenCalledOnce());
      expect(native.configureUpload).not.toHaveBeenCalled();
      expect(rendered.getByTestId("app-navigation")).toBeTruthy();
      await waitFor(() => expect(mockHideAsync).toHaveBeenCalled());
      await waitFor(() => expect(mockInitBackgroundHealthKitSync).toHaveBeenCalledOnce());
      expect(mockMarkAppInteractive).toHaveBeenCalled();
      mockPathname.value = "/activities";
      rendered.rerender(<RootLayout />);
      await waitFor(() => expect(mockSetTelemetryRoute).toHaveBeenCalledWith("/activities"));
      expect(await store.getItemAsync("dofek_whoop_cleanup_intent_v1")).toBe("interrupted-cleanup");
    } finally {
      rendered.unmount();
      await act(async () => finishCleanup?.());
      mockUseWhoopBleSync.mockReset();
    }
  });

  it("owns diagnostics alongside the authenticated refresh listener and retires them on cleanup", async () => {
    const RootLayout = await importRootLayout();
    const rendered = render(<RootLayout />);
    await waitFor(() => expect(mockInitBackgroundAccelerometerSync).toHaveBeenCalled());
    expect(mockCreateRefreshDiagnostics).toHaveBeenCalledOnce();
    expect(mockAddRefreshListener).toHaveBeenCalledWith(
      expect.any(Function),
      mockReportRefreshDiagnostics,
    );
    rendered.unmount();
    expect(mockRefreshRemove).toHaveBeenCalledOnce();
    expect(mockRemoveRefreshDiagnostics).toHaveBeenCalledOnce();
  });

  it("does not start diagnostic replay for an unauthenticated session", async () => {
    mockAuthState.value = { ...mockAuthState.value, user: null, sessionToken: null };
    const RootLayout = await importRootLayout();
    const rendered = render(<RootLayout />);
    await waitFor(() => expect(mockMarkAppInteractive).toHaveBeenCalled());
    expect(mockCreateRefreshDiagnostics).not.toHaveBeenCalled();
    rendered.unmount();
  });

  it("registers query lifecycle once and removes it on root unmount", async () => {
    const RootLayout = await importRootLayout();
    const rendered = render(<RootLayout />);
    await waitFor(() => expect(mockMarkAppInteractive).toHaveBeenCalled());
    rendered.rerender(<RootLayout />);
    expect(mockRegisterQueryLifecycle).toHaveBeenCalledOnce();
    rendered.unmount();
    expect(mockCleanupQueryLifecycle).toHaveBeenCalledOnce();
  });

  it("keeps the native splash screen visible until the root layout can render", async () => {
    await importRootLayout();

    expect(mockPreventAutoHideAsync).toHaveBeenCalledOnce();
  });

  it("hides the native splash screen after auth state is resolved", async () => {
    const RootLayout = await importRootLayout();

    render(<RootLayout />);

    await waitFor(() => {
      expect(mockHideAsync).toHaveBeenCalledOnce();
      expect(mockStartStartupTelemetry).toHaveBeenCalledOnce();
      expect(mockFinishStartupPhase).toHaveBeenCalledWith("javascript", "ready");
      expect(mockStartStartupPhase).toHaveBeenCalledWith("splash-hide");
      expect(mockMarkAppInteractive).toHaveBeenCalledWith({
        serviceBootstrapExpected: true,
      });
      expect(mockSetTelemetryRoute).toHaveBeenCalledWith("/settings");
    });
  });

  it("uses the login route while the authenticated shell is unauthenticated", async () => {
    mockAuthState.value = {
      user: null,
      serverUrl: "https://dofek.test",
      isLoading: false,
      sessionToken: null,
      bootstrapError: null,
      logout: mockLogout,
      retryBootstrap: mockRetryBootstrap,
    };
    const RootLayout = await importRootLayout();

    render(<RootLayout />);

    await waitFor(() => {
      expect(mockSetTelemetryRoute).toHaveBeenCalledWith("/login");
    });
  });

  it("keeps the active pathname while auth is still restoring", async () => {
    mockAuthState.value = {
      user: null,
      serverUrl: "https://dofek.test",
      isLoading: true,
      sessionToken: null,
      bootstrapError: null,
      logout: mockLogout,
      retryBootstrap: mockRetryBootstrap,
    };
    const RootLayout = await importRootLayout();

    render(<RootLayout />);

    await waitFor(() => {
      expect(mockSetTelemetryRoute).toHaveBeenCalledWith("/settings");
    });
  });

  it("preserves pending collection alerts through auth and deferred sync bootstrap", async () => {
    let finishDeletionRestore: (value: null) => void = () => {};
    mockLoadStatusCapability.mockReturnValue(
      new Promise<null>((resolve) => {
        finishDeletionRestore = resolve;
      }),
    );
    mockAuthState.value = {
      ...mockAuthState.value,
      user: null,
      sessionToken: null,
      isLoading: true,
    };
    const RootLayout = await importRootLayout();
    const { recordHangTelemetryRoute } = await import("../modules/app-hang-telemetry");
    const rendered = render(<RootLayout />);

    expect(disableCollectionNotifications).not.toHaveBeenCalled();
    expect(enableCollectionNotifications).not.toHaveBeenCalled();

    mockAuthState.value = {
      ...mockAuthState.value,
      user: { id: "user-1" },
      sessionToken: "session-token",
      isLoading: false,
    };
    rendered.rerender(<RootLayout />);
    await waitFor(() => expect(recordHangTelemetryRoute).toHaveBeenCalledWith("bootstrap"));
    expect(mockSetTelemetryRoute).toHaveBeenCalledWith("/bootstrap");
    expect(disableCollectionNotifications).not.toHaveBeenCalled();
    expect(enableCollectionNotifications).not.toHaveBeenCalled();

    await act(async () => finishDeletionRestore(null));
    await waitFor(() => expect(enableCollectionNotifications).toHaveBeenCalledWith(true));
    expect(disableCollectionNotifications).not.toHaveBeenCalled();
  });

  it("disables collection alerts once auth confirms the saved session has ended", async () => {
    mockAuthState.value = {
      ...mockAuthState.value,
      user: null,
      sessionToken: null,
      isLoading: true,
    };
    const RootLayout = await importRootLayout();
    const rendered = render(<RootLayout />);
    expect(disableCollectionNotifications).not.toHaveBeenCalled();

    mockAuthState.value = { ...mockAuthState.value, isLoading: false };
    rendered.rerender(<RootLayout />);
    await waitFor(() => expect(disableCollectionNotifications).toHaveBeenCalledOnce());
    expect(enableCollectionNotifications).not.toHaveBeenCalled();
  });

  it("preserves native alerts when session restore fails instead of confirming sign-out", async () => {
    mockAuthState.value = {
      ...mockAuthState.value,
      user: null,
      sessionToken: null,
      bootstrapError: "Database unavailable",
    };
    const RootLayout = await importRootLayout();
    const rendered = render(<RootLayout />);

    expect(await rendered.findByText("Database unavailable")).toBeTruthy();
    expect(disableCollectionNotifications).not.toHaveBeenCalled();
    expect(enableCollectionNotifications).not.toHaveBeenCalled();
  });

  it("shows bootstrap failure instead of login when auth restore fails", async () => {
    mockAuthState.value = {
      user: null,
      serverUrl: "https://dofek.test",
      isLoading: false,
      sessionToken: null,
      bootstrapError: "Database unavailable",
      logout: mockLogout,
      retryBootstrap: mockRetryBootstrap,
    };
    mockSegments.value = ["settings"];
    const RootLayout = await importRootLayout();
    const { recordHangTelemetryRoute } = await import("../modules/app-hang-telemetry");

    const rendered = render(<RootLayout />);

    await waitFor(() => {
      expect(rendered.getByText("Database unavailable")).toBeTruthy();
      expect(recordHangTelemetryRoute).toHaveBeenCalledWith("login");
      expect(mockSetTelemetryRoute).toHaveBeenCalledWith("/login");
    });
    expect(recordHangTelemetryRoute).not.toHaveBeenCalledWith("settings");
  });

  it("lets users sign out from bootstrap failure", async () => {
    mockAuthState.value = {
      user: null,
      serverUrl: "https://dofek.test",
      isLoading: false,
      sessionToken: null,
      bootstrapError: "Database unavailable",
      logout: mockLogout,
      retryBootstrap: mockRetryBootstrap,
    };
    const RootLayout = await importRootLayout();

    const rendered = render(<RootLayout />);
    fireEvent.click(rendered.getByText("Sign out"));

    expect(mockLogout).toHaveBeenCalledOnce();
  });

  it("lets users retry bootstrap failure", async () => {
    mockAuthState.value = {
      user: null,
      serverUrl: "https://dofek.test",
      isLoading: false,
      sessionToken: null,
      bootstrapError: "Database unavailable",
      logout: mockLogout,
      retryBootstrap: mockRetryBootstrap,
    };
    const RootLayout = await importRootLayout();

    const rendered = render(<RootLayout />);
    fireEvent.click(rendered.getByText("Try again"));

    expect(mockRetryBootstrap).toHaveBeenCalledOnce();
  });

  it("shows the public deletion-status screen after a cold restart with a saved capability", async () => {
    mockAuthState.value = {
      user: null,
      serverUrl: "https://dofek.test",
      isLoading: false,
      sessionToken: null,
      bootstrapError: null,
      logout: mockLogout,
      retryBootstrap: mockRetryBootstrap,
    };
    mockLoadStatusCapability.mockResolvedValue({
      cleanupOwnerNonce: "11111111-1111-4111-8111-111111111111",
      requestId: "11111111-1111-4111-8111-111111111111",
      statusToken: "s".repeat(43),
    });
    mockPathname.value = "/";
    mockSegments.value = ["settings"];
    const RootLayout = await importRootLayout();
    const { recordHangTelemetryRoute } = await import("../modules/app-hang-telemetry");

    const rendered = render(<RootLayout />);

    expect(await rendered.findByText("Account deletion status")).toBeTruthy();
    expect(rendered.queryByText("Sign in")).toBeNull();
    await waitFor(() => expect(recordHangTelemetryRoute).toHaveBeenCalledWith("account-deletion"));
    expect(recordHangTelemetryRoute).not.toHaveBeenCalledWith("settings");
    expect(mockSetTelemetryRoute).toHaveBeenCalledWith("/account-deletion");
  });

  it("allows direct unauthenticated access to the public deletion-status route", async () => {
    mockAuthState.value = {
      user: null,
      serverUrl: "https://dofek.test",
      isLoading: false,
      sessionToken: null,
      bootstrapError: null,
      logout: mockLogout,
      retryBootstrap: mockRetryBootstrap,
    };
    mockPathname.value = "/account-deletion";
    mockSegments.value = ["settings"];
    const RootLayout = await importRootLayout();
    const { recordHangTelemetryRoute } = await import("../modules/app-hang-telemetry");

    const rendered = render(<RootLayout />);

    expect(await rendered.findByText("Account deletion status")).toBeTruthy();
    await waitFor(() => expect(recordHangTelemetryRoute).toHaveBeenCalledWith("account-deletion"));
    expect(recordHangTelemetryRoute).not.toHaveBeenCalledWith("settings");
    expect(mockSetTelemetryRoute).toHaveBeenCalledWith("/account-deletion");

    mockPathname.value = "/login";
    rendered.rerender(<RootLayout />);
    await waitFor(() => {
      expect(vi.mocked(recordHangTelemetryRoute).mock.calls.at(-1)).toEqual(["login"]);
      expect(mockSetTelemetryRoute.mock.calls.at(-1)).toEqual(["/login"]);
    });
  });

  it("does not expose sign-in while accepted deletion cleanup is still running", async () => {
    mockAuthState.value = {
      accountErasureCleanupInProgress: true,
      user: null,
      serverUrl: "https://dofek.test",
      isLoading: false,
      sessionToken: null,
      bootstrapError: null,
      logout: mockLogout,
      retryBootstrap: mockRetryBootstrap,
    };
    mockSegments.value = ["settings"];
    const RootLayout = await importRootLayout();
    const { recordHangTelemetryRoute } = await import("../modules/app-hang-telemetry");

    const rendered = render(<RootLayout />);

    expect(await rendered.findByText("Finishing account deletion cleanup…")).toBeTruthy();
    await waitFor(() => expect(recordHangTelemetryRoute).toHaveBeenCalledWith("account-deletion"));
    expect(recordHangTelemetryRoute).not.toHaveBeenCalledWith("settings");
    expect(mockSetTelemetryRoute).toHaveBeenCalledWith("/account-deletion");
    expect(rendered.queryByText("Sign in")).toBeNull();
    expect(mockInitBackgroundHealthKitSync).not.toHaveBeenCalled();
    expect(mockInitBackgroundAccelerometerSync).not.toHaveBeenCalled();
    expect(mockInitBackgroundWatchSync).not.toHaveBeenCalled();
    expect(mockUseWhoopBleSync).not.toHaveBeenCalled();
    expect(mockUseBleHeartRateSync).not.toHaveBeenCalled();
    expect(mockCreateRefreshDiagnostics).not.toHaveBeenCalled();
    expect(disableCollectionNotifications).toHaveBeenCalled();
    expect(enableCollectionNotifications).not.toHaveBeenCalled();
  });

  it("preserves native alerts while stale global erasure cleanup retains a replacement user", async () => {
    const replacementOwner = "22222222-2222-4222-8222-222222222222";
    mockAuthState.value = {
      accountErasureCleanupInProgress: true,
      accountSessionOwnerNonce: replacementOwner,
      isCurrentSessionOwner: (nonce) => nonce === replacementOwner,
      user: { id: "user-2" },
      serverUrl: "https://dofek.test",
      isLoading: false,
      sessionToken: "replacement-session",
      bootstrapError: null,
      logout: mockLogout,
      retryBootstrap: mockRetryBootstrap,
    };
    const RootLayout = await importRootLayout();
    const rendered = render(<RootLayout />);

    expect(await rendered.findByText("Finishing account deletion cleanup…")).toBeTruthy();
    expect(disableCollectionNotifications).not.toHaveBeenCalled();
    expect(enableCollectionNotifications).not.toHaveBeenCalled();
  });

  it("blocks a later authenticated account and all producers while cleanup is pending", async () => {
    mockLoadStatusCapability.mockResolvedValue({
      cleanupOwnerNonce: "11111111-1111-4111-8111-111111111111",
      localCleanupPending: true,
      requestId: "11111111-1111-4111-8111-111111111111",
      statusToken: "s".repeat(43),
    });
    const RootLayout = await importRootLayout();

    const rendered = render(<RootLayout />);

    expect(await rendered.findByText("Account deletion status")).toBeTruthy();
    expect(mockInitBackgroundHealthKitSync).not.toHaveBeenCalled();
    expect(mockInitBackgroundAccelerometerSync).not.toHaveBeenCalled();
    expect(mockInitBackgroundWatchSync).not.toHaveBeenCalled();
    expect(mockUseWhoopBleSync).not.toHaveBeenCalled();
    expect(mockUseBleHeartRateSync).not.toHaveBeenCalled();
    expect(mockCreateRefreshDiagnostics).not.toHaveBeenCalled();
  });

  it("keeps producers gated after a locked restore and retries cleanup state on foreground", async () => {
    mockLoadStatusCapability
      .mockRejectedValueOnce(new Error("User interaction is not allowed"))
      .mockResolvedValue({
        cleanupOwnerNonce: "11111111-1111-4111-8111-111111111111",
        localCleanupPending: true,
        requestId: "11111111-1111-4111-8111-111111111111",
        statusToken: "s".repeat(43),
      });
    const RootLayout = await importRootLayout();
    const rendered = render(<RootLayout />);

    await waitFor(() => expect(mockLoadStatusCapability).toHaveBeenCalledOnce());
    expect(mockInitBackgroundHealthKitSync).not.toHaveBeenCalled();
    expect(mockInitBackgroundAccelerometerSync).not.toHaveBeenCalled();
    rootAppStateCallback?.("active");

    expect(await rendered.findByText("Account deletion status")).toBeTruthy();
    expect(mockInitBackgroundHealthKitSync).not.toHaveBeenCalled();
    expect(mockInitBackgroundAccelerometerSync).not.toHaveBeenCalled();
    expect(mockInitBackgroundWatchSync).not.toHaveBeenCalled();
    expect(mockUseWhoopBleSync).not.toHaveBeenCalled();
    expect(mockUseBleHeartRateSync).not.toHaveBeenCalled();
    expect(mockCreateRefreshDiagnostics).not.toHaveBeenCalled();
  });

  it("does not let an old account cleanup gate or purge a later session generation", async () => {
    mockAuthState.value = {
      accountSessionOwnerNonce: "22222222-2222-4222-8222-222222222222",
      user: { id: "user-2" },
      serverUrl: "https://dofek.test",
      isLoading: false,
      sessionToken: "user-2-session",
      bootstrapError: null,
      logout: mockLogout,
      retryBootstrap: mockRetryBootstrap,
    };
    mockLoadStatusCapability.mockResolvedValue({
      cleanupOwnerNonce: "11111111-1111-4111-8111-111111111111",
      localCleanupPending: true,
      requestId: "11111111-1111-4111-8111-111111111111",
      statusToken: "s".repeat(43),
    });
    const RootLayout = await importRootLayout();

    const rendered = render(<RootLayout />);

    await waitFor(() => expect(mockLoadStatusCapability).toHaveBeenCalled());
    expect(rendered.queryByText("Account deletion status")).toBeNull();
    await waitFor(() => expect(mockInitBackgroundHealthKitSync).toHaveBeenCalled());
  });

  it("tears down background HealthKit sync on unmount", async () => {
    const RootLayout = await importRootLayout();

    const rendered = render(<RootLayout />);

    await waitFor(() => {
      expect(mockInitBackgroundHealthKitSync).toHaveBeenCalled();
    });

    rendered.unmount();

    await waitFor(() => {
      expect(mockTeardownBackgroundHealthKitSync).toHaveBeenCalled();
      expect(mockTeardownBackgroundAccelerometerSync).toHaveBeenCalled();
      expect(mockTeardownBackgroundWatchSync).toHaveBeenCalled();
      expect(mockRefreshRemove).toHaveBeenCalled();
    });
  });

  it("initializes authenticated background sync after interactions settle", async () => {
    const RootLayout = await importRootLayout();
    const { recordHangTelemetryPhase } = await import("../modules/app-hang-telemetry");

    render(<RootLayout />);

    await waitFor(() => {
      expect(mockInitBackgroundHealthKitSync).toHaveBeenCalledOnce();
      expect(mockInitBackgroundAccelerometerSync).toHaveBeenCalledOnce();
      expect(mockInitBackgroundWatchSync).toHaveBeenCalledOnce();
      expect(mockUseWhoopBleSync).toHaveBeenCalled();
      expect(mockUseBleHeartRateSync).toHaveBeenCalled();
      expect(mockStartStartupPhase).toHaveBeenCalledWith("service-bootstrap");
      expect(mockFinishStartupPhase).toHaveBeenCalledWith("service-bootstrap", "ready");
      // Startup functions are mocked here, so these markers can only come
      // from the actual service-bootstrap work in _layout itself.
      expect(recordHangTelemetryPhase).toHaveBeenCalledWith("service-bootstrap", "start");
      expect(recordHangTelemetryPhase).toHaveBeenCalledWith("service-bootstrap", "end");
      expect(recordHangTelemetryPhase).toHaveBeenCalledTimes(2);
    });
  });

  it("ends the service-bootstrap marker on cleanup without finishing the startup phase", async () => {
    let resolveHealthKitBootstrap: () => void = () => {};
    mockInitBackgroundHealthKitSync.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveHealthKitBootstrap = resolve;
      }),
    );
    const RootLayout = await importRootLayout();
    const { recordHangTelemetryPhase } = await import("../modules/app-hang-telemetry");
    const phaseMock = vi.mocked(recordHangTelemetryPhase);
    const serviceBootstrapEnds = () =>
      phaseMock.mock.calls.filter(
        ([phase, boundary]) => phase === "service-bootstrap" && boundary === "end",
      );

    const rendered = render(<RootLayout />);
    await waitFor(() => {
      expect(mockInitBackgroundHealthKitSync).toHaveBeenCalledOnce();
      expect(recordHangTelemetryPhase).toHaveBeenCalledWith("service-bootstrap", "start");
    });
    expect(serviceBootstrapEnds()).toHaveLength(0);
    expect(mockFinishStartupPhase).not.toHaveBeenCalledWith("service-bootstrap", expect.anything());

    rendered.unmount();

    expect(serviceBootstrapEnds()).toHaveLength(1);
    expect(mockFinishStartupPhase).not.toHaveBeenCalledWith("service-bootstrap", expect.anything());

    await act(async () => {
      resolveHealthKitBootstrap();
    });

    expect(serviceBootstrapEnds()).toHaveLength(1);
    expect(mockFinishStartupPhase).toHaveBeenCalledWith("service-bootstrap", "ready");
  });

  it("opens navigation and starts Bluetooth collection while server queries are offline", async () => {
    const RootLayout = await importRootLayout();
    const { onlineManager } = await import("@tanstack/react-query");
    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);

    try {
      const rendered = render(<RootLayout />);

      await waitFor(() => {
        expect(rendered.getByTestId("app-navigation")).toBeTruthy();
        expect(mockUseWhoopBleSync).toHaveBeenCalled();
        expect(mockUseBleHeartRateSync).toHaveBeenCalled();
      });
      expect(onlineManager.isOnline()).toBe(false);
      expect(disableCollectionNotifications).not.toHaveBeenCalled();
      rendered.unmount();
    } finally {
      onlineManager.setOnline(wasOnline);
    }
  });

  it("keeps collection running when background verification updates the same account's name", async () => {
    const RootLayout = await importRootLayout();
    const rendered = render(<RootLayout />);
    await waitFor(() => expect(mockInitBackgroundHealthKitSync).toHaveBeenCalledOnce());

    mockAuthState.value.user = { id: "user-1", name: "Updated User" };
    await act(async () => rendered.rerender(<RootLayout />));

    expect(mockTeardownBackgroundHealthKitSync).not.toHaveBeenCalled();
    expect(mockTeardownBackgroundWhoopBleSync).not.toHaveBeenCalled();
    expect(mockInitBackgroundHealthKitSync).toHaveBeenCalledOnce();
  });

  it("uses targeted invalidation after the canonical HealthKit sync completes", async () => {
    const RootLayout = await importRootLayout();

    render(<RootLayout />);

    await waitFor(() => {
      expect(mockInitBackgroundHealthKitSync).toHaveBeenCalledOnce();
    });
    const onSyncComplete = mockInitBackgroundHealthKitSync.mock.calls[0]?.[1];
    if (typeof onSyncComplete !== "function") {
      throw new Error("Expected a HealthKit sync completion callback");
    }

    await onSyncComplete();

    expect(mockInvalidateSyncedHealthData).toHaveBeenCalledOnce();
  });

  it("does not automatically request HealthKit permissions when new types need authorization", async () => {
    mockIsHealthKitAvailable.mockReturnValue(true);
    mockHasEverAuthorized.mockReturnValue(true);
    mockGetRequestStatus.mockResolvedValue("shouldRequest");

    const RootLayout = await importRootLayout();
    render(<RootLayout />);

    await waitFor(() => {
      expect(mockInitBackgroundHealthKitSync).toHaveBeenCalled();
    });

    expect(mockGetRequestStatus).not.toHaveBeenCalled();
    expect(mockRequestPermissions).not.toHaveBeenCalled();
  });

  it("does not automatically request HealthKit permissions when the local marker is unknown", async () => {
    mockIsHealthKitAvailable.mockReturnValue(true);
    mockHasEverAuthorized.mockReturnValue(false);
    mockGetRequestStatus.mockResolvedValue("shouldRequest");

    const RootLayout = await importRootLayout();
    render(<RootLayout />);

    await waitFor(() => {
      expect(mockInitBackgroundHealthKitSync).toHaveBeenCalled();
    });

    expect(mockGetRequestStatus).not.toHaveBeenCalled();
    expect(mockRequestPermissions).not.toHaveBeenCalled();
  });

  it("uses an unbatched link for the initial mobile dashboard query", async () => {
    const RootLayout = await importRootLayout();

    render(<RootLayout />);

    await waitFor(() => {
      expect(mockCreateClient).toHaveBeenCalledOnce();
    });

    expect(mockHttpBatchLink).toHaveBeenCalledTimes(2);
    expect(mockHttpLink).toHaveBeenCalledOnce();
    expect(mockSplitLink).toHaveBeenCalledTimes(2);

    const splitOptions = mockSplitLink.mock.calls[0]?.[0];
    if (typeof splitOptions !== "object" || splitOptions == null) {
      throw new Error("Expected split link options");
    }
    const condition = Reflect.get(splitOptions, "condition");
    if (typeof condition !== "function") {
      throw new Error("Expected split link condition");
    }

    expect(condition({ type: "query", path: "mobileDashboard.dashboard" })).toBe(true);
    expect(condition({ type: "query", path: "mobileDashboard.dashboardV2" })).toBe(true);
    expect(condition({ type: "query", path: "mobileDashboard.recovery" })).toBe(true);
    expect(condition({ type: "query", path: "mobileDashboard.trainingV2" })).toBe(true);
    expect(condition({ type: "query", path: "processing.status" })).toBe(false);
    expect(condition({ type: "mutation", path: "healthKitSync.recordSync" })).toBe(false);
    expect(Reflect.get(splitOptions, "false")).toEqual({
      type: "batch",
      options: expect.anything(),
    });
    const singleLink = Reflect.get(splitOptions, "true");
    expect(typeof singleLink).toBe("function");
    if (typeof singleLink !== "function") throw new Error("Expected individual link");
    expect(
      singleLink({})({
        op: {
          type: "query",
          path: "mobileDashboard.dashboardV2",
          context: {},
        },
        next: vi.fn(),
      }),
    ).toEqual({
      type: "single",
      options: expect.anything(),
    });
  });

  it("registers the Data Sources list and detail in the root stack with native headers", async () => {
    const RootLayout = await importRootLayout();
    const rendered = render(<RootLayout />);
    await waitFor(() => expect(rendered.getByTestId("app-navigation")).toBeTruthy());

    const screens = mockStackScreen.mock.calls.map(([props]) => props);
    const listScreen = screens.find((screen) => screen.name === "providers/index");
    const detailScreen = screens.find((screen) => screen.name === "providers/[id]");
    expect(listScreen?.options?.title).toBe("Data Sources");
    expect(listScreen?.options?.headerShown).not.toBe(false);
    expect(detailScreen?.options?.title).toBe("Provider Detail");
    expect(detailScreen?.options?.headerShown).not.toBe(false);
    rendered.unmount();
  });
});
