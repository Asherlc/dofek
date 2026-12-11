// @vitest-environment jsdom
import { UnitConverter } from "@dofek/format/units";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { StrengthLoggedSetTrend } from "./StrengthLoggedSetTrend";
import { loggedSetHistoryFixture } from "./strength-logged-set-fixture";

afterEach(cleanup);

it("shows the heaviest logged set for the selected reps, latest by default", () => {
  render(
    <StrengthLoggedSetTrend
      history={loggedSetHistoryFixture}
      reps={6}
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.getByText("Heaviest 6-rep set by date (kg)")).toBeTruthy();
  expect(screen.getByText("Nov 20, 2026 · 85.0 kg × 6 reps")).toBeTruthy();
});

it("uses singular rep wording for one rep", () => {
  render(
    <StrengthLoggedSetTrend
      history={loggedSetHistoryFixture}
      reps={1}
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.getByText("Nov 20, 2026 · 85.0 kg × 1 rep")).toBeTruthy();
  expect(screen.getByText("Heaviest 1-rep set by date (kg)")).toBeTruthy();
});

it("formats the logged load with the shared weight formatter", () => {
  const point = loggedSetHistoryFixture[0];
  if (!point) throw new Error("Expected a logged set");
  render(
    <StrengthLoggedSetTrend
      history={[{ ...point, weightKg: 82.55 }]}
      reps={6}
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.getByText(/82.6 kg × 6 reps/)).toBeTruthy();
  cleanup();
  render(
    <StrengthLoggedSetTrend
      history={[{ ...point, weightKg: 82.55 }]}
      reps={6}
      units={new UnitConverter("imperial")}
    />,
  );
  expect(screen.getByText(/182.0 lb × 6 reps/)).toBeTruthy();
  expect(screen.getByText("Heaviest 6-rep set by date (lbs)")).toBeTruthy();
});

it("selects another logged set from the accessible chart data", () => {
  render(
    <StrengthLoggedSetTrend
      history={loggedSetHistoryFixture}
      reps={6}
      units={new UnitConverter("metric")}
    />,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "View Heaviest 6-rep set by date (kg) data" }),
  );
  fireEvent.click(screen.getByRole("button", { name: /Nov 7, 2026: 82.5 kg × 6 reps/ }));
  expect(screen.getByText("Nov 7, 2026 · 82.5 kg × 6 reps")).toBeTruthy();
});
