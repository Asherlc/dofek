import { describe, expect, it } from "vitest";
import { isActiveClimbingSplit, normalizeFitClimbingSplit } from "./climbing-splits.ts";

const activityId = "00000000-0000-4000-8000-000000000001";
const split = {
  split_type: 9,
  sport: 31,
  status: 2,
  climb_send: 0,
  num_falls: 1,
  climb_grading_scale: 8,
  climb_grade_value: 6,
  start_time: "2026-11-10T12:00:00.000Z",
  end_time: "2026-11-10T12:00:12.000Z",
  total_elapsed_time: 12,
  first_lap_index: 0,
};

describe("FIT climbing split normalization", () => {
  it("preserves the complete raw split and the recorded attempt", () => {
    expect(isActiveClimbingSplit(split)).toBe(true);
    expect(normalizeFitClimbingSplit(split, activityId, 1, "FIT File")).toEqual({
      externalId: `fit:climb:${activityId}:1`,
      activityId,
      discipline: "rock_climbing",
      title: "Climb 1",
      sourceName: "FIT File",
      raw: split,
      reportedGrades: [{ value: "V5", system: "v_scale" }],
      attempts: [
        {
          scope: "climb",
          sourceCompleted: false,
          sourceResult: "climbAttempted",
          fellOrHung: true,
        },
      ],
    });
  });

  it.each([10, 3, undefined, 255])("excludes non-climbing-active split type %s", (splitType) => {
    expect(isActiveClimbingSplit({ split_type: splitType })).toBe(false);
  });

  it.each([
    [0, 10, "5.10a", "yds"],
    [2, 10, "6a+", "french"],
    [9, 8, "6a+", "font"],
    [8, 6, "V5", "v_scale"],
    [5, 10, "14", "ewbank"],
  ])("interprets Garmin grade scale %i and grade %i", (scale, grade, value, system) => {
    const entry = normalizeFitClimbingSplit(
      { ...split, climb_grading_scale: scale, climb_grade_value: grade },
      activityId,
      2,
    );
    expect(entry.reportedGrades).toEqual([{ value, system }]);
  });

  it("records completion without interpreting zero falls as a free send", () => {
    const entry = normalizeFitClimbingSplit(
      { ...split, status: 3, climb_send: 1, num_falls: 0 },
      activityId,
      2,
    );
    expect(entry.attempts).toEqual([
      { scope: "climb", sourceCompleted: true, sourceResult: "climbCompleted" },
    ]);
  });

  it("preserves an active split with missing or unsupported data without guessing facts", () => {
    const raw = { split_type: 9, status: 255, climb_grade_value: 999, climb_grading_scale: 10 };
    expect(normalizeFitClimbingSplit(raw, activityId, 3)).toMatchObject({
      externalId: `fit:climb:${activityId}:3`,
      title: "Climb 3",
      raw,
      reportedGrades: [],
      attempts: [{ scope: "climb" }],
    });
  });

  it("preserves contradictory completion evidence without asserting an outcome", () => {
    const entry = normalizeFitClimbingSplit({ ...split, status: 2, climb_send: 1 }, activityId, 1);
    expect(entry.attempts).toEqual([
      { scope: "climb", sourceResult: "climbAttempted", fellOrHung: true },
    ]);
  });
});
