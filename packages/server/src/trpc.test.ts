import { signInToKaya } from "@dofek/kaya-client";
import { signInToZepp, ZEPP_REGISTRATION_REDIRECT_URI } from "@dofek/zepp-client";
import type { AnyRouter } from "@trpc/server";
import { TRPCError } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { queryCache } from "dofek/lib/cache";
import { captureException } from "dofek/lib/error-reporting";
import { ProviderInvalidCredentialsError } from "dofek/providers/auth-errors";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { InvalidCredentialsError } from "./auth/password-credential.ts";
import { logger } from "./logger.ts";
import { LimitedActivitySensorStore } from "./repositories/limited-activity-sensor-store.ts";
import { makeMockSensorStore } from "./routers/test-helpers.ts";
import {
  CacheTTL,
  type Context,
  cachedProtectedQuery,
  protectedProcedure,
  publicProcedure,
  requestCacheKey,
  requestCacheTtl,
  router,
} from "./trpc.ts";
import { activeProcedure, TrpcTiming } from "./trpc-timing.ts";

vi.mock("dofek/lib/error-reporting", () => ({ captureException: vi.fn() }));
vi.mock("./logger.ts", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const safeInternalErrorMessage =
  "We couldn't complete this request. Please try again. If the problem continues, contact support.";
const procedureRecordsSchema = z.array(z.record(z.string(), z.unknown()));

function testContext(partial: Partial<Context>): Context {
  const context: Context = partial;
  return context;
}

function timingContext(trpcTiming: TrpcTiming): Context {
  return testContext({ db: {}, sensorStore: {}, userId: "user-1", timezone: "UTC", trpcTiming });
}

async function serializeTransportError(error: unknown) {
  const observedErrors: TRPCError[] = [];
  const testRouter = router({
    fail: publicProcedure.query(() => "unreachable"),
  });
  const response = await fetchRequestHandler({
    endpoint: "/api/trpc",
    req: new Request("http://localhost/api/trpc/fail"),
    router: testRouter,
    createContext: () => {
      throw error;
    },
    onError: ({ error: observedError }) => {
      observedErrors.push(observedError);
    },
  });

  return {
    body: await response.text(),
    observedError: observedErrors[0],
    status: response.status,
  };
}

describe("tRPC error serialization", () => {
  it("marks confirmed invalid credentials while preserving their actionable error", async () => {
    const cause = new InvalidCredentialsError();
    const result = await serializeTransportError(
      new TRPCError({ code: "BAD_REQUEST", message: cause.message, cause }),
    );
    const body = JSON.parse(result.body);
    expect(result.status).toBe(400);
    expect(body.error.message).toBe(cause.message);
    expect(body.error.data.handledFailure).toBe("invalid_credentials");
  });

  it.each([503, 200])(
    "retains Kaya HTTP/schema failure %s as reportable despite its legacy credential class",
    async (status) => {
      let upstream: unknown;
      try {
        await signInToKaya("fixture@example.test", "fixture", async () =>
          Response.json({ message: "ok" }, { status }),
        );
      } catch (error) {
        upstream = error;
      }
      expect(upstream).toBeDefined();
      const cause = new ProviderInvalidCredentialsError("Kaya", { cause: upstream });
      const result = await serializeTransportError(
        new TRPCError({ code: "BAD_REQUEST", message: cause.message, cause }),
      );
      expect(JSON.parse(result.body).error.data.handledFailure).toBeUndefined();
    },
  );

  it("retains a malformed Zepp redirect as reportable despite its legacy credential class", async () => {
    let upstream: unknown;
    try {
      await signInToZepp(
        "fixture@example.test",
        "fixture",
        async () =>
          new Response(null, {
            status: 303,
            headers: { location: ZEPP_REGISTRATION_REDIRECT_URI },
          }),
      );
    } catch (error) {
      upstream = error;
    }
    expect(upstream).toBeDefined();
    const cause = new ProviderInvalidCredentialsError("Zepp", { cause: upstream });
    const result = await serializeTransportError(
      new TRPCError({ code: "BAD_REQUEST", message: cause.message, cause }),
    );
    expect(JSON.parse(result.body).error.data.handledFailure).toBeUndefined();
  });

  it("serializes a configuration failure with the feature and support action", async () => {
    const diagnostic = new Error("CLICKHOUSE_URL environment variable is required");
    const testRouter = router({
      running: router({
        dynamicsV2: publicProcedure.query(() => {
          throw diagnostic;
        }),
      }),
    });
    const response = await fetchRequestHandler({
      endpoint: "/api/trpc",
      req: new Request("https://app.example.test/api/trpc/running.dynamicsV2"),
      router: testRouter,
      createContext: () => testContext({ userId: "user-1", timezone: "UTC", sensorStore: {} }),
    });
    expect(response.status).toBe(412);
    const body = await response.json();
    expect(body.error.message).toBe(
      "Running analytics are unavailable because the analytics service is not configured. Contact support.",
    );
    expect(body.error.data.code).toBe("PRECONDITION_FAILED");
    expect(JSON.stringify(body)).not.toContain("CLICKHOUSE_URL");
  });

  it("hides raw SQL and parameters while keeping the original error observable", async () => {
    const databaseError = new Error(
      "Failed query: SELECT user_id FROM fitness.session WHERE id = $1\nparams: private-session",
    );

    const result = await serializeTransportError(databaseError);

    expect(result.status).toBe(500);
    expect(result.body).toContain(safeInternalErrorMessage);
    expect(result.body).not.toContain("SELECT user_id");
    expect(result.body).not.toContain("private-session");
    expect(result.body).not.toContain("params:");
    expect(result.body).toContain('"code":"INTERNAL_SERVER_ERROR"');
    expect(result.body).toContain('"httpStatus":500');
    expect(result.observedError?.cause).toBe(databaseError);
  });

  it("hides Zod issue details from unexpected internal failures", async () => {
    const validationResult = z.uuid().safeParse("rejected-user-id");
    if (validationResult.success) {
      throw new Error("expected the fixture to fail UUID validation");
    }

    const result = await serializeTransportError(validationResult.error);

    expect(result.body).toContain(safeInternalErrorMessage);
    expect(result.body).not.toContain("invalid_format");
    expect(result.body).not.toContain("rejected-user-id");
    expect(result.body).not.toContain("pattern");
    expect(result.observedError?.cause).toBe(validationResult.error);
  });

  it("describes invalid request input without exposing Zod issue details", async () => {
    const validationResult = z.object({ date: z.iso.date() }).safeParse({ date: "tomorrow" });
    if (validationResult.success) {
      throw new Error("expected the fixture to fail date validation");
    }
    const validationError = new TRPCError({
      code: "BAD_REQUEST",
      cause: validationResult.error,
    });

    const result = await serializeTransportError(validationError);

    expect(result.status).toBe(400);
    expect(result.body).toContain("Some information is invalid. Check your entries and try again.");
    expect(result.body).not.toContain("invalid_format");
    expect(result.body).not.toContain("tomorrow");
  });

  it("hides a default internal message even when the error has a cause", async () => {
    const rootCause = new Error("private database failure");
    const defaultError = new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "INTERNAL_SERVER_ERROR",
      cause: rootCause,
    });

    const result = await serializeTransportError(defaultError);

    expect(result.body).toContain(safeInternalErrorMessage);
    expect(result.body).not.toContain(rootCause.message);
    expect(result.observedError).toBe(defaultError);
    expect(result.observedError?.cause).toBe(rootCause);
  });

  it("preserves non-internal error messages", async () => {
    const badRequestCause = new Error("Choose a supported date range.");
    const badRequestError = new TRPCError({
      code: "BAD_REQUEST",
      cause: badRequestCause,
    });

    const result = await serializeTransportError(badRequestError);

    expect(result.status).toBe(400);
    expect(result.body).toContain(badRequestCause.message);
    expect(result.body).not.toContain(safeInternalErrorMessage);
    expect(result.observedError).toBe(badRequestError);
    expect(result.observedError?.cause).toBe(badRequestCause);
  });

  it("preserves explicit actionable internal error messages", async () => {
    const rootCause = new Error("private upstream response");
    const explicitError = new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "The report snapshot could not be created. Please try again.",
      cause: rootCause,
    });

    const result = await serializeTransportError(explicitError);

    expect(result.body).toContain("The report snapshot could not be created. Please try again.");
    expect(result.body).not.toContain(safeInternalErrorMessage);
    expect(result.body).not.toContain(rootCause.message);
    expect(result.observedError).toBe(explicitError);
    expect(result.observedError?.cause).toBe(rootCause);
  });

  it("preserves explicit actionable internal error messages without a cause", async () => {
    const explicitError = new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Reconnect your account and try again.",
    });

    const result = await serializeTransportError(explicitError);

    expect(result.body).toContain("Reconnect your account and try again.");
    expect(result.body).not.toContain(safeInternalErrorMessage);
    expect(result.observedError).toBe(explicitError);
  });
});

describe("requestCacheKey", () => {
  it("preserves the exact legacy key when no contract version is provided", () => {
    expect(requestCacheKey("user-1", "settings.get", { key: "units" }, "UTC")).toBe(
      'user-1:settings.get:UTC:{"key":"units"}',
    );
  });

  it("keeps the user and route path prefix stable for invalidation", () => {
    expect(requestCacheKey("user-1", "settings.get", { key: "units" }, "UTC")).toMatch(
      /^user-1:settings\.get:/,
    );
  });

  it("separates cache entries by request timezone", () => {
    const rawInput = { days: 30 };

    expect(requestCacheKey("user-1", "training.rolling", rawInput, "UTC")).not.toBe(
      requestCacheKey("user-1", "training.rolling", rawInput, "America/Los_Angeles"),
    );
  });

  it("separates cache entries by response contract version", () => {
    const rawInput = { endDate: "2026-07-28" };

    expect(
      requestCacheKey(
        "user-1",
        "mobileDashboard.dashboardV2",
        rawInput,
        "UTC",
        "sleep-need-metadata-v1",
      ),
    ).not.toBe(requestCacheKey("user-1", "mobileDashboard.dashboardV2", rawInput, "UTC"));
  });
});

describe("cached query contract versions", () => {
  afterEach(async () => {
    await queryCache.invalidateAll();
  });

  it("bypasses the prior contract key and then hits the versioned cache", async () => {
    const input = { endDate: "2026-07-28" };
    const resolver = vi.fn(() => "fresh-contract");
    const testRouter = router({
      dashboard: cachedProtectedQuery({
        maxAge: CacheTTL.SHORT,
        keyVersion: "sleep-need-metadata-v1",
      })
        .input(z.object({ endDate: z.string() }))
        .query(resolver),
    });
    const legacyKey = requestCacheKey("user-1", "dashboard", input, "UTC");
    await queryCache.set(legacyKey, "legacy-contract", CacheTTL.SHORT);
    const caller = testRouter.createCaller(
      testContext({
        db: {},
        sensorStore: {},
        userId: "user-1",
        timezone: "UTC",
      }),
    );

    await expect(caller.dashboard(input)).resolves.toBe("fresh-contract");
    await expect(caller.dashboard(input)).resolves.toBe("fresh-contract");
    expect(resolver).toHaveBeenCalledOnce();
  });
  it("scopes cached reads to the current limited access window", async () => {
    const resolveHistory = vi.fn((window: NonNullable<Context["accessWindow"]>) =>
      window.kind === "limited" ? window.startDate : "full-history",
    );
    const testRouter = router({
      history: cachedProtectedQuery({ maxAge: CacheTTL.SHORT }).query(({ ctx }) =>
        resolveHistory(ctx.accessWindow),
      ),
    });
    const context = testContext({ db: {}, sensorStore: {}, userId: "user-1", timezone: "UTC" });
    const firstWeek = testRouter.createCaller({
      ...context,
      accessWindow: {
        kind: "limited",
        paid: false,
        reason: "free_recent_week",
        startDate: "2026-07-22",
        endDateExclusive: "2026-07-29",
      },
    });
    const nextWeek = testRouter.createCaller({
      ...context,
      accessWindow: {
        kind: "limited",
        paid: false,
        reason: "free_recent_week",
        startDate: "2026-07-23",
        endDateExclusive: "2026-07-30",
      },
    });

    await expect(testRouter.createCaller(context).history()).resolves.toBe("full-history");
    await expect(firstWeek.history()).resolves.toBe("2026-07-22");
    await expect(nextWeek.history()).resolves.toBe("2026-07-23");
    await expect(firstWeek.history()).resolves.toBe("2026-07-22");
    expect(resolveHistory).toHaveBeenCalledTimes(3);
  });

  it("rebuilds transient responses even when background completion invalidated before the response returned", async () => {
    const outputSchema = z.object({ pending: z.boolean() });
    let first = true;
    const resolver = vi.fn(async () => {
      const pending = first;
      first = false;
      await queryCache.invalidateByPrefix("user-1:metadata:");
      return { pending };
    });
    const caller = router({
      metadata: cachedProtectedQuery({
        maxAge: CacheTTL.LONG,
        outputSchema,
        shouldCache: (data) => !outputSchema.parse(data).pending,
      })
        .output(outputSchema)
        .query(resolver),
    }).createCaller(testContext({ db: {}, sensorStore: {}, userId: "user-1", timezone: "UTC" }));
    expect(await caller.metadata()).toEqual({ pending: true });
    expect(await caller.metadata()).toEqual({ pending: false });
    expect(await caller.metadata()).toEqual({ pending: false });
    expect(resolver).toHaveBeenCalledTimes(2);
  });
});

describe("requestCacheTtl", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function expectTtlWithinBoundarySearchPrecision(ttl: number, now: Date, nextBoundary: Date) {
    const expectedTtl = nextBoundary.getTime() - now.getTime();

    expect(ttl).toBeGreaterThanOrEqual(expectedTtl);
    expect(ttl).toBeLessThanOrEqual(expectedTtl + 1000);
  }

  it("keeps the configured TTL when the local day boundary is farther away", () => {
    const ttl = requestCacheTtl(
      { maxAge: CacheTTL.LONG, expiresAt: "localDayBoundary" },
      "UTC",
      new Date("2026-07-08T12:00:00.000Z"),
    );

    expect(ttl).toBe(CacheTTL.LONG);
  });

  it("uses the configured TTL when no semantic expiry is requested", () => {
    const ttl = requestCacheTtl(
      { maxAge: CacheTTL.LONG },
      "UTC",
      new Date("2026-07-08T23:45:00.000Z"),
    );

    expect(ttl).toBe(CacheTTL.LONG);
  });

  it("caps the TTL at the next UTC day boundary", () => {
    const now = new Date("2026-07-08T23:45:00.000Z");
    const ttl = requestCacheTtl(
      { maxAge: CacheTTL.LONG, expiresAt: "localDayBoundary" },
      "UTC",
      now,
    );

    expectTtlWithinBoundarySearchPrecision(ttl, now, new Date("2026-07-09T00:00:00.000Z"));
  });

  it("uses the request timezone day boundary", () => {
    const now = new Date("2026-07-09T06:50:00.000Z");
    const ttl = requestCacheTtl(
      { maxAge: CacheTTL.LONG, expiresAt: "localDayBoundary" },
      "America/Los_Angeles",
      now,
    );

    expectTtlWithinBoundarySearchPrecision(ttl, now, new Date("2026-07-09T07:00:00.000Z"));
  });

  it("falls back to the configured TTL for invalid timezones", () => {
    const ttl = requestCacheTtl(
      { maxAge: CacheTTL.LONG, expiresAt: "localDayBoundary" },
      "not-a-timezone",
      new Date("2026-07-08T23:45:00.000Z"),
    );

    expect(ttl).toBe(CacheTTL.LONG);
  });

  it("rethrows unexpected local day boundary calculation errors", () => {
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(() => {
      throw new Error("calendar service unavailable");
    });

    expect(() =>
      requestCacheTtl(
        { maxAge: CacheTTL.LONG, expiresAt: "localDayBoundary" },
        "UTC",
        new Date("2026-07-08T23:45:00.000Z"),
      ),
    ).toThrow("calendar service unavailable");
  });
});

describe("schema-aware cached queries", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });
  const outputSchema = z.object({ count: z.number() });
  function typedCaller(resolver: () => unknown) {
    return router({
      typed: cachedProtectedQuery({ maxAge: CacheTTL.SHORT, outputSchema })
        .output(outputSchema)
        .query(resolver),
    }).createCaller(testContext({ userId: "user-1", timezone: "UTC", db: {}, sensorStore: {} }));
  }
  it("parses a valid cached hit without invoking the resolver", async () => {
    const get = vi.spyOn(queryCache, "get").mockResolvedValue({ count: 3, extra: "discarded" });
    const set = vi.spyOn(queryCache, "set").mockResolvedValue(undefined);
    const resolver = vi.fn(() => ({ count: 9 }));
    expect(await typedCaller(resolver).typed()).toEqual({ count: 3 });
    expect(get).toHaveBeenCalledOnce();
    expect(resolver).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });
  it("reports and evicts malformed cached data then rebuilds through the resolver", async () => {
    vi.spyOn(queryCache, "get").mockResolvedValue({ count: "invalid" });
    const invalidate = vi.spyOn(queryCache, "invalidate").mockResolvedValue(undefined);
    const set = vi.spyOn(queryCache, "set").mockResolvedValue(undefined);
    const resolver = vi.fn(() => ({ count: 7 }));
    expect(await typedCaller(resolver).typed()).toEqual({ count: 7 });
    expect(captureException).toHaveBeenCalledWith(expect.any(z.ZodError));
    expect(invalidate).toHaveBeenCalledWith(requestCacheKey("user-1", "typed", undefined, "UTC"));
    expect(resolver).toHaveBeenCalledOnce();
    expect(set).toHaveBeenCalledWith(
      requestCacheKey("user-1", "typed", undefined, "UTC"),
      { count: 7 },
      CacheTTL.SHORT,
    );
  });
  it("validates cache misses before writing data", async () => {
    vi.spyOn(queryCache, "get").mockResolvedValue(undefined);
    const set = vi.spyOn(queryCache, "set").mockResolvedValue(undefined);
    const caller = typedCaller(() => ({ count: "invalid" }));
    await expect(caller.typed()).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: "Output validation failed",
    });
    expect(set).not.toHaveBeenCalled();
  });
  it("caches a valid miss without reporting or evicting it as malformed", async () => {
    vi.spyOn(queryCache, "get").mockResolvedValue(undefined);
    const invalidate = vi.spyOn(queryCache, "invalidate").mockResolvedValue(undefined);
    const set = vi.spyOn(queryCache, "set").mockResolvedValue(undefined);
    const resolver = vi.fn(() => ({ count: 5 }));
    expect(await typedCaller(resolver).typed()).toEqual({ count: 5 });
    expect(resolver).toHaveBeenCalledOnce();
    expect(captureException).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledWith(
      requestCacheKey("user-1", "typed", undefined, "UTC"),
      { count: 5 },
      CacheTTL.SHORT,
    );
  });
});

describe("HealthKit auth rejection telemetry", () => {
  function expectUuidV4(value: unknown) {
    expect(z.uuid({ version: "v4" }).safeParse(value).success).toBe(true);
  }
  const HEALTHKIT_PROCEDURES = [
    "healthKitSync.recordSync",
    "healthKitSync.deleteQuantitySamples",
    "healthKitSync.pushRunningStepSamples",
    "healthKitSync.pushQuantitySamples",
    "healthKitSync.pushWorkouts",
    "healthKitSync.pushWorkoutRoutes",
    "healthKitSync.pushSleepSamples",
  ] as const;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  function healthKitRejectionRouter() {
    const unreachable = () => protectedProcedure.query(() => "unreachable");
    return router({
      healthKitSync: router({
        recordSync: unreachable(),
        deleteQuantitySamples: unreachable(),
        pushRunningStepSamples: unreachable(),
        pushQuantitySamples: unreachable(),
        pushWorkouts: unreachable(),
        pushWorkoutRoutes: unreachable(),
        pushSleepSamples: unreachable(),
        probe: unreachable(),
      }),
      healthKitSyncEvil: router({
        pushQuantitySamples: unreachable(),
      }),
      settings: router({
        get: unreachable(),
      }),
    });
  }

  async function requestProcedure(
    path: string,
    overrides: Partial<Context> = {},
    testRouter: AnyRouter = healthKitRejectionRouter(),
  ) {
    const response = await fetchRequestHandler({
      endpoint: "/api/trpc",
      req: new Request(`http://localhost/api/trpc/${path}`),
      router: testRouter,
      createContext: () =>
        testContext({
          userId: null,
          timezone: "UTC",
          db: {},
          sensorStore: {},
          ...overrides,
        }),
    });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
  }

  function healthKitRejectionLogs() {
    return vi
      .mocked(logger.info)
      .mock.calls.filter(([message]) => message === "healthkit_auth_rejected");
  }

  it.each(HEALTHKIT_PROCEDURES)(
    "adds a rejection id and exact structured log for %s",
    async (path) => {
      const result = await requestProcedure(path, {
        healthKitAuthRejectionReason: "expired",
        healthKitAuthSessionSource: "cookie",
      });

      expect(result.status).toBe(401);
      expect(result.body.error.data.code).toBe("UNAUTHORIZED");
      const rejectionId = result.body.error.data.healthKitRejectionId;
      expectUuidV4(rejectionId);
      expect(result.body.error.data.healthKitAuthRejectionReason).toBeUndefined();
      expect(result.body.error.data.healthKitAuthSessionSource).toBeUndefined();
      expect(result.text).not.toContain("expired");

      const logs = healthKitRejectionLogs();
      expect(logs).toHaveLength(1);
      expect(logs[0]?.[1]).toEqual({
        event: "healthkit_auth_rejected",
        healthKitRejectionId: rejectionId,
        procedure: path,
        healthKitAuthRejectionReason: "expired",
        healthKitAuthSessionSource: "cookie",
      });
    },
  );

  it("mints a distinct rejection id for each rejection", async () => {
    const overrides: Partial<Context> = {
      healthKitAuthRejectionReason: "unrecognized_or_revoked",
      healthKitAuthSessionSource: "bearer",
    };

    const first = await requestProcedure("healthKitSync.pushQuantitySamples", overrides);
    const second = await requestProcedure("healthKitSync.pushQuantitySamples", overrides);

    const firstId = first.body.error.data.healthKitRejectionId;
    const secondId = second.body.error.data.healthKitRejectionId;
    expectUuidV4(firstId);
    expectUuidV4(secondId);
    expect(secondId).not.toBe(firstId);
    expect(
      healthKitRejectionLogs().map(([, attributes]) => attributes.healthKitRejectionId),
    ).toEqual([firstId, secondId]);
  });

  it("stays silent when the context has no rejection reason or is authenticated", async () => {
    const missingReason = await requestProcedure("healthKitSync.recordSync", {
      healthKitAuthSessionSource: "none",
    });
    expect(missingReason.status).toBe(401);
    expect(missingReason.body.error.data.healthKitRejectionId).toBeUndefined();

    const authenticated = await requestProcedure("healthKitSync.recordSync", {
      userId: "user-1",
      healthKitAuthRejectionReason: "expired",
      healthKitAuthSessionSource: "cookie",
    });
    expect(authenticated.status).toBe(200);
    expect(healthKitRejectionLogs()).toHaveLength(0);
  });

  it.each(["settings.get", "healthKitSyncEvil.pushQuantitySamples", "healthKitSync.probe"])(
    "stays silent for non-allowlisted UNAUTHORIZED procedure %s",
    async (path) => {
      const result = await requestProcedure(path, {
        healthKitAuthRejectionReason: "expired",
        healthKitAuthSessionSource: "cookie",
      });

      expect(result.status).toBe(401);
      expect(result.body.error.data.code).toBe("UNAUTHORIZED");
      expect(result.body.error.data.healthKitRejectionId).toBeUndefined();
      expect(healthKitRejectionLogs()).toHaveLength(0);
    },
  );

  it("stays silent for allowlisted procedures rejected with a non-UNAUTHORIZED code", async () => {
    const forbiddenRouter = router({
      healthKitSync: router({
        pushQuantitySamples: publicProcedure.query(() => {
          throw new TRPCError({ code: "FORBIDDEN", message: "Not allowed" });
        }),
      }),
    });

    const result = await requestProcedure(
      "healthKitSync.pushQuantitySamples",
      {
        healthKitAuthRejectionReason: "expired",
        healthKitAuthSessionSource: "cookie",
      },
      forbiddenRouter,
    );

    expect(result.body.error.data.code).toBe("FORBIDDEN");
    expect(result.body.error.data.healthKitRejectionId).toBeUndefined();
    expect(healthKitRejectionLogs()).toHaveLength(0);
  });
});

describe("clickhouse.queue_wait procedure attribution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("attributes queued concurrent siblings and omits procedure outside tRPC", async () => {
    const delegate = makeMockSensorStore();
    const limitedStore = new LimitedActivitySensorStore(delegate, 1);
    const testRouter = router({
      first: publicProcedure.query(({ ctx }) => ctx.sensorStore.getActivitySummaries([])),
      second: publicProcedure.query(({ ctx }) => ctx.sensorStore.getActivitySummaries([])),
    });
    const caller = testRouter.createCaller(
      testContext({ userId: "user-1", timezone: "UTC", sensorStore: limitedStore }),
    );

    await Promise.all([caller.first(), caller.second()]);

    const queueLogs = vi
      .mocked(logger.info)
      .mock.calls.filter(([message]) => message === "clickhouse.queue_wait");
    expect(queueLogs.map(([, attributes]) => attributes?.procedure)).toEqual(["first", "second"]);
    expect(queueLogs[1]?.[1]?.active).toBe(1);

    vi.mocked(logger.info).mockClear();
    await limitedStore.getActivitySummaries([]);
    const directLog = vi.mocked(logger.info).mock.calls[0];
    expect(directLog?.[0]).toBe("clickhouse.queue_wait");
    expect(directLog?.[1]).not.toHaveProperty("procedure");
  });
});

describe("slow-request timing for overlapping siblings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await queryCache.invalidateAll();
  });

  it("records sync.providers cache hit and miss timings without cache keys", async () => {
    vi.spyOn(Date, "now").mockReturnValueOnce(1000).mockReturnValueOnce(1010).mockReturnValue(1030);
    const performanceTimes = [0, 10, 17, 20, 30, 40, 45, 50];
    vi.spyOn(performance, "now").mockImplementation(() => performanceTimes.shift() ?? 50);
    const timing = new TrpcTiming();
    await queryCache.set(
      requestCacheKey("user-1", "sync.providers", { key: "synthetic-private-cache-input" }, "UTC"),
      "cached-hit",
      CacheTTL.SHORT,
    );
    const resolver = vi.fn(({ input }: { input: { key: string } }) => input.key);
    const caller = router({
      sync: router({
        providers: cachedProtectedQuery({ maxAge: CacheTTL.SHORT })
          .input(z.object({ key: z.string() }))
          .query(resolver),
      }),
    }).createCaller(timingContext(timing));

    await expect(caller.sync.providers({ key: "synthetic-private-cache-input" })).resolves.toBe(
      "cached-hit",
    );
    await expect(caller.sync.providers({ key: "miss" })).resolves.toBe("miss");
    timing.finish(1000, 200);

    const record = vi
      .mocked(logger.info)
      .mock.calls.find(([event]) => event === "trpc.slow_request")?.[1];
    const procedures = procedureRecordsSchema.parse(JSON.parse(String(record?.procedures)));
    const milliseconds = expect.any(Number);
    expect(procedures).toMatchObject([
      { providerCache: { hit: true, lookupMs: 7 } },
      {
        providerCache: { hit: false, lookupMs: 5 },
        postgresReads: [],
        eventLoop: {
          durationMs: milliseconds,
          activeMs: milliseconds,
          maxTickLatenessMs: milliseconds,
        },
      },
    ]);
    expect(procedures[0]).not.toHaveProperty("eventLoop");
    expect(procedures[0]).not.toHaveProperty("postgresReads");
    expect(JSON.stringify(record)).not.toContain("synthetic-private-cache-input");
  });

  it("records overlapping cache hits and live calls without input or metadata", async () => {
    const secret = "synthetic-sensitive-input";
    const metadata = "synthetic-sensitive-metadata";
    const input = { secret, metadata };
    const inputSchema = z.object({ secret: z.string(), metadata: z.string() });
    await queryCache.set(
      requestCacheKey("user-1", "cached", input, "UTC"),
      "cached-value",
      CacheTTL.SHORT,
    );

    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    now = 1010;
    timing.finishContext();
    let releaseLive!: () => void;
    const liveGate = new Promise<void>((resolve) => {
      releaseLive = resolve;
    });
    const cachedResolver = vi.fn(() => "resolver-ran");
    const caller = router({
      cached: cachedProtectedQuery({ maxAge: CacheTTL.SHORT })
        .input(inputSchema)
        .query(cachedResolver),
      live: protectedProcedure.input(inputSchema).query(async () => {
        now = 1080;
        await liveGate;
        now = 1150;
        return "live-value";
      }),
    }).createCaller(
      testContext({
        db: {},
        sensorStore: {},
        userId: "user-1",
        timezone: "UTC",
        trpcTiming: timing,
      }),
    );

    const cachedPromise = caller.cached(input);
    const livePromise = caller.live(input);
    const pair = Promise.all([cachedPromise, livePromise]);
    await expect(cachedPromise).resolves.toBe("cached-value");
    releaseLive();
    await expect(pair).resolves.toEqual(["cached-value", "live-value"]);
    expect(cachedResolver).not.toHaveBeenCalled();

    timing.finish(1000, 200);

    const slowLogs = vi
      .mocked(logger.info)
      .mock.calls.filter(([message]) => message === "trpc.slow_request");
    expect(slowLogs).toHaveLength(1);
    expect(slowLogs[0]?.[1]).toEqual({
      totalMs: 200,
      contextMs: 10,
      sessionMs: 0,
      tailMs: 50,
      omittedCount: 0,
      procedures: JSON.stringify([
        { procedure: "cached", offsetMs: 10, durationMs: 70, outcome: "ok" },
        { procedure: "live", offsetMs: 10, durationMs: 140, outcome: "ok" },
      ]),
    });
    const emitted = JSON.stringify(slowLogs[0]?.[1]);
    expect(emitted).not.toContain(secret);
    expect(emitted).not.toContain(metadata);
  });

  it("records a rejected procedure execution as an error", async () => {
    const timing = new TrpcTiming();
    const record = vi.spyOn(timing, "recordProcedure");
    vi.spyOn(activeProcedure, "run").mockRejectedValueOnce(
      new Error("synthetic execution failure"),
    );
    const caller = router({
      example: publicProcedure.query(() => "unreachable"),
    }).createCaller(testContext({ trpcTiming: timing }));
    await expect(caller.example()).rejects.toThrow("synthetic execution failure");
    expect(record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ path: "example", isQuery: true, timing }),
      false,
    );
  });

  it.each([149, 150])("applies the 150ms gate to mutation-only requests (%sms)", async (total) => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    now = 1010;
    timing.finishContext();
    const caller = router({
      mutate: publicProcedure.mutation(() => {
        now = 1130;
        return "ok";
      }),
    }).createCaller(testContext({ trpcTiming: timing }));
    await expect(caller.mutate()).resolves.toBe("ok");
    timing.finish(1000, total);
    const slowLogs = vi
      .mocked(logger.info)
      .mock.calls.filter(([message]) => message === "trpc.slow_request");
    if (total === 149) {
      expect(slowLogs).toEqual([]);
    } else {
      expect(slowLogs).toEqual([
        [
          "trpc.slow_request",
          {
            totalMs: 150,
            contextMs: 10,
            sessionMs: 0,
            tailMs: 20,
            omittedCount: 0,
            procedures: JSON.stringify([
              { procedure: "mutate", offsetMs: 10, durationMs: 120, outcome: "ok" },
            ]),
          },
        ],
      ]);
    }
  });

  it.each([149, 200])(
    "isolates syncStatusTiming between overlapping calls and emits sanitized summary (%sms)",
    async (total) => {
      let now = 1000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const timing = new TrpcTiming();
      now = 1010;
      timing.finishContext();

      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });

      const caller = router({
        sync: router({
          syncStatus: protectedProcedure
            .input(z.object({ id: z.string() }))
            .query(async ({ ctx, input }) => {
              const timingObj = ctx.syncStatusTiming;
              if (!timingObj) throw new Error("syncStatusTiming should be provided");
              if (input.id === "first") {
                const state = activeProcedure.getStore();
                if (!state) throw new Error("activeProcedure store should be present");
                expect(state.timing).toBe(timing);
                timing.readStarted();
                timing.recordRead(state, { offsetMs: 0, waitMs: 1, postAdmissionMs: 2 });
                await firstGate;
                timingObj.lookupMs = 111;
                timingObj.status = "completed";
              } else {
                timingObj.lookupMs = 0;
                timingObj.status = "running";
              }
              return input.id;
            }),
          other: protectedProcedure.query(({ ctx }) => {
            expect(ctx.syncStatusTiming).toBeUndefined();
            return "other";
          }),
        }),
      }).createCaller(testContext({ trpcTiming: timing, userId: "user-1", timezone: "UTC" }));

      const firstPromise = caller.sync.syncStatus({ id: "first" });
      await caller.sync.other();
      const secondPromise = caller.sync.syncStatus({ id: "second" });
      await secondPromise;
      now = 1000 + total;
      releaseFirst();
      await firstPromise;

      timing.finish(1000, total);

      const slowLogs = vi
        .mocked(logger.info)
        .mock.calls.filter(([message]) => message === "trpc.slow_request");
      expect(slowLogs).toHaveLength(1);
      const procedures = JSON.parse(String(slowLogs[0]?.[1]?.procedures));
      expect(procedures).toEqual([
        { procedure: "sync.other", offsetMs: 10, durationMs: 0, outcome: "ok" },
        {
          procedure: "sync.syncStatus",
          offsetMs: 10,
          durationMs: 0,
          outcome: "ok",
          syncStatus: { lookupMs: 0, status: "running" },
        },
        {
          procedure: "sync.syncStatus",
          offsetMs: 10,
          durationMs: total - 10,
          outcome: "ok",
          syncStatus: { lookupMs: 111, status: "completed" },
          clickhouseReads: [{ offsetMs: 0, waitMs: 1, postAdmissionMs: 2 }],
        },
      ]);
      const emitted = JSON.stringify(slowLogs[0]?.[1]);
      expect(emitted).not.toContain("first");
      expect(emitted).not.toContain("second");
    },
  );
});
