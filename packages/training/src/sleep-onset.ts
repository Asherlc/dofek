import { z } from "zod";

const nullableNumber = z.number().nullable();

/** Provider-agnostic sleep-onset evidence: a detected session start or a recorded asleep stage. */
export const sleepOnsetSchema = z.object({
  timestamp: z.iso.datetime(),
  method: z.enum(["provider_detected", "first_asleep_stage"]),
  source_session_id: z.string(),
  source_provider: z.string(),
  duration_minutes: nullableNumber,
});

export type SleepOnset = z.infer<typeof sleepOnsetSchema>;
