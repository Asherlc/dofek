/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { UnitContext } from "../lib/unitContext.ts";
import type { DofekChart } from "./DofekChart.tsx";
import { StrengthLoggedSetTrend } from "./StrengthLoggedSetTrend.tsx";
import {
  loggedSetEstimateTrendFixture,
  loggedSetHistoriesFixture,
} from "./strength-logged-set-fixture.ts";

const captured = vi.hoisted<{ props: ComponentProps<typeof DofekChart> | null }>(() => ({
  props: null,
}));
vi.mock("./DofekChart.tsx", () => ({
  DofekChart: (props: ComponentProps<typeof DofekChart>) => {
    captured.props = props;
    return props.dataDisclosure;
  },
}));

function renderTrend(props: ComponentProps<typeof StrengthLoggedSetTrend>) {
  render(<StrengthLoggedSetTrend {...props} />);
}

function capturedSeries() {
  const raw: unknown = captured.props?.option.series;
  if (!Array.isArray(raw)) throw new Error("Expected chart series");
  return raw.filter(
    (item): item is { name: string; data: unknown[] } =>
      typeof item === "object" && item !== null && "data" in item,
  );
}

afterEach(() => {
  cleanup();
  captured.props = null;
});

it("shows estimated 1RM heading, sentence, centered stats, legend, and note", () => {
  renderTrend({ view: "estimate", estimateTrend: loggedSetEstimateTrendFixture, histories: [] });
  expect(screen.getByText("Estimated one-rep maximum (1RM)")).toBeTruthy();
  expect(
    screen.getByText("Predicted weight for one repetition from logged weight and reps."),
  ).toBeTruthy();
  expect(screen.getByText("Recent average (last 3 sessions)")).toBeTruthy();
  expect(screen.getByText("96.6 kg")).toBeTruthy();
  expect(screen.getByText("Highest estimate (selected period)")).toBeTruthy();
  expect(screen.getAllByText("102.0 kg").length).toBeGreaterThan(0);
  expect(screen.getByText("Latest estimate (Nov 20, 2026)")).toBeTruthy();
  expect(screen.getByText("Session estimate")).toBeTruthy();
  expect(screen.getByText("3-session average")).toBeTruthy();
  expect(screen.getByText(/similar effort across sets/)).toBeTruthy();
  expect(
    screen.getByText(/less reliable at high rep counts|high-rep estimates are less reliable/),
  ).toBeTruthy();
});

it("shows a dash for the recent average until three sessions exist", () => {
  renderTrend({
    view: "estimate",
    estimateTrend: {
      highestKg: 24,
      points: [
        {
          activityId: "12",
          date: "2026-11-12",
          reps: 6,
          weightKg: 20,
          estimateKg: 24,
          averageKg: null,
        },
      ],
    },
    histories: [],
  });
  expect(screen.getByText("Recent average (last 3 sessions)")).toBeTruthy();
  expect(screen.getAllByText("—").length).toBeGreaterThan(0);
  expect(screen.getByText("Latest estimate (Nov 12, 2026)")).toBeTruthy();
});

it("plots session estimates and 3-session averages with null gaps on actual dates", () => {
  renderTrend({ view: "estimate", estimateTrend: loggedSetEstimateTrendFixture, histories: [] });
  const series = capturedSeries();
  expect(series).toHaveLength(2);
  expect(series[0]?.data).toEqual([
    [Date.parse("2026-11-03"), 96],
    [Date.parse("2026-11-07"), 99],
    [Date.parse("2026-11-12"), 88.6666666667],
    [Date.parse("2026-11-20"), 102],
  ]);
  expect(series[1]?.data).toEqual([
    [Date.parse("2026-11-03"), null],
    [Date.parse("2026-11-07"), null],
    [Date.parse("2026-11-12"), 94.5555555556],
    [Date.parse("2026-11-20"), 96.5555555556],
  ]);
});

it("hides the tooltip until interaction, then shows date, estimated 1RM, and logged set", () => {
  renderTrend({ view: "estimate", estimateTrend: loggedSetEstimateTrendFixture, histories: [] });
  expect(screen.queryByRole("tooltip")).toBeNull();
  act(() => {
    captured.props?.onEvents?.mouseover?.({ dataIndex: 3, seriesIndex: 0 });
  });
  expect(screen.getByRole("tooltip")).toHaveTextContent("Nov 20, 2026");
  expect(screen.getByRole("tooltip")).toHaveTextContent("102.0 kg");
  expect(screen.getByRole("tooltip")).toHaveTextContent("estimated 1RM");
  expect(screen.getByRole("tooltip")).toHaveTextContent("85.0 kg × 6 reps");
});

it("shows the tooltip on hover and tap, hides on Escape and blur", () => {
  renderTrend({ view: "estimate", estimateTrend: loggedSetEstimateTrendFixture, histories: [] });
  act(() => {
    captured.props?.onEvents?.mouseover?.({ dataIndex: 1, seriesIndex: 0 });
  });
  expect(screen.getByRole("tooltip")).toHaveTextContent("Nov 7, 2026");
  act(() => {
    captured.props?.onEvents?.click?.({ dataIndex: 2, seriesIndex: 0 });
  });
  expect(screen.getByRole("tooltip")).toHaveTextContent("Nov 12, 2026");
  const chart = screen.getByLabelText(/arrow keys/);
  fireEvent.keyDown(chart, { key: "Escape" });
  expect(screen.queryByRole("tooltip")).toBeNull();
  fireEvent.focus(chart);
  expect(screen.getByRole("tooltip")).toHaveTextContent("Nov 12, 2026");
  fireEvent.blur(chart);
  expect(screen.queryByRole("tooltip")).toBeNull();
});

it("moves the tooltip with arrow keys when the chart is focused", () => {
  renderTrend({ view: "estimate", estimateTrend: loggedSetEstimateTrendFixture, histories: [] });
  const chart = screen.getByLabelText(/arrow keys/);
  fireEvent.focus(chart);
  expect(screen.getByRole("tooltip")).toHaveTextContent("Nov 20, 2026");
  fireEvent.keyDown(chart, { key: "ArrowLeft" });
  expect(screen.getByRole("tooltip")).toHaveTextContent("Nov 12, 2026");
  fireEvent.keyDown(chart, { key: "ArrowRight" });
  fireEvent.keyDown(chart, { key: "ArrowRight" });
  expect(screen.getByRole("tooltip")).toHaveTextContent("Nov 20, 2026");
});

it("can inspect two workouts on the same date independently", () => {
  const points = loggedSetEstimateTrendFixture.points
    .slice(0, 2)
    .map((point) => ({ ...point, date: "2026-11-07" }));
  renderTrend({ view: "estimate", estimateTrend: { points, highestKg: 99 }, histories: [] });
  const chart = screen.getByLabelText(/arrow keys/);
  fireEvent.focus(chart);
  expect(screen.getByRole("tooltip")).toHaveTextContent("82.5 kg × 6 reps");
  fireEvent.keyDown(chart, { key: "ArrowLeft" });
  expect(screen.getByRole("tooltip")).toHaveTextContent("80.0 kg × 6 reps");
  fireEvent.mouseLeave(chart);
  expect(screen.queryByRole("tooltip")).toBeNull();
});

it("selects an estimate from the accessible chart data disclosure", () => {
  renderTrend({ view: "estimate", estimateTrend: loggedSetEstimateTrendFixture, histories: [] });
  fireEvent.click(screen.getByText("View chart data"));
  fireEvent.click(screen.getByRole("button", { name: /Nov 7, 2026.*99.0 kg.*82.5 kg × 6 reps/ }));
  expect(screen.getByRole("tooltip")).toHaveTextContent("Nov 7, 2026");
  expect(screen.getByRole("tooltip")).toHaveTextContent("99.0 kg");
});

it("formats estimates in imperial units", () => {
  render(
    <UnitContext.Provider value={{ unitSystem: "imperial", setUnitSystem: () => {} }}>
      <StrengthLoggedSetTrend
        view="estimate"
        estimateTrend={loggedSetEstimateTrendFixture}
        histories={[]}
      />
    </UnitContext.Provider>,
  );
  expect(screen.getAllByText("224.9 lb").length).toBeGreaterThan(0);
  act(() => {
    captured.props?.onEvents?.mouseover?.({ dataIndex: 3, seriesIndex: 0 });
  });
  expect(screen.getByRole("tooltip")).toHaveTextContent("lb");
});

it("shows all rep-count series simultaneously on actual dates, including singletons", () => {
  renderTrend({
    view: "loads",
    histories: [
      ...loggedSetHistoriesFixture,
      { reps: 3, points: [{ date: "2026-11-07", weightKg: 90 }] },
    ],
  });
  expect(screen.getByText("Heaviest logged set by rep count")).toBeTruthy();
  expect(screen.getByText("6 reps")).toBeTruthy();
  expect(screen.getByText("8 reps")).toBeTruthy();
  expect(screen.getByText("3 reps")).toBeTruthy();
  const series = capturedSeries();
  expect(series.map((item) => item.data)).toContainEqual([[Date.parse("2026-11-07"), 90]]);
  expect(screen.queryByText(/Predicted weight/)).toBeNull();
  expect(screen.queryByText(/similar effort/)).toBeNull();
});

it("shows all actual loads at the selected date below the loads chart", () => {
  renderTrend({ view: "loads", histories: loggedSetHistoriesFixture });
  expect(screen.getByRole("status")).toHaveTextContent("Nov 20, 2026");
  expect(screen.getByRole("status")).toHaveTextContent("85.0 kg × 6 reps");
  expect(screen.getByRole("status")).toHaveTextContent("75.0 kg × 8 reps");
  act(() => {
    captured.props?.onEvents?.click?.({ dataIndex: 0, seriesIndex: 1 });
  });
  expect(screen.getByRole("status")).toHaveTextContent("Nov 12, 2026");
  expect(screen.getByRole("status")).toHaveTextContent("70.0 kg × 8 reps");
  expect(screen.getByRole("status").textContent).not.toContain("85.0 kg");
});

it("distinguishes rep counts when the chart palette repeats", () => {
  renderTrend({
    view: "loads",
    histories: Array.from({ length: 10 }, (_, index) => ({
      reps: index + 1,
      points: [{ date: "2026-11-07", weightKg: 90 - index }],
    })),
  });
  expect(capturedSeries()[0]).toMatchObject({ symbol: "circle" });
  expect(capturedSeries()[8]).toMatchObject({ symbol: "diamond" });
});

it("selects a loads date from the accessible disclosure", () => {
  renderTrend({ view: "loads", histories: loggedSetHistoriesFixture });
  fireEvent.click(screen.getByText("View chart data"));
  fireEvent.click(screen.getByRole("button", { name: /Nov 3, 2026.*80.0 kg × 6 reps/ }));
  expect(screen.getByRole("status")).toHaveTextContent("Nov 3, 2026 · 80.0 kg × 6 reps");
});

it("uses singular rep wording in loads legend and detail", () => {
  renderTrend({
    view: "loads",
    histories: [
      { reps: 1, points: [{ date: "2026-11-03", weightKg: 100 }] },
      { reps: 2, points: [{ date: "2026-11-03", weightKg: 95 }] },
    ],
  });
  expect(screen.getByText("1 rep")).toBeTruthy();
  expect(screen.getByText("2 reps")).toBeTruthy();
  expect(screen.getByRole("status")).toHaveTextContent("100.0 kg × 1 rep");
  expect(screen.getByRole("status").textContent).not.toContain("1 reps");
});
