import {
  localTimeSourceSchema,
  recordLocalTimeContextSchema,
} from "@dofek/format/record-local-time";
import { sleepOnsetSchema } from "@dofek/training/sleep-onset";
import { buildSleepEpisodeAnalysisSelectSql } from "dofek/db/clickhouse-sleep-episodes";
import { z } from "zod";
import type { ActivitySensorStore } from "./activity-repository.ts";

const nullableNumber = z.number().nullable();
const nullableString = z.string().nullable();

const sleepEpisodeMemberSchema = z.tuple([
  z.string(),
  z.string(),
  nullableString,
  nullableString,
  nullableNumber,
  nullableNumber,
  localTimeSourceSchema,
  z.iso.datetime(),
  z.iso.datetime().nullable(),
  nullableNumber,
]);

export interface SleepEpisodeMember {
  session_id: string;
  provider_id: string;
  source_name: string | null;
  timezone: string | null;
  start_utc_offset_minutes: number | null;
  end_utc_offset_minutes: number | null;
  local_time_source: z.infer<typeof localTimeSourceSchema>;
  started_at: string;
  ended_at: string | null;
  duration_minutes: number | null;
}

const sleepEpisodeRowSchema = z.object({
  selected_session_id: z.string(),
  source_session_ids: z.array(z.string()),
  source_members: z
    .preprocess((value) => (value == null ? [] : value), z.array(sleepEpisodeMemberSchema))
    .default([]),
  source_providers: z.array(z.string()),
  provider_id: z.string(),
  source_name: nullableString,
  started_at: z.iso.datetime(),
  ended_at: z.iso.datetime().nullable(),
  timezone: nullableString,
  start_utc_offset_minutes: nullableNumber,
  end_utc_offset_minutes: nullableNumber,
  local_time_source: localTimeSourceSchema,
  is_nap: z.boolean(),
  sleep_kind_recorded: z.boolean(),
  duration_minutes: nullableNumber,
  efficiency_pct: nullableNumber,
  deep_minutes: nullableNumber,
  rem_minutes: nullableNumber,
  light_minutes: nullableNumber,
  awake_minutes: nullableNumber,
  staging_available: z.boolean(),
  sleep_onset: z
    .tuple([nullableString, nullableString, nullableString, nullableString, nullableNumber])
    .nullable(),
});

export const sleepEpisodeTimingSchema = z.object({
  selected_session_id: z.string(),
  source_session_ids: z.array(z.string()),
  source_providers: z.array(z.string()),
  source_provider: z.string(),
  source_name: nullableString,
  started_at: z.iso.datetime(),
  ended_at: z.iso.datetime().nullable(),
  local_start_date: z.string(),
  local_start_time: z.string(),
  local_wake_date: nullableString,
  local_wake_time: nullableString,
  display_timezone: nullableString,
  timezone_source: z.enum(["caller", "source", "profile"]),
  local_time_context: recordLocalTimeContextSchema,
  is_nap: z.boolean(),
  sleep_kind_recorded: z.boolean(),
  elapsed_minutes: nullableNumber,
  sleep_onset: sleepOnsetSchema.nullable(),
});

export const analysisTimezoneSchema = z
  .string()
  .min(1)
  .refine((zone) => {
    if (/^[+-]/.test(zone)) return false;
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  }, "Expected an IANA timezone such as America/Los_Angeles");

export function analysisLocalClock(timestamp: string, timezone: string, offsetMinutes?: number) {
  const instant = new Date(
    Date.parse(timestamp) + (offsetMinutes === undefined ? 0 : offsetMinutes * 60_000),
  );
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: offsetMinutes === undefined ? timezone : "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const values = new Map(parts.map(({ type, value }) => [type, value]));
  return {
    date: `${values.get("year")}-${values.get("month")}-${values.get("day")}`,
    time: `${values.get("hour")}:${values.get("minute")}:${values.get("second")}`,
  };
}

interface SleepEpisodeRange {
  userId: string;
  /** Null means no lower bound (All Time). */
  startDate: string | null;
  endDate: string;
  profileTimezone: string;
  analysisTimezone?: string;
  alignToProfileTimezone?: boolean;
  providers?: readonly string[];
  includeNaps?: boolean;
  /** Keep only finished candidates that can supply recorded asleep minutes, before canonical winner selection. */
  recordedAsleepOnly?: boolean;
  access?: { startDate: string; endDate: string; timezone: string };
  /** Group on the legacy chart day (UTC start shifted by six hours) instead of the wake date. */
  dateBasis?: "wake" | "chart";
}

/** The chart-day label used by daily_sleep and both sleep charts. */
export function sleepChartDate(startedAt: string): string {
  return new Date(Date.parse(startedAt) - 6 * 3_600_000).toISOString().slice(0, 10);
}

/**
 * UTC epoch microseconds. The reader emits microsecond timestamps, so comparing
 * raw ISO strings would order `22:00:00Z` after `22:00:00.000001Z`. Normalizing
 * to an integer keeps ties and interval intersections at ClickHouse precision
 * and stays safely inside Number's exact-integer range.
 */
export function utcMicros(timestamp: string): number {
  const fraction = /[.](\d+)/.exec(timestamp)?.[1] ?? "";
  // Date.parse already accounts for the first three fraction digits as
  // milliseconds; appending those again would double-count them. Only the
  // trailing sub-millisecond digits need to be added.
  return Date.parse(timestamp) * 1000 + Number(fraction.padEnd(6, "0").slice(3, 6));
}

function mapSleepOnset(row: z.infer<typeof sleepEpisodeRowSchema>["sleep_onset"]) {
  if (!row) return null;
  const [timestamp, method, sourceSessionId, sourceProvider, durationMinutes] = row;
  // The SQL returns a null tuple when no onset candidate exists; a tuple with
  // any null field is not evidence either.
  if (!timestamp || !method || !sourceSessionId || !sourceProvider) return null;
  return sleepOnsetSchema.parse({
    timestamp,
    method,
    source_session_id: sourceSessionId,
    source_provider: sourceProvider,
    duration_minutes: durationMinutes,
  });
}

function mapSleepEpisode(row: z.infer<typeof sleepEpisodeRowSchema>, input: SleepEpisodeRange) {
  const useSource = !input.analysisTimezone && !input.alignToProfileTimezone;
  const sourceZone = useSource && row.local_time_source !== "unknown" ? row.timezone : null;
  const isOffsetSource =
    row.local_time_source === "provider_offset" || row.local_time_source === "device_offset";
  const useSourceOffset =
    useSource &&
    !sourceZone &&
    isOffsetSource &&
    row.start_utc_offset_minutes !== null &&
    (row.ended_at === null || row.end_utc_offset_minutes !== null);
  const timezone = input.analysisTimezone ?? sourceZone ?? input.profileTimezone;
  const start = analysisLocalClock(
    row.started_at,
    timezone,
    useSourceOffset ? (row.start_utc_offset_minutes ?? undefined) : undefined,
  );
  const wake =
    row.ended_at === null
      ? null
      : analysisLocalClock(
          row.ended_at,
          timezone,
          useSourceOffset ? (row.end_utc_offset_minutes ?? undefined) : undefined,
        );
  const elapsed =
    row.ended_at === null ? null : (Date.parse(row.ended_at) - Date.parse(row.started_at)) / 60_000;
  const timing: z.infer<typeof sleepEpisodeTimingSchema> = {
    selected_session_id: row.selected_session_id,
    source_session_ids: row.source_session_ids,
    source_providers: row.source_providers,
    source_provider: row.provider_id,
    source_name: row.source_name,
    started_at: row.started_at,
    ended_at: row.ended_at,
    local_start_date: start.date,
    local_start_time: start.time,
    local_wake_date: wake?.date ?? null,
    local_wake_time: wake?.time ?? null,
    display_timezone: useSourceOffset ? null : timezone,
    timezone_source: input.analysisTimezone
      ? "caller"
      : sourceZone || useSourceOffset
        ? "source"
        : "profile",
    local_time_context: {
      timezone: row.timezone,
      startUtcOffsetMinutes: row.start_utc_offset_minutes,
      endUtcOffsetMinutes: row.end_utc_offset_minutes,
      source: row.local_time_source,
    },
    is_nap: row.is_nap,
    sleep_kind_recorded: row.sleep_kind_recorded,
    elapsed_minutes: elapsed !== null && elapsed > 0 ? elapsed : null,
    sleep_onset: mapSleepOnset(row.sleep_onset),
  };
  // Only sources whose recorded duration is known to mean time asleep can supply a fallback
  // when no onset evidence exists. Consumers use the onset member's duration when one exists.
  const knownTimeAsleepMinutes =
    (row.provider_id === "oura" || row.provider_id === "polar") &&
    row.duration_minutes !== null &&
    row.duration_minutes >= 0
      ? row.duration_minutes
      : null;
  return {
    date: wake?.date ?? start.date,
    chartDate: sleepChartDate(row.started_at),
    members: (row.source_members ?? []).map(
      ([
        session_id,
        provider_id,
        source_name,
        timezone,
        start_utc_offset_minutes,
        end_utc_offset_minutes,
        local_time_source,
        started_at,
        ended_at,
        duration_minutes,
      ]) => ({
        session_id,
        provider_id,
        source_name,
        timezone,
        start_utc_offset_minutes,
        end_utc_offset_minutes,
        local_time_source,
        started_at,
        ended_at,
        duration_minutes,
      }),
    ),
    timing,
    duration_minutes: row.duration_minutes,
    knownTimeAsleepMinutes,
    efficiency_pct: row.efficiency_pct,
    staging_available: row.staging_available,
    stages_minutes: {
      deep: row.deep_minutes,
      rem: row.rem_minutes,
      light: row.light_minutes,
      awake: row.awake_minutes,
    },
  };
}

export type SleepEpisode = ReturnType<typeof mapSleepEpisode>;

export async function listSleepEpisodes(
  store: Pick<ActivitySensorStore, "query">,
  input: SleepEpisodeRange,
): Promise<SleepEpisode[]> {
  const access = input.access;
  const rows = await store.query(
    sleepEpisodeRowSchema,
    `SELECT
      toString(id) AS selected_session_id,
      source_session_ids, source_providers, provider_id, source_name,
      replaceRegexpOne(formatDateTime(started_at, '%FT%T.%fZ', 'UTC'), '[.]0+Z$', 'Z') AS started_at,
      replaceRegexpOne(formatDateTime(ended_at, '%FT%T.%fZ', 'UTC'), '[.]0+Z$', 'Z') AS ended_at,
      timezone, start_utc_offset_minutes, end_utc_offset_minutes, local_time_source,
      toBool(is_nap) AS is_nap, toBool(sleep_kind_recorded) AS sleep_kind_recorded,
      duration_minutes, efficiency_pct, staging_available,
      deep_minutes, rem_minutes, light_minutes, awake_minutes, sleep_onset,
      source_members
    FROM (${buildSleepEpisodeAnalysisSelectSql(
      access !== undefined,
      input.startDate !== null,
      input.dateBasis === "chart",
      input.recordedAsleepOnly === true,
    )})
    WHERE {includeNaps:Bool} OR NOT is_nap
    SETTINGS enable_materialized_cte = 1`,
    {
      userId: input.userId,
      ...(input.startDate === null ? {} : { startDate: input.startDate }),
      endDate: input.endDate,
      providers: [...(input.providers ?? [])],
      includeNaps: input.includeNaps ?? false,
      ...(access && {
        analysisTimezone: access.timezone,
        accessStartDate: access.startDate,
        accessEndDate: access.endDate,
      }),
    },
  );
  const chartBasis = input.dateBasis === "chart";
  return (
    rows
      .map((row) =>
        mapSleepEpisode(row, access ? { ...input, analysisTimezone: access.timezone } : input),
      )
      // The SQL keeps whole overlap islands for chart callers and a padded
      // membership window for wake callers. The requested range is applied to
      // the reconciled episode (chart date for charts, wake date elsewhere) so
      // a boundary-crossing pair keeps stable identity and provenance.
      .filter((episode) => {
        const episodeDate = chartBasis ? episode.chartDate : episode.date;
        return (
          (input.startDate === null || episodeDate >= input.startDate) &&
          episodeDate <= input.endDate
        );
      })
      .sort(
        (a, b) =>
          (chartBasis ? a.chartDate.localeCompare(b.chartDate) : a.date.localeCompare(b.date)) ||
          utcMicros(a.timing.started_at) - utcMicros(b.timing.started_at) ||
          a.timing.selected_session_id.localeCompare(b.timing.selected_session_id),
      )
  );
}
