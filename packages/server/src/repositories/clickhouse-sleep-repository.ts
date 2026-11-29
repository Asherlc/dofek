import { localTimeSourceSchema } from "@dofek/format/record-local-time";
import { sleepOnsetSchema } from "@dofek/training/sleep-onset";
import { z } from "zod";
import type { AccessWindow } from "../billing/entitlement.ts";
import {
  clickHouseDateRangePredicate,
  dateWindowStartString,
  type RangeDays,
} from "../lib/date-window.ts";
import { timestampStringSchema } from "../lib/typed-sql.ts";
import type { ActivitySensorQueryOptions, ActivitySensorStore } from "./activity-repository.ts";
import {
  listSleepEpisodes,
  type SleepEpisode,
  type SleepEpisodeMember,
  utcMicros,
} from "./sleep-episode-analysis.ts";

const nullableNumberSchema = z.preprocess(
  (value) => (value === undefined || value === "" ? null : value),
  z.coerce.number().nullable(),
);

const nullableStringSchema = z.preprocess(
  (value) => (value === undefined || value === "" ? null : value),
  z.string().nullable(),
);

const overlappingSleepSessionSchema = z
  .object({
    session_id: z.string(),
    provider_id: z.string(),
    source_name: z.string().nullable().optional(),
    source_providers: z
      .preprocess((value) => (value == null ? [] : value), z.array(z.string()))
      .optional()
      .default([]),
    timezone: nullableStringSchema,
    start_utc_offset_minutes: nullableNumberSchema,
    end_utc_offset_minutes: nullableNumberSchema,
    local_time_source: localTimeSourceSchema,
    started_at: timestampStringSchema,
    ended_at: timestampStringSchema.nullable(),
    duration_minutes: nullableNumberSchema,
    sleep_onset: sleepOnsetSchema.nullable().optional().default(null),
    source_session_ids: z.array(z.string()).optional().default([]),
  })
  .transform((session) => ({
    ...session,
    source_name: session.source_name ?? null,
  }));

const clickHouseSleepNightSchema = z
  .object({
    date: z.string(),
    provider_id: z.string().nullable().optional(),
    source_name: z.string().nullable().optional(),
    source_providers: z
      .preprocess((value) => (value == null ? [] : value), z.array(z.string()))
      .optional()
      .default([]),
    selected_session_id: z.string().nullable().optional().default(null),
    overlapping_sessions: z
      .preprocess((value) => (value == null ? [] : value), z.array(overlappingSleepSessionSchema))
      .optional()
      .default([]),
    timezone: nullableStringSchema.optional().default(null),
    start_utc_offset_minutes: nullableNumberSchema,
    end_utc_offset_minutes: nullableNumberSchema,
    local_time_source: localTimeSourceSchema.optional().default("unknown"),
    started_at: z.string().optional(),
    ended_at: z.string().nullable().optional(),
    duration_minutes: nullableNumberSchema,
    deep_minutes: nullableNumberSchema,
    rem_minutes: nullableNumberSchema,
    light_minutes: nullableNumberSchema,
    awake_minutes: nullableNumberSchema,
    efficiency_pct: nullableNumberSchema,
    staging_available: z.boolean(),
    sleep_onset: sleepOnsetSchema.nullable().optional().default(null),
    source_session_ids: z.array(z.string()).optional().default([]),
  })
  .transform((row) => ({
    ...row,
    provider_id: row.provider_id ?? null,
    source_name: row.source_name ?? null,
    source_providers: row.source_providers ?? [],
    selected_session_id: row.selected_session_id ?? null,
    started_at: row.started_at ?? `${row.date}T12:00:00`,
    ended_at: row.ended_at ?? null,
  }));

export type ClickHouseSleepNight = z.infer<typeof clickHouseSleepNightSchema>;

export interface FetchSleepNightsInput {
  sensorStore: Pick<ActivitySensorStore, "query">;
  userId: string;
  timezone: string;
  endDate: string;
  days: RangeDays;
  dateBasis?: "wake";
  accessWindow?: AccessWindow;
  order?: "asc" | "desc";
  limit?: number;
  queryOptions?: ActivitySensorQueryOptions;
}

const dailySleepPerformanceRowSchema = z.object({
  date: z.string(),
  provider_id: z.string().nullable(),
  source_name: z.string().nullable(),
  source_providers: z.array(z.string()),
  timezone: nullableStringSchema,
  start_utc_offset_minutes: nullableNumberSchema,
  end_utc_offset_minutes: nullableNumberSchema,
  local_time_source: localTimeSourceSchema,
  started_at: z.string(),
  ended_at: z.string().nullable(),
  duration_minutes: nullableNumberSchema,
  deep_minutes: nullableNumberSchema,
  rem_minutes: nullableNumberSchema,
  light_minutes: nullableNumberSchema,
  awake_minutes: nullableNumberSchema,
  efficiency_pct: nullableNumberSchema,
  staging_available: z.boolean(),
});

export type DailySleepPerformanceNight = z.infer<typeof dailySleepPerformanceRowSchema>;

const sleepSelectionProjection = `toString(sleep.selected_session_id) AS selected_session_id,
      arrayMap(
        session -> CAST(
          (
            toString(session.session_id),
            session.provider_id,
            session.source_name,
            session.source_providers,
            session.timezone,
            session.start_utc_offset_minutes,
            session.end_utc_offset_minutes,
            session.local_time_source,
            formatDateTime(session.started_at, '%FT%TZ', 'UTC'),
            if(
              isNull(session.ended_at),
              NULL,
              formatDateTime(session.ended_at, '%FT%TZ', 'UTC')
            ),
            session.duration_minutes
          ),
          'Tuple(
            session_id String,
            provider_id String,
            source_name Nullable(String),
            source_providers Array(String),
            timezone Nullable(String),
            start_utc_offset_minutes Nullable(Int16),
            end_utc_offset_minutes Nullable(Int16),
            local_time_source String,
            started_at String,
            ended_at Nullable(String),
            duration_minutes Nullable(Int32)
          )'
        ),
        sleep.overlapping_sessions
      ) AS overlapping_sessions`;

export interface FetchDailySleepPerformanceNightsInput {
  sensorStore: Pick<ActivitySensorStore, "query">;
  userId: string;
  endDate: string;
  days: number;
  accessWindow?: AccessWindow;
  queryOptions?: ActivitySensorQueryOptions;
}

function accessWindowParams(accessWindow: AccessWindow | undefined): Record<string, unknown> {
  if (!accessWindow || accessWindow.kind === "full") return {};
  return {
    accessStartDate: accessWindow.startDate,
    accessEndDateExclusive: accessWindow.endDateExclusive,
  };
}

function dateAccessWindowClause(accessWindow: AccessWindow | undefined): string {
  if (!accessWindow || accessWindow.kind === "full") return "";
  return `AND sleep.date >= toDate({accessStartDate:String})
          AND sleep.date < toDate({accessEndDateExclusive:String})`;
}

export async function fetchSleepNights(
  input: FetchSleepNightsInput,
): Promise<ClickHouseSleepNight[]> {
  const orderDirection = input.order === "desc" ? "DESC" : "ASC";
  const limitClause = input.limit != null ? "\nLIMIT {limit:UInt32}" : "";
  const wakeDate = input.dateBasis === "wake";
  const wakeTime =
    "coalesce(sleep.ended_at, addMinutes(sleep.started_at, ifNull(sleep.duration_minutes, 0)))";
  const dateExpression = wakeDate
    ? `toDate(toTimeZone(${wakeTime}, {timezone:String}))`
    : "sleep.date";
  const wakeUtcDate = `toDate(${wakeTime}, 'UTC')`;
  // The local wake date is at most one day from the indexed UTC wake date.
  const wakeIndexClause = wakeDate
    ? `${clickHouseDateRangePredicate({ expression: wakeUtcDate, days: input.days, operator: ">=" })}
      AND ${wakeUtcDate} <= addDays(toDate({endDate:String}), 1)`
    : "";
  // Keep the latest sleep version even when its wake date moved outside the index range.
  const exactFinalIndexSetting = wakeDate
    ? "\nSETTINGS use_skip_indexes_if_final_exact_mode = 1"
    : "";
  const sleepLowerBoundClause = clickHouseDateRangePredicate({
    expression: dateExpression,
    days: input.days,
    operator: wakeDate ? ">" : ">=",
  });
  const rows = await input.sensorStore.query(
    clickHouseSleepNightSchema,
    `SELECT
      toString(${dateExpression}) AS date,
      sleep.provider_id AS provider_id,
      sleep.source_name AS source_name,
      sleep.source_providers AS source_providers,
      ${sleepSelectionProjection},
      sleep.timezone AS timezone,
      sleep.start_utc_offset_minutes AS start_utc_offset_minutes,
      sleep.end_utc_offset_minutes AS end_utc_offset_minutes,
      sleep.local_time_source AS local_time_source,
      formatDateTime(sleep.started_at, '%FT%TZ', 'UTC') AS started_at,
      if(isNull(sleep.ended_at), NULL, formatDateTime(sleep.ended_at, '%FT%TZ', 'UTC')) AS ended_at,
      sleep.duration_minutes AS duration_minutes,
      sleep.deep_minutes AS deep_minutes,
      sleep.rem_minutes AS rem_minutes,
      sleep.light_minutes AS light_minutes,
      sleep.awake_minutes AS awake_minutes,
      sleep.efficiency_pct AS efficiency_pct,
      sleep.staging_available AS staging_available
    FROM analytics.daily_sleep AS sleep FINAL
    WHERE sleep.user_id = {userId:UUID}
      AND sleep.is_deleted = 0
      ${wakeIndexClause}
      ${sleepLowerBoundClause}
      AND ${dateExpression} <= toDate({endDate:String})
      ${dateAccessWindowClause(input.accessWindow)}
    ORDER BY sleep.date ${orderDirection}${limitClause}${exactFinalIndexSetting}`,
    {
      userId: input.userId,
      endDate: input.endDate,
      ...(input.days === null ? {} : { days: input.days }),
      ...(wakeDate ? { timezone: input.timezone } : {}),
      ...(input.limit != null ? { limit: input.limit } : {}),
      ...accessWindowParams(input.accessWindow),
    },
    input.queryOptions,
  );
  return rows.map((row) => clickHouseSleepNightSchema.parse(row));
}

const ASSUMED_OPEN_END_MICROS = 8 * 3_600_000_000;

function intervalEndMicros(startedAt: string, endedAt: string | null): number {
  return endedAt ? utcMicros(endedAt) : utcMicros(startedAt) + ASSUMED_OPEN_END_MICROS;
}

/** Exact overlap: greatest(start) must precede least(effective end). */
function intersectsSelected(member: SleepEpisodeMember, selected: SleepEpisode): boolean {
  return (
    Math.max(utcMicros(member.started_at), utcMicros(selected.timing.started_at)) <
    Math.min(
      intervalEndMicros(member.started_at, member.ended_at),
      intervalEndMicros(selected.timing.started_at, selected.timing.ended_at),
    )
  );
}

function canonicalOverlappingSession(member: SleepEpisodeMember) {
  return {
    session_id: member.session_id,
    provider_id: member.provider_id,
    source_name: member.source_name,
    source_providers: [member.provider_id],
    timezone: member.timezone,
    start_utc_offset_minutes: member.start_utc_offset_minutes,
    end_utc_offset_minutes: member.end_utc_offset_minutes,
    local_time_source: member.local_time_source,
    started_at: member.started_at,
    ended_at: member.ended_at,
    duration_minutes: member.duration_minutes,
    sleep_onset: null,
    source_session_ids: [member.session_id],
  };
}

function isPreferredWinner(candidate: SleepEpisode, current: SleepEpisode): boolean {
  const candidateDuration = candidate.duration_minutes ?? Number.NEGATIVE_INFINITY;
  const currentDuration = current.duration_minutes ?? Number.NEGATIVE_INFINITY;
  if (candidateDuration !== currentDuration) return candidateDuration > currentDuration;
  const candidateStart = utcMicros(candidate.timing.started_at);
  const currentStart = utcMicros(current.timing.started_at);
  if (candidateStart !== currentStart) return candidateStart > currentStart;
  return candidate.timing.selected_session_id.localeCompare(current.timing.selected_session_id) < 0;
}

function canonicalNight(selected: SleepEpisode, group: SleepEpisode[]): ClickHouseSleepNight {
  const { timing } = selected;
  const overlaps = new Map<string, ReturnType<typeof canonicalOverlappingSession>>();
  const seen = new Set<string>();
  // Independently reconciled episodes can share a chart date after a source merge. Scan every
  // member of the day's group so former alternatives and newly merged-source members are both
  // retained, then dedup by source session before dropping the representative and non-overlaps.
  for (const episode of group) {
    for (const member of episode.members) {
      if (seen.has(member.session_id)) continue;
      seen.add(member.session_id);
      if (member.session_id === timing.selected_session_id) continue;
      if (!intersectsSelected(member, selected)) continue;
      overlaps.set(member.session_id, canonicalOverlappingSession(member));
    }
  }
  return clickHouseSleepNightSchema.parse({
    date: selected.chartDate,
    provider_id: timing.source_provider,
    source_name: timing.source_name,
    source_providers: timing.source_providers,
    source_session_ids: timing.source_session_ids,
    selected_session_id: timing.selected_session_id,
    sleep_onset: timing.sleep_onset,
    overlapping_sessions: [...overlaps.values()],
    timezone: timing.local_time_context.timezone,
    start_utc_offset_minutes: timing.local_time_context.startUtcOffsetMinutes,
    end_utc_offset_minutes: timing.local_time_context.endUtcOffsetMinutes,
    local_time_source: timing.local_time_context.source,
    started_at: timing.started_at,
    ended_at: timing.ended_at,
    duration_minutes: selected.duration_minutes,
    efficiency_pct: selected.efficiency_pct,
    deep_minutes: selected.stages_minutes.deep,
    rem_minutes: selected.stages_minutes.rem,
    light_minutes: selected.stages_minutes.light,
    awake_minutes: selected.stages_minutes.awake,
    staging_available: selected.staging_available,
  });
}

export interface ListCanonicalSleepNightsInput {
  sensorStore: Pick<ActivitySensorStore, "query">;
  userId: string;
  timezone: string;
  endDate: string;
  days: RangeDays;
  accessWindow?: AccessWindow;
  keepWholeIslands?: boolean;
}

/**
 * Nightly Sleep chart rows projected from the canonical episode reader. The
 * chart day, representative and overlaps match the indexed daily_sleep model,
 * while episode identity and onset evidence come from the shared reader used by
 * workouts and MCP.
 */
export async function listCanonicalSleepNights(
  input: ListCanonicalSleepNightsInput,
): Promise<ClickHouseSleepNight[]> {
  const access =
    input.accessWindow?.kind === "limited"
      ? {
          startDate: input.accessWindow.startDate,
          endDate: dateWindowStartString(input.accessWindow.endDateExclusive, 1),
          timezone: input.timezone,
        }
      : undefined;
  const episodes = await listSleepEpisodes(input.sensorStore, {
    userId: input.userId,
    startDate: input.days === null ? null : dateWindowStartString(input.endDate, input.days),
    endDate: input.endDate,
    profileTimezone: input.timezone,
    dateBasis: "chart",
    access,
    keepWholeIslands: input.keepWholeIslands,
  });
  const byDate = new Map<string, SleepEpisode[]>();
  for (const episode of episodes) {
    const group = byDate.get(episode.chartDate) ?? [];
    group.push(episode);
    byDate.set(episode.chartDate, group);
  }
  return [...byDate.entries()]
    .map(([, group]) => {
      const selected = group.reduce((best, episode) =>
        isPreferredWinner(episode, best) ? episode : best,
      );
      return canonicalNight(selected, group);
    })
    .sort((a, b) => a.date.localeCompare(b.date));
}

export async function fetchDailySleepPerformanceNights(
  input: FetchDailySleepPerformanceNightsInput,
): Promise<DailySleepPerformanceNight[]> {
  const rows = await input.sensorStore.query(
    dailySleepPerformanceRowSchema,
    `SELECT
      toString(sleep.date) AS date,
      sleep.provider_id AS provider_id,
      sleep.source_name AS source_name,
      sleep.source_providers AS source_providers,
      sleep.timezone AS timezone,
      sleep.start_utc_offset_minutes AS start_utc_offset_minutes,
      sleep.end_utc_offset_minutes AS end_utc_offset_minutes,
      sleep.local_time_source AS local_time_source,
      formatDateTime(sleep.started_at, '%FT%TZ', 'UTC') AS started_at,
      if(isNull(sleep.ended_at), NULL, formatDateTime(sleep.ended_at, '%FT%TZ', 'UTC')) AS ended_at,
      sleep.duration_minutes AS duration_minutes,
      sleep.deep_minutes AS deep_minutes,
      sleep.rem_minutes AS rem_minutes,
      sleep.light_minutes AS light_minutes,
      sleep.awake_minutes AS awake_minutes,
      sleep.efficiency_pct AS efficiency_pct,
      sleep.staging_available AS staging_available
    FROM analytics.daily_sleep AS sleep FINAL
    WHERE sleep.user_id = {userId:UUID}
      AND sleep.is_deleted = 0
      AND sleep.date >= toDate({endDate:String}) - {days:UInt32}
      AND sleep.date <= toDate({endDate:String})
      ${dateAccessWindowClause(input.accessWindow)}
    ORDER BY sleep.date ASC`,
    {
      userId: input.userId,
      endDate: input.endDate,
      days: input.days,
      ...accessWindowParams(input.accessWindow),
    },
    input.queryOptions,
  );
  return rows.map((row) => dailySleepPerformanceRowSchema.parse(row));
}
