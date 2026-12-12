import { z } from "zod";
import { estimatedOneRepMaxRowSchema } from "./strength-exercise-history.ts";

const heaviestSetSchema = z.object({
  reps: z.number().int().positive(),
  weightKg: z.number().positive(),
  setId: z.string().uuid(),
  sourceProviders: z.array(z.string()),
});
const endpointSchema = heaviestSetSchema.extend({
  activityId: z.string().uuid(),
  date: z.string().date(),
});
const chartPointSchema = endpointSchema.pick({ date: true, weightKg: true });
const exerciseSchema = z.object({
  exerciseId: z.string().uuid(),
  exerciseIds: z.array(z.string().uuid()).optional(),
  exerciseName: z.string(),
  equipment: z.string().nullable(),
  estimatedStrength: estimatedOneRepMaxRowSchema.optional(),
  estimateTrend: z
    .object({
      highestKg: z.number().positive(),
      points: z
        .array(
          endpointSchema.omit({ setId: true, sourceProviders: true }).extend({
            estimateKg: z.number().positive(),
            averageKg: z.number().positive().nullable(),
          }),
        )
        .min(1),
    })
    .optional(),
  totalLoggedSets: z.number().int().nonnegative(),
  sessions: z.array(
    z.object({
      activityId: z.string().uuid(),
      date: z.string().date(),
      loggedSets: z.number().int().nonnegative(),
      sourceProviders: z.array(z.string()),
      heaviestSets: z.array(heaviestSetSchema),
    }),
  ),
  comparisons: z.array(
    z.object({
      reps: z.number().int().positive(),
      observedDates: z.number().int().positive(),
      first: endpointSchema,
      latest: endpointSchema.nullable(),
      history: z.array(chartPointSchema),
    }),
  ),
});
export const loggedSetComparisonSchema = z.object({
  exercises: z.array(exerciseSchema),
  research: z.object({ summary: z.string(), url: z.string().url() }),
});
export type LoggedSetExercise = z.infer<typeof exerciseSchema>;
export type LoggedSetComparison = z.infer<typeof loggedSetComparisonSchema>;

type LiveComparison = LoggedSetComparison["exercises"][number]["comparisons"][number];
type CachedComparison = Omit<LiveComparison, "history"> & Partial<Pick<LiveComparison, "history">>;

/**
 * Client input shape for snapshots cached before daily history was returned.
 * History is optional here so old snapshots can fall back to first/latest;
 * the live server contract above always requires it.
 */
export type CachedLoggedSetComparison = Omit<LoggedSetComparison, "exercises"> & {
  exercises: Array<Omit<LoggedSetExercise, "comparisons"> & { comparisons: CachedComparison[] }>;
};
