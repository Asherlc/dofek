/** @vitest-environment jsdom */

import { UnitConverter } from "@dofek/format/units";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { StrengthLoggedSetComparison } from "./StrengthLoggedSetComparison";
import { legacyLoggedSetFixture, loggedSetFixture } from "./strength-logged-set-fixture";
import {
  flatBenchmarkRow,
  repImprovementRow,
  repImprovementWithoutBadge,
} from "./training-progression-fixture";

afterEach(cleanup);

it("shows the logged trend for the selected reps above Recorded sessions", () => {
  render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  expect(screen.getByText("Heaviest 6-rep set by date (kg)")).toBeTruthy();
  expect(screen.getByText("Nov 20, 2026 · 85.0 kg × 6 reps")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "8 reps" }));
  expect(screen.queryByText("Nov 20, 2026 · 85.0 kg × 6 reps")).toBeNull();
  expect(
    screen.getByText("Log another 8-rep set for this exercise on a different day to see a trend."),
  ).toBeTruthy();
  openRecordedSessions();
  expect(screen.getByText("Heaviest set of 8 reps")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Bench press · Dumbbell" }));
  expect(
    screen.getByText("Log another 6-rep set for this exercise on a different day to see a trend."),
  ).toBeTruthy();
});

it("falls back to first and latest logged sets for legacy cached responses", () => {
  render(
    <StrengthLoggedSetComparison
      data={legacyLoggedSetFixture}
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.getByText("Heaviest 6-rep set by date (kg)")).toBeTruthy();
  expect(screen.getByText("Nov 20, 2026 · 85.0 kg × 6 reps")).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "View Heaviest 6-rep set by date (kg) data" }),
  );
  expect(screen.getByRole("button", { name: /Nov 3, 2026: 80.0 kg × 6 reps/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /Nov 20, 2026: 85.0 kg × 6 reps/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Nov 7, 2026/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /82.5 kg/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Nov 3, 2026: 80.0 kg × 6 reps/ }));
  expect(screen.getByText("Nov 3, 2026 · 80.0 kg × 6 reps")).toBeTruthy();
});

it("uses singular rep wording in the rep control for one rep", () => {
  const base = loggedSetFixture.exercises[0]?.comparisons[0];
  if (!base) throw new Error("Expected a comparison fixture");
  render(
    <StrengthLoggedSetComparison
      data={{
        ...loggedSetFixture,
        exercises: loggedSetFixture.exercises.map((exercise, index) =>
          index === 0
            ? {
                ...exercise,
                comparisons: [
                  { ...base, reps: 1 },
                  { ...base, reps: 2 },
                ],
              }
            : exercise,
        ),
      }}
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.getByRole("button", { name: "1 rep" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "2 reps" })).toBeTruthy();
});

it("retains the paired sessions and trend during a range refresh", () => {
  render(
    <StrengthLoggedSetComparison
      data={loggedSetFixture}
      loading
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.getByText(/Nov 20, 2026 · 85.0 kg × 6 reps/)).toBeTruthy();
  expect(screen.getByText("Recorded sessions (4)")).toBeTruthy();
});
const openRecordedSessions = () => {
  fireEvent.click(screen.getByRole("button", { name: "Recorded sessions (4)" }));
};
it("renders exact rep evidence and missing sessions", () => {
  render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  expect(screen.getByText("12")).toBeTruthy();
  expect(screen.getByText("Across 4 recorded sessions")).toBeTruthy();
  openRecordedSessions();
  expect(screen.getByText("No 6-rep set")).toBeTruthy();
  expect(screen.getAllByText(/80/).length).toBeGreaterThan(0);
  expect(screen.getAllByText(/85/).length).toBeGreaterThan(0);
});
it("shows error independently", () => {
  render(
    <StrengthLoggedSetComparison
      error={new Error("Unavailable")}
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.getByText("Unavailable")).toBeTruthy();
});

it("selects other reps and equipment and falls back when options disappear", () => {
  const { rerender } = render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  openRecordedSessions();
  fireEvent.click(screen.getByRole("button", { name: "8 reps" }));
  expect(screen.getAllByText("Heaviest set of 8 reps")[0]).toBeTruthy();
  expect(screen.getByText(/Nov 12.*One recorded date/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Bench press · Dumbbell" }));
  expect(screen.getAllByText(/20[.,]?0?\s*kg/).length).toBeGreaterThan(0);
  rerender(
    <StrengthLoggedSetComparison
      data={{ ...loggedSetFixture, exercises: loggedSetFixture.exercises.slice(0, 1) }}
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.getByText("12")).toBeTruthy();
});
it("distinguishes loading and empty", () => {
  const { rerender } = render(
    <StrengthLoggedSetComparison loading units={new UnitConverter("metric")} />,
  );
  rerender(
    <StrengthLoggedSetComparison
      data={{ ...loggedSetFixture, exercises: [] }}
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.getByText("No logged sets with load and reps in this period")).toBeTruthy();
});

it("retains cached observations during loading and errors", () => {
  render(
    <StrengthLoggedSetComparison
      data={loggedSetFixture}
      loading
      error={new Error("Refresh failed")}
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.getByText("12")).toBeTruthy();
  expect(screen.getByText("Refresh failed")).toBeTruthy();
});

it("includes the year in recorded dates", () => {
  render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  openRecordedSessions();
  expect(screen.getAllByText(/2026/).length).toBeGreaterThan(0);
});

it("visibly marks the active exercise and rep choices", () => {
  render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  expect(screen.getByText("Sets and performance").getAttribute("role")).toBe("header");
  openRecordedSessions();
  const barbell = screen.getByRole("button", { name: "Bench press · Barbell" });
  const dumbbell = screen.getByRole("button", { name: "Bench press · Dumbbell" });
  expect(barbell.style.borderColor).not.toBe(dumbbell.style.borderColor);
  const six = screen.getByRole("button", { name: "6 reps" });
  const eight = screen.getByRole("button", { name: "8 reps" });
  expect(six.style.borderColor).not.toBe(eight.style.borderColor);
  fireEvent.click(eight);
  expect(eight.style.borderColor).toBe(barbell.style.borderColor);
  expect(six.style.borderColor).toBe(dumbbell.style.borderColor);
});

it("preserves server calendar dates in sessions and comparison endpoints", () => {
  render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  openRecordedSessions();
  expect(screen.getByText("Nov 3, 2026 to Nov 20, 2026")).toBeTruthy();
  expect(screen.getByText("Nov 3, 2026 · 3 logged sets")).toBeTruthy();
  expect(screen.getByText("Nov 12, 2026 · 2 logged sets")).toBeTruthy();
});

it("shows the selected lift's progression status and follows exercise changes", () => {
  render(
    <StrengthLoggedSetComparison
      data={loggedSetFixture}
      units={new UnitConverter("metric")}
      progressionRows={[repImprovementWithoutBadge, repImprovementRow]}
    />,
  );
  expect(screen.getByLabelText("Training status: Ready to progress")).toBeTruthy();
  expect(screen.getByLabelText("Training progression status: Bench press · Barbell")).toBeTruthy();
  expect(screen.getByText("More reps at the same weight")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Bench press · Dumbbell" }));
  expect(screen.queryByLabelText("Training status: Ready to progress")).toBeNull();
  expect(screen.getByLabelText("Training progression status: Bench press · Dumbbell")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Bench press · Barbell" }));
  expect(screen.getByLabelText("Training status: Ready to progress")).toBeTruthy();
});

it("shows a flat benchmark status for the selected lift", () => {
  render(
    <StrengthLoggedSetComparison
      data={loggedSetFixture}
      units={new UnitConverter("metric")}
      progressionRows={[{ ...flatBenchmarkRow, exerciseId: "bench" }]}
    />,
  );
  expect(screen.getByLabelText("Training status: Stagnating")).toBeTruthy();
  expect(
    screen.getByText("Estimated strength held steady across 7 comparable sessions."),
  ).toBeTruthy();
});

it("preserves a selected alias and shows the newest matching progression evidence", () => {
  const units = new UnitConverter("metric");
  const { rerender } = render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={units} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Bench press · Dumbbell" }));
  const exercises = loggedSetFixture.exercises.map((exercise) =>
    exercise.exerciseId === "dumbbell"
      ? {
          ...exercise,
          exerciseId: "dumbbell-current",
          exerciseIds: ["dumbbell", "dumbbell-current"],
        }
      : exercise,
  );
  rerender(
    <StrengthLoggedSetComparison
      data={{ ...loggedSetFixture, exercises }}
      units={units}
      progressionRows={[
        { ...repImprovementRow, exerciseId: "dumbbell", equipment: "Dumbbell" },
        { ...repImprovementWithoutBadge, exerciseId: "dumbbell-current" },
      ]}
    />,
  );
  expect(
    screen.getByRole("button", { name: "Bench press · Dumbbell" }).getAttribute("aria-selected"),
  ).toBe("true");
  expect(screen.getByLabelText("Training status: Ready to progress")).toBeTruthy();
});

it("keeps the comparison usable when no progression rows match", () => {
  render(
    <StrengthLoggedSetComparison
      data={loggedSetFixture}
      units={new UnitConverter("metric")}
      progressionRows={[]}
    />,
  );
  expect(screen.queryByLabelText("Training status: Ready to progress")).toBeNull();
  expect(screen.getByText("12")).toBeTruthy();
});

it("defaults Recorded sessions closed and expands on press", () => {
  render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  const disclosure = screen.getByRole("button", { name: "Recorded sessions (4)" });
  expect(disclosure.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByRole("button", { name: "8 reps" })).toBeTruthy();
  expect(screen.queryByText("No 6-rep set")).toBeNull();
  fireEvent.click(disclosure);
  expect(
    screen.getByRole("button", { name: "Recorded sessions (4)" }).getAttribute("aria-expanded"),
  ).toBe("true");
  expect(screen.getByRole("button", { name: "8 reps" })).toBeTruthy();
  expect(screen.getByText("No 6-rep set")).toBeTruthy();
});
