import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { baselineRelativeMetricSchema } from "../contracts/baseline-relative-metrics.ts";
import { HEALTH_METRIC_EVIDENCE_WINDOW_DAYS } from "../contracts/mobile-dashboard-contracts.ts";
import { selectedChartCustomRangeQuery, selectedChartDateRangeQuery } from "../lib/chart-range.ts";
import {
  dateWindowStartString,
  selectedChartDateRangeInput,
  selectedDateRangeInput,
} from "../lib/date-window.ts";
import { activityChartReadTiming } from "../repositories/activity-chart-read-timing.ts";
import type { ActivitySensorStore } from "../repositories/activity-repository.ts";
import {
  DailyMetricsRecordedRepository,
  recordedDailyMetricSchema,
} from "../repositories/daily-metrics-recorded-repository.ts";
import {
  DailyMetricsRepository,
  HRV_BASELINE_WARMUP_DAYS,
  trendsRowSchema,
} from "../repositories/daily-metrics-repository.ts";
import { ProcessingRepository } from "../repositories/processing-repository.ts";
import {
  latestRecoveryBaselineMetrics,
  RecoveryBaselineRepository,
} from "../repositories/recovery-baseline-repository.ts";
import { fetchRestingHeartRateValuesCte } from "../repositories/resting-heart-rate-query.ts";
import { baselineProcessingStatus } from "../services/baseline-progress.ts";
import {
  buildDailyMetricHealthStatuses,
  buildRestingHeartRateTrendLabel,
  buildSleepDurationHealthStatus,
  HEALTH_STATUS_CACHE_KEY_VERSION,
  healthStatusMetricSchema,
} from "../services/health-status.ts";
import { getSleepDurationReading } from "../services/sleep-duration-status.ts";
import { CacheTTL, cachedProtectedQuery, router } from "../trpc.ts";
import { activeProcedure, type ProcedureTiming, type SensorQueryTiming } from "../trpc-timing.ts";

export type { HrvBaselineRow } from "../repositories/daily-metrics-repository.ts";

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

type DailyMetricsTrendsStage = Exclude<
  keyof NonNullable<ProcedureTiming["dailyMetricsTrends"]>,
  "dispatchOffsetMs" | "sleepDurationRead" | "trendsPostgresRead"
>;

export const dailyMetricsRouter = router({
  list: selectedChartDateRangeQuery(
    "dailyMetrics.list",
    CacheTTL.MEDIUM,
    async ({ ctx, input, range }) => {
      const repo = new DailyMetricsRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        requireSensorStore(ctx.sensorStore, "dailyMetrics.list"),
        ctx.accessWindow,
      );
      return repo.list(range.days, input.endDate);
    },
  ),

  /** Date-only recorded observations (weight, resting heart rate, reported sleep duration). */
  recorded: cachedProtectedQuery({ maxAge: CacheTTL.MEDIUM })
    .input(selectedDateRangeInput(30).extend({ group: z.enum(["body", "sleep"]) }))
    .output(z.array(recordedDailyMetricSchema))
    .query(({ ctx, input }) =>
      new DailyMetricsRecordedRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
      ).listRecorded(input.group, input.days, input.endDate),
    ),

  latest: cachedProtectedQuery({ maxAge: CacheTTL.SHORT }).query(async ({ ctx }) => {
    const repo = new DailyMetricsRepository(
      ctx.db,
      ctx.userId,
      ctx.timezone,
      requireSensorStore(ctx.sensorStore, "dailyMetrics.latest"),
      ctx.accessWindow,
    );
    return repo.getLatest();
  }),

  hrvBaseline: selectedChartDateRangeQuery(
    "dailyMetrics.hrvBaseline",
    CacheTTL.MEDIUM,
    async ({ ctx, input, range }) => {
      const repo = new DailyMetricsRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        requireSensorStore(ctx.sensorStore, "dailyMetrics.hrvBaseline"),
        ctx.accessWindow,
      );
      const restingHeartRateCte = await fetchRestingHeartRateValuesCte({
        sensorStore: requireSensorStore(ctx.sensorStore, "dailyMetrics.hrvBaseline"),
        userId: ctx.userId,
        timezone: ctx.timezone,
        endDate: input.endDate,
        days: range.withWarmupDays(HRV_BASELINE_WARMUP_DAYS).days,
      });
      return repo.getHrvBaseline(range.days, input.endDate, restingHeartRateCte);
    },
  ),

  trends: selectedChartCustomRangeQuery(
    "dailyMetrics.trends",
    CacheTTL.MEDIUM,
    selectedChartDateRangeInput("dailyMetrics.trends").extend({
      includeSleepDuration: z.boolean().optional(),
    }),
    async ({ ctx, input, range }) => {
      const repo = new DailyMetricsRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        requireSensorStore(ctx.sensorStore, "dailyMetrics.trends"),
        ctx.accessWindow,
      );
      const sensorStore = requireSensorStore(ctx.sensorStore, "dailyMetrics.trends");
      const baselineRepository = new RecoveryBaselineRepository(
        ctx.userId,
        sensorStore,
        ctx.accessWindow,
      );
      const processingRepository = new ProcessingRepository(ctx.db, ctx.userId);
      const includeSleepDuration = input.includeSleepDuration === true;
      const procedureTiming = activeProcedure.getStore();
      let trendsTiming: ProcedureTiming["dailyMetricsTrends"];
      if (procedureTiming?.path === "dailyMetrics.trends") {
        trendsTiming = { dispatchOffsetMs: Date.now() - procedureTiming.startedAt };
        procedureTiming.dailyMetricsTrends = trendsTiming;
      }
      const measure = async <T>(
        field: DailyMetricsTrendsStage,
        read: () => Promise<T>,
      ): Promise<T> => {
        if (!trendsTiming) return read();
        const startedAt = performance.now();
        try {
          return await read();
        } finally {
          trendsTiming[field] = Math.round(performance.now() - startedAt);
        }
      };
      const restingHeartRateCte = measure("restingHeartRateMs", () =>
        fetchRestingHeartRateValuesCte({
          sensorStore,
          userId: ctx.userId,
          timezone: ctx.timezone,
          endDate: input.endDate,
          days: range.days,
        }),
      );
      const [baselineRelative, processingSnapshot, sleepDuration, trends] = await Promise.all([
        measure("baselineMs", () =>
          range.days === null
            ? baselineRepository.latestMetrics(input.endDate, { priority: "dashboard" })
            : baselineRepository
                .listRange(
                  dateWindowStartString(input.endDate, Math.max(0, range.days - 1)),
                  input.endDate,
                  { priority: "dashboard" },
                )
                .then(latestRecoveryBaselineMetrics),
        ),
        measure("processingStatusMs", () =>
          processingRepository.status({
            datasets: includeSleepDuration ? ["recovery", "sleep"] : ["recovery"],
          }),
        ),
        includeSleepDuration
          ? measure("sleepDurationMs", () => {
              const read = () =>
                getSleepDurationReading({
                  sensorStore,
                  userId: ctx.userId,
                  timezone: ctx.timezone,
                  accessWindow: ctx.accessWindow,
                  endDate: input.endDate,
                });
              if (!trendsTiming) return read();
              const queryTiming: SensorQueryTiming = {};
              trendsTiming.sleepDurationRead = queryTiming;
              return activityChartReadTiming.run({ queryTiming }, read);
            })
          : Promise.resolve(null),
        measure("trendsMs", () =>
          repo.getTrends(
            range.days,
            input.endDate,
            restingHeartRateCte,
            (sourceMs, queryMs, read) => {
              if (!trendsTiming) return;
              trendsTiming.trendsSourceMs = sourceMs;
              trendsTiming.trendsQueryMs = queryMs;
              trendsTiming.trendsPostgresRead = read;
            },
          ),
        ),
      ]);
      if (!trends) return null;

      const processingStatus = baselineProcessingStatus(processingSnapshot, "recovery");
      const healthStatus = buildDailyMetricHealthStatuses(
        trends,
        baselineRelative,
        processingStatus,
        Math.max(
          range.days ?? HEALTH_METRIC_EVIDENCE_WINDOW_DAYS,
          HEALTH_METRIC_EVIDENCE_WINDOW_DAYS,
        ),
      );
      const healthStatusWithSleep = sleepDuration
        ? [
            ...healthStatus,
            buildSleepDurationHealthStatus({
              value: sleepDuration.value,
              baseline: sleepDuration.baseline,
              sampleDeviation: sleepDuration.sampleDeviation,
              observedDays: sleepDuration.observedDays,
              processingStatus: baselineProcessingStatus(processingSnapshot, "sleep"),
              provenance: sleepDuration.provenance,
            }),
          ]
        : healthStatus;
      const restingHeartRateStatus = healthStatus.find(
        (metric) => metric.metric === "resting_heart_rate",
      );
      if (!restingHeartRateStatus) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            "Daily metric health status omitted resting heart rate. Refresh the dashboard and try again.",
        });
      }

      const { metric_evidence: _metricEvidence, ...publicTrends } = trends;
      return {
        ...publicTrends,
        restingHeartRateTrendLabel: buildRestingHeartRateTrendLabel({
          latest: trends.latest_resting_hr,
          average: trends.avg_resting_hr,
          baselineProgress: restingHeartRateStatus.baselineProgress,
        }),
        baselineRelative,
        healthStatus: healthStatusWithSleep,
      };
    },
    trendsRowSchema
      .omit({ metric_evidence: true })
      .extend({
        baselineRelative: z.array(baselineRelativeMetricSchema),
        healthStatus: z.array(healthStatusMetricSchema),
        restingHeartRateTrendLabel: z.string(),
      })
      .nullable(),
    {
      keyVersion: HEALTH_STATUS_CACHE_KEY_VERSION,
      scopeByAccessWindow: true,
      validateCachedOutput: true,
    },
  ),
});
