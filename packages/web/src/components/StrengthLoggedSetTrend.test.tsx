/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { UnitContext } from "../lib/unitContext.ts";
import type { DofekChart } from "./DofekChart.tsx";
import { StrengthLoggedSetTrend } from "./StrengthLoggedSetTrend.tsx";
import { loggedSetHistoryFixture } from "./strength-logged-set-fixture.ts";

const captured = vi.hoisted<{ props: ComponentProps<typeof DofekChart> | null }>(() => ({
  props: null,
}));
vi.mock("./DofekChart.tsx", () => ({
  DofekChart: (props: ComponentProps<typeof DofekChart>) => {
    captured.props = props;
    return props.dataDisclosure;
  },
}));
afterEach(() => {
  cleanup();
  captured.props = null;
});

it("shows the heaviest logged set for the selected reps, latest by default", () => {
  render(<StrengthLoggedSetTrend history={loggedSetHistoryFixture} reps={6} />);
  expect(screen.getByText("Heaviest 6-rep set by date (kg)")).toBeTruthy();
  expect(screen.getByRole("status")).toHaveTextContent("Nov 20, 2026 · 85.0 kg × 6 reps");
});

it("plots UTC-midnight numeric timestamps", () => {
  render(<StrengthLoggedSetTrend history={loggedSetHistoryFixture} reps={6} />);
  const series = captured.props?.option.series;
  const data = Array.isArray(series) ? series[0]?.data : undefined;
  expect(data).toEqual([
    [Date.parse("2026-11-03"), 80],
    [Date.parse("2026-11-07"), 82.5],
    [Date.parse("2026-11-20"), 85],
  ]);
});

it("uses singular rep wording for one rep", () => {
  render(<StrengthLoggedSetTrend history={loggedSetHistoryFixture} reps={1} />);
  expect(screen.getByRole("status")).toHaveTextContent("Nov 20, 2026 · 85.0 kg × 1 rep");
  expect(screen.getByRole("status").textContent).not.toContain("1 reps");
});

it("formats the logged load with the shared weight formatter", () => {
  const point = loggedSetHistoryFixture[0];
  if (!point) throw new Error("Expected a logged set");
  render(<StrengthLoggedSetTrend history={[{ ...point, weightKg: 82.55 }]} reps={6} />);
  expect(screen.getByRole("status")).toHaveTextContent("82.6 kg × 6 reps");
  cleanup();
  render(
    <UnitContext.Provider value={{ unitSystem: "imperial", setUnitSystem: () => {} }}>
      <StrengthLoggedSetTrend history={[{ ...point, weightKg: 82.55 }]} reps={6} />
    </UnitContext.Provider>,
  );
  expect(screen.getByRole("status")).toHaveTextContent("182.0 lb × 6 reps");
});

it("selects another logged set from chart data disclosure", () => {
  render(<StrengthLoggedSetTrend history={loggedSetHistoryFixture} reps={6} />);
  fireEvent.click(screen.getByText("View chart data"));
  fireEvent.click(screen.getByRole("button", { name: /Nov 7, 2026 · 82.5 kg × 6 reps/ }));
  expect(screen.getByRole("status")).toHaveTextContent("Nov 7, 2026 · 82.5 kg × 6 reps");
});

it("selects the clicked chart point and ignores invalid indices", () => {
  render(<StrengthLoggedSetTrend history={loggedSetHistoryFixture} reps={6} />);
  expect(screen.getByRole("status")).toHaveTextContent("85.0 kg × 6 reps");
  act(() => {
    captured.props?.onEvents?.click?.({ dataIndex: 1 });
  });
  expect(screen.getByRole("status")).toHaveTextContent("82.5 kg × 6 reps");
  act(() => {
    captured.props?.onEvents?.click?.({ dataIndex: 999 });
  });
  expect(screen.getByRole("status")).toHaveTextContent("82.5 kg × 6 reps");
  act(() => {
    captured.props?.onEvents?.click?.({});
  });
  expect(screen.getByRole("status")).toHaveTextContent("82.5 kg × 6 reps");
});
