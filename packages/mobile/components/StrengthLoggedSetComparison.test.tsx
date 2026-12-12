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

const openRecordedSessions = () => {
  fireEvent.click(screen.getByRole("button", { name: "Recorded sessions (4)" }));
};

it("defaults to Estimated 1RM above Recorded sessions and switches tabs", () => {
  render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  expect(screen.getByText("Estimated one-rep maximum (1RM) (kg)")).toBeTruthy();
  expect(screen.getByText("96.6 kg")).toBeTruthy();
  expect(screen.queryByText(/102\.0 kg estimated 1RM/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Load by rep count" }));
  expect(screen.queryByText("Estimated one-rep maximum (1RM) (kg)")).toBeNull();
  expect(screen.getByText("Heaviest logged set by rep count (kg)")).toBeTruthy();
  expect(screen.getByText("Nov 20, 2026 · 85.0 kg × 6 reps · 75.0 kg × 8 reps")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Estimated 1RM" }));
  expect(screen.getByText("Estimated one-rep maximum (1RM) (kg)")).toBeTruthy();
  openRecordedSessions();
  expect(screen.getByText("85.0 kg × 6 reps, 75.0 kg × 8 reps")).toBeTruthy();
});

it("falls back to loads with first and latest points for legacy cached responses", () => {
  render(
    <StrengthLoggedSetComparison
      data={legacyLoggedSetFixture}
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.queryByRole("button", { name: "Estimated 1RM" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Load by rep count" })).toBeNull();
  expect(screen.getByText("Heaviest logged set by rep count (kg)")).toBeTruthy();
  expect(screen.getByText("Nov 20, 2026 · 85.0 kg × 6 reps · 75.0 kg × 8 reps")).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "View Heaviest logged set by rep count (kg) data" }),
  );
  expect(screen.getByRole("button", { name: "Nov 3, 2026: 80.0 kg × 6 reps" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Nov 7, 2026/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /82\.5 kg/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Nov 3, 2026: 80.0 kg × 6 reps" }));
  expect(screen.getByText("Nov 3, 2026 · 80.0 kg × 6 reps")).toBeTruthy();
});

it("shows loads when a refresh drops estimateTrend and estimate when it returns", () => {
  const { rerender } = render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  expect(screen.getByText("Estimated one-rep maximum (1RM) (kg)")).toBeTruthy();
  rerender(
    <StrengthLoggedSetComparison
      data={legacyLoggedSetFixture}
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.queryByText("Estimated one-rep maximum (1RM) (kg)")).toBeNull();
  expect(screen.getByText("Heaviest logged set by rep count (kg)")).toBeTruthy();
  rerender(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  expect(screen.getByText("Estimated one-rep maximum (1RM) (kg)")).toBeTruthy();
});

it("retains the paired sessions and trend during a range refresh", () => {
  render(
    <StrengthLoggedSetComparison
      data={loggedSetFixture}
      loading
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.getByText("Estimated one-rep maximum (1RM) (kg)")).toBeTruthy();
  expect(screen.getByText("Recorded sessions (4)")).toBeTruthy();
});

it("renders exact counts and all heaviest sets per recorded session", () => {
  render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  expect(screen.getByText("12 logged sets across 4 recorded sessions")).toBeTruthy();
  openRecordedSessions();
  expect(screen.getByText("70.0 kg × 8 reps")).toBeTruthy();
  expect(screen.getByText("85.0 kg × 6 reps, 75.0 kg × 8 reps")).toBeTruthy();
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

it("keeps the selected view across equipment changes and handles disappearing options", () => {
  const { rerender } = render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Load by rep count" }));
  expect(screen.getByText("Heaviest logged set by rep count (kg)")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Bench press · Dumbbell" }));
  expect(screen.getByText("Heaviest logged set by rep count (kg)")).toBeTruthy();
  expect(screen.getByText("1 logged set across 1 recorded session")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Estimated 1RM" }));
  expect(screen.getByText("Estimated one-rep maximum (1RM) (kg)")).toBeTruthy();
  expect(screen.getAllByText("—").length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole("button", { name: "Recorded sessions (1)" }));
  expect(screen.getByText("20.0 kg × 6 reps")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Bench press · Barbell" }));
  expect(screen.getByText("Estimated one-rep maximum (1RM) (kg)")).toBeTruthy();
  rerender(
    <StrengthLoggedSetComparison
      data={{ ...loggedSetFixture, exercises: loggedSetFixture.exercises.slice(0, 1) }}
      units={new UnitConverter("metric")}
    />,
  );
  expect(screen.getByText("12 logged sets across 4 recorded sessions")).toBeTruthy();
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
  expect(screen.getByText("12 logged sets across 4 recorded sessions")).toBeTruthy();
  expect(screen.getByText("Refresh failed")).toBeTruthy();
});

it("includes the year in recorded dates", () => {
  render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  openRecordedSessions();
  expect(screen.getAllByText(/2026/).length).toBeGreaterThan(0);
});

it("visibly marks the active exercise and view choices", () => {
  render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  expect(screen.getByText("Sets and performance").getAttribute("role")).toBe("header");
  const barbell = screen.getByRole("button", { name: "Bench press · Barbell" });
  const dumbbell = screen.getByRole("button", { name: "Bench press · Dumbbell" });
  expect(barbell.style.borderColor).not.toBe(dumbbell.style.borderColor);
  const estimate = screen.getByRole("button", { name: "Estimated 1RM" });
  const loads = screen.getByRole("button", { name: "Load by rep count" });
  expect(estimate.style.borderColor).not.toBe(loads.style.borderColor);
  fireEvent.click(loads);
  expect(loads.style.borderColor).toBe(barbell.style.borderColor);
  expect(estimate.style.borderColor).toBe(dumbbell.style.borderColor);
});

it("preserves server calendar dates in sessions and the latest estimate", () => {
  render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  expect(screen.getByText("Latest estimate (Nov 20, 2026)")).toBeTruthy();
  openRecordedSessions();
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
  expect(screen.getByText("12 logged sets across 4 recorded sessions")).toBeTruthy();
});

it("defaults Recorded sessions closed and expands on press", () => {
  render(
    <StrengthLoggedSetComparison data={loggedSetFixture} units={new UnitConverter("metric")} />,
  );
  const disclosure = screen.getByRole("button", { name: "Recorded sessions (4)" });
  expect(disclosure.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByRole("button", { name: "Estimated 1RM" })).toBeTruthy();
  expect(screen.queryByText("70.0 kg × 8 reps")).toBeNull();
  fireEvent.click(disclosure);
  expect(
    screen.getByRole("button", { name: "Recorded sessions (4)" }).getAttribute("aria-expanded"),
  ).toBe("true");
  expect(screen.getByText("70.0 kg × 8 reps")).toBeTruthy();
});
