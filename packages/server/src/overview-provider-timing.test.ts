import {
  activePostgresReadTiming,
  recordPostgresClientRelease,
  startPostgresCheckout,
} from "dofek/db/pool-read-timing";
import { Client } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { logger } from "./logger.ts";
import {
  mixedOverviewProviderTransportMode,
  postgresResolverTimingFields,
  projectOverviewProviderTransportMode,
  providerTimingFields,
  recordSyncProvidersTiming,
} from "./overview-provider-timing.ts";
import { dailyMetricsRouter } from "./routers/daily-metrics.ts";
import { syncRouter } from "./routers/sync.ts";
import * as syncHelpers from "./routers/sync-helpers.ts";
import {
  createTestCallerFactory,
  makeMockSensorStore,
  makeTestCaller,
} from "./routers/test-helpers.ts";
import { CacheTTL, cachedProtectedQuery, router } from "./trpc.ts";
import { activeProcedure, type ProcedureTiming, TrpcTiming } from "./trpc-timing.ts";

vi.mock("dofek/jobs/queues", async (importOriginal) => ({
  ...(await importOriginal<typeof import("dofek/jobs/queues")>()),
  getSyncQueue: vi.fn(() => ({ getJob: vi.fn(), getJobs: vi.fn() })),
}));

describe("Overview provider timing", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    [null, "dailyMetrics.trends", "buffered"],
    [null, "dailyMetrics.hrvBaseline", "buffered"],
    ["application/jsonl", "dailyMetrics.trends", "streamed"],
    ["application/jsonl", "dailyMetrics.hrvBaseline", "streamed"],
  ] as const)("classifies mixed batch %s with %s", (accept, overview, expected) => {
    const mode = projectOverviewProviderTransportMode({ isBatchCall: true, accept });
    expect(mixedOverviewProviderTransportMode(mode, ["sync.providers", overview])).toBe(expected);
  });

  const overviewPaths = ["dailyMetrics.trends", "dailyMetrics.hrvBaseline", "insights.compute"];
  const duplicateScreen = ["overview", "hidden"];
  it.each([
    [
      "overview",
      "application/jsonl",
      [...overviewPaths, "sibling", "dailyMetrics.trends"],
      "overview",
    ],
    ["hidden", "application/jsonl", overviewPaths, "hidden"],
    ["other", "application/jsonl", overviewPaths, "other"],
    ["overview", null, overviewPaths, undefined],
    [
      "overview",
      "application/jsonl",
      overviewPaths.filter((path) => path !== "dailyMetrics.trends"),
      undefined,
    ],
    [
      "overview",
      "application/jsonl",
      overviewPaths.filter((path) => path !== "dailyMetrics.hrvBaseline"),
      undefined,
    ],
    [
      "overview",
      "application/jsonl",
      overviewPaths.filter((path) => path !== "insights.compute"),
      undefined,
    ],
    ["untrusted-overview-value", "application/jsonl", overviewPaths, undefined],
    ["overview,hidden", "application/jsonl", overviewPaths, undefined],
    [duplicateScreen, "application/jsonl", overviewPaths, undefined],
    [undefined, "application/jsonl", overviewPaths, undefined],
  ] as const)(
    "logs Overview screen %s for procedure case %#",
    (screen, accept, paths, expected) => {
      const info = vi.spyOn(logger, "info").mockImplementation(() => {});
      const timing = new TrpcTiming(undefined, { isBatchCall: true, accept }, screen);
      timing.finishContext();
      for (const path of paths) {
        timing.recordProcedure({ path, startedAt: timing.contextStartedAt, isQuery: true }, true);
      }
      timing.finish(timing.contextStartedAt, 200);

      const record = info.mock.calls.find(([event]) => event === "trpc.slow_request")?.[1];
      expect(record).toBeDefined();
      expect(record?.overviewScreen).toBe(expected);
      if (screen === "untrusted-overview-value") {
        expect(JSON.stringify(record)).not.toContain(screen);
      }
    },
  );

  it("does not project transport for a single request", () => {
    expect(
      projectOverviewProviderTransportMode({ isBatchCall: false, accept: "application/jsonl" }),
    ).toBeUndefined();
  });

  it.each([
    [undefined, ["sync.providers", "dailyMetrics.trends"]],
    ["streamed", ["dailyMetrics.trends"]],
    ["buffered", ["sync.providers", "sync.syncStatus"]],
    ["streamed", ["unrelated.procedure"]],
  ] as const)("omits transport mode for %s and paths %j", (mode, paths) => {
    expect(mixedOverviewProviderTransportMode(mode, paths)).toBeUndefined();
  });

  it("projects fixed provider fields and snapshots sub-500 resolver timing", () => {
    const cacheTiming = {
      hit: false,
      lookupMs: 7,
      cacheKey: "synthetic-private-cache-key",
    };
    const resolverTiming = {
      readsMs: 400,
      lastCompletedRead: "pushUpdateSummaryMs" as const,
      pushUpdateSummaryMs: 210,
      privateValue: "synthetic-private-provider-value",
    };
    const state: ProcedureTiming = {
      path: "sync.providers",
      startedAt: 0,
      isQuery: true,
      providerCache: cacheTiming,
    };
    recordSyncProvidersTiming(state, resolverTiming);
    resolverTiming.readsMs = 900;

    expect(
      JSON.parse(
        JSON.stringify({
          provider: providerTimingFields(state),
        }),
      ),
    ).toEqual({
      provider: {
        providerCache: { hit: false, lookupMs: 7 },
        syncProvidersTiming: {
          readsMs: 400,
          lastCompletedRead: "pushUpdateSummaryMs",
          pushUpdateSummaryMs: 210,
        },
      },
    });
  });

  it("records a fixed resolver snapshot in the active provider procedure", async () => {
    const state: ProcedureTiming = { path: "sync.providers", startedAt: 0, isQuery: true };
    const timing = { readsMs: 4, privateValue: "synthetic-private-value" };
    await activeProcedure.run(state, async () => {
      recordSyncProvidersTiming(activeProcedure.getStore(), timing);
      await Promise.resolve();
      timing.readsMs = 900;
    });
    expect(state.syncProvidersTiming).toEqual({ readsMs: 4 });
  });

  it("does not record provider timing for an absent or unrelated procedure", () => {
    const timing = { readsMs: 4 };
    const state: ProcedureTiming = { path: "dailyMetrics.trends", startedAt: 0, isQuery: true };
    recordSyncProvidersTiming(undefined, timing);
    recordSyncProvidersTiming(state, timing);
    expect(state.syncProvidersTiming).toBeUndefined();
  });

  it("projects provider timing fields only for sync.providers", () => {
    const cache = { hit: true, lookupMs: 2, privateValue: "synthetic-cache-value" };
    const stages = { readsMs: 4, privateValue: "synthetic-stage-value" };
    const base = { path: "sync.providers", startedAt: 0, isQuery: true };
    const unrelated: ProcedureTiming = {
      ...base,
      path: "dailyMetrics.trends",
      providerCache: cache,
      syncProvidersTiming: stages,
    };
    expect(providerTimingFields(unrelated)).toBeUndefined();
    expect(providerTimingFields({ ...base, providerCache: cache })).toEqual({
      providerCache: { hit: true, lookupMs: 2 },
      syncProvidersTiming: undefined,
    });
    expect(providerTimingFields({ ...base, syncProvidersTiming: stages })).toEqual({
      providerCache: undefined,
      syncProvidersTiming: { readsMs: 4 },
    });
    expect(
      providerTimingFields({ ...base, providerCache: cache, syncProvidersTiming: stages }),
    ).toEqual({ providerCache: { hit: true, lookupMs: 2 }, syncProvidersTiming: { readsMs: 4 } });
  });

  it("projects only numeric PostgreSQL and event-loop fields for allowlisted paths", () => {
    const state = {
      path: "processing.status",
      postgresReads: [
        {
          dispatchOffsetMs: 3,
          checkoutMs: 8,
          heldMs: 21,
          idleCount: 2,
          waitingCount: 0,
          sql: "synthetic-private-sql",
        },
      ],
      eventLoop: {
        durationMs: 40,
        activeMs: 2,
        maxTickLatenessMs: 1,
        privateValue: "synthetic-private-value",
      },
    };
    expect(postgresResolverTimingFields(state)).toEqual({
      postgresReads: [
        {
          dispatchOffsetMs: 3,
          checkoutMs: 8,
          heldMs: 21,
          idleCount: 2,
          waitingCount: 0,
        },
      ],
      eventLoop: { durationMs: 40, activeMs: 2, maxTickLatenessMs: 1 },
    });
    expect(postgresResolverTimingFields({ ...state, path: "sync.activeSyncs" })).toBeUndefined();
    expect(postgresResolverTimingFields({ ...state, path: "dailyMetrics.trends" })).toBeUndefined();
    expect(postgresResolverTimingFields({ ...state, path: "insights.findings" })).toBeUndefined();
    for (const path of [
      "sync.providers",
      "sync.logs",
      "providerDetail.logs",
      "processing.status",
      "processing.alerts",
    ]) {
      expect(postgresResolverTimingFields({ ...state, path })).toBeDefined();
    }
  });

  it("projects baseline query and row-processing timing from the actual timed procedure", async () => {
    const sensitive = "synthetic-private-baseline-query";
    const client = Object.assign(new Client(), { release: vi.fn() });
    const execute = vi.fn(async () => {
      const checkedOut = startPostgresCheckout({ idleCount: 2, waitingCount: 0 });
      checkedOut?.(client);
      const reads = activePostgresReadTiming.getStore()?.postgresReads;
      if (reads?.[0]) Object.assign(reads[0], { query: sensitive });
      recordPostgresClientRelease(client);
      return [];
    });
    const timing = new TrpcTiming();
    const info = vi.spyOn(logger, "info");
    const createCaller = createTestCallerFactory(router({ dailyMetrics: dailyMetricsRouter }));
    const caller = createCaller({
      db: { execute },
      sensorStore: makeMockSensorStore(),
      userId: "synthetic-user",
      timezone: "UTC",
      cacheMode: "refresh",
      trpcTiming: timing,
    });

    await expect(
      caller.dailyMetrics.hrvBaseline({ days: 1, endDate: "2026-10-10" }),
    ).resolves.toEqual([]);
    timing.finish(0, 200);

    const record = info.mock.calls.find(([event]) => event === "trpc.slow_request")?.[1];
    const procedures = z
      .array(z.record(z.string(), z.unknown()))
      .parse(JSON.parse(String(record?.procedures)));
    expect(procedures).toContainEqual(
      expect.objectContaining({
        procedure: "dailyMetrics.hrvBaseline",
        baselineRowProcessingMs: expect.any(Number),
        postgresReads: [
          expect.objectContaining({
            checkoutMs: expect.any(Number),
            heldMs: expect.any(Number),
            idleCount: 2,
            waitingCount: 0,
          }),
        ],
      }),
    );
    expect(JSON.stringify(record)).not.toContain(sensitive);
  });

  it("times only allowlisted cache misses with request timing enabled", async () => {
    const observedStores: unknown[] = [];
    const failure = new Error("synthetic resolver failure");
    const sensitive = "synthetic-private-query-fragment";
    const pool = { idleCount: 1, waitingCount: 0 };
    let completeLate: (() => void) | undefined;
    const resolver = ({ input }: { input: { mode: "read" | "fail" } }) => {
      observedStores.push(activePostgresReadTiming.getStore());
      if (input.mode === "fail") {
        const completeFirst = startPostgresCheckout(pool);
        const completeSecond = startPostgresCheckout(pool);
        const reads = activePostgresReadTiming.getStore()?.postgresReads;
        if (reads) {
          Object.assign(reads[0], { query: sensitive });
          Object.assign(reads[1], { query: sensitive });
        }
        completeFirst?.();
        completeLate = completeSecond;
        throw failure;
      }
      startPostgresCheckout(pool)?.();
      return "ok";
    };
    const inputSchema = z.object({ mode: z.enum(["read", "fail"]) });
    const cachePolicy = { maxAge: CacheTTL.SHORT };
    const createCaller = createTestCallerFactory(
      router({
        sync: router({
          providers: cachedProtectedQuery(cachePolicy).input(inputSchema).query(resolver),
        }),
        misc: router({
          read: cachedProtectedQuery(cachePolicy).input(inputSchema).query(resolver),
        }),
      }),
    );
    const context = {
      db: {},
      sensorStore: makeMockSensorStore(),
      timezone: "UTC",
      cacheMode: "refresh",
    } as const;
    const timedCaller = createCaller({
      ...context,
      userId: "timed-user",
      trpcTiming: new TrpcTiming(),
    });
    await expect(timedCaller.sync.providers({ mode: "read" })).resolves.toBe("ok");

    const callerWithoutTiming = createCaller({ ...context, userId: "without-timing-user" });
    await expect(callerWithoutTiming.sync.providers({ mode: "read" })).resolves.toBe("ok");

    const unrelatedCaller = createCaller({
      ...context,
      userId: "unrelated-user",
      trpcTiming: new TrpcTiming(),
    });
    await expect(unrelatedCaller.misc.read({ mode: "read" })).resolves.toBe("ok");

    expect(observedStores[0]).toMatchObject({ postgresReads: [{ idleCount: 1, waitingCount: 0 }] });
    expect(observedStores[1]).toBeUndefined();
    expect(observedStores[2]).toBeUndefined();
    const info = vi.spyOn(logger, "info");
    const failedTiming = new TrpcTiming();
    const failedCaller = createCaller({
      ...context,
      userId: "failed-user",
      trpcTiming: failedTiming,
    });
    await expect(failedCaller.sync.providers({ mode: "fail" })).rejects.toMatchObject({
      cause: failure,
      message: failure.message,
    });
    completeLate?.();
    failedTiming.finish(0, 200);

    const failedRecord = info.mock.calls.find(([event]) => event === "trpc.slow_request")?.[1];
    expect(JSON.parse(String(failedRecord?.procedures))).toEqual([
      {
        procedure: "sync.providers",
        offsetMs: expect.any(Number),
        durationMs: expect.any(Number),
        outcome: "error",
        providerCache: { hit: false, lookupMs: expect.any(Number) },
        postgresReads: [
          {
            dispatchOffsetMs: expect.any(Number),
            checkoutMs: expect.any(Number),
            idleCount: 1,
            waitingCount: 0,
          },
          {
            dispatchOffsetMs: expect.any(Number),
            idleCount: 1,
            waitingCount: 0,
          },
        ],
        eventLoop: {
          durationMs: expect.any(Number),
          activeMs: expect.any(Number),
          maxTickLatenessMs: expect.any(Number),
        },
      },
    ]);
    expect(JSON.stringify(failedRecord)).not.toContain(sensitive);
  });

  it("records provider registration timing through the nested sync router on failure", async () => {
    const ensureProvidersRegistered = vi
      .spyOn(syncHelpers, "ensureProvidersRegistered")
      .mockRejectedValueOnce(new Error("synthetic provider registration failure"));
    const timing = new TrpcTiming();
    const recordProcedure = vi.spyOn(timing, "recordProcedure");
    const createCaller = createTestCallerFactory(router({ sync: syncRouter }));
    try {
      const { caller } = makeTestCaller(createCaller, [], (db) => ({
        accountErasureRestoreLedger: {
          findIntent: async () => null,
          listIntentReferences: async () => [],
          listIntentsForIdentities: async () => [],
          recordIntent: async () => undefined,
        },
        db,
        sensorStore: makeMockSensorStore(),
        userId: "synthetic-user",
        timezone: "UTC",
        cacheMode: "refresh" as const,
        trpcTiming: timing,
      }));
      await expect(caller.sync.providers()).rejects.toThrow(
        "synthetic provider registration failure",
      );
      expect(recordProcedure).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "sync.providers",
          syncProvidersTiming: expect.objectContaining({ registrationMs: expect.any(Number) }),
        }),
        false,
      );
    } finally {
      ensureProvidersRegistered.mockRestore();
      recordProcedure.mockRestore();
    }
  });
});
