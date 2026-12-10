/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { UnitContext } from "../lib/unitContext.ts";
import type { DofekChart } from "./DofekChart.tsx";
import { StrengthEstimateTrend } from "./StrengthEstimateTrend.tsx";
import { estimatedStrengthFixture } from "./strength-logged-set-fixture.ts";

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

it("preserves fractional precision in the recorded load", () => {
  const point = estimatedStrengthFixture.history[0];
  if (!point) throw new Error("Expected a workout");
  render(
    <StrengthEstimateTrend
      estimate={{ ...estimatedStrengthFixture, history: [{ ...point, actualWeight: 82.55 }] }}
    />,
  );
  expect(screen.getByRole("status")).toHaveTextContent("82.55 kg × 8 reps");
});

it("shows the recorded load when its units match the display units", () => {
  const point = estimatedStrengthFixture.history[0];
  if (!point) throw new Error("Expected a workout");
  const history = [
    { ...point, actualWeight: 22.68, recordedWeight: { value: 50, unit: "lbs" as const } },
  ];
  render(
    <UnitContext.Provider value={{ unitSystem: "imperial", setUnitSystem: vi.fn() }}>
      <StrengthEstimateTrend estimate={{ ...estimatedStrengthFixture, history }} />
    </UnitContext.Provider>,
  );
  expect(screen.getByRole("status")).toHaveTextContent("50.0 lbs × 8 reps");
});

it("uses the selected workout's estimate and the actual set that produced it", () => {
  render(<StrengthEstimateTrend estimate={estimatedStrengthFixture} />);
  expect(screen.getByRole("status")).toHaveTextContent("102.0 kg estimated · 85.0 kg × 6 reps");
  fireEvent.click(screen.getByText("View chart data"));
  fireEvent.click(screen.getByRole("button", { name: /Nov 7, 2026.*80.0 kg × 7 reps/ }));
  expect(screen.getByRole("status")).toHaveTextContent("98.6 kg estimated · 80.0 kg × 7 reps");
});

it("distinguishes two workouts with the same date, load and reps in chart data", () => {
  const point = estimatedStrengthFixture.history[0];
  if (!point) throw new Error("Expected a workout");
  render(
    <StrengthEstimateTrend
      estimate={{
        ...estimatedStrengthFixture,
        history: [point, { ...point, sourceSetId: "other" }],
      }}
    />,
  );
  fireEvent.click(screen.getByText("View chart data"));
  fireEvent.click(screen.getByRole("button", { name: /Nov 3, 2026 · Workout 1/ }));
  expect(screen.getByRole("status")).toHaveTextContent("Workout 1 · 101.3 kg estimated");
  expect(screen.getByRole("button", { name: /Nov 3, 2026 · Workout 2/ })).toBeTruthy();
});

it("selects the clicked chart point's load and reps and ignores invalid indices", () => {
  render(<StrengthEstimateTrend estimate={estimatedStrengthFixture} />);
  expect(screen.getByRole("status")).toHaveTextContent("102.0 kg estimated · 85.0 kg × 6 reps");
  act(() => {
    captured.props?.onEvents?.click?.({ dataIndex: 1 });
  });
  expect(screen.getByRole("status")).toHaveTextContent("98.6 kg estimated · 80.0 kg × 7 reps");
  act(() => {
    captured.props?.onEvents?.click?.({ dataIndex: 999 });
  });
  expect(screen.getByRole("status")).toHaveTextContent("98.6 kg estimated · 80.0 kg × 7 reps");
  act(() => {
    captured.props?.onEvents?.click?.({});
  });
  expect(screen.getByRole("status")).toHaveTextContent("98.6 kg estimated · 80.0 kg × 7 reps");
});
