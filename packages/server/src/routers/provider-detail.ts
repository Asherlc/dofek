import { climbingResponseVersionSchema } from "@dofek/training/climbing-log-response";
import { TRPCError } from "@trpc/server";
import type { SyncDatabase } from "dofek/db";
import { withProviderOperationFence } from "dofek/db/provider-operation-fence";
import { deleteProviderAuthorization } from "dofek/db/tokens";
import { getProviderDataDeletionQueue } from "dofek/jobs/queues";
import { invalidateAllUserQueries } from "dofek/lib/cache";
import { captureException } from "dofek/lib/error-reporting";
import { getAllProviders } from "dofek/providers/registry";
import { z } from "zod";
import {
  climbingLogEntryDetailSchema,
  serializeClimbingLogEntryDetailResponse,
} from "../contracts/climbing-log-contracts.ts";
import { providerDataDeletesTotal } from "../lib/metrics.ts";
import { operationStatusOutputSchema } from "../lib/operation-progress.ts";
import { logger } from "../logger.ts";
import {
  dataTypeEnum,
  getRecordDisplayColumns,
  getRecordFilterColumns,
  getRecordSelectFilterColumns,
  PROVIDER_DATA_TABLES,
  ProviderDetailRepository,
  SYNC_LOG_FILTER_OPTION_FIELDS,
  tableInfo,
} from "../repositories/provider-detail-repository.ts";
import { SyncRepository } from "../repositories/sync-repository.ts";
import { readProviderDataDeletionStatus } from "../services/provider-data-deletion-status.ts";
import { CacheTTL, cachedProtectedQuery, protectedProcedure, router } from "../trpc.ts";
import { ensureProvidersRegistered } from "./sync-helpers.ts";

// Re-export for backward compatibility (used by settings router and tests)
export {
  dataTypeEnum,
  getRecordDisplayColumns,
  getRecordFilterColumns,
  getRecordSelectFilterColumns,
  PROVIDER_DATA_TABLES,
  SYNC_LOG_FILTER_OPTION_FIELDS,
  tableInfo,
};

import { sanitizeErrorMessage } from "dofek/lib/sanitize-error";
import { fieldFiltersSchema } from "../lib/field-filters.ts";

const SYNC_LOG_FILTER_FIELDS = {
  id: "id",
  syncedAt: "synced_at",
  dataType: "data_type",
  status: "status",
  recordCount: "record_count",
  errorMessage: "error_message",
  authFailureReason: "auth_failure_reason",
  durationMs: "duration_ms",
} as const;
const recordDetailOutputSchema = z.record(z.string(), z.unknown()).nullable();

/** Revoke provider credentials before deleting the local authorization. */
async function revokeTokensOnDisconnect(
  db: SyncDatabase,
  userId: string,
  providerId: string,
): Promise<void> {
  const { loadTokens, saveTokens } = await import("dofek/db/tokens");
  const tokens = await loadTokens(db, providerId, userId);
  if (!tokens) return;

  const { getAllProviders } = await import("dofek/providers/registry");
  const { ensureProvidersRegistered } = await import("./sync-helpers.ts");
  await ensureProvidersRegistered();
  const provider = getAllProviders().find((candidate) => candidate.id === providerId);
  const setup = provider?.authSetup?.();
  if (!setup) return;

  if (setup.revokeExistingTokens) {
    try {
      await setup.revokeExistingTokens(tokens, (updatedTokens) =>
        saveTokens(db, providerId, updatedTokens, userId),
      );
      logger.info(`[disconnect] Remote token revocation succeeded for ${providerId}`);
      return;
    } catch (error: unknown) {
      captureException(error);
      throw error;
    }
  }

  if (!setup.oauthConfig?.revokeUrl) return;
  const { revokeToken } = await import("dofek/auth/oauth");
  for (const [tokenType, token] of [
    ["Access", tokens.accessToken],
    ["Refresh", tokens.refreshToken],
  ] as const) {
    if (!token) continue;
    try {
      await revokeToken(setup.oauthConfig, token);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        `[disconnect] ${tokenType} token revocation failed for ${providerId}: ${message}`,
      );
      captureException(error);
    }
  }
}

export const providerDetailRouter = router({
  /** Paginated sync logs for a specific provider */
  logs: cachedProtectedQuery({ maxAge: CacheTTL.SHORT })
    .input(
      z.object({
        providerId: z.string(),
        limit: z.number().min(1).max(100).default(50),
        offset: z.number().min(0).default(0),
        filters: fieldFiltersSchema,
      }),
    )
    .query(async ({ ctx, input }) => {
      await ensureProvidersRegistered();
      if (getAllProviders().find((provider) => provider.id === input.providerId)?.pushOnly) {
        const repository = new SyncRepository(ctx.db, ctx.userId);
        const rows = await repository.getPushUpdateHistory(
          input.providerId,
          input.limit,
          input.offset,
          input.filters,
        );
        return rows.map((row) => ({
          ...row,
          errorMessage: sanitizeErrorMessage(row.errorMessage),
        }));
      }
      const { syncLog } = await import("dofek/db/schema/events");
      const { and, desc, eq } = await import("drizzle-orm");
      const { buildPostgresFilterConditionsMapped } = await import("../lib/field-filters.ts");

      const filterConditions = buildPostgresFilterConditionsMapped(
        input.filters,
        SYNC_LOG_FILTER_FIELDS,
      );

      const rows = await ctx.db
        .select()
        .from(syncLog)
        .where(
          and(
            eq(syncLog.userId, ctx.userId),
            eq(syncLog.providerId, input.providerId),
            ...filterConditions,
          ),
        )
        .orderBy(desc(syncLog.syncedAt))
        .limit(input.limit)
        .offset(input.offset);

      return rows.map((row) => ({
        ...row,
        errorMessage: sanitizeErrorMessage(row.errorMessage),
      }));
    }),

  /** Distinct dropdown values for sync history filters */
  logFilterOptions: cachedProtectedQuery({ maxAge: CacheTTL.SHORT })
    .input(z.object({ providerId: z.string() }))
    .query(async ({ ctx, input }) => {
      await ensureProvidersRegistered();
      if (getAllProviders().find((provider) => provider.id === input.providerId)?.pushOnly) {
        return new SyncRepository(ctx.db, ctx.userId).getPushUpdateFilterOptions(input.providerId);
      }
      const repo = new ProviderDetailRepository(ctx.db, ctx.userId);
      return repo.getSyncLogFilterOptions(input.providerId);
    }),

  /** Data types that currently contain records for a provider. */
  availableDataTypes: protectedProcedure
    .input(z.object({ providerId: z.string() }))
    .output(z.array(dataTypeEnum))
    .query(async ({ ctx, input }) => {
      const repo = new ProviderDetailRepository(ctx.db, ctx.userId, ctx.sensorStore, {
        timezone: ctx.timezone,
        accessWindow: ctx.accessWindow,
      });
      return repo.getAvailableDataTypes(input.providerId);
    }),

  /** Paginated records for a provider by data type */
  records: cachedProtectedQuery({ maxAge: CacheTTL.SHORT })
    .input(
      z.object({
        providerId: z.string(),
        dataType: dataTypeEnum,
        limit: z.number().min(1).max(100).default(50),
        offset: z.number().min(0).default(0),
        filters: fieldFiltersSchema,
      }),
    )
    .query(async ({ ctx, input }) => {
      const repo = new ProviderDetailRepository(ctx.db, ctx.userId, ctx.sensorStore, {
        timezone: ctx.timezone,
        accessWindow: ctx.accessWindow,
      });
      const rows = await repo.getRecords(
        input.providerId,
        input.dataType,
        input.limit,
        input.offset,
        input.filters,
      );
      return {
        rows,
        columns: [...getRecordDisplayColumns(input.dataType)],
        filterColumns: [...getRecordFilterColumns(input.dataType)],
      };
    }),

  /** Distinct dropdown values for record filters */
  recordFilterOptions: cachedProtectedQuery({ maxAge: CacheTTL.SHORT })
    .input(
      z.object({
        providerId: z.string(),
        dataType: dataTypeEnum,
      }),
    )
    .query(async ({ ctx, input }) => {
      const repo = new ProviderDetailRepository(ctx.db, ctx.userId, ctx.sensorStore, {
        timezone: ctx.timezone,
        accessWindow: ctx.accessWindow,
      });
      return repo.getRecordFilterOptions(input.providerId, input.dataType);
    }),

  /** Single record detail with raw data */
  recordDetail: cachedProtectedQuery({
    maxAge: CacheTTL.SHORT,
    keyVersion: "provider-record-detail-response-v2",
    outputSchema: recordDetailOutputSchema,
  })
    .input(
      z.object({
        providerId: z.string(),
        dataType: dataTypeEnum,
        recordId: z.string(),
        responseVersion: climbingResponseVersionSchema,
      }),
    )
    .output(recordDetailOutputSchema)
    .query(async ({ ctx, input }) => {
      const repo = new ProviderDetailRepository(ctx.db, ctx.userId, ctx.sensorStore, {
        timezone: ctx.timezone,
        accessWindow: ctx.accessWindow,
      });
      const record = await repo.getRecordDetail(input.providerId, input.dataType, input.recordId);
      return input.dataType === "climbingLogEntries" && record !== null
        ? serializeClimbingLogEntryDetailResponse(
            climbingLogEntryDetailSchema.parse(record),
            input.responseVersion,
          )
        : record;
    }),

  /** Disconnect a provider while retaining previously imported records. */
  disconnect: protectedProcedure
    .input(z.object({ providerId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      await withProviderOperationFence(
        ctx.db,
        ctx.userId,
        input.providerId,
        async (operationDb) => {
          const repo = new ProviderDetailRepository(operationDb, ctx.userId);
          const isOwner = await repo.verifyOwnership(input.providerId);
          if (!isOwner) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "This provider is not connected to your account.",
            });
          }

          // Rotated credentials commit independently before remote revocation.
          await revokeTokensOnDisconnect(ctx.db, ctx.userId, input.providerId);
          await deleteProviderAuthorization(operationDb, input.providerId, ctx.userId);
        },
      );
      await invalidateAllUserQueries(ctx.userId);
      return { success: true };
    }),

  /** Delete every record from a provider while preserving its connection credentials. */
  deleteAllData: protectedProcedure
    .input(z.object({ providerId: z.string(), confirmation: z.literal("DELETE") }))
    .mutation(async ({ ctx, input }) => {
      const request = await withProviderOperationFence(
        ctx.db,
        ctx.userId,
        input.providerId,
        async (operationDb) => {
          const repo = new ProviderDetailRepository(operationDb, ctx.userId, ctx.sensorStore);
          const canDelete = await repo.canDeleteProviderData(input.providerId);
          if (!canDelete) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message:
                "No connected provider or retained provider data was found for your account.",
            });
          }
          return repo.requestProviderDataDeletion(input.providerId);
        },
      );
      providerDataDeletesTotal.inc({ provider_id: input.providerId });
      await invalidateAllUserQueries(ctx.userId);
      return { success: true, operationId: request.eventId };
    }),

  deletionStatus: protectedProcedure
    .input(z.object({ providerId: z.string(), operationId: z.uuid() }))
    .output(operationStatusOutputSchema)
    .query(async ({ ctx, input }) => {
      const repo = new ProviderDetailRepository(ctx.db, ctx.userId);
      const request = await repo.findProviderDataDeletionRequest(
        input.providerId,
        input.operationId,
      );
      if (!request) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Provider data deletion operation not found",
        });
      }

      try {
        return await readProviderDataDeletionStatus(request, () =>
          getProviderDataDeletionQueue().getJob(input.operationId),
        );
      } catch (error: unknown) {
        captureException(error, { tags: { operation: "providerDataDeletionStatus" } });
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Unable to check provider data deletion progress",
          cause: error,
        });
      }
    }),
});
