/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";

import type { DofekChart } from "./DofekChart.tsx";
import { StrengthLoggedSetComparison } from "./StrengthLoggedSetComparison.tsx";
import { legacyLoggedSetFixture, loggedSetFixture } from "./strength-logged-set-fixture.ts";
import {
  flatBenchmarkRow,
  repImprovementRow,
  repImprovementWithoutBadge,
} from "./training-progression-fixture.ts";

vi.mock("./DofekChart.tsx", () => ({
  DofekChart: (props: ComponentProps<typeof DofekChart>) => props.dataDisclosure,
}));

afterEach(cleanup);

it("shows the logged trend for the selected reps above Recorded sessions", () => {
  render(<StrengthLoggedSetComparison data={loggedSetFixture} />);
  expect(screen.getByText("Heaviest 6-rep set by date (kg)")).toBeTruthy();
  expect(screen.getByRole("status")).toHaveTextContent("Nov 20, 2026 · 85.0 kg × 6 reps");
  const repPicker = screen.getByRole("combobox", { name: "Rep count" });
  expect(screen.getByText("Recorded sessions (4)").closest("details")?.contains(repPicker)).toBe(
    false,
  );
  fireEvent.change(repPicker, { target: { value: "8" } });
  expect(screen.queryByRole("status")).toBeNull();
  expect(
    screen.getByText("Log another 8-rep set for this exercise on a different day to see a trend."),
  ).toBeTruthy();
  fireEvent.click(screen.getByText("Recorded sessions (4)"));
  expect(screen.getAllByText("Heaviest set of 8 reps")[0]).toBeTruthy();
  fireEvent.change(screen.getByRole("combobox", { name: "Exercise and equipment" }), {
    target: { value: "dumbbell" },
  });
  expect(
    screen.getByText("Log another 6-rep set for this exercise on a different day to see a trend."),
  ).toBeTruthy();
});

it("falls back to first and latest logged sets for legacy cached responses", () => {
  render(<StrengthLoggedSetComparison data={legacyLoggedSetFixture} />);
  expect(screen.getByText("Heaviest 6-rep set by date (kg)")).toBeTruthy();
  expect(screen.getByRole("status")).toHaveTextContent("Nov 20, 2026 · 85.0 kg × 6 reps");
  fireEvent.click(screen.getByText("View chart data"));
  expect(screen.getByRole("button", { name: /Nov 3, 2026 · 80.0 kg × 6 reps/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /Nov 20, 2026 · 85.0 kg × 6 reps/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Nov 3, 2026 · 80.0 kg × 6 reps/ }));
  expect(screen.getByRole("status")).toHaveTextContent("Nov 3, 2026 · 80.0 kg × 6 reps");
});

it("uses singular rep wording in the rep control for one rep", () => {
  const base = loggedSetFixture.exercises[0]?.comparisons[0];
  if (!base) throw new Error("Expected a comparison fixture");
  const oneRep = { ...base, reps: 1 };
  const twoReps = { ...base, reps: 2 };
  render(
    <StrengthLoggedSetComparison
      data={{
        ...loggedSetFixture,
        exercises: loggedSetFixture.exercises.map((exercise, index) =>
          index === 0 ? { ...exercise, comparisons: [oneRep, twoReps] } : exercise,
        ),
      }}
    />,
  );
  expect(screen.getByRole("combobox", { name: "Rep count" })).toBeTruthy();
  expect(screen.getByRole("option", { name: "1 rep" })).toBeTruthy();
  expect(screen.getByRole("option", { name: "2 reps" })).toBeTruthy();
});

it("retains the paired sessions and trend during a range refresh", () => {
  render(<StrengthLoggedSetComparison data={loggedSetFixture} loading />);
  expect(screen.getByRole("status")).toHaveTextContent("Nov 20, 2026 · 85.0 kg × 6 reps");
  expect(screen.getByText("Recorded sessions (4)")).toBeTruthy();
});
it("renders exact rep evidence and missing sessions", () => {
  render(<StrengthLoggedSetComparison data={loggedSetFixture} />);
  expect(screen.getByText("12")).toBeTruthy();
  expect(screen.getByText("Across 4 recorded sessions")).toBeTruthy();
  expect(screen.getByText("No 6-rep set")).toBeTruthy();
  expect(screen.getAllByText(/80/).length).toBeGreaterThan(0);
  expect(screen.getAllByText(/85/).length).toBeGreaterThan(0);
});
it("shows error independently", () => {
  render(<StrengthLoggedSetComparison error={new Error("Unavailable")} />);
  expect(screen.getByText("Unavailable")).toBeTruthy();
});

it("selects other reps and equipment and falls back when options disappear", () => {
  const { rerender } = render(<StrengthLoggedSetComparison data={loggedSetFixture} />);
  fireEvent.change(screen.getByRole("combobox", { name: "Rep count" }), { target: { value: "8" } });
  expect(screen.getAllByText("Heaviest set of 8 reps")[0]).toBeTruthy();
  expect(screen.getByText(/Nov 12.*One recorded date/)).toBeTruthy();
  fireEvent.change(screen.getByRole("combobox", { name: "Exercise and equipment" }), {
    target: { value: "dumbbell" },
  });
  expect(screen.getAllByText(/20[.,]?0?\s*kg/).length).toBeGreaterThan(0);
  rerender(
    <StrengthLoggedSetComparison
      data={{ ...loggedSetFixture, exercises: loggedSetFixture.exercises.slice(0, 1) }}
    />,
  );
  expect(screen.getByText("12")).toBeTruthy();
});
it("distinguishes loading and empty", () => {
  const { rerender } = render(<StrengthLoggedSetComparison loading />);
  rerender(<StrengthLoggedSetComparison data={{ ...loggedSetFixture, exercises: [] }} />);
  expect(screen.getByText("No logged sets with load and reps in this period")).toBeTruthy();
});

it("retains cached observations during loading and errors", () => {
  render(
    <StrengthLoggedSetComparison
      data={loggedSetFixture}
      loading
      error={new Error("Refresh failed")}
    />,
  );
  expect(screen.getByText("12")).toBeTruthy();
  expect(screen.getByText("Refresh failed")).toBeTruthy();
});

it("includes the year in recorded dates", () => {
  render(<StrengthLoggedSetComparison data={loggedSetFixture} />);
  expect(screen.getAllByText(/2026/).length).toBeGreaterThan(0);
});

it("preserves server calendar dates in sessions and comparison endpoints", () => {
  render(<StrengthLoggedSetComparison data={loggedSetFixture} />);
  expect(screen.getByText("Nov 3, 2026 to Nov 20, 2026")).toBeTruthy();
  expect(screen.getByRole("rowheader", { name: "Nov 3, 2026" })).toBeTruthy();
  expect(screen.getByRole("rowheader", { name: "Nov 12, 2026" })).toBeTruthy();
});

it("shows the selected lift's progression status and follows exercise changes", () => {
  render(
    <StrengthLoggedSetComparison
      data={loggedSetFixture}
      progressionRows={[repImprovementWithoutBadge, repImprovementRow]}
    />,
  );
  const status = () => screen.getByRole("region", { name: "Training progression status" });
  expect(within(status()).getByText("Ready to progress")).toBeTruthy();
  expect(within(status()).getByText("Bench press · Barbell")).toBeTruthy();
  expect(within(status()).getByText("More reps at the same weight")).toBeTruthy();

  fireEvent.change(screen.getByRole("combobox", { name: "Exercise and equipment" }), {
    target: { value: "dumbbell" },
  });
  expect(within(status()).queryByText("Ready to progress")).toBeNull();
  expect(within(status()).getByText("Bench press · Dumbbell")).toBeTruthy();
  expect(within(status()).getByText("More reps at the same weight")).toBeTruthy();

  fireEvent.change(screen.getByRole("combobox", { name: "Exercise and equipment" }), {
    target: { value: "bench" },
  });
  expect(within(status()).getByText("Ready to progress")).toBeTruthy();
});

it("shows a flat benchmark status for the selected lift", () => {
  render(
    <StrengthLoggedSetComparison
      data={loggedSetFixture}
      progressionRows={[{ ...flatBenchmarkRow, exerciseId: "bench" }]}
    />,
  );
  const status = within(screen.getByRole("region", { name: "Training progression status" }));
  expect(status.getByText("Stagnating")).toBeTruthy();
  expect(
    status.getByText("Estimated strength held steady across 7 comparable sessions."),
  ).toBeTruthy();
});

it("preserves a selected alias and shows the newest matching progression evidence", () => {
  const { rerender } = render(<StrengthLoggedSetComparison data={loggedSetFixture} />);
  fireEvent.change(screen.getByRole("combobox", { name: "Exercise and equipment" }), {
    target: { value: "dumbbell" },
  });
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
      progressionRows={[
        { ...repImprovementRow, exerciseId: "dumbbell", equipment: "Dumbbell" },
        { ...repImprovementWithoutBadge, exerciseId: "dumbbell-current" },
      ]}
    />,
  );
  expect(screen.getByRole("combobox", { name: "Exercise and equipment" })).toHaveProperty(
    "value",
    "dumbbell-current",
  );
  const status = within(screen.getByRole("region", { name: "Training progression status" }));
  expect(status.getByText("Ready to progress")).toBeTruthy();
});

it("keeps the comparison usable when no progression rows match", () => {
  render(<StrengthLoggedSetComparison data={loggedSetFixture} progressionRows={[]} />);
  expect(screen.queryByRole("region", { name: "Training progression status" })).toBeNull();
  expect(screen.getByText("12")).toBeTruthy();
});

it("defaults Recorded sessions closed and expands on summary activation", () => {
  render(<StrengthLoggedSetComparison data={loggedSetFixture} />);
  const summary = screen.getByText("Recorded sessions (4)");
  const details = summary.closest("details");
  expect(details?.hasAttribute("open")).toBe(false);
  expect(details?.contains(screen.getByRole("combobox", { name: "Rep count" }))).toBe(false);
  expect(details?.contains(screen.getByText("Heaviest set of 6 reps", { selector: "p" }))).toBe(
    true,
  );
  fireEvent.click(summary);
  expect(details?.hasAttribute("open")).toBe(true);
});
