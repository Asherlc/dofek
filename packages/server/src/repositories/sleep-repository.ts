import type { Database } from "dofek/db";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { type AccessWindow, dateAccessPredicate } from "../billing/entitlement.ts";
import { BaseRepository } from "../lib/base-repository.ts";
import type { RangeDays } from "../lib/date-window.ts";
import type { ActivitySensorStore } from "./activity-repository.ts";
import { listCanonicalSleepNights } from "./clickhouse-sleep-repository.ts";

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

export const sleepStageRowSchema = z
  .object({
    stage: z.enum(["deep", "light", "rem", "awake"]),
    started_at: z.string(),
    ended_at: z.string(),
    stage_unspecified: z.boolean(),
  })
  .transform((stage) => ({
    ...stage,
    duration_seconds: (Date.parse(stage.ended_at) - Date.parse(stage.started_at)) / 1000,
  }));

/**
 * A "light" interval that really carries no stage detail. Read from the
 * interval's own session: Apple Health stores awake/asleep timings without
 * staging, while other providers' light intervals remain genuine Light. The
 * final three checks guard historical rows whose recorded totals predate the
 * staging flag.
 */
const stageUnspecifiedExpression = sql`(ss.provider_id = 'apple_health'
  AND st.stage = 'light'
  AND ss.staging_available = false
  AND ss.rem_minutes IS NULL
  AND ss.deep_minutes IS NULL
  AND ss.light_minutes IS NULL)`;

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

/** Data access for sleep session records. */
export class SleepRepository extends BaseRepository {
  readonly #sensorStore?: ActivitySensorStore;

  constructor(
    db: Pick<Database, "execute">,
    userId: string,
    timezone = "UTC",
    accessWindow?: AccessWindow,
    sensorStore?: ActivitySensorStore,
  ) {
    super(db, userId, timezone, accessWindow);
    this.#sensorStore = sensorStore;
  }

  #requireSensorStore(): ActivitySensorStore {
    if (!this.#sensorStore) {
      throw new Error("SleepRepository requires the ClickHouse activity analytics store");
    }
    return this.#sensorStore;
  }

  /** All sleep sessions within the given day window, deduplicated per chart date, oldest first. */
  async list(days: RangeDays, endDate: string, options?: { keepWholeIslands?: boolean }) {
    return listCanonicalSleepNights({
      sensorStore: this.#requireSensorStore(),
      userId: this.userId,
      timezone: this.timezone,
      endDate,
      days,
      accessWindow: this.accessWindow,
      keepWholeIslands: options?.keepWholeIslands,
    });
  }

  /** Canonical episode for one chart day, narrowed to that day only. */
  async #nightForDate(date: string) {
    const nights = await this.list(0, date);
    return nights.find((night) => night.date === date) ?? null;
  }

  /** Sleep sessions inside an exact inclusive date range. */
  async listRange(startDate: string, endDate: string) {
    const start = new Date(`${startDate}T00:00:00Z`);
    const end = new Date(`${endDate}T00:00:00Z`);
    const days = Math.round((end.getTime() - start.getTime()) / 86_400_000);
    return this.list(days, endDate);
  }

  /** Sleep stages for a specific session. */
  async getStages(sessionId: string) {
    return this.query(
      sleepStageRowSchema,
      sql`SELECT
						st.stage,
						to_char(st.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
						to_char(st.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ended_at,
						${stageUnspecifiedExpression} AS stage_unspecified
					FROM fitness.sleep_stage st
					JOIN fitness.sleep_session ss ON ss.id = st.session_id
					WHERE ss.id = ${sessionId}
						AND ss.user_id = ${this.userId}
					ORDER BY st.started_at ASC`,
    );
  }

  /**
   * Sleep stages for the most recent non-nap session.
   *
   * The winning session in v_sleep may come from a provider that doesn't store
   * individual stage transitions (e.g. WHOOP only stores aggregate minutes).
   * When that happens, we fall back to any overlapping raw session that does
   * have stages — e.g. from Apple Health or Garmin. Providers can disagree by
   * multiple hours on when the night started, so match on true overlapping
   * session windows instead of only comparing start times.
   */
  async getLatestStages() {
    const latest = await this.getLatest();
    return latest ? this.#getStagesForSleepNight(latest) : [];
  }

  /** Sleep stages for one requested sleep date, or the latest available date by default. */
  async getStagesByDate(date?: string) {
    if (date) {
      const canonical = await this.#nightForDate(date);
      return {
        date: canonical?.date ?? date,
        stages: canonical ? await this.#getStagesForSleepNight(canonical) : [],
      };
    }
    const latest = await this.getLatest();
    if (!latest) return { date: null, stages: [] };
    return { date: latest.date, stages: await this.#getStagesForSleepNight(latest) };
  }

  async #getStagesForSleepNight(sleepNight: { started_at: string; ended_at: string | null }) {
    return this.query(
      sleepStageRowSchema,
      sql`WITH best_stage_session AS (
						SELECT ss.id
						FROM fitness.sleep_session ss
						WHERE ss.user_id = ${this.userId}
								AND ss.started_at <= COALESCE(${sleepNight.ended_at}::timestamptz, ${sleepNight.started_at}::timestamptz + interval '12 hours')
								AND COALESCE(ss.ended_at, ss.started_at + interval '12 hours') >= ${sleepNight.started_at}::timestamptz
							AND EXISTS (SELECT 1 FROM fitness.sleep_stage s2 WHERE s2.session_id = ss.id)
							${dateAccessPredicate(
                this.accessWindow,
                sql`(ss.started_at AT TIME ZONE 'UTC' - INTERVAL '6 hours')::date`,
              )}
						ORDER BY
							(SELECT count(*) FROM fitness.sleep_stage s3 WHERE s3.session_id = ss.id) DESC,
							ss.started_at DESC
						LIMIT 1
					)
					SELECT
						st.stage,
						to_char(st.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
						to_char(st.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ended_at,
						${stageUnspecifiedExpression} AS stage_unspecified
					FROM fitness.sleep_stage st
					JOIN fitness.sleep_session ss ON ss.id = st.session_id
					WHERE st.session_id = (SELECT id FROM best_stage_session)
					ORDER BY st.started_at ASC`,
    );
  }

  /**
   * The most recent canonical episode through today's UTC chart date. The
   * indexed daily_sleep latest-date hint is not used here: it can be stale or
   * point at a chart date the reconciler merged into an adjacent night.
   *
   * The two-week attempt keeps whole overlap islands so an older transitive
   * member cannot be dropped by the two-day raw padding. Only an empty recent
   * result falls back to the all-time read.
   */
  async getLatest() {
    const endDate = new Date().toISOString().slice(0, 10);
    const recent = await this.list(14, endDate, { keepWholeIslands: true });
    if (recent.length > 0) return recent.at(-1) ?? null;
    const allTime = await this.list(null, endDate);
    return allTime.at(-1) ?? null;
  }
}
