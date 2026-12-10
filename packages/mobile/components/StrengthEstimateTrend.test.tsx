// @vitest-environment jsdom
import { UnitConverter } from "@dofek/format/units";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Alert } from "react-native";
import { afterEach, expect, it, vi } from "vitest";
import { StrengthEstimateTrend } from "./StrengthEstimateTrend";
import { estimatedStrengthFixture } from "./strength-logged-set-fixture";

afterEach(cleanup);

it("preserves fractional precision in the recorded load", () => {
  const point = estimatedStrengthFixture.history[0];
  if (!point) throw new Error("Expected a workout");
  render(
    <StrengthEstimateTrend
      estimate={{ ...estimatedStrengthFixture, history: [{ ...point, actualWeight: 82.55 }] }}
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.getByText(/82.55 kg × 6 reps/)).toBeTruthy();
});

it("shows the recorded load when its units match the display units", () => {
  const point = estimatedStrengthFixture.history[0];
  if (!point) throw new Error("Expected a workout");
  const history = [
    { ...point, actualWeight: 22.68, recordedWeight: { value: 50, unit: "lbs" as const } },
  ];
  render(
    <StrengthEstimateTrend
      estimate={{ ...estimatedStrengthFixture, history }}
      units={new UnitConverter("imperial")}
    />,
  );
  expect(screen.getByText(/50\.0 lbs × 6 reps/)).toBeTruthy();
});

it("uses the selected workout's estimate and the actual set that produced it", () => {
  render(
    <StrengthEstimateTrend
      estimate={estimatedStrengthFixture}
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.getByText(/102.0 kg estimated · 85.0 kg × 6 reps/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "View Estimated single-rep strength data" }));
  fireEvent.click(screen.getByRole("button", { name: /Nov 12, 2026.*70.0 kg × 8 reps/ }));
  expect(screen.getByText("Nov 12, 2026 · 88.6 kg estimated · 70.0 kg × 8 reps")).toBeTruthy();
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
      units={new UnitConverter("metric")}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "View Estimated single-rep strength data" }));
  fireEvent.click(screen.getByRole("button", { name: /Nov 3, 2026 · Workout 1:/ }));
  expect(screen.getByText(/Workout 1 · 96.0 kg estimated/)).toBeTruthy();
  expect(screen.getByRole("button", { name: /Nov 3, 2026 · Workout 2:/ })).toBeTruthy();
});

it("shows the estimated strength method and eligibility after activation", () => {
  const alertSpy = vi.spyOn(Alert, "alert").mockImplementation(() => {});
  render(
    <StrengthEstimateTrend
      estimate={estimatedStrengthFixture}
      units={new UnitConverter("metric")}
    />,
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: "About How this is calculated for Estimated single-rep strength",
    }),
  );
  expect(alertSpy).toHaveBeenCalledWith(
    "How this is calculated for Estimated single-rep strength",
    expect.stringContaining("Estimated 1-Rep Max (e1RM)"),
    [{ text: "Close" }],
  );
  expect(alertSpy).toHaveBeenCalledWith(
    "How this is calculated for Estimated single-rep strength",
    expect.stringContaining("Epley formula"),
    [{ text: "Close" }],
  );
  alertSpy.mockRestore();
});
