import { expect, it, vi } from "vitest";
import { StrengthProgressionRepository } from "./strength-progression-repository.ts";

it("tracks the best logged estimate per workout in order without requiring failure tags", async () => {
  const workout = (id: number, hour: number, weight: number, reps: number) => ({
    set_activity_id: "00000000-0000-4000-8000-000000000011",
    set_provider: "strong",
    exercise_id: "00000000-0000-4000-8000-000000000201",
    exercise_name: "Bench Press",
    equipment: "Barbell",
    exercise_index: 0,
    session_date: "2026-07-01",
    set_type: "working",
    set_index: 0,
    distance_meters: null,
    duration_seconds: null,
    rpe: null,
    notes: null,
    raw: {},
    activity_id: `00000000-0000-4000-8000-00000000000${id}`,
    activity_started_at: `2026-07-01T${hour}:00:00.000Z`,
    set_id: `00000000-0000-4000-8000-00000000010${id}`,
    weight_kg: weight,
    reps,
  });
  const second = workout(2, 13, 100, 3);
  const rows = [
    workout(1, 16, 90, 5),
    second,
    {
      ...second,
      set_index: 1,
      set_id: "00000000-0000-4000-8000-000000000105",
      weight_kg: 95,
      reps: 6,
    },
    workout(3, 10, 100, 1),
    workout(4, 19, 95, 5),
  ];
  const { exercises } = await new StrengthProgressionRepository(
    { execute: vi.fn().mockResolvedValue(rows) },
    "00000000-0000-4000-8000-000000000004",
    "UTC",
  ).listLoggedSetComparison(null);
  expect(exercises[0]?.estimatedStrength).toBeUndefined();
  expect(exercises[0]?.estimateTrend).toMatchObject({
    highestKg: 114,
    points: [
      { reps: 1, estimateKg: 100, averageKg: null },
      { activityId: second.activity_id, weightKg: 95, reps: 6, estimateKg: 114, averageKg: null },
      { estimateKg: 105, averageKg: expect.closeTo(319 / 3, 8) },
      { estimateKg: expect.closeTo(110.83333333, 6), averageKg: expect.closeTo(109.94444444, 6) },
    ],
  });
});
