import { climbingProgressionFixture } from "../../components/climbing-progression-test-helpers";
import type { TrainingSection } from "../../lib/training-sections";

export const noPolarizationWeeks = {
  model: "treff-three-zone",
  activityScope: "cycling",
  threshold: 2,
  maxHr: 190,
  explanation: "Cached mobile polarization.",
  method: {
    formula: "Cached Treff formula.",
    zoneBasis: "Cached Treff zones.",
    calculationChoice: "Cached calculation choice.",
    interpretation: "Cached descriptive interpretation.",
    source: {
      title: "Treff source",
      url: "https://doi.org/10.3389/fphys.2019.00707",
    },
  },
  weeks: [],
};

export const sectionExpectations = {
  overview: { queries: ["training", "sportVolume"], cards: ["Training Load", "Weekly Volume"] },
  endurance: {
    queries: ["hrZones", "polarization", "sportVolume"],
    cards: ["Weekly Volume", "Easy-to-hard training balance"],
  },
  cycling: {
    queries: ["training", "sportVolume", "durability"],
    cards: ["Weekly Volume", "Vertical Ascent Rate", "Power after sustained riding"],
  },
  running: { queries: ["running", "sportVolume"], cards: ["Running", "Weekly Volume"] },
  strength: {
    queries: ["training", "strengthVolume", "loggedSets", "strengthHistory"],
    cards: ["Strength Volume", "Sets and performance", "Exercise order"],
  },
  hiking: { queries: ["sportVolume"], cards: ["Route comparison", "Weekly Volume"] },
  climbing: {
    queries: ["training", "strengths", "locationMap", "climbingVolume"],
    cards: ["Climbing Volume", "Climbing strengths"],
  },
  recovery: { queries: ["training"], cards: ["Training Load"] },
} satisfies Record<TrainingSection, { queries: string[]; cards: string[] }>;

export function defaultMockTrainingData(): Record<string, unknown> {
  return {
    workloadRatio: {
      context: {
        label: "Recent-to-baseline workload ratio",
        description:
          "Compares load from the latest 7 days with an equivalent 7-day baseline from the latest 28 days.",
        recentDays: 7,
        baselineDays: 28,
      },
      displayedDate: "2026-03-28",
      timeSeries: [
        {
          date: "2026-03-28",
          acuteLoad: 27.4,
          chronicLoad: 24.9,
          workloadRatio: 1.1,
        },
      ],
    },
    activities: [],
    weeklyVolume: [],
    progressiveOverload: [],
    verticalAscent: [],
    climbing: {
      gradeProgression: null,
      volumeByGrade: [],
      sessionSummary: [],
      hangboarding: {
        sessionCount: 0,
        totalDurationSeconds: 0,
        averageDurationSeconds: null,
        totalWorkDurationSeconds: null,
        totalRestDurationSeconds: null,
        workIntervalCount: null,
        averageHeartRate: null,
        peakHeartRate: null,
        latestSession: null,
        daily: [],
      },
    },
  };
}

export function trainingDataWithWeeklyVolume() {
  return {
    ...defaultMockTrainingData(),
    weeklyVolume: [{ week: "2026-03-23", canonical_type: "cycling", count: 1, hours: 2 }],
  };
}

export function trainingDataWithClimbingProgression() {
  return {
    ...defaultMockTrainingData(),
    climbing: {
      gradeProgression: climbingProgressionFixture(),
      volumeByGrade: [],
      sessionSummary: [],
    },
  };
}

export function recentCyclingActivityFixture() {
  return {
    id: 42,
    name: "Morning Ride",
    canonical_type: "cycling",
    primary_canonical_type: null,
    started_at: "2026-03-28T07:00:00.000Z",
    ended_at: "2026-03-28T08:00:00.000Z",
    avg_hr: 150,
    max_hr: 178,
    avg_power: 240,
    distance_meters: 24000,
    distance_state: { status: "available" },
    calories: 640,
  };
}

export const modelHrZonesFixture = {
  maxHr: 190,
  weeks: [],
  intensityDistribution: {
    model: "karvonen-five-zone",
    activityScope: "endurance",
    totalSeconds: 3600,
    zones: [{ zone: 2, label: "Aerobic", seconds: 3600, percent: 100 }],
    explanation: "Mobile descriptive intensity explanation.",
  },
};

export const modelPolarizationFixture = {
  model: "treff-three-zone",
  activityScope: "cycling",
  threshold: 2,
  maxHr: 190,
  explanation: "Mobile cycling polarization explanation.",
  method: {
    formula: "Mobile Treff formula.",
    zoneBasis: "Mobile Treff zones.",
    calculationChoice: "Mobile calculation choice.",
    interpretation: "Mobile descriptive PI interpretation.",
    source: {
      title: "Treff source",
      url: "https://doi.org/10.3389/fphys.2019.00707",
    },
  },
  weeks: [
    {
      week: "2026-07-20",
      z1Seconds: 4800,
      z2Seconds: 600,
      z3Seconds: 600,
      polarizationIndex: 2,
      totalSeconds: 6000,
      zonePercentages: { z1: 80, z2: 10, z3: 10 },
      status: "not_polarized",
      statusLabel: "Not polarized",
      explanation: "Server says exactly 2.00 is not polarized.",
    },
  ],
};

export const cachedIntensityFixture = {
  maxHr: 190,
  weeks: [],
  intensityDistribution: {
    model: "karvonen-five-zone",
    activityScope: "endurance",
    totalSeconds: 3600,
    zones: [{ zone: 2, label: "Aerobic", seconds: 3600, percent: 100 }],
    explanation: "Cached mobile intensity distribution.",
  },
};

export const neutralWorkloadTrainingData = {
  workloadRatio: {
    context: {
      label: "Recent-to-baseline workload ratio",
      description:
        "Compares load from the latest 7 days with an equivalent 7-day baseline from the latest 28 days.",
      recentDays: 5,
      baselineDays: 20,
    },
    displayedDate: "2026-03-28",
    timeSeries: [
      {
        date: "2026-03-28",
        dailyLoad: 0,
        acuteLoad: 133,
        chronicLoad: 33,
        workloadRatio: 4,
      },
    ],
  },
  activities: [],
  weeklyVolume: [],
  verticalAscent: [],
};

export const progressiveOverloadFixture = [
  {
    exerciseName: "Back Squat",
    equipment: "BARBELL",
    observations: [
      { week: "2026-03-09", totalVolumeKg: 1_000 },
      { week: "2026-03-23", totalVolumeKg: 1_200 },
    ],
    period: {
      startWeek: "2026-03-09",
      endWeek: "2026-03-23",
      observationCount: 2,
      elapsedWeekCount: 3,
    },
    slopeKgPerWeek: 100,
    trend: "increasing",
    uncertainty: {
      availability: "unavailable",
      level: 0.95,
      method: "residual_circular_moving_block_bootstrap",
      methodLabel: "95% moving-block interval",
      reason: "insufficient_observations",
      statement: "Uncertainty needs at least 4 recorded weeks; this estimate has 2.",
    },
    interpretation: "Recorded weekly volume increased over this period.",
    deloadContext:
      "Recorded volume cannot distinguish a planned deload from missed training or incomplete data.",
  },
];

export const decouplingRidesFixture = {
  workoutName: "Endurance",
  rides: [
    {
      activityId: "ride-1",
      name: "Endurance",
      date: "2026-03-15T12:00:00Z",
      elapsedSeconds: 3600,
      modality: null,
      percent: 4,
      method: "equal_elapsed_time_halves_power_to_heart_rate",
      powerMeasurementKind: "direct",
      heartRateMeasurementKind: "unknown",
      firstHalf: { meanWatts: 200, meanBpm: 130, coveragePct: 99, pairedSeconds: 1782 },
      secondHalf: { meanWatts: 195, meanBpm: 135, coveragePct: 98, pairedSeconds: 1764 },
    },
    {
      activityId: "ride-2",
      name: "Endurance",
      date: "2026-03-15T12:00:00Z",
      elapsedSeconds: 3600,
      modality: null,
      percent: 4,
      method: "equal_elapsed_time_halves_power_to_heart_rate",
      powerMeasurementKind: "direct",
      heartRateMeasurementKind: "unknown",
      firstHalf: { meanWatts: 200, meanBpm: 130, coveragePct: 99, pairedSeconds: 1782 },
      secondHalf: { meanWatts: 195, meanBpm: 135, coveragePct: 98, pairedSeconds: 1764 },
    },
  ],
};

export const companionIntensityFixture = {
  maxHr: 190,
  weeks: [],
  intensityDistribution: {
    model: "karvonen-five-zone",
    activityScope: "endurance",
    totalSeconds: 3600,
    zones: [{ zone: 2, label: "Aerobic", seconds: 3600, percent: 100 }],
    explanation: "Independent intensity data remains available.",
  },
};
