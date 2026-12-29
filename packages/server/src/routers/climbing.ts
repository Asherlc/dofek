import { formatDateYmdInTimeZone } from "@dofek/format/format";
import { climbingBestOnsightSchema } from "@dofek/training/climbing-best-onsight";
import { climbingCatalogueContextSchema } from "@dofek/training/climbing-catalogue";
import {
  climbingDemonstratedGradeSchema,
  demonstratedGradeInputSchema,
} from "@dofek/training/climbing-demonstrated-grade";
import { climbingFiltersSchema } from "@dofek/training/climbing-filters";
import { climbingLocationMapSchema } from "@dofek/training/climbing-location-map";
import { climbingResponseVersionSchema } from "@dofek/training/climbing-log-response";
import { climbingProjectHistorySchema } from "@dofek/training/climbing-project-history";
import { climbingStrengthsSchema } from "@dofek/training/climbing-strengths";
import { TRPCError } from "@trpc/server";
import { createActivityImageUrl, readActivityImageObject } from "dofek/activity-images/storage";
import { queryCache } from "dofek/lib/cache";
import { captureException } from "dofek/lib/error-reporting";
import { z } from "zod";
import { loadClimbingGradePreference } from "../climbing-grade-preferences.ts";
import {
  climbingAttachmentActivitySchema,
  climbingLogEntryDetailResponseSchema,
  serializeClimbingLogEntryDetailResponse,
} from "../contracts/climbing-log-contracts.ts";
import { dateWindowStartString } from "../lib/date-window.ts";
import { logger } from "../logger.ts";
import { activityImagesOutputSchema } from "../repositories/activity-images-repository.ts";
import { ActivityRepository } from "../repositories/activity-repository.ts";
import { climbingAttemptIncreaseSchema } from "../repositories/climbing-attempt-increase.ts";
import { ClimbingBestOnsightRepository } from "../repositories/climbing-best-onsight-repository.ts";
import { ClimbingCatalogueRepository } from "../repositories/climbing-catalogue-repository.ts";
import { ClimbingDemonstratedGradeRepository } from "../repositories/climbing-demonstrated-grade-repository.ts";
import { ClimbingImagesRepository } from "../repositories/climbing-images-repository.ts";
import { ClimbingLogEntryAssociator } from "../repositories/climbing-log-entry-associator.ts";
import { ClimbingProjectHistoryRepository } from "../repositories/climbing-project-history-repository.ts";
import {
  type ClimbingGradeProgressionRow,
  type ClimbingGradeProgressionV2Row,
  ClimbingRepository,
  type ClimbingSessionSummaryRow,
  type ClimbingVolumeByGradeRow,
  climbingGradeProgressionSchema,
  climbingGradeProgressionV1Schema,
  climbingSessionSummarySchema,
  climbingVolumeByGradeSchema,
} from "../repositories/climbing-repository.ts";
import { ClimbingStrengthsEnrichmentRepository } from "../repositories/climbing-strengths-enrichment-repository.ts";
import { ClimbingStrengthsRepository } from "../repositories/climbing-strengths-repository.ts";
import { ClimbingTrainingLogRepository } from "../repositories/climbing-training-log-repository.ts";
import { climbingVolumeIncreaseSchema } from "../repositories/climbing-volume-increase.ts";
import { ClimbingVolumeRepository } from "../repositories/climbing-volume-repository.ts";
import { HangboardingRepository } from "../repositories/hangboarding-repository.ts";
import { catalogueStrengthTraits } from "../services/climbing-catalogue-traits.ts";
import { buildClimbingLocationMap } from "../services/climbing-location-map.ts";
import { buildClimbingStrengths } from "../services/climbing-strengths.ts";
import {
  type AuthenticatedContext,
  CacheTTL,
  cachedProtectedQuery,
  protectedProcedure,
  router,
} from "../trpc.ts";
import { measureClimbingVolumeOverTimePhase } from "../trpc-timing.ts";

const daysInputSchema = z.object({ days: z.number().int().min(1).max(365).default(90) });
const climbingInputSchema = daysInputSchema.extend(climbingFiltersSchema.shape);
const climbingLogEntriesSchema = z.array(climbingLogEntryDetailResponseSchema);
const climbingGradeProgressionOutputSchema = z.array(climbingGradeProgressionV1Schema);
const climbingGradeProgressionV2OutputSchema = climbingGradeProgressionSchema.nullable();
const climbingVolumesSchema = z.array(climbingVolumeByGradeSchema);
const climbingSessionSummariesSchema = z.array(climbingSessionSummarySchema);

const hangboardingSummarySchema = z.object({
  sessionCount: z.number().int().nonnegative(),
  totalDurationSeconds: z.number().nonnegative(),
  averageDurationSeconds: z.number().nullable(),
  totalWorkDurationSeconds: z.number().nullable(),
  totalRestDurationSeconds: z.number().nullable(),
  workIntervalCount: z.number().int().nonnegative().nullable(),
  averageHeartRate: z.number().nullable(),
  peakHeartRate: z.number().nullable(),
  latestSession: z
    .object({
      activityId: z.string(),
      startedAt: z.string(),
      planName: z.string().nullable(),
      boardName: z.string().nullable(),
      durationSeconds: z.number().nonnegative(),
    })
    .nullable(),
  daily: z.array(
    z.object({
      date: z.string(),
      sessionCount: z.number().int().nonnegative(),
      durationSeconds: z.number().nonnegative(),
      workDurationSeconds: z.number().nullable(),
      restDurationSeconds: z.number().nullable(),
    }),
  ),
});

async function createClimbingRepository(ctx: AuthenticatedContext): Promise<ClimbingRepository> {
  const preference = await loadClimbingGradePreference(ctx.db, ctx.userId);
  return new ClimbingRepository(ctx.db, ctx.userId, ctx.timezone, ctx.accessWindow, preference);
}

async function runClimbingQuery<T>(query: () => Promise<T>): Promise<T> {
  try {
    return await query();
  } catch (error: unknown) {
    if (error instanceof TRPCError) throw error;
    captureException(error);
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: error instanceof Error ? error.message : "Failed to load climbing data",
      cause: error,
    });
  }
}

export const climbingRouter = router({
  projectHistory: protectedProcedure
    .input(z.object({ logEntryId: z.guid() }))
    .output(climbingProjectHistorySchema.nullable())
    .query(({ ctx, input }) =>
      runClimbingQuery(async () => {
        const repository = new ClimbingProjectHistoryRepository(
          ctx.db,
          ctx.userId,
          ctx.timezone,
          ctx.accessWindow,
        );
        const history = await repository.getProjectHistory(input.logEntryId);
        if (history === undefined) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Climbing log not found" });
        }
        return history;
      }),
    ),

  catalogueContext: protectedProcedure
    .input(z.object({ id: z.guid() }))
    .output(climbingCatalogueContextSchema)
    .query(({ ctx, input }) =>
      runClimbingQuery(() =>
        new ClimbingCatalogueRepository(ctx.db, ctx.userId, ctx.timezone, ctx.accessWindow).read(
          input.id,
        ),
      ),
    ),
  refreshCatalogueContext: protectedProcedure
    .input(z.object({ id: z.guid() }))
    .output(climbingCatalogueContextSchema)
    .mutation(({ ctx, input }) =>
      runClimbingQuery(() =>
        new ClimbingCatalogueRepository(
          ctx.db,
          ctx.userId,
          ctx.timezone,
          ctx.accessWindow,
        ).requestRefresh(input.id),
      ),
    ),
  images: protectedProcedure
    .input(z.object({ id: z.guid() }))
    .output(activityImagesOutputSchema)
    .query(async ({ ctx, input }) =>
      runClimbingQuery(() =>
        new ClimbingImagesRepository(ctx.db, ctx.userId, ctx.timezone, ctx.accessWindow).getImages(
          input.id,
          { sign: createActivityImageUrl, readImage: readActivityImageObject },
        ),
      ),
    ),
  strengths: cachedProtectedQuery({
    maxAge: CacheTTL.LONG,
    outputSchema: climbingStrengthsSchema,
    keyVersion: "climbing-strengths-v16",
    shouldCache: (data) => !climbingStrengthsSchema.parse(data).enrichmentPending,
  })
    .input(
      climbingInputSchema.extend({
        days: z.number().int().min(1).max(365).nullable().default(90),
        endDate: z.iso.date().optional(),
        includeAreaMetadata: z.boolean().default(true),
        responseVersion: z.union([z.literal(1), z.literal(2)]).default(1),
      }),
    )
    .output(climbingStrengthsSchema)
    .query(async ({ ctx, input }) =>
      runClimbingQuery(async () => {
        const preference = await loadClimbingGradePreference(ctx.db, ctx.userId);
        const repository = new ClimbingStrengthsRepository(
          ctx.db,
          ctx.userId,
          ctx.timezone,
          ctx.accessWindow,
          preference,
        );
        const endDate = input.endDate ?? formatDateYmdInTimeZone(new Date(), ctx.timezone);
        const { includeAreaMetadata, responseVersion, ...filters } = input;
        const observations = await repository.getObservations(input.days, filters, endDate);
        const enrichment = await new ClimbingStrengthsEnrichmentRepository(
          ctx.db,
          ctx.userId,
          ctx.timezone,
          ctx.accessWindow,
        ).getContexts([...new Set(observations.map((e) => e.example.logEntryId))]);
        const enriched = observations.map((entry) => {
          const seed = enrichment.seeds.get(entry.example.logEntryId);
          const context = enrichment.contexts.get(entry.example.logEntryId);
          return seed && context
            ? { ...entry, catalogueTraits: catalogueStrengthTraits(seed, context) }
            : entry;
        });
        const result = buildClimbingStrengths(
          enriched,
          {
            ...(input.days === null
              ? {}
              : { startDate: dateWindowStartString(endDate, input.days - 1) }),
            endDate,
          },
          { includeAreaMetadata },
        );
        return {
          ...result,
          panels:
            responseVersion === 2
              ? result.panels
              : result.panels.filter((panel) => panel.dimension !== "style"),
          enrichmentPending: enrichment.pending,
          enrichmentErrors: enrichment.errors,
        };
      }),
    ),
  fingerLoadingHistory: cachedProtectedQuery({ maxAge: CacheTTL.SHORT })
    .input(daysInputSchema)
    .query(async ({ ctx, input }) => {
      const repository = new ClimbingTrainingLogRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
      );
      return repository.getFingerLoadingHistory(input.days);
    }),

  activityLogEntries: cachedProtectedQuery({
    maxAge: CacheTTL.LONG,
    outputSchema: climbingLogEntriesSchema,
    keyVersion: "climbing-activity-log-model-v8",
  })
    .input(z.object({ activityId: z.guid(), responseVersion: climbingResponseVersionSchema }))
    .output(climbingLogEntriesSchema)
    .query(async ({ ctx, input }) => {
      return runClimbingQuery(async () => {
        const validationStartedAt = performance.now();
        const activity = await new ActivityRepository(
          ctx.db,
          ctx.userId,
          ctx.timezone,
          ctx.accessWindow,
        ).findCalendarContext(input.activityId);
        const preferenceStartedAt = performance.now();
        if (!activity) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Activity not found" });
        }
        const repository = await createClimbingRepository(ctx);
        const entriesStartedAt = performance.now();
        const rows = await repository.getActivityLogEntries(activity.id);
        const serializationStartedAt = performance.now();
        const result = rows.map((row) =>
          serializeClimbingLogEntryDetailResponse(row.toDetail(), input.responseVersion),
        );
        const completedAt = performance.now();
        logger.info("climbing.activityLogEntries.timing", {
          validationMs: Math.round(preferenceStartedAt - validationStartedAt),
          preferenceMs: Math.round(entriesStartedAt - preferenceStartedAt),
          entriesMs: Math.round(serializationStartedAt - entriesStartedAt),
          serializationMs: Math.round(completedAt - serializationStartedAt),
        });
        return result;
      });
    }),

  unattachedClimbingLogEntries: cachedProtectedQuery({
    maxAge: CacheTTL.SHORT,
    outputSchema: climbingLogEntriesSchema,
    keyVersion: "climbing-log-suggestions-v8",
  })
    .input(z.object({ activityId: z.guid(), responseVersion: climbingResponseVersionSchema }))
    .output(climbingLogEntriesSchema)
    .query(async ({ ctx, input }) =>
      runClimbingQuery(async () => {
        const entries = await new ClimbingLogEntryAssociator(
          ctx.db,
          ctx.userId,
          ctx.timezone,
          ctx.accessWindow,
        ).getSuggestions(input.activityId);
        return entries.map((entry) =>
          serializeClimbingLogEntryDetailResponse(entry, input.responseVersion),
        );
      }),
    ),

  attachmentActivities: protectedProcedure
    .input(z.object({ date: z.iso.date() }))
    .output(z.array(climbingAttachmentActivitySchema))
    .query(async ({ ctx, input }) =>
      runClimbingQuery(() =>
        new ClimbingLogEntryAssociator(
          ctx.db,
          ctx.userId,
          ctx.timezone,
          ctx.accessWindow,
        ).getAttachmentActivities(input.date),
      ),
    ),

  attachClimbingLogEntry: protectedProcedure
    .input(z.object({ activityId: z.guid(), climbingLogEntryId: z.guid() }))
    .mutation(async ({ ctx, input }) =>
      runClimbingQuery(async () => {
        const associationStart = performance.now();
        await new ClimbingLogEntryAssociator(
          ctx.db,
          ctx.userId,
          ctx.timezone,
          ctx.accessWindow,
        ).attachLogEntry(input);
        const invalidationStart = performance.now();
        await Promise.all([
          queryCache.invalidateByPrefix(`${ctx.userId}:climbing.activityLogEntries:`),
          queryCache.invalidateByPrefix(`${ctx.userId}:climbing.sessionSummary:`),
          queryCache.invalidateByPrefix(`${ctx.userId}:climbing.gradeProgression:`),
          queryCache.invalidateByPrefix(`${ctx.userId}:climbing.gradeProgressionV2:`),
          queryCache.invalidateByPrefix(`${ctx.userId}:mobileDashboard.training:`),
          queryCache.invalidateByPrefix(`${ctx.userId}:mobileDashboard.trainingV2:`),
          queryCache.invalidateByPrefix(`${ctx.userId}:climbing.volumeByGrade:`),
          queryCache.invalidateByPrefix(`${ctx.userId}:climbing.volumeOverTime:`),
          queryCache.invalidateByPrefix(`${ctx.userId}:climbing.locationMap:`),
          queryCache.invalidateByPrefix(`${ctx.userId}:climbing.strengths:`),
          queryCache.invalidateByPrefix(`${ctx.userId}:climbing.unattachedClimbingLogEntries:`),
          queryCache.invalidateByPrefix(`${ctx.userId}:activity.list:`),
          queryCache.invalidateByPrefix(`${ctx.userId}:calendar.weekList:`),
          queryCache.invalidateByPrefix(`${ctx.userId}:calendar.weekListV2:`),
        ]);
        logger.info("climbing.attachClimbingLogEntry.timing", {
          associationMs: Math.round(invalidationStart - associationStart),
          invalidationMs: Math.round(performance.now() - invalidationStart),
        });
        return { attached: true as const };
      }),
    ),

  bestOnsight: protectedProcedure
    .input(z.void())
    .output(climbingBestOnsightSchema)
    .query(({ ctx }) =>
      runClimbingQuery(() =>
        new ClimbingBestOnsightRepository(
          ctx.db,
          ctx.userId,
          ctx.timezone,
          ctx.accessWindow,
        ).getBestOnsight(),
      ),
    ),

  demonstratedGrade: cachedProtectedQuery({
    maxAge: CacheTTL.LONG,
    outputSchema: climbingDemonstratedGradeSchema,
    keyVersion: "climbing-demonstrated-grade-v2",
    scopeByAccessWindow: true,
  })
    .input(demonstratedGradeInputSchema)
    .output(climbingDemonstratedGradeSchema)
    .query(({ ctx, input }) =>
      runClimbingQuery(async () => {
        const preference = await loadClimbingGradePreference(ctx.db, ctx.userId);
        return new ClimbingDemonstratedGradeRepository(
          ctx.db,
          ctx.userId,
          ctx.timezone,
          ctx.accessWindow,
          preference,
        ).getDemonstratedGrade(input);
      }),
    ),

  gradeProgression: cachedProtectedQuery({
    maxAge: CacheTTL.LONG,
    outputSchema: climbingGradeProgressionOutputSchema,
    keyVersion: "climbing-scoped-grade-lanes-v4",
  })
    .input(climbingInputSchema)
    .output(climbingGradeProgressionOutputSchema)
    .query(async ({ ctx, input }): Promise<ClimbingGradeProgressionRow[]> => {
      return runClimbingQuery(async () => {
        const repository = await createClimbingRepository(ctx);
        return (await repository.getGradeProgression(input.days, input)).map((lane) =>
          lane.toDetail(),
        );
      });
    }),

  gradeProgressionV2: cachedProtectedQuery({
    maxAge: CacheTTL.LONG,
    outputSchema: climbingGradeProgressionV2OutputSchema,
    keyVersion: "climbing-combined-grade-progression-v1",
  })
    .input(climbingInputSchema)
    .output(climbingGradeProgressionV2OutputSchema)
    .query(async ({ ctx, input }): Promise<ClimbingGradeProgressionV2Row | null> => {
      return runClimbingQuery(async () => {
        const repository = await createClimbingRepository(ctx);
        return (await repository.getGradeProgressionV2(input.days, input))?.toDetail() ?? null;
      });
    }),

  volumeByGrade: cachedProtectedQuery({
    maxAge: CacheTTL.LONG,
    outputSchema: climbingVolumesSchema,
    keyVersion: "climbing-canonical-log-observations-v4",
  })
    .input(climbingInputSchema)
    .output(climbingVolumesSchema)
    .query(async ({ ctx, input }): Promise<ClimbingVolumeByGradeRow[]> => {
      return runClimbingQuery(async () => {
        const repository = await createClimbingRepository(ctx);
        return (await repository.getVolumeByGrade(input.days, input)).map((row) => row.toDetail());
      });
    }),

  volumeIncrease: protectedProcedure
    .input(z.void())
    .output(climbingVolumeIncreaseSchema)
    .query(({ ctx }) =>
      runClimbingQuery(() =>
        new ClimbingVolumeRepository(
          ctx.db,
          ctx.userId,
          ctx.timezone,
          ctx.accessWindow,
        ).getIncrease(),
      ),
    ),

  attemptIncrease: protectedProcedure
    .input(z.void())
    .output(climbingAttemptIncreaseSchema)
    .query(({ ctx }) =>
      runClimbingQuery(() =>
        new ClimbingVolumeRepository(
          ctx.db,
          ctx.userId,
          ctx.timezone,
          ctx.accessWindow,
        ).getAttemptIncrease(),
      ),
    ),

  volumeOverTime: cachedProtectedQuery({
    maxAge: CacheTTL.LONG,
    keyVersion: "climbing-recorded-weekly-attempts-v1",
  })
    .input(
      climbingInputSchema.extend({ days: z.number().int().min(1).max(365).nullable().default(90) }),
    )
    .output(
      z.array(
        z.object({
          week: z.string(),
          attempts: z.number().nullable(),
          minutes: z.number().nullable(),
        }),
      ),
    )
    .query(async ({ ctx, input }) =>
      runClimbingQuery(async () => {
        const repository = await measureClimbingVolumeOverTimePhase("repositorySetupMs", () =>
          createClimbingRepository(ctx),
        );
        const { days, ...filters } = input;
        return measureClimbingVolumeOverTimePhase("weeklyReadMs", () =>
          repository.getVolumeOverTime(days, filters),
        );
      }),
    ),

  sessionSummary: cachedProtectedQuery({
    maxAge: CacheTTL.LONG,
    outputSchema: climbingSessionSummariesSchema,
    keyVersion: "climbing-canonical-log-sessions-v4",
  })
    .input(climbingInputSchema)
    .output(climbingSessionSummariesSchema)
    .query(async ({ ctx, input }): Promise<ClimbingSessionSummaryRow[]> => {
      return runClimbingQuery(async () => {
        const repository = await createClimbingRepository(ctx);
        return (await repository.getSessionSummaries(input.days, input)).map((row) =>
          row.toDetail(),
        );
      });
    }),

  locationMap: cachedProtectedQuery({
    maxAge: CacheTTL.LONG,
    outputSchema: climbingLocationMapSchema,
    keyVersion: "climbing-location-map-v4",
  })
    .input(climbingInputSchema)
    .output(climbingLocationMapSchema)
    .query(async ({ ctx, input }) =>
      runClimbingQuery(async () => {
        const repository = await createClimbingRepository(ctx);
        return buildClimbingLocationMap(await repository.getMapEntries(input.days, input));
      }),
    ),

  hangboardingSummary: cachedProtectedQuery({
    maxAge: CacheTTL.LONG,
    outputSchema: hangboardingSummarySchema,
    keyVersion: "hangboarding-sensor-heart-rate-v1",
  })
    .input(daysInputSchema)
    .output(hangboardingSummarySchema)
    .query(async ({ ctx, input }) => {
      const repository = new HangboardingRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        ctx.sensorStore,
        ctx.accessWindow,
      );
      return runClimbingQuery(() => repository.getSummary(input.days));
    }),
});
