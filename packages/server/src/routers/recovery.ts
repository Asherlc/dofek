import {
  type RecordLocalTimeContext,
  recordLocalHour,
  recordLocalTimeContextSchema,
} from "@dofek/format/record-local-time";
import { computeSleepConsistencyScore } from "@dofek/recovery/sleep-consistency";
import { type SleepOnset, sleepOnsetSchema } from "@dofek/training/sleep-onset";
import { TRPCError } from "@trpc/server";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { dateAccessPredicate } from "../billing/entitlement.ts";
import { selectedChartDateRangeQuery } from "../lib/chart-range.ts";
import {
  clickHouseWindowStartPredicate,
  dateWindowEnd,
  dateWindowStartPredicate,
} from "../lib/date-window.ts";
import { dateStringSchema, executeWithSchema } from "../lib/typed-sql.ts";
import type { ActivitySensorStore } from "../repositories/activity-repository.ts";
import { SleepRepository } from "../repositories/sleep-repository.ts";
import {
  buildWorkloadRatioResult,
  type WorkloadRatioResult,
  type WorkloadRatioRow,
  workloadRatioResultSchema,
} from "../services/workload-ratio.ts";
import { CacheTTL, cachedProtectedQuery, router } from "../trpc.ts";

export type { WorkloadRatioResult, WorkloadRatioRow };

function requireSensorStore(
  sensorStore: ActivitySensorStore | undefined,
  feature: string,
): ActivitySensorStore {
  if (!sensorStore) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `${feature} requires the ClickHouse activity analytics store. Set CLICKHOUSE_URL and retry.`,
    });
  }
  return sensorStore;
}

function addDays(dateString: string, days: number): string {
  const date = new Date(`${dateString}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function populationStddev(values: number[]): number | null {
  if (values.length === 0) return null;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

export interface HrvVariabilityRow {
  date: string;
  hrv: number | null;
  rollingCoefficientOfVariation: number | null;
  rollingMean: number | null;
}

export type SleepAnalyticsDataState =
  | { status: "available" }
  | { status: "missing"; reason: string; nextAction: string };

export interface SleepNightlyRow {
  date: string;
  /** Time in bed (includes awake time). Use for stage-percentage math. */
  durationMinutes: number | null;
  /** Actual time asleep (deep + REM + light). Use for display. */
  sleepMinutes: number | null;
  deepPct: number | null;
  remPct: number | null;
  lightPct: number | null;
  awakePct: number | null;
  efficiency: number | null;
  stagingAvailable: boolean;
  rollingAvgDuration: number | null;
  durationState: SleepAnalyticsDataState;
  sleepState: SleepAnalyticsDataState;
  stageState: SleepAnalyticsDataState;
  startedAt: string;
  endedAt: string | null;
  localTimeContext: RecordLocalTimeContext;
  providerId: string | null;
  sourceName: string | null;
  sourceProviders: string[];
  source_session_ids: string[];
  selectedSessionId: string | null;
  sleep_onset: SleepOnset | null;
  overlappingSessions: SleepOverlappingSession[];
}

export interface SleepOverlappingSession {
  sessionId: string;
  providerId: string;
  sourceName: string | null;
  sourceProviders: string[];
  source_session_ids: string[];
  sleep_onset: SleepOnset | null;
  localTimeContext: RecordLocalTimeContext;
  startedAt: string;
  endedAt: string | null;
  durationMinutes: number | null;
}

export interface SleepAnalyticsResult {
  nightly: SleepNightlyRow[];
  averageSleepMinutes: number | null;
  averageEfficiencyPercent: number | null;
}

const sleepAnalyticsDataStateSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("available") }),
  z.object({
    status: z.literal("missing"),
    reason: z.string().trim().min(1),
    nextAction: z.string().trim().min(1),
  }),
]);

const sleepOverlappingSessionSchema = z.object({
  sessionId: z.string(),
  providerId: z.string(),
  sourceName: z.string().nullable(),
  sourceProviders: z.array(z.string()),
  source_session_ids: z.array(z.string()),
  sleep_onset: sleepOnsetSchema.nullable(),
  localTimeContext: recordLocalTimeContextSchema,
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  durationMinutes: z.number().nullable(),
});

const sleepNightlyRowSchema = z.object({
  date: z.string(),
  durationMinutes: z.number().nullable(),
  sleepMinutes: z.number().nullable(),
  deepPct: z.number().nullable(),
  remPct: z.number().nullable(),
  lightPct: z.number().nullable(),
  awakePct: z.number().nullable(),
  efficiency: z.number().nullable(),
  stagingAvailable: z.boolean(),
  rollingAvgDuration: z.number().nullable(),
  durationState: sleepAnalyticsDataStateSchema,
  sleepState: sleepAnalyticsDataStateSchema,
  stageState: sleepAnalyticsDataStateSchema,
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  localTimeContext: recordLocalTimeContextSchema,
  providerId: z.string().nullable(),
  sourceName: z.string().nullable(),
  sourceProviders: z.array(z.string()),
  source_session_ids: z.array(z.string()),
  selectedSessionId: z.string().nullable(),
  sleep_onset: sleepOnsetSchema.nullable(),
  overlappingSessions: z.array(sleepOverlappingSessionSchema),
});

const sleepAnalyticsOutputSchema = z.object({
  nightly: z.array(sleepNightlyRowSchema),
  averageSleepMinutes: z.number().nullable(),
  averageEfficiencyPercent: z.number().nullable(),
}) satisfies z.ZodType<SleepAnalyticsResult>;

export interface SleepConsistencyRow {
  date: string;
  bedtimeHour: number;
  waketimeHour: number;
  rollingBedtimeStddev: number | null;
  rollingWaketimeStddev: number | null;
  consistencyScore: number | null;
}

export const recoveryRouter = router({
  /**
   * Sleep schedule consistency: stddev of bedtime and wake time over rolling 14-day windows.
   * Lower stddev = more consistent schedule. Consistency score 0-100 based on how
   * tight the schedule is (< 30 min stddev = 100, > 90 min = 0).
   */
  sleepConsistency: cachedProtectedQuery({
    maxAge: CacheTTL.MEDIUM,
    scopeByAccessWindow: true,
    keyVersion: "v2",
  })
    .input(z.object({ days: z.number().default(90) }))
    .query(async ({ ctx, input }): Promise<SleepConsistencyRow[]> => {
      const queryDays = input.days + 14;
      const sensorStore = requireSensorStore(ctx.sensorStore, "recovery.sleepConsistency");
      const today = new Date().toISOString().slice(0, 10);
      const rows = (
        await new SleepRepository(
          ctx.db,
          ctx.userId,
          ctx.timezone,
          ctx.accessWindow,
          sensorStore,
        ).list(queryDays, today)
      ).flatMap((row) => {
        const endedAt = row.ended_at;
        const localTimeContext = {
          timezone: row.timezone,
          startUtcOffsetMinutes: row.start_utc_offset_minutes,
          endUtcOffsetMinutes: row.end_utc_offset_minutes,
          source: row.local_time_source,
        };
        const bedtimeHour = recordLocalHour(row.started_at, localTimeContext, "start");
        const waketimeHour = endedAt ? recordLocalHour(endedAt, localTimeContext, "end") : null;
        if (bedtimeHour == null || waketimeHour == null) return [];
        return [{ date: row.date, bedtimeHour, waketimeHour }];
      });

      const cutoffDate = addDays(today, -input.days);
      return rows
        .map((row, rowIndex) => {
          const windowRows = rows.slice(Math.max(0, rowIndex - 13), rowIndex + 1);
          const bedStddev = populationStddev(windowRows.map((windowRow) => windowRow.bedtimeHour));
          const wakeStddev = populationStddev(
            windowRows.map((windowRow) => windowRow.waketimeHour),
          );

          const consistencyScore =
            windowRows.length >= 7 ? computeSleepConsistencyScore(bedStddev, wakeStddev) : null;

          return {
            date: row.date,
            bedtimeHour: Math.round(row.bedtimeHour * 100) / 100,
            waketimeHour: Math.round(row.waketimeHour * 100) / 100,
            rollingBedtimeStddev: bedStddev != null ? Math.round(bedStddev * 100) / 100 : null,
            rollingWaketimeStddev: wakeStddev != null ? Math.round(wakeStddev * 100) / 100 : null,
            consistencyScore,
          };
        })
        .filter((row) => row.date >= cutoffDate);
    }),

  /**
   * Rolling 7-day coefficient of variation of HRV (stddev/mean * 100).
   * Fetches extra warmup rows to ensure window functions have data from day 1.
   */
  hrvVariability: selectedChartDateRangeQuery(
    "recovery.hrvVariability",
    CacheTTL.MEDIUM,
    async ({ ctx, input, range }): Promise<HrvVariabilityRow[]> => {
      const queryRange = range.withWarmupDays(7);
      const hrvRowSchema = z.object({
        date: dateStringSchema,
        hrv: z.coerce.number().nullable(),
        rolling_mean: z.coerce.number().nullable(),
        rolling_cv: z.coerce.number().nullable(),
      });
      const rows = await executeWithSchema(
        ctx.db,
        hrvRowSchema,
        sql`WITH daily AS (
              SELECT
                date,
                hrv
              FROM fitness.v_daily_metrics
              WHERE user_id = ${ctx.userId}
                ${dateWindowStartPredicate(sql`date`, input.endDate, queryRange.days)}
                AND date <= ${dateWindowEnd(input.endDate)}
                AND hrv IS NOT NULL
                ${dateAccessPredicate(ctx.accessWindow, sql`date`)}
              ORDER BY date ASC
            )
            SELECT
              date::text AS date,
              hrv,
              AVG(hrv) OVER (ORDER BY date ROWS BETWEEN 6 PRECEDING AND CURRENT ROW) AS rolling_mean,
              CASE
                WHEN AVG(hrv) OVER (ORDER BY date ROWS BETWEEN 6 PRECEDING AND CURRENT ROW) > 0
                  AND COUNT(hrv) OVER (ORDER BY date ROWS BETWEEN 6 PRECEDING AND CURRENT ROW) = 7
                THEN (STDDEV_POP(hrv) OVER (ORDER BY date ROWS BETWEEN 6 PRECEDING AND CURRENT ROW)
                      / AVG(hrv) OVER (ORDER BY date ROWS BETWEEN 6 PRECEDING AND CURRENT ROW)) * 100
                ELSE NULL
              END AS rolling_cv
            FROM daily
            WHERE TRUE
              ${dateWindowStartPredicate(sql`date`, input.endDate, range.days)}
            ORDER BY date ASC`,
      );

      return rows.map((row) => ({
        date: row.date,
        hrv: row.hrv != null ? Math.round(Number(row.hrv) * 10) / 10 : null,
        rollingCoefficientOfVariation:
          row.rolling_cv != null ? Math.round(Number(row.rolling_cv) * 100) / 100 : null,
        rollingMean:
          row.rolling_mean != null ? Math.round(Number(row.rolling_mean) * 10) / 10 : null,
      }));
    },
  ),

  /**
   * Descriptive recent-to-baseline workload ratio.
   * Reads the dbt-owned daily_strain model after its full 28-day window is available.
   * The numerator is the latest 7-day load; the denominator is an equivalent
   * 7-day baseline derived from the latest 28 days.
   */
  workloadRatio: selectedChartDateRangeQuery(
    "recovery.workloadRatio",
    CacheTTL.MEDIUM,
    async ({ ctx, input, range }): Promise<WorkloadRatioResult> => {
      const sensorStore = requireSensorStore(ctx.sensorStore, "recovery.workloadRatio");
      const workloadRowSchema = z.object({
        date: z.string(),
        daily_load: z.coerce.number(),
        acute_load: z.coerce.number(),
        chronic_load: z.coerce.number(),
        workload_ratio: z.coerce.number().nullable(),
      });
      const accessWindowClause =
        ctx.accessWindow?.kind === "limited"
          ? `AND strain.date >= toDate({accessStartDate:String})
          AND strain.date < toDate({accessEndDateExclusive:String})`
          : "";
      const outputWindowStart = range.windowStartString(input.endDate);
      const rows = await sensorStore.query(
        workloadRowSchema,
        `SELECT
          toString(toDate(toTimeZone(toDateTime(strain.date), {timezone:String}))) AS date,
          strain.daily_load AS daily_load,
          strain.acute_load_7d AS acute_load,
          strain.chronic_load_28d AS chronic_load,
          strain.workload_ratio AS workload_ratio
        FROM analytics.daily_strain AS strain FINAL
        WHERE strain.user_id = {userId:UUID}
          AND strain.is_deleted = 0
          ${clickHouseWindowStartPredicate({
            expression: "strain.date",
            days: range.days,
            paramName: "outputWindowStart",
          })}
          AND strain.date <= toDate({endDate:String})
          ${accessWindowClause}
        ORDER BY date ASC`,
        {
          userId: ctx.userId,
          timezone: ctx.timezone,
          endDate: input.endDate,
          ...(outputWindowStart === undefined ? {} : { outputWindowStart }),
          ...(ctx.accessWindow?.kind === "limited"
            ? {
                accessStartDate: ctx.accessWindow.startDate,
                accessEndDateExclusive: ctx.accessWindow.endDateExclusive,
              }
            : {}),
        },
        { priority: "dashboard" },
      );

      const timeSeries = rows.map((row) => {
        const dailyLoad = Math.round(Number(row.daily_load) * 10) / 10;
        const acuteLoad = Math.round(Number(row.acute_load) * 10) / 10;
        return {
          date: row.date,
          dailyLoad,
          acuteLoad,
          chronicLoad: Math.round(Number(row.chronic_load) * 10) / 10,
          workloadRatio:
            row.workload_ratio != null ? Math.round(Number(row.workload_ratio) * 100) / 100 : null,
        };
      });

      return buildWorkloadRatioResult(timeSeries);
    },
    { outputSchema: workloadRatioResultSchema },
  ),

  /**
   * Sleep analytics: stage percentages and rolling average duration.
   * Excludes naps. Sleep debt = cumulative deficit vs 8hr target over 14 days.
   */
  sleepAnalytics: selectedChartDateRangeQuery(
    "recovery.sleepAnalytics",
    CacheTTL.MEDIUM,
    async ({ ctx, input, range }): Promise<SleepAnalyticsResult> => {
      const sensorStore = requireSensorStore(ctx.sensorStore, "recovery.sleepAnalytics");
      const endDate = input.endDate;
      const rows = await new SleepRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
        sensorStore,
      ).list(range.days, endDate);

      // Apple Health reports duration as in-bed time, so derive actual sleep
      // from stage minutes. Other providers already exclude awake time from
      // duration_minutes, so use duration directly to preserve their accounting.
      const availableState: SleepAnalyticsDataState = { status: "available" };
      const missingDurationState: SleepAnalyticsDataState = {
        status: "missing",
        reason: "Sleep duration was not recorded.",
        nextAction: "Sync sleep data from a source that reports sleep duration.",
      };
      const missingStagesState: SleepAnalyticsDataState = {
        status: "missing",
        reason: "Sleep stages were not reported for this night.",
        nextAction: "Sync sleep data from a source that reports sleep stages.",
      };
      const hasStageMinutes = (
        row: (typeof rows)[number],
      ): row is (typeof rows)[number] & {
        deep_minutes: number;
        rem_minutes: number;
        light_minutes: number;
        awake_minutes: number;
      } =>
        row.staging_available &&
        row.deep_minutes != null &&
        row.rem_minutes != null &&
        row.light_minutes != null &&
        row.awake_minutes != null;
      const computeSleepMinutes = (row: (typeof rows)[number]): number | null => {
        if (row.provider_id !== "apple_health") {
          return row.duration_minutes;
        }
        if (!hasStageMinutes(row)) {
          return null;
        }
        return row.deep_minutes + row.rem_minutes + row.light_minutes;
      };

      const nightly = rows.map((row, rowIndex) => {
        const durationMinutes = row.duration_minutes;
        const sleepMinutes = computeSleepMinutes(row);
        const durationState = durationMinutes == null ? missingDurationState : availableState;
        const stageState = hasStageMinutes(row) ? availableState : missingStagesState;
        const sleepState =
          sleepMinutes != null
            ? availableState
            : durationMinutes == null
              ? missingDurationState
              : missingStagesState;
        const windowRows = rows.slice(Math.max(0, rowIndex - 6), rowIndex + 1);
        const rollingDurations = windowRows
          .map(computeSleepMinutes)
          .filter((duration): duration is number => duration != null);
        const rollingAvgDuration =
          rollingDurations.length > 0
            ? rollingDurations.reduce((sum, duration) => sum + duration, 0) /
              rollingDurations.length
            : null;
        const stagePercent = (minutes: number | null): number | null =>
          hasStageMinutes(row) && durationMinutes != null && durationMinutes > 0 && minutes != null
            ? Math.round((minutes / durationMinutes) * 1000) / 10
            : null;
        return {
          date: row.date,
          startedAt: row.started_at,
          endedAt: row.ended_at,
          localTimeContext: {
            timezone: row.timezone,
            startUtcOffsetMinutes: row.start_utc_offset_minutes,
            endUtcOffsetMinutes: row.end_utc_offset_minutes,
            source: row.local_time_source,
          },
          providerId: row.provider_id,
          sourceName: row.source_name,
          sourceProviders: row.source_providers,
          source_session_ids: row.source_session_ids,
          selectedSessionId: row.selected_session_id,
          sleep_onset: row.sleep_onset,
          overlappingSessions: row.overlapping_sessions.map((session) => ({
            sessionId: session.session_id,
            providerId: session.provider_id,
            sourceName: session.source_name,
            sourceProviders: session.source_providers,
            source_session_ids: session.source_session_ids,
            sleep_onset: session.sleep_onset,
            localTimeContext: {
              timezone: session.timezone,
              startUtcOffsetMinutes: session.start_utc_offset_minutes,
              endUtcOffsetMinutes: session.end_utc_offset_minutes,
              source: session.local_time_source,
            },
            startedAt: session.started_at,
            endedAt: session.ended_at,
            durationMinutes: session.duration_minutes,
          })),
          durationMinutes,
          sleepMinutes,
          deepPct: stagePercent(row.deep_minutes),
          remPct: stagePercent(row.rem_minutes),
          lightPct: stagePercent(row.light_minutes),
          awakePct: stagePercent(row.awake_minutes),
          efficiency: row.efficiency_pct == null ? null : Math.round(row.efficiency_pct * 10) / 10,
          stagingAvailable: row.staging_available,
          rollingAvgDuration:
            rollingAvgDuration == null ? null : Math.round(rollingAvgDuration * 10) / 10,
          durationState,
          sleepState,
          stageState,
        };
      });

      const measuredSleepMinutes = nightly
        .map((night) => night.sleepMinutes)
        .filter((minutes): minutes is number => minutes != null);
      const averageSleepMinutes =
        measuredSleepMinutes.length > 0
          ? Math.round(
              (measuredSleepMinutes.reduce((sum, minutes) => sum + minutes, 0) /
                measuredSleepMinutes.length) *
                10,
            ) / 10
          : null;
      const measuredEfficiencies = nightly
        .map((night) => night.efficiency)
        .filter((efficiency): efficiency is number => efficiency != null);
      const averageEfficiencyPercent =
        measuredEfficiencies.length > 0
          ? Math.round(
              (measuredEfficiencies.reduce((sum, efficiency) => sum + efficiency, 0) /
                measuredEfficiencies.length) *
                10,
            ) / 10
          : null;

      return {
        nightly,
        averageSleepMinutes,
        averageEfficiencyPercent,
      };
    },
    {
      outputSchema: sleepAnalyticsOutputSchema,
      scopeByAccessWindow: true,
      keyVersion: "v2",
    },
  ),
});
