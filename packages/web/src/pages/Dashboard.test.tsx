// @vitest-environment jsdom
import { UnitConverter } from "@dofek/format/units";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  insightsFindingsFixture,
  strengthFinding,
} from "../components/insights-findings-fixture.ts";
import { PageLoadProvider } from "../lib/page-load-context.tsx";

type MockQueryResult<TData> = {
  data: TData | undefined;
  isLoading: boolean;
  isFetching?: boolean;
  isFetched?: boolean;
  status?: "pending" | "success" | "error";
  fetchStatus?: "fetching" | "paused" | "idle";
  isPlaceholderData?: boolean;
  error: Error | null;
  refetch?: () => Promise<unknown>;
};
type MockQueryOptions = {
  trpc?: { context?: Record<string, unknown> };
  refetchOnWindowFocus?: boolean;
  refetchInterval?: unknown;
  placeholderData?: unknown;
};

const mockTodayQueryDate = vi.hoisted(() => ({ current: "2026-05-27" }));
const mockTrendsQuery = vi.hoisted(() =>
  vi.fn<(input: unknown, options?: MockQueryOptions) => MockQueryResult<unknown>>(() => ({
    data: undefined,
    isLoading: false,
    error: null,
  })),
);
const mockHeartRateBaselineQuery = vi.hoisted(() =>
  vi.fn<(input: unknown, options?: MockQueryOptions) => MockQueryResult<unknown>>(() => ({
    data: undefined,
    isLoading: false,
    error: null,
  })),
);
const mockInsightsQuery = vi.hoisted(() =>
  vi.fn<(input: unknown, options?: MockQueryOptions) => MockQueryResult<unknown[]>>(() => ({
    data: [],
    isLoading: false,
    isFetched: true,
    error: null,
  })),
);
const mockFindingsQuery = vi.hoisted(() =>
  vi.fn<(input: unknown, options?: MockQueryOptions) => MockQueryResult<unknown>>(() => ({
    data: undefined,
    isLoading: false,
    error: null,
  })),
);

const findings = insightsFindingsFixture;
const mockDataHealthQuery = vi.hoisted(() =>
  vi.fn<() => MockQueryResult<unknown>>(() => ({ data: undefined, isLoading: false, error: null })),
);
const mockTrainingProgressionStrengthQuery = vi.hoisted(() =>
  vi.fn<() => MockQueryResult<unknown>>(() => ({ data: undefined, isLoading: false, error: null })),
);
const mockDashboardEvidenceOverview = vi.hoisted(() => vi.fn());
const mockHealthStatusBar = vi.hoisted(() => vi.fn());
const mockCaptureDisplayWait = vi.hoisted(() => vi.fn());

vi.mock("../lib/posthog.ts", () => ({
  captureDisplayWait: mockCaptureDisplayWait,
  capturePageLoad: vi.fn(),
}));

vi.mock("../components/DashboardEvidenceOverview.tsx", () => ({
  DashboardEvidenceOverview: (props: {
    healthMonitor?: ReactNode;
    insightError?: ReactNode;
    restingHeartRateError?: Error | null;
    topInsight?: { message?: string } | null;
  }) => {
    mockDashboardEvidenceOverview(props);
    return (
      <section aria-label="Dashboard overview">
        {props.healthMonitor}
        {props.restingHeartRateError ? <div>{props.restingHeartRateError.message}</div> : null}
        {props.topInsight || props.insightError ? (
          <>
            {props.insightError}
            {props.topInsight ? (
              <div>{props.topInsight.message ?? "Sleep consistency + Heart Rate Variability"}</div>
            ) : null}
          </>
        ) : null}
      </section>
    );
  },
}));

vi.mock("../components/HealthStatusBar.tsx", () => ({
  HealthStatusBar: (props: Record<string, unknown>) => {
    mockHealthStatusBar(props);
    return <div>Health status bar</div>;
  },
}));

vi.mock("../components/PageLayout.tsx", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../hooks/useTodayQueryDate.ts", () => ({
  useTodayQueryDate: () => mockTodayQueryDate.current,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

vi.mock("../lib/trpc.ts", () => ({
  trpc: {
    trainingProgression: { strength: { useQuery: mockTrainingProgressionStrengthQuery } },
    dailyMetrics: {
      trends: { useQuery: mockTrendsQuery },
      hrvBaseline: { useQuery: mockHeartRateBaselineQuery },
    },
    insights: {
      compute: { useQuery: mockInsightsQuery },
      findings: { useQuery: mockFindingsQuery },
    },
    processing: {
      status: { useQuery: mockDataHealthQuery },
      dismiss: { useMutation: () => ({ mutate: vi.fn(), isPending: false, error: null }) },
    },
    useUtils: () => ({ processing: { status: { invalidate: vi.fn() } } }),
  },
}));

vi.mock("../lib/unitContext.ts", () => ({
  useUnitConverter: () => new UnitConverter("metric"),
}));

import { Dashboard } from "./Dashboard";

afterEach(cleanup);

describe("Dashboard", () => {
  it("measures the dashboard when delayed insights settle", () => {
    const measure = vi.fn();
    let frames: FrameRequestCallback[] = [];
    vi.stubGlobal("performance", { now: () => 100, measure });
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    mockInsightsQuery.mockReturnValue({
      data: undefined,
      isLoading: true,
      isFetched: false,
      error: null,
    });
    const page = (
      <PageLoadProvider route="/dashboard" startedAt={0} sections={["insights"]}>
        <Dashboard />
      </PageLoadProvider>
    );
    const rendered = render(page);
    const paint = () => {
      const pending = frames;
      frames = [];
      act(() =>
        pending.forEach((callback) => {
          callback(100);
        }),
      );
    };
    paint();
    paint();
    expect(measure).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "Dashboard overview" })).toBeTruthy();
    mockInsightsQuery.mockReturnValue({ data: [], isLoading: false, isFetched: true, error: null });
    rendered.rerender(
      <PageLoadProvider route="/dashboard" startedAt={0} sections={["insights"]}>
        <Dashboard />
      </PageLoadProvider>,
    );
    paint();
    paint();
    expect(measure).toHaveBeenCalledWith(
      "dofek.page.data-ready",
      expect.objectContaining({
        detail: expect.objectContaining({ route: "/dashboard", outcome: "empty" }),
      }),
    );
    rendered.unmount();
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    mockTrendsQuery.mockReturnValue({ data: undefined, isLoading: false, error: null });
    mockHeartRateBaselineQuery.mockReturnValue({ data: undefined, isLoading: false, error: null });
    mockInsightsQuery.mockReturnValue({
      data: [],
      isLoading: false,
      isFetched: true,
      error: null,
    });
    mockDataHealthQuery.mockReturnValue({ data: undefined, isLoading: false, error: null });
    mockFindingsQuery.mockReturnValue({ data: undefined, isLoading: false, error: null });
    mockTrainingProgressionStrengthQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: null,
    });
    mockTodayQueryDate.current = "2026-05-27";
    mockDashboardEvidenceOverview.mockClear();
  });

  it("renders every current finding with one shared metric card", () => {
    mockFindingsQuery.mockReturnValue({
      data: { evaluatedAt: "2026-05-27T12:00:00.000Z", timezone: "UTC", findings },
      isLoading: false,
      error: null,
    });
    render(<Dashboard />);
    const feed = screen.getByRole("region", { name: "Current findings" });
    expect(within(feed).getByRole("heading", { name: "Current findings" })).toBeTruthy();
    expect(within(feed).getByText("As of May 27")).toBeTruthy();
    expect(within(feed).getByRole("heading", { name: "Sleep duration" })).toBeTruthy();
    expect(within(feed).getByRole("article", { name: "Heart rate variability" })).toBeTruthy();
    expect(within(feed).getByRole("region", { name: "Training progression status" })).toBeTruthy();
    expect(mockTrainingProgressionStrengthQuery).not.toHaveBeenCalled();
  });

  it("keeps dated recorded sets available through the findings feed", () => {
    mockFindingsQuery.mockReturnValue({
      data: {
        evaluatedAt: "2026-05-27T12:00:00.000Z",
        timezone: "UTC",
        findings: [
          ...findings.filter((finding) => finding.kind !== "strength_progression"),
          strengthFinding,
        ],
      },
      isLoading: false,
      error: null,
    });
    render(<Dashboard />);
    const status = screen.getByRole("region", { name: "Training progression status" });
    expect(within(status).getByText("More reps at the same weight")).toBeTruthy();
    expect(within(status).queryByText(/Nov 20, 2026/)).toBeNull();
    fireEvent.click(within(status).getByText("See recorded sets"));
    expect(within(status).getByText(/Nov 20, 2026 · 10 reps at/)).toBeTruthy();
  });

  it("schedules findings refresh by account timezone and keeps focus refetch", () => {
    render(<Dashboard />);
    expect(mockFindingsQuery).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({
        refetchOnWindowFocus: true,
        refetchInterval: expect.any(Function),
        trpc: expect.objectContaining({ context: expect.any(Object) }),
      }),
    );
  });

  it("keeps cached findings visible when the refresh fails independently", () => {
    mockFindingsQuery.mockReturnValue({
      data: { evaluatedAt: "2026-05-27T12:00:00.000Z", timezone: "UTC", findings },
      isLoading: false,
      error: new Error("Could not refresh current findings"),
    });
    render(<Dashboard />);
    expect(screen.getByText("Could not refresh current findings")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Current findings" })).toBeTruthy();
  });

  it("omits the findings feed when nothing qualifies or data is unavailable", () => {
    mockFindingsQuery.mockReturnValue({
      data: { evaluatedAt: "2026-05-27T12:00:00.000Z", timezone: "UTC", findings: [] },
      isLoading: false,
      error: null,
    });
    const { unmount } = render(<Dashboard />);
    expect(screen.queryByRole("region", { name: "Current findings" })).toBeNull();
    unmount();

    mockFindingsQuery.mockReturnValue({ data: undefined, isLoading: true, error: null });
    render(<Dashboard />);
    expect(screen.queryByRole("region", { name: "Current findings" })).toBeNull();
  });

  it("shows one notice when dashboard and processing status queries fail from the same offline condition", () => {
    const message = "We couldn't reach the server. Check your connection and try again.";
    mockTrendsQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error(message),
    });
    mockInsightsQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetched: true,
      error: new Error(message),
    });
    mockDataHealthQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error(message),
    });
    mockFindingsQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error(message),
    });

    render(<Dashboard />);

    expect(screen.getAllByText(message)).toHaveLength(1);
    expect(screen.queryByText("Sleep consistency + Heart Rate Variability")).toBeNull();
    expect(mockDashboardEvidenceOverview).toHaveBeenLastCalledWith(
      expect.objectContaining({
        topInsight: undefined,
        insightError: null,
        hideTrendCard: true,
        hideHealthMonitor: true,
      }),
    );
  });

  it("keeps a distinct findings failure visible beside the grouped connection notice", () => {
    const message = "We couldn't reach the server. Check your connection and try again.";
    mockTrendsQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error(message),
    });
    mockDataHealthQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error(message),
    });
    mockFindingsQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error("Current findings unavailable"),
    });

    render(<Dashboard />);

    expect(screen.getByText("Current findings unavailable")).toBeTruthy();
    expect(screen.getAllByText(message)).toHaveLength(1);
  });

  it("keeps a distinct resting heart rate failure visible when other queries share an offline failure", () => {
    const message = "We couldn't reach the server. Check your connection and try again.";
    const chartError = new Error("Heart rate service unavailable.");
    mockTrendsQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error(message),
    });
    mockInsightsQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetched: true,
      error: new Error(message),
    });
    mockHeartRateBaselineQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: chartError,
    });
    mockDataHealthQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error(message),
    });

    render(<Dashboard />);

    expect(screen.getByText("Heart rate service unavailable.")).toBeTruthy();
    expect(screen.getAllByText(message)).toHaveLength(1);
    expect(mockDashboardEvidenceOverview).toHaveBeenLastCalledWith(
      expect.objectContaining({ hideTrendCard: false, restingHeartRateError: chartError }),
    );
  });

  it("keeps a distinct insight failure visible beside the grouped connection notice", () => {
    const message = "We couldn't reach the server. Check your connection and try again.";
    mockTrendsQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error(message),
    });
    mockInsightsQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetched: true,
      error: new Error("Insight service unavailable"),
    });
    mockDataHealthQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error(message),
    });

    render(<Dashboard />);

    expect(screen.getByText("Insight service unavailable")).toBeTruthy();
    expect(screen.queryByText("Sleep consistency + Heart Rate Variability")).toBeNull();
    expect(screen.getAllByText(message)).toHaveLength(1);
    expect(mockDashboardEvidenceOverview).toHaveBeenLastCalledWith(
      expect.objectContaining({
        topInsight: undefined,
        insightError: expect.anything(),
      }),
    );
  });

  it("passes through the canonical server health status without recalculating it", () => {
    const restingHeartRateStatus = {
      metric: "resting_heart_rate" as const,
      label: "Resting Heart Rate",
      value: 55,
      valueText: null,
      baseline: 56.2,
      baselineText: null,
      sampleDeviation: 3.1,
      deviation: -0.39,
      direction: "below" as const,
      intent: "lower" as const,
      statusToken: "moving_as_intended" as const,
      statusColor: "positive" as const,
      statusLabel: "Moving as intended",
      evaluationRule: "Below your baseline, where lower values support this metric",
      explanation: "Resting Heart Rate is below your baseline.",
      provenance: null,
      comparison: null,
      baselineProgress: {
        requiredObservationDays: 3,
        observedObservationDays: 3,
        hasMeasurableVariation: true,
        blocker: null,
        requirement:
          "A current value plus at least 2 more recorded days with measurable variation.",
        summary: "Resting Heart Rate baseline is ready.",
        action: "No action needed.",
      },
    };
    mockTrendsQuery.mockReturnValue({
      data: {
        avg_hrv: 43.8,
        avg_resting_hr: 56.2,
        avg_spo2: null,
        avg_steps: null,
        avg_skin_temp: null,
        stddev_hrv: 7.5,
        stddev_resting_hr: 3.1,
        stddev_spo2: null,
        stddev_steps: null,
        stddev_skin_temp: null,
        latest_hrv: 48,
        latest_resting_hr: 55,
        latest_spo2: null,
        latest_steps: null,
        latest_skin_temp: null,
        latest_date: "2025-03-15",
        restingHeartRateTrendLabel: "below average",
        baselineRelative: [],
        healthStatus: [restingHeartRateStatus],
      },
      isLoading: false,
      error: null,
    });
    render(<Dashboard />);

    expect(mockHealthStatusBar).toHaveBeenLastCalledWith(
      expect.objectContaining({ metrics: [restingHeartRateStatus] }),
    );
  });

  it("uses a 90-day evidence window and refreshes insights on window focus", () => {
    render(<Dashboard />);

    const overviewRange = { days: 90, endDate: "2026-05-27" };
    expect(mockTrendsQuery).toHaveBeenCalledWith(
      { ...overviewRange, includeSleepDuration: true },
      expect.any(Object),
    );
    expect(mockHeartRateBaselineQuery).toHaveBeenCalledWith(overviewRange, expect.any(Object));
    expect(mockInsightsQuery).toHaveBeenCalledWith(
      overviewRange,
      expect.objectContaining({ refetchOnWindowFocus: true }),
    );
    expect(mockFindingsQuery).toHaveBeenCalledWith(undefined, expect.any(Object));
    const contexts = [
      mockTrendsQuery.mock.calls.at(-1)?.[1]?.trpc?.context,
      mockHeartRateBaselineQuery.mock.calls.at(-1)?.[1]?.trpc?.context,
      mockInsightsQuery.mock.calls.at(-1)?.[1]?.trpc?.context,
      mockFindingsQuery.mock.calls.at(-1)?.[1]?.trpc?.context,
    ];
    expect(contexts.map((context) => context?.overviewDemand)).toEqual([
      "waiting",
      "waiting",
      "refresh",
      "waiting",
    ]);
    expect(new Set(contexts).size).toBe(4);
    expect(mockDashboardEvidenceOverview).toHaveBeenCalledWith(
      expect.objectContaining({ days: 90, endDate: "2026-05-27" }),
    );
  });

  it("renders the server-authored sleep duration card from the opted-in trends query", () => {
    const sleepDurationStatus = {
      metric: "sleep_duration" as const,
      label: "Sleep Duration",
      value: 465,
      valueText: "7h 45m",
      baseline: 415,
      baselineText: "6h 55m",
      sampleDeviation: 26.46,
      deviation: 1.89,
      direction: "above" as const,
      intent: "neutral" as const,
      statusToken: "notable_deviation" as const,
      statusColor: "warning" as const,
      statusLabel: "Notably above baseline",
      evaluationRule:
        "Outside your usual range: 1 to less than 2 standard deviations from baseline",
      explanation: "Sleep Duration is above your usual range.",
      provenance: {
        latestDate: "2026-05-27",
        sourceProviders: ["whoop"],
        observedDays: 4,
        windowDays: 30,
      },
      comparison: null,
      baselineProgress: {
        requiredObservationDays: 3,
        observedObservationDays: 4,
        hasMeasurableVariation: true,
        blocker: null,
        requirement:
          "A current value plus at least 2 more recorded days with measurable variation.",
        summary: "Sleep Duration baseline is ready.",
        action: "No action needed.",
      },
    };
    mockTrendsQuery.mockReturnValue({
      data: {
        avg_hrv: null,
        avg_resting_hr: null,
        avg_spo2: null,
        avg_steps: null,
        avg_skin_temp: null,
        stddev_hrv: null,
        stddev_resting_hr: null,
        stddev_spo2: null,
        stddev_steps: null,
        stddev_skin_temp: null,
        latest_hrv: null,
        latest_resting_hr: null,
        latest_spo2: null,
        latest_steps: null,
        latest_skin_temp: null,
        latest_date: "2026-05-27",
        restingHeartRateTrendLabel: "Waiting for baseline",
        baselineRelative: [],
        healthStatus: [sleepDurationStatus],
      },
      isLoading: false,
      error: null,
    });

    render(<Dashboard />);

    expect(mockTrendsQuery).toHaveBeenCalledWith(
      {
        days: 90,
        endDate: "2026-05-27",
        includeSleepDuration: true,
      },
      expect.any(Object),
    );
    expect(mockTrendsQuery.mock.calls.at(-1)?.[1]?.trpc?.context?.overviewDemand).toBe("refresh");
    expect(mockHealthStatusBar).toHaveBeenLastCalledWith(
      expect.objectContaining({ metrics: [sleepDurationStatus] }),
    );
  });

  it("shows data readiness when dashboard summaries are stale", () => {
    mockDataHealthQuery.mockReturnValue({
      data: {
        overallStatus: "delayed",
        generatedAt: "2026-06-30T08:00:00.000Z",
        scope: {
          providerId: null,
          datasets: ["activity", "sleep", "recovery", "training", "body"],
        },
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
      },
      isLoading: false,
      error: null,
    });

    render(<Dashboard />);

    expect(mockDataHealthQuery).toHaveBeenCalledWith(
      {
        datasets: ["activity", "sleep", "recovery", "training", "body"],
      },
      expect.any(Object),
    );
    expect(
      screen.getByText("Recomputing daily metrics is taking longer than expected", {
        selector: "span",
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("progressbar", {
        name: "Recomputing daily metrics is taking longer than expected",
      }),
    ).toBeTruthy();
  });

  it("uses a compact error panel while a cached insight stays visible", () => {
    mockInsightsQuery.mockReturnValue({
      data: [
        {
          id: "cached-insight",
          type: "correlation",
          confidence: "strong",
          metric: "Heart Rate Variability",
          action: "Sleep consistency",
          message: "Cached sleep consistency relationship",
          detail: "90-day correlation",
          whenTrue: { mean: 1, n: 90 },
          whenFalse: { mean: 0, n: 90 },
          effectSize: 0.72,
          pValue: 0.01,
        },
      ],
      isLoading: false,
      isFetched: true,
      error: new Error("Insight service unavailable"),
    });

    render(<Dashboard />);

    expect(screen.getByTestId("query-state-error").style.minHeight).toBe("72px");
  });

  it("uses a loading panel while insights are loading", () => {
    mockInsightsQuery.mockReturnValue({
      data: undefined,
      isLoading: true,
      isFetched: false,
      error: null,
    });

    render(<Dashboard />);

    expect(screen.getByTestId("query-state-loading")).toBeTruthy();
    expect(screen.queryByText("Sleep consistency + Heart Rate Variability")).toBeNull();
  });

  it("omits the relationship card when insights settle empty and keeps Overview visible", () => {
    render(<Dashboard />);

    expect(
      screen.queryByText("No relationships met the evidence threshold for this period."),
    ).toBeNull();
    expect(screen.queryByText("Sleep consistency + Heart Rate Variability")).toBeNull();
    expect(screen.queryByTestId("query-state-empty")).toBeNull();
    expect(screen.getByRole("region", { name: "Dashboard overview" })).toBeTruthy();
    expect(screen.getByText("Health status bar")).toBeTruthy();
    expect(mockDashboardEvidenceOverview).toHaveBeenLastCalledWith(
      expect.objectContaining({ topInsight: undefined, insightError: null }),
    );
  });

  it("omits the relationship card when only insufficient insights are available", () => {
    mockInsightsQuery.mockReturnValue({
      data: [
        {
          id: "insufficient-insight",
          type: "correlation",
          confidence: "insufficient",
          metric: "Heart Rate Variability",
          action: "Sleep consistency",
          message: "Insufficient sleep consistency relationship",
          detail: "Too few paired days",
          whenTrue: { mean: 1, n: 2 },
          whenFalse: { mean: 0, n: 2 },
          effectSize: 0.1,
          pValue: 0.5,
        },
      ],
      isLoading: false,
      isFetched: true,
      error: null,
    });

    render(<Dashboard />);

    expect(
      screen.queryByText("No relationships met the evidence threshold for this period."),
    ).toBeNull();
    expect(screen.queryByText("Insufficient sleep consistency relationship")).toBeNull();
    expect(screen.getByRole("region", { name: "Dashboard overview" })).toBeTruthy();
    expect(screen.getByText("Health status bar")).toBeTruthy();
    expect(mockDashboardEvidenceOverview).toHaveBeenLastCalledWith(
      expect.objectContaining({ topInsight: undefined, insightError: null }),
    );
  });

  it("passes server-smoothed resting heart rate chart points into the dashboard overview", () => {
    mockTrendsQuery.mockReturnValue({
      data: {
        avg_hrv: 43.8,
        avg_resting_hr: 56.2,
        avg_spo2: null,
        avg_steps: null,
        avg_skin_temp: null,
        stddev_hrv: 7.5,
        stddev_resting_hr: 3.1,
        stddev_spo2: null,
        stddev_steps: null,
        stddev_skin_temp: null,
        latest_hrv: 48,
        latest_resting_hr: 55,
        latest_spo2: null,
        latest_steps: null,
        latest_skin_temp: null,
        latest_date: "2026-05-27",
        restingHeartRateTrendLabel: "below average",
        baselineRelative: [],
        healthStatus: [],
      },
      isLoading: false,
      error: null,
    });
    mockHeartRateBaselineQuery.mockReturnValue({
      data: [
        { date: "2026-05-24", resting_hr: 60, resting_hr_mean_7d: null },
        { date: "2026-05-25", resting_hr: 64, resting_hr_mean_7d: 57.2 },
        { date: "2026-05-26", resting_hr: null, resting_hr_mean_7d: 57.2 },
        { date: "2026-05-27", resting_hr: 55, resting_hr_mean_7d: 56.5 },
      ],
      isLoading: false,
      error: null,
    });

    render(<Dashboard />);

    expect(mockDashboardEvidenceOverview).toHaveBeenCalledWith(
      expect.objectContaining({
        trend: expect.objectContaining({
          latestRestingHeartRate: 55,
          averageRestingHeartRate: 56.2,
          restingHeartRatePoints: [
            { date: "2026-05-25", value: 57.2 },
            { date: "2026-05-27", value: 56.5 },
          ],
        }),
        restingHeartRateLoading: false,
        restingHeartRateError: null,
      }),
    );
  });

  it("passes resting heart rate baseline loading and error states into the overview", () => {
    const chartError = new Error("Baseline unavailable.");
    mockHeartRateBaselineQuery.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: chartError,
    });

    render(<Dashboard />);

    expect(mockDashboardEvidenceOverview).toHaveBeenCalledWith(
      expect.objectContaining({
        restingHeartRateLoading: true,
        restingHeartRateError: chartError,
      }),
    );
  });

  it("keeps cached health status visible during a background refresh error", () => {
    mockTrendsQuery.mockReturnValue({
      data: {
        avg_hrv: 43.8,
        avg_resting_hr: 56.2,
        avg_spo2: null,
        avg_steps: null,
        avg_skin_temp: null,
        stddev_hrv: 7.5,
        stddev_resting_hr: 3.1,
        stddev_spo2: null,
        stddev_steps: null,
        stddev_skin_temp: null,
        latest_hrv: 48,
        latest_resting_hr: 55,
        latest_spo2: null,
        latest_steps: null,
        latest_skin_temp: null,
        latest_date: "2026-05-27",
        restingHeartRateTrendLabel: "below average",
        baselineRelative: [],
        healthStatus: [],
      },
      isLoading: false,
      error: new Error("Health status refresh failed."),
    });

    render(<Dashboard />);

    expect(screen.getByText("Health status bar")).toBeTruthy();
    expect(screen.getByText("Health status refresh failed.")).toBeTruthy();
  });

  it("captures display wait when trends load slowly while visible", () => {
    mockCaptureDisplayWait.mockClear();
    let now = 0;
    vi.stubGlobal("performance", { now: () => now });

    mockTrendsQuery.mockReturnValue({
      data: undefined,
      isLoading: true,
      isFetching: true,
      status: "pending",
      fetchStatus: "fetching",
      isPlaceholderData: false,
      error: null,
    });
    const rendered = render(<Dashboard />);
    now = 1500;
    mockTrendsQuery.mockReturnValue({
      data: {
        avg_hrv: 43.8,
        avg_resting_hr: 56.2,
        avg_spo2: null,
        avg_steps: null,
        avg_skin_temp: null,
        stddev_hrv: 7.5,
        stddev_resting_hr: 3.1,
        stddev_spo2: null,
        stddev_steps: null,
        stddev_skin_temp: null,
        latest_hrv: 48,
        latest_resting_hr: 55,
        latest_spo2: null,
        latest_steps: null,
        latest_skin_temp: null,
        latest_date: "2026-05-27",
        restingHeartRateTrendLabel: "below average",
        baselineRelative: [],
        healthStatus: [],
      },
      isLoading: false,
      isFetching: false,
      status: "success",
      fetchStatus: "idle",
      isPlaceholderData: false,
      error: null,
    });

    rendered.rerender(<Dashboard />);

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
    ["overview-insights", mockInsightsQuery],
    ["overview-baseline", mockHeartRateBaselineQuery],
  ] as const)("captures a no-data wait for %s", (surface, query) => {
    mockCaptureDisplayWait.mockClear();
    let now = 0;
    vi.stubGlobal("performance", { now: () => now });
    const pending = {
      data: undefined,
      isLoading: true,
      isFetching: true,
      isFetched: false,
      status: "pending",
      fetchStatus: "fetching",
      isPlaceholderData: false,
      error: null,
    } as const;
    const settled: MockQueryResult<unknown[]> = {
      data: [],
      isLoading: false,
      isFetching: false,
      isFetched: true,
      status: "success",
      fetchStatus: "idle",
      isPlaceholderData: false,
      error: null,
    };
    query.mockReturnValue(pending);
    const rendered = render(<Dashboard />);
    now = 1500;
    query.mockReturnValue(settled);
    rendered.rerender(<Dashboard />);
    expect(mockCaptureDisplayWait).toHaveBeenCalledWith({
      surface,
      state: "waiting",
      outcome: "ready",
      duration: "1-2s",
    });
    rendered.unmount();
    vi.unstubAllGlobals();
  });

  it("suppresses waits during a cached refresh across all Overview queries", () => {
    mockCaptureDisplayWait.mockClear();
    let now = 0;
    vi.stubGlobal("performance", { now: () => now });
    const refreshing = {
      isLoading: false,
      isFetching: true,
      status: "success",
      fetchStatus: "fetching",
      isPlaceholderData: false,
      error: null,
    } as const;
    mockTrendsQuery.mockReturnValue({ ...refreshing, data: null });
    mockInsightsQuery.mockReturnValue({ ...refreshing, data: [], isFetched: true });
    mockHeartRateBaselineQuery.mockReturnValue({ ...refreshing, data: [] });
    const rendered = render(<Dashboard />);
    now = 1500;
    rendered.unmount();
    expect(mockCaptureDisplayWait).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("captures display wait when processing status settles while visible", () => {
    mockCaptureDisplayWait.mockClear();
    let now = 0;
    vi.stubGlobal("performance", { now: () => now });

    mockDataHealthQuery.mockReturnValue({
      data: undefined,
      isLoading: true,
      isFetched: false,
      status: "pending",
      fetchStatus: "fetching",
      error: null,
    });
    const rendered = render(<Dashboard />);
    now = 1500;
    mockDataHealthQuery.mockReturnValue({
      data: { overallStatus: "ready" },
      isLoading: false,
      isFetched: true,
      status: "success",
      fetchStatus: "idle",
      error: null,
    });

    rendered.rerender(<Dashboard />);

    expect(mockCaptureDisplayWait).toHaveBeenCalledTimes(1);
    expect(mockCaptureDisplayWait).toHaveBeenCalledWith({
      surface: "overview-processing",
      state: "waiting",
      outcome: "ready",
      duration: "1-2s",
    });
    rendered.unmount();
    vi.unstubAllGlobals();
  });
});
