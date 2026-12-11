import type { CachedLoggedSetComparison, LoggedSetComparison } from "dofek-server/types";

const heaviestSet = (weightKg: number, reps: number, setId: string) => ({
  weightKg,
  reps,
  setId,
  sourceProviders: ["whoop"],
});
const bench6Nov3 = heaviestSet(80, 6, "set-bench-6-2026-11-03");
const bench6Nov7 = heaviestSet(82.5, 6, "set-bench-6-2026-11-07");
const bench8Nov12 = heaviestSet(70, 8, "set-bench-8-2026-11-12");
const bench6Nov20 = heaviestSet(85, 6, "set-bench-6-2026-11-20");
const dumbbell6Nov12 = heaviestSet(20, 6, "set-dumbbell-6-2026-11-12");

const bench6First = { ...bench6Nov3, activityId: "3", date: "2026-11-03" };
const bench6Middle = { ...bench6Nov7, activityId: "7", date: "2026-11-07" };
const bench6Latest = { ...bench6Nov20, activityId: "20", date: "2026-11-20" };
const bench8Only = { ...bench8Nov12, activityId: "12", date: "2026-11-12" };
const dumbbellOnly = {
  ...dumbbell6Nov12,
  activityId: "dumbbell-session",
  date: "2026-11-12",
};

export const loggedSetHistoryFixture = [
  { date: bench6First.date, weightKg: bench6First.weightKg },
  { date: bench6Middle.date, weightKg: bench6Middle.weightKg },
  { date: bench6Latest.date, weightKg: bench6Latest.weightKg },
];

const sessions = [
  {
    activityId: "3",
    date: "2026-11-03",
    loggedSets: 3,
    sourceProviders: ["whoop"],
    heaviestSets: [bench6Nov3],
  },
  {
    activityId: "7",
    date: "2026-11-07",
    loggedSets: 4,
    sourceProviders: ["whoop"],
    heaviestSets: [bench6Nov7],
  },
  {
    activityId: "12",
    date: "2026-11-12",
    loggedSets: 2,
    sourceProviders: ["whoop"],
    heaviestSets: [bench8Nov12],
  },
  {
    activityId: "20",
    date: "2026-11-20",
    loggedSets: 3,
    sourceProviders: ["whoop"],
    heaviestSets: [bench6Nov20],
  },
];

export const loggedSetFixture: LoggedSetComparison = {
  exercises: [
    {
      exerciseId: "bench",
      exerciseName: "Bench press",
      equipment: "Barbell",
      totalLoggedSets: 12,
      sessions,
      comparisons: [
        {
          reps: 6,
          observedDates: 3,
          first: bench6First,
          latest: bench6Latest,
          history: loggedSetHistoryFixture,
        },
        {
          reps: 8,
          observedDates: 1,
          first: bench8Only,
          latest: null,
          history: [{ date: bench8Only.date, weightKg: bench8Only.weightKg }],
        },
      ],
    },
    {
      exerciseId: "dumbbell",
      exerciseName: "Bench press",
      equipment: "Dumbbell",
      totalLoggedSets: 1,
      sessions: [
        {
          activityId: "dumbbell-session",
          date: "2026-11-12",
          loggedSets: 1,
          sourceProviders: ["whoop"],
          heaviestSets: [dumbbell6Nov12],
        },
      ],
      comparisons: [
        {
          reps: 6,
          observedDates: 1,
          first: dumbbellOnly,
          latest: null,
          history: [{ date: dumbbellOnly.date, weightKg: dumbbellOnly.weightKg }],
        },
      ],
    },
  ],
  research: {
    summary: "Supervised failure sets in trained men; bench-press and squat strength were tested.",
    url: "https://pmc.ncbi.nlm.nih.gov/articles/pmid/30153194/",
  },
};

export const legacyLoggedSetFixture: CachedLoggedSetComparison = {
  ...loggedSetFixture,
  exercises: loggedSetFixture.exercises.map((exercise) => ({
    ...exercise,
    comparisons: exercise.comparisons.map((comparison) => ({
      reps: comparison.reps,
      observedDates: comparison.observedDates,
      first: comparison.first,
      latest: comparison.latest,
    })),
  })),
};
