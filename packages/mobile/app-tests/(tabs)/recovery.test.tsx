// @vitest-environment jsdom

import { focusManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { MobileRecoveryTabResult } from "dofek-server/mobile-dashboard-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let mockRecoveryData: Record<string, unknown> | undefined;
let mockRecoveryError: Error | null = null;
let mockRecoveryLoading = false;
let mockRecoveryFetching = false;
let mockRecoveryDataDays = 30;
let sparkLinePropsCalls: Record<string, unknown>[];
let mockRecoveryQueryCalls: Array<{
  input: { days: number; endDate?: string };
  options: {
    enabled?: boolean;
    placeholderData?: (previousData: Record<string, unknown> | undefined) => unknown;
  };
}>;
let mockTimeRangePreference = {
  days: 30,
  isHydrated: true,
  setDays: vi.fn(),
};
const mockRecoveryInvalidate = vi.fn();
const mockRecoveryRefetch = vi.fn();
const mockProcessingStatusInvalidate = vi.fn();
const mockRouterPush = vi.fn();
let mockRefreshInvalidate: (() => Promise<void> | void) | null | undefined;
const mockCaptureDisplayWait = vi.hoisted(() => vi.fn());
const mockScreenFocused = vi.hoisted(() => ({ current: true }));
let now = 0;

vi.mock("../../lib/telemetry", () => ({ captureDisplayWait: mockCaptureDisplayWait }));

function baselineMetric(
  metric: "hrv" | "resting_heart_rate" | "respiratory_rate" | "sleep_efficiency",
  value: number,
) {
  return {
    metric,
    label: metric,
    value,
    baseline: {
      windowDays: 30,
      mean: 50,
      standardDeviation: 5,
      zScore: 1,
      sampleCount: 24,
      coverage: 0.8,
    },
    comparison: {
      recentDays: 7,
      baselineDays: 28,
      recentMean: 52,
      baselineMean: 50,
      delta: 2,
      direction: "increasing",
    },
  };
}

function createRecoveryFixture(
  overrides: Partial<MobileRecoveryTabResult> = {},
): MobileRecoveryTabResult {
  return {
    hrvVariability: [],
    hrvBaseline: [],
    restingHeartRateTrendDirection: null,
    stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
    trends: null,
    dailyMetrics: [],
    weight: [],
    bodyFatTrend: [],
    bodyFatPrediction: {
      ratePerWeek: null,
      rateConfidence: null,
      periodDeltas: { days7: null, days14: null, days30: null },
      projectionLine: [],
    },
    decisionContext: null,
    weightPrediction: {
      ratePerWeek: null,
      rateConfidence: null,
      impliedDailyCalories: null,
      periodDeltas: { days7: null, days14: null, days30: null },
      goal: null,
      projectionLine: [],
    },
    baselineRelative: [],
    healthStatus: [],
    ...overrides,
  };
}

vi.mock("../../lib/trpc", () => ({
  trpc: {
    mobileDashboard: {
      recovery: {
        useQuery: (
          input: { days: number; endDate?: string },
          options: {
            enabled?: boolean;
            placeholderData?: (previousData: Record<string, unknown> | undefined) => unknown;
          },
        ) => {
          mockRecoveryQueryCalls.push({ input, options });
          const cachedData =
            mockRecoveryData == null
              ? undefined
              : { baselineRelative: [], healthStatus: [], ...mockRecoveryData };
          const data =
            input.days === mockRecoveryDataDays
              ? cachedData
              : options.placeholderData?.(cachedData);
          return {
            data,
            error: mockRecoveryError,
            isError: mockRecoveryError !== null,
            isLoading: mockRecoveryLoading,
            isFetching: mockRecoveryFetching,
            status: mockRecoveryError ? "error" : data == null ? "pending" : "success",
            fetchStatus: mockRecoveryFetching ? "fetching" : "idle",
            isPlaceholderData: input.days !== mockRecoveryDataDays && data != null,
            refetch: mockRecoveryRefetch,
          };
        },
      },
    },
    processing: {
      status: {
        useQuery: () => ({ data: undefined, isLoading: false, error: null }),
      },
    },
    useUtils: () => ({
      mobileDashboard: {
        recovery: { invalidate: mockRecoveryInvalidate },
      },
      processing: {
        status: { invalidate: mockProcessingStatusInvalidate },
      },
    }),
  },
}));

vi.mock("../../lib/useTimeRangePreference", () => ({
  useTimeRangePreference: () => mockTimeRangePreference,
}));

vi.mock("../../lib/useTodayQueryDate", () => ({
  useTodayQueryDate: () => "2026-07-26",
}));

vi.mock("../../components/charts/SparkLine", () => ({
  SparkLine: (props: Record<string, unknown>) => {
    sparkLinePropsCalls.push(props);
    return <div data-testid="sparkline-mock" />;
  },
}));

vi.mock("../../components/ProcessingStatusWidget", () => ({
  ProcessingStatusWidget: () => <div>Processing status</div>,
}));

vi.mock("expo-router", () => ({
  useRouter: () => ({ push: mockRouterPush }),
  useIsFocused: () => mockScreenFocused.current,
}));

vi.mock("../../lib/units", async () => {
  const { UnitConverter } = await import("@dofek/format/units");
  const actual = await vi.importActual<typeof import("../../lib/units")>("../../lib/units");
  return {
    ...actual,
    useUnitConverter: () => new UnitConverter("metric"),
  };
});

vi.mock("../../lib/useRefresh", () => ({
  useRefresh: (input: { invalidate?: (() => Promise<void> | void) | null }) => {
    mockRefreshInvalidate = input.invalidate;
    return { refreshing: false, onRefresh: vi.fn() };
  },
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
  radius: { xl: 16, lg: 12, md: 8, sm: 4, full: 9999 },
  spacing: { xs: 4, sm: 8, md: 16, lg: 24, xl: 32 },
  duration: { fast: 150, normal: 300, slow: 500, countUp: 800, chart: 1200, heartbeat: 3000 },
}));

describe("RecoveryScreen SpO2 and Skin Temperature cards", () => {
  afterEach(() => {
    act(() => focusManager.setFocused(undefined));
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    mockRecoveryData = undefined;
    mockRecoveryError = null;
    mockRecoveryLoading = false;
    mockRecoveryFetching = false;
    mockRecoveryDataDays = 30;
    mockRecoveryQueryCalls = [];
    mockTimeRangePreference = {
      days: 30,
      isHydrated: true,
      setDays: vi.fn(),
    };
    sparkLinePropsCalls = [];
    mockRecoveryInvalidate.mockReset();
    mockRecoveryRefetch.mockReset();
    mockProcessingStatusInvalidate.mockReset();
    mockRouterPush.mockReset();
    mockRecoveryInvalidate.mockResolvedValue(undefined);
    mockRecoveryRefetch.mockResolvedValue(undefined);
    mockProcessingStatusInvalidate.mockResolvedValue(undefined);
    mockRefreshInvalidate = undefined;
    mockCaptureDisplayWait.mockReset();
    mockScreenFocused.current = true;
    now = 0;
    vi.stubGlobal("performance", { now: () => now });
    act(() => focusManager.setFocused(undefined));
  });

  it("toggles the shared trend card and chart between weight and body fat", async () => {
    mockRecoveryData = createRecoveryFixture({
      weight: [
        {
          date: "2026-03-10",
          rawWeight: 80.4,
          rawWeightStatus: { kind: "observed", label: "Observed" },
          smoothedWeight: 80.2,
          smoothedWeightStatus: { kind: "estimated", label: "Estimated" },
          weeklyChange: null,
          interpolated: false,
        },
        {
          date: "2026-03-20",
          rawWeight: 80,
          rawWeightStatus: { kind: "observed", label: "Observed" },
          smoothedWeight: 79.8,
          smoothedWeightStatus: { kind: "estimated", label: "Estimated" },
          weeklyChange: null,
          interpolated: false,
        },
      ],
      bodyFatTrend: [
        {
          date: "2026-03-10",
          rawBodyFatPct: 21.4,
          rawBodyFatStatus: { kind: "observed", label: "Observed" },
          smoothedBodyFatPct: 21.4,
          smoothedBodyFatStatus: { kind: "estimated", label: "Estimated" },
          weeklyChange: null,
          interpolated: false,
        },
        {
          date: "2026-03-20",
          rawBodyFatPct: 20.9,
          rawBodyFatStatus: { kind: "observed", label: "Observed" },
          smoothedBodyFatPct: 20.9,
          smoothedBodyFatStatus: { kind: "estimated", label: "Estimated" },
          weeklyChange: null,
          interpolated: false,
        },
      ],
      bodyFatPrediction: {
        ratePerWeek: -0.2,
        rateConfidence: 0.8,
        periodDeltas: { days7: -0.2, days14: -0.4, days30: -0.8 },
        projectionLine: [],
      },
    });

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.getByText("TREND WEIGHT")).toBeTruthy();
    expect(screen.getByText("79.8 kg")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Body Fat" }));

    expect(screen.getByText("TREND BODY FAT")).toBeTruthy();
    expect(screen.getByText("20.9%")).toBeTruthy();
    expect(screen.getByText("-0.2%/wk")).toBeTruthy();
    expect(sparkLinePropsCalls.some((props) => props.data?.join(",") === "21.4,20.9")).toBe(true);
    const bodyFatTrend = screen.getByLabelText(
      "Body fat trend: 2026-03-10 21.4%; 2026-03-20 20.9%.",
    );
    expect(bodyFatTrend).toBeTruthy();
    expect(bodyFatTrend.style.flex).toBe("1 1 0%");
    expect(bodyFatTrend.style.marginLeft).toBe("16px");
  });

  it("switches the body trend from weight to body fat", async () => {
    mockRecoveryData = createRecoveryFixture({
      weight: [
        {
          date: "2026-03-20",
          rawWeight: 80,
          rawWeightStatus: { kind: "observed", label: "Observed" },
          smoothedWeight: 79.8,
          smoothedWeightStatus: { kind: "estimated", label: "Estimated" },
          weeklyChange: null,
          interpolated: false,
        },
      ],
      bodyFatTrend: [
        {
          date: "2026-03-10",
          rawBodyFatPct: 21.4,
          rawBodyFatStatus: { kind: "observed", label: "Observed" },
          smoothedBodyFatPct: 21.4,
          smoothedBodyFatStatus: { kind: "estimated", label: "Estimated" },
          weeklyChange: null,
          interpolated: false,
        },
        {
          date: "2026-03-20",
          rawBodyFatPct: 20.9,
          rawBodyFatStatus: { kind: "observed", label: "Observed" },
          smoothedBodyFatPct: 20.9,
          smoothedBodyFatStatus: { kind: "estimated", label: "Estimated" },
          weeklyChange: null,
          interpolated: false,
        },
      ],
      bodyFatPrediction: {
        ratePerWeek: -0.2,
        rateConfidence: 0.8,
        periodDeltas: { days7: -0.2, days14: -0.4, days30: -0.8 },
        projectionLine: [],
      },
    });

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.getByText("79.8 kg")).toBeTruthy();
    expect(screen.queryByText("20.9%")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Body Fat" }));

    expect(screen.queryByText("79.8 kg")).toBeNull();
    expect(screen.getByText("20.9%")).toBeTruthy();
  });

  it("does not consume cached default-range data during preference hydration", async () => {
    mockRecoveryData = {
      baselineRelative: [baselineMetric("hrv", 77)],
      hrvVariability: [],
      hrvBaseline: [],
      stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
    };
    mockTimeRangePreference.isHydrated = false;

    const { default: RecoveryScreen } = await import("../../app/recovery");
    const view = render(<RecoveryScreen />);

    expect(mockRecoveryQueryCalls.at(-1)?.options.enabled).toBe(false);
    expect(screen.queryByText("77 ms")).toBeNull();

    mockTimeRangePreference.days = 90;
    mockTimeRangePreference.isHydrated = true;
    view.rerender(<RecoveryScreen />);

    expect(mockRecoveryQueryCalls.at(-1)?.input.days).toBe(90);
    expect(mockRecoveryQueryCalls.at(-1)?.options.enabled).toBe(true);
    expect(mockRecoveryQueryCalls.at(-1)?.options.placeholderData).toBeUndefined();
    expect(screen.queryByText("77 ms")).toBeNull();

    mockRecoveryDataDays = 90;
    view.rerender(<RecoveryScreen />);
    expect(screen.getByText("77 ms")).toBeTruthy();
    mockTimeRangePreference.days = 30;
    view.rerender(<RecoveryScreen />);

    expect(mockRecoveryQueryCalls.at(-1)?.options.placeholderData).toBeTypeOf("function");
  });

  it("refreshes recovery data and processing status together", async () => {
    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(mockRefreshInvalidate).toBeTypeOf("function");
    await mockRefreshInvalidate?.();

    expect(mockRecoveryInvalidate).toHaveBeenCalledOnce();
    expect(mockProcessingStatusInvalidate).toHaveBeenCalledOnce();
  });

  it("keeps day selector visible while recovery data is loading", async () => {
    mockRecoveryLoading = true;

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.getByText("30d")).toBeTruthy();
    expect(screen.getByTestId("query-state-loading")).toBeTruthy();
    expect(screen.queryByText("Loading trends...")).toBeNull();
  });

  it("keeps cached recovery data visible while refreshing", async () => {
    mockRecoveryLoading = true;
    mockRecoveryFetching = true;
    mockRecoveryData = {
      hrvVariability: [
        { date: "2026-04-05", hrv: 50, rollingMean: 48, rollingCoefficientOfVariation: 2 },
        { date: "2026-04-06", hrv: 44, rollingMean: 44, rollingCoefficientOfVariation: 4 },
      ],
      hrvBaseline: [],
      baselineRelative: [baselineMetric("hrv", 44)],
      stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
      trends: null,
      dailyMetrics: [],
      weight: [],
    };

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.queryByTestId("query-state-loading")).toBeNull();
    expect(screen.getByText("Heart Rate Variability")).toBeTruthy();
    expect(screen.getByText("44 ms")).toBeTruthy();
  });

  it("shows one actionable server error without rendering false recovery metrics", async () => {
    mockRecoveryError = new Error("Recovery analytics are temporarily unavailable.");

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getAllByText("Recovery analytics are temporarily unavailable.")).toHaveLength(1);
    expect(screen.getByText("Processing status")).toBeTruthy();
    expect(screen.queryByText("Heart Rate Variability")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry recovery data" }));
    expect(mockRecoveryRefetch).toHaveBeenCalledOnce();
  });

  it("keeps cached recovery data visible during a background error", async () => {
    mockRecoveryError = new Error("Recovery refresh failed.");
    mockRecoveryFetching = true;
    mockRecoveryData = {
      hrvVariability: [
        { date: "2026-04-05", hrv: 50, rollingMean: 48, rollingCoefficientOfVariation: 2 },
        { date: "2026-04-06", hrv: 44, rollingMean: 44, rollingCoefficientOfVariation: 4 },
      ],
      hrvBaseline: [],
      baselineRelative: [baselineMetric("hrv", 44)],
      stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
      trends: null,
      dailyMetrics: [],
      weight: [],
    };

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.getAllByText("Recovery refresh failed.")).toHaveLength(1);
    expect(screen.getByText("Heart Rate Variability")).toBeTruthy();
    expect(screen.getByText("44 ms")).toBeTruthy();
  });

  it("displays Heart Rate Variability from the recovery HRV query", async () => {
    mockRecoveryData = {
      hrvVariability: [
        { date: "2026-04-05", hrv: 50, rollingMean: 48, rollingCoefficientOfVariation: 2 },
        { date: "2026-04-06", hrv: 44, rollingMean: 44, rollingCoefficientOfVariation: 4 },
      ],
      hrvBaseline: [],
      baselineRelative: [baselineMetric("hrv", 44)],
      stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
      trends: { latest_spo2: 24, latest_skin_temp: null },
      dailyMetrics: [],
      weight: [],
    };

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.getByText("Heart Rate Variability")).toBeTruthy();
    expect(screen.getByText("44 ms")).toBeTruthy();
    expect(screen.queryByText("24")).toBeNull();
  });

  it("displays Resting Heart Rate with the server's 7-day average trend", async () => {
    mockRecoveryData = {
      hrvVariability: [],
      hrvBaseline: [
        {
          date: "2026-04-05",
          hrv: 50,
          resting_hr: 56,
          resting_hr_mean_7d: 53,
        },
        {
          date: "2026-04-06",
          hrv: 44,
          resting_hr: 54,
          resting_hr_mean_7d: 55,
        },
      ],
      restingHeartRateTrendDirection: "up",
      baselineRelative: [baselineMetric("resting_heart_rate", 54)],
      stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
      trends: null,
      dailyMetrics: [],
      weight: [],
    };

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.getByText("Resting Heart Rate")).toBeTruthy();
    expect(screen.getByText("54")).toBeTruthy();
    expect(
      screen.getByText("54").parentElement?.querySelector('[data-testid="trend-arrow"]')
        ?.textContent,
    ).toBe("\u2191");
    expect(
      screen
        .getByRole("button", { name: "About Resting Heart Rate" })
        .getAttribute("aria-description"),
    ).toMatch(/7-day average/);
    expect(
      screen.getByText(
        "30d baseline 50.0 bpm ± 5.0 bpm · 1.0 SD above baseline · 7d vs prior 28d +2.0 bpm · 24/30 baseline days",
      ),
    ).toBeTruthy();

    const restingHeartRateSparklineCall = sparkLinePropsCalls.find(
      (props) => props.color === "#ff0",
    );
    expect(restingHeartRateSparklineCall?.data).toEqual([53, 55]);
  });

  it("omits the resting-heart-rate arrow when the server has too few visible averages", async () => {
    mockRecoveryData = createRecoveryFixture({
      hrvBaseline: [
        { date: "2026-04-05", resting_hr: 56, resting_hr_mean_7d: null },
        { date: "2026-04-06", resting_hr: 54, resting_hr_mean_7d: 55 },
      ].map((row) => ({ hrv: null, mean_60d: null, sd_60d: null, mean_7d: null, ...row })),
      baselineRelative: [baselineMetric("resting_heart_rate", 54)],
      restingHeartRateTrendDirection: null,
    });

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(
      screen.getByText("54").parentElement?.querySelector('[data-testid="trend-arrow"]'),
    ).toBeNull();
  });

  it("preserves unavailable readings and averages as gaps in the resting-heart-rate trend", async () => {
    mockRecoveryData = createRecoveryFixture({
      hrvBaseline: [
        { date: "2026-04-02", resting_hr: 56, resting_hr_mean_7d: 57 },
        { date: "2026-04-03", resting_hr: null, resting_hr_mean_7d: 56 },
        { date: "2026-04-04", resting_hr: 54, resting_hr_mean_7d: 55 },
        { date: "2026-04-05", resting_hr: 52, resting_hr_mean_7d: null },
        { date: "2026-04-06", resting_hr: 50, resting_hr_mean_7d: 53 },
      ].map((row) => ({ hrv: null, mean_60d: null, sd_60d: null, mean_7d: null, ...row })),
      baselineRelative: [baselineMetric("resting_heart_rate", 50)],
    });

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    const restingHeartRateSparklineCall = sparkLinePropsCalls.find(
      (props) => props.color === "#ff0",
    );
    expect(restingHeartRateSparklineCall?.data).toEqual([57, null, 55, null, 53]);
  });

  it("opens contributing heart-rate readings from the resting-heart-rate card", async () => {
    mockRecoveryData = {
      hrvVariability: [],
      hrvBaseline: [
        {
          date: "2026-04-06",
          hrv: 44,
          resting_hr: 54,
          resting_hr_mean_7d: 55,
        },
      ],
      baselineRelative: [baselineMetric("resting_heart_rate", 54)],
      stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
      trends: null,
      dailyMetrics: [],
      weight: [],
    };

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    fireEvent.click(screen.getByRole("button", { name: "View data for Resting Heart Rate" }));

    expect(mockRouterPush).toHaveBeenCalledWith("/daily-heart-rate");
  });

  it("displays respiratory rate and sleep efficiency with canonical baseline context", async () => {
    mockRecoveryData = {
      hrvVariability: [],
      hrvBaseline: [],
      baselineRelative: [
        baselineMetric("respiratory_rate", 14),
        baselineMetric("sleep_efficiency", 90),
      ],
      stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
      trends: null,
      dailyMetrics: [],
      weight: [],
    };

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.getByText("Respiratory Rate")).toBeTruthy();
    expect(screen.getByText("14.0")).toBeTruthy();
    expect(screen.getByText("Sleep Efficiency")).toBeTruthy();
    expect(screen.getByText("90.0")).toBeTruthy();
    expect(screen.getAllByText(/24\/30 baseline days/)).toHaveLength(2);
  });

  it("opens contributing nights from the sleep-efficiency card", async () => {
    mockRecoveryData = {
      hrvVariability: [],
      hrvBaseline: [],
      baselineRelative: [baselineMetric("sleep_efficiency", 90)],
      stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
      trends: null,
      dailyMetrics: [],
      weight: [],
    };

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    fireEvent.click(screen.getByRole("button", { name: "View data for Sleep Efficiency" }));

    expect(mockRouterPush).toHaveBeenCalledWith("/sleep");
  });

  it("renders Blood Oxygen card when latest_spo2 is present", async () => {
    mockRecoveryData = {
      hrvVariability: [],
      hrvBaseline: [],
      stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
      trends: { latest_spo2: 97, latest_skin_temp: null },
      dailyMetrics: [{ spo2_avg: 96 }, { spo2_avg: 97 }],
      weight: [],
    };

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.getByText("Blood Oxygen")).toBeTruthy();
    expect(screen.getByText("97%")).toBeTruthy();
  });

  it("renders Skin Temperature card when latest_skin_temp is present", async () => {
    mockRecoveryData = {
      hrvVariability: [],
      hrvBaseline: [],
      stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
      trends: { latest_spo2: null, latest_skin_temp: 36.8 },
      dailyMetrics: [{ skin_temp_c: 36.6 }, { skin_temp_c: 36.8 }],
      weight: [],
    };

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.getByText("Skin Temperature")).toBeTruthy();
  });

  it("does not render Blood Oxygen card when latest_spo2 is null", async () => {
    mockRecoveryData = {
      hrvVariability: [],
      hrvBaseline: [],
      stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
      trends: { latest_spo2: null, latest_skin_temp: null },
      dailyMetrics: [],
      weight: [],
    };

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.queryByText("Blood Oxygen")).toBeNull();
  });

  it("does not render Skin Temperature card when latest_skin_temp is null", async () => {
    mockRecoveryData = {
      hrvVariability: [],
      hrvBaseline: [],
      stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
      trends: { latest_spo2: null, latest_skin_temp: null },
      dailyMetrics: [],
      weight: [],
    };

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.queryByText("Skin Temperature")).toBeNull();
  });

  it("labels smoothed body weight as Trend Weight and shows the latest scale reading", async () => {
    mockRecoveryData = {
      hrvVariability: [],
      hrvBaseline: [],
      stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
      trends: null,
      dailyMetrics: [],
      weight: [
        {
          date: "2026-04-05",
          rawWeight: 80.2,
          rawWeightStatus: { kind: "observed", label: "Observed" },
          smoothedWeight: 79.8,
          smoothedWeightStatus: { kind: "estimated", label: "Estimated" },
          weeklyChange: null,
          interpolated: false,
        },
        {
          date: "2026-04-06",
          rawWeight: 80,
          rawWeightStatus: { kind: "observed", label: "Observed" },
          smoothedWeight: 79.8,
          smoothedWeightStatus: { kind: "estimated", label: "Estimated" },
          weeklyChange: null,
          interpolated: false,
        },
      ],
      decisionContext: {
        latestMeasurement: {
          date: "2026-04-06",
          recordedAt: "2026-04-06T15:00:00.000Z",
          recordedAtLocal: "2026-04-06 08:00:00",
          weightKg: 80,
          providerId: "withings",
          sourceName: "Body+",
        },
        trendWeight: {
          smoothing: "ewma",
          alpha: 0.1,
          gapHandling: "linear_interpolation",
          invalidWeightHandling: "exclude_non_positive",
          outlierHandling: "retain",
        },
        variation: {
          status: "insufficient_data",
          observations: 2,
          minimumObservations: 8,
          maximumObservations: 30,
          method: "tukey_inner_fence",
          lowerResidualKg: null,
          upperResidualKg: null,
          outliersIncluded: true,
        },
      },
    };

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.getByText("TREND WEIGHT")).toBeTruthy();
    expect(screen.getByText("79.8 kg")).toBeTruthy();
    expect(screen.getByText("Estimated")).toBeTruthy();
    expect(screen.getByText("Observed: 80.0 kg")).toBeTruthy();
  });

  it("keeps a legacy cached weight row visible without epistemic statuses", async () => {
    mockRecoveryData = {
      hrvVariability: [],
      hrvBaseline: [],
      stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
      trends: null,
      dailyMetrics: [],
      weight: [
        {
          date: "2026-04-06",
          rawWeight: 80,
          smoothedWeight: 79.8,
          weeklyChange: null,
          interpolated: false,
        },
      ],
    };

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.getByText("79.8 kg")).toBeTruthy();
    expect(screen.queryByText("Estimated")).toBeNull();
    expect(
      screen.getByText(
        "Measurement decision context is temporarily unavailable. Refresh to try again.",
      ),
    ).toBeTruthy();
  });

  it("uses neutral text for weight-rate direction", async () => {
    mockRecoveryData = {
      hrvVariability: [],
      hrvBaseline: [],
      stress: { daily: [], weekly: [], latestScore: null, trend: "stable" },
      trends: null,
      dailyMetrics: [],
      weight: [
        {
          date: "2026-04-06",
          rawWeight: 80,
          rawWeightStatus: { kind: "observed", label: "Observed" },
          smoothedWeight: 79.8,
          smoothedWeightStatus: { kind: "estimated", label: "Estimated" },
          weeklyChange: null,
          interpolated: false,
        },
      ],
      weightPrediction: {
        ratePerWeek: -0.3,
        rateConfidence: 0.92,
        impliedDailyCalories: -330,
        periodDeltas: { days7: null, days14: null, days30: null },
        goal: null,
        projectionLine: [],
      },
    };

    const { default: RecoveryScreen } = await import("../../app/recovery");
    render(<RecoveryScreen />);

    expect(screen.getByText("-0.3 kg/wk").style.color).toBe("rgb(153, 153, 153)");
  });

  it.each([
    { body: false, surface: "recovery" },
    { body: true, surface: "body" },
  ])("records the visible $surface loading wait", async ({ body, surface }) => {
    mockRecoveryFetching = true;
    const { default: RecoveryScreen } = await import("../../app/recovery");
    const view = render(<RecoveryScreen body={body} />);

    expect(screen.getByTestId("query-state-loading")).toBeTruthy();
    now = 227;
    mockRecoveryData = createRecoveryFixture();
    mockRecoveryFetching = false;
    view.rerender(<RecoveryScreen body={body} />);

    expect(mockCaptureDisplayWait.mock.calls).toEqual([
      [{ surface, state: "waiting", outcome: "ready", duration: "0.1-1s" }],
    ]);
  });

  it("measures hydrated retained refreshes and ignores unhydrated shared fetches", async () => {
    mockRecoveryData = createRecoveryFixture();
    mockTimeRangePreference.isHydrated = false;
    mockRecoveryFetching = true;
    const { default: RecoveryScreen } = await import("../../app/recovery");
    const view = render(<RecoveryScreen />);
    expect(mockCaptureDisplayWait).not.toHaveBeenCalled();

    now = 1500;
    mockTimeRangePreference.isHydrated = true;
    view.rerender(<RecoveryScreen />);
    expect(mockCaptureDisplayWait).not.toHaveBeenCalled();
    now = 1727;
    mockRecoveryFetching = false;
    view.rerender(<RecoveryScreen />);

    expect(mockCaptureDisplayWait.mock.calls).toEqual([
      [{ surface: "recovery", state: "refresh", outcome: "ready", duration: "0.1-1s" }],
    ]);

    mockTimeRangePreference.days = 90;
    mockRecoveryFetching = true;
    view.rerender(<RecoveryScreen />);
    expect(screen.getByText("Heart Rate Variability")).toBeTruthy();
    expect(screen.queryByTestId("query-state-loading")).toBeNull();
    now = 1954;
    mockRecoveryDataDays = 90;
    mockRecoveryFetching = false;
    view.rerender(<RecoveryScreen />);
    expect(mockCaptureDisplayWait.mock.calls).toEqual([
      [{ surface: "recovery", state: "refresh", outcome: "ready", duration: "0.1-1s" }],
      [{ surface: "recovery", state: "refresh", outcome: "ready", duration: "0.1-1s" }],
    ]);
  });

  it("interrupts a visible wait when the app or screen goes inactive", async () => {
    mockRecoveryFetching = true;
    const { default: RecoveryScreen } = await import("../../app/recovery");
    const view = render(<RecoveryScreen />);

    now = 227;
    act(() => focusManager.setFocused(false));
    view.rerender(<RecoveryScreen />);
    now = 454;
    act(() => focusManager.setFocused(undefined));
    view.rerender(<RecoveryScreen />);
    now = 681;
    mockScreenFocused.current = false;
    view.rerender(<RecoveryScreen />);
    now = 908;
    mockRecoveryData = createRecoveryFixture();
    mockRecoveryFetching = false;
    view.rerender(<RecoveryScreen />);
    expect(mockCaptureDisplayWait.mock.calls).toEqual([
      [{ surface: "recovery", state: "waiting", outcome: "interrupted", duration: "0.1-1s" }],
      [{ surface: "recovery", state: "inactive", outcome: "interrupted", duration: "0.1-1s" }],
      [{ surface: "recovery", state: "waiting", outcome: "interrupted", duration: "0.1-1s" }],
      [{ surface: "recovery", state: "inactive", outcome: "ready", duration: "0.1-1s" }],
    ]);
  });
});
