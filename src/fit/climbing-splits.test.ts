import { describe, expect, it, vi } from "vitest";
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
      { scope: "climb", sourceCompleted: true, sourceResult: "climbCompleted", fellOrHung: null },
    ]);
  });

  it("preserves an active split with missing or unsupported data without guessing facts", () => {
    const raw = { split_type: 9, status: 255, climb_grade_value: 999, climb_grading_scale: 10 };
    expect(normalizeFitClimbingSplit(raw, activityId, 3)).toMatchObject({
      externalId: `fit:climb:${activityId}:3`,
      title: "Climb 3",
      raw,
      reportedGrades: [],
      attempts: [{ scope: "climb", sourceCompleted: null, sourceResult: null, fellOrHung: null }],
    });
  });

  it("preserves contradictory completion evidence without asserting an outcome", () => {
    const entry = normalizeFitClimbingSplit({ ...split, status: 2, climb_send: 1 }, activityId, 1);
    expect(entry.attempts).toEqual([
      { scope: "climb", sourceCompleted: null, sourceResult: "climbAttempted", fellOrHung: true },
    ]);
  });
});

it.each([
  [{ status: 0 }, { sourceCompleted: false, sourceResult: "failure" }],
  [{ status: 1 }, { sourceCompleted: true, sourceResult: "success" }],
  [{ status: 2 }, { sourceCompleted: false, sourceResult: "climbAttempted" }],
  [{ status: 3 }, { sourceCompleted: true, sourceResult: "climbCompleted" }],
  [{ climb_send: 0 }, { sourceCompleted: false }],
  [{ climb_send: 1 }, { sourceCompleted: true }],
  [{ status: 1, climb_send: 0 }, { sourceResult: "success" }],
  [
    { status: 0, climb_send: 0 },
    { sourceCompleted: false, sourceResult: "failure" },
  ],
  [
    { status: 1, climb_send: 1 },
    { sourceCompleted: true, sourceResult: "success" },
  ],
  [{ status: 99, climb_send: 1 }, { sourceCompleted: true }],
  [
    { status: 3, climb_send: 2 },
    { sourceCompleted: true, sourceResult: "climbCompleted" },
  ],
  [{ status: "3", climb_send: "1" }, {}],
  [{ status: 1.5, climb_send: 0.5 }, {}],
  [{ status: 99, climb_send: 99 }, {}],
  [{}, {}],
])("normalizes independent completion evidence %j", (raw, expected) => {
  expect(normalizeFitClimbingSplit(raw, activityId, 1)).toStrictEqual({
    externalId: `fit:climb:${activityId}:1`,
    activityId,
    discipline: "rock_climbing",
    title: "Climb 1",
    raw,
    reportedGrades: [],
    attempts: [
      { scope: "climb", sourceCompleted: null, sourceResult: null, fellOrHung: null, ...expected },
    ],
  });
});

it.each([
  [{}, {}],
  [{ num_falls: 0 }, {}],
  [{ num_falls: 0.5 }, {}],
  [{ num_falls: -1 }, {}],
  [{ num_falls: "1" }, {}],
  [{ num_falls: 2 }, { fellOrHung: true }],
])("preserves only positive integer fall evidence: %j", (raw, facts) => {
  expect(normalizeFitClimbingSplit(raw, activityId, 1).attempts).toStrictEqual([
    { scope: "climb", sourceCompleted: null, sourceResult: null, fellOrHung: null, ...facts },
  ]);
});

it.each([
  [{}, []],
  [{ climb_grading_scale: 99, climb_grade_value: 6 }, []],
  [{ climb_grading_scale: 10, climb_grade_value: 6 }, []],
  [{ climb_grading_scale: 8, climb_grade_value: 999 }, []],
  [{ climb_grading_scale: 8, climb_grade_value: 1.5 }, []],
  [{ climb_grading_scale: "8", climb_grade_value: 6 }, []],
  [{ climb_grading_scale: 0, climb_grade_value: 57 }, [{ system: "yds", value: "5.10-" }]],
  [
    { climb_grading_scale: 3, climb_grade_value: 9 },
    [{ system: "british_adjectival", value: "HVS" }],
  ],
  [{ climb_grading_scale: 3, climb_grade_value: 2 }, []],
])(
  "normalizes supported grade evidence and rejects unsupported grades: %j",
  async (raw, expected) => {
    vi.resetModules();
    const { normalizeFitClimbingSplit: normalize } = await import("./climbing-splits.ts");
    expect(normalize(raw, activityId, 1).reportedGrades).toStrictEqual(expected);
  },
);

it.each([
  ["lead", "lead"],
  ["top-rope", "top_rope"],
  ["boulder", undefined],
  ["unknown", undefined],
])("maps Crux discipline %s to the recorded rope method", (discipline, expected) => {
  const entry = normalizeFitClimbingSplit(
    { split_type: 9, crux_discipline: discipline },
    activityId,
    1,
  );
  expect(entry.attempts[0]?.ropeMethod).toBe(expected);
});
