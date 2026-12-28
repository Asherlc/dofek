/** @vitest-environment jsdom */

import { chartColors } from "@dofek/scoring/colors";
import { focusManager } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted<{
  correlationData: Record<string, unknown> | undefined;
  correlationError: Error | null;
  correlationLoading: boolean;
  observationData: Record<string, unknown> | undefined;
  observationPages: Record<string, Record<string, unknown>>;
  observationInputs: Array<Record<string, unknown>>;
  metricsData:
    | Array<{
        id: string;
        label: string;
        unit: string;
        domain: string;
        description: string;
        availabilityDescription: string;
      }>
    | undefined;
  metricsError: Error | null;
  observationsError: Error | null;
  observationsLoading: boolean;
  correlationFetching: boolean;
  observationsFetching: boolean;
  chartOption: Record<string, unknown> | undefined;
}>(() => ({
  correlationData: {},
  correlationError: null,
  correlationLoading: false,
  observationData: {},
  observationPages: {},
  observationInputs: [],
  metricsData: undefined,
  metricsError: null,
  observationsError: null,
  observationsLoading: false,
  correlationFetching: false,
  observationsFetching: false,
  chartOption: undefined,
}));

let clockNow = 0;
const telemetry = vi.hoisted(() => ({ captureDisplayWait: vi.fn() }));

vi.mock("../lib/posthog.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/posthog.ts")>()),
  captureDisplayWait: telemetry.captureDisplayWait,
}));

vi.mock("@dofek/format/format", () => ({
  formatNumber: (value: number, precision = 1) => value.toFixed(precision),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    params,
  }: {
    children: ReactNode;
    to: string;
    params?: Record<string, string>;
  }) => <a href={to === "/activity/$id" ? `/activity/${params?.id ?? ""}` : to}>{children}</a>,
}));

vi.mock("../components/ChartDescriptionTooltip.tsx", () => ({
  ChartDescriptionTooltip: () => null,
}));

vi.mock("../components/DofekChart.tsx", () => ({
  ChartRangeProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  DofekChart: ({ option }: { option: Record<string, unknown> }) => {
    state.chartOption = option;
    return <div data-testid="scatter-plot" data-option={JSON.stringify(option)} />;
  },
}));

vi.mock("../components/PageLayout.tsx", () => ({
  PageLayout: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

vi.mock("../components/QueryStatePanel.tsx", () => ({
  QueryStatePanel: ({ error }: { error?: Error }) => <div>{error?.message}</div>,
}));

vi.mock("../components/TimeRangeSelector.tsx", () => ({
  TimeRangeSelector: () => null,
}));

vi.mock("../lib/trpc.ts", () => ({
  trpc: {
    correlation: {
      metrics: {
        useQuery: () => ({
          data: state.metricsData,
          error: state.metricsError,
          isError: state.metricsError !== null,
        }),
      },
      computeV2: {
        useQuery: () => ({
          data: state.correlationData,
          error: state.correlationError,
          isError: state.correlationError !== null,
          isLoading: state.correlationLoading,
          status: state.correlationError ? "error" : state.correlationData ? "success" : "pending",
          fetchStatus: state.correlationFetching ? "fetching" : "idle",
          isPlaceholderData: false,
        }),
      },
      observations: {
        useQuery: (input: Record<string, unknown>) => {
          state.observationInputs.push(input);
          const cursor = typeof input.cursor === "string" ? input.cursor : "first";
          const data = state.observationPages[cursor] ?? state.observationData;
          return {
            data,
            error: state.observationsError,
            isError: state.observationsError !== null,
            isLoading: state.observationsLoading,
            status: state.observationsError ? "error" : data ? "success" : "pending",
            fetchStatus: state.observationsFetching ? "fetching" : "idle",
            isPlaceholderData: false,
          };
        },
      },
    },
  },
}));

function getTooltipFormatter(
  option: Record<string, unknown> | undefined,
): (params: unknown) => string {
  const tooltip = option?.tooltip;
  if (!tooltip || typeof tooltip !== "object") {
    throw new Error("Scatter plot tooltip was not configured");
  }
  const formatter = Reflect.get(tooltip, "formatter");
  if (typeof formatter !== "function") {
    throw new Error("Scatter plot tooltip formatter was not configured");
  }
  return (params) => String(formatter(params));
}

describe("CorrelationExplorerPage", () => {
  beforeEach(() => {
    clockNow = 0;
    focusManager.setFocused(undefined);
    state.correlationFetching = false;
    state.observationsFetching = false;
    telemetry.captureDisplayWait.mockClear();
    state.correlationError = null;
    state.correlationLoading = false;
    state.metricsError = null;
    state.observationsError = null;
    state.observationsLoading = false;
    state.chartOption = undefined;
    state.metricsData = [
      {
        id: "protein",
        label: "Protein",
        unit: "g",
        domain: "nutrition",
        description: "Protein intake",
        availabilityDescription: "Needs a complete, resolved daily nutrition record.",
      },
      {
        id: "hrv",
        label: "Heart Rate Variability",
        unit: "ms",
        domain: "recovery",
        description: "Heart rate variability",
        availabilityDescription: "Needs a daily recovery measurement.",
      },
      {
        id: "weight",
        label: "Weight",
        unit: "kg",
        domain: "body",
        description: "Body weight",
        availabilityDescription: "Needs a body-weight measurement.",
      },
    ];
    state.correlationData = {
      analysisVersion: 2,
      availability: "insufficient",
      epistemicStatus: { kind: "unavailable", label: "Unavailable" },
      dataPoints: [],
      sampleCount: 0,
      additionalSamplesRequired: 5,
      coverage: {
        selectedDayCount: 90,
        eligiblePairDayCount: 90,
        observedXDayCount: 40,
        observedYDayCount: 35,
        pairedDayCount: 0,
        missingPairDayCount: 90,
      },
      uncertainty: {
        availability: "unavailable",
        method: "circular_moving_block_bootstrap",
        level: 0.95,
        blockLength: 5,
        requestedReplicateCount: 2_000,
        attemptedReplicateCount: 0,
        validReplicateCount: 0,
        reason: "insufficient_pairs",
      },
      insight:
        "Insufficient data to describe the relationship between Protein and Heart Rate Variability.",
      interpretationWarning:
        "Measurements often persist from one day to the next (autocorrelation) or share a time trend. Either pattern can create a strong correlation without a direct relationship, so use this result to form a hypothesis—not a conclusion.",
    };
    state.observationData = { items: [], totalCount: 0, nextCursor: null };
    state.observationPages = {};
    state.observationInputs = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    focusManager.setFocused(undefined);
  });

  it("records anonymous result and visible observation waits after each becomes usable", async () => {
    clockNow = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clockNow);
    const cachedResult = state.correlationData;
    state.correlationData = undefined;
    state.observationData = undefined;
    state.correlationFetching = true;
    state.observationsFetching = true;
    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    const view = render(<CorrelationExplorerPage />);

    clockNow = 1200;
    state.correlationData = cachedResult;
    state.correlationFetching = false;
    view.rerender(<CorrelationExplorerPage />);
    expect(telemetry.captureDisplayWait).toHaveBeenCalledTimes(1);

    clockNow = 1350;
    state.observationData = { items: [], totalCount: 0, nextCursor: null };
    state.observationsFetching = false;
    view.rerender(<CorrelationExplorerPage />);

    expect(telemetry.captureDisplayWait.mock.calls).toEqual([
      [{ surface: "correlation-result", state: "waiting", outcome: "ready", duration: "1-2s" }],
      [
        {
          surface: "correlation-observations",
          state: "waiting",
          outcome: "ready",
          duration: "0.1-1s",
        },
      ],
    ]);
  });

  it("records a refresh with cached usable data and an interrupted inactive wait", async () => {
    vi.spyOn(performance, "now").mockImplementation(() => clockNow);
    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    state.correlationFetching = true;
    state.observationsFetching = true;
    const view = render(<CorrelationExplorerPage />);
    clockNow = 150;
    state.correlationFetching = false;
    state.observationsFetching = false;
    view.rerender(<CorrelationExplorerPage />);
    expect(telemetry.captureDisplayWait.mock.calls).toEqual([
      [{ surface: "correlation-result", state: "refresh", outcome: "ready", duration: "0.1-1s" }],
      [
        {
          surface: "correlation-observations",
          state: "refresh",
          outcome: "ready",
          duration: "0.1-1s",
        },
      ],
    ]);

    telemetry.captureDisplayWait.mockClear();
    state.correlationFetching = true;
    view.rerender(<CorrelationExplorerPage />);
    clockNow = 300;
    act(() => {
      focusManager.setFocused(false);
      view.rerender(<CorrelationExplorerPage />);
    });
    expect(telemetry.captureDisplayWait).toHaveBeenCalledWith({
      surface: "correlation-result",
      state: "refresh",
      outcome: "interrupted",
      duration: "0.1-1s",
    });
    clockNow = 450;
    state.correlationFetching = false;
    view.rerender(<CorrelationExplorerPage />);
    expect(telemetry.captureDisplayWait).toHaveBeenCalledWith({
      surface: "correlation-result",
      state: "inactive",
      outcome: "ready",
      duration: "0.1-1s",
    });
  });

  it("interrupts cached refresh waits when the selected lag changes", async () => {
    clockNow = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clockNow);
    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    state.correlationFetching = true;
    state.observationsFetching = true;
    render(<CorrelationExplorerPage />);

    clockNow = 150;
    state.correlationFetching = false;
    state.observationsFetching = false;
    fireEvent.click(screen.getByRole("button", { name: "+1 calendar day" }));

    expect(telemetry.captureDisplayWait.mock.calls).toEqual([
      [
        {
          surface: "correlation-result",
          state: "refresh",
          outcome: "interrupted",
          duration: "0.1-1s",
        },
      ],
      [
        {
          surface: "correlation-observations",
          state: "refresh",
          outcome: "interrupted",
          duration: "0.1-1s",
        },
      ],
    ]);
  });

  it("prevents selecting the metric already used on the opposite axis", async () => {
    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    render(<CorrelationExplorerPage />);

    const proteinOptions = screen.getAllByRole("option", { name: "Protein (g)" });
    const heartRateVariabilityOptions = screen.getAllByRole("option", {
      name: "Heart Rate Variability (ms)",
    });

    expect(proteinOptions[0]).not.toBeDisabled();
    expect(proteinOptions[1]).toBeDisabled();
    expect(heartRateVariabilityOptions[0]).toBeDisabled();
    expect(heartRateVariabilityOptions[1]).not.toBeDisabled();
  });

  it("supports searching metrics and explains availability before selection", async () => {
    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    render(<CorrelationExplorerPage />);

    expect(screen.getByRole("searchbox", { name: "Search X axis metrics" })).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "Search Y axis metrics" })).toBeInTheDocument();
    expect(screen.getAllByText("Needs a complete, resolved daily nutrition record.")).toHaveLength(
      1,
    );
    expect(screen.getAllByRole("option", { name: "Protein (g)" })).toHaveLength(2);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search Y axis metrics" }), {
      target: { value: "protein" },
    });

    const yAxisSelect = screen.getByLabelText("Y axis");
    expect(within(yAxisSelect).getByRole("option", { name: "Protein (g)" })).toBeInTheDocument();
    expect(
      within(yAxisSelect).getByRole("option", { name: "Heart Rate Variability (ms)" }),
    ).toBeInTheDocument();
    expect(within(yAxisSelect).queryByRole("option", { name: "Weight (kg)" })).toBeNull();
  });

  it("keeps the explorer legible when no metric metadata is available", async () => {
    state.metricsData = [];

    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    render(<CorrelationExplorerPage />);

    expect(screen.getAllByRole("option", { name: "No matching metrics" })).toHaveLength(2);
    expect(screen.getByText("X vs Y on the same calendar day")).toBeTruthy();
  });

  it("renders the specific server error when a request is rejected", async () => {
    state.correlationData = undefined;
    state.correlationError = new Error("Choose two different metrics to compare.");

    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    render(<CorrelationExplorerPage />);

    expect(screen.getByText("Choose two different metrics to compare.")).toBeTruthy();
  });

  it("shows the metric query error and results loading state", async () => {
    state.metricsError = new Error("Metric definitions are unavailable.");
    state.correlationData = undefined;
    state.correlationLoading = true;

    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    const { container } = render(<CorrelationExplorerPage />);

    expect(screen.getByText("Metric definitions are unavailable.")).toBeTruthy();
    expect(container.querySelectorAll(".animate-pulse")).toHaveLength(2);
  });

  it("shows the observations query error alongside a completed correlation", async () => {
    state.observationsError = new Error("Paired observations could not be loaded.");

    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    render(<CorrelationExplorerPage />);

    expect(screen.getByText("Paired observations could not be loaded.")).toBeTruthy();
  });

  it("shows an observations loading placeholder instead of stale table controls", async () => {
    state.observationsLoading = true;

    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    const { container } = render(<CorrelationExplorerPage />);

    expect(container.querySelectorAll(".animate-pulse")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Next observation page" })).toBeNull();
  });

  it("does not render an observations table before its query has data", async () => {
    state.observationData = undefined;

    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    render(<CorrelationExplorerPage />);

    expect(screen.queryByRole("heading", { name: "Paired Observations" })).toBeNull();
  });

  it("shows sample requirements without inferential statistics when data is insufficient", async () => {
    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    render(<CorrelationExplorerPage />);

    expect(screen.getByText("n = 0")).toBeTruthy();
    expect(screen.getByText("Unavailable")).toBeTruthy();
    expect(screen.getByText("5 more paired calendar days needed")).toBeTruthy();
    expect(screen.getByText("90 selected")).toBeTruthy();
    expect(screen.getByText("90 missing pairs")).toBeTruthy();
    expect(screen.queryByText(/block-bootstrap interval: .* to /)).toBeNull();
    expect(screen.queryByText(/Spearman/)).toBeNull();
    expect(screen.queryByText(/Pearson/)).toBeNull();
    expect(screen.queryByText(/R²/)).toBeNull();
    expect(screen.queryByText(/^p =/)).toBeNull();
  });

  it("uses singular sample wording when one additional sample is required", async () => {
    state.correlationData = {
      ...state.correlationData,
      sampleCount: 4,
      additionalSamplesRequired: 1,
    };

    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    render(<CorrelationExplorerPage />);

    expect(screen.getByText("1 more paired calendar day needed")).toBeTruthy();
    expect(screen.queryByText("1 more paired calendar days needed")).toBeNull();
  });

  it("shows coverage, dependence-aware uncertainty, and server-computed effect estimates", async () => {
    state.correlationData = {
      analysisVersion: 2,
      availability: "available",
      epistemicStatus: { kind: "associated", label: "Associated" },
      spearmanRho: 0.75,
      regression: { slope: 1, intercept: 0, rSquared: 0.49 },
      dataPoints: [],
      sampleCount: 60,
      coverage: {
        selectedDayCount: 90,
        eligiblePairDayCount: 89,
        observedXDayCount: 70,
        observedYDayCount: 65,
        pairedDayCount: 60,
        missingPairDayCount: 29,
      },
      uncertainty: {
        availability: "available",
        method: "circular_moving_block_bootstrap",
        level: 0.95,
        blockLength: 5,
        requestedReplicateCount: 2_000,
        attemptedReplicateCount: 2_050,
        validReplicateCount: 2_000,
        lower: 0.42,
        upper: 0.86,
      },
      xStats: { mean: 100, median: 100, stddev: 5, min: 90, max: 110, n: 60 },
      yStats: { mean: 50, median: 50, stddev: 3, min: 45, max: 55, n: 60 },
      insight: "Protein and Heart Rate Variability move together.",
    };

    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    render(<CorrelationExplorerPage />);

    expect(screen.getByText("Spearman rho = 0.75")).toBeTruthy();
    expect(screen.getByText("Associated")).toBeTruthy();
    expect(screen.getByText("95% block-bootstrap interval: 0.42 to 0.86")).toBeTruthy();
    expect(screen.getByText("Slope = 1.000 ms per g")).toBeTruthy();
    expect(screen.getByText("R² = 0.490")).toBeTruthy();
    expect(screen.getByText("60 paired")).toBeTruthy();
    expect(screen.getByText("29 missing pairs")).toBeTruthy();
    expect(screen.queryByText(/Pearson/)).toBeNull();
    expect(screen.queryByText(/^p =/)).toBeNull();
    expect(screen.queryByText("Early signal")).toBeNull();
  });

  it("reports unavailable correlation estimates without inventing a trend", async () => {
    state.correlationData = {
      analysisVersion: 2,
      availability: "available",
      epistemicStatus: { kind: "associated", label: "Associated" },
      spearmanRho: null,
      regression: { slope: null, intercept: null, rSquared: null },
      dataPoints: [
        { x: 1, y: 2, date: "2025-01-01" },
        { x: 2, y: 3, date: "2025-01-02" },
      ],
      sampleCount: 5,
      coverage: {
        selectedDayCount: 5,
        eligiblePairDayCount: 5,
        observedXDayCount: 5,
        observedYDayCount: 5,
        pairedDayCount: 5,
        missingPairDayCount: 0,
      },
      uncertainty: {
        availability: "available",
        method: "circular_moving_block_bootstrap",
        level: 0.95,
        blockLength: 2,
        requestedReplicateCount: 2_000,
        attemptedReplicateCount: 2_000,
        validReplicateCount: 2_000,
        lower: 0.2,
        upper: 0.9,
      },
      xStats: { mean: 1.5, median: 1.5, stddev: 0.5, min: 1, max: 2, n: 5 },
      yStats: { mean: 2.5, median: 2.5, stddev: 0.5, min: 2, max: 3, n: 5 },
      insight: "The metrics move together.",
    };

    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    render(<CorrelationExplorerPage />);

    expect(screen.getByText("Spearman rho not estimable")).toBeTruthy();
    expect(screen.queryByText(/Slope =/)).toBeNull();
    expect(screen.queryByText(/R²/)).toBeNull();
    const option = JSON.parse(screen.getByTestId("scatter-plot").dataset.option ?? "{}");
    expect(option.series).toHaveLength(1);
  });

  it("uses a neutral trend color without legacy confidence styling", async () => {
    state.correlationData = {
      analysisVersion: 2,
      availability: "available",
      epistemicStatus: { kind: "associated", label: "Associated" },
      spearmanRho: -0.75,
      regression: { slope: -1, intercept: 3, rSquared: 0.49 },
      dataPoints: [
        { x: 1, y: 2, date: "2025-01-01" },
        { x: 2, y: 1, date: "2025-01-02" },
      ],
      sampleCount: 5,
      coverage: {
        selectedDayCount: 5,
        eligiblePairDayCount: 5,
        observedXDayCount: 5,
        observedYDayCount: 5,
        pairedDayCount: 5,
        missingPairDayCount: 0,
      },
      uncertainty: {
        availability: "available",
        method: "circular_moving_block_bootstrap",
        level: 0.95,
        blockLength: 2,
        requestedReplicateCount: 2_000,
        attemptedReplicateCount: 2_000,
        validReplicateCount: 2_000,
        lower: -1,
        upper: -0.2,
      },
      xStats: { mean: 1.5, median: 1.5, stddev: 0.5, min: 1, max: 2, n: 5 },
      yStats: { mean: 1.5, median: 1.5, stddev: 0.5, min: 1, max: 2, n: 5 },
      insight: "The metrics move in opposite directions.",
    };

    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    render(<CorrelationExplorerPage />);

    expect(screen.queryByText("Strong")).toBeNull();
    const option = JSON.parse(screen.getByTestId("scatter-plot").dataset.option ?? "{}");
    expect(option.series[1].lineStyle.color).toBe(chartColors.blue);
  });

  it("formats scatter tooltips defensively when ECharts gives incomplete values", async () => {
    state.correlationData = {
      ...state.correlationData,
      availability: "available",
      spearmanRho: 0.25,
      regression: { slope: 1, intercept: 0, rSquared: 0.2 },
      dataPoints: [{ x: 1, y: 2, date: "2025-01-01" }],
      xStats: { mean: 1, median: 1, stddev: 0, min: 1, max: 1, n: 1 },
      yStats: { mean: 2, median: 2, stddev: 0, min: 2, max: 2, n: 1 },
    };

    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    render(<CorrelationExplorerPage />);

    const formatTooltip = getTooltipFormatter(state.chartOption);
    expect(formatTooltip(null)).toBe("");
    expect(formatTooltip({})).toBe("");
    expect(formatTooltip({ value: [1.25] })).toBe(
      "Protein (g): 1.3<br/>Heart Rate Variability (ms): 0",
    );
  });

  it("waits for metric metadata before rendering unit-dependent evidence", async () => {
    state.metricsData = undefined;
    state.correlationData = {
      analysisVersion: 2,
      availability: "available",
      epistemicStatus: { kind: "associated", label: "Associated" },
      spearmanRho: 0.75,
      regression: { slope: 1, intercept: 0, rSquared: 0.49 },
      dataPoints: [
        { x: 1, y: 2, date: "2025-01-01" },
        { x: 2, y: 3, date: "2025-01-02" },
      ],
      sampleCount: 5,
      coverage: {
        selectedDayCount: 5,
        eligiblePairDayCount: 5,
        observedXDayCount: 5,
        observedYDayCount: 5,
        pairedDayCount: 5,
        missingPairDayCount: 0,
      },
      uncertainty: {
        availability: "available",
        method: "circular_moving_block_bootstrap",
        level: 0.95,
        blockLength: 2,
        requestedReplicateCount: 2_000,
        attemptedReplicateCount: 2_000,
        validReplicateCount: 2_000,
        lower: 0.2,
        upper: 0.9,
      },
      xStats: { mean: 1.5, median: 1.5, stddev: 0.5, min: 1, max: 2, n: 5 },
      yStats: { mean: 2.5, median: 2.5, stddev: 0.5, min: 2, max: 3, n: 5 },
      insight: "The metrics move together.",
    };

    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    const view = render(<CorrelationExplorerPage />);

    expect(screen.getByText("Spearman rho = 0.75")).toBeTruthy();
    expect(screen.queryByText(/Slope =/)).toBeNull();
    expect(screen.queryByText(/±/)).toBeNull();
    expect(screen.queryByTestId("scatter-plot")).toBeNull();
    expect(view.container.textContent).not.toContain("undefined");
    expect(view.container.textContent).not.toContain("()");

    state.metricsData = [
      {
        id: "protein",
        label: "Protein",
        unit: "g",
        domain: "nutrition",
        description: "Protein intake",
        availabilityDescription: "Needs a complete, resolved daily nutrition record.",
      },
      {
        id: "hrv",
        label: "Heart Rate Variability",
        unit: "ms",
        domain: "recovery",
        description: "Heart rate variability",
        availabilityDescription: "Needs a daily recovery measurement.",
      },
    ];
    view.rerender(<CorrelationExplorerPage />);

    expect(screen.getByText("Slope = 1.000 ms per g")).toBeTruthy();
    expect(screen.getByTestId("scatter-plot")).toBeTruthy();
  });

  it("states the selected lag in calendar days and which metric leads", async () => {
    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    render(<CorrelationExplorerPage />);

    const xAxisSelect = screen.getByLabelText("X axis");
    const metricControls = xAxisSelect.parentElement?.parentElement;
    expect(metricControls?.className).toContain("grid");
    expect(metricControls?.className).toContain("sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]");

    const sameDayButton = screen.getByRole("button", { name: "Same day" });
    const lagOptions = sameDayButton.parentElement;
    expect(lagOptions?.className).toContain("flex-wrap");

    const comparison = screen.getByText(
      "Protein vs Heart Rate Variability on the same calendar day",
    );
    expect(comparison.parentElement).not.toBe(lagOptions?.parentElement);

    expect(screen.getByText("+1 calendar day")).toBeTruthy();
    expect(screen.getByText("+2 calendar days")).toBeTruthy();

    fireEvent.click(screen.getByText("+1 calendar day"));

    expect(
      screen.getByText("Protein today vs Heart Rate Variability 1 calendar day later"),
    ).toBeTruthy();
  });

  it("renders lagged paired values with honest provenance and record navigation", async () => {
    state.observationData = {
      totalCount: 1,
      nextCursor: null,
      items: [
        {
          x: {
            metricId: "protein",
            date: "2025-04-01",
            value: 120,
            contributors: [
              {
                kind: "aggregate_inputs",
                label: "Canonical daily nutrition inputs",
                providerIds: ["apple_health"],
                target: { type: "metric_family", family: "nutrition" },
              },
            ],
          },
          y: {
            metricId: "hrv",
            date: "2025-04-02",
            value: 55,
            contributors: [
              {
                kind: "record",
                label: "Morning run",
                providerIds: [],
                target: {
                  type: "activity",
                  activityId: "00000000-0000-4000-8000-000000000106",
                },
              },
            ],
          },
        },
      ],
    };

    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    render(<CorrelationExplorerPage />);

    expect(screen.getByRole("table", { name: "Paired observations" })).toBeTruthy();
    expect(screen.getByText("2025-04-01")).toBeTruthy();
    expect(screen.getByText("2025-04-02")).toBeTruthy();
    expect(screen.getByText("120 g")).toBeTruthy();
    expect(screen.getByText("55 ms")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Canonical daily nutrition inputs" }).getAttribute("href"),
    ).toBe("/nutrition");
    expect(screen.getByText("Apple Health")).toBeTruthy();
    expect(screen.getByText("Aggregate inputs")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Morning run" }).getAttribute("href")).toBe(
      "/activity/00000000-0000-4000-8000-000000000106",
    );
  });

  it("traverses cursor pages without changing the selected correlation", async () => {
    clockNow = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clockNow);
    const pageTwo = {
      totalCount: 2,
      nextCursor: null,
      items: [
        {
          x: { metricId: "protein", date: "2025-04-01", value: 120, contributors: [] },
          y: { metricId: "hrv", date: "2025-04-01", value: 55, contributors: [] },
        },
      ],
    };
    state.observationData = undefined;
    state.observationPages = {
      first: {
        totalCount: 2,
        nextCursor: "2025-04-02",
        items: [
          {
            x: {
              metricId: "protein",
              date: "2025-04-03",
              value: 123,
              contributors: [],
            },
            y: {
              metricId: "hrv",
              date: "2025-04-03",
              value: 58,
              contributors: [],
            },
          },
        ],
      },
    };

    const { CorrelationExplorerPage } = await import("./CorrelationExplorerPage.tsx");
    const view = render(<CorrelationExplorerPage />);

    state.observationsFetching = true;
    fireEvent.click(screen.getByRole("button", { name: "Next observation page" }));
    expect(state.observationInputs.some((input) => input.cursor === "2025-04-02")).toBe(true);
    clockNow = 150;
    state.observationPages["2025-04-02"] = pageTwo;
    state.observationsFetching = false;
    view.rerender(<CorrelationExplorerPage />);
    expect(screen.getAllByText("2025-04-01")).toHaveLength(2);
    expect(telemetry.captureDisplayWait.mock.calls).toEqual([
      [
        {
          surface: "correlation-observations",
          state: "waiting",
          outcome: "ready",
          duration: "0.1-1s",
        },
      ],
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Previous observation page" }));
    expect(screen.getAllByText("2025-04-03")).toHaveLength(2);
  });
});
