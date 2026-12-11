import { describe, expect, it } from "vitest";
import { loggedSetComparisonSchema } from "./logged-set-comparison.ts";

const endpoint = (date: string, weightKg: number) => ({
  reps: 5,
  weightKg,
  setId: "00000000-0000-4000-8000-000000000001",
  sourceProviders: ["strong"],
  activityId: "00000000-0000-4000-8000-000000000002",
  date,
});

const payload = {
  exercises: [
    {
      exerciseId: "00000000-0000-4000-8000-000000000003",
      exerciseName: "Bench Press",
      equipment: "Barbell",
      totalLoggedSets: 2,
      sessions: [],
      comparisons: [
        {
          reps: 5,
          observedDates: 2,
          first: endpoint("2026-05-01", 90),
          latest: endpoint("2026-05-08", 100),
          history: [
            { date: "2026-05-01", weightKg: 90 },
            { date: "2026-05-08", weightKg: 100 },
          ],
        },
      ],
    },
  ],
  research: { summary: "Recorded set evidence", url: "https://example.com/study" },
};

describe("loggedSetComparisonSchema", () => {
  it("requires history on the live contract", () => {
    const withoutHistory = {
      ...payload,
      exercises: payload.exercises.map((exercise) => ({
        ...exercise,
        comparisons: exercise.comparisons.map(({ history: _history, ...comparison }) => comparison),
      })),
    };

    expect(() => loggedSetComparisonSchema.parse(withoutHistory)).toThrow();
  });

  it("keeps only date and weightKg on chart points", () => {
    const withRichHistory = {
      ...payload,
      exercises: payload.exercises.map((exercise) => ({
        ...exercise,
        comparisons: exercise.comparisons.map((comparison) => ({
          ...comparison,
          history: [comparison.first, comparison.latest],
        })),
      })),
    };

    expect(loggedSetComparisonSchema.parse(withRichHistory)).toEqual(payload);
  });
});
