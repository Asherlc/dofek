// @vitest-environment jsdom

import { formatDateYmd } from "@dofek/format/format";
import type { UnitSystem } from "@dofek/format/units";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { render as baseRender, fireEvent, screen, waitFor } from "@testing-library/react";
import { getQueryKey } from "@trpc/react-query";
import { healthStatusMetricSchema } from "dofek-server/mobile-dashboard-contracts";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { overviewEvidenceFixture } from "../../app-fixtures/(tabs)/overview-evidence";
import {
  readyStrengthFinding,
  sleepDurationFinding,
} from "../../components/insights-findings-fixture";

const mockRouterPush = vi.fn();
let capturedFocusEffect: (() => void) | undefined;
let mockScreenFocused = true;
const mockDashboardRefetch = vi.fn(() => Promise.resolve());
const mockFindingsRefetch = vi.fn(() => Promise.resolve());
const mockDashboardUseQuery = vi.fn();
const mockDashboardV2UseQuery = vi.fn();
const mockDataHealthUseQuery = vi.fn();
const mockInvalidate = vi.fn();
const mockUseRefresh = vi.fn((_options: unknown) => ({
  refreshing: false,
  onRefresh: vi.fn(),
}));
let mockDashboardLoading = false;
let mockDashboardFetching = false;
let mockDashboardPaused = false;
let mockDashboardStatus: "pending" | "success" | "error" = "success";
let mockDashboardFetchStatus: "fetching" | "paused" | "idle" = "idle";
let mockDashboardPlaceholder = false;
let mockUnitSystem: UnitSystem = "metric";
let mockDashboardData: unknown;
let mockDashboardError: Error | null = null;
let mockDataHealthData: unknown;
let mockDataHealthError: Error | null = null;
let mockProviderGuideError: Error | null = null;
const mockDataHealthRefetch = vi.fn(() => Promise.resolve());
const mockTrendsQuery = vi.fn();
const mockTrendsGetData = vi.fn();
const mockTrendsSetData = vi.fn();
const mockHeartRateQuery = vi.fn();
const mockInsightsQuery = vi.fn();
const mockTodayQueryDate = vi.hoisted(() => ({ current: "" }));
const findingsEvaluation = {
  evaluatedAt: "2026-11-30T02:30:00Z",
  timezone: "America/Los_Angeles",
};
const mockFindingsQuery = vi.fn(
  (): { data: unknown; isLoading: boolean; error: unknown; refetch: () => Promise<void> } => ({
    data: { ...findingsEvaluation, findings: [] },
    isLoading: false,
    error: null,
    refetch: mockFindingsRefetch,
  }),
);
const mockCaptureDisplayWait = vi.hoisted(() => vi.fn());

vi.mock("../../lib/telemetry", () => ({
  captureDisplayWait: mockCaptureDisplayWait,
}));

vi.mock("../../lib/useTodayQueryDate", () => ({
  useTodayQueryDate: () => mockTodayQueryDate.current || formatDateYmd(),
}));

vi.mock("expo-router", () => ({
  useRouter: () => ({ push: mockRouterPush }),
  useIsFocused: () => mockScreenFocused,
  useFocusEffect: (callback: () => void) => {
    capturedFocusEffect = callback;
  },
}));

vi.mock("../../lib/trpc", async () => {
  const actual = await vi.importActual<typeof import("../../lib/trpc")>("../../lib/trpc");
  return {
    trpc: {
      dailyMetrics: {
        trends: { useQuery: mockTrendsQuery },
        hrvBaseline: { useQuery: mockHeartRateQuery },
      },
      insights: {
        compute: new Proxy(actual.trpc.insights.compute, {
          get(target, property, receiver) {
            return property === "useQuery"
              ? mockInsightsQuery
              : Reflect.get(target, property, receiver);
          },
        }),
        findings: { useQuery: mockFindingsQuery },
      },
      mobileDashboard: {
        dashboard: {
          useQuery: (...parameters: unknown[]) => {
            mockDashboardUseQuery(...parameters);
            return {
              data: mockDashboardData,
              isLoading: mockDashboardLoading,
              isFetching: mockDashboardFetching,
              status: mockDashboardStatus,
              fetchStatus: mockDashboardFetchStatus,
              isPlaceholderData: mockDashboardPlaceholder,
              isError: !!mockDashboardError,
              error: mockDashboardError,
              refetch: mockDashboardRefetch,
            };
          },
        },
        dashboardV2: new Proxy(actual.trpc.mobileDashboard.dashboardV2, {
          get(target, property, receiver) {
            if (property === "useQuery") {
              return (...parameters: unknown[]) => {
                mockDashboardV2UseQuery(...parameters);
                return {
                  data: mockDashboardData,
                  isLoading: mockDashboardLoading,
                  isFetching: mockDashboardFetching,
                  status: mockDashboardStatus,
                  fetchStatus: mockDashboardFetchStatus,
                  isPlaceholderData: mockDashboardPlaceholder,
                  isPaused: mockDashboardPaused,
                  isError: !!mockDashboardError,
                  error: mockDashboardError,
                  refetch: mockDashboardRefetch,
                };
              };
            }
            return Reflect.get(target, property, receiver);
          },
        }),
      },
      processing: {
        status: {
          useQuery: (...parameters: unknown[]) => {
            mockDataHealthUseQuery(...parameters);
            return {
              data: mockDataHealthData,
              isLoading: false,
              isError: false,
              error: mockDataHealthError,
              refetch: mockDataHealthRefetch,
            };
          },
        },
        triggerSync: {
          useMutation: () => ({
            mutate: vi.fn(),
            mutateAsync: vi.fn(() => Promise.resolve({ jobId: "test-job" })),
          }),
        },
        activeSyncs: { useQuery: () => ({ data: [], isLoading: false }) },
        dismiss: {
          useMutation: () => ({ mutate: vi.fn(), isPending: false, error: null }),
        },
      },
      useUtils: () => ({
        invalidate: mockInvalidate,
        dailyMetrics: { trends: { getData: mockTrendsGetData, setData: mockTrendsSetData } },
        processing: { status: { invalidate: vi.fn() } },
      }),
    },
  };
});

vi.mock("../../lib/useRefresh", () => ({
  useRefresh: (options: unknown) => mockUseRefresh(options),
}));

vi.mock("../../lib/useProviderGuide", () => ({
  useProviderGuide: () => ({
    showProviderGuide: false,
    dismiss: vi.fn(),
    error: mockProviderGuideError,
    isLoading: false,
    providers: [],
  }),
}));

vi.mock("../../lib/units", async () => {
  const { UnitConverter } = await import("@dofek/format/units");
  const actual = await vi.importActual<typeof import("../../lib/units")>("../../lib/units");
  return {
    ...actual,
    useUnitConverter: () => new UnitConverter(mockUnitSystem),
  };
});

vi.mock("../../theme", () => ({
  fonts: { mono: "monospace" },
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
  radius: { xl: 16, lg: 12, md: 8, sm: 4, full: 9999 },
  spacing: { xs: 4, sm: 8, md: 16, lg: 24, xl: 32 },
  duration: { fast: 150, normal: 300, slow: 500, countUp: 800, chart: 1200, heartbeat: 3000 },
}));

function render(ui: ReactElement, queryClient: QueryClient = new QueryClient()) {
  return baseRender(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
}

describe("TodayScreen independent loading states", () => {
  beforeEach(() => {
    mockTodayQueryDate.current = "";
    mockScreenFocused = true;
    for (const query of [mockTrendsQuery, mockHeartRateQuery, mockInsightsQuery]) {
      query.mockReset();
      query.mockReturnValue({ isLoading: false, error: null, refetch: vi.fn() });
    }
    mockTrendsGetData.mockReset().mockReturnValue(undefined);
    mockTrendsSetData.mockReset();
    mockDashboardLoading = false;
    mockDashboardFetching = false;
    mockDashboardPaused = false;
    mockDashboardStatus = "success";
    mockDashboardFetchStatus = "idle";
    mockDashboardPlaceholder = false;
    mockUnitSystem = "metric";
    mockDashboardRefetch.mockClear();
    mockFindingsRefetch.mockClear();
    mockDashboardUseQuery.mockClear();
    mockDashboardV2UseQuery.mockClear();
    mockDashboardData = {
      sleep: {
        lastNight: {
          date: "2026-03-20",
          durationMinutes: 480,
          deepPct: 20,
          remPct: 20,
          lightPct: 50,
          awakePct: 10,
          stagingAvailable: true,
        },
      },
      anomalies: { anomalies: [], checkedMetrics: [] },
      latestDate: "2026-03-21",
      summaryDateContext: {
        effectiveDate: "2026-03-21",
        timezone: "America/Los_Angeles",
      },
    };
    mockDataHealthData = undefined;
    mockDataHealthError = null;
    mockProviderGuideError = null;
    mockDashboardError = null;
    mockRouterPush.mockClear();
    mockFindingsQuery.mockReset().mockReturnValue({
      data: { ...findingsEvaluation, findings: [] },
      isLoading: false,
      error: null,
      refetch: mockFindingsRefetch,
    });
    mockDashboardRefetch.mockClear();
    mockInvalidate.mockClear();
    capturedFocusEffect = undefined;
    mockDataHealthUseQuery.mockClear();
    mockDataHealthRefetch.mockClear();
    mockUseRefresh.mockClear();
  });

  const renderOverview = async () => {
    const { default: OverviewScreen } = await import("../../app/(tabs)/index");
    return { ...render(<OverviewScreen />), OverviewScreen };
  };
  it("shows every qualified finding and opens the strength evidence", async () => {
    mockFindingsQuery.mockReturnValue({
      data: {
        ...findingsEvaluation,
        findings: [sleepDurationFinding, readyStrengthFinding],
      },
      isLoading: false,
      error: null,
      refetch: mockFindingsRefetch,
    });
    const { default: OverviewScreen } = await import("../../app/(tabs)/index");
    render(<OverviewScreen />);
    expect(screen.getByText("As of Nov 29")).toBeTruthy();
    expect(screen.getByText("Sleep duration changed")).toBeTruthy();
    expect(screen.getByLabelText("Training status: Ready to progress")).toBeTruthy();
    expect(
      screen.getByLabelText("Training progression status: Bench press · Barbell"),
    ).toBeTruthy();
    fireEvent.click(screen.getByText("Open Strength"));
    expect(mockRouterPush).toHaveBeenCalledWith({
      pathname: "/training/[section]",
      params: { section: "strength" },
    });
  });

  it("requests findings with explicit empty input", async () => {
    mockTodayQueryDate.current = "2026-03-21";
    const { default: OverviewScreen } = await import("../../app/(tabs)/index");
    render(<OverviewScreen />);
    expect(mockFindingsQuery).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ meta: { persist: false }, staleTime: 0 }),
    );
  });

  it("schedules the findings refresh from the account timezone", async () => {
    const { default: OverviewScreen } = await import("../../app/(tabs)/index");
    render(<OverviewScreen />);

    const options = mockFindingsQuery.mock.calls.at(-1)?.[1];
    const interval =
      typeof options === "object" && options !== null
        ? Reflect.get(options, "refetchInterval")
        : undefined;
    expect(interval).toEqual(expect.any(Function));
    if (typeof interval !== "function") throw new Error("Expected a findings refresh interval");
    expect(interval({ state: { data: { timezone: "America/Los_Angeles" } } })).toBeGreaterThan(0);
    expect(interval({ state: { data: { timezone: undefined } } })).toBe(false);
  });

  it("discloses dated strength evidence from the feed without navigating", async () => {
    mockFindingsQuery.mockReturnValue({
      data: { ...findingsEvaluation, findings: [readyStrengthFinding] },
      isLoading: false,
      error: null,
      refetch: mockFindingsRefetch,
    });
    const { default: OverviewScreen } = await import("../../app/(tabs)/index");
    render(<OverviewScreen />);
    expect(screen.queryByText(/Nov 20, 2026/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "See recorded sets" }));
    expect(screen.getByText(/Nov 20, 2026 · 10 reps at 60.0 kg/)).toBeTruthy();
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it("shows a findings refresh error while keeping cached evidence visible", async () => {
    mockFindingsQuery.mockReturnValue({
      data: { ...findingsEvaluation, findings: [readyStrengthFinding] },
      isLoading: false,
      error: new Error("Could not refresh findings"),
      refetch: mockFindingsRefetch,
    });
    const { default: OverviewScreen } = await import("../../app/(tabs)/index");
    render(<OverviewScreen />);
    expect(screen.getByText("Could not refresh findings")).toBeTruthy();
    expect(screen.getByLabelText("Training status: Ready to progress")).toBeTruthy();
  });

  it("keeps the overview usable when no finding qualifies", async () => {
    const { default: OverviewScreen } = await import("../../app/(tabs)/index");
    render(<OverviewScreen />);
    expect(screen.queryByLabelText("Training status: Ready to progress")).toBeNull();
    expect(screen.queryByText("No current findings.")).toBeNull();
    expect(screen.getByText("Overview")).toBeTruthy();
  });

  it("shows the web overview evidence and opens the matching Body section", async () => {
    mockTrendsQuery.mockReturnValue({
      data: {
        latest_resting_hr: 52,
        restingHeartRateTrendLabel: "below average",
        healthStatus: [],
      },
    });
    mockHeartRateQuery.mockReturnValue({
      data: [
        { date: "2026-03-19", resting_hr: 54, resting_hr_mean_7d: 56 },
        { date: "2026-03-20", resting_hr: 52, resting_hr_mean_7d: 55 },
      ],
    });
    mockInsightsQuery.mockReturnValue({
      data: [
        {
          confidence: "strong",
          type: "correlation",
          effectSize: 0.72,
          action: "Sleep consistency",
          metric: "Heart rate variability",
          message: "More consistent sleep tracked with higher heart rate variability",
          detail: "90 daily observations",
        },
      ],
    });
    const { default: OverviewScreen } = await import("../../app/(tabs)/index");
    render(<OverviewScreen />);

    expect(
      screen.getByText("More consistent sleep tracked with higher heart rate variability"),
    ).toBeTruthy();
    expect(screen.getByText("7-day average")).toBeTruthy();
    expect(screen.getByText("Health monitor")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View heart rate data" }));
    expect(mockRouterPush).toHaveBeenLastCalledWith({
      pathname: "/body",
      params: { section: "heart-rate" },
    });
  });

  it("shows the heart-rate chart while Overview trends are pending", async () => {
    mockTrendsQuery.mockReturnValue({ data: undefined, isLoading: true });
    mockHeartRateQuery.mockReturnValue(overviewEvidenceFixture.heartRate);
    mockInsightsQuery.mockReturnValue(overviewEvidenceFixture.insights);
    const { default: OverviewScreen } = await import("../../app/(tabs)/index");
    render(<OverviewScreen />);

    const chartView = screen.getByText("7-day average").nextElementSibling;
    if (!chartView) throw new Error("Overview heart-rate chart container is missing");
    fireEvent(chartView, new CustomEvent("layout", { detail: { width: 140, height: 51 } }));
    expect(chartView.querySelector("polyline")).not.toBeNull();
  });

  it.each([
    ["empty", () => []],
    [
      "only insufficient",
      () => [{ ...overviewEvidenceFixture.insights.data[0], confidence: "insufficient" }],
    ],
  ] as const)(
    "omits the relationship card when insights settle %s",
    async (_name, insightsData) => {
      mockInsightsQuery.mockReturnValue({
        data: insightsData(),
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      });
      mockTrendsQuery.mockReturnValue(overviewEvidenceFixture.trends);
      mockHeartRateQuery.mockReturnValue(overviewEvidenceFixture.heartRate);
      const { default: OverviewScreen } = await import("../../app/(tabs)/index");
      render(<OverviewScreen />);

      expect(screen.queryByText("Key correlation")).toBeNull();
      expect(screen.getByText("Recent trend")).toBeTruthy();
      expect(screen.getByText("Health monitor")).toBeTruthy();
      expect(screen.getByText("LAST NIGHT")).toBeTruthy();
    },
  );

  it("uses health monitor fixtures that match the server contract", () => {
    for (const metric of overviewEvidenceFixture.trends.data.healthStatus) {
      expect(healthStatusMetricSchema.safeParse(metric).success).toBe(true);
    }
  });

  const successfulTrends = {
    ...overviewEvidenceFixture.trends,
    isFetchedAfterMount: true,
    dataUpdatedAt: 4242,
  };
  const failedTrends = { ...successfulTrends, error: new Error("Could not refresh trends") };
  const ordinaryTrends = {
    ...overviewEvidenceFixture.trends.data,
    healthStatus: overviewEvidenceFixture.trends.data.healthStatus.filter(
      (metric) => metric.metric !== "sleep_duration",
    ),
  };
  const overviewInput = { days: 90, endDate: mockTodayQueryDate.current || formatDateYmd() };

  it("opts in to sleep duration and copies only ordinary trends after a fresh fetch", async () => {
    mockTrendsQuery.mockReturnValue(successfulTrends);
    const { rerender, OverviewScreen } = await renderOverview();

    expect(mockTrendsQuery).toHaveBeenCalledWith(
      { ...overviewInput, includeSleepDuration: true },
      expect.objectContaining({
        meta: { persist: false },
        refetchOnMount: "always",
        placeholderData: expect.any(Function),
      }),
    );
    expect(mockTrendsSetData).toHaveBeenCalledWith(overviewInput, ordinaryTrends, {
      updatedAt: 4242,
    });
    expect(screen.getByText("7h 45m")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Sleep Duration, 7h 45m/ }));
    expect(screen.getByText("6h 55m average over 4 of the previous 30 nights")).toBeTruthy();

    mockTrendsQuery.mockReturnValue(failedTrends);
    rerender(<OverviewScreen />);
    expect(screen.getByText("7h 45m")).toBeTruthy();
    expect(mockTrendsSetData).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: "before the trends query has fetched for this mount",
      result: { isFetchedAfterMount: false },
    },
    {
      name: "while the date-key trends result is a placeholder",
      result: { isPlaceholderData: true },
    },
    { name: "on a first-fetch error", result: { error: new Error("Could not refresh trends") } },
  ])("omits only Sleep Duration $name", async ({ result }) => {
    mockTrendsQuery.mockReturnValue({ ...successfulTrends, ...result });
    await renderOverview();
    expect(screen.queryByText("Sleep Duration")).toBeNull();
    expect(screen.queryByText("7h 45m")).toBeNull();
    expect(screen.getByText("Heart rate variability")).toBeTruthy();
    expect(screen.getByText("Steps")).toBeTruthy();
    expect(screen.getByText("52 bpm")).toBeTruthy();
    expect(mockTrendsSetData).not.toHaveBeenCalled();
  });

  it("uses legacy cached trends on a paused first fetch without seeding a snapshot", async () => {
    mockTrendsGetData.mockReturnValue(overviewEvidenceFixture.trends.data);
    mockTrendsQuery.mockReturnValue({ ...successfulTrends, data: undefined, isPaused: true });
    await renderOverview();
    expect(mockTrendsGetData).toHaveBeenCalledWith({
      days: 90,
      endDate: mockTodayQueryDate.current || formatDateYmd(),
    });
    expect(screen.getByText("Heart rate variability")).toBeTruthy();
    expect(screen.queryByText("Sleep Duration")).toBeNull();
    expect(mockTrendsSetData).not.toHaveBeenCalled();
  });

  it("treats a persisted null trends snapshot as a successful empty result", async () => {
    mockTrendsGetData.mockReturnValue(null);
    mockTrendsQuery.mockReturnValue({ ...successfulTrends, data: undefined, isPaused: true });
    mockHeartRateQuery.mockReturnValue(overviewEvidenceFixture.heartRate);
    await renderOverview();

    expect(screen.getByText("No health measurements to display")).toBeTruthy();
    expect(screen.queryByText("Waiting for a connection")).toBeNull();
    expect(screen.queryByText("Sleep Duration")).toBeNull();
  });

  it("respects an explicit fresh null instead of cached trends", async () => {
    mockTrendsGetData.mockReturnValue(overviewEvidenceFixture.trends.data);
    mockTrendsQuery.mockReturnValue({ ...successfulTrends, data: null });
    await renderOverview();
    expect(mockTrendsSetData).toHaveBeenCalledWith(overviewInput, null, { updatedAt: 4242 });
    expect(screen.queryByText("Heart rate variability")).toBeNull();
    expect(screen.queryByText("Sleep Duration")).toBeNull();
  });

  it("shows Fahrenheit averages and temperature differences in Health Monitor details", async () => {
    mockUnitSystem = "imperial";
    mockTrendsQuery.mockReturnValue(overviewEvidenceFixture.trends);
    const { default: OverviewScreen } = await import("../../app/(tabs)/index");
    render(<OverviewScreen />);

    fireEvent.click(screen.getByRole("button", { name: /^Skin Temperature, .*Show details$/ }));
    expect(screen.getByText("7d avg 96.8°F vs prior 28d avg 95.0°F · +1.8°F")).toBeTruthy();
  });

  it("distinguishes offline queries from empty data and keeps cached measurements visible", async () => {
    const cachedDashboard = mockDashboardData;
    mockDashboardData = undefined;
    mockDashboardPaused = true;
    for (const query of [mockInsightsQuery, mockHeartRateQuery, mockTrendsQuery]) {
      query.mockReturnValue({ isLoading: false, isPaused: true });
    }
    const { default: OverviewScreen } = await import("../../app/(tabs)/index");
    const { rerender } = render(<OverviewScreen />);

    expect(screen.getAllByText("Waiting for a connection")).toHaveLength(4);
    expect(screen.queryByText(/No (insights|trend|health measurements|sleep data)/)).toBeNull();

    mockDashboardData = cachedDashboard;
    mockTrendsQuery.mockReturnValue({
      ...overviewEvidenceFixture.trends,
      isPaused: true,
    });
    rerender(<OverviewScreen />);

    expect(screen.getByRole("button", { name: "Open last night sleep details" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Respiratory rate/ }).textContent).toContain(
      "14.0 breaths/min",
    );
    expect(screen.getByText("92.0%")).toBeTruthy();
    expect(screen.getByText("52 bpm")).toBeTruthy();
    expect(screen.getAllByText("Waiting for a connection")).toHaveLength(2);
  });

  it("shows one notice when overview and processing status queries fail from the same offline condition", async () => {
    mockTrendsQuery.mockReturnValue({
      isLoading: false,
      error: new Error("Failed to fetch"),
      refetch: vi.fn(),
    });
    mockInsightsQuery.mockReturnValue({
      isLoading: false,
      error: new Error("Network request failed"),
      refetch: vi.fn(),
    });
    mockDataHealthError = new Error("Failed to fetch");
    mockFindingsQuery.mockReturnValue({
      data: { ...findingsEvaluation, findings: [] },
      isLoading: false,
      error: new Error("Network request failed"),
      refetch: mockFindingsRefetch,
    });

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(
      screen.getAllByText("We couldn't reach the server. Check your connection and try again."),
    ).toHaveLength(1);
    expect(screen.getByText("LAST NIGHT")).toBeTruthy();
  });

  it("hides empty evidence cards whose queries share the offline condition", async () => {
    mockTrendsQuery.mockReturnValue({
      isLoading: false,
      error: new Error("Failed to fetch"),
      refetch: vi.fn(),
    });
    mockInsightsQuery.mockReturnValue({
      isLoading: false,
      error: new Error("Network request failed"),
      refetch: vi.fn(),
    });
    mockDataHealthError = new Error("Failed to fetch");

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(
      screen.getAllByText("We couldn't reach the server. Check your connection and try again."),
    ).toHaveLength(1);
    expect(screen.queryByText("Key correlation")).toBeNull();
    expect(screen.queryByText("Health monitor")).toBeNull();
  });

  it("hides the insight card when a grouped offline failure leaves only insufficient cached insights", async () => {
    mockTrendsQuery.mockReturnValue({
      isLoading: false,
      error: new Error("Failed to fetch"),
      refetch: vi.fn(),
    });
    mockInsightsQuery.mockReturnValue({
      isLoading: false,
      data: [{ ...overviewEvidenceFixture.insights.data[0], confidence: "insufficient" }],
      error: new Error("Network request failed"),
      refetch: vi.fn(),
    });
    mockDataHealthError = new Error("Failed to fetch");

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(screen.queryByText("Key correlation")).toBeNull();
  });

  it("keeps a usable cached insight visible during a grouped offline failure", async () => {
    mockTrendsQuery.mockReturnValue({
      isLoading: false,
      error: new Error("Failed to fetch"),
      refetch: vi.fn(),
    });
    mockInsightsQuery.mockReturnValue({
      isLoading: false,
      data: overviewEvidenceFixture.insights.data,
      error: new Error("Network request failed"),
      refetch: vi.fn(),
    });
    mockDataHealthError = new Error("Failed to fetch");

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(screen.getByText("Key correlation")).toBeTruthy();
    expect(
      screen.getAllByText("We couldn't reach the server. Check your connection and try again."),
    ).toHaveLength(1);
  });

  it("keeps a distinct heart rate failure visible when other queries share an offline failure", async () => {
    mockTrendsQuery.mockReturnValue({
      isLoading: false,
      error: new Error("Failed to fetch"),
      refetch: vi.fn(),
    });
    mockHeartRateQuery.mockReturnValue({
      isLoading: false,
      error: new Error("Heart rate service unavailable"),
      refetch: vi.fn(),
    });
    mockInsightsQuery.mockReturnValue({
      isLoading: false,
      error: new Error("Network request failed"),
      refetch: vi.fn(),
    });
    mockDataHealthError = new Error("Failed to fetch");

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(screen.getByText("Heart rate service unavailable")).toBeTruthy();
    expect(screen.getByText("Recent trend")).toBeTruthy();
    expect(
      screen.getAllByText("We couldn't reach the server. Check your connection and try again."),
    ).toHaveLength(1);
  });

  it("keeps a distinct insight failure visible beside the grouped connection notice", async () => {
    mockTrendsQuery.mockReturnValue({
      isLoading: false,
      error: new Error("Failed to fetch"),
      refetch: vi.fn(),
    });
    mockInsightsQuery.mockReturnValue({
      isLoading: false,
      error: new Error("Insight service unavailable"),
      refetch: vi.fn(),
    });
    mockDataHealthError = new Error("Failed to fetch");

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(screen.getByText("Insight service unavailable")).toBeTruthy();
    expect(screen.getByText("Key correlation")).toBeTruthy();
    expect(
      screen.getAllByText("We couldn't reach the server. Check your connection and try again."),
    ).toHaveLength(1);
  });

  it("shows data readiness when dashboard summaries are stale", async () => {
    mockDataHealthData = {
      overallStatus: "delayed",
      generatedAt: "2026-06-30T08:00:00.000Z",
      scope: { providerId: null, datasets: ["activity", "sleep", "recovery", "training", "body"] },
      operations: [],
      datasets: [
        {
          key: "dailyMetrics",
          label: "Daily metrics",
          rawRows: 42,
          latestRawAt: "2026-06-30T07:00:00.000Z",
          latestReadModelAt: "2026-06-30T05:00:00.000Z",
          cdcLagSeconds: 7200,
          readModelLagSeconds: 7200,
          status: "stale",
          progressPercentage: null,
          message: "Daily metrics data is synced, but dashboard summaries are still catching up.",
        },
      ],
    };

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(mockDataHealthUseQuery).toHaveBeenCalledWith(
      {
        datasets: ["activity", "sleep", "recovery", "training", "body"],
      },
      expect.any(Object),
    );
    expect(
      screen.getByText("Recomputing daily metrics is taking longer than expected"),
    ).toBeTruthy();
  });

  it("shows provider setup status failures without hiding dashboard data", async () => {
    mockProviderGuideError = new Error("Provider setup status is temporarily unavailable");

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(screen.getByText("Provider setup status is temporarily unavailable")).toBeTruthy();
    expect(screen.getByText("LAST NIGHT")).toBeTruthy();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps cached dashboard data visible while refreshing", async () => {
    mockDashboardLoading = true;
    mockDashboardFetching = true;

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(screen.getByText("LAST NIGHT")).toBeTruthy();
    expect(screen.getByText("8h 0m")).toBeTruthy();
    expect(screen.queryByTestId("query-state-loading")).toBeNull();
  });

  it("shows a non-blocking error when cached dashboard data fails to refresh", async () => {
    mockDashboardError = new Error("Refresh failed");

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(screen.getByText("Refresh failed")).toBeTruthy();
    expect(screen.getByText("LAST NIGHT")).toBeTruthy();
  });

  it("shows last night loading while the dashboard loads after processing is ready", async () => {
    mockDashboardLoading = true;
    mockDashboardFetching = true;
    mockDashboardData = undefined;
    mockDataHealthData = {
      overallStatus: "ready",
      generatedAt: "2026-03-21T08:00:00.000Z",
      scope: { providerId: null, datasets: ["activity", "sleep", "recovery", "training", "body"] },
      operations: [],
      datasets: [],
    };

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(screen.getByText("LAST NIGHT")).toBeTruthy();
    expect(screen.getByTestId("query-state-loading")).toBeTruthy();
    expect(screen.queryByText("No sleep data")).toBeNull();
  });

  it("shows last night summary when sleep data has yesterday's date", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-21T10:00:00"));

    mockDashboardData.sleep.lastNight = {
      date: "2026-03-20",
      durationMinutes: 480,
      deepPct: 20,
      remPct: 25,
      lightPct: 45,
      awakePct: 10,
      stagingAvailable: true,
    };

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(screen.getByText("LAST NIGHT")).toBeTruthy();
  });

  it("renders server-authored dashboard and sleep dates with the effective timezone", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-01T12:00:00Z"));
    mockDashboardData = {
      ...mockDashboardData,
      summaryDateContext: {
        effectiveDate: "2026-08-02",
        timezone: "America/Los_Angeles",
      },
      sleep: {
        ...mockDashboardData.sleep,
        lastNight: {
          ...mockDashboardData.sleep.lastNight,
          date: "2026-08-01",
        },
      },
    };

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(screen.getByText("Sun, Aug 2, 2026 · America/Los_Angeles")).toBeTruthy();
    expect(screen.getByText("Night of Sat, Aug 1, 2026 · America/Los_Angeles")).toBeTruthy();
  });

  it("keeps reported duration visible when last night's stages are unavailable", async () => {
    mockDashboardData.sleep.lastNight = {
      date: "2026-03-20",
      durationMinutes: 480,
      deepPct: null,
      remPct: null,
      lightPct: null,
      awakePct: null,
      stagingAvailable: false,
    };

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(screen.getByText("8h 0m recorded. Sleep stages were not reported.")).toBeTruthy();
  });

  it("shows a sleep empty state when the recorded night is missing", async () => {
    mockDashboardData = {
      ...mockDashboardData,
      sleep: { lastNight: null },
    };

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(screen.getByText("LAST NIGHT")).toBeTruthy();
    expect(screen.getAllByText("No sleep data")).toHaveLength(1);
  });

  it("loads findings independently of the dashboard request", async () => {
    mockDashboardLoading = true;
    mockDashboardData = undefined;

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(mockFindingsQuery).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ refetchOnMount: "always", refetchOnWindowFocus: "always" }),
    );
  });

  it("refreshes insights on foreground and refreshes stale insights on mount", async () => {
    const { default: OverviewScreen } = await import("../../app/(tabs)/index");
    render(<OverviewScreen />);

    expect(mockInsightsQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        placeholderData: expect.any(Function),
        refetchOnWindowFocus: "always",
        refetchOnMount: true,
      }),
    );
  });

  it("refetches the exact stale insights and dashboardV2 queries when Overview regains focus", async () => {
    const actualTrpc = await vi.importActual<typeof import("../../lib/trpc")>("../../lib/trpc");
    const endDate = formatDateYmd();
    const insightsKey = getQueryKey(
      actualTrpc.trpc.insights.compute,
      { days: 90, endDate },
      "query",
    );
    const dashboardKey = getQueryKey(
      actualTrpc.trpc.mobileDashboard.dashboardV2,
      { endDate },
      "query",
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(insightsKey, [], { updatedAt: Date.now() - 301000 });
    queryClient.setQueryData(
      dashboardKey,
      { sleep: { lastNight: null } },
      { updatedAt: Date.now() - 301000 },
    );
    const insightsFn = vi.fn().mockResolvedValue(overviewEvidenceFixture.insights.data);
    const dashboardFn = vi.fn().mockResolvedValue({ sleep: { lastNight: null } });
    const insightsObserver = new QueryObserver(queryClient, {
      queryKey: insightsKey,
      queryFn: insightsFn,
      staleTime: 300000,
      refetchOnMount: false,
    });
    const dashboardObserver = new QueryObserver(queryClient, {
      queryKey: dashboardKey,
      queryFn: dashboardFn,
      staleTime: 300000,
      refetchOnMount: false,
    });
    const unsubscribeInsights = insightsObserver.subscribe(() => {});
    const unsubscribeDashboard = dashboardObserver.subscribe(() => {});
    try {
      const { default: OverviewScreen } = await import("../../app/(tabs)/index");
      render(<OverviewScreen />, queryClient);

      expect(capturedFocusEffect).toBeTypeOf("function");
      capturedFocusEffect?.();

      await waitFor(() => {
        expect(queryClient.getQueryData(insightsKey)).toEqual(
          overviewEvidenceFixture.insights.data,
        );
      });
      await waitFor(() => {
        expect(dashboardFn).toHaveBeenCalledTimes(1);
      });
      expect(insightsFn).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribeInsights();
      unsubscribeDashboard();
      queryClient.clear();
    }
  });

  it("pauses insights.findings and dailyMetrics.hrvBaseline when screen is hidden and resumes when refocused", async () => {
    const { OverviewScreen, rerender } = await renderOverview();
    for (const focused of [false, true]) {
      mockScreenFocused = focused;
      rerender(<OverviewScreen />);
      for (const observer of [mockFindingsQuery, mockHeartRateQuery]) {
        expect(observer.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: focused });
      }
    }
  });

  it("shows findings from the feed rather than a single anomaly banner", async () => {
    mockDashboardData = { ...mockDashboardData, anomalies: null };
    mockFindingsQuery.mockReturnValue({
      data: { ...findingsEvaluation, findings: [sleepDurationFinding] },
      isLoading: false,
      error: null,
      refetch: mockFindingsRefetch,
    });

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(screen.getByText("Sleep duration changed")).toBeTruthy();
    expect(screen.getByText(/Typically/)).toBeTruthy();
    expect(screen.queryByText(/baseline 60/)).toBeNull();
  });

  it("refreshes dashboard and findings when pull-to-refresh runs", async () => {
    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    const refreshOptions = mockUseRefresh.mock.calls.at(-1)?.[0];
    expect(refreshOptions).toMatchObject({ invalidate: null });
    if (typeof refreshOptions !== "object" || refreshOptions == null) {
      throw new Error("Expected Today refresh options");
    }
    if (!("refresh" in refreshOptions) || typeof refreshOptions.refresh !== "function") {
      throw new Error("Expected Today refresh callback");
    }
    await refreshOptions.refresh();

    expect(mockDashboardRefetch).toHaveBeenCalledOnce();
    expect(mockFindingsRefetch).toHaveBeenCalledOnce();
    expect(mockInvalidate).not.toHaveBeenCalled();
  });

  it("shows a dashboard error panel when the query fails", async () => {
    mockDashboardError = new Error("Dashboard failed");
    mockDashboardData = undefined;

    const { default: TodayScreen } = await import("../../app/(tabs)/index");
    render(<TodayScreen />);

    expect(screen.getByText("Dashboard failed")).toBeTruthy();
  });

  it("captures display wait when dashboard loads slowly while visible", async () => {
    mockCaptureDisplayWait.mockClear();
    let now = 0;
    vi.stubGlobal("performance", { now: () => now });

    const dashboardData = mockDashboardData;
    mockDashboardLoading = true;
    mockDashboardFetching = true;
    mockDashboardStatus = "pending";
    mockDashboardFetchStatus = "fetching";
    mockDashboardData = undefined;

    const rendered = await renderOverview();

    now = 1500;
    mockDashboardLoading = false;
    mockDashboardFetching = false;
    mockDashboardStatus = "success";
    mockDashboardFetchStatus = "idle";
    mockDashboardData = dashboardData;

    rendered.rerender(<rendered.OverviewScreen />);

    expect(mockCaptureDisplayWait).toHaveBeenCalledTimes(1);
    expect(mockCaptureDisplayWait).toHaveBeenCalledWith({
      surface: "overview",
      state: "waiting",
      outcome: "ready",
      duration: "1-2s",
    });
    rendered.unmount();
    vi.unstubAllGlobals();
  });

  it.each([
    ["overview-trends", mockTrendsQuery, overviewEvidenceFixture.trends.data],
    ["overview-insights", mockInsightsQuery, []],
    ["overview-baseline", mockHeartRateQuery, []],
  ] as const)("captures display wait for %s", async (surface, query, resolvedData) => {
    mockCaptureDisplayWait.mockClear();
    let now = 0;
    vi.stubGlobal("performance", { now: () => now });
    query.mockReturnValue({
      data: undefined,
      isLoading: true,
      isFetching: true,
      isFetched: false,
      status: "pending",
      fetchStatus: "fetching",
      isPlaceholderData: false,
      error: null,
      refetch: vi.fn(),
    });
    const rendered = await renderOverview();
    now = 1500;
    query.mockReturnValue({
      data: resolvedData,
      isLoading: false,
      isFetching: false,
      isFetched: true,
      status: "success",
      fetchStatus: "idle",
      isPlaceholderData: false,
      error: null,
      refetch: vi.fn(),
    });
    rendered.rerender(<rendered.OverviewScreen />);
    expect(mockCaptureDisplayWait).toHaveBeenCalledWith({
      surface,
      state: "waiting",
      outcome: "ready",
      duration: "1-2s",
    });
    rendered.unmount();
    vi.unstubAllGlobals();
  });

  it.each([
    {
      label: "cached null trends",
      trends: { data: null, isLoading: false, status: "success" as const },
    },
    {
      label: "mobile trends fallback while the query is pending",
      trends: { data: undefined, isLoading: true, status: "pending" as const },
      fallback: overviewEvidenceFixture.trends.data,
    },
  ])("suppresses cached refresh waits: $label", async ({ trends, fallback }) => {
    mockCaptureDisplayWait.mockClear();
    let now = 0;
    vi.stubGlobal("performance", { now: () => now });
    const refreshing = {
      isLoading: false,
      isFetching: true,
      isFetched: true,
      status: "success" as const,
      fetchStatus: "fetching",
      isPlaceholderData: false,
      error: null,
    };
    mockTrendsGetData.mockReturnValue(fallback);
    mockTrendsQuery.mockReturnValue({ ...refreshing, ...trends });
    mockInsightsQuery.mockReturnValue({ ...refreshing, data: [] });
    mockHeartRateQuery.mockReturnValue({ ...refreshing, data: [] });
    const rendered = await renderOverview();
    now = 1500;
    rendered.unmount();
    expect(mockCaptureDisplayWait).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
