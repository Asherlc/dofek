import { activityHardwareSchema } from "@dofek/providers/activity-hardware";
import { isCyclingActivity } from "@dofek/training/training";
import { TRPCError } from "@trpc/server";
import { createActivityImageUrl, readActivityImageObject } from "dofek/activity-images/storage";
import { withAccountErasureUserWriteFence } from "dofek/db/account-erasure";
import { isRelationMissingError } from "dofek/db/dedup";
import {
  enqueueActivityDeleteAnalyticsRefresh,
  enqueueActivityRecomputeAnalyticsRefresh,
  enqueueActivityRestoreAnalyticsRefresh,
  getActivityDeleteAnalyticsQueue,
} from "dofek/jobs/queues";
import { queryCache } from "dofek/lib/cache";
import { getProvider } from "dofek/providers/registry";
import { z } from "zod";
import {
  activityHeartRateContextSchema,
  activityMetricSourceSelectionSchema,
  activityMetricSourcesSchema,
  activityPowerWorkSchema,
  activityPowerZonesSchema,
} from "../contracts/activity-metric-sources.ts";
import type { CyclingThresholdEvidence } from "../contracts/cycling-threshold.ts";
import { selectedChartCustomRangeQuery, selectedChartRangeSchema } from "../lib/chart-range.ts";
import { endDateSchema } from "../lib/date-window.ts";
import { logger } from "../logger.ts";
import { Activity, type ActivityDetail } from "../models/activity.ts";
import { getActivityHeartRateContext } from "../repositories/activity-heart-rate-context.ts";
import {
  activityImagesOutputSchema,
  getOwnedActivityImages,
  listActivityImages,
} from "../repositories/activity-images-repository.ts";
import { getActivityPowerWork } from "../repositories/activity-power-work.ts";
import {
  type ActivityMergeStage,
  ActivityRepository,
} from "../repositories/activity-repository.ts";
import { getActivityRoute } from "../repositories/activity-route-repository.ts";
import { ClimbingActivityLogEntryRepository } from "../repositories/climbing-activity-log-entry-repository.ts";
import {
  CyclingThresholdRepository,
  cyclingThresholdEvidenceFromMetrics,
} from "../repositories/cycling-threshold-repository.ts";
import { HangboardingRepository } from "../repositories/hangboarding-repository.ts";
import { StrengthRepository } from "../repositories/strength-repository.ts";
import { CacheTTL, cachedProtectedQuery, protectedProcedure, router } from "../trpc.ts";
import { measurePowerZonePhase } from "../trpc-timing.ts";
import { ensureProvidersRegistered } from "./sync-helpers.ts";

type MergeTimingStage = ActivityMergeStage | "transactionEntryMs" | "fenceMs" | "completionMs";

const MAX_BULK_DELETE_ACTIVITY_IDS = 500;

async function invalidateActivityListCaches(userId: string): Promise<void> {
  await Promise.allSettled([
    queryCache.invalidateByPrefix(`${userId}:activity.`),
    queryCache.invalidateByPrefix(`${userId}:calendar.`),
    queryCache.invalidateByPrefix(`${userId}:climbing.locationMap:`),
  ]);
}

async function scheduleActivityAnalyticsRefresh(
  userId: string,
  memberActivityIds: string[],
): Promise<void> {
  try {
    await enqueueActivityDeleteAnalyticsRefresh(userId, memberActivityIds);
  } catch (error) {
    const { captureException } = await import("@sentry/node");
    captureException(error, {
      tags: { phase: "activity-delete-analytics-enqueue" },
      extra: { userId, activityCount: memberActivityIds.length },
    });
  }
}

async function scheduleActivityRestoreAnalyticsRefresh(
  userId: string,
  activityIds: string[],
): Promise<string | null> {
  try {
    return await enqueueActivityRestoreAnalyticsRefresh(userId, activityIds);
  } catch (error) {
    const { captureException } = await import("@sentry/node");
    captureException(error, {
      tags: { phase: "activity-restore-analytics-enqueue" },
      extra: { userId, activityCount: activityIds.length },
    });
    return null;
  }
}

async function scheduleActivityMergeAnalyticsRefresh(
  userId: string,
  activityIds: string[],
): Promise<string | null> {
  let followUpTimedOut = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      followUpTimedOut = true;
      reject(new Error("Activity merge analytics refresh scheduling timed out after 5000ms"));
    }, 5_000);
  });
  try {
    try {
      return await Promise.race([
        (async () => {
          await invalidateActivityListCaches(userId);
          if (followUpTimedOut) return null;
          return enqueueActivityRecomputeAnalyticsRefresh(userId, activityIds);
        })(),
        timeout,
      ]);
    } finally {
      clearTimeout(timeoutId);
    }
  } catch (error) {
    const { captureException } = await import("@sentry/node");
    captureException(error, {
      tags: { phase: "activity-merge-analytics-enqueue" },
      extra: { userId, activityCount: activityIds.length },
    });
    return null;
  }
}

const activityMergePreviewSchema = z.object({
  originalGroupId: z.guid(),
  originalActivityId: z.guid(),
  sourceName: z.string(),
  activityType: z.string(),
});

const activityAnalyticsJobStatusSchema = z.object({
  status: z.enum(["pending", "completed", "failed"]),
  error: z.string().nullable(),
});

async function getActivityAnalyticsJobStatus(
  userId: string,
  jobId: string,
  type: "activity-restore-analytics-refresh" | "activity-recompute-analytics-refresh",
  messages: { unavailable: string; failed: string },
): Promise<z.infer<typeof activityAnalyticsJobStatusSchema>> {
  const job = await getActivityDeleteAnalyticsQueue().getJob(jobId);
  if (!job || job.data.userId !== userId || job.data.type !== type) {
    throw new TRPCError({ code: "NOT_FOUND", message: messages.unavailable });
  }
  const state = await job.getState();
  if (state === "unknown") {
    throw new TRPCError({ code: "NOT_FOUND", message: messages.unavailable });
  }
  return {
    status: state === "completed" || state === "failed" ? state : "pending",
    error: state === "failed" ? messages.failed : null,
  };
}

export interface StrengthExerciseDetail {
  activityId: string;
  exerciseIndex: number;
  exerciseName: string;
  equipment: string | null;
  muscleGroups: string[] | null;
  exerciseType: string | null;
  sets: import("../repositories/strength-repository.ts").SetDetail[];
}

export interface StreamPoint {
  recordedAt: string;
  heartRate: number | null;
  power: number | null;
  speed: number | null;
  cadence: number | null;
  altitude: number | null;
  lat: number | null;
  lng: number | null;
  skinTemperature?: number | null;
  skinTemperatureRecordedAt?: string | null;
}

export type ActivityHrZones = import("@dofek/zones/zones").ActivityHrZone[];

export interface ActivityPowerZonesResult {
  activityDate: string;
  zones: import("@dofek/zones/zones").ActivityPowerZone[];
  ftp: number | null;
  trainingStressScore: number | null;
  thresholdEvidence: CyclingThresholdEvidence;
}

export const activityRouter = router({
  images: protectedProcedure
    .input(z.object({ id: z.guid() }))
    .output(activityImagesOutputSchema)
    .query(async ({ ctx, input }) => {
      const repository = new ActivityRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
        undefined,
        ctx.sensorWindowRequests,
      );
      return getOwnedActivityImages(input.id, {
        members: (id) => repository.getActivityMemberIds(id),
        read: (ids) => listActivityImages(ctx.db, { userId: ctx.userId, memberActivityIds: ids }),
        sign: createActivityImageUrl,
        readImage: readActivityImageObject,
      });
    }),
  list: selectedChartCustomRangeQuery(
    "activity.list",
    CacheTTL.MEDIUM,
    z.strictObject({
      days: selectedChartRangeSchema("activity.list"),
      endDate: endDateSchema,
      limit: z.number().min(1).max(100).default(20),
      offset: z.number().min(0).default(0),
      activityTypes: z.array(z.string()).optional(),
    }),
    async ({ ctx, input }) => {
      const repo = new ActivityRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
        ctx.sensorStore,
      );
      try {
        return await repo.list(input);
      } catch (error) {
        if (isRelationMissingError(error)) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Activity data is unavailable because the activity view is missing. Run migrations and retry.",
          });
        }
        throw error;
      }
    },
    undefined,
    { keyVersion: "activity-list-maplibre-v5" },
  ),

  byId: cachedProtectedQuery({
    maxAge: CacheTTL.MEDIUM,
    keyVersion: "activity-maplibre-v8",
  })
    .input(z.object({ id: z.guid() }))
    .query(async ({ ctx, input }): Promise<ActivityDetail> => {
      const repo = new ActivityRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
        ctx.sensorStore,
      );
      const row = await repo.findById(input.id);

      if (!row) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Activity not found" });
      }

      await ensureProvidersRegistered();
      const sessions = await new ClimbingActivityLogEntryRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
      ).getActivityLogSessions([row.id]);
      return new Activity(row, getProvider).toDetail(sessions.get(row.id) ?? []);
    }),

  hangboardDetails: cachedProtectedQuery({ maxAge: CacheTTL.MEDIUM })
    .input(z.object({ id: z.guid() }))
    .query(async ({ ctx, input }) => {
      const repository = new HangboardingRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.sensorStore,
        ctx.accessWindow,
      );
      const detail = await repository.getDetail(input.id);
      if (!detail) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Hangboarding details not found",
        });
      }
      return detail;
    }),

  stream: cachedProtectedQuery({ maxAge: CacheTTL.MEDIUM })
    .input(
      z.object({
        id: z.guid(),
        maxPoints: z.number().int().min(10).max(10000).default(500),
        sources: activityMetricSourceSelectionSchema.optional(),
      }),
    )
    .query(async ({ ctx, input }): Promise<StreamPoint[]> => {
      if (!ctx.sensorStore) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "ClickHouse activity analytics store is required for activity streams. Set CLICKHOUSE_URL and retry.",
        });
      }
      const repo = new ActivityRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
        ctx.sensorStore,
        ctx.sensorWindowRequests,
      );
      const points = await repo.getStream(input.id, input.maxPoints, input.sources);
      return points.map((point) => point.toDetail());
    }),

  heartRateContext: cachedProtectedQuery({ maxAge: CacheTTL.MEDIUM })
    .input(
      z.object({
        id: z.guid(),
        maxPoints: z.number().int().min(10).max(10000).default(500),
        heartRateSourceId: z.string().min(1).max(4096).optional(),
      }),
    )
    .output(activityHeartRateContextSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.sensorStore) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "ClickHouse activity analytics store is required for heart-rate context. Set CLICKHOUSE_URL and retry.",
        });
      }
      const repo = new ActivityRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
        ctx.sensorStore,
        ctx.sensorWindowRequests,
      );
      const window = await repo.findSensorWindow(input.id);
      if (!window) throw new TRPCError({ code: "NOT_FOUND", message: "Activity not found" });
      const sourceId =
        input.heartRateSourceId ??
        (await repo.getMetricSources(input.id)).find((metric) => metric.key === "heartRate")
          ?.defaultSourceId;
      return getActivityHeartRateContext(ctx.sensorStore, window, input.maxPoints, sourceId);
    }),

  route: protectedProcedure
    .input(
      z.object({
        id: z.guid(),
        maxPoints: z.number().int().min(10).max(10000).default(500),
      }),
    )
    .query(async ({ ctx, input }) => {
      if (!ctx.sensorStore) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "ClickHouse activity analytics store is required for activity routes. Set CLICKHOUSE_URL and retry.",
        });
      }
      const repo = new ActivityRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
        ctx.sensorStore,
        ctx.sensorWindowRequests,
      );
      const window = await repo.findSensorWindow(input.id);
      if (!window) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Activity not found" });
      }
      return getActivityRoute(ctx.sensorStore, window, input.maxPoints);
    }),

  hardware: cachedProtectedQuery({ maxAge: CacheTTL.MEDIUM })
    .input(z.object({ id: z.guid() }))
    .output(activityHardwareSchema)
    .query(({ ctx, input }) =>
      new ActivityRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
        ctx.sensorStore,
        ctx.sensorWindowRequests,
      ).getHardware(input.id),
    ),

  metricSources: cachedProtectedQuery({
    maxAge: CacheTTL.MEDIUM,
    keyVersion: "source-inheritance-v6",
  })
    .input(
      z.object({ id: z.guid(), responseVersion: z.union([z.literal(1), z.literal(2)]).default(1) }),
    )
    .output(activityMetricSourcesSchema)
    .query(({ ctx, input }) =>
      new ActivityRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
        ctx.sensorStore,
        ctx.sensorWindowRequests,
      ).getMetricSources(input.id, input.responseVersion),
    ),

  hrZones: cachedProtectedQuery({ maxAge: CacheTTL.MEDIUM })
    .input(z.object({ id: z.guid(), heartRateSourceId: z.string().min(1).max(4096).optional() }))
    .query(async ({ ctx, input }): Promise<ActivityHrZones> => {
      if (!ctx.sensorStore) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "ClickHouse activity analytics store is required for heart-rate zones. Set CLICKHOUSE_URL and retry.",
        });
      }
      const repo = new ActivityRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
        ctx.sensorStore,
        ctx.sensorWindowRequests,
      );
      return repo.getHrZones(input.id, input.heartRateSourceId);
    }),

  powerZones: cachedProtectedQuery({ maxAge: CacheTTL.MEDIUM, keyVersion: "manual-ftp-zones-v3" })
    .input(z.object({ id: z.guid(), powerSourceId: z.string().min(1).max(4096).optional() }))
    .output(activityPowerZonesSchema)
    .query(async ({ ctx, input }): Promise<ActivityPowerZonesResult | null> => {
      const activityRepo = new ActivityRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
        ctx.sensorStore,
        ctx.sensorWindowRequests,
      );
      const activity = await measurePowerZonePhase("activityLookupMs", () =>
        activityRepo.findById(input.id),
      );
      if (!activity) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Activity not found" });
      }
      if (!isCyclingActivity(activity.canonical_type)) return null;
      if (activity.avg_power == null && activity.max_power == null) return null;
      if (!ctx.sensorStore) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "ClickHouse activity analytics store is required for power analysis. Set CLICKHOUSE_URL and retry.",
        });
      }

      const thresholds = new CyclingThresholdRepository(
        ctx.db,
        ctx.sensorStore,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
      );
      const metrics = (await thresholds.getForActivities([activity.id])).get(activity.id) ?? null;
      const thresholdEvidence = cyclingThresholdEvidenceFromMetrics(metrics);
      const ftp = thresholdEvidence.value;
      const zones =
        ftp === null ? [] : await activityRepo.getPowerZones(activity.id, ftp, input.powerSourceId);
      return {
        activityDate: metrics?.activity_date ?? activity.displayed_date,
        zones,
        ftp,
        trainingStressScore: metrics?.power_tss ?? null,
        thresholdEvidence,
      };
    }),

  powerWork: cachedProtectedQuery({ maxAge: CacheTTL.MEDIUM })
    .input(z.object({ id: z.guid(), powerSourceId: z.string().min(1).max(4096).optional() }))
    .output(activityPowerWorkSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.sensorStore) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "ClickHouse activity analytics store is required for energy output. Set CLICKHOUSE_URL and retry.",
        });
      }
      const repository = new ActivityRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
        ctx.sensorStore,
        ctx.sensorWindowRequests,
      );
      const activity = await repository.findById(input.id);
      if (!activity) throw new TRPCError({ code: "NOT_FOUND", message: "Activity not found" });
      if (!isCyclingActivity(activity.canonical_type)) {
        return { workKilojoules: null, coverage: { coveredSeconds: 0, coveragePct: 0 } };
      }
      const window = await repository.findSensorWindow(activity.id);
      if (!window) throw new TRPCError({ code: "NOT_FOUND", message: "Activity not found" });
      return getActivityPowerWork(ctx.sensorStore, window, input.powerSourceId);
    }),

  strengthExercises: cachedProtectedQuery({ maxAge: CacheTTL.MEDIUM })
    .input(z.object({ id: z.guid() }))
    .query(async ({ ctx, input }): Promise<StrengthExerciseDetail[]> => {
      const activityRepo = new ActivityRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
        ctx.sensorStore,
      );
      const activity = await activityRepo.findById(input.id);
      if (!activity) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Activity not found" });
      }
      const repo = new StrengthRepository(ctx.db, ctx.userId, ctx.timezone);
      const exercises = await repo.getExercisesForActivity(activity.id);
      return exercises.map((exercise) => exercise.toDetail());
    }),

  recompute: protectedProcedure
    .input(z.object({ id: z.guid() }))
    .mutation(async ({ ctx, input }) => {
      try {
        const memberActivityIds = await withAccountErasureUserWriteFence(
          ctx.db,
          ctx.userId,
          async (transaction) => {
            const repo = new ActivityRepository(
              transaction,
              ctx.userId,
              ctx.timezone,
              ctx.accessWindow,
            );
            const memberActivityIds = await repo.getActivityMemberIds(input.id);
            if (!memberActivityIds) {
              throw new TRPCError({ code: "NOT_FOUND", message: "Activity not found" });
            }
            return memberActivityIds;
          },
        );
        const analyticsJobId = await enqueueActivityRecomputeAnalyticsRefresh(
          ctx.userId,
          memberActivityIds,
        );
        await invalidateActivityListCaches(ctx.userId);
        return { success: true, analyticsJobId };
      } catch (error) {
        if (error instanceof TRPCError) {
          throw error;
        }
        if (isRelationMissingError(error)) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Activity data is unavailable because the activity view is missing. Run migrations and retry.",
          });
        }
        throw error;
      }
    }),

  delete: protectedProcedure.input(z.object({ id: z.guid() })).mutation(async ({ ctx, input }) => {
    try {
      const memberActivityIds = await withAccountErasureUserWriteFence(
        ctx.db,
        ctx.userId,
        async (transaction) => {
          const repo = new ActivityRepository(
            transaction,
            ctx.userId,
            ctx.timezone,
            ctx.accessWindow,
          );
          const { memberActivityIds } = await repo.bulkDelete([input.id]);
          return memberActivityIds;
        },
      );
      await invalidateActivityListCaches(ctx.userId);
      await scheduleActivityAnalyticsRefresh(ctx.userId, memberActivityIds);
      return { success: true };
    } catch (error) {
      if (isRelationMissingError(error)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "Activity data is unavailable because the activity view is missing. Run migrations and retry.",
        });
      }
      throw error;
    }
  }),

  bulkDelete: protectedProcedure
    .input(z.object({ ids: z.array(z.guid()).min(1).max(MAX_BULK_DELETE_ACTIVITY_IDS) }))
    .mutation(async ({ ctx, input }) => {
      try {
        const deletion = await withAccountErasureUserWriteFence(
          ctx.db,
          ctx.userId,
          async (transaction) => {
            const repo = new ActivityRepository(
              transaction,
              ctx.userId,
              ctx.timezone,
              ctx.accessWindow,
            );
            return repo.bulkDelete(input.ids);
          },
        );
        await invalidateActivityListCaches(ctx.userId);
        await scheduleActivityAnalyticsRefresh(ctx.userId, deletion.memberActivityIds);
        return { success: true, deletedCount: deletion.deletedCount };
      } catch (error) {
        if (isRelationMissingError(error)) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Activity data is unavailable because the activity view is missing. Run migrations and retry.",
          });
        }
        throw error;
      }
    }),

  mergePreview: protectedProcedure
    .input(
      z.object({
        ids: z
          .array(z.guid().transform((id) => id.toLowerCase()))
          .min(2)
          .max(MAX_BULK_DELETE_ACTIVITY_IDS)
          .refine((ids) => new Set(ids).size === ids.length, "Activity IDs must be unique"),
      }),
    )
    .output(activityMergePreviewSchema.nullable())
    .query(async ({ ctx, input }) => {
      try {
        const repo = new ActivityRepository(ctx.db, ctx.userId, ctx.timezone, ctx.accessWindow);
        return await repo.findMergePreview(input.ids);
      } catch (error) {
        if (isRelationMissingError(error)) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Activity data is unavailable because the activity view is missing. Run migrations and retry.",
          });
        }
        throw error;
      }
    }),

  merge: protectedProcedure
    .input(
      z.object({
        ids: z
          .array(z.guid().transform((id) => id.toLowerCase()))
          .min(2)
          .max(MAX_BULK_DELETE_ACTIVITY_IDS)
          .refine((ids) => new Set(ids).size === ids.length, "Activity IDs must be unique"),
        originalActivityId: z.guid().optional(),
      }),
    )
    .output(
      z.object({
        success: z.literal(true),
        groupId: z.guid(),
        analyticsJobId: z.string().nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        const transactionStart = performance.now();
        let lastStageAt = transactionStart;
        const stageDurations: Partial<Record<MergeTimingStage, number>> = {};
        const mark = (stage: MergeTimingStage) => {
          const now = performance.now();
          stageDurations[stage] = Math.round(now - lastStageAt);
          lastStageAt = now;
        };
        const merged = await withAccountErasureUserWriteFence(
          ctx.db,
          ctx.userId,
          async (transaction) => {
            mark("fenceMs");
            const repo = new ActivityRepository(
              transaction,
              ctx.userId,
              ctx.timezone,
              ctx.accessWindow,
            );
            return repo.mergeActivities(input.ids, input.originalActivityId, mark);
          },
          () => mark("transactionEntryMs"),
        );
        mark("completionMs");
        const transactionMs = Math.round(lastStageAt - transactionStart);
        const refreshSchedulingStart = performance.now();
        const analyticsJobId = await scheduleActivityMergeAnalyticsRefresh(ctx.userId, [
          ...new Set([...merged.memberActivityIds, ...merged.affectedGroupIds]),
        ]);
        const refreshSchedulingMs = Math.round(performance.now() - refreshSchedulingStart);
        logger.info("activity.merge.timing", {
          ...stageDurations,
          transactionMs,
          refreshSchedulingMs,
        });
        return { success: true, groupId: merged.groupId, analyticsJobId };
      } catch (error) {
        if (isRelationMissingError(error)) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Activity data is unavailable because the activity view is missing. Run migrations and retry.",
          });
        }
        throw error;
      }
    }),

  restoreProviderAbsent: protectedProcedure
    .input(z.object({ ids: z.array(z.guid()).min(1).max(MAX_BULK_DELETE_ACTIVITY_IDS) }))
    .output(
      z.object({
        success: z.boolean(),
        restoredCount: z.number(),
        analyticsJobId: z.string().nullable(),
        analyticsError: z.string().nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        const restoration = await withAccountErasureUserWriteFence(
          ctx.db,
          ctx.userId,
          async (transaction) => {
            const repo = new ActivityRepository(
              transaction,
              ctx.userId,
              ctx.timezone,
              ctx.accessWindow,
            );
            return repo.restoreProviderAbsent(input.ids);
          },
        );
        await invalidateActivityListCaches(ctx.userId);
        const analyticsJobId = await scheduleActivityRestoreAnalyticsRefresh(
          ctx.userId,
          restoration.memberActivityIds,
        );
        return {
          success: true,
          restoredCount: restoration.restoredCount,
          analyticsJobId,
          analyticsError:
            restoration.restoredCount > 0 && !analyticsJobId
              ? "Activity restored, but refreshing charts could not start. Use Recompute to retry."
              : null,
        };
      } catch (error) {
        if (isRelationMissingError(error)) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Activity data is unavailable because the activity view is missing. Run migrations and retry.",
          });
        }
        throw error;
      }
    }),
  restoreStatus: protectedProcedure
    .input(z.object({ jobId: z.string().min(1).max(200) }))
    .output(activityAnalyticsJobStatusSchema)
    .query(({ ctx, input }) =>
      getActivityAnalyticsJobStatus(ctx.userId, input.jobId, "activity-restore-analytics-refresh", {
        unavailable:
          "Restore refresh status is unavailable. Reload the activity to check its charts.",
        failed: "Activity restored, but refreshing charts failed. Use Recompute to retry.",
      }),
    ),
  recomputeStatus: protectedProcedure
    .input(z.object({ jobId: z.string().min(1).max(200) }))
    .output(activityAnalyticsJobStatusSchema)
    .query(({ ctx, input }) =>
      getActivityAnalyticsJobStatus(
        ctx.userId,
        input.jobId,
        "activity-recompute-analytics-refresh",
        {
          unavailable: "Recompute status is unavailable. Reload the activity to check its metrics.",
          failed: "Recomputing this activity failed. Use Recompute to try again.",
        },
      ),
    ),
});
