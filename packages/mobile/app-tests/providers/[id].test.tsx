// @vitest-environment jsdom

import { formatTableCellValue } from "@dofek/format/format";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  climbingClimbFixture,
  climbingLogEntryFixture,
} from "../../../server/src/repositories/climbing-test-helpers.ts";

const mockAlertFn = vi.fn();
const mockOpenBrowserAsync = vi.fn();
const mockGetRequestStatus = vi.fn().mockResolvedValue("unnecessary");
const mockHasEverAuthorized = vi.fn().mockReturnValue(true);
const mockRequestPermissions = vi.fn().mockResolvedValue(true);
const mockSyncHealthKit = vi.fn();
const mockManualSync = vi.hoisted(() => {
  const state: {
    status: "idle" | "running" | "paused" | "error" | "complete";
    message: string | null;
    completedStageCount: number;
    totalStageCount: number;
    error: string | null;
  } = {
    status: "idle",
    message: null,
    completedStageCount: 0,
    totalStageCount: 0,
    error: null,
  };
  let snapshot = state;
  const listeners = new Set<() => void>();
  return {
    state,
    getSnapshot: () => snapshot,
    setSnapshot: (next: typeof state) => {
      snapshot = next;
      for (const listener of listeners) listener();
    },
    controller: {
      userId: "user-1",
      start: vi.fn(),
      resume: vi.fn(),
      getSnapshot: vi.fn(() => snapshot),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      retire: vi.fn(),
    },
  };
});
const mockDatePickerSelections = vi.hoisted(() => ({
  From: new Date(2026, 5, 1, 12),
  To: new Date(2026, 5, 15, 12),
}));

vi.mock("@react-native-community/datetimepicker", () => ({
  default: ({
    accessibilityLabel,
    maximumDate,
    onChange,
    value,
  }: {
    accessibilityLabel: "From" | "To";
    maximumDate?: Date;
    onChange: (event: { type: "set" }, date: Date) => void;
    value: Date;
  }) =>
    React.createElement(
      "button",
      {
        type: "button",
        "aria-label": accessibilityLabel,
        "data-maximum-time": maximumDate?.getTime(),
        "data-value-time": value.getTime(),
        onClick: () => onChange({ type: "set" }, mockDatePickerSelections[accessibilityLabel]),
      },
      [
        value.getFullYear(),
        String(value.getMonth() + 1).padStart(2, "0"),
        String(value.getDate()).padStart(2, "0"),
      ].join("-"),
    ),
}));

vi.mock("react-native", () => ({
  AccessibilityInfo: {
    setAccessibilityFocus: vi.fn(),
  },
  findNodeHandle: vi.fn().mockReturnValue(1),
  AppState: {
    currentState: "active",
    addEventListener: () => ({ remove: vi.fn() }),
  },
  View: ({ children, ...props }: { children?: React.ReactNode } & Record<string, unknown>) => {
    const { style: _s, contentContainerStyle: _cs, activeOpacity: _ao, ...rest } = props;
    return React.createElement("div", rest, children);
  },
  Text: ({ children, ...props }: { children?: React.ReactNode } & Record<string, unknown>) => {
    const { style: _s, numberOfLines: _nl, ...rest } = props;
    return React.createElement("span", rest, children);
  },
  ScrollView: ({
    children,
    refreshControl,
    ...props
  }: { children?: React.ReactNode; refreshControl?: React.ReactNode } & Record<
    string,
    unknown
  >) => {
    const {
      style: _s,
      contentContainerStyle: _cs,
      showsHorizontalScrollIndicator: _sh,
      horizontal: _h,
      accessibilityLabel,
      accessibilityRole,
      ...rest
    } = props;
    return React.createElement(
      "div",
      { ...rest, "aria-label": accessibilityLabel, role: accessibilityRole },
      refreshControl,
      children,
    );
  },
  RefreshControl: ({ onRefresh }: { onRefresh?: () => void }) =>
    React.createElement("button", { type: "button", onClick: onRefresh }, "Pull to refresh"),
  TouchableOpacity: ({
    children,
    onPress,
    disabled,
    ...props
  }: {
    children?: React.ReactNode;
    onPress?: () => void;
    disabled?: boolean;
  } & Record<string, unknown>) => {
    const {
      accessibilityLabel,
      accessibilityRole,
      accessibilityState,
      style: _s,
      activeOpacity: _ao,
      ...rest
    } = props;
    const state =
      typeof accessibilityState === "object" && accessibilityState !== null
        ? accessibilityState
        : {};
    return React.createElement(
      "button",
      {
        type: "button",
        onClick: onPress,
        disabled,
        "aria-busy": "busy" in state ? state.busy : undefined,
        "aria-disabled": "disabled" in state ? state.disabled : undefined,
        "aria-expanded": "expanded" in state ? state.expanded : undefined,
        "aria-label": accessibilityLabel,
        "aria-selected": "selected" in state ? state.selected : undefined,
        role: accessibilityRole ?? "presentation",
        ...rest,
      },
      children,
    );
  },
  Pressable: ({
    children,
    onPress,
    disabled,
    ...props
  }: {
    children?: React.ReactNode;
    onPress?: () => void;
    disabled?: boolean;
  } & Record<string, unknown>) => {
    const { style: _s, ...rest } = props;
    return React.createElement(
      "button",
      { type: "button", onClick: onPress, disabled, ...rest },
      children,
    );
  },
  TextInput: ({
    placeholder,
    value,
    onChangeText,
    ...props
  }: {
    placeholder?: string;
    value?: string;
    onChangeText?: (text: string) => void;
  } & Record<string, unknown>) => {
    const {
      style: _s,
      placeholderTextColor: _pc,
      keyboardType: _kt,
      secureTextEntry: _se,
      autoCapitalize: _ac,
      autoCorrect: _acr,
      ...rest
    } = props;
    return React.createElement("input", {
      type: "text",
      placeholder,
      value: value ?? "",
      onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChangeText?.(e.target.value),
      ...rest,
    });
  },
  Modal: ({
    children,
    visible,
    ...props
  }: {
    children?: React.ReactNode;
    visible?: boolean;
  } & Record<string, unknown>) => {
    if (!visible) return null;
    const {
      animationType: _at,
      transparent: _t,
      presentationStyle: _ps,
      onRequestClose: _orc,
      onShow: _os,
      ...rest
    } = props;
    return React.createElement("div", { role: "dialog", ...rest }, children);
  },
  Image: ({
    source: _source,
    style: _style,
    accessibilityElementsHidden: _aeh,
    ...props
  }: Record<string, unknown>) => React.createElement("img", props),
  ActivityIndicator: () => React.createElement("span", null, "Loading..."),
  Alert: { alert: mockAlertFn },
  Linking: { openURL: vi.fn() },
  StyleSheet: {
    create: <T extends Record<string, unknown>>(s: T): T => s,
    hairlineWidth: 1,
  },
}));

const mockBack = vi.fn();
const mockDismissTo = vi.fn();
const mockPush = vi.fn();
const mockUseLocalSearchParams = vi.fn().mockReturnValue({ id: "wahoo" });

vi.mock("expo-router", () => ({
  useRouter: () => ({
    back: mockBack,
    dismissTo: mockDismissTo,
    push: mockPush,
  }),
  useLocalSearchParams: (...args: unknown[]) => mockUseLocalSearchParams(...args),
  useIsFocused: () => true,
}));

vi.mock("../../lib/health-kit-manual-sync-context", async () => {
  const React = await import("react");
  return {
    useHealthKitManualSync: () => ({
      controller: mockManualSync.controller,
      state: React.useSyncExternalStore(
        mockManualSync.controller.subscribe,
        mockManualSync.controller.getSnapshot,
        mockManualSync.controller.getSnapshot,
      ),
    }),
  };
});

vi.mock("expo-web-browser", () => ({
  openBrowserAsync: (...args: unknown[]) => mockOpenBrowserAsync(...args),
}));

vi.mock("../../theme", () => ({
  colors: {
    background: "#000",
    surface: "#1a1a1a",
    surfaceSecondary: "#2a2a2a",
    accent: "#0af",
    text: "#fff",
    textSecondary: "#999",
    textTertiary: "#666",
    danger: "#f00",
    positive: "#0f0",
    warning: "#ff0",
    teal: "#0ff",
    purple: "#a0f",
    blue: "#00f",
    green: "#0f0",
    orange: "#f80",
  },
  fonts: {
    mono: "monospace",
  },
  radius: {
    md: 8,
    lg: 12,
  },
  spacing: {
    xs: 4,
    sm: 8,
    md: 12,
  },
}));

vi.mock("../../lib/auth-context", () => ({
  useAuth: () => ({
    serverUrl: "https://test.example.com",
    sessionToken: "test-token",
  }),
}));

vi.mock("@dofek/format/format", () => ({
  formatDateYmd: (date?: Date) => {
    const resolvedDate = date ?? new Date(2026, 6, 29, 12);
    return [
      resolvedDate.getFullYear(),
      String(resolvedDate.getMonth() + 1).padStart(2, "0"),
      String(resolvedDate.getDate()).padStart(2, "0"),
    ].join("-");
  },
  formatDurationSeconds: (seconds: number) => `${seconds} seconds`,
  formatRelativeTime: (date: string) => `${date} ago`,
  formatTableCellValue: (value: unknown) => String(value),
  formatTime: (date: string) => date,
}));

const mockProvidersQuery = vi.fn();
const mockProviderStatsQuery = vi.fn();
const mockDataHealthQuery = vi.fn();
const mockAvailableDataTypesQuery = vi.fn();
const mockRecordsQuery = vi.fn();
const mockRecordDetailQuery = vi.fn(
  (
    ..._input: unknown[]
  ): {
    data: Record<string, unknown> | null | undefined;
    isLoading: boolean;
    error: Error | null;
  } => ({
    data: { id: "activity-123", name: "Morning Ride", notes: null, raw: { source: "wahoo" } },
    isLoading: false,
    error: null,
  }),
);
const mockRecordFilterOptionsQuery = vi.fn((..._input: unknown[]) => ({ data: {} }));
const mockLogsQuery = vi.fn();
const mockSyncMutateAsync = vi.fn();
const mockDisconnectMutateAsync = vi.fn();
const mockDeleteAllDataMutateAsync = vi.fn();
const mockDeletionStatusQuery = vi.fn().mockReturnValue({ data: undefined, error: null });
const mockInvalidateProviders = vi.fn();
const mockInvalidateProviderStats = vi.fn();
const mockInvalidateDataHealth = vi.fn();
const mockInvalidateAvailableDataTypes = vi.fn();
const mockInvalidateRecords = vi.fn();
const mockInvalidateRecordedDailyMetrics = vi.fn();
const mockInvalidateUpcomingWorkouts = vi.fn();
const mockInvalidateDetailLogs = vi.fn();
const mockInvalidateLogs = vi.fn();
const mockInvalidateSensorSnapshot = vi.fn();
const mockSyncStatusFetch = vi.fn();
const mockSettingsGetQuery = vi.fn().mockReturnValue({ data: null, isLoading: false });
const mockSettingsSetMutate = vi.fn();
const mockSettingsGetGetData = vi.fn();
const mockSettingsGetSetData = vi.fn();
const mockSettingsGetInvalidate = vi.fn();
const mockCaptureException = vi.fn();
const mockTokenConnect = vi.fn();
const mockUseRefresh = vi.fn((options: { invalidate?: () => Promise<void> } | undefined) => ({
  refreshing: false,
  onRefresh: vi.fn(() => options?.invalidate?.()),
}));
const mockUseDisplayWait = vi.fn();

vi.mock("../../lib/useRefresh", () => ({
  useRefresh: (options: { invalidate?: () => Promise<void> } | undefined) =>
    mockUseRefresh(options),
}));
vi.mock("../../lib/useDisplayWait", () => ({ useDisplayWait: mockUseDisplayWait }));

vi.mock("../../lib/trpc", () => ({
  trpc: {
    whoopBleSync: {
      sensorSnapshot: { useQuery: () => ({ data: undefined, error: null, isLoading: false }) },
    },
    processing: {
      status: { useQuery: (...args: unknown[]) => mockDataHealthQuery(...args) },
      dismiss: { useMutation: () => ({ mutate: vi.fn(), isPending: false, error: null }) },
    },
    sync: {
      providers: { useQuery: (...args: unknown[]) => mockProvidersQuery(...args) },
      providerStats: { useQuery: (...args: unknown[]) => mockProviderStatsQuery(...args) },
      triggerSync: {
        useMutation: () => ({ mutateAsync: mockSyncMutateAsync, isPending: false }),
      },
    },
    providerDetail: {
      availableDataTypes: {
        useQuery: (...args: unknown[]) => mockAvailableDataTypesQuery(...args),
      },
      records: { useQuery: (...args: unknown[]) => mockRecordsQuery(...args) },
      recordDetail: { useQuery: (...args: unknown[]) => mockRecordDetailQuery(...args) },
      recordFilterOptions: {
        useQuery: (...args: unknown[]) => mockRecordFilterOptionsQuery(...args),
      },
      logs: { useQuery: (...args: unknown[]) => mockLogsQuery(...args) },
      disconnect: {
        useMutation: () => ({ mutateAsync: mockDisconnectMutateAsync, isPending: false }),
      },
      deleteAllData: {
        useMutation: () => ({ mutateAsync: mockDeleteAllDataMutateAsync, isPending: false }),
      },
      deletionStatus: { useQuery: (...args: unknown[]) => mockDeletionStatusQuery(...args) },
    },
    settings: {
      get: { useQuery: (...args: unknown[]) => mockSettingsGetQuery(...args) },
      set: { useMutation: () => ({ mutate: mockSettingsSetMutate, isPending: false }) },
    },
    tokenAuth: {
      connect: { useMutation: () => ({ mutateAsync: mockTokenConnect }) },
    },
    useUtils: () => ({
      client: {
        healthKitSync: {
          recordSync: { mutate: vi.fn().mockResolvedValue({ recorded: true }) },
        },
      },
      invalidate: vi.fn(),
      whoopBleSync: { sensorSnapshot: { invalidate: mockInvalidateSensorSnapshot } },
      processing: {
        status: { invalidate: mockInvalidateDataHealth },
      },
      sync: {
        providers: { invalidate: mockInvalidateProviders },
        providerStats: { invalidate: mockInvalidateProviderStats },
        logs: { invalidate: mockInvalidateLogs },
        syncStatus: { fetch: mockSyncStatusFetch },
      },
      providerDetail: {
        availableDataTypes: { invalidate: mockInvalidateAvailableDataTypes },
        records: { invalidate: mockInvalidateRecords },
        logs: { invalidate: mockInvalidateDetailLogs },
      },
      dailyMetrics: { recorded: { invalidate: mockInvalidateRecordedDailyMetrics } },
      calendar: { upcomingWorkouts: { invalidate: mockInvalidateUpcomingWorkouts } },
      settings: {
        get: {
          getData: mockSettingsGetGetData,
          setData: mockSettingsGetSetData,
          invalidate: mockSettingsGetInvalidate,
        },
      },
    }),
  },
}));

vi.mock("../../lib/telemetry", () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
  captureDisplayWait: vi.fn(),
}));

vi.mock("../../modules/health-kit", async () => {
  const { createEmptyAnchoredQueryResult } = await import("../../modules/health-kit/test-helpers");
  return {
    completeAnchoredQuery: vi.fn().mockResolvedValue(true),
    getRequestStatus: (...args: unknown[]) => mockGetRequestStatus(...args),
    hasEverAuthorized: (...args: unknown[]) => mockHasEverAuthorized(...args),
    isAvailable: () => true,
    queryAnchoredSamples: vi.fn().mockResolvedValue(createEmptyAnchoredQueryResult()),
    queryDailyStatistics: vi.fn(),
    queryCategorySamples: vi.fn(),
    queryQuantitySamples: vi.fn(),
    querySleepSamples: vi.fn(),
    queryWorkoutRoutes: vi.fn(),
    queryRunningStepSamples: vi.fn().mockResolvedValue({ workouts: [], samples: [] }),
    queryRunningStepChanges: vi.fn().mockResolvedValue({
      hasMore: false,
      workouts: [],
      samples: [],
      deletedUUIDs: [],
      queryId: null,
    }),
    queryWorkouts: vi.fn(),
    requestPermissions: (...args: unknown[]) => mockRequestPermissions(...args),
  };
});

vi.mock("../../lib/health-kit-sync", () => ({
  syncHealthKitToServer: (...args: unknown[]) => mockSyncHealthKit(...args),
}));

const authorizedProvider = {
  id: "wahoo",
  name: "Wahoo",
  authType: "oauth",
  authorized: true,
  importOnly: false,
  lastSyncedAt: "2026-03-19T12:00:00Z",
  recentLogs: [],
  lastSuccessfulSyncAt: null,
  needsReauth: false,
};

const unauthorizedProvider = {
  id: "strava",
  name: "Strava",
  authType: "oauth",
  authorized: false,
  importOnly: false,
  lastSyncedAt: null,
  recentLogs: [],
  lastSuccessfulSyncAt: null,
  needsReauth: false,
};

const tokenProvider = {
  id: "wger",
  name: "Wger",
  authType: "token",
  tokenAuth: {
    kind: "access-token",
    label: "JWT refresh token",
    instructionsUrl: "https://wger.readthedocs.io/en/latest/api/api.html#jwt-tokens",
  },
  authorized: false,
  importOnly: false,
  lastSyncedAt: null,
  recentLogs: [],
  lastSuccessfulSyncAt: null,
  needsReauth: false,
};

const importOnlyProvider = {
  id: "strong-csv",
  name: "Strong",
  authType: "none",
  authorized: true,
  importOnly: true,
  lastSyncedAt: null,
  recentLogs: [],
  lastSuccessfulSyncAt: null,
  needsReauth: false,
};

const pushOnlyProvider = {
  id: "whoop_ble",
  name: "WHOOP BLE",
  authType: "push:mobile",
  authorized: true,
  importOnly: false,
  pushOnly: true,
  lastSyncedAt: null,
  recentLogs: [],
  lastSuccessfulSyncAt: null,
  needsReauth: false,
};

const appleHealthStats = {
  providerId: "apple_health",
  totalRecords: 0,
  activities: 0,
  metricStream: 0,
  dailyMetrics: 0,
  sleepSessions: 0,
  bodyMeasurements: 0,
  foodEntries: 0,
  nutritionDaily: 0,
  healthEvents: 0,
  clinicalRecords: 0,
  climbingLogEntries: 0,
};

function setupDefaultMocks() {
  mockProviderStatsQuery.mockReset();
  mockProvidersQuery.mockReturnValue({
    data: [authorizedProvider],
    error: null,
    isLoading: false,
  });
  mockProviderStatsQuery.mockReturnValue({ data: [], error: null, isLoading: false });
  mockAvailableDataTypesQuery.mockReset();
  mockDataHealthQuery.mockReturnValue({ data: null, isLoading: false, error: null });
  mockAvailableDataTypesQuery.mockReturnValue({
    data: ["activities"],
    isLoading: false,
    isError: false,
    error: null,
  });
  mockRecordsQuery.mockReset();
  mockRecordsQuery.mockReturnValue({
    data: { columns: ["id", "name"], filterColumns: [], rows: [] },
    isLoading: false,
  });
  mockLogsQuery.mockReset();
  mockLogsQuery.mockReturnValue({ data: [], isLoading: false });
}

describe("ProviderDetailScreen", () => {
  beforeEach(() => {
    Object.assign(mockManualSync.state, {
      status: "idle",
      message: null,
      completedStageCount: 0,
      totalStageCount: 0,
      error: null,
    });
    mockManualSync.setSnapshot(mockManualSync.state);
    mockManualSync.controller.start.mockReset();
    mockManualSync.controller.start.mockImplementation((range) =>
      mockSyncHealthKit({ syncRangeDays: range }),
    );
    mockManualSync.controller.resume.mockReset();
    mockRecordDetailQuery.mockReset();
    mockRecordDetailQuery.mockReturnValue({
      data: { id: "activity-123", name: "Morning Ride", notes: null, raw: { source: "wahoo" } },
      isLoading: false,
      error: null,
    });
    mockRecordFilterOptionsQuery.mockClear();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ code: "provider-handoff-code" }), { status: 200 }),
        ),
    );
    mockBack.mockReset();
    mockDismissTo.mockReset();
    mockPush.mockReset();
    mockUseLocalSearchParams.mockReturnValue({ id: "wahoo" });
    mockSyncMutateAsync.mockReset();
    mockTokenConnect.mockReset();
    mockDataHealthQuery.mockReset();
    mockDisconnectMutateAsync.mockReset();
    mockDeletionStatusQuery.mockClear();
    mockInvalidateProviders.mockReset();
    mockInvalidateProviderStats.mockReset();
    mockInvalidateDataHealth.mockReset();
    mockInvalidateAvailableDataTypes.mockReset();
    mockInvalidateRecords.mockReset();
    mockInvalidateRecordedDailyMetrics.mockReset();
    mockInvalidateUpcomingWorkouts.mockReset();
    mockInvalidateDetailLogs.mockReset();
    mockInvalidateLogs.mockReset();
    mockInvalidateSensorSnapshot.mockReset();
    mockSyncStatusFetch.mockReset();
    mockOpenBrowserAsync.mockReset();
    mockGetRequestStatus.mockReset();
    mockGetRequestStatus.mockResolvedValue("unnecessary");
    mockHasEverAuthorized.mockReset();
    mockHasEverAuthorized.mockReturnValue(true);
    mockRequestPermissions.mockReset();
    mockRequestPermissions.mockResolvedValue(true);
    mockSyncHealthKit.mockReset();
    mockDatePickerSelections.From = new Date(2026, 5, 1, 12);
    mockDatePickerSelections.To = new Date(2026, 5, 15, 12);
    mockCaptureException.mockReset();
    mockAlertFn.mockReset();
    mockUseRefresh.mockClear();
    mockUseDisplayWait.mockClear();
    setupDefaultMocks();
  });

  it("measures only paginated provider history and provider stats", async () => {
    const paginatedLogs = {
      data: undefined,
      isLoading: true,
      status: "pending",
      fetchStatus: "fetching",
      isPlaceholderData: false,
    };
    const auxiliaryLogs = {
      data: [],
      isLoading: false,
      status: "success",
      fetchStatus: "idle",
      isPlaceholderData: false,
    };
    mockLogsQuery.mockImplementation(({ limit }: { limit: number }) =>
      limit === 20 ? paginatedLogs : auxiliaryLogs,
    );
    const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
    render(<ProviderDetailScreen />);

    expect(mockUseDisplayWait).toHaveBeenCalledWith(
      "provider-stats",
      expect.objectContaining({ data: [], isLoading: false }),
      true,
    );
    expect(mockUseDisplayWait).toHaveBeenCalledWith("provider-history", paginatedLogs, false);
    expect(mockUseDisplayWait).not.toHaveBeenCalledWith("provider-history", auxiliaryLogs, true);
  });

  describe("Unknown provider", () => {
    it("renders a not-found state without loading provider details", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "does-not-exist" });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByText("Provider not found")).toBeTruthy();
      expect(
        screen.getByText("This provider is unavailable. Return to Data Sources to choose another."),
      ).toBeTruthy();
      expect(screen.queryByText("Does Not Exist")).toBeNull();
      expect(screen.queryByText("Sync History")).toBeNull();
      expect(screen.queryByText("Records")).toBeNull();
      expect(mockProviderStatsQuery).not.toHaveBeenCalled();
      expect(mockDataHealthQuery).not.toHaveBeenCalled();
      expect(mockAvailableDataTypesQuery).not.toHaveBeenCalled();
      expect(mockRecordsQuery).not.toHaveBeenCalled();
      expect(mockLogsQuery).not.toHaveBeenCalled();
      expect(mockDeletionStatusQuery).not.toHaveBeenCalled();
      expect(mockSyncMutateAsync).not.toHaveBeenCalled();
      expect(mockDisconnectMutateAsync).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Back to Data Sources" }));

      expect(mockDismissTo).toHaveBeenCalledWith("/providers");
    });

    it("shows the provider inventory error without loading provider details", async () => {
      mockProvidersQuery.mockReturnValue({
        data: undefined,
        isLoading: false,
        error: new Error("Provider inventory is temporarily unavailable"),
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByText("Could not load provider")).toBeTruthy();
      expect(screen.getByText("Provider inventory is temporarily unavailable")).toBeTruthy();
      expect(mockProviderStatsQuery).not.toHaveBeenCalled();
      expect(mockDataHealthQuery).not.toHaveBeenCalled();
      expect(mockAvailableDataTypesQuery).not.toHaveBeenCalled();
      expect(mockRecordsQuery).not.toHaveBeenCalled();
      expect(mockLogsQuery).not.toHaveBeenCalled();
      expect(mockDeletionStatusQuery).not.toHaveBeenCalled();
    });

    it("keeps cached provider details visible after an inventory refresh failure", async () => {
      mockProvidersQuery.mockReturnValue({
        data: [authorizedProvider],
        isLoading: false,
        error: new Error("Provider inventory refresh failed"),
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByText("Wahoo")).toBeTruthy();
      expect(screen.getByText("Provider inventory refresh failed")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Sync" })).toBeTruthy();
    });
  });

  describe("Sync history", () => {
    it("shows the last native Apple Health sync in the provider header", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      mockProvidersQuery.mockReturnValue({ data: [], isLoading: false });
      mockLogsQuery.mockReturnValue({
        data: [
          {
            id: "apple-health-sync-1",
            providerId: "apple_health",
            syncedAt: "2026-09-12T15:00:00Z",
            dataType: "sync",
            status: "success",
            recordCount: 42,
            durationMs: 1_250,
            errorMessage: null,
            authFailureReason: null,
          },
        ],
        isLoading: false,
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(mockLogsQuery).toHaveBeenCalledWith(
        {
          providerId: "apple_health",
          limit: 1,
          offset: 0,
          filters: { dataType: "sync" },
        },
        { enabled: true },
      );
      expect(screen.getByText("Last sync: 2026-09-12T15:00:00Z ago")).toBeTruthy();
    });

    it("shows an explicit error when Apple Health sync history fails", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      mockProvidersQuery.mockReturnValue({ data: [], isLoading: false });
      mockLogsQuery.mockReturnValue({
        data: undefined,
        isLoading: false,
        error: new Error("Apple Health history failed"),
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByText("Could not load Apple Health sync history")).toBeTruthy();
      expect(screen.getByText("Apple Health history failed")).toBeTruthy();
    });

    it("explains an expired provider authorization before exposing diagnostics", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "whoop" });
      mockProvidersQuery.mockReturnValue({
        data: [
          {
            ...authorizedProvider,
            id: "whoop",
            name: "WHOOP",
            authorized: false,
            needsReauth: true,
          },
        ],
        isLoading: false,
      });
      mockLogsQuery.mockReturnValue({
        data: [
          {
            id: "raw-log-123",
            syncedAt: "2026-07-24T12:00:00.000Z",
            dataType: "strength",
            status: "error",
            recordCount: null,
            durationMs: 1250,
            errorMessage: "OAuth token refresh returned invalid_grant",
            authFailureReason: "refresh_token_revoked",
          },
        ],
        isLoading: false,
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByText("Authorization expired")).toBeTruthy();
      expect(screen.getByText("Reconnect WHOOP to resume Strength data.")).toBeTruthy();
      expect(screen.queryByText("refresh_token_revoked")).toBeNull();
    });
  });

  describe("Actions", () => {
    it("shows shared running progress and prevents a duplicate manual sync", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      Object.assign(mockManualSync.state, {
        status: "running",
        message: "Uploading health records",
        completedStageCount: 2,
        totalStageCount: 5,
      });
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      await waitFor(() => expect(screen.getByRole("button", { name: "Sync" })).toBeTruthy());
      expect(screen.getByText(/Uploading health records/)).toBeTruthy();
      expect(screen.getByText(/2 of 5 stages complete/)).toBeTruthy();
      const action = screen.getByRole("button", { name: "Sync" });
      expect(action.getAttribute("disabled")).not.toBeNull();
      expect(action.getAttribute("aria-busy")).toBe("true");
    });

    it("resumes a paused sync without choosing a new window", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      Object.assign(mockManualSync.state, {
        status: "paused",
        message: "Unlock your phone to continue Apple Health sync",
      });
      mockManualSync.controller.resume.mockResolvedValue({ inserted: 0, errors: [] });
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      await act(async () => {
        render(<ProviderDetailScreen />);
        await Promise.resolve();
      });

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Resume" }));
        await mockManualSync.controller.resume.mock.results[0]?.value;
      });
      expect(mockManualSync.controller.resume).toHaveBeenCalledOnce();
      expect(mockManualSync.controller.start).not.toHaveBeenCalled();
      expect(screen.getByText(/Apple Health sync paused/)).toBeTruthy();
      expect(screen.getByText(/Unlock your phone to continue Apple Health sync/)).toBeTruthy();
    });

    it("shows a controller admission error instead of the previous paused message", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      Object.assign(mockManualSync.state, {
        status: "error",
        message: "Apple Health sync paused",
        error: "Another sync is active for this account. Resume it on your other device.",
      });
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      await act(async () => {
        render(<ProviderDetailScreen />);
        await Promise.resolve();
      });

      expect(
        screen.getByText(
          "Another sync is active for this account. Resume it on your other device.",
        ),
      ).toBeTruthy();
      expect(screen.queryByText("Apple Health sync paused")).toBeNull();
    });

    it("shows a controller partial-result error with the paused Resume action", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      mockManualSync.setSnapshot({
        ...mockManualSync.state,
        status: "paused",
        message: "Apple Health sync paused",
        error: "Route service unavailable",
      });
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      await act(async () => {
        render(<ProviderDetailScreen />);
        await Promise.resolve();
      });

      expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
      expect(screen.getByText(/Apple Health sync paused\s+Route service unavailable/)).toBeTruthy();
    });

    it.each(["paused", "complete", "error"] as const)(
      "shows a Full sync start rejection over the unchanged %s snapshot",
      async (status) => {
        mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
        mockManualSync.setSnapshot({
          ...mockManualSync.state,
          status,
          message: status === "paused" ? "Apple Health sync paused" : "Old controller message",
          error: status === "error" ? "Old controller error" : null,
        });
        mockManualSync.controller.start.mockRejectedValueOnce(
          new Error("Could not clear the saved Apple Health checkpoint"),
        );
        const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
        await act(async () => {
          render(<ProviderDetailScreen />);
          await Promise.resolve();
        });

        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Full sync" }));
          await mockManualSync.controller.start.mock.results[0]?.value.catch(() => undefined);
        });

        expect(
          screen.getByText(
            status === "paused"
              ? /Apple Health sync paused\s+Could not clear the saved Apple Health checkpoint/
              : "Could not clear the saved Apple Health checkpoint",
          ),
        ).toBeTruthy();
      },
    );

    it("shows a Full sync rejection over an unchanged locked pause", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      const startError = new Error("Could not clear the saved Apple Health checkpoint");
      mockManualSync.setSnapshot({
        ...mockManualSync.state,
        status: "paused",
        message: "Unlock your phone to continue Apple Health sync",
      });
      mockManualSync.controller.start.mockRejectedValueOnce(startError);
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      await act(async () => {
        render(<ProviderDetailScreen />);
        await Promise.resolve();
      });

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Full sync" }));
        await mockManualSync.controller.start.mock.results[0]?.value.catch(() => undefined);
      });

      expect(screen.getByText(/Could not clear the saved Apple Health checkpoint/)).toBeTruthy();
      expect(screen.getByText(/Unlock your phone to continue Apple Health sync/)).toBeTruthy();
      expect(mockCaptureException).toHaveBeenCalledWith(startError, {
        context: "healthkit-manual-sync",
      });
    });

    it("clears an action rejection after a newer shared sync completes", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      mockManualSync.setSnapshot({
        ...mockManualSync.state,
        status: "complete",
        message: "Old complete snapshot",
      });
      mockManualSync.controller.start.mockRejectedValueOnce(new Error("Checkpoint save failed"));
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      const rendered = render(<ProviderDetailScreen />);
      await waitFor(() => expect(screen.getByRole("button", { name: "Full sync" })).toBeTruthy());

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Full sync" }));
        await mockManualSync.controller.start.mock.results[0]?.value.catch(() => undefined);
      });
      expect(screen.getByText("Checkpoint save failed")).toBeTruthy();

      mockManualSync.setSnapshot({
        ...mockManualSync.getSnapshot(),
        status: "complete",
        message: "Apple Health sync complete",
        error: null,
      });
      await act(async () => {
        rendered.rerender(<ProviderDetailScreen />);
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(screen.queryByText("Checkpoint save failed")).toBeNull();
        expect(screen.getByText("Apple Health sync complete")).toBeTruthy();
      });
    });

    it("keeps the controller-confirmed locked pause when Resume rejects", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      const lockedError = Object.assign(
        new Error("HealthKit data is unavailable while the device is locked"),
        { code: "HEALTHKIT_DATABASE_INACCESSIBLE" },
      );
      mockManualSync.setSnapshot({
        ...mockManualSync.state,
        status: "paused",
        message: "Unlock your phone to continue Apple Health sync",
      });
      mockManualSync.controller.resume.mockRejectedValueOnce(lockedError);
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      await act(async () => {
        render(<ProviderDetailScreen />);
        await Promise.resolve();
      });

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Resume" }));
        await mockManualSync.controller.resume.mock.results[0]?.value.catch(() => undefined);
      });

      expect(screen.getByText(/Unlock your phone to continue Apple Health sync/)).toBeTruthy();
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it("shows an unrelated Resume rejection over an unchanged locked pause", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      const resumeError = new Error("Could not restore the saved Apple Health checkpoint");
      mockManualSync.setSnapshot({
        ...mockManualSync.state,
        status: "paused",
        message: "Unlock your phone to continue Apple Health sync",
      });
      mockManualSync.controller.resume.mockRejectedValueOnce(resumeError);
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      await act(async () => {
        render(<ProviderDetailScreen />);
        await Promise.resolve();
      });

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Resume" }));
        await mockManualSync.controller.resume.mock.results[0]?.value.catch(() => undefined);
      });

      expect(screen.getByText(/Could not restore the saved Apple Health checkpoint/)).toBeTruthy();
      expect(screen.getByText(/Unlock your phone to continue Apple Health sync/)).toBeTruthy();
      expect(mockCaptureException).toHaveBeenCalledWith(resumeError, {
        context: "healthkit-manual-sync",
      });
    });

    it("exposes provider actions by accessible role and name", async () => {
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByRole("button", { name: "Sync" }).getAttribute("aria-label")).toBe("Sync");
      expect(screen.getByRole("button", { name: "Full sync" }).getAttribute("aria-label")).toBe(
        "Full sync",
      );
    });

    it("renders Sync and Full sync actions for connected providers", async () => {
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByText("Sync")).toBeTruthy();
      expect(screen.getByText("Full sync")).toBeTruthy();
      expect(screen.queryByText("Sync Range")).toBeNull();
    });

    it("renders Connect action for disconnected providers", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "strava" });
      mockProvidersQuery.mockReturnValue({ data: [unauthorizedProvider], isLoading: false });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByText("Connect")).toBeTruthy();
      expect(screen.queryByText("Sync")).toBeNull();
      expect(screen.queryByText("Full sync")).toBeNull();
    });

    it("does not render actions for import-only providers", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "strong-csv" });
      mockProvidersQuery.mockReturnValue({ data: [importOnlyProvider], isLoading: false });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.queryByText("Connect")).toBeNull();
      expect(screen.queryByText("Sync")).toBeNull();
      expect(screen.queryByText("Full sync")).toBeNull();
    });

    it("does not render actions for push-only providers", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "whoop_ble" });
      mockProvidersQuery.mockReturnValue({ data: [pushOnlyProvider], isLoading: false });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByText("WHOOP BLE")).toBeTruthy();
      expect(screen.getByText(/background sensors/i)).toBeTruthy();
      expect(screen.queryByText("Connect")).toBeNull();
      expect(screen.queryByText("Reconnect")).toBeNull();
      expect(screen.queryByText("Sync")).toBeNull();
      expect(screen.queryByText("Full sync")).toBeNull();
    });

    it("renders re-authorize button when provider needs reauth", async () => {
      mockProvidersQuery.mockReturnValue({
        data: [{ ...authorizedProvider, needsReauth: true }],
        isLoading: false,
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getAllByText("Reconnect")).toHaveLength(2);
      expect(screen.getByRole("button", { name: "Reconnect Wahoo" })).toBeTruthy();
      expect(screen.getByText("Connection")).toBeTruthy();
      expect(screen.getByText("Disconnected")).toBeTruthy();
      expect(screen.getByText("Authorization")).toBeTruthy();
      expect(screen.getByText("Reconnect required")).toBeTruthy();
      expect(screen.queryByText("Sync")).toBeNull();
      expect(screen.queryByText("Full sync")).toBeNull();
    });

    it("renders Reconnect for providers whose expired tokens were deleted", async () => {
      mockProvidersQuery.mockReturnValue({
        data: [{ ...authorizedProvider, authorized: false, needsReauth: true }],
        isLoading: false,
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getAllByText("Reconnect")).toHaveLength(2);
      expect(screen.getByRole("button", { name: "Reconnect Wahoo" })).toBeTruthy();
      expect(screen.queryByText("Connect")).toBeNull();
      expect(screen.queryByText("Sync")).toBeNull();
      expect(screen.queryByText("Full sync")).toBeNull();
    });

    it("shows provider processing progress while read models update", async () => {
      mockDataHealthQuery.mockReturnValue({
        data: {
          overallStatus: "active",
          generatedAt: "2026-06-30T12:00:00Z",
          scope: { providerId: "wahoo", datasets: ["activity"] },
          operations: [],
          datasets: [
            {
              key: "activity",
              label: "Activities",
              currentStage: "cdc",
              progressPercentage: null,
              lastAdvancedAt: "2026-06-29T12:00:00Z",
              lastReadyAt: null,
              lastFailedAt: null,
              status: "active",
            },
          ],
        },
        isLoading: false,
        error: null,
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByText("Wahoo data status")).toBeTruthy();
      expect(screen.getByText("Syncing Wahoo")).toBeTruthy();
    });

    it("keeps ready provider dataset freshness visible", async () => {
      mockDataHealthQuery.mockReturnValue({
        data: {
          overallStatus: "ready",
          generatedAt: "2026-06-30T14:00:00Z",
          scope: { providerId: "wahoo", datasets: ["activity"] },
          operations: [],
          datasets: [
            {
              key: "activity",
              label: "Activities",
              status: "ready",
              currentStage: null,
              progressPercentage: 100,
              lastAdvancedAt: "2026-06-30T12:00:00Z",
              lastReadyAt: "2026-06-30T12:00:00Z",
            },
          ],
        },
        isLoading: false,
        error: null,
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByText("Last ready: 2026-06-30T12:00:00Z ago")).toBeTruthy();
    });

    it("triggers generic provider sync with sinceDays=7 when Sync is clicked", async () => {
      mockSyncMutateAsync.mockResolvedValue({ jobId: "job-1" });
      mockSyncStatusFetch.mockResolvedValue({
        status: "done",
        percentage: 100,
        providers: { wahoo: { status: "done", message: "Done" } },
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      fireEvent.click(screen.getByText("Sync"));

      await waitFor(() => {
        expect(mockSyncMutateAsync).toHaveBeenCalledWith({
          providerId: "wahoo",
          sinceDays: 7,
        });
      });
    });

    it("shows provider cooldown outcome without polling a fake job", async () => {
      mockSyncMutateAsync.mockResolvedValue({
        jobId: "job-skipped",
        jobIds: [],
        providerJobs: [],
        providerResults: [
          {
            providerId: "wahoo",
            status: "skippedCooldown",
            message: "Provider sync skipped: rate-limit cooldown active",
          },
        ],
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      fireEvent.click(screen.getByText("Sync"));

      await waitFor(() => {
        expect(screen.getByText("Provider sync skipped: rate-limit cooldown active")).toBeTruthy();
      });
      expect(mockSyncStatusFetch).not.toHaveBeenCalled();
    });

    it("keeps sync active and recovers from a transient server error", async () => {
      vi.useFakeTimers();
      try {
        mockSyncMutateAsync.mockResolvedValue({ jobId: "job-1" });
        mockSyncStatusFetch
          .mockRejectedValueOnce(
            new Error("Sync status is temporarily unavailable. Please try again."),
          )
          .mockResolvedValueOnce({
            status: "completed",
            percentage: 100,
            providers: { wahoo: { status: "done", message: "Done" } },
          });

        const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
        render(<ProviderDetailScreen />);
        fireEvent.click(screen.getByText("Sync"));
        await act(async () => Promise.resolve());

        expect(
          screen.getByText("Sync status is temporarily unavailable. Please try again."),
        ).toBeTruthy();
        expect(screen.getByRole("button", { name: "Sync" }).getAttribute("aria-busy")).toBe("true");

        await act(() => vi.advanceTimersByTimeAsync(1000));

        expect(screen.getByText("Sync complete")).toBeTruthy();
        expect(mockSyncStatusFetch).toHaveBeenCalledTimes(2);
        expect(mockInvalidateRecordedDailyMetrics).toHaveBeenCalledOnce();
        expect(mockInvalidateUpcomingWorkouts).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it("stops retrying sync status when unmounted during the retry delay", async () => {
      vi.useFakeTimers();
      try {
        mockSyncMutateAsync.mockResolvedValue({ jobId: "job-1" });
        mockSyncStatusFetch
          .mockRejectedValueOnce(
            new Error("Sync status is temporarily unavailable. Please try again."),
          )
          .mockResolvedValueOnce({
            status: "completed",
            percentage: 100,
            providers: { wahoo: { status: "done", message: "Done" } },
          });

        const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
        const rendered = render(<ProviderDetailScreen />);
        fireEvent.click(screen.getByText("Sync"));
        await act(async () => Promise.resolve());
        expect(mockSyncStatusFetch).toHaveBeenCalledTimes(1);

        rendered.unmount();
        await act(() => vi.advanceTimersByTimeAsync(1000));

        expect(mockSyncStatusFetch).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("triggers generic provider full sync when Full sync is clicked", async () => {
      mockSyncMutateAsync.mockResolvedValue({ jobId: "job-2" });
      mockSyncStatusFetch.mockResolvedValue({
        status: "done",
        percentage: 100,
        providers: { wahoo: { status: "done", message: "Done" } },
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      fireEvent.click(screen.getByText("Full sync"));

      await waitFor(() => {
        expect(mockSyncMutateAsync).toHaveBeenCalledWith({
          providerId: "wahoo",
          sinceDays: undefined,
        });
      });
    });

    it("opens browser auth when Connect is clicked for an oauth provider", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "strava" });
      mockProvidersQuery.mockReturnValue({ data: [unauthorizedProvider], isLoading: false });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      await waitFor(() => {
        expect(screen.getByText("Connect")).toBeTruthy();
      });

      fireEvent.click(screen.getByText("Connect"));

      await waitFor(() => {
        expect(mockOpenBrowserAsync).toHaveBeenCalledWith(
          "https://test.example.com/auth/provider/strava?code=provider-handoff-code",
        );
      });
    });

    it.each([null, "2026-10-20T10:00:00Z"])(
      "uses processed update evidence for push providers: %s",
      async (lastProcessedUpdateAt) => {
        vi.setSystemTime(new Date("2026-10-24T10:00:00Z"));
        mockUseLocalSearchParams.mockReturnValue({ id: "garmin" });
        mockProvidersQuery.mockReturnValue({
          data: [
            {
              ...unauthorizedProvider,
              id: "garmin",
              name: "Garmin",
              authorized: true,
              authType: "oauth",
              pushOnly: true,
              lastSyncedAt: "2026-10-24T09:00:00Z",
              lastSuccessfulSyncAt: "2026-10-24T09:00:00Z",
              lastProcessedUpdateAt,
            },
          ],
          isLoading: false,
        });
        const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
        render(<ProviderDetailScreen />);
        expect(screen.getByText("Updates automatically")).toBeTruthy();
        if (lastProcessedUpdateAt)
          expect(screen.getByText("Last update processed: 2026-10-20T10:00:00Z ago")).toBeTruthy();
        else expect(screen.queryByText(/^Last update processed:/)).toBeNull();
        expect(screen.queryByRole("button", { name: "Reconnect Garmin" })).toBeNull();
      },
    );

    it.each([false, true])(
      "opens Garmin OAuth for a push-only source, authorized=%s",
      async (authorized) => {
        mockUseLocalSearchParams.mockReturnValue({ id: "garmin" });
        mockProvidersQuery.mockReturnValue({
          data: [
            {
              ...unauthorizedProvider,
              id: "garmin",
              name: "Garmin",
              authorized,
              needsReauth: authorized,
              authType: "oauth",
              pushOnly: true,
              lastSyncedAt: "2026-10-20T10:00:00Z",
              recentLogs: [],
              lastSuccessfulSyncAt: "2026-10-20T10:00:00Z",
              lastProcessedUpdateAt: "2026-10-20T10:00:00Z",
            },
          ],
          isLoading: false,
        });
        const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
        render(<ProviderDetailScreen />);
        fireEvent.click(screen.getByRole("button", { name: authorized ? "Reconnect" : "Connect" }));
        await waitFor(() =>
          expect(mockOpenBrowserAsync).toHaveBeenCalledWith(
            "https://test.example.com/auth/provider/garmin?code=provider-handoff-code",
          ),
        );
        expect(
          screen.getByText("New data arrives automatically after you sync your Garmin device."),
        ).toBeTruthy();
        expect(screen.getByText(/^Last update processed:/)).toBeTruthy();
        expect(screen.queryByText("Full Sync")).toBeNull();
      },
    );

    it("presents and paginates automatic update history with accessible update labels", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "garmin" });
      mockProvidersQuery.mockReturnValue({
        data: [{ ...authorizedProvider, id: "garmin", name: "Garmin", pushOnly: true }],
        isLoading: false,
      });
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      const { rerender } = render(<ProviderDetailScreen />);
      expect(screen.getByText("Update history")).toBeTruthy();
      expect(screen.getByText("No updates processed yet.")).toBeTruthy();

      mockLogsQuery.mockReturnValue({
        data: Array.from({ length: 20 }, (_, index) => ({
          id: `update-${index}`,
          syncedAt: "2026-10-20T10:00:00Z",
          dataType: "activities",
          status: "success",
          recordCount: 1,
          durationMs: 100,
          errorMessage: null,
          authFailureReason: null,
        })),
        isLoading: false,
      });
      rerender(<ProviderDetailScreen />);
      expect(screen.getAllByText("Activities update processed")).toHaveLength(20);
      expect(screen.getByRole("button", { name: "Previous update history page" })).toHaveProperty(
        "disabled",
        true,
      );
      fireEvent.click(screen.getByRole("button", { name: "Next update history page" }));
      expect(mockLogsQuery).toHaveBeenLastCalledWith({
        providerId: "garmin",
        limit: 20,
        offset: 20,
      });
    });

    it.each(["token", "public-profile"])(
      "opens and submits the %s connection form",
      async (authType) => {
        mockUseLocalSearchParams.mockReturnValue({ id: "wger" });
        mockProvidersQuery.mockReturnValue({
          data: [
            {
              ...tokenProvider,
              authType,
              tokenAuth: {
                ...tokenProvider.tokenAuth,
                kind: authType === "public-profile" ? "public-profile" : "access-token",
              },
            },
          ],
          isLoading: false,
        });
        mockTokenConnect.mockResolvedValue({ success: true });
        const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
        render(<ProviderDetailScreen />);

        fireEvent.click(screen.getByText("Connect"));
        fireEvent.change(screen.getByPlaceholderText("JWT refresh token"), {
          target: { value: "personal-refresh" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Connect Wger" }));

        await waitFor(() => {
          expect(mockTokenConnect).toHaveBeenCalledWith({
            providerId: "wger",
            token: "personal-refresh",
          });
        });
      },
    );

    it("surfaces and reports missing personal-token metadata", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "wger" });
      mockProvidersQuery.mockReturnValue({
        data: [{ ...tokenProvider, tokenAuth: null }],
        isLoading: false,
      });
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      fireEvent.click(screen.getByText("Connect"));

      await waitFor(() => {
        expect(
          screen.getByText(
            "Wger personal-token authentication is unavailable. Refresh and try again.",
          ),
        ).toBeTruthy();
      });
      expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error), {
        context: "connect-provider-detail",
        providerId: "wger",
      });
      expect(mockCaptureException.mock.calls[0]?.[0]).toMatchObject({
        message: "Wger personal-token authentication is unavailable. Refresh and try again.",
      });
    });

    it("triggers Apple Health sync with syncRangeDays: 7 when Sync is clicked", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      mockProvidersQuery.mockReturnValue({ data: [authorizedProvider], isLoading: false });
      mockProviderStatsQuery.mockReturnValue({ data: [appleHealthStats], isLoading: false });
      mockSyncHealthKit.mockResolvedValue({ inserted: 12, errors: [] });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      await waitFor(() => {
        expect(screen.getByText("Sync")).toBeTruthy();
      });

      fireEvent.click(screen.getByText("Sync"));

      await waitFor(() => {
        expect(mockSyncHealthKit).toHaveBeenCalledWith(
          expect.objectContaining({ syncRangeDays: 7 }),
        );
      });
    });

    it("shows an actionable message without reporting when Apple Health becomes locked", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      mockProvidersQuery.mockReturnValue({ data: [authorizedProvider], isLoading: false });
      mockProviderStatsQuery.mockReturnValue({ data: [appleHealthStats], isLoading: false });
      Object.assign(mockManualSync.state, {
        status: "paused",
        message: "Unlock your phone to continue Apple Health sync",
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      await act(async () => {
        render(<ProviderDetailScreen />);
        await Promise.resolve();
      });

      expect(screen.getByText("Resume")).toBeTruthy();
      expect(screen.getByText(/Apple Health sync paused/)).toBeTruthy();
      expect(screen.getByText(/Unlock your phone to continue Apple Health sync/)).toBeTruthy();
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it("triggers Apple Health full sync with syncRangeDays: null when Full sync is clicked", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      mockProvidersQuery.mockReturnValue({ data: [authorizedProvider], isLoading: false });
      mockProviderStatsQuery.mockReturnValue({ data: [appleHealthStats], isLoading: false });
      mockSyncHealthKit.mockResolvedValue({ inserted: 12, errors: [] });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      await waitFor(() => {
        expect(screen.getByText("Full sync")).toBeTruthy();
      });

      fireEvent.click(screen.getByText("Full sync"));

      await waitFor(() => {
        expect(mockSyncHealthKit).toHaveBeenCalledWith(
          expect.objectContaining({ syncRangeDays: null }),
        );
      });
    });

    it("shows Connect for Apple Health when it was never authorized", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      mockProvidersQuery.mockReturnValue({ data: [authorizedProvider], isLoading: false });
      mockProviderStatsQuery.mockReturnValue({ data: [appleHealthStats], isLoading: false });
      mockHasEverAuthorized.mockReturnValue(false);
      mockGetRequestStatus.mockResolvedValue("shouldRequest");

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      await waitFor(() => {
        expect(screen.getByText("Connect")).toBeTruthy();
      });
      expect(screen.queryByText("Full sync")).toBeNull();
    });

    it("shows Sync for Apple Health when current HealthKit permissions are already authorized", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      mockProvidersQuery.mockReturnValue({ data: [authorizedProvider], isLoading: false });
      mockProviderStatsQuery.mockReturnValue({ data: [appleHealthStats], isLoading: false });
      mockHasEverAuthorized.mockReturnValue(false);
      mockGetRequestStatus.mockResolvedValue("unnecessary");

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      await waitFor(() => {
        expect(screen.getByText("Sync")).toBeTruthy();
      });
      expect(screen.getByText("Full sync")).toBeTruthy();
    });

    it.each([false, true])(
      "reviews permissions rather than syncing when a sync is active: %s",
      async (syncing) => {
        mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
        mockProvidersQuery.mockReturnValue({ data: [authorizedProvider], isLoading: false });
        mockProviderStatsQuery.mockReturnValue({ data: [appleHealthStats], isLoading: false });
        mockGetRequestStatus.mockResolvedValue("shouldRequest");
        const sync = Promise.withResolvers<{ inserted: number; errors: string[] }>();
        const permission = Promise.withResolvers<boolean>();
        mockSyncHealthKit.mockImplementation(() => sync.promise);
        mockManualSync.controller.start.mockImplementationOnce((range) => {
          const result = mockSyncHealthKit({ syncRangeDays: range });
          mockManualSync.setSnapshot({
            ...mockManualSync.state,
            status: "running",
            message: "Pushing 27 samples...",
          });
          return result.then((value) => {
            mockManualSync.setSnapshot({
              ...mockManualSync.state,
              status: "complete",
              message: "Apple Health sync complete",
            });
            return value;
          });
        });
        mockRequestPermissions.mockReturnValue(permission.promise);
        const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
        render(<ProviderDetailScreen />);
        const permissionButton = await screen.findByRole("button", {
          name: "Review Apple Health permissions",
        });
        const syncButton = screen.getByRole("button", { name: "Sync" });
        if (syncing) {
          fireEvent.click(syncButton);
          await waitFor(() => expect(mockSyncHealthKit).toHaveBeenCalledOnce());
        }

        expect(permissionButton).toHaveProperty("disabled", false);
        fireEvent.click(permissionButton);
        fireEvent.click(permissionButton);
        expect(mockRequestPermissions).toHaveBeenCalledOnce();
        expect(permissionButton).toHaveProperty("disabled", true);
        expect(mockSyncHealthKit).toHaveBeenCalledTimes(syncing ? 1 : 0);
        mockGetRequestStatus.mockResolvedValue("unnecessary");
        await act(async () => permission.resolve(true));
        await waitFor(() => {
          expect(
            screen.queryByRole("button", { name: "Review Apple Health permissions" }),
          ).toBeNull();
        });
        expect(syncButton).toHaveProperty("disabled", syncing);
        if (syncing) {
          expect(screen.getByText("Pushing 27 samples...")).toBeTruthy();
          await act(async () => sync.resolve({ inserted: 27, errors: [] }));
          await waitFor(() => expect(syncButton).toHaveProperty("disabled", false));
        }
      },
    );

    it("requests Apple Health permissions when Connect is clicked", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      mockProvidersQuery.mockReturnValue({ data: [authorizedProvider], isLoading: false });
      mockProviderStatsQuery.mockReturnValue({ data: [appleHealthStats], isLoading: false });
      mockHasEverAuthorized.mockReturnValue(false);
      mockGetRequestStatus.mockResolvedValue("shouldRequest");

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      await waitFor(() => {
        expect(screen.getByText("Connect")).toBeTruthy();
      });

      fireEvent.click(screen.getByText("Connect"));

      await waitFor(() => {
        expect(mockRequestPermissions).toHaveBeenCalled();
      });
    });

    it("shows denied Apple Health permissions separately from device unavailability", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "apple_health" });
      mockProvidersQuery.mockReturnValue({ data: [authorizedProvider], isLoading: false });
      mockProviderStatsQuery.mockReturnValue({ data: [appleHealthStats], isLoading: false });
      mockHasEverAuthorized.mockReturnValue(false);
      mockGetRequestStatus.mockResolvedValue("shouldRequest");
      mockRequestPermissions.mockResolvedValue(false);

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      await waitFor(() => {
        expect(screen.getByText("Connect")).toBeTruthy();
      });

      fireEvent.click(screen.getByText("Connect"));

      await waitFor(() => {
        expect(screen.getByText("Apple Health permissions were not granted")).toBeTruthy();
      });
    });
  });

  describe("Disconnect", () => {
    it("groups destructive actions in one danger zone with retained-data copy", async () => {
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getAllByText("Danger Zone")).toHaveLength(1);
      expect(screen.getByText("Disconnect Wahoo")).toBeTruthy();
      expect(
        screen.getByText(
          "Disconnecting Wahoo removes its saved authorization and stops future syncs. Data already imported into Dofek is kept.",
        ),
      ).toBeTruthy();
      expect(
        screen.getByText(
          "Permanently delete every Wahoo record from Dofek. This does not change whether Wahoo is connected.",
        ),
      ).toBeTruthy();
    });

    it("does not render disconnect button when provider is not authorized", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "strava" });
      mockProvidersQuery.mockReturnValue({ data: [unauthorizedProvider], isLoading: false });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.queryByText("Disconnect Strava")).toBeNull();
      expect(screen.getByText("Delete All Data")).toBeTruthy();
    });

    it("shows a provider-named confirmation with the safe action first", async () => {
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      fireEvent.click(screen.getByLabelText("Disconnect Wahoo"));

      expect(screen.getByText("Disconnect Wahoo?")).toBeTruthy();
      const actions = screen.getByLabelText("Cancel disconnect").parentElement;
      expect(actions?.firstElementChild).toBe(screen.getByLabelText("Cancel disconnect"));
      expect(screen.getByLabelText("Confirm disconnect Wahoo")).toBeTruthy();
    });

    it("disconnects once, invalidates provider state, and stays on the detail screen", async () => {
      mockDisconnectMutateAsync.mockResolvedValue({});

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      fireEvent.click(screen.getByLabelText("Disconnect Wahoo"));
      const confirm = screen.getByLabelText("Confirm disconnect Wahoo");
      fireEvent.click(confirm);
      fireEvent.click(confirm);

      await waitFor(() => {
        expect(mockDisconnectMutateAsync).toHaveBeenCalledWith({ providerId: "wahoo" });
        expect(mockDisconnectMutateAsync).toHaveBeenCalledTimes(1);
        expect(mockInvalidateProviders).toHaveBeenCalled();
        expect(mockInvalidateProviderStats).toHaveBeenCalled();
        expect(mockBack).not.toHaveBeenCalled();
      });
    });

    it("shows the exact server disconnect error in the confirmation", async () => {
      mockDisconnectMutateAsync.mockRejectedValue(
        new Error("This provider is not connected to your account."),
      );

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      fireEvent.click(screen.getByLabelText("Disconnect Wahoo"));
      fireEvent.click(screen.getByLabelText("Confirm disconnect Wahoo"));

      await waitFor(() => {
        expect(screen.getByText("This provider is not connected to your account.")).toBeTruthy();
        expect(mockCaptureException).toHaveBeenCalled();
      });
    });

    it("scopes pull-to-refresh to provider detail and provider metadata queries", async () => {
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      const refreshOptions = mockUseRefresh.mock.calls.at(-1)?.[0];
      await refreshOptions?.invalidate?.();

      expect(mockInvalidateRecords).toHaveBeenCalledWith({ providerId: "wahoo" });
      expect(mockInvalidateAvailableDataTypes).toHaveBeenCalledWith({ providerId: "wahoo" });
      expect(mockInvalidateDetailLogs).toHaveBeenCalledWith({ providerId: "wahoo" });
      expect(mockInvalidateProviders).toHaveBeenCalled();
      expect(mockInvalidateProviderStats).toHaveBeenCalled();
      expect(mockInvalidateDataHealth).toHaveBeenCalled();
    });
  });

  describe("Delete all data", () => {
    it("requires typing DELETE before deleting provider records", async () => {
      mockDeleteAllDataMutateAsync.mockResolvedValue({
        success: true,
        operationId: "30000000-0000-4000-8000-000000000001",
      });
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      fireEvent.click(screen.getByText("Delete All Data"));
      const confirmButton = screen.getByText("Permanently Delete Data").closest("button");
      if (!confirmButton) throw new Error("Delete confirmation button not found");
      expect(confirmButton).toHaveProperty("disabled", true);

      fireEvent.change(screen.getByPlaceholderText("DELETE"), { target: { value: "DELETE" } });
      fireEvent.click(confirmButton);

      await waitFor(() => {
        expect(mockDeleteAllDataMutateAsync).toHaveBeenCalledWith({
          providerId: "wahoo",
          confirmation: "DELETE",
        });
      });
    });
  });

  describe("Activity records", () => {
    it("shows cached log-only records with server columns and fetches their full graph", async () => {
      mockProviderStatsQuery.mockReturnValue({ data: undefined, isLoading: false, error: null });
      mockAvailableDataTypesQuery.mockReturnValue({
        data: ["climbingLogEntries"],
        isLoading: false,
        isError: true,
        error: new Error("Availability refresh failed"),
      });
      const log = climbingLogEntryFixture({
        climb: climbingClimbFixture(),
        climbId: climbingClimbFixture().id,
      });
      mockRecordDetailQuery.mockReturnValue({ data: log, isLoading: false, error: null });
      mockRecordsQuery.mockReturnValue({
        data: {
          rows: [
            {
              id: log.id,
              name: "Corner",
              recorded_at: "2026-11-10 01:48:51.544+00",
              climbed_on: null,
              result: "Pitch completed",
              discipline: null,
            },
          ],
          columns: ["name", "recorded_at", "climbed_on", "result", "discipline"],
          filterColumns: ["name"],
        },
        isLoading: false,
        isError: true,
        error: new Error("Records refresh failed"),
      });
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);
      expect(screen.getByText("Corner")).toBeTruthy();
      expect(screen.getByText("Recorded At")).toBeTruthy();
      expect(screen.getByText(formatTableCellValue("2026-11-10 01:48:51.544+00"))).toBeTruthy();
      expect(screen.getByText("Pitch completed")).toBeTruthy();
      expect(screen.getByText("Availability refresh failed")).toBeTruthy();
      expect(screen.getByText("Records refresh failed")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Open record Corner" }));
      expect(mockRecordDetailQuery).toHaveBeenCalledWith({
        providerId: "wahoo",
        dataType: "climbingLogEntries",
        recordId: log.id,
        responseVersion: 4,
      });
      expect(screen.getByRole("dialog").textContent).toContain("Grades");
      expect(mockRecordFilterOptionsQuery).toHaveBeenCalledWith({
        providerId: "wahoo",
        dataType: "climbingLogEntries",
      });
      fireEvent.click(screen.getByRole("button", { name: "Close record detail" }));
      fireEvent.change(screen.getByPlaceholderText("Filter Name"), { target: { value: "Ridge" } });
      await waitFor(() =>
        expect(mockRecordsQuery).toHaveBeenCalledWith(
          expect.objectContaining({
            providerId: "wahoo",
            dataType: "climbingLogEntries",
            filters: { name: "Ridge" },
          }),
        ),
      );
    });
    it("exposes the active record type as a selected tab", async () => {
      mockAvailableDataTypesQuery.mockReturnValue({
        data: ["activities", "sleepSessions"],
        isLoading: false,
        isError: false,
        error: null,
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByRole("tablist", { name: "Record types" })).toBeTruthy();
      expect(screen.getByRole("tab", { name: "Activities" }).getAttribute("aria-selected")).toBe(
        "true",
      );
      expect(screen.getByRole("tab", { name: "Sleep" }).getAttribute("aria-selected")).toBe(
        "false",
      );
    });

    it("shows provider statistics failures while retaining known provider details", async () => {
      mockProviderStatsQuery.mockReturnValue({
        data: undefined,
        error: new Error("Provider statistics are temporarily unavailable"),
        isLoading: false,
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByText("Wahoo")).toBeTruthy();
      expect(screen.getByText("Provider statistics are temporarily unavailable")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Sync" })).toBeTruthy();
    });

    it("exposes record detail disclosure state", async () => {
      mockRecordsQuery.mockReturnValue({
        data: {
          columns: ["id", "name"],
          filterColumns: [],
          rows: [
            {
              id: "activity-123",
              name: "Morning Ride",
              notes: null,
              raw: { source: "wahoo" },
            },
          ],
        },
        isLoading: false,
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      fireEvent.click(screen.getByRole("button", { name: "Open record Morning Ride" }));

      expect(
        screen.getByRole("button", { name: "Show empty fields" }).getAttribute("aria-expanded"),
      ).toBe("false");
      expect(
        screen
          .getByRole("button", { name: "Hide raw provider data" })
          .getAttribute("aria-expanded"),
      ).toBe("true");
    });

    it("shows canonical activity records while aggregate provider stats are catching up", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "kaya-export" });
      mockProvidersQuery.mockReturnValue({
        data: [{ ...importOnlyProvider, id: "kaya-export", name: "Kaya" }],
        isLoading: false,
      });
      mockProviderStatsQuery.mockReturnValue({ data: [], isLoading: false });
      mockRecordsQuery.mockReturnValue({
        data: {
          columns: ["id", "name"],
          filterColumns: [],
          rows: [{ id: "activity-123", name: "Kaya climbing" }],
        },
        isLoading: false,
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByText("Kaya climbing")).toBeTruthy();
      expect(screen.queryByText("No records yet for this provider.")).toBeNull();
    });

    it("shows the record availability query error", async () => {
      mockAvailableDataTypesQuery.mockReturnValue({
        data: undefined,
        isLoading: false,
        isError: true,
        error: new Error("Record availability is temporarily unavailable"),
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByText("Record availability is temporarily unavailable")).toBeTruthy();
    });

    it("navigates from the record modal to the activity detail screen", async () => {
      mockProviderStatsQuery.mockReturnValue({
        data: [{ ...appleHealthStats, providerId: "wahoo", totalRecords: 1, activities: 1 }],
        isLoading: false,
      });
      mockRecordsQuery.mockReturnValue({
        data: {
          columns: ["id", "name"],
          filterColumns: [],
          rows: [{ id: "activity-123", name: "Morning Ride" }],
        },
        isLoading: false,
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      fireEvent.click(screen.getByText("Morning Ride"));
      fireEvent.click(screen.getByText("Open activity"));

      expect(mockPush).toHaveBeenCalledWith("/activity/activity-123");
    });
  });

  describe("WhoopWearLocationPicker", () => {
    const whoopProvider = {
      id: "whoop",
      name: "WHOOP",
      authType: "oauth",
      authorized: true,
      importOnly: false,
      lastSyncedAt: "2026-03-19T12:00:00Z",
      recentLogs: [],
      lastSuccessfulSyncAt: null,
      needsReauth: false,
    };

    beforeEach(() => {
      mockUseLocalSearchParams.mockReturnValue({ id: "whoop" });
      mockProvidersQuery.mockReturnValue({ data: [whoopProvider], isLoading: false });
      mockProviderStatsQuery.mockReturnValue({ data: [], isLoading: false });
      mockRecordsQuery.mockReturnValue({
        data: { columns: ["id", "name"], filterColumns: [], rows: [] },
        isLoading: false,
      });
      mockLogsQuery.mockReturnValue({ data: [], isLoading: false });
      mockSettingsGetQuery.mockReturnValue({ data: null, isLoading: false });
      mockSettingsSetMutate.mockReset();
      mockSettingsGetGetData.mockReset();
      mockSettingsGetSetData.mockReset();
      mockSettingsGetInvalidate.mockReset();
      mockCaptureException.mockReset();
    });

    it("gives WHOOP one exact range and one sync action", async () => {
      mockSyncMutateAsync.mockResolvedValue({
        providerResults: [
          {
            providerId: "whoop",
            status: "skippedCooldown",
            message: "WHOOP sync is already current",
          },
        ],
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByRole("button", { name: "From" })).toBeTruthy();
      const toDatePicker = screen.getByRole("button", { name: "To" });
      expect(toDatePicker.getAttribute("data-maximum-time")).toBe(
        toDatePicker.getAttribute("data-value-time"),
      );
      expect(screen.getAllByRole("button", { name: "Sync" })).toHaveLength(1);
      expect(screen.queryByText("Full sync")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "From" }));
      fireEvent.click(screen.getByRole("button", { name: "To" }));
      fireEvent.click(screen.getByRole("button", { name: "Sync" }));

      await waitFor(() => {
        expect(mockSyncMutateAsync).toHaveBeenCalledWith({
          providerId: "whoop",
          sinceDate: "2026-06-01",
          untilDate: "2026-06-15",
        });
      });
    });

    it("does not start a WHOOP sync when its selected range is inverted", async () => {
      mockDatePickerSelections.From = new Date(2026, 5, 18, 12);
      mockDatePickerSelections.To = new Date(2026, 5, 17, 12);

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      fireEvent.click(screen.getByRole("button", { name: "From" }));
      fireEvent.click(screen.getByRole("button", { name: "To" }));
      fireEvent.click(screen.getByRole("button", { name: "Sync" }));

      expect(screen.getByText('"From" date must be on or before "To" date')).toBeTruthy();
      expect(mockSyncMutateAsync).not.toHaveBeenCalled();

      mockDatePickerSelections.To = new Date(2026, 5, 19, 12);
      fireEvent.click(screen.getByRole("button", { name: "To" }));

      expect(screen.queryByText('"From" date must be on or before "To" date')).toBeNull();
    });

    it("refreshes the WHOOP sensor snapshot on pull-to-refresh", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "whoop_ble" });
      mockProvidersQuery.mockReturnValue({ data: [pushOnlyProvider], isLoading: false });
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      fireEvent.click(screen.getByRole("button", { name: "Pull to refresh" }));

      await waitFor(() => expect(mockInvalidateSensorSnapshot).toHaveBeenCalledOnce());
      expect(mockUseRefresh.mock.results.at(-1)?.value.onRefresh).toHaveBeenCalledOnce();
    });

    it("renders wear location picker when providerId is whoop", async () => {
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByText("Wear Location")).toBeTruthy();
      expect(
        screen.getByText("Where do you wear your WHOOP? This helps us interpret your sensor data."),
      ).toBeTruthy();
    });

    it("renders all five wear location options", async () => {
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.getByText("Wrist")).toBeTruthy();
      expect(screen.getByText("Bicep / Upper Arm")).toBeTruthy();
      expect(screen.getByText("Chest / Torso")).toBeTruthy();
      expect(screen.getByText("Waist / Waistband")).toBeTruthy();
      expect(screen.getByText("Lower Leg / Calf")).toBeTruthy();
    });

    it("includes placement details in wear location accessible names", async () => {
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(
        screen.getByRole("button", {
          name: "Wrist, Standard wrist band, ~1 inch above the wrist bone",
        }),
      ).toBeTruthy();
    });

    it("does not render wear location picker for non-whoop providers", async () => {
      mockUseLocalSearchParams.mockReturnValue({ id: "wahoo" });
      mockProvidersQuery.mockReturnValue({ data: [authorizedProvider], isLoading: false });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(screen.queryByText("Wear Location")).toBeNull();
    });

    it("calls the settings mutation when a location is clicked", async () => {
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      fireEvent.click(screen.getByText("Bicep / Upper Arm"));

      expect(mockSettingsSetMutate).toHaveBeenCalledWith(
        { key: "whoop.wearLocation", value: "bicep" },
        expect.objectContaining({
          onError: expect.any(Function),
          onSettled: expect.any(Function),
        }),
      );
    });

    it("optimistically updates the cache when a location is clicked", async () => {
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      fireEvent.click(screen.getByText("Chest / Torso"));

      expect(mockSettingsGetSetData).toHaveBeenCalledWith(
        { key: "whoop.wearLocation" },
        { key: "whoop.wearLocation", value: "chest" },
      );
    });

    it("restores the exact cached location and displays the server error when a write fails", async () => {
      const previousSetting = { key: "whoop.wearLocation", value: "bicep" };
      mockSettingsGetQuery.mockReturnValue({
        data: previousSetting,
        error: null,
        isLoading: false,
      });
      mockSettingsGetGetData.mockReturnValue(previousSetting);
      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      fireEvent.click(screen.getByText("Chest / Torso"));
      const options = mockSettingsSetMutate.mock.calls[0]?.[1];
      const writeError = new Error("Wear location was not saved.");
      act(() => options.onError(writeError));
      act(() => options.onSettled());

      expect(mockSettingsGetSetData).toHaveBeenLastCalledWith(
        { key: "whoop.wearLocation" },
        previousSetting,
      );
      expect(mockSettingsGetInvalidate).toHaveBeenCalledWith({ key: "whoop.wearLocation" });
      expect(screen.getByText(writeError.message)).toBeTruthy();
      expect(mockCaptureException).toHaveBeenCalledWith(writeError, {
        context: "whoop-wear-location-write",
      });
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
    });

    it("keeps cached location visible and displays an exact background read error", async () => {
      const readError = new Error("Wear location could not be loaded.");
      mockSettingsGetQuery.mockReturnValue({
        data: { key: "whoop.wearLocation", value: "bicep" },
        error: readError,
        isLoading: false,
      });

      const { default: ProviderDetailScreen } = await import("../../app/providers/[id]");
      render(<ProviderDetailScreen />);

      expect(
        screen
          .getByRole("button", {
            name: "Bicep / Upper Arm, Bicep band, arm sleeve, or impact sleeve",
          })
          .getAttribute("aria-selected"),
      ).toBe("true");
      expect(screen.getByText(readError.message)).toBeTruthy();
      await waitFor(() =>
        expect(mockCaptureException).toHaveBeenCalledWith(readError, {
          context: "whoop-wear-location-read",
        }),
      );
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
    });
  });
});
