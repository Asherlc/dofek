import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { fitness, resolveImplicitUserId } from "./core.ts";
import {
  activityModalityEnum,
  canonicalActivityTypeEnum,
  fingerLoadingExerciseEnum,
  fingerLoadingGripPositionEnum,
  fingerLoadingLateralityEnum,
  setTypeEnum,
  sleepStageNameEnum,
} from "./enums.ts";
import { exercise, provider, userProfile } from "./reference.ts";

// ============================================================
// Strength training
// ============================================================

export const strengthSet = fitness.table(
  "strength_set",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    activityId: uuid("activity_id")
      .notNull()
      .references(() => activity.id, { onDelete: "cascade" }),
    exerciseId: uuid("exercise_id")
      .notNull()
      .references(() => exercise.id, { onDelete: "cascade" }),
    exerciseIndex: integer("exercise_index").notNull(),
    setIndex: integer("set_index").notNull(),
    setType: setTypeEnum("set_type").default("working"),
    weightKg: real("weight_kg"),
    reps: integer("reps"),
    distanceMeters: real("distance_meters"),
    durationSeconds: integer("duration_seconds"),
    strapLocation: text("strap_location"),
    strapLocationLaterality: text("strap_location_laterality"),
    rpe: real("rpe"),
    notes: text("notes"),
    raw: jsonb("raw").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("strength_set_activity_idx").on(table.activityId)],
);

export const fingerLoadingEntry = fitness.table(
  "finger_loading_entry",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    activityId: uuid("activity_id")
      .notNull()
      .references(() => activity.id, { onDelete: "cascade" }),
    exercise: fingerLoadingExerciseEnum("exercise").notNull(),
    edgeSizeMm: real("edge_size_mm"),
    gripPosition: fingerLoadingGripPositionEnum("grip_position"),
    externalLoadKg: real("external_load_kg").notNull(),
    bodyweightKg: real("bodyweight_kg").notNull(),
    laterality: fingerLoadingLateralityEnum("laterality").notNull(),
    setCount: integer("set_count").notNull(),
    holdDurationSeconds: real("hold_duration_seconds").notNull(),
    restIntervalSeconds: integer("rest_interval_seconds").notNull(),
    rpe: real("rpe"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("finger_loading_entry_activity_idx").on(table.activityId),
    check(
      "finger_loading_entry_edge_size_positive",
      sql`${table.edgeSizeMm} IS NULL OR ${table.edgeSizeMm} > 0`,
    ),
    check("finger_loading_entry_bodyweight_positive", sql`${table.bodyweightKg} > 0`),
    check(
      "finger_loading_entry_effective_load_positive",
      sql`${table.bodyweightKg} + ${table.externalLoadKg} > 0`,
    ),
    check("finger_loading_entry_set_count_positive", sql`${table.setCount} > 0`),
    check("finger_loading_entry_hold_duration_positive", sql`${table.holdDurationSeconds} > 0`),
    check("finger_loading_entry_rest_interval_nonnegative", sql`${table.restIntervalSeconds} >= 0`),
    check(
      "finger_loading_entry_rpe_range",
      sql`${table.rpe} IS NULL OR (${table.rpe} >= 0 AND ${table.rpe} <= 10)`,
    ),
  ],
);

// ============================================================
// Cardio / endurance activities
// ============================================================

export const runningRaceResult = fitness.table(
  "running_race_result",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => userProfile.id),
    providerId: text("provider_id")
      .notNull()
      .references(() => provider.id),
    sourceActivityId: text("source_activity_id").notNull(),
    sourceName: text("source_name"),
    sourceSport: text("source_sport").notNull(),
    sourceDateTime: text("source_date_time").notNull(),
    distanceMeters: doublePrecision("distance_meters").notNull(),
    finishSeconds: doublePrecision("finish_seconds").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.providerId, table.sourceActivityId] })],
);

export const activityGroup = fitness.table(
  "activity_group",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .$defaultFn(resolveImplicitUserId)
      .references(() => userProfile.id),
    anchorActivityId: uuid("anchor_activity_id"),
    // No FK: a reverse FK to activity would cycle with activity_user_group_fk
    // and the account-erasure planner rejects FK cycles. Serving views
    // validate the stored ID is a live member and ignore it otherwise.
    confirmedRecordingActivityId: uuid("confirmed_recording_activity_id"),
    // Classification persisted by a manual span merge that carried a confirmed
    // original or a prior manual classification; outranks the representative
    // fallback in the serving views. Null for ordinary groups.
    manualMergeCanonicalType: canonicalActivityTypeEnum("manual_merge_canonical_type"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    manualMerge: boolean("manual_merge").notNull().default(false),
  },
  (table) => [uniqueIndex("activity_group_user_id_idx").on(table.userId, table.id)],
);

export const activity = fitness.table(
  "activity",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    groupId: uuid("group_id").notNull().defaultRandom(),
    providerId: text("provider_id")
      .notNull()
      .references(() => provider.id),
    userId: uuid("user_id")
      .notNull()
      .$defaultFn(resolveImplicitUserId)
      .references(() => userProfile.id),
    externalId: text("external_id").notNull(),
    canonicalType: canonicalActivityTypeEnum("canonical_type").notNull(),
    providerType: text("provider_type").notNull(),
    modality: activityModalityEnum("modality"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    name: text("name"),
    notes: text("notes"),
    perceivedExertion: real("perceived_exertion"),
    sourceName: text("source_name"),
    timezone: text("timezone"), // IANA timezone (e.g. "America/New_York")
    startUtcOffsetMinutes: bigint("start_utc_offset_minutes", { mode: "number" }),
    endUtcOffsetMinutes: bigint("end_utc_offset_minutes", { mode: "number" }),
    localTimeSource: text("local_time_source").notNull().default("unknown"),
    rejectedProviderTimezone: text("rejected_provider_timezone"),
    rejectedProviderStartUtcOffsetMinutes: bigint("rejected_provider_start_utc_offset_minutes", {
      mode: "number",
    }),
    rejectedProviderEndUtcOffsetMinutes: bigint("rejected_provider_end_utc_offset_minutes", {
      mode: "number",
    }),
    stravaId: text("strava_id"), // Strava activity ID for cross-provider linking
    raw: jsonb("raw"),
    fitRecoveryError: text("fit_recovery_error"),
    providerAbsentAt: timestamp("provider_absent_at", { withTimezone: true }),
    absenceProviderId: text("absence_provider_id").references(() => provider.id),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("activity_provider_external_idx").on(
      table.userId,
      table.providerId,
      table.externalId,
    ),
    uniqueIndex("activity_user_id_idx").on(table.userId, table.id),
    index("activity_user_provider_idx").on(table.userId, table.providerId),
    index("activity_user_group_idx").on(table.userId, table.groupId),
    // Migration 0110 defers this FK so the AFTER INSERT trigger can create the group.
    foreignKey({
      name: "activity_user_group_fk",
      columns: [table.userId, table.groupId],
      foreignColumns: [activityGroup.userId, activityGroup.id],
    }),
    check(
      "activity_local_time_context_check",
      sql`(
        ${table.localTimeSource} = 'unknown'
        AND ${table.startUtcOffsetMinutes} IS NULL
        AND ${table.endUtcOffsetMinutes} IS NULL
      ) OR (
        ${table.localTimeSource} IN (
          'provider_timezone',
          'device_timezone',
          'user_home_timezone',
          'gps_timezone',
          'home_zone_fallback'
        )
        AND NULLIF(btrim(${table.timezone}), '') IS NOT NULL
        AND ${table.startUtcOffsetMinutes} BETWEEN -840 AND 840
        AND (${table.endedAt} IS NULL OR ${table.endUtcOffsetMinutes} BETWEEN -840 AND 840)
      ) OR (
        ${table.localTimeSource} IN ('provider_offset', 'device_offset')
        AND ${table.timezone} IS NULL
        AND ${table.startUtcOffsetMinutes} BETWEEN -840 AND 840
        AND (${table.endedAt} IS NULL OR ${table.endUtcOffsetMinutes} BETWEEN -840 AND 840)
      )`,
    ),
    check(
      "activity_perceived_exertion_range",
      sql`${table.perceivedExertion} IS NULL OR ${table.perceivedExertion} BETWEEN 0 AND 10`,
    ),
  ],
);

export const activityDeviceObservation = fitness.table(
  "activity_device_observation",
  {
    activityId: uuid("activity_id")
      .notNull()
      .references(() => activity.id, { onDelete: "cascade" }),
    sequence: bigint("sequence", { mode: "number" }).notNull(),
    messageType: text("message_type", { enum: ["file_id", "device_info"] }).notNull(),
    raw: jsonb("raw").$type<Record<string, unknown>>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.activityId, table.sequence] }),
    check("activity_device_observation_sequence_nonnegative", sql`${table.sequence} >= 0`),
    check(
      "activity_device_observation_message_type",
      sql`${table.messageType} IN ('file_id', 'device_info')`,
    ),
  ],
);

/**
 * Current processing evidence for raw motion uploads, one row per owned activity,
 * provider and recording device. Stores identifiers and timestamps only.
 */
export const activityMotionDelivery = fitness.table(
  "activity_motion_delivery",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => userProfile.id, { onDelete: "cascade" }),
    activityId: uuid("activity_id").notNull(),
    providerId: text("provider_id").notNull(),
    deviceId: text("device_id").notNull(),
    sampleId: uuid("sample_id").notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
    operationRevision: bigint("operation_revision", { mode: "bigint" }).notNull(),
    generation: bigint("generation", { mode: "number" }).notNull(),
    deviceType: text("device_type").notNull(),
    deviceName: text("device_name"),
  },
  (table) => [
    primaryKey({
      columns: [table.userId, table.activityId, table.providerId, table.deviceId],
    }),
    foreignKey({
      name: "activity_motion_delivery_activity_owner_fkey",
      columns: [table.userId, table.activityId],
      foreignColumns: [activity.userId, activity.id],
    }).onDelete("cascade"),
    index("activity_motion_delivery_provider_generation_idx").on(
      table.userId,
      table.providerId,
      table.generation,
    ),
    check("activity_motion_delivery_generation_nonnegative", sql`${table.generation} >= 0`),
    check("activity_motion_delivery_device_type_nonempty", sql`${table.deviceType} <> ''`),
    check(
      "activity_motion_delivery_device_name_nonempty",
      sql`${table.deviceName} IS NULL OR ${table.deviceName} <> ''`,
    ),
  ],
);

// ============================================================
// Activity IMU reconciliation outbox
// ============================================================
export interface ActivityImuReplayCursor {
  candidateAfter: { recordedAt: string; id: string } | null;
  archiveAfter: { prefix: string; key: string | null; continuationToken?: string } | null;
}

export const activityImuReconciliationOutbox = fitness.table(
  "activity_imu_reconciliation_outbox",
  {
    activityId: uuid("activity_id")
      .notNull()
      .primaryKey()
      .references(() => activity.id, { onDelete: "cascade" }),
    revision: uuid("revision").notNull().defaultRandom(),
    replayCursor: jsonb("replay_cursor").$type<ActivityImuReplayCursor>(),
    lastAttemptedAt: timestamp("last_attempted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("activity_imu_reconciliation_outbox_last_attempted_at_idx").on(
      table.lastAttemptedAt,
      table.activityId,
    ),
  ],
);

export const effortEquivalenceGroup = fitness.table(
  "effort_equivalence_group",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .$defaultFn(resolveImplicitUserId)
      .references(() => userProfile.id),
    name: text("display_name").notNull(),
    effortKind: text("effort_kind", { enum: ["user_defined_benchmark"] }).notNull(),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("effort_equivalence_group_user_id_idx").on(table.userId, table.id),
    check(
      "effort_equivalence_group_effort_kind",
      sql`${table.effortKind} = 'user_defined_benchmark'`,
    ),
  ],
);

export const effortEquivalenceGroupMember = fitness.table(
  "effort_equivalence_group_member",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    groupId: uuid("group_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .$defaultFn(resolveImplicitUserId)
      .references(() => userProfile.id),
    canonicalActivityId: uuid("canonical_activity_id").notNull(),
    inclusionNote: text("inclusion_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "effort_equivalence_group_member_user_group_fk",
      columns: [table.userId, table.groupId],
      foreignColumns: [effortEquivalenceGroup.userId, effortEquivalenceGroup.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "effort_equivalence_group_member_user_activity_fk",
      columns: [table.userId, table.canonicalActivityId],
      foreignColumns: [activityGroup.userId, activityGroup.id],
    }).onDelete("restrict"),
    uniqueIndex("effort_equivalence_group_member_user_group_activity_idx").on(
      table.userId,
      table.groupId,
      table.canonicalActivityId,
    ),
    index("effort_equivalence_group_member_user_activity_idx").on(
      table.userId,
      table.canonicalActivityId,
    ),
  ],
);

export const activityGroupAlias = fitness.table(
  "activity_group_alias",
  {
    aliasId: uuid("alias_id").primaryKey(),
    groupId: uuid("group_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .$defaultFn(resolveImplicitUserId)
      .references(() => userProfile.id),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "activity_group_alias_user_group_fk",
      columns: [table.userId, table.groupId],
      foreignColumns: [activityGroup.userId, activityGroup.id],
    }),
    index("activity_group_alias_user_group_idx").on(table.userId, table.groupId),
    check("activity_group_alias_not_self", sql`${table.aliasId} <> ${table.groupId}`),
    check("activity_group_alias_reason", sql`${table.reason} = 'merge'`),
  ],
);

// ============================================================
// Sport settings — per-sport zone configuration
// ============================================================

export const sportSettings = fitness.table(
  "sport_settings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => userProfile.id),
    sport: text("sport").notNull(),
    thresholdHr: smallint("threshold_hr"),
    thresholdPacePerKm: real("threshold_pace_per_km"),
    ftp: bigint("ftp", { mode: "number" }),
    powerZonePcts: jsonb("power_zone_pcts"),
    hrZonePcts: jsonb("hr_zone_pcts"),
    paceZonePcts: jsonb("pace_zone_pcts"),
    effectiveFrom: date("effective_from").notNull().defaultNow(),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("sport_settings_user_sport_date_idx").on(
      table.userId,
      table.sport,
      table.effectiveFrom,
    ),
    index("sport_settings_user_idx").on(table.userId),
    check("sport_settings_ftp_positive", sql`${table.ftp} IS NULL OR ${table.ftp} > 0`),
  ],
);

// ============================================================
// Activity intervals / laps
// ============================================================

export const activityInterval = fitness.table(
  "activity_interval",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    activityId: uuid("activity_id")
      .notNull()
      .references(() => activity.id, { onDelete: "cascade" }),
    intervalIndex: integer("interval_index").notNull(),
    label: text("label"),
    intervalType: text("interval_type"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    sourceKind: text("source_kind", { enum: ["provider_recorded", "inferred"] }),
    sourceProvider: text("source_provider").references(() => provider.id),
    sourceActivityId: uuid("source_activity_id").references(() => activity.id, {
      onDelete: "set null",
    }),
    segmentType: text("segment_type"),
    targetIntensity: real("target_intensity"),
    targetZone: bigint("target_zone", { mode: "number" }),
    targetCadenceRpm: real("target_cadence_rpm"),
    targetPowerWatts: real("target_power_watts"),
    targetResistance: real("target_resistance"),
    workRecoveryKind: text("work_recovery_kind", { enum: ["work", "recovery"] }),
    /** Set only for rows owned by the FIT importer's Workout Step / Lap link. */
    fitSource: text("fit_source", { enum: ["workout_step_lap"] }),
    plannedDurationSeconds: doublePrecision("planned_duration_seconds"),
    recordedTimerDurationSeconds: doublePrecision("recorded_timer_duration_seconds"),
    targetPowerMinWatts: real("target_power_min_watts"),
    targetPowerMaxWatts: real("target_power_max_watts"),
    raw: jsonb("raw"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("activity_interval_activity_idx").on(table.activityId, table.intervalIndex),
    check(
      "activity_interval_source_kind",
      sql`${table.sourceKind} IS NULL OR ${table.sourceKind} IN ('provider_recorded', 'inferred')`,
    ),
    check(
      "activity_interval_inferred_targets",
      sql`${table.sourceKind} IS DISTINCT FROM 'inferred' OR (
        ${table.targetIntensity} IS NULL
        AND ${table.targetZone} IS NULL
        AND ${table.targetCadenceRpm} IS NULL
        AND ${table.targetPowerWatts} IS NULL
        AND ${table.targetResistance} IS NULL
      )`,
    ),
    check(
      "activity_interval_work_recovery_kind",
      sql`${table.workRecoveryKind} IS NULL OR ${table.workRecoveryKind} IN ('work', 'recovery')`,
    ),
    check(
      "activity_interval_fit_source",
      sql`${table.fitSource} IS NULL OR ${table.fitSource} = 'workout_step_lap'`,
    ),
    check(
      "activity_interval_fit_plan",
      sql`(
        ${table.fitSource} IS NULL
        AND ${table.plannedDurationSeconds} IS NULL
        AND ${table.recordedTimerDurationSeconds} IS NULL
        AND ${table.targetPowerMinWatts} IS NULL
        AND ${table.targetPowerMaxWatts} IS NULL
      ) OR (
        ${table.fitSource} IS NOT NULL AND ${table.fitSource} = 'workout_step_lap'
        AND ${table.sourceKind} IS NOT NULL AND ${table.sourceKind} = 'provider_recorded'
        AND ${table.endedAt} IS NOT NULL AND ${table.endedAt} > ${table.startedAt}
        AND ${table.plannedDurationSeconds} IS NOT NULL AND ${table.plannedDurationSeconds} > 0
        AND (${table.recordedTimerDurationSeconds} IS NULL OR ${table.recordedTimerDurationSeconds} >= 0)
        AND ((${table.targetPowerMinWatts} IS NULL) = (${table.targetPowerMaxWatts} IS NULL))
        AND (${table.targetPowerMinWatts} IS NULL OR (
          ${table.targetPowerMinWatts} < ${table.targetPowerMaxWatts}
          AND ${table.targetPowerWatts} IS NULL
        ))
        AND (${table.targetPowerMinWatts} IS NOT NULL OR ${table.targetPowerWatts} IS NOT NULL)
      )`,
    ),
  ],
);

// ============================================================
// Daily fitness metrics
// ============================================================

export const dailyMetrics = fitness.table(
  "daily_metrics",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    date: date("date").notNull(),
    providerId: text("provider_id")
      .notNull()
      .references(() => provider.id),
    userId: uuid("user_id")
      .notNull()
      .$defaultFn(resolveImplicitUserId)
      .references(() => userProfile.id),
    hrv: real("hrv"),
    spo2Avg: real("spo2_avg"),
    respiratoryRateAvg: real("respiratory_rate_avg"),
    steps: integer("steps"),
    activeEnergyKcal: real("active_energy_kcal"),
    basalEnergyKcal: real("basal_energy_kcal"),
    distanceKm: real("distance_km"), // walking + running
    flightsClimbed: integer("flights_climbed"),
    exerciseMinutes: integer("exercise_minutes"),
    walkingSpeed: real("walking_speed"), // m/s
    walkingStepLength: real("walking_step_length"), // cm
    walkingDoubleSupportPct: real("walking_double_support_pct"), // percent
    walkingAsymmetryPct: real("walking_asymmetry_pct"), // percent
    walkingSteadiness: real("walking_steadiness"), // 0-1
    standHours: integer("stand_hours"),
    skinTempC: real("skin_temp_c"), // celsius (WHOOP)
    pushCount: integer("push_count"),
    wheelchairDistanceKm: real("wheelchair_distance_km"),
    uvExposure: real("uv_exposure"),
    sourceName: text("source_name"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Business uniqueness: NULLS NOT DISTINCT index created in migration 0058
    // (Drizzle doesn't support NULLS NOT DISTINCT natively)
    index("daily_metrics_user_provider_idx").on(table.userId, table.providerId),
  ],
);

// ============================================================
// Daily metric type catalog + junction table
// ============================================================

export const dailyMetricType = fitness.table("daily_metric_type", {
  id: text("id").primaryKey(),
  displayName: text("display_name").notNull(),
  unit: text("unit"),
  category: text("category").notNull(),
  priorityCategory: text("priority_category").notNull().default("activity"),
  sortOrder: integer("sort_order").notNull().default(0),
  isInteger: boolean("is_integer").notNull().default(false),
});

export const dailyMetricValue = fitness.table(
  "daily_metric_value",
  {
    dailyMetricsId: uuid("daily_metrics_id")
      .notNull()
      .references(() => dailyMetrics.id, { onDelete: "cascade" }),
    metricTypeId: text("metric_type_id")
      .notNull()
      .references(() => dailyMetricType.id, { onDelete: "restrict" }),
    value: real("value").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.dailyMetricsId, table.metricTypeId] }),
    index("daily_metric_value_entry_idx").on(table.dailyMetricsId),
    index("daily_metric_value_type_idx").on(table.metricTypeId),
  ],
);

// ============================================================
// Sleep
// ============================================================

export const sleepSession = fitness.table(
  "sleep_session",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    providerId: text("provider_id")
      .notNull()
      .references(() => provider.id),
    userId: uuid("user_id")
      .notNull()
      .$defaultFn(resolveImplicitUserId)
      .references(() => userProfile.id),
    externalId: text("external_id"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    durationMinutes: integer("duration_minutes"),
    deepMinutes: integer("deep_minutes"),
    remMinutes: integer("rem_minutes"),
    lightMinutes: integer("light_minutes"),
    awakeMinutes: integer("awake_minutes"),
    efficiencyPct: real("efficiency_pct"),
    stagingAvailable: boolean("staging_available").notNull().default(false),
    sleepType: text("sleep_type"),
    isNap: boolean("is_nap").notNull().default(false),
    sourceName: text("source_name"),
    timezone: text("timezone"),
    startUtcOffsetMinutes: bigint("start_utc_offset_minutes", { mode: "number" }),
    endUtcOffsetMinutes: bigint("end_utc_offset_minutes", { mode: "number" }),
    localTimeSource: text("local_time_source").notNull().default("unknown"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("sleep_session_provider_external_idx").on(
      table.userId,
      table.providerId,
      table.externalId,
    ),
    index("sleep_session_user_provider_idx").on(table.userId, table.providerId),
    check(
      "sleep_session_local_time_context_check",
      sql`(
        ${table.localTimeSource} = 'unknown'
        AND ${table.timezone} IS NULL
        AND ${table.startUtcOffsetMinutes} IS NULL
        AND ${table.endUtcOffsetMinutes} IS NULL
      ) OR (
        ${table.localTimeSource} IN ('provider_timezone', 'device_timezone', 'user_home_timezone')
        AND NULLIF(btrim(${table.timezone}), '') IS NOT NULL
        AND ${table.startUtcOffsetMinutes} BETWEEN -840 AND 840
        AND (${table.endedAt} IS NULL OR ${table.endUtcOffsetMinutes} BETWEEN -840 AND 840)
      ) OR (
        ${table.localTimeSource} IN ('provider_offset', 'device_offset')
        AND ${table.timezone} IS NULL
        AND ${table.startUtcOffsetMinutes} BETWEEN -840 AND 840
        AND (${table.endedAt} IS NULL OR ${table.endUtcOffsetMinutes} BETWEEN -840 AND 840)
      )`,
    ),
  ],
);

export const sleepStage = fitness.table(
  "sleep_stage",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sleepSession.id, { onDelete: "cascade" }),
    stage: sleepStageNameEnum("stage").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
    sourceName: text("source_name"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("sleep_stage_session_idx").on(table.sessionId, table.startedAt)],
);
