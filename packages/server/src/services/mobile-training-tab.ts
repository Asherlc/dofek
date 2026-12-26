import type { ClimbingFilters } from "@dofek/training/climbing-filters";
import type { Database } from "dofek/db";
import { z } from "zod";
import type { AccessWindow } from "../billing/entitlement.ts";
import { loadClimbingGradePreference } from "../climbing-grade-preferences.ts";
import {
  type MobileTrainingTabResult,
  type MobileTrainingTabV2Result,
  mobileTrainingTabOutputSchema,
  mobileTrainingTabV2OutputSchema,
} from "../contracts/mobile-dashboard-contracts.ts";
import { makeTrainingChartAvailability } from "../contracts/training-chart-availability.ts";
import { ChartRange } from "../lib/chart-range.ts";
import {
  clickHouseDateAccessWindowClause,
  clickHouseDateAccessWindowParams,
} from "../lib/clickhouse-date-access-window.ts";
import { ConcurrencyLimiter, type LimitedOperation } from "../lib/concurrency-limiter.ts";
import { dateWindowStartString } from "../lib/date-window.ts";
import { logger } from "../logger.ts";
import type { ActivitySensorStore } from "../repositories/activity-repository.ts";
import { ClimbingRepository } from "../repositories/climbing-repository.ts";
import { CyclingAnalyticsRepository } from "../repositories/cycling-analytics-repository.ts";
import { HangboardingRepository } from "../repositories/hangboarding-repository.ts";
import { StrengthRepository } from "../repositories/strength-repository.ts";
import { TrainingRepository } from "../repositories/training-repository.ts";
import { buildWorkloadRatioResult, type WorkloadRatioResult } from "./workload-ratio.ts";

export {
  type MobileTrainingTabResult,
  type MobileTrainingTabV2Result,
  mobileTrainingTabOutputSchema,
  mobileTrainingTabV2OutputSchema,
};

/**
 * Caps how many of the training-tab repository reads run at once. It stays
 * below the PostgreSQL pool `max` (see `src/db/index.ts`) so a single request
 * can never demand every connection and time out its own queued reads, and so
 * it leaves connections free for other requests on the same process pool.
 */
const TRAINING_TAB_READ_CONCURRENCY = 4;

type TrainingTabPhaseLabel =
  | "climbing_grade_preference"
  | "strain_rows"
  | "activity_stats_and_weekly_volume"
  | "cycling_analytics"
  | "grade_progression"
  | "volume_by_grade"
  | "session_summaries"
  | "hangboarding_summary"
  | "progressive_overload";

interface TrainingTabPhaseTiming {
  phase: TrainingTabPhaseLabel;
  offsetMs: number;
  waitMs: number;
  durationMs: number;
}

interface TrainingTabTimingCollector {
  startedAtMs: number;
  phases: TrainingTabPhaseTiming[];
}

interface MobileTrainingTabContext {
  db: Pick<Database, "execute">;
  userId: string;
  timezone: string;
  accessWindow?: AccessWindow;
  sensorStore: ActivitySensorStore;
}

const strainRowSchema = z.object({
  date: z.string(),
  daily_load: z.coerce.number(),
  acute_load: z.coerce.number(),
  chronic_load: z.coerce.number(),
  workload_ratio: z.coerce.number().nullable(),
});

function computeWorkloadRatio(rows: z.infer<typeof strainRowSchema>[]): WorkloadRatioResult {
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
}

export async function loadMobileTrainingTab(
  ctx: MobileTrainingTabContext,
  days: number,
  endDate: string,
  climbingFilters: ClimbingFilters = {},
): Promise<MobileTrainingTabResult> {
  return loadMobileTrainingTabProjection(ctx, days, endDate, climbingFilters, async (repository) =>
    (await repository.getGradeProgression(days, climbingFilters)).map((model) => model.toDetail()),
  );
}

export async function loadMobileTrainingTabV2(
  ctx: MobileTrainingTabContext,
  days: number,
  endDate: string,
  climbingFilters: ClimbingFilters = {},
): Promise<MobileTrainingTabV2Result> {
  const startedAtMs = performance.now();
  const timing: TrainingTabTimingCollector = { startedAtMs, phases: [] };
  const result = await loadMobileTrainingTabProjection(
    ctx,
    days,
    endDate,
    climbingFilters,
    async (repository) =>
      (await repository.getGradeProgressionV2(days, climbingFilters))?.toDetail() ?? null,
    timing,
  );
  logger.info("mobileDashboard.trainingV2.timing", {
    totalMs: Math.round(performance.now() - startedAtMs),
    phases: JSON.stringify(timing.phases),
  });
  return result;
}

async function loadMobileTrainingTabProjection<T>(
  ctx: MobileTrainingTabContext,
  days: number,
  endDate: string,
  climbingFilters: ClimbingFilters,
  loadGradeProgression: (repository: ClimbingRepository) => Promise<T>,
  timing?: TrainingTabTimingCollector,
) {
  const trainingRepo = new TrainingRepository(
    ctx.db,
    ctx.userId,
    ctx.timezone,
    ctx.sensorStore,
    ctx.accessWindow,
  );
  const cyclingRepo = new CyclingAnalyticsRepository(
    ctx.db,
    ctx.userId,
    ctx.timezone,
    ctx.sensorStore,
    ctx.accessWindow,
  );
  const hangboardingRepo = new HangboardingRepository(
    ctx.db,
    ctx.userId,
    ctx.timezone,
    ctx.sensorStore,
    ctx.accessWindow,
  );
  const strengthRepo = new StrengthRepository(ctx.db, ctx.userId, ctx.timezone);

  const windowStart = dateWindowStartString(endDate, days);
  const accessParams = clickHouseDateAccessWindowParams(ctx.accessWindow);

  const limiter = new ConcurrencyLimiter(TRAINING_TAB_READ_CONCURRENCY);

  function runTimed<Value>(
    phase: TrainingTabPhaseLabel,
    operation: LimitedOperation<Value>,
  ): Promise<Value> {
    if (!timing) {
      return limiter.run(operation);
    }
    const collector = timing;
    const enqueuedAtMs = performance.now();
    return limiter.run(async () => {
      const admittedAtMs = performance.now();
      const value = await operation();
      collector.phases.push({
        phase,
        offsetMs: Math.round(admittedAtMs - collector.startedAtMs),
        waitMs: Math.round(admittedAtMs - enqueuedAtMs),
        durationMs: Math.round(performance.now() - admittedAtMs),
      });
      return value;
    });
  }

  const [climbingGradePreference, strainRows] = await Promise.all([
    runTimed("climbing_grade_preference", () => loadClimbingGradePreference(ctx.db, ctx.userId)),
    runTimed("strain_rows", () =>
      ctx.sensorStore.query(
        strainRowSchema,
        `SELECT
        toString(toDate(toTimeZone(toDateTime(strain.date), {timezone:String}))) AS date,
        strain.daily_load AS daily_load,
        strain.acute_load_7d AS acute_load,
        strain.chronic_load_28d AS chronic_load,
        strain.workload_ratio AS workload_ratio
      FROM analytics.daily_strain AS strain FINAL
      WHERE strain.user_id = {userId:UUID}
        AND strain.is_deleted = 0
        AND strain.date > toDate({outputWindowStart:String})
        AND strain.date <= toDate({endDate:String})
        ${clickHouseDateAccessWindowClause(ctx.accessWindow, "strain")}
      ORDER BY date ASC`,
        {
          userId: ctx.userId,
          timezone: ctx.timezone,
          endDate,
          outputWindowStart: windowStart,
          ...accessParams,
        },
        { priority: "dashboard" },
      ),
    ),
  ]);

  const climbingRepo = new ClimbingRepository(
    ctx.db,
    ctx.userId,
    ctx.timezone,
    ctx.accessWindow,
    climbingGradePreference,
  );

  const [
    { activities, weeklyVolume },
    cyclingAnalytics,
    gradeProgression,
    hangboardingSummary,
    volumeByGradeModels,
    sessionSummaryModels,
    progressiveOverloadModels,
  ] = await Promise.all([
    runTimed("activity_stats_and_weekly_volume", () =>
      trainingRepo.getActivityStatsAndWeeklyVolume(days),
    ),
    runTimed("cycling_analytics", () =>
      cyclingRepo.getActivities(ChartRange.fromDays(days), {
        activityLimit: 1,
        activityOffset: 0,
        variabilityLimit: 1,
        variabilityOffset: 0,
      }),
    ),
    runTimed("grade_progression", () => loadGradeProgression(climbingRepo)),
    // Start the multi-read summary in the first four slots so its sequential queries can overlap other work.
    runTimed("hangboarding_summary", () => hangboardingRepo.getSummary(days)),
    runTimed("volume_by_grade", () => climbingRepo.getVolumeByGrade(days, climbingFilters)),
    runTimed("session_summaries", () => climbingRepo.getSessionSummaries(days, climbingFilters)),
    runTimed("progressive_overload", () => strengthRepo.getProgressiveOverload(days)),
  ]);

  return {
    workloadRatio: computeWorkloadRatio(strainRows),
    activities,
    weeklyVolume,
    progressiveOverload: progressiveOverloadModels.map((model) => model.toDetail()),
    verticalAscent: cyclingAnalytics.verticalAscent,
    chartAvailability: {
      verticalAscent: makeTrainingChartAvailability({
        sourceLabel: "Cycling activity altitude sensor summaries",
        observedCount: cyclingAnalytics.verticalAscent.length,
        minimumCount: 1,
        messages: {
          available:
            "Vertical ascent data is available from cycling activity altitude sensor summaries.",
          insufficientData:
            "No vertical ascent data is available from cycling activity altitude sensor summaries. Record at least 1 cycling activity with altitude data to show this chart.",
        },
      }),
    },
    climbing: {
      gradeProgression,
      volumeByGrade: volumeByGradeModels.map((model) => model.toDetail()),
      sessionSummary: sessionSummaryModels.map((model) => model.toDetail()),
      hangboarding: hangboardingSummary,
    },
  };
}
