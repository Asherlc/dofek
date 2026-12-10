/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { StrengthEstimateTrend } from "./StrengthEstimateTrend.tsx";
import { estimatedStrengthFixture } from "./strength-logged-set-fixture.ts";

vi.mock("./DofekChart.tsx", () => ({
  DofekChart: ({ dataDisclosure }: { dataDisclosure: React.ReactNode }) => dataDisclosure,
}));
afterEach(cleanup);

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
