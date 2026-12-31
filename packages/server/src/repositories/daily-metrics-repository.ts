import type { Database } from "dofek/db";
import {
  activePostgresReadTiming,
  type PostgresPoolRead,
  type PostgresReadTiming,
} from "dofek/db/pool-read-timing";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { AccessWindow } from "../billing/entitlement.ts";
import { HEALTH_METRIC_EVIDENCE_WINDOW_DAYS } from "../contracts/mobile-dashboard-contracts.ts";
import { BaseRepository } from "../lib/base-repository.ts";
import {
  dateWindowEnd,
  dateWindowStartPredicate,
  dateWindowStartString,
  type RangeDays,
  rangeDaysOrNullAdd,
} from "../lib/date-window.ts";
import { dateStringSchema, executeWithSchema } from "../lib/typed-sql.ts";
import { activeProcedure } from "../trpc-timing.ts";
import type { ActivitySensorStore } from "./activity-repository.ts";
import { fetchDailyMetricsWithSpo2Cte } from "./daily-metrics-spo2-query.ts";
import { localDateString, restingHeartRateValuesCte } from "./resting-heart-rate-query.ts";

export const HRV_BASELINE_WARMUP_DAYS = 60;

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

const dailyMetricsViewRowSchema = z.object({
  date: dateStringSchema,
  user_id: z.string(),
  hrv: z.number().nullable(),
  spo2_avg: z.number().nullable(),
  respiratory_rate_avg: z.number().nullable(),
  skin_temp_c: z.number().nullable(),
  steps: z.number().nullable(),
  distance_km: z.number().nullable(),
  flights_climbed: z.number().nullable(),
  exercise_minutes: z.number().nullable(),
  stand_hours: z.number().nullable(),
  walking_speed: z.number().nullable(),
  source_providers: z.array(z.string()),
});

const healthTrendRowSchema = dailyMetricsViewRowSchema.extend({
  resting_hr: z.coerce.number().nullable(),
});

export type HealthTrendRow = z.infer<typeof healthTrendRowSchema>;

const healthMetricEvidenceRowSchema = z.object({
  latestDate: dateStringSchema.nullable(),
  sourceProviders: z.array(z.string()),
  observedDays: z.number().int().nonnegative(),
  recentMean: z.number().nullable(),
  baselineMean: z.number().nullable(),
});

export type HealthMetricEvidenceRow = z.infer<typeof healthMetricEvidenceRowSchema>;

const healthMetricEvidenceRowsSchema = z.object({
  hrv: healthMetricEvidenceRowSchema.nullable(),
  spo2: healthMetricEvidenceRowSchema.nullable(),
  steps: healthMetricEvidenceRowSchema.nullable(),
  skin_temperature: healthMetricEvidenceRowSchema.nullable(),
});

export type DailyMetricsViewRow = z.infer<typeof dailyMetricsViewRowSchema>;

const hrvBaselineRowSchema = z.object({
  date: dateStringSchema,
  hrv: z.coerce.number().nullable(),
  resting_hr: z.coerce.number().nullable(),
  mean_60d: z.coerce.number().nullable(),
  sd_60d: z.coerce.number().nullable(),
  mean_7d: z.coerce.number().nullable(),
  resting_hr_mean_7d: z.coerce.number().nullable(),
});

export type HrvBaselineRow = z.infer<typeof hrvBaselineRowSchema>;

export const trendsRowSchema = z.object({
  avg_hrv: z.coerce.number().nullable(),
  avg_resting_hr: z.coerce.number().nullable(),
  avg_spo2: z.coerce.number().nullable(),
  avg_steps: z.coerce.number().nullable(),
  avg_skin_temp: z.coerce.number().nullable(),
  stddev_hrv: z.coerce.number().nullable(),
  stddev_resting_hr: z.coerce.number().nullable(),
  stddev_spo2: z.coerce.number().nullable(),
  stddev_steps: z.coerce.number().nullable(),
  stddev_skin_temp: z.coerce.number().nullable(),
  latest_hrv: z.coerce.number().nullable(),
  latest_resting_hr: z.coerce.number().nullable(),
  latest_spo2: z.coerce.number().nullable(),
  latest_steps: z.coerce.number().nullable(),
  latest_skin_temp: z.coerce.number().nullable(),
  sample_count_hrv: z.coerce.number().int().nonnegative(),
  sample_count_resting_hr: z.coerce.number().int().nonnegative(),
  sample_count_spo2: z.coerce.number().int().nonnegative(),
  sample_count_steps: z.coerce.number().int().nonnegative(),
  sample_count_skin_temp: z.coerce.number().int().nonnegative(),
  latest_date: dateStringSchema.nullable(),
  latest_steps_date: dateStringSchema.nullable(),
  metric_evidence: healthMetricEvidenceRowsSchema.nullable().optional(),
});

export type TrendsRow = z.infer<typeof trendsRowSchema>;

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

/** Data access for daily health metrics (vitals, activity, body). */
export class DailyMetricsRepository extends BaseRepository {
  readonly #sensorStore: Pick<ActivitySensorStore, "query">;

  constructor(
    db: Pick<Database, "execute">,
    userId: string,
    timezone: string,
    sensorStore: Pick<ActivitySensorStore, "query">,
    accessWindow?: AccessWindow,
  ) {
    super(db, userId, timezone, accessWindow);
    this.#sensorStore = sensorStore;
  }

  #source(days: RangeDays, endDate: string): Promise<SQL> {
    return fetchDailyMetricsWithSpo2Cte({
      sensorStore: this.#sensorStore,
      userId: this.userId,
      timezone: this.timezone,
      days,
      endDate,
    });
  }

  /** Daily metrics within the given date window, ordered by date ascending. */
  async list(days: RangeDays, endDate: string): Promise<DailyMetricsViewRow[]> {
    const source = await this.#source(days, endDate);
    return this.query(
      dailyMetricsViewRowSchema,
      sql`WITH ${source} SELECT
            date,
            user_id,
            hrv,
            spo2_avg,
            respiratory_rate_avg,
            skin_temp_c,
            steps,
            distance_km,
            flights_climbed,
            exercise_minutes,
            stand_hours,
            walking_speed,
            source_providers
          FROM daily_metrics
          WHERE user_id = ${this.userId}
            ${dateWindowStartPredicate(sql`date`, endDate, days)}
            AND date <= ${dateWindowEnd(endDate)}
            ${this.dateAccessPredicate(sql`date`)}
          ORDER BY date ASC`,
    );
  }

  /** Daily health metrics inside an exact inclusive range, including resting heart rate. */
  async listRange(
    startDate: string,
    endDate: string,
    restingHeartRateCte: SQL = restingHeartRateValuesCte([]),
  ): Promise<HealthTrendRow[]> {
    const source = await this.#source(
      Math.round((Date.parse(endDate) - Date.parse(startDate)) / 86_400_000) + 1,
      endDate,
    );
    return this.query(
      healthTrendRowSchema,
      sql`WITH ${source}, ${restingHeartRateCte},
          base_dates AS (
            SELECT date
            FROM daily_metrics
            WHERE user_id = ${this.userId}
            UNION
            SELECT date FROM resting_heart_rate
          )
          SELECT
            base_dates.date,
            COALESCE(dm.user_id, ${this.userId}::uuid) AS user_id,
            dm.hrv,
            dm.spo2_avg,
            dm.respiratory_rate_avg,
            dm.skin_temp_c,
            dm.steps,
            dm.distance_km,
            dm.flights_climbed,
            dm.exercise_minutes,
            dm.stand_hours,
            dm.walking_speed,
            COALESCE(dm.source_providers, ARRAY[]::text[]) AS source_providers,
            resting.resting_hr
          FROM base_dates
          LEFT JOIN daily_metrics dm
            ON dm.user_id = ${this.userId} AND dm.date = base_dates.date
          LEFT JOIN resting_heart_rate resting ON resting.date = base_dates.date
          WHERE base_dates.date >= ${startDate}::date
            AND base_dates.date <= ${endDate}::date
            ${this.dateAccessPredicate(sql`base_dates.date`)}
          ORDER BY base_dates.date ASC`,
    );
  }

  /** Most recent single daily metrics row, or null if none exist. */
  async getLatest(): Promise<DailyMetricsViewRow | null> {
    const source = await this.#source(null, localDateString(new Date(), this.timezone));
    const rows = await this.query(
      dailyMetricsViewRowSchema,
      sql`WITH ${source} SELECT * FROM daily_metrics
          WHERE user_id = ${this.userId}
            ${this.dateAccessPredicate(sql`date`)}
          ORDER BY date DESC LIMIT 1`,
    );
    return rows[0] ?? null;
  }

  /**
   * HRV baseline with rolling 60-day and 7-day window statistics.
   *
   * Fetches an extra 60 warmup days so the window functions have enough data
   * to produce accurate rolling averages from the first requested day, then
   * filters down to the requested date range client-side.
   */
  async getHrvBaseline(
    days: RangeDays,
    endDate: string,
    restingHeartRateCte: SQL = restingHeartRateValuesCte([]),
  ): Promise<HrvBaselineRow[]> {
    const warmupDays = rangeDaysOrNullAdd(days, HRV_BASELINE_WARMUP_DAYS);
    const procedureTiming = activeProcedure.getStore();
    const timedBaseline =
      procedureTiming?.path === "dailyMetrics.hrvBaseline" && procedureTiming.timing
        ? procedureTiming
        : undefined;
    let executeEndedAt: number | undefined;
    const rows = await executeWithSchema(
      {
        execute: async (query) => {
          const result = await this.db.execute(query);
          executeEndedAt = timedBaseline ? performance.now() : undefined;
          return result;
        },
      },
      hrvBaselineRowSchema,
      sql`WITH ${restingHeartRateCte},
          base_dates AS (
            SELECT date
            FROM fitness.v_daily_metrics
            WHERE user_id = ${this.userId}
              ${dateWindowStartPredicate(sql`date`, endDate, warmupDays)}
              AND date <= ${dateWindowEnd(endDate)}
            UNION
            SELECT date
            FROM resting_heart_rate
          ),
          current AS (
            SELECT
              base_dates.date,
              hrv.hrv,
              drhr.resting_hr
            FROM base_dates
            -- Keep canonical date membership, but resolve HRV from date-scoped source rows;
            -- the canonical view's ranked CTE scans broadly (drizzle/_views/04_v_daily_metrics.sql).
            LEFT JOIN LATERAL (
              SELECT dm.hrv
              FROM fitness.daily_metrics dm
              LEFT JOIN fitness.provider_priority pp ON pp.provider_id = dm.provider_id
              LEFT JOIN LATERAL (
                SELECT dp2.recovery_priority, dp2.priority
                FROM fitness.device_priority dp2
                WHERE dp2.provider_id = dm.provider_id
                  AND dm.source_name LIKE dp2.source_name_pattern
                ORDER BY length(dp2.source_name_pattern) DESC
                LIMIT 1
              ) dp ON true
              WHERE dm.user_id = ${this.userId}
                AND dm.date = base_dates.date
                AND dm.hrv IS NOT NULL
              ORDER BY COALESCE(dp.recovery_priority, pp.recovery_priority, dp.priority, pp.priority, 100)
              LIMIT 1
            ) hrv ON true
            LEFT JOIN resting_heart_rate drhr
              ON drhr.date = base_dates.date
            WHERE true
              ${dateWindowStartPredicate(sql`base_dates.date`, endDate, warmupDays)}
              AND base_dates.date <= ${dateWindowEnd(endDate)}
              ${this.dateAccessPredicate(sql`base_dates.date`)}
          )
          SELECT date, hrv, resting_hr,
            AVG(hrv) OVER (ORDER BY date ROWS BETWEEN 59 PRECEDING AND CURRENT ROW) AS mean_60d,
            STDDEV(hrv) OVER (ORDER BY date ROWS BETWEEN 59 PRECEDING AND CURRENT ROW) AS sd_60d,
            AVG(hrv) OVER (ORDER BY date ROWS BETWEEN 6 PRECEDING AND CURRENT ROW) AS mean_7d,
            AVG(resting_hr) OVER (ORDER BY date RANGE BETWEEN INTERVAL '6 days' PRECEDING AND CURRENT ROW) AS resting_hr_mean_7d
          FROM current
          ORDER BY date ASC`,
    );

    const cutoff = days === null ? null : dateWindowStartString(endDate, days - 1);
    const result = rows.filter(
      (row) => row.date <= endDate && (cutoff === null || row.date >= cutoff),
    );
    if (timedBaseline && executeEndedAt !== undefined) {
      timedBaseline.baselineRowProcessingMs = performance.now() - executeEndedAt;
    }
    return result;
  }

  /** Aggregate trends (averages, standard deviations) and latest values for the date window. */
  async getTrends(
    days: RangeDays,
    endDate: string,
    restingHeartRateCte: SQL | Promise<SQL> = restingHeartRateValuesCte([]),
    onTiming?: (sourceMs: number, queryMs: number, postgresRead?: PostgresPoolRead) => void,
  ): Promise<TrendsRow | null> {
    const sourceStart = performance.now();
    let sourceMs = 0;
    const [source, resolvedRestingHeartRateInput] = await Promise.all([
      this.#source(
        days === null ? null : Math.max(days, HEALTH_METRIC_EVIDENCE_WINDOW_DAYS),
        endDate,
      ).then((result) => {
        sourceMs = Math.round(performance.now() - sourceStart);
        return result;
      }),
      restingHeartRateCte,
    ]);
    const queryStart = performance.now();
    const postgresTiming: PostgresReadTiming | undefined = onTiming
      ? { startedAt: queryStart, postgresReads: [] }
      : undefined;
    const evidenceWindowPredicate = dateWindowStartPredicate(
      sql`date`,
      endDate,
      days === null
        ? HEALTH_METRIC_EVIDENCE_WINDOW_DAYS
        : Math.max(days, HEALTH_METRIC_EVIDENCE_WINDOW_DAYS),
    );
    const query = () =>
      this.query(
        trendsRowSchema,
        sql`WITH ${source}, ${resolvedRestingHeartRateInput},
          base_dates AS (
            SELECT date
            FROM daily_metrics
            WHERE user_id = ${this.userId}
              ${dateWindowStartPredicate(sql`date`, endDate, days)}
              AND date <= ${dateWindowEnd(endDate)}
            UNION
            SELECT date
            FROM resting_heart_rate
          ),
          current AS (
            SELECT
              base_dates.date,
              dm.hrv,
              drhr.resting_hr,
              dm.spo2_avg,
              dm.steps,
              dm.skin_temp_c,
              dm.source_providers
            FROM base_dates
            LEFT JOIN daily_metrics dm
              ON dm.user_id = ${this.userId}
             AND dm.date = base_dates.date
            LEFT JOIN resting_heart_rate drhr
              ON drhr.date = base_dates.date
            WHERE true
              ${dateWindowStartPredicate(sql`base_dates.date`, endDate, days)}
              AND base_dates.date <= ${dateWindowEnd(endDate)}
              ${this.dateAccessPredicate(sql`base_dates.date`)}
          ),
          evidence_current AS (
            SELECT
              date,
              hrv,
              spo2_avg,
              steps,
              skin_temp_c,
              source_providers
            FROM daily_metrics
            WHERE user_id = ${this.userId}
              ${evidenceWindowPredicate}
              AND date <= ${dateWindowEnd(endDate)}
              ${this.dateAccessPredicate(sql`date`)}
          ),
          stats AS (
            SELECT
              AVG(hrv) AS avg_hrv,
              AVG(resting_hr) AS avg_resting_hr,
              AVG(spo2_avg) AS avg_spo2,
              AVG(steps) AS avg_steps,
              AVG(skin_temp_c) AS avg_skin_temp,
              STDDEV(hrv) AS stddev_hrv,
              STDDEV(resting_hr) AS stddev_resting_hr,
              STDDEV(spo2_avg) AS stddev_spo2,
              STDDEV(steps) AS stddev_steps,
              STDDEV(skin_temp_c) AS stddev_skin_temp,
              COUNT(hrv) AS sample_count_hrv,
              COUNT(*) FILTER (WHERE resting_hr > 0) AS sample_count_resting_hr,
              COUNT(spo2_avg) AS sample_count_spo2,
              COUNT(steps) AS sample_count_steps,
              COUNT(skin_temp_c) AS sample_count_skin_temp
            FROM current
          ),
          representative_resting_heart_rate AS (
            SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY recent.resting_hr) AS resting_hr
            FROM (
              SELECT resting_hr
              FROM current
              WHERE resting_hr > 0
              ORDER BY date DESC
              LIMIT 14
            ) recent
          ),
          latest AS (
            SELECT
              (ARRAY_AGG(hrv ORDER BY date DESC) FILTER (WHERE hrv IS NOT NULL))[1] AS hrv,
              (SELECT resting_hr FROM representative_resting_heart_rate) AS resting_hr,
              (ARRAY_AGG(spo2_avg ORDER BY date DESC) FILTER (WHERE spo2_avg IS NOT NULL))[1] AS spo2_avg,
              (ARRAY_AGG(steps ORDER BY date DESC) FILTER (WHERE steps IS NOT NULL))[1] AS steps,
              (ARRAY_AGG(skin_temp_c ORDER BY date DESC) FILTER (WHERE skin_temp_c IS NOT NULL))[1] AS skin_temp_c,
              (ARRAY_AGG(date ORDER BY date DESC) FILTER (WHERE steps IS NOT NULL))[1] AS steps_date,
              MAX(date) AS date
            FROM current
          ),
          metric_evidence AS (
            SELECT jsonb_build_object(
              'hrv', jsonb_build_object(
                'latestDate', (SELECT MAX(date) FROM evidence_current WHERE hrv IS NOT NULL),
                'sourceProviders', COALESCE((SELECT source_providers FROM evidence_current WHERE hrv IS NOT NULL ORDER BY date DESC LIMIT 1), ARRAY[]::text[]),
                'observedDays', (SELECT COUNT(*) FROM evidence_current WHERE hrv IS NOT NULL),
                'recentMean', (SELECT AVG(hrv) FROM evidence_current WHERE hrv IS NOT NULL AND date BETWEEN ((SELECT MAX(date) FROM evidence_current WHERE hrv IS NOT NULL) - 6) AND (SELECT MAX(date) FROM evidence_current WHERE hrv IS NOT NULL)),
                'baselineMean', (SELECT AVG(hrv) FROM evidence_current WHERE hrv IS NOT NULL AND date BETWEEN ((SELECT MAX(date) FROM evidence_current WHERE hrv IS NOT NULL) - 34) AND ((SELECT MAX(date) FROM evidence_current WHERE hrv IS NOT NULL) - 7))
              ),
              'spo2', jsonb_build_object(
                'latestDate', (SELECT MAX(date) FROM evidence_current WHERE spo2_avg IS NOT NULL),
                'sourceProviders', COALESCE((SELECT source_providers FROM evidence_current WHERE spo2_avg IS NOT NULL ORDER BY date DESC LIMIT 1), ARRAY[]::text[]),
                'observedDays', (SELECT COUNT(*) FROM evidence_current WHERE spo2_avg IS NOT NULL),
                'recentMean', (SELECT AVG(spo2_avg) FROM evidence_current WHERE spo2_avg IS NOT NULL AND date BETWEEN ((SELECT MAX(date) FROM evidence_current WHERE spo2_avg IS NOT NULL) - 6) AND (SELECT MAX(date) FROM evidence_current WHERE spo2_avg IS NOT NULL)),
                'baselineMean', (SELECT AVG(spo2_avg) FROM evidence_current WHERE spo2_avg IS NOT NULL AND date BETWEEN ((SELECT MAX(date) FROM evidence_current WHERE spo2_avg IS NOT NULL) - 34) AND ((SELECT MAX(date) FROM evidence_current WHERE spo2_avg IS NOT NULL) - 7))
              ),
              'steps', jsonb_build_object(
                'latestDate', (SELECT MAX(date) FROM evidence_current WHERE steps IS NOT NULL),
                'sourceProviders', COALESCE((SELECT source_providers FROM evidence_current WHERE steps IS NOT NULL ORDER BY date DESC LIMIT 1), ARRAY[]::text[]),
                'observedDays', (SELECT COUNT(*) FROM evidence_current WHERE steps IS NOT NULL),
                'recentMean', (SELECT AVG(steps) FROM evidence_current WHERE steps IS NOT NULL AND date BETWEEN ((SELECT MAX(date) FROM evidence_current WHERE steps IS NOT NULL) - 6) AND (SELECT MAX(date) FROM evidence_current WHERE steps IS NOT NULL)),
                'baselineMean', (SELECT AVG(steps) FROM evidence_current WHERE steps IS NOT NULL AND date BETWEEN ((SELECT MAX(date) FROM evidence_current WHERE steps IS NOT NULL) - 34) AND ((SELECT MAX(date) FROM evidence_current WHERE steps IS NOT NULL) - 7))
              ),
              'skin_temperature', jsonb_build_object(
                'latestDate', (SELECT MAX(date) FROM evidence_current WHERE skin_temp_c IS NOT NULL),
                'sourceProviders', COALESCE((SELECT source_providers FROM evidence_current WHERE skin_temp_c IS NOT NULL ORDER BY date DESC LIMIT 1), ARRAY[]::text[]),
                'observedDays', (SELECT COUNT(*) FROM evidence_current WHERE skin_temp_c IS NOT NULL),
                'recentMean', (SELECT AVG(skin_temp_c) FROM evidence_current WHERE skin_temp_c IS NOT NULL AND date BETWEEN ((SELECT MAX(date) FROM evidence_current WHERE skin_temp_c IS NOT NULL) - 6) AND (SELECT MAX(date) FROM evidence_current WHERE skin_temp_c IS NOT NULL)),
                'baselineMean', (SELECT AVG(skin_temp_c) FROM evidence_current WHERE skin_temp_c IS NOT NULL AND date BETWEEN ((SELECT MAX(date) FROM evidence_current WHERE skin_temp_c IS NOT NULL) - 34) AND ((SELECT MAX(date) FROM evidence_current WHERE skin_temp_c IS NOT NULL) - 7))
              )
            ) AS evidence
          )
          SELECT
            stats.*,
            latest.hrv AS latest_hrv,
            latest.resting_hr AS latest_resting_hr,
            latest.spo2_avg AS latest_spo2,
            CASE WHEN latest.steps_date = ${dateWindowEnd(endDate)} THEN latest.steps ELSE NULL END AS latest_steps,
            latest.skin_temp_c AS latest_skin_temp,
            latest.date AS latest_date,
            CASE WHEN latest.steps_date = ${dateWindowEnd(endDate)} THEN latest.steps_date ELSE NULL END AS latest_steps_date,
            metric_evidence.evidence AS metric_evidence
          FROM stats LEFT JOIN latest ON true CROSS JOIN metric_evidence`,
      );
    try {
      const rows = postgresTiming
        ? await activePostgresReadTiming.run(postgresTiming, query)
        : await query();
      return rows[0] ?? null;
    } finally {
      onTiming?.(
        sourceMs,
        Math.round(performance.now() - queryStart),
        postgresTiming?.postgresReads[0],
      );
    }
  }
}
