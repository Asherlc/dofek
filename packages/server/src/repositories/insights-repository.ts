import { type Database, getPostgresBackendPid } from "dofek/db";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { AccessWindow } from "../billing/entitlement.ts";
import { computeInsights } from "../insights/engine.ts";
import {
  activityRowSchema,
  dailyRowSchema,
  nutritionRowSchema,
  sleepRowSchema,
} from "../insights/schemas.ts";
import { ConcurrencyLimiter } from "../lib/concurrency-limiter.ts";
import {
  clickHouseWindowStartPredicate,
  dateWindowEnd,
  dateWindowStartPredicate,
  dateWindowStartStringOrUndefined,
  type RangeDays,
} from "../lib/date-window.ts";
import { executeWithSchema } from "../lib/typed-sql.ts";
import { logger } from "../logger.ts";
import { postgresActivityCalendarDate } from "./activity-local-date.ts";
import type { ActivitySensorStore } from "./activity-repository.ts";
import { fetchBodyCompRows } from "./body-clickhouse.ts";
import { fetchSleepNights } from "./clickhouse-sleep-repository.ts";
import {
  dailyMetricsSpo2QueryParams,
  dailyMetricsWithSpo2ClickHouseCte,
} from "./daily-metrics-spo2-query.ts";
import { fetchRestingHeartRateRows } from "./resting-heart-rate-query.ts";

const timedNutritionRowSchema = nutritionRowSchema.extend({
  date: nutritionRowSchema.shape.date.nullable(),
  database_elapsed_ms: z.number(),
});

export class InsightsRepository {
  readonly #db: Pick<Database, "execute">;
  readonly #userId: string;
  readonly #timezone: string;
  readonly #sensorStore: Pick<ActivitySensorStore, "query">;

  constructor(
    db: Pick<Database, "execute">,
    userId: string,
    timezone: string,
    sensorStore: Pick<ActivitySensorStore, "query">,
  ) {
    this.#db = db;
    this.#userId = userId;
    this.#timezone = timezone;
    this.#sensorStore = sensorStore;
  }

  async computeInsights(days: RangeDays, endDate: string, accessWindow?: AccessWindow) {
    // The seven-day window cannot yield the 14 dates the engine needs. Skip the full-history read.
    if (accessWindow?.kind === "limited") return [];
    // Keep a queued findings read eligible for the next shared slot.
    const clickHouseLimiter = new ConcurrencyLimiter(2);
    const sensorStore: Pick<ActivitySensorStore, "query"> = {
      query: (...args) => clickHouseLimiter.run(() => this.#sensorStore.query(...args)),
    };
    const metricWindowStart = dateWindowStartStringOrUndefined(endDate, days);
    const activityDate = postgresActivityCalendarDate(sql`activity`, this.#timezone);
    const [metricRows, restingHeartRateRows, sleep, activities, nutrition, bodyComp] =
      await Promise.all([
        sensorStore.query(
          dailyRowSchema,
          `WITH ${dailyMetricsWithSpo2ClickHouseCte(days !== null)} SELECT
            toString(daily_metrics.date) AS date,
            NULL AS resting_hr,
            hrv,
            spo2_avg,
            steps,
            skin_temp_c
          FROM daily_metrics
          WHERE daily_metrics.user_id = {userId:UUID}
            ${clickHouseWindowStartPredicate({ expression: "daily_metrics.date", days })}
          ORDER BY daily_metrics.date ASC`,
          {
            ...dailyMetricsSpo2QueryParams({
              userId: this.#userId,
              timezone: this.#timezone,
              endDate,
              days,
            }),
            userId: this.#userId,
            ...(metricWindowStart !== undefined ? { windowStart: metricWindowStart } : {}),
          },
        ),
        fetchRestingHeartRateRows({
          sensorStore,
          userId: this.#userId,
          timezone: this.#timezone,
          endDate,
          days,
        }),
        fetchSleepNights({
          sensorStore,
          userId: this.#userId,
          timezone: this.#timezone,
          endDate,
          days,
          dateBasis: "wake",
          order: "asc",
        }).then((rows) =>
          rows.map((row) =>
            sleepRowSchema.parse({
              date: row.date,
              started_at: row.started_at,
              duration_minutes: row.duration_minutes,
              deep_minutes: row.deep_minutes,
              rem_minutes: row.rem_minutes,
              light_minutes: row.light_minutes,
              awake_minutes: row.awake_minutes,
              efficiency_pct: row.efficiency_pct,
              is_nap: false,
            }),
          ),
        ),
        executeWithSchema(
          this.#db,
          activityRowSchema,
          sql`SELECT ${activityDate} AS date, activity.started_at, activity.ended_at, activity.canonical_type
            FROM fitness.v_activity AS activity
            WHERE activity.user_id = ${this.#userId}
              ${dateWindowStartPredicate(activityDate, endDate, days)}
              AND ${activityDate} <= ${dateWindowEnd(endDate)}
            ORDER BY activity.started_at ASC`,
        ),
        this.#fetchNutrition(endDate, days),
        fetchBodyCompRows(sensorStore, this.#userId, this.#timezone, endDate, days),
      ]);

    const restingHeartRateByDate = new Map(
      restingHeartRateRows.map((row) => [row.date, row.resting_hr]),
    );
    const metrics = metricRows.map((row) => ({
      ...row,
      resting_hr: restingHeartRateByDate.get(row.date) ?? null,
    }));

    return computeInsights(metrics, sleep, activities, nutrition, bodyComp);
  }

  async #fetchNutrition(endDate: string, days: RangeDays) {
    const startedAt = performance.now();
    let success = false;
    let databaseDurationMs = 0;
    let postgresBackendPid: number | undefined;
    try {
      const rows = await executeWithSchema(
        this.#db,
        timedNutritionRowSchema,
        // Keep one row so PostgreSQL still returns timing when nutrition is empty.
        sql`SELECT daily.*,
              (EXTRACT(EPOCH FROM clock_timestamp() - transaction_timestamp()) * 1000)::double precision
                AS database_elapsed_ms
          FROM (SELECT 1) AS anchor
          LEFT JOIN (
            SELECT date, calories, protein_g, carbs_g, fat_g, fiber_g, water_ml
            FROM fitness.v_nutrition_daily
            WHERE user_id = ${this.#userId}
              AND resolution_status = 'available'
              ${dateWindowStartPredicate(sql`date`, endDate, days)}
              AND date <= ${dateWindowEnd(endDate)}
          ) AS daily ON TRUE
          ORDER BY daily.date ASC`,
      );
      const nutrition: z.infer<typeof nutritionRowSchema>[] = [];
      for (const { date, database_elapsed_ms, ...row } of rows) {
        databaseDurationMs = Math.max(databaseDurationMs, database_elapsed_ms);
        if (date !== null) nutrition.push({ date, ...row });
      }
      success = true;
      return nutrition;
    } catch (error) {
      postgresBackendPid = getPostgresBackendPid(error);
      throw error;
    } finally {
      logger.info("insights.nutrition_read", {
        event: "insights.nutrition_read",
        outcome: success ? "success" : "failure",
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        ...(success ? { databaseDurationMs: Math.round(databaseDurationMs) } : {}),
        ...(postgresBackendPid !== undefined ? { postgresBackendPid } : {}),
      });
    }
  }
}
