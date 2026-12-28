import { localTimeSourceSchema } from "@dofek/format/record-local-time";
import { activityClassificationSchema } from "@dofek/training/activity-classification";
import { z } from "zod";
import { dateStringSchema, timestampStringSchema } from "../lib/typed-sql.ts";
import { activityOriginColumnsSchema } from "../models/activity-origin.ts";
import { activitySourceSchema } from "../models/activity-source.ts";

export type ActivityMergeStage =
  | "groupLockMs"
  | "visibleSelectionMs"
  | "decisionMs"
  | "membersMs"
  | "writesMs"
  | "aliasesMs";

export const mergePreviewRowSchema = z.object({
  original_group_id: z.string(),
  original_activity_id: z.string(),
  source_name: z.string(),
  activity_type: z.string(),
  covers_selection: z.boolean(),
});

export const powerCurveSampleSchema = z.object({
  activity_id: z.string(),
  activity_date: z.string(),
  power: z.coerce.number(),
  interval_s: z.coerce.number(),
});

export const normalizedPowerSampleSchema = z.object({
  activity_id: z.string(),
  activity_date: z.string(),
  activity_name: z.string().nullable(),
  power: z.coerce.number(),
  interval_s: z.coerce.number(),
});

export const vo2MaxEstimateSchema = z.object({
  activity_id: z.string(),
  activity_date: dateStringSchema,
  method: z.string(),
  vo2max: z.coerce.number(),
});

export const activityMergeStoredDecisionSchema = z.object({
  confirmed_recording_activity_id: z.guid().nullable(),
  manual_merge_canonical_type: z.string().nullable(),
});

export const activityListRowSchema = z.object({
  id: z.string(),
  canonical_type: z.string(),
  /** Recording origin type for source provenance. */
  primary_canonical_type: z.string().nullable(),
  provider_type: z.string(),
  modality: z.string().nullable().optional().default(null),
  started_at: timestampStringSchema,
  ended_at: timestampStringSchema.nullable(),
  name: z.string().nullable(),
  provider_id: z.string(),
  timezone: z.string().nullable(),
  start_utc_offset_minutes: z.coerce.number().nullable(),
  end_utc_offset_minutes: z.coerce.number().nullable(),
  local_time_source: localTimeSourceSchema,
  source_providers: z.array(z.string()),
  member_activity_ids: z.array(z.string()).optional().default([]),
  /** Internal serving scope: never exposed on API items. */
  active_member_activity_ids: z.array(z.string()).optional().default([]),
  history_refresh_version: z.string().nullable().optional().default(null),
  avg_hr: z.number().nullable(),
  max_hr: z.number().nullable(),
  avg_power: z.number().nullable(),
  distance_meters: z.number().nullable(),
  elevation_gain_m: z.number().nullable().default(null),
  total_count: z.coerce.number(),
});

/** History rows always carry the authorized canonical version as text. */
export const historyActivityListRowSchema = activityListRowSchema.extend({
  canonical_type: activityClassificationSchema.shape.canonicalType,
  modality: activityClassificationSchema.shape.modality.default(null),
  active_member_activity_ids: z.array(z.string()),
  history_refresh_version: z.string(),
});

export const activityDetailRowSchema = z.object({
  ...activityOriginColumnsSchema.shape,
  origin_evidence: z.array(
    z.object({
      upstreamMemberActivityId: z.string(),
      downstreamMemberActivityId: z.string(),
      field: z.string(),
      value: z.string(),
    }),
  ),
  id: z.string(),
  displayed_date: dateStringSchema,
  canonical_type: z.string(),
  /** Recording origin type for source provenance. */
  primary_canonical_type: z.string().nullable(),
  raw_type: z.string(),
  modality: z.string().nullable().optional().default(null),
  started_at: timestampStringSchema,
  ended_at: timestampStringSchema.nullable(),
  name: z.string().nullable(),
  notes: z.string().nullable(),
  perceived_exertion: z.number().nullable(),
  provider_id: z.string(),
  timezone: z.string().nullable(),
  start_utc_offset_minutes: z.coerce.number().nullable(),
  end_utc_offset_minutes: z.coerce.number().nullable(),
  local_time_source: localTimeSourceSchema,
  subsource: z.string().nullable(),
  source_providers: z.array(z.string()),
  source_external_ids: z.array(activitySourceSchema).nullable(),
  absent_source_external_ids: z.array(activitySourceSchema).nullable().default(null),
  member_activity_ids: z.array(z.string()).optional().default([]),
  fit_recovery_error: z.boolean(),
  avg_hr: z.number().nullable(),
  max_hr: z.number().nullable(),
  avg_power: z.number().nullable(),
  max_power: z.number().nullable(),
  avg_speed: z.number().nullable(),
  max_speed: z.number().nullable(),
  avg_cadence: z.number().nullable(),
  total_distance: z.number().nullable(),
  elevation_gain_m: z.number().nullable(),
  elevation_loss_m: z.number().nullable(),
  sample_count: z.number().nullable(),
  provider_absent_at: timestampStringSchema.nullable().optional().default(null),
});

export const groupedActivityDetailRowSchema = activityDetailRowSchema.extend({
  canonical_type: activityClassificationSchema.shape.canonicalType,
  modality: activityClassificationSchema.shape.modality.default(null),
});

export const activityCalendarContextSchema = groupedActivityDetailRowSchema.pick({
  id: true,
  canonical_type: true,
  displayed_date: true,
});

export const streamPointRowSchema = z.object({
  recorded_at: timestampStringSchema,
  heart_rate: z.number().nullable(),
  power: z.number().nullable(),
  speed: z.number().nullable(),
  cadence: z.number().nullable(),
  altitude: z.number().nullable(),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  skin_temperature: z.number().nullable().optional().default(null),
  skin_temperature_recorded_at: timestampStringSchema.nullable().optional().default(null),
});

export const hrZoneRowSchema = z.object({
  zone: z.coerce.number(),
  seconds: z.coerce.number(),
});

export const powerZoneRowSchema = z.object({
  zone: z.coerce.number(),
  seconds: z.coerce.number(),
});

export const activitySensorWindowRowSchema = z.object({
  provider_type: z.string().nullable(),
  id: z.string(),
  user_id: z.string(),
  started_at: timestampStringSchema,
  ended_at: timestampStringSchema.nullable(),
  member_activity_ids: z.array(z.string()),
});

export const activitySummaryReadModelRowSchema = z.object({
  activity_id: z.string(),
  avg_hr: z.number().nullable(),
  max_hr: z.number().nullable(),
  avg_power: z.number().nullable(),
  max_power: z.number().nullable(),
  avg_speed: z.number().nullable(),
  max_speed: z.number().nullable(),
  avg_cadence: z.number().nullable(),
  cadence_basis: z.enum(["cadence_samples", "step_intervals", "unknown"]).nullable().optional(),
  cadence_observed_seconds: z.number().nullable().optional(),
  cadence_coverage_percent: z.number().nullable().optional(),
  avg_stride_length: z.number().nullable().optional(),
  avg_stance_time: z.number().nullable().optional(),
  avg_vertical_osc: z.number().nullable().optional(),
  total_distance: z.number().nullable(),
  elevation_gain_m: z.number().nullable(),
  elevation_loss_m: z.number().nullable(),
  sample_count: z.number().nullable(),
  centroid_lat: z.number().nullable().default(null),
  centroid_lng: z.number().nullable().default(null),
});

/** Running-form evidence carried from the bounded summary into an owned activity row. */
export type ActivitySummaryFormColumns = Pick<
  z.infer<typeof activitySummaryReadModelRowSchema>,
  | "cadence_basis"
  | "cadence_observed_seconds"
  | "cadence_coverage_percent"
  | "avg_stride_length"
  | "avg_stance_time"
  | "avg_vertical_osc"
>;

export const activityIdResolutionSchema = z.object({
  requested_id: z.string(),
  resolved_group_id: z.string(),
  resolution_kind: z.enum(["group", "member", "alias"]),
});

export type ActivityIdResolution = z.infer<typeof activityIdResolutionSchema>;
