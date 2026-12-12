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

it("defaults to Estimated 1RM with two view buttons above Recorded sessions", () => {
  render(<StrengthLoggedSetComparison data={loggedSetFixture} />);
  const estimate = screen.getByRole("button", { name: "Estimated 1RM" });
  const loads = screen.getByRole("button", { name: "Load by rep count" });
  expect(estimate.getAttribute("aria-pressed")).toBe("true");
  expect(loads.getAttribute("aria-pressed")).toBe("false");
  expect(screen.getByText("Estimated one-rep maximum (1RM)")).toBeTruthy();
  expect(screen.getAllByText("102.0 kg").length).toBeGreaterThan(0);
  expect(screen.getByText("Recorded sessions (4)").closest("details")?.contains(estimate)).toBe(
    false,
  );
  fireEvent.click(loads);
  expect(loads.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("Heaviest logged set by rep count")).toBeTruthy();
  expect(screen.getByRole("status")).toHaveTextContent("85.0 kg × 6 reps");
  expect(screen.getByRole("status")).toHaveTextContent("75.0 kg × 8 reps");
  expect(screen.queryByText(/Predicted weight/)).toBeNull();
});

it("falls back to loads from first and latest for legacy cached responses without estimateTrend", () => {
  render(<StrengthLoggedSetComparison data={legacyLoggedSetFixture} />);
  expect(screen.queryByRole("button", { name: "Estimated 1RM" })).toBeNull();
  expect(screen.getByText("Heaviest logged set by rep count")).toBeTruthy();
  expect(screen.getByRole("status")).toHaveTextContent("Nov 20, 2026");
  expect(screen.getByRole("status")).toHaveTextContent("85.0 kg × 6 reps");
  fireEvent.click(screen.getByText("View chart data"));
  expect(screen.getByRole("button", { name: /Nov 3, 2026.*80.0 kg × 6 reps/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /82.5 kg/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Nov 3, 2026.*80.0 kg × 6 reps/ }));
  expect(screen.getByRole("status")).toHaveTextContent("Nov 3, 2026 · 80.0 kg × 6 reps");
});

it("uses singular rep wording in loads legend and detail for one rep", () => {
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
                estimateTrend: undefined,
                comparisons: [
                  { ...base, reps: 1 },
                  { ...base, reps: 2 },
                ],
              }
            : exercise,
        ),
      }}
    />,
  );
  expect(screen.getByText("1 rep")).toBeTruthy();
  expect(screen.getByText("2 reps")).toBeTruthy();
  expect(screen.getByRole("status").textContent).not.toContain("× 1 reps");
});

it("shows a dash recent average and singleton loads for a sparse exercise", () => {
  render(<StrengthLoggedSetComparison data={loggedSetFixture} />);
  fireEvent.change(screen.getByRole("combobox", { name: "Exercise and equipment" }), {
    target: { value: "dumbbell" },
  });
  expect(screen.getByText("Recent average (last 3 sessions)")).toBeTruthy();
  expect(screen.getAllByText("—").length).toBeGreaterThan(0);
  expect(screen.getAllByText("24.0 kg").length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole("button", { name: "Load by rep count" }));
  expect(screen.getByRole("status")).toHaveTextContent("20.0 kg × 6 reps");
});

it("retains the trend and sessions during a range refresh", () => {
  render(<StrengthLoggedSetComparison data={loggedSetFixture} loading />);
  expect(screen.getByText("Estimated one-rep maximum (1RM)")).toBeTruthy();
  expect(screen.getByText("Recorded sessions (4)")).toBeTruthy();
});

it("renders compact counts and all heaviest sets per recorded session", () => {
  render(<StrengthLoggedSetComparison data={loggedSetFixture} />);
  expect(screen.getByText("12")).toBeTruthy();
  expect(screen.getByText(/logged sets across 4 recorded sessions/)).toBeTruthy();
  fireEvent.click(screen.getByText("Recorded sessions (4)"));
  const nov20 = screen.getByRole("rowheader", { name: "Nov 20, 2026" }).closest("tr");
  expect(nov20?.textContent).toContain("85.0 kg × 6 reps");
  expect(nov20?.textContent).toContain("75.0 kg × 8 reps");
  expect(screen.getByText("Heaviest sets")).toBeTruthy();
});

it("shows error independently", () => {
  render(<StrengthLoggedSetComparison error={new Error("Unavailable")} />);
  expect(screen.getByText("Unavailable")).toBeTruthy();
});

it("falls back to the first exercise when the selected exercise disappears", () => {
  const { rerender } = render(<StrengthLoggedSetComparison data={loggedSetFixture} />);
  fireEvent.change(screen.getByRole("combobox", { name: "Exercise and equipment" }), {
    target: { value: "dumbbell" },
  });
  expect(screen.getAllByText("24.0 kg").length).toBeGreaterThan(0);
  rerender(
    <StrengthLoggedSetComparison
      data={{ ...loggedSetFixture, exercises: loggedSetFixture.exercises.slice(0, 1) }}
    />,
  );
  expect(screen.getByText("12")).toBeTruthy();
  expect(screen.getAllByText("102.0 kg").length).toBeGreaterThan(0);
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

it("preserves server calendar dates in sessions", () => {
  render(<StrengthLoggedSetComparison data={loggedSetFixture} />);
  fireEvent.click(screen.getByText("Recorded sessions (4)"));
  expect(screen.getByRole("rowheader", { name: "Nov 3, 2026" })).toBeTruthy();
  expect(screen.getByRole("rowheader", { name: "Nov 12, 2026" })).toBeTruthy();
  expect(screen.getAllByText(/2026/).length).toBeGreaterThan(0);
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

  fireEvent.change(screen.getByRole("combobox", { name: "Exercise and equipment" }), {
    target: { value: "dumbbell" },
  });
  expect(within(status()).queryByText("Ready to progress")).toBeNull();
  expect(within(status()).getByText("Bench press · Dumbbell")).toBeTruthy();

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
  expect(details?.contains(screen.getByRole("button", { name: "Estimated 1RM" }))).toBe(false);
  fireEvent.click(summary);
  expect(details?.hasAttribute("open")).toBe(true);
});
