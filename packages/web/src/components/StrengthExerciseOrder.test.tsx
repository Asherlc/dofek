/** @vitest-environment jsdom */

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StrengthExerciseOrder } from "./StrengthExerciseOrder.tsx";

const squat = {
  exerciseName: "Barbell Back Squat",
  equipment: null,
  estimatedStrength: null,
  exerciseOrder: null,
};

const pullUpBaseline = {
  activityId: "11111111-1111-4111-8111-111111111111",
  date: "2026-05-01",
  position: 2,
  sets: [{ position: 1, resistance: 20, unit: "KG" as const, reps: 5 }],
};

const pullUpEarlier = {
  activityId: "22222222-2222-4222-8222-222222222222",
  date: "2026-06-01",
  position: 1,
  sets: [
    { position: 1, resistance: 25.5, unit: "KG" as const, reps: 5 },
    { position: 2, resistance: 45, unit: "LBS" as const, reps: 3 },
  ],
};

const orderOnlyPullUp = {
  exerciseName: "Weighted Pull Up",
  equipment: null,
  estimatedStrength: null,
  exerciseOrder: {
    source: "Crimpd" as const,
    baseline: pullUpBaseline,
    earlier: pullUpEarlier,
  },
};

const squatWithOrder = {
  ...squat,
  exerciseOrder: {
    source: "Crimpd" as const,
    baseline: {
      activityId: "33333333-3333-4333-8333-333333333333",
      date: "2026-05-20",
      position: 3,
      sets: [{ position: 1, resistance: 100, unit: "KG" as const, reps: 5 }],
    },
    earlier: null,
  },
};

function selectorSummary() {
  const trigger = screen.getByText("Exercise").closest("button");
  if (!(trigger instanceof HTMLElement)) throw new Error("Expected exercise selector trigger");
  return trigger;
}

function openSelector() {
  fireEvent.click(selectorSummary());
}

it("shows when there is no exercise order evidence in the selected period", () => {
  render(<StrengthExerciseOrder exercises={[squat]} />);
  expect(screen.getByText("No exercise order evidence in this period")).toBeInTheDocument();
});

describe("StrengthExerciseOrder exercise selector", () => {
  it("opens a native disclosure, focuses search, filters, and selects with focus returned to the trigger", () => {
    render(<StrengthExerciseOrder exercises={[squatWithOrder, orderOnlyPullUp]} />);

    openSelector();
    const search = screen.getByRole("searchbox", { name: "Search exercises" });
    expect(search).toHaveFocus();
    expect(screen.queryByRole("listbox")).toBeNull();

    fireEvent.change(search, { target: { value: "pull" } });
    expect(screen.queryByRole("button", { name: "Barbell Back Squat" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Weighted Pull Up" }));

    expect(selectorSummary()).toHaveFocus();
    expect(selectorSummary()).toHaveTextContent("Weighted Pull Up");
    expect(selectorSummary()).toHaveAttribute("aria-expanded", "false");
  });

  it("closes with Escape and returns focus to the trigger; no-results message for an unmatched search", () => {
    render(<StrengthExerciseOrder exercises={[squatWithOrder, orderOnlyPullUp]} />);

    openSelector();
    const search = screen.getByRole("searchbox", { name: "Search exercises" });
    fireEvent.change(search, { target: { value: "zzz" } });
    expect(screen.getByText("No exercises match “zzz”.")).toBeInTheDocument();

    fireEvent.keyDown(search, { key: "Escape" });
    expect(selectorSummary()).toHaveAttribute("aria-expanded", "false");
    expect(selectorSummary()).toHaveFocus();
  });

  it("closes with Escape from an option button and returns focus to the trigger", () => {
    render(<StrengthExerciseOrder exercises={[squatWithOrder, orderOnlyPullUp]} />);

    openSelector();
    fireEvent.keyDown(screen.getByRole("button", { name: "Barbell Back Squat" }), {
      key: "Escape",
    });

    expect(selectorSummary()).toHaveAttribute("aria-expanded", "false");
    expect(selectorSummary()).toHaveFocus();
  });

  it("does not pair same-name lifts with different equipment", () => {
    render(
      <StrengthExerciseOrder
        exercises={[
          {
            ...squatWithOrder,
            exerciseName: "Chest Press",
            equipment: "FREE-WEIGHT",
          },
          { ...orderOnlyPullUp, exerciseName: "Chest Press", equipment: "FREE_WEIGHT" },
        ]}
      />,
    );

    openSelector();
    fireEvent.click(screen.getByRole("button", { name: /FREE_WEIGHT/ }));

    expect(screen.getByRole("region", { name: "Exercise order evidence" })).toHaveTextContent(
      "Jun 1, 2026",
    );
  });
});

describe("StrengthExerciseOrder order evidence", () => {
  it("shows the observed date and position with a closed set table", () => {
    render(<StrengthExerciseOrder exercises={[squatWithOrder]} />);

    const callout = screen.getByRole("region", { name: "Exercise order evidence" });
    expect(callout).toHaveTextContent("May 20, 2026");
    expect(callout).toHaveTextContent("exercise 3");
    expect(callout).toHaveTextContent(/If getting stronger at Barbell Back Squat is a priority/);

    const details = screen.getByText("Set details").closest("details");
    expect(details).not.toHaveAttribute("open");
  });

  it("suggests keeping the lift first when the latest verified position is first", () => {
    render(<StrengthExerciseOrder exercises={[orderOnlyPullUp]} />);

    const callout = screen.getByRole("region", { name: "Exercise order evidence" });
    expect(callout).toHaveTextContent(
      "If getting stronger at Weighted Pull Up is a priority, keep it first after warm-up.",
    );
  });

  it("does not suggest keeping first when the latest verified position is later", () => {
    render(<StrengthExerciseOrder exercises={[squatWithOrder]} />);

    const callout = screen.getByRole("region", { name: "Exercise order evidence" });
    expect(callout).not.toHaveTextContent("keep it first");
  });

  it("keeps a later recorded set when an earlier set is missing and marks the missing cell unknown", () => {
    const skipped = {
      ...orderOnlyPullUp,
      exerciseOrder: {
        source: "Crimpd" as const,
        baseline: {
          ...pullUpBaseline,
          sets: [
            { position: 1, resistance: 20, unit: "KG" as const, reps: 5 },
            { position: 2, resistance: 22.5, unit: "KG" as const, reps: 5 },
            { position: 3, resistance: 25, unit: "KG" as const, reps: 4 },
          ],
        },
        earlier: {
          ...pullUpEarlier,
          sets: [
            { position: 1, resistance: 25.5, unit: "KG" as const, reps: 5 },
            { position: 3, resistance: 30, unit: "KG" as const, reps: 3 },
          ],
        },
      },
    };
    render(<StrengthExerciseOrder exercises={[skipped]} />);

    const table = screen.getByRole("table", { name: "Set-number comparison" });
    expect(within(table).getAllByRole("row")).toHaveLength(4);
    const setThreeRow = within(table).getByRole("row", { name: /^3 / });
    expect(within(setThreeRow).getByText("25 kg × 4")).toBeInTheDocument();
    expect(within(setThreeRow).getByText("30 kg × 3")).toBeInTheDocument();
    const setTwoRow = within(table).getByRole("row", { name: /^2 / });
    expect(within(setTwoRow).getByText("Not recorded")).toBeInTheDocument();
  });

  it("aligns both sessions by set number with missing cells marked and actual units and reps", () => {
    render(<StrengthExerciseOrder exercises={[orderOnlyPullUp]} />);

    const table = screen.getByRole("table", { name: "Set-number comparison" });
    expect(within(table).getByText(/May 1, 2026/)).toBeInTheDocument();
    expect(within(table).getByText(/Jun 1, 2026/)).toBeInTheDocument();
    expect(within(table).getByText("20 kg × 5")).toBeInTheDocument();
    expect(within(table).getByText("25.5 kg × 5")).toBeInTheDocument();
    expect(within(table).getByText("45 lbs × 3")).toBeInTheDocument();
    expect(within(table).getByText("Not recorded")).toBeInTheDocument();
  });
});
