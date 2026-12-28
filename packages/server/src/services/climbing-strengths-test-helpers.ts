import { buildClimbingStrengths, type ClimbingStrengthsObservation } from "./climbing-strengths.ts";

export const observation = (
  patch: Partial<ClimbingStrengthsObservation> = {},
): ClimbingStrengthsObservation => ({
  identity: "climb",
  contextKey: "boulder",
  laneKey: "boulder",
  gradeSystem: "v_scale",
  contextLabel: "Bouldering · V scale",
  setting: "indoor",
  grade: "V4",
  gradeSortValue: 4,
  wallAngle: null,
  holdTypes: null,
  outcome: "not_sent",
  example: {
    logEntryId: "log",
    activityId: null,
    name: "Problem",
    grade: "V4",
    date: "2026-10-20",
    providerId: "kaya",
    sourceName: "KAYA",
    sourceUrl: null,
    outcome: "not_sent",
  },
  ...patch,
});

export function climbingStrengthsPendingContext() {
  const seed = {
    userId: "user-1",
    logEntryId: "log",
    providerId: "openbeta",
    externalId: "route",
    sourceUrl: null,
    name: "Problem",
    kind: "boulder",
    setting: "indoor",
    locations: [],
  };
  const context = {
    status: "ready",
    fetchedAt: null,
    expiresAt: null,
    error: null,
    sources: [
      {
        providerId: "openbeta",
        searchComplete: true,
        matches: [
          {
            confidence: "source",
            candidate: {
              providerId: "openbeta",
              externalId: "route",
              url: "https://openbeta.io/climb/route",
              name: "Problem",
              kind: "boulder",
              setting: "indoor",
              grade: null,
              angle: null,
              tags: [],
              locations: [
                {
                  scope: "area",
                  externalId: "area",
                  name: "Wall",
                  coordinates: null,
                  context: {
                    url: "https://openbeta.io/area/area",
                    type: null,
                    sections: [],
                    tags: [
                      {
                        kind: "hold",
                        sourceKey: "crimp",
                        label: "Crimps",
                        category: null,
                        scope: "direct",
                        inheritedFrom: null,
                        count: null,
                      },
                    ],
                    statistics: [],
                  },
                },
              ],
            },
          },
        ],
      },
    ],
  };
  return { seed, context };
}

export function climbingStrengthsPanelFixture(activityId: string) {
  const example = {
    logEntryId: "send-log",
    activityId,
    name: "Corner",
    grade: "V4",
    date: "2025-02-05",
    providerId: "kaya",
    sourceName: "KAYA",
    sourceUrl: null,
    outcome: "sent" as const,
  };
  const sent: ClimbingStrengthsObservation = {
    identity: "corner",
    contextKey: "boulder-free-v",
    laneKey: "boulder-free",
    gradeSystem: "v_scale",
    contextLabel: "Bouldering · V scale",
    setting: "indoor",
    grade: "V4",
    gradeSortValue: 4,
    wallAngle: null,
    holdTypes: ["crimp"],
    tags: [
      {
        providerId: "kaya",
        sourceKey: "technical",
        label: "Technical",
        categoryKey: "6",
        categoryLabel: "Style",
      },
    ],
    outcome: "sent",
    example,
  };
  const observations = [
    sent,
    {
      ...sent,
      outcome: "not_sent" as const,
      example: { ...example, logEntryId: "earlier-failure", outcome: "not_sent" as const },
    },
    {
      ...sent,
      identity: "project",
      outcome: "not_sent" as const,
      example: {
        ...example,
        logEntryId: "project-log",
        name: "Project",
        outcome: "not_sent" as const,
      },
    },
    {
      ...sent,
      identity: "unknown",
      outcome: null,
      example: { ...example, logEntryId: "unknown-log" },
    },
  ];
  const input = {
    days: 30,
    endDate: "2025-02-05",
    climbKind: "boulder" as const,
    setting: "indoor" as const,
  };
  return { example, observations, input };
}

export const climbingStrengthsAnchorObservation = (
  endDate: string,
): ClimbingStrengthsObservation => ({
  identity: "climb",
  contextKey: "boulder",
  laneKey: "boulder",
  gradeSystem: "v_scale",
  contextLabel: "Bouldering",
  setting: "indoor",
  grade: "V4",
  gradeSortValue: 4,
  wallAngle: null,
  holdTypes: ["crimp"],
  outcome: "not_sent",
  example: {
    logEntryId: "log",
    activityId: null,
    name: "Problem",
    grade: "V4",
    date: endDate,
    providerId: "kaya",
    sourceName: "KAYA",
    sourceUrl: null,
    outcome: "not_sent",
  },
});

export const climbingStrengthsAnchorProgress = (endDate: string) => [
  {
    startDate: endDate,
    endDate,
    rows: [
      {
        key: "crimp",
        cells: [
          {
            grade: "V4",
            sends: 0,
            climbs: 1,
            unknownOutcomes: 0,
            successRate: 0,
            sampleStatus: "limited" as const,
          },
        ],
      },
    ],
  },
];

const window = { startDate: "2026-08-15", endDate: "2026-10-20" };
export const analyze = (observations: ClimbingStrengthsObservation[]) =>
  buildClimbingStrengths(observations, window);
export const dated = (date: string, patch: Partial<ClimbingStrengthsObservation> = {}) => {
  const entry = observation(patch);
  return { ...entry, example: { ...entry.example, date } };
};

export const mixedSettingObservations = () =>
  (["indoor", "outdoor"] as const).map((setting) =>
    observation({
      identity: setting,
      setting,
      outcome: setting === "indoor" ? "sent" : "not_sent",
      wallAngle: { category: "slab" },
      holdTypes: ["crimp"],
    }),
  );

/** Literal expectations for the server's monthly cell contract. */
export const progressCell = (
  grade: string,
  sends: number,
  climbs: number,
  unknownOutcomes: number,
  successRate: number | null,
  sampleStatus: "no_data" | "limited" | "available",
) => ({ grade, sends, climbs, unknownOutcomes, successRate, sampleStatus });

export const resolvedGradeMonthlyProgress = [
  {
    startDate: "2026-08-15",
    endDate: "2026-08-31",
    rows: [
      {
        key: "crimp",
        cells: [progressCell("V4", 0, 1, 0, 0, "limited")],
      },
    ],
  },
  {
    startDate: "2026-09-01",
    endDate: "2026-09-30",
    rows: [
      {
        key: "crimp",
        cells: [progressCell("V4", 1, 1, 0, 100, "limited")],
      },
    ],
  },
  {
    startDate: "2026-10-01",
    endDate: "2026-10-20",
    rows: [
      {
        key: "crimp",
        cells: [progressCell("V4", 0, 1, 1, null, "limited")],
      },
    ],
  },
];

export const emptyClippedMonth = {
  startDate: "2026-08-15",
  endDate: "2026-08-31",
  rows: [
    {
      key: "indoor",
      cells: [
        progressCell("V3", 0, 0, 0, null, "no_data"),
        progressCell("V4", 0, 0, 0, null, "no_data"),
      ],
    },
    {
      key: "outdoor",
      cells: [
        progressCell("V3", 0, 0, 0, null, "no_data"),
        progressCell("V4", 0, 0, 0, null, "no_data"),
      ],
    },
  ],
};

export const mixedGradeMonthlyObservations = (): ClimbingStrengthsObservation[] => [
  dated("2026-08-16", {
    identity: "sloper-high",
    holdTypes: ["sloper"],
    grade: "V10",
    gradeSortValue: 10,
    outcome: null,
  }),
  dated("2026-08-17", {
    identity: "crimp-high",
    holdTypes: ["crimp"],
    grade: "V10",
    gradeSortValue: 10,
    outcome: "sent",
  }),
  dated("2026-08-18", { identity: "sloper-low", holdTypes: ["sloper"] }),
  dated("2026-09-01", { identity: "sloper-low", holdTypes: ["sloper"], outcome: "sent" }),
  dated("2026-09-30", {
    identity: "sloper-high",
    holdTypes: ["sloper"],
    grade: "V10",
    gradeSortValue: 10,
    outcome: "sent",
  }),
  ...Array.from({ length: 5 }, (_, index) =>
    dated("2026-08-19", {
      identity: `crimp-low-${index}`,
      holdTypes: ["crimp"],
      outcome: index < 2 ? "sent" : "not_sent",
    }),
  ),
  dated("2026-08-20", { identity: "crimp-low-0", holdTypes: ["crimp"], outcome: null }),
  dated("2026-08-21", { identity: "crimp-low-0", holdTypes: ["crimp"] }),
  dated("2026-10-20", { identity: "crimp-low-0", holdTypes: ["crimp"], outcome: null }),
  dated("2026-08-20", {
    identity: "outdoor",
    holdTypes: ["crimp"],
    setting: "outdoor",
    outcome: "sent",
  }),
  dated("2026-08-20", {
    identity: "missing-trait",
    grade: "V8",
    gradeSortValue: 8,
    outcome: "sent",
  }),
];

export const mixedGradeMonthlyProgress = [
  {
    startDate: "2026-08-15",
    endDate: "2026-08-31",
    rows: [
      {
        key: "crimp",
        cells: [
          progressCell("V4", 3, 6, 0, 50, "available"),
          progressCell("V8", 0, 0, 0, null, "no_data"),
          progressCell("V10", 1, 1, 0, 100, "limited"),
        ],
      },
      {
        key: "sloper",
        cells: [
          progressCell("V4", 0, 1, 0, 0, "limited"),
          progressCell("V8", 0, 0, 0, null, "no_data"),
          progressCell("V10", 0, 1, 1, null, "limited"),
        ],
      },
    ],
  },
  {
    startDate: "2026-09-01",
    endDate: "2026-09-30",
    rows: [
      {
        key: "crimp",
        cells: [
          progressCell("V4", 0, 0, 0, null, "no_data"),
          progressCell("V8", 0, 0, 0, null, "no_data"),
          progressCell("V10", 0, 0, 0, null, "no_data"),
        ],
      },
      {
        key: "sloper",
        cells: [
          progressCell("V4", 1, 1, 0, 100, "limited"),
          progressCell("V8", 0, 0, 0, null, "no_data"),
          progressCell("V10", 1, 1, 0, 100, "limited"),
        ],
      },
    ],
  },
  {
    startDate: "2026-10-01",
    endDate: "2026-10-20",
    rows: [
      {
        key: "crimp",
        cells: [
          progressCell("V4", 0, 1, 1, null, "limited"),
          progressCell("V8", 0, 0, 0, null, "no_data"),
          progressCell("V10", 0, 0, 0, null, "no_data"),
        ],
      },
      {
        key: "sloper",
        cells: [
          progressCell("V4", 0, 0, 0, null, "no_data"),
          progressCell("V8", 0, 0, 0, null, "no_data"),
          progressCell("V10", 0, 0, 0, null, "no_data"),
        ],
      },
    ],
  },
];
