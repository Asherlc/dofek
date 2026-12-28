import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mixedOverviewProviderTransportMode,
  postgresResolverTimingFields,
  projectOverviewProviderTransportMode,
  providerTimingFields,
  recordSyncProvidersTiming,
} from "./overview-provider-timing.ts";
import { syncRouter } from "./routers/sync.ts";
import * as syncHelpers from "./routers/sync-helpers.ts";
import {
  createTestCallerFactory,
  makeMockSensorStore,
  makeTestCaller,
} from "./routers/test-helpers.ts";
import { router } from "./trpc.ts";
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
      lastCompletedRead: "lastSyncTimesMs" as const,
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
        syncProvidersTiming: { readsMs: 400, lastCompletedRead: "lastSyncTimesMs" },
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
