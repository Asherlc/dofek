import { z } from "zod";
import { dateSchema } from "../lib/date-schema.ts";
import { sleepChangeFindingSchema } from "../repositories/sleep-change-findings.ts";
import {
  healthMetricComparisonSchema,
  healthMetricIntentSchema,
  healthMetricKeySchema,
} from "./mobile-dashboard-contracts.ts";
import { trainingProgressionStrengthRowSchema } from "./training-progression-strength.ts";

export const findingsCategorySchema = z.enum(["sleep", "climbing", "recovery", "body", "strength"]);
export type FindingsCategory = z.infer<typeof findingsCategorySchema>;

const sleepEvidenceSchema = sleepChangeFindingSchema.shape.evidence;
type SleepChangeKind = z.infer<typeof sleepChangeFindingSchema>["kind"];

function sleepFindingSchema<K extends SleepChangeKind>(kind: K) {
  return z.object({
    id: z.literal(kind),
    category: z.literal("sleep"),
    kind: z.literal(kind),
    evidence: sleepEvidenceSchema,
  });
}

const comparisonWindowSchema = z.object({
  startDate: dateSchema,
  endDate: dateSchema,
});

type ClimbingFindingKind = "climbing_volume" | "climbing_attempts";

function climbingFindingSchema<K extends ClimbingFindingKind>(kind: K) {
  return z.object({
    id: z.literal(kind),
    category: z.literal("climbing"),
    kind: z.literal(kind),
    evidence: z.object({
      recentValue: z.number(),
      baselineWeeklyAverage: z.number(),
      increasePercent: z.number(),
      recentWindow: comparisonWindowSchema,
      baselineWindow: comparisonWindowSchema,
    }),
  });
}

const anomalyMetricKeySchema = z.enum(["resting_heart_rate", "hrv", "sleep_duration"]);

export const dailyAnomalyFindingSchema = z.object({
  id: z.string().startsWith("daily_anomaly:"),
  category: z.enum(["sleep", "recovery"]),
  kind: z.literal("daily_anomaly"),
  evidence: z.object({
    metric: anomalyMetricKeySchema,
    observedOn: dateSchema.nullable(),
    value: z.number(),
    baselineMean: z.number(),
    baselineStddev: z.number(),
    zScore: z.number(),
    delta: z.number().optional(),
    markerPosition: z.number().min(0).max(100).optional(),
  }),
});

const trendPeriodSchema = z.object({
  startDate: dateSchema,
  endDate: dateSchema,
  median: z.number(),
  observationCount: z.number().int().positive(),
});

/** Additive evidence for a sustained change; shipped clients ignore it. */
export const bodyTrendEvidenceSchema = z
  .object({
    recent: trendPeriodSchema,
    baseline: trendPeriodSchema,
    change: z.number(),
  })
  .refine(
    ({ recent, baseline, change }) => Math.abs(change - (recent.median - baseline.median)) <= 1e-9,
    {
      message: "Change must match the difference between the recent and baseline medians",
      path: ["change"],
    },
  );
export type BodyTrendEvidence = z.infer<typeof bodyTrendEvidenceSchema>;

export const baselineDeviationFindingSchema = z.object({
  id: z.string().startsWith("baseline_deviation:"),
  category: z.enum(["sleep", "recovery", "body"]),
  kind: z.literal("baseline_deviation"),
  evidence: z.object({
    metric: healthMetricKeySchema,
    observedOn: dateSchema.nullable(),
    value: z.number().nullable(),
    baselineMean: z.number().nullable(),
    baselineStddev: z.number().nullable(),
    deviation: z.number().nullable(),
    delta: z.number().optional(),
    markerPosition: z.number().min(0).max(100).optional(),
    statusToken: z.enum(["notable_deviation", "far_from_baseline"]),
    intent: healthMetricIntentSchema,
    comparison: healthMetricComparisonSchema.nullable(),
    trend: bodyTrendEvidenceSchema.optional(),
  }),
});

/** A progression row only qualifies once the server has authored a status. */
export const qualifiedStrengthRowSchema = trainingProgressionStrengthRowSchema.extend({
  status: z.enum(["ready", "stagnating"]),
});

const strengthFindingSchema = z.object({
  id: z.string().startsWith("strength_progression:"),
  category: z.literal("strength"),
  kind: z.literal("strength_progression"),
  evidence: qualifiedStrengthRowSchema,
});

export const insightFindingSchema = z.discriminatedUnion("kind", [
  sleepFindingSchema("sleep_duration"),
  sleepFindingSchema("sleep_onset"),
  sleepFindingSchema("sleep_wake_time"),
  climbingFindingSchema("climbing_volume"),
  climbingFindingSchema("climbing_attempts"),
  dailyAnomalyFindingSchema,
  baselineDeviationFindingSchema,
  strengthFindingSchema,
]);
export type InsightFinding = z.infer<typeof insightFindingSchema>;

export const insightsFindingsResponseSchema = z.object({
  evaluatedAt: z.iso.datetime(),
  timezone: z.string().min(1),
  findings: z.array(insightFindingSchema),
});
export type InsightsFindingsResponse = z.infer<typeof insightsFindingsResponseSchema>;
