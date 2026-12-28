// cspell:ignore overcommittracker
import { randomUUID } from "node:crypto";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { initTRPC, TRPCError } from "@trpc/server";
import { middlewareMarker } from "@trpc/server/unstable-core-do-not-import";
import type { Database } from "dofek/db";
import { activePostgresReadTiming, type PostgresReadTiming } from "dofek/db/pool-read-timing";
import { queryCache } from "dofek/lib/cache";
import { captureException } from "dofek/lib/error-reporting";
import { ZodError, type ZodType } from "zod";
import type { AccountErasureRestoreLedger } from "../../../src/account-erasure/restore-ledger.ts";
import type { MetricStreamEventPublisher } from "../../../src/metric-stream/publisher.ts";
import type { SessionSource } from "./auth/cookies.ts";
import { InvalidCredentialsError } from "./auth/password-credential.ts";
import type { SessionRejectionReason } from "./auth/session.ts";
import type { AccessWindow } from "./billing/entitlement.ts";
import { startEventLoopTiming } from "./lib/event-loop-timing.ts";
import {
  cacheHitsTotal,
  cacheMissesTotal,
  trpcCacheLookupDuration,
  trpcDbQueryDuration,
  trpcProcedureDuration,
  trpcSlowQueriesTotal,
} from "./lib/metrics.ts";
import { logger } from "./logger.ts";
import { hasPostgresResolverTiming } from "./overview-provider-timing.ts";
import type {
  ActivitySensorStore,
  ActivitySensorWindowRequests,
} from "./repositories/activity-repository.ts";
import type { CorrelationLoadRequests } from "./repositories/correlation-repository.ts";
import {
  activeProcedure,
  type ProcedureTiming,
  type SyncStatusTiming,
  type TrpcTiming,
} from "./trpc-timing.ts";

export interface Context {
  accountErasureRestoreLedger: AccountErasureRestoreLedger;
  db: Database;
  sensorStore: ActivitySensorStore;
  metricStreamPublisher?: MetricStreamEventPublisher;
  userId: string | null;
  /** IANA timezone from client (e.g. "America/Los_Angeles"). Falls back to "UTC". */
  timezone: string;
  /** Client app semantic version, if provided (e.g. "1.2.3"). */
  appVersion?: string;
  /** Client asset/update identifier, if provided (e.g. Expo updateId). */
  assetsVersion?: string;
  /** Validated native upload request correlation identifier. */
  uploadAttemptId?: string;
  /** Time this login session was created; destructive account changes require it to be recent. */
  authenticatedAt?: Date;
  /** Billing-derived read access window for authenticated users. */
  accessWindow?: AccessWindow;
  /** Internal cache warmer mode: recompute and overwrite without reading the current value. */
  cacheMode?: "refresh";
  /** Server-internal reason a credential was rejected; never sent to clients. */
  healthKitAuthRejectionReason?: SessionRejectionReason;
  /** Server-internal source of the presented credential; never sent to clients. */
  healthKitAuthSessionSource?: SessionSource;
  /** Request-local timing collector for the slow-request summary log. */
  trpcTiming?: TrpcTiming;
  /** Per-call syncStatus timing data (only for sync.syncStatus when trpcTiming exists). */
  syncStatusTiming?: SyncStatusTiming;
  /** In-flight sensor-window lookups shared by identical reads in this request. */
  sensorWindowRequests?: ActivitySensorWindowRequests;
  /** In-flight correlation source loads shared only within this authenticated request. */
  correlationLoads?: CorrelationLoadRequests;
}

/** Context after auth middleware — userId is guaranteed non-null. */
export interface AuthenticatedContext extends Context {
  userId: string;
  accessWindow: AccessWindow;
}

const fullAccessWindow: AccessWindow = { kind: "full", paid: true, reason: "paid_grant" };

const UNEXPECTED_SERVER_ERROR_MESSAGE =
  "We couldn't complete this request. Please try again. If the problem continues, contact support.";
const INVALID_INPUT_MESSAGE = "Some information is invalid. Check your entries and try again.";

function shouldSanitizeInternalError(error: TRPCError): boolean {
  if (error.code !== "INTERNAL_SERVER_ERROR") return false;
  // tRPC copies an unknown cause's message onto its wrapper. An explicitly authored
  // client-safe TRPCError instead has a distinct actionable message, which we preserve.
  return error.message === error.code || error.message === error.cause?.message;
}

const HEALTHKIT_AUTH_REJECTION_PROCEDURES = new Set([
  "healthKitSync.recordSync",
  "healthKitSync.deleteQuantitySamples",
  "healthKitSync.pushRunningStepSamples",
  "healthKitSync.pushQuantitySamples",
  "healthKitSync.pushWorkouts",
  "healthKitSync.pushWorkoutRoutes",
  "healthKitSync.pushSleepSamples",
]);

const HEALTHKIT_AUTH_REJECTION_REASON_BY_SESSION_REJECTION: Record<
  SessionRejectionReason,
  "expired" | "missing_credential" | "unknown_or_revoked"
> = {
  expired: "expired",
  missing: "missing_credential",
  unrecognized_or_revoked: "unknown_or_revoked",
};

const trpc = initTRPC.context<Context>().create({
  errorFormatter({ error, shape, path, ctx }) {
    const rejectionReason = ctx?.healthKitAuthRejectionReason;
    const sessionSource = ctx?.healthKitAuthSessionSource;
    if (
      error.code === "UNAUTHORIZED" &&
      path !== undefined &&
      HEALTHKIT_AUTH_REJECTION_PROCEDURES.has(path) &&
      ctx?.userId === null &&
      rejectionReason &&
      sessionSource
    ) {
      const healthKitRejectionId = randomUUID();
      logger.info("healthkit_auth_rejected", {
        event: "healthkit_auth_rejected",
        healthKitRejectionId,
        procedure: path,
        healthKitAuthRejectionReason:
          HEALTHKIT_AUTH_REJECTION_REASON_BY_SESSION_REJECTION[rejectionReason],
        healthKitAuthSessionSource: sessionSource,
      });
      return { ...shape, data: { ...shape.data, healthKitRejectionId } };
    }
    if (error.code === "BAD_REQUEST" && error.cause instanceof InvalidCredentialsError) {
      return { ...shape, data: { ...shape.data, handledFailure: "invalid_credentials" as const } };
    }
    if (error.code === "BAD_REQUEST" && error.cause instanceof ZodError) {
      const data = { ...shape.data };
      delete data.stack;
      return { ...shape, message: INVALID_INPUT_MESSAGE, data };
    }
    if (!shouldSanitizeInternalError(error)) return shape;

    const data = { ...shape.data };
    delete data.stack;
    return {
      ...shape,
      message: UNEXPECTED_SERVER_ERROR_MESSAGE,
      data,
    };
  },
});
const tracer = trace.getTracer("dofek-server");
const ANALYTICS_UNAVAILABLE_MESSAGE =
  "Analytics data is temporarily unavailable. Please retry in a minute.";

export const router = trpc.router;

function errorMessages(error: unknown): string[] {
  if (typeof error === "string") return [error];
  if (!(error instanceof Error)) return [];
  return [error.message, ...errorMessages(error.cause)];
}

function errorCodes(error: unknown): string[] {
  if (!(error instanceof Error)) return [];
  const currentCode = "code" in error && typeof error.code === "string" ? [error.code] : [];
  return [...currentCode, ...errorCodes(error.cause)];
}

function isClickHouseConfigurationError(error: unknown): boolean {
  return errorMessages(error).some(
    (message) => /clickhouse/i.test(message) && /\brequires?\b|\brequired\b/i.test(message),
  );
}

function analyticsConfigurationMessage(path: string): string {
  const feature = path.startsWith("running.") ? "Running analytics" : "Analytics";
  return `${feature} are unavailable because the analytics service is not configured. Contact support.`;
}

function isClickHouseInfrastructureError(error: unknown): boolean {
  const messages = errorMessages(error).map((message) => message.toLowerCase());
  const codes = new Set(errorCodes(error));

  if (
    (codes.has("ENOTFOUND") || codes.has("ECONNREFUSED") || codes.has("ETIMEDOUT")) &&
    messages.some((message) => message.includes("clickhouse"))
  ) {
    return true;
  }

  return (
    isClickHouseConfigurationError(error) ||
    messages.some(
      (message) =>
        message.includes("getaddrinfo enotfound clickhouse") ||
        (message.includes("connect econnrefused") && message.includes("clickhouse")) ||
        message.includes("overcommittracker") ||
        (message.includes("clickhouse") && message.includes("memory limit exceeded")) ||
        (message.includes("clickhouse") && message.includes("timeout")),
    )
  );
}

function reportableInfrastructureError(error: unknown): unknown {
  if (error instanceof Error && isClickHouseInfrastructureError(error.cause)) {
    return reportableInfrastructureError(error.cause);
  }
  return error;
}

function reportClickHouseInfrastructureError(error: unknown, path: string): void {
  captureException(reportableInfrastructureError(error), {
    tags: { dependency: "clickhouse", trpcPath: path },
  });
}

const sanitizeInfrastructureErrors = trpc.middleware(async ({ path, next }) => {
  try {
    const result = await next();
    if (!result.ok && isClickHouseInfrastructureError(result.error)) {
      reportClickHouseInfrastructureError(result.error, path);
      const configurationMissing = isClickHouseConfigurationError(result.error);
      throw new TRPCError({
        code: configurationMissing ? "PRECONDITION_FAILED" : "SERVICE_UNAVAILABLE",
        message: configurationMissing
          ? analyticsConfigurationMessage(path)
          : ANALYTICS_UNAVAILABLE_MESSAGE,
        cause: result.error,
      });
    }
    return result;
  } catch (error) {
    if (
      error instanceof TRPCError &&
      ((error.code === "SERVICE_UNAVAILABLE" && error.message === ANALYTICS_UNAVAILABLE_MESSAGE) ||
        (error.code === "PRECONDITION_FAILED" &&
          error.message === analyticsConfigurationMessage(path)))
    ) {
      throw error;
    }
    if (isClickHouseInfrastructureError(error)) {
      reportClickHouseInfrastructureError(error, path);
      const configurationMissing = isClickHouseConfigurationError(error);
      throw new TRPCError({
        code: configurationMissing ? "PRECONDITION_FAILED" : "SERVICE_UNAVAILABLE",
        message: configurationMissing
          ? analyticsConfigurationMessage(path)
          : ANALYTICS_UNAVAILABLE_MESSAGE,
        cause: error,
      });
    }
    throw error;
  }
});

const traceProcedure = trpc.middleware(async ({ ctx, path, type, next }) =>
  tracer.startActiveSpan(
    "trpc.procedure",
    {
      attributes: {
        "rpc.method": path,
        "rpc.system": "trpc",
        "rpc.type": type,
      },
    },
    async (span) => {
      const startedAt = Date.now();
      let ok = false;
      const syncStatusTiming: SyncStatusTiming | undefined =
        path === "sync.syncStatus" && ctx.trpcTiming ? {} : undefined;
      const state: ProcedureTiming = {
        path,
        startedAt,
        isQuery: type === "query",
        timing: ctx.trpcTiming,
        syncStatus: syncStatusTiming,
      };
      ctx.trpcTiming?.procedureStarted(state);
      try {
        const result = await activeProcedure.run(state, () =>
          syncStatusTiming ? next({ ctx: { syncStatusTiming } }) : next(),
        );
        ok = result.ok;
        if (result.ok) {
          span.setStatus({ code: SpanStatusCode.OK });
        } else {
          span.setStatus({ code: SpanStatusCode.ERROR, message: result.error.message });
        }
        return result;
      } catch (error) {
        if (error instanceof Error) {
          span.recordException(error);
          span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
        } else {
          span.setStatus({ code: SpanStatusCode.ERROR, message: String(error) });
        }
        throw error;
      } finally {
        ctx.trpcTiming?.recordProcedure(state, ok);
        span.end();
      }
    },
  ),
);

const procedure = trpc.procedure.use(traceProcedure).use(sanitizeInfrastructureErrors);

// Auth middleware — rejects unauthenticated requests
const isAuthenticated = trpc.middleware(({ ctx, next }) => {
  if (!ctx.userId) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Not authenticated" });
  }
  const authenticatedCtx: AuthenticatedContext = {
    ...ctx,
    userId: ctx.userId,
    accessWindow: ctx.accessWindow ?? fullAccessWindow,
  };
  return next({ ctx: authenticatedCtx });
});

export const publicProcedure = procedure;
export const protectedProcedure = procedure.use(isAuthenticated);

// Admin middleware — requires authenticated user with is_admin flag
const isAdminUser = trpc.middleware(async ({ ctx, next }) => {
  if (!ctx.userId) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Not authenticated" });
  }
  const { isAdmin } = await import("./auth/admin.ts");
  const admin = await isAdmin(ctx.db, ctx.userId);
  if (!admin) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Admin access required" });
  }
  const authenticatedCtx: AuthenticatedContext = {
    ...ctx,
    userId: ctx.userId,
    accessWindow: ctx.accessWindow ?? fullAccessWindow,
  };
  return next({ ctx: authenticatedCtx });
});

export const adminProcedure = procedure.use(isAdminUser);

export const CacheTTL = {
  SHORT: 2 * 60 * 1000, // 2 min
  MEDIUM: 10 * 60 * 1000, // 10 min
  LONG: 60 * 60 * 1000, // 1 hour
} as const;

type CacheExpiry = "localDayBoundary";

interface CachePolicy {
  maxAge: number;
  expiresAt?: CacheExpiry;
  keyVersion?: string;
  scopeByAccessWindow?: boolean;
  outputSchema?: ZodType;
  shouldCache?: (data: unknown) => boolean;
}

function localDateString(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  if (!year || !month || !day) return date.toISOString().slice(0, 10);
  return `${year}-${month}-${day}`;
}

function millisecondsUntilNextLocalDay(now: Date, timezone: string): number {
  const currentDate = localDateString(now, timezone);
  const nowMs = now.getTime();
  let lowerMs = nowMs;
  let upperMs = nowMs + 48 * 60 * 60 * 1000;

  while (upperMs - lowerMs > 1000) {
    const midpointMs = Math.floor((lowerMs + upperMs) / 2);
    if (localDateString(new Date(midpointMs), timezone) === currentDate) {
      lowerMs = midpointMs;
    } else {
      upperMs = midpointMs;
    }
  }

  return Math.max(1000, upperMs - nowMs);
}

export function requestCacheTtl(policy: CachePolicy, timezone: string, now = new Date()): number {
  if (policy.expiresAt !== "localDayBoundary") return policy.maxAge;

  try {
    return Math.min(policy.maxAge, millisecondsUntilNextLocalDay(now, timezone));
  } catch (error) {
    if (error instanceof RangeError) return policy.maxAge;
    throw error;
  }
}

export function requestCacheKey(
  userId: string | null,
  path: string,
  rawInput: unknown,
  timezone: string,
  keyVersion?: string,
): string {
  const versionSegment = keyVersion === undefined ? "" : `${keyVersion}:`;
  return `${userId ?? "anon"}:${path}:${versionSegment}${timezone}:${JSON.stringify(rawInput)}`;
}

function cached(policy: CachePolicy) {
  return trpc.middleware(async ({ ctx, path, type, getRawInput, next }) => {
    const start = performance.now();
    const rawInput = await getRawInput();
    const access = ctx.accessWindow;
    const accessScope =
      access?.kind === "limited" ? `${access.startDate}-to-${access.endDateExclusive}` : "full";
    const keyVersion =
      access?.kind === "limited" || policy.scopeByAccessWindow
        ? `${policy.keyVersion ?? "v1"}-${accessScope}`
        : policy.keyVersion;
    const key = requestCacheKey(ctx.userId, path, rawInput, ctx.timezone, keyVersion);

    // Cache lookup
    const cacheLookupStart = performance.now();
    let hit = ctx.cacheMode === "refresh" ? undefined : await queryCache.get(key);
    if (hit !== undefined && policy.outputSchema !== undefined) {
      const parsed = await policy.outputSchema.safeParseAsync(hit);
      if (parsed.success) {
        hit = parsed.data;
      } else {
        captureException(parsed.error);
        await queryCache.invalidate(key);
        hit = undefined;
      }
    }
    const cacheLookupMs = performance.now() - cacheLookupStart;
    trpcCacheLookupDuration.observe(
      { procedure: path, hit: hit !== undefined ? "true" : "false" },
      cacheLookupMs / 1000,
    );
    if (path === "sync.providers") {
      const procedure = activeProcedure.getStore();
      if (procedure?.path === path) {
        procedure.providerCache = {
          hit: hit !== undefined,
          lookupMs: Math.round(cacheLookupMs),
        };
      }
    }

    if (hit !== undefined) {
      cacheHitsTotal.inc({ procedure: path });
      trpcProcedureDuration.observe(
        { procedure: path, type, cache_hit: "true" },
        (performance.now() - start) / 1000,
      );
      return { ok: true as const, data: hit, marker: middlewareMarker };
    }

    if (ctx.cacheMode !== "refresh") {
      cacheMissesTotal.inc({ procedure: path });
    }

    const dbStart = performance.now();
    const procedure = activeProcedure.getStore();
    let result: Awaited<ReturnType<typeof next>>;
    if (procedure?.timing && hasPostgresResolverTiming(procedure.path)) {
      const timing: PostgresReadTiming = { startedAt: dbStart, postgresReads: [] };
      const stopEventLoopTiming = startEventLoopTiming();
      try {
        result = await activePostgresReadTiming.run(timing, () => next());
      } finally {
        procedure.eventLoop = stopEventLoopTiming();
        procedure.postgresReads = timing.postgresReads.map((read) => ({ ...read }));
      }
    } else {
      result = await next();
    }
    const dbDurationMs = performance.now() - dbStart;
    const totalDurationMs = performance.now() - start;
    trpcDbQueryDuration.observe({ procedure: path }, dbDurationMs / 1000);

    if (dbDurationMs > 500) {
      trpcSlowQueriesTotal.inc({ procedure: path, type });
      logger.warn(
        `[trpc] Slow query procedure=${path} type=${type} authenticated=${ctx.userId !== null} db_duration_ms=${Math.round(dbDurationMs)} total_duration_ms=${Math.round(totalDurationMs)} cache_hit=false app_version=${ctx.appVersion ?? "unknown"} assets_version=${ctx.assetsVersion ?? "unknown"}`,
      );
    }

    trpcProcedureDuration.observe(
      { procedure: path, type, cache_hit: "false" },
      totalDurationMs / 1000,
    );
    if (result.ok && (policy.shouldCache?.(result.data) ?? true)) {
      await queryCache.set(key, result.data, requestCacheTtl(policy, ctx.timezone));
    }
    return result;
  });
}

/** Cached protected query (requires auth, cache scoped by userId). */
export const cachedProtectedQuery = (policy: CachePolicy) => protectedProcedure.use(cached(policy));
