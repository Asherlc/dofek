import { z } from "zod";
import { dateStringSchema, timestampStringSchema } from "../lib/typed-sql.ts";
import { strengthSetRowSchema } from "./strength-set-estimate.ts";

const sourceExternalIdSchema = z.object({
  providerId: z.string(),
  externalId: z.string(),
  memberActivityId: z.string().optional(),
  subsource: z.string().nullable().optional(),
});

export const summaryRowSchema = strengthSetRowSchema.extend({
  activity_started_at: timestampStringSchema,
  session_date: dateStringSchema,
});

export const rowSchema = summaryRowSchema.extend({
  activity_name: z.string().nullable(),
  activity_ended_at: timestampStringSchema.nullable(),
  source_providers: z.array(z.string()),
  source_external_ids: z.array(sourceExternalIdSchema).nullable().default(null),
  member_activity_ids: z.array(z.string().uuid()),
  timezone: z.string().nullable(),
  start_utc_offset_minutes: z.coerce.number().int().nullable(),
  end_utc_offset_minutes: z.coerce.number().int().nullable(),
  local_time_source: z.string(),
  muscle_groups: z.array(z.string()).nullable(),
  exercise_type: z.string().nullable(),
  movement: z.string().nullable(),
});
