import { summaryDateContextSchema } from "@dofek/format/summary-date-context";
import { climbingFiltersSchema } from "@dofek/training/climbing-filters";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { AccessWindow } from "../billing/entitlement.ts";
import { dateWindowInput, endDateSchema } from "../lib/date-window.ts";
import { logger } from "../logger.ts";
import { activityChartReadTiming } from "../repositories/activity-chart-read-timing.ts";
import type { ActivitySensorStore } from "../repositories/activity-repository.ts";
import type { AnomalyCheckResult } from "../repositories/anomaly-detection-repository.ts";
import { ProcessingRepository } from "../repositories/processing-repository.ts";
import { baselineProcessingStatus } from "../services/baseline-progress.ts";
import { loadDashboardOverview } from "../services/dashboard-overview.ts";
import { HEALTH_STATUS_CACHE_KEY_VERSION } from "../services/health-status.ts";
import {
  loadMobileRecoveryTab,
  mobileRecoveryTabOutputSchema,
} from "../services/mobile-recovery-tab.ts";
import {
  loadMobileTrainingTab,
  loadMobileTrainingTabV2,
  mobileTrainingTabOutputSchema,
  mobileTrainingTabV2OutputSchema,
} from "../services/mobile-training-tab.ts";
import { CacheTTL, cachedProtectedQuery, router } from "../trpc.ts";
import { activeProcedure, type SensorQueryTiming } from "../trpc-timing.ts";

const MOBILE_TRAINING_CACHE_KEY_VERSION = "training-vertical-ascent-links-v9";
const MOBILE_TRAINING_V2_CACHE_KEY_VERSION = "training-combined-climbing-ascent-links-v3";
const MOBILE_DASHBOARD_CACHE_KEY_VERSION = "mobile-dashboard-observed-sleep-v2";
const MOBILE_DASHBOARD_V2_CACHE_KEY_VERSION = "mobile-dashboard-observed-sleep-v3";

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

function requireAccessWindow(
  accessWindow: AccessWindow | undefined,
  feature: string,
): AccessWindow {
  if (!accessWindow) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `${feature} requires resolved entitlement access window.`,
    });
  }
  return accessWindow;
}

const anomalyCheckOutputSchema = z.object({
  anomalies: z.array(
    z.object({
      date: z.string(),
      metric: z.string(),
      value: z.number(),
      baselineMean: z.number(),
      baselineStddev: z.number(),
      zScore: z.number(),
      severity: z.enum(["warning", "alert"]),
    }),
  ),
  checkedMetrics: z.array(z.string()),
}) satisfies z.ZodType<AnomalyCheckResult>;

const mobileDashboardSharedOutputSchema = z.object({
  summaryDateContext: summaryDateContextSchema,
  sleep: z
    .object({
      lastNight: z
        .object({
          date: z.string(),
          durationMinutes: z.number(),
          deepPct: z.number().nullable(),
          remPct: z.number().nullable(),
          lightPct: z.number().nullable(),
          awakePct: z.number().nullable(),
          stagingAvailable: z.boolean(),
        })
        .nullable(),
    })
    .nullable(),
  anomalies: anomalyCheckOutputSchema.nullable(),
  latestDate: z.string().nullable(),
});

export type MobileDashboardResult = z.infer<typeof mobileDashboardSharedOutputSchema>;
export type MobileDashboardV2Result = z.infer<typeof mobileDashboardSharedOutputSchema>;

export const mobileDashboardRouter = router({
  dashboard: cachedProtectedQuery({
    maxAge: CacheTTL.SHORT,
    keyVersion: MOBILE_DASHBOARD_CACHE_KEY_VERSION,
  })
    .input(z.object({ endDate: endDateSchema }))
    .output(mobileDashboardSharedOutputSchema)
    .query(async ({ ctx, input }): Promise<MobileDashboardResult> => {
      const { endDate } = input;
      const sensorStore = requireSensorStore(ctx.sensorStore, "mobileDashboard.dashboard");
      const accessWindow = ctx.accessWindow ?? { kind: "full" as const };
      const dashboardStart = performance.now();
      const result = await loadDashboardOverview({
        accessWindow,
        endDate,
        sensorStore,
        timezone: ctx.timezone ?? "UTC",
        userId: ctx.userId,
      });
      logger.info(
        `[mobile-dashboard] dashboard timings total=${Math.round(performance.now() - dashboardStart)}ms`,
      );
      return result;
    }),

  dashboardV2: cachedProtectedQuery({
    maxAge: CacheTTL.SHORT,
    keyVersion: MOBILE_DASHBOARD_V2_CACHE_KEY_VERSION,
  })
    .input(z.object({ endDate: endDateSchema }))
    .output(mobileDashboardSharedOutputSchema)
    .query(async ({ ctx, input }): Promise<MobileDashboardV2Result> => {
      const { endDate } = input;
      const sensorStore = requireSensorStore(ctx.sensorStore, "mobileDashboard.dashboardV2");
      const accessWindow = ctx.accessWindow ?? { kind: "full" as const };
      const dashboardStart = performance.now();
      const queryTiming: SensorQueryTiming = {};
      const procedure = activeProcedure.getStore();
      if (procedure) procedure.dashboardV2Read = queryTiming;
      const result = await activityChartReadTiming.run({ queryTiming }, () =>
        loadDashboardOverview({
          accessWindow,
          endDate,
          sensorStore,
          timezone: ctx.timezone ?? "UTC",
          userId: ctx.userId,
        }),
      );
      logger.info(
        `[mobile-dashboard] dashboardV2 timings total=${Math.round(performance.now() - dashboardStart)}ms`,
      );
      return result;
    }),

  recovery: cachedProtectedQuery({
    maxAge: CacheTTL.MEDIUM,
    keyVersion: `${HEALTH_STATUS_CACHE_KEY_VERSION}:resting-heart-rate-trend-v1`,
  })
    .input(dateWindowInput)
    .output(mobileRecoveryTabOutputSchema)
    .query(async ({ ctx, input }) => {
      const sensorStore = requireSensorStore(ctx.sensorStore, "mobileDashboard.recovery");
      const tabStart = performance.now();
      const result = await loadMobileRecoveryTab(
        {
          db: ctx.db,
          userId: ctx.userId,
          timezone: ctx.timezone ?? "UTC",
          accessWindow: requireAccessWindow(ctx.accessWindow, "mobileDashboard.recovery"),
          sensorStore,
          loadProcessingStatus: async () => {
            const processingSnapshot = await new ProcessingRepository(ctx.db, ctx.userId).status({
              datasets: ["recovery"],
            });
            return baselineProcessingStatus(processingSnapshot, "recovery");
          },
        },
        input.days,
        input.endDate,
      );
      logger.info(
        `[mobile-dashboard] recovery timings userId=${ctx.userId} endDate=${input.endDate} days=${input.days} total=${Math.round(performance.now() - tabStart)}ms`,
      );
      return result;
    }),

  training: cachedProtectedQuery({
    maxAge: CacheTTL.MEDIUM,
    keyVersion: MOBILE_TRAINING_CACHE_KEY_VERSION,
  })
    .input(dateWindowInput.extend({ climbingFilters: climbingFiltersSchema.optional() }))
    .output(mobileTrainingTabOutputSchema)
    .query(async ({ ctx, input }) => {
      const sensorStore = requireSensorStore(ctx.sensorStore, "mobileDashboard.training");
      const tabStart = performance.now();
      const result = await loadMobileTrainingTab(
        {
          db: ctx.db,
          userId: ctx.userId,
          timezone: ctx.timezone ?? "UTC",
          accessWindow: requireAccessWindow(ctx.accessWindow, "mobileDashboard.training"),
          sensorStore,
        },
        input.days,
        input.endDate,
        input.climbingFilters,
      );
      logger.info(
        `[mobile-dashboard] training timings userId=${ctx.userId} endDate=${input.endDate} days=${input.days} total=${Math.round(performance.now() - tabStart)}ms`,
      );
      return result;
    }),
  trainingV2: cachedProtectedQuery({
    maxAge: CacheTTL.MEDIUM,
    keyVersion: MOBILE_TRAINING_V2_CACHE_KEY_VERSION,
  })
    .input(dateWindowInput.extend({ climbingFilters: climbingFiltersSchema.optional() }))
    .output(mobileTrainingTabV2OutputSchema)
    .query(async ({ ctx, input }) => {
      const sensorStore = requireSensorStore(ctx.sensorStore, "mobileDashboard.trainingV2");
      return loadMobileTrainingTabV2(
        {
          db: ctx.db,
          userId: ctx.userId,
          timezone: ctx.timezone ?? "UTC",
          accessWindow: requireAccessWindow(ctx.accessWindow, "mobileDashboard.trainingV2"),
          sensorStore,
        },
        input.days,
        input.endDate,
        input.climbingFilters,
      );
    }),
});
