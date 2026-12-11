// @vitest-environment jsdom

import { fireEvent, render, screen, within } from "@testing-library/react";
import type { StrengthExerciseHistoryRow } from "dofek-server/types";
import { describe, expect, it } from "vitest";
import { StrengthExerciseOrder } from "./StrengthExerciseOrder";

const squat: StrengthExerciseHistoryRow = {
  exerciseName: "Barbell Back Squat",
  equipment: null,
  estimatedStrength: null,
  exerciseOrder: {
    source: "Crimpd",
    baseline: {
      activityId: "33333333-3333-4333-8333-333333333333",
      date: "2026-05-01",
      position: 2,
      sets: [{ position: 1, resistance: 100, unit: "KG", reps: 5 }],
    },
    earlier: null,
  },
};

const pullUp: StrengthExerciseHistoryRow = {
  exerciseName: "Weighted Pull Up",
  equipment: null,
  estimatedStrength: null,
  exerciseOrder: {
    source: "Crimpd",
    baseline: {
      activityId: "11111111-1111-4111-8111-111111111111",
      date: "2026-05-01",
      position: 2,
      sets: [
        { position: 1, resistance: 20, unit: "KG", reps: 5 },
        { position: 3, resistance: 22.5, unit: "KG", reps: 4 },
      ],
    },
    earlier: {
      activityId: "22222222-2222-4222-8222-222222222222",
      date: "2026-06-01",
      position: 1,
      sets: [
        { position: 1, resistance: 25.5, unit: "KG", reps: 5 },
        { position: 2, resistance: 45, unit: "LBS", reps: 3 },
      ],
    },
  },
};

function renderCard(props: Partial<Parameters<typeof StrengthExerciseOrder>[0]> = {}) {
  return render(
    <StrengthExerciseOrder rows={[squat, pullUp]} loading={false} error={null} {...props} />,
  );
}

function selectorTrigger() {
  return screen.getByRole("button", { name: /^Exercise/ });
}

describe("StrengthExerciseOrder", () => {
  it("opens a labelled exercise selector with search and selects a lift", () => {
    renderCard();

    expect(selectorTrigger().getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(selectorTrigger());
    expect(selectorTrigger().getAttribute("aria-expanded")).toBe("true");

    const search = screen.getByRole("textbox", { name: "Search exercises" });
    fireEvent.change(search, { target: { value: "pull" } });
    expect(screen.queryByRole("button", { name: "Barbell Back Squat" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Weighted Pull Up" }));

    expect(selectorTrigger().getAttribute("aria-expanded")).toBe("false");
    expect(selectorTrigger().textContent).toContain("Weighted Pull Up");
  });

  it("shows when there is no exercise order evidence in the selected period", () => {
    renderCard({ rows: [{ ...squat, exerciseOrder: null }] });
    expect(screen.getByText("No exercise order evidence in this period")).toBeTruthy();
  });

  it("keeps the keep-first advice inside the priority condition", () => {
    renderCard();

    fireEvent.click(selectorTrigger());
    fireEvent.click(screen.getByRole("button", { name: "Weighted Pull Up" }));

    expect(
      screen.getByText(
        "If getting stronger at Weighted Pull Up is a priority, keep it first after warm-up.",
        { exact: false },
      ),
    ).toBeTruthy();
  });

  it("keeps set details closed and aligns sets by number with unknown cells marked", () => {
    renderCard();

    fireEvent.click(selectorTrigger());
    fireEvent.click(screen.getByRole("button", { name: "Weighted Pull Up" }));

    const details = screen.getByRole("button", { name: /Set details/ });
    expect(details.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("25.5 kg × 5")).toBeNull();

    fireEvent.click(details);
    const table = screen.getByLabelText("Set-number comparison");
    expect(within(table).getByText("25.5 kg × 5")).toBeTruthy();
    expect(within(table).getByText("45 lbs × 3")).toBeTruthy();
    expect(within(table).getByText("22.5 kg × 4")).toBeTruthy();
    expect(within(table).getAllByText("Not recorded").length).toBeGreaterThan(0);
    expect(within(table).getByText("3")).toBeTruthy();
    expect(screen.getByText(/Rest and effort may differ between sessions/)).toBeTruthy();
  });

  it("keeps the last loaded history visible with a visible message on background refresh failure", () => {
    renderCard({ error: "Network unavailable" });

    expect(screen.getByRole("alert").textContent).toContain("Refresh failed: Network unavailable");
    expect(selectorTrigger().textContent).toContain("Barbell Back Squat");
  });

  it("shows the error without history when there is no loaded data", () => {
    renderCard({ rows: [], error: "Network unavailable" });

    expect(screen.getByRole("alert").textContent).toContain("Network unavailable");
    expect(screen.queryByText("No exercise order evidence in this period")).toBeNull();
  });
});
