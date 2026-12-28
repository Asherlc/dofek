import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { activityChartReadTiming } from "./activity-chart-read-timing.ts";
import type {
  ActivitySensorQueryOptions,
  ActivitySensorStore,
  ActivitySensorWindow,
} from "./activity-repository.ts";
import type { StreamPointRow } from "./activity-sensor-types.ts";

const { mockLoggerInfo, mockSpan, mockStartActiveSpan } = vi.hoisted(() => {
  const span = {
    end: vi.fn(),
    setAttribute: vi.fn(),
  };
  return {
    mockLoggerInfo: vi.fn(),
    mockSpan: span,
    mockStartActiveSpan: vi.fn((_name, callback) => callback(span)),
  };
});

vi.mock("@opentelemetry/api", () => ({
  trace: {
    getTracer: vi.fn(() => ({
      startActiveSpan: mockStartActiveSpan,
    })),
  },
}));

vi.mock("../logger.ts", () => ({
  logger: {
    info: mockLoggerInfo,
  },
}));

import { activeProcedure, type ProcedureTiming, TrpcTiming } from "../trpc-timing.ts";
import { LimitedActivitySensorStore } from "./limited-activity-sensor-store.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

function makeSensorWindow(): ActivitySensorWindow {
  return {
    activityId: "activity-1",
    userId: "user-1",
    startedAt: "2026-03-01T10:00:00Z",
    endedAt: "2026-03-01T11:00:00Z",
    memberActivityIds: [],
  };
}

function makeDelegate(overrides: Partial<ActivitySensorStore>): ActivitySensorStore {
  return {
    query: vi.fn().mockResolvedValue([]),
    getActivitySummaries: vi.fn().mockResolvedValue([]),
    getStream: vi.fn().mockResolvedValue([]),
    getHeartRateZoneSeconds: vi.fn().mockResolvedValue([]),
    getPowerZoneSeconds: vi.fn().mockResolvedValue([]),
    getPowerCurveSamples: vi.fn().mockResolvedValue([]),
    getNormalizedPowerSamples: vi.fn().mockResolvedValue([]),
    getVo2MaxEstimates: vi.fn().mockResolvedValue([]),
    getHeartRateCurveRows: vi.fn().mockResolvedValue([]),
    getPaceCurveRows: vi.fn().mockResolvedValue([]),
    refreshBodyMeasurements: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe("LimitedActivitySensorStore", () => {
  beforeEach(() => mockLoggerInfo.mockClear());

  it("correlates only the owning daily trends duration read and skips its coalesced caller", async () => {
    const query = vi.fn().mockResolvedValue([{ value: 1 }]);
    const store = new LimitedActivitySensorStore(makeDelegate({ query }), 1);
    const timing = new TrpcTiming();
    const queryTiming = {};
    const state: ProcedureTiming = {
      path: "dailyMetrics.trends",
      timing,
      startedAt: Date.now(),
      isQuery: true,
      dailyMetricsTrends: { sleepDurationRead: queryTiming },
    };
    const schema = z.object({ value: z.number() });
    const sql = "SELECT 1 AS value";

    await activeProcedure.run(state, () =>
      activityChartReadTiming.run({ queryTiming }, async () => {
        await Promise.all([store.query(schema, sql), store.query(schema, sql)]);
      }),
    );
    await activeProcedure.run(state, () =>
      activityChartReadTiming.run({ queryTiming: {} }, () => store.query(schema, sql)),
    );
    await activeProcedure.run(state, () => store.query(schema, "SELECT 2 AS value"));

    expect(query).toHaveBeenCalledTimes(3);
    const coalescedReadId = query.mock.calls[0]?.[3]?.queryId;
    expect(z.uuid({ version: "v4" }).safeParse(coalescedReadId).success).toBe(true);
    expect(query.mock.calls[1]?.[3]).toEqual({});
    expect(state.clickhouseReads?.map((read) => read.queryId)).toEqual([
      coalescedReadId,
      undefined,
      undefined,
    ]);
  });

  it.each([
    "recovery.sleepAnalytics",
    "recovery.sleepConsistency",
    "sleep.stagesByDate",
    "mobileDashboard.dashboardV2",
    "sleep.lateWorkouts",
  ])(
    "correlates coalesced and subsequent reads for %s without exposing inputs or results",
    async (path) => {
      const firstRows = deferred<Array<{ value: string; queryId: string }>>();
      const firstStarted = deferred<void>();
      const query = vi
        .fn()
        .mockImplementationOnce(() => {
          firstStarted.resolve();
          return firstRows.promise;
        })
        .mockResolvedValue([{ value: "synthetic response", queryId: "response-supplied-id" }]);
      const delegate = makeDelegate({ query });
      const store = new LimitedActivitySensorStore(delegate, 1);
      const timing = new TrpcTiming();
      const state: ProcedureTiming = { path, timing, startedAt: Date.now(), isQuery: true };
      const schema = z.object({ value: z.string() });
      const sql = "SELECT {sqlSentinel:String} AS value";
      const params = { sqlSentinel: "synthetic parameter", queryId: "caller-supplied-id" };
      const options = { readStage: "types" as const, queryId: "caller-supplied-id" };

      await activeProcedure.run(state, async () => {
        const first = store.query(schema, sql, params, options);
        const coalesced = store.query(schema, sql, params, options);
        await firstStarted.promise;
        firstRows.resolve([{ value: "synthetic response", queryId: "response-supplied-id" }]);
        await Promise.all([first, coalesced]);
        await store.query(schema, sql, params, options);
      });
      timing.recordProcedure(state, true);
      timing.finish(state.startedAt, 150);

      const readIds = state.clickhouseReads?.map((read) => read.queryId) ?? [];
      expect(readIds).toHaveLength(2);
      for (const [index, readId] of readIds.entries()) {
        expect(z.uuid({ version: "v4" }).safeParse(readId).success).toBe(true);
        expect(query).toHaveBeenNthCalledWith(index + 1, schema, sql, params, {
          ...options,
          queryId: readId,
        });
        expect(state.clickhouseReads?.[index]).toEqual({
          offsetMs: expect.any(Number),
          waitMs: expect.any(Number),
          postAdmissionMs: expect.any(Number),
          queryId: readId,
        });
      }
      expect(readIds[0]).not.toBe(readIds[1]);
      expect(readIds).not.toContain("caller-supplied-id");
      expect(query).toHaveBeenCalledTimes(2);
      const slowRequest = mockLoggerInfo.mock.calls.find(
        ([event]) => event === "trpc.slow_request",
      );
      const serializedProcedures = slowRequest?.[1]?.procedures;
      if (typeof serializedProcedures !== "string")
        throw new Error("Expected slow request procedures");
      expect(JSON.parse(serializedProcedures)).toMatchObject([
        { procedure: path, clickhouseReads: state.clickhouseReads },
      ]);
      const logged = JSON.stringify(mockLoggerInfo.mock.calls);
      for (const forbidden of [
        sql,
        "synthetic parameter",
        "synthetic response",
        "caller-supplied-id",
        "response-supplied-id",
      ]) {
        expect(logged).not.toContain(forbidden);
      }
    },
  );

  it("does not add or forward a query ID for an allowlisted read without procedure timing", async () => {
    const delegate = makeDelegate({ query: vi.fn().mockResolvedValue([{ value: 1 }]) });
    const store = new LimitedActivitySensorStore(delegate, 1);
    const state: ProcedureTiming = {
      path: "sleep.stagesByDate",
      startedAt: Date.now(),
      isQuery: true,
    };
    const schema = z.object({ value: z.number() });

    await activeProcedure.run(state, () =>
      store.query(
        schema,
        "SELECT 1 AS value",
        {},
        {
          readStage: "totals",
          queryId: "caller-supplied-id",
        },
      ),
    );

    expect(delegate.query).toHaveBeenCalledExactlyOnceWith(
      schema,
      "SELECT 1 AS value",
      {},
      {
        readStage: "totals",
      },
    );
    expect(state.clickhouseReads).toBeUndefined();
    expect(JSON.stringify(mockLoggerInfo.mock.calls)).not.toContain("caller-supplied-id");
  });

  it.each(["getHeartRateCurveRows", "getPaceCurveRows"] as const)(
    "preserves the billing window when forwarding %s",
    async (method) => {
      const delegate = makeDelegate({});
      const store = new LimitedActivitySensorStore(delegate, 1);
      const window = {
        kind: "limited",
        paid: false,
        reason: "free_recent_week",
        startDate: "2026-07-01",
        endDateExclusive: "2026-07-08",
      } as const;
      await store[method](30, "user-1", "UTC", window);
      expect(delegate[method]).toHaveBeenCalledWith(30, "user-1", "UTC", window);
    },
  );

  it("emits queue wait telemetry fields without health data", async () => {
    const delegate = makeDelegate({
      query: vi.fn().mockResolvedValue([{ value: 1 }]),
    });
    const store = new LimitedActivitySensorStore(delegate, 1);

    await store.query(
      z.object({ value: z.number() }),
      "SELECT value FROM analytics.daily_recovery WHERE user_id = {userId:String}",
      { userId: "user-1" },
      { priority: "dashboard" },
    );

    expect(mockStartActiveSpan).toHaveBeenCalledWith("clickhouse.queue_wait", expect.any(Function));
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("clickhouse.queue.name", "dashboard");
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("clickhouse.queue.concurrency", 2);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("clickhouse.queue.active", 0);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith("clickhouse.queue.depth", 0);
    expect(mockSpan.setAttribute).toHaveBeenCalledWith(
      "clickhouse.queue.wait_ms",
      expect.toSatisfy((val: number) => val >= 0 && val < 1000),
    );
    expect(mockLoggerInfo).toHaveBeenCalledTimes(1);
    const loggedQueueWait = mockLoggerInfo.mock.calls[0]?.[1];
    expect(loggedQueueWait).toEqual({
      active: 0,
      concurrency: 2,
      depth: 0,
      queue: "dashboard",
      waitMs: expect.toSatisfy((val: number) => val >= 0 && val < 1000),
    });
    expect(Object.keys(loggedQueueWait).sort()).toEqual([
      "active",
      "concurrency",
      "depth",
      "queue",
      "waitMs",
    ]);
  });

  it("starts explicitly prioritized dashboard queries while regular work is queued", async () => {
    const events: string[] = [];
    const stream = deferred<StreamPointRow[]>();
    const dashboardRows = deferred<Array<{ value: number }>>();
    const delegate = makeDelegate({
      getStream: vi.fn(() => {
        events.push("stream-started");
        return stream.promise;
      }),
      query: vi.fn(() => {
        events.push("dashboard-started");
        return dashboardRows.promise;
      }),
    });
    const store = new LimitedActivitySensorStore(delegate, 1);

    const streamPromise = store.getStream(makeSensorWindow(), 500);
    await Promise.resolve();
    const dashboardPromise = store.query(
      z.object({ value: z.number() }),
      "SELECT value FROM analytics.some_new_dashboard_table",
      {},
      { priority: "dashboard" },
    );
    for (let microtaskTurn = 0; microtaskTurn < 5; microtaskTurn += 1) {
      await Promise.resolve();
    }

    const dashboardStartedBeforeRegularRelease = events.includes("dashboard-started");
    stream.resolve([]);
    dashboardRows.resolve([{ value: 1 }]);
    await Promise.all([streamPromise, dashboardPromise]);

    expect(dashboardStartedBeforeRegularRelease).toBe(true);
  });

  it("queues regular queries even when their SQL mentions dashboard tables", async () => {
    const events: string[] = [];
    const stream = deferred<StreamPointRow[]>();
    const dashboardRows = deferred<Array<{ value: number }>>();
    const delegate = makeDelegate({
      getStream: vi.fn(() => {
        events.push("stream-started");
        return stream.promise;
      }),
      query: vi.fn(() => {
        events.push("query-started");
        return dashboardRows.promise;
      }),
    });
    const store = new LimitedActivitySensorStore(delegate, 1);

    const streamPromise = store.getStream(makeSensorWindow(), 500);
    await Promise.resolve();
    const queryPromise = store.query(
      z.object({ value: z.number() }),
      "SELECT value FROM analytics.daily_recovery",
    );
    for (let microtaskTurn = 0; microtaskTurn < 5; microtaskTurn += 1) {
      await Promise.resolve();
    }

    const queryStartedBeforeRegularRelease = events.includes("query-started");
    stream.resolve([]);
    dashboardRows.resolve([{ value: 1 }]);
    await Promise.all([streamPromise, queryPromise]);

    expect(queryStartedBeforeRegularRelease).toBe(false);
  });

  it("deduplicates identical in-flight queries with the same priority regardless of read stage", async () => {
    const rows = deferred<Array<{ value: number }>>();
    const delegate = makeDelegate({
      query: vi.fn(() => rows.promise),
    });
    const store = new LimitedActivitySensorStore(delegate, 1);
    const schema = z.object({ value: z.number() });
    const query = "SELECT value FROM analytics.daily_recovery WHERE user_id = {userId:String}";
    const params = { userId: "user-1" };

    const dashboardPromise = store.query(schema, query, params, {
      priority: "dashboard",
      readStage: "totals",
    });
    const secondDashboardPromise = store.query(schema, query, params, {
      priority: "dashboard",
      readStage: "types",
    });
    for (let microtaskTurn = 0; microtaskTurn < 5; microtaskTurn += 1) {
      await Promise.resolve();
    }

    expect(delegate.query).toHaveBeenCalledTimes(1);

    rows.resolve([{ value: 1 }]);

    await expect(dashboardPromise).resolves.toEqual([{ value: 1 }]);
    await expect(secondDashboardPromise).resolves.toEqual([{ value: 1 }]);
    expect(mockLoggerInfo).toHaveBeenCalledTimes(1);
    expect(mockLoggerInfo.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ stage: "totals", waitMs: expect.any(Number) }),
    );
  });

  it("attributes overlapping read stages to the active procedure", async () => {
    let now = 0;
    const performanceNow = vi.spyOn(performance, "now").mockImplementation(() => now);
    const otherRows = deferred<Array<{ value: number }>>();
    const totalsRows = deferred<Array<{ value: number }>>();
    const totalsStarted = deferred<boolean>();
    const delegateQuery = vi
      .fn()
      .mockReturnValueOnce(otherRows.promise)
      .mockImplementationOnce(() => {
        totalsStarted.resolve(true);
        return totalsRows.promise;
      })
      .mockResolvedValue([{ value: 2 }]);
    const delegate = makeDelegate({ query: delegateQuery });
    const store = new LimitedActivitySensorStore(delegate, 2);
    const schema = z.object({ value: z.number() });

    try {
      const otherPromise = activeProcedure.run(
        { path: "other", startedAt: Date.now(), isQuery: true },
        () => store.query(schema, "other"),
      );

      const exampleReads = activeProcedure.run(
        { path: "example", startedAt: Date.now(), isQuery: true },
        () => ({
          totals: store.query(schema, "totals", {}, { readStage: "totals" }),
          types: store.query(schema, "types", {}, { readStage: "types" }),
        }),
      );
      await totalsStarted.promise;

      now = 40;
      otherRows.resolve([{ value: 0 }]);
      await expect(exampleReads.types).resolves.toEqual([{ value: 2 }]);

      totalsRows.resolve([{ value: 1 }]);
      await expect(exampleReads.totals).resolves.toEqual([{ value: 1 }]);
      await otherPromise;

      const queueWaits = mockLoggerInfo.mock.calls
        .filter(([event]) => event === "clickhouse.queue_wait")
        .map(([, attributes]) => attributes);
      expect(queueWaits).toEqual([
        expect.objectContaining({ procedure: "other", waitMs: 0 }),
        expect.objectContaining({ procedure: "example", stage: "totals", waitMs: 0 }),
        expect.objectContaining({ procedure: "example", stage: "types", waitMs: 40 }),
      ]);
      expect(queueWaits[0]).not.toHaveProperty("stage");

      const unrecognizedStage = "unrecognized";
      const unknownOptions: ActivitySensorQueryOptions = {};
      Object.assign(unknownOptions, { readStage: unrecognizedStage });
      await activeProcedure.run({ path: "example", startedAt: Date.now(), isQuery: true }, () =>
        store.query(schema, "unknown", {}, unknownOptions),
      );
      expect(mockLoggerInfo.mock.calls.at(-1)?.[0]).toBe("clickhouse.queue_wait");
      const unknownWait = mockLoggerInfo.mock.calls.at(-1)?.[1];
      expect(unknownWait).toEqual(expect.objectContaining({ procedure: "example" }));
      expect(unknownWait).not.toHaveProperty("stage");
      expect(unknownWait).not.toHaveProperty("readStage");
    } finally {
      performanceNow.mockRestore();
    }
  });

  it("records clickhouse read intervals on the active procedure", async () => {
    let elapsed = 0;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => 1000 + elapsed);
    const performanceNow = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const timing = new TrpcTiming();
    const state = { path: "example", timing, startedAt: 1000, isQuery: true };
    const firstRows = deferred<Array<{ value: number }>>();
    const secondRows = deferred<Array<{ value: number }>>();
    const firstStarted = deferred<boolean>();
    const secondStarted = deferred<boolean>();
    const delegate = makeDelegate({
      query: vi
        .fn()
        .mockImplementationOnce(() => {
          firstStarted.resolve(true);
          return firstRows.promise;
        })
        .mockImplementationOnce(() => {
          secondStarted.resolve(true);
          return secondRows.promise;
        }),
    });
    const store = new LimitedActivitySensorStore(delegate, 1);
    const schema = z.object({ value: z.number() });

    try {
      const reads = activeProcedure.run(state, async () => {
        const first = store.query(schema, "first");
        await firstStarted.promise;
        elapsed = 5;
        const second = store.query(schema, "second");
        elapsed = 20;
        firstRows.resolve([{ value: 1 }]);
        await secondStarted.promise;
        elapsed = 50;
        secondRows.resolve([{ value: 2 }]);
        return Promise.all([first, second]);
      });
      await expect(reads).resolves.toEqual([[{ value: 1 }], [{ value: 2 }]]);

      timing.recordProcedure(state, true);
      timing.finish(1000, 150);

      const slowRequest = mockLoggerInfo.mock.calls.find(
        ([event]) => event === "trpc.slow_request",
      );
      const serializedProcedures = slowRequest?.[1]?.procedures;
      if (typeof serializedProcedures !== "string") {
        throw new Error("expected serialized procedures");
      }
      const procedures = JSON.parse(serializedProcedures);
      expect(procedures).toHaveLength(1);
      expect(procedures[0]?.clickhouseReads).toEqual([
        { offsetMs: 0, waitMs: 0, postAdmissionMs: 20 },
        { offsetMs: 5, waitMs: 15, postAdmissionMs: 30 },
      ]);
    } finally {
      dateNow.mockRestore();
      performanceNow.mockRestore();
    }
  });

  it("reports a separate in-flight read as pending at finish and logs nothing when it resolves", async () => {
    let elapsed = 0;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => 1000 + elapsed);
    const performanceNow = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const timing = new TrpcTiming();
    const firstState = { path: "example", timing, startedAt: 1000, isQuery: true };
    const secondState = { path: "example", timing, startedAt: 1010, isQuery: true };
    const secondRows = deferred<Array<{ value: number }>>();
    const secondStarted = deferred<boolean>();
    const delegate = makeDelegate({
      query: vi
        .fn()
        .mockResolvedValueOnce([{ value: 1 }])
        .mockImplementationOnce(() => {
          secondStarted.resolve(true);
          return secondRows.promise;
        }),
    });
    const store = new LimitedActivitySensorStore(delegate, 1);
    const schema = z.object({ value: z.number() });

    try {
      await activeProcedure.run(firstState, () => store.query(schema, "first"));
      elapsed = 50;
      timing.recordProcedure(firstState, true);

      const secondPromise = activeProcedure.run(secondState, () => store.query(schema, "second"));
      await secondStarted.promise;

      timing.finish(1000, 150);

      const slowCalls = () =>
        mockLoggerInfo.mock.calls.filter(([event]) => event === "trpc.slow_request");
      expect(slowCalls()).toHaveLength(1);
      expect(slowCalls()[0]?.[1]).toEqual({
        totalMs: 150,
        contextMs: 0,
        sessionMs: 0,
        tailMs: 100,
        omittedCount: 0,
        pendingReadCount: 1,
        procedures: JSON.stringify([
          {
            procedure: "example",
            offsetMs: 0,
            durationMs: 50,
            outcome: "ok",
            clickhouseReads: [{ offsetMs: 0, waitMs: 0, postAdmissionMs: 0 }],
          },
        ]),
      });

      secondRows.resolve([{ value: 2 }]);
      await expect(secondPromise).resolves.toEqual([{ value: 2 }]);
      expect(slowCalls()).toHaveLength(1);
    } finally {
      dateNow.mockRestore();
      performanceNow.mockRestore();
    }
  });

  it("records overlapping dashboard success and regular rejection reads without a coalesced duplicate", async () => {
    let elapsed = 0;
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => 1000 + elapsed);
    const performanceNow = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const timing = new TrpcTiming();
    const successState = { path: "example", timing, startedAt: 1000, isQuery: true };
    const failureState = { path: "example", timing, startedAt: 1005, isQuery: true };
    const successRows = deferred<Array<{ value: number }>>();
    const failureRows = deferred<Array<{ value: number }>>();
    const successStarted = deferred<boolean>();
    const failureStarted = deferred<boolean>();
    const syntheticError = new Error("synthetic failure");
    const delegate = makeDelegate({
      query: vi
        .fn()
        .mockImplementationOnce(() => {
          successStarted.resolve(true);
          return successRows.promise;
        })
        .mockImplementationOnce(() => {
          failureStarted.resolve(true);
          return failureRows.promise;
        }),
    });
    const store = new LimitedActivitySensorStore(delegate, 1, 1);
    const schema = z.object({ value: z.number() });

    try {
      const successPromise = activeProcedure.run(successState, () =>
        store.query(schema, "first", {}, { priority: "dashboard" }),
      );
      await successStarted.promise;
      elapsed = 5;
      const failurePromise = activeProcedure.run(failureState, () => store.query(schema, "second"));
      await failureStarted.promise;
      const duplicatePromise = activeProcedure.run(successState, () =>
        store.query(schema, "first", {}, { priority: "dashboard" }),
      );

      elapsed = 20;
      successRows.resolve([{ value: 1 }]);
      await expect(successPromise).resolves.toEqual([{ value: 1 }]);
      await expect(duplicatePromise).resolves.toEqual([{ value: 1 }]);
      timing.recordProcedure(successState, true);

      elapsed = 50;
      failureRows.reject(syntheticError);
      await expect(failurePromise).rejects.toBe(syntheticError);
      timing.recordProcedure(failureState, false);
      timing.finish(1000, 150);

      expect(delegate.query).toHaveBeenCalledTimes(2);
      const slowRequest = mockLoggerInfo.mock.calls.find(
        ([event]) => event === "trpc.slow_request",
      );
      const serializedProcedures = slowRequest?.[1]?.procedures;
      if (typeof serializedProcedures !== "string") {
        throw new Error("expected serialized procedures");
      }
      const procedures = JSON.parse(serializedProcedures);
      expect(procedures).toEqual([
        {
          procedure: "example",
          offsetMs: 0,
          durationMs: 20,
          outcome: "ok",
          clickhouseReads: [{ offsetMs: 0, waitMs: 0, postAdmissionMs: 20 }],
        },
        {
          procedure: "example",
          offsetMs: 5,
          durationMs: 45,
          outcome: "error",
          clickhouseReads: [{ offsetMs: 0, waitMs: 0, postAdmissionMs: 45 }],
        },
      ]);
      expect(serializedProcedures).not.toContain(syntheticError.message);
      expect(serializedProcedures).not.toContain('"first"');
      expect(serializedProcedures).not.toContain('"second"');
    } finally {
      dateNow.mockRestore();
      performanceNow.mockRestore();
    }
  });

  it("does not create an unhandled rejection when a cached in-flight query rejects", async () => {
    const clickHouseError = new Error("Timeout error.");
    const delegate = makeDelegate({
      query: vi.fn().mockRejectedValue(clickHouseError),
    });
    const store = new LimitedActivitySensorStore(delegate, 1);
    const unhandledReasons: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledReasons.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      await expect(store.query(z.object({ value: z.number() }), "SELECT value")).rejects.toThrow(
        "Timeout error.",
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandledReasons).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  it("does not attach dashboard-priority reads to regular in-flight work", async () => {
    const rows = deferred<Array<{ value: number }>>();
    const delegate = makeDelegate({
      query: vi.fn(() => rows.promise),
    });
    const store = new LimitedActivitySensorStore(delegate, 1);
    const schema = z.object({ value: z.number() });
    const query = "SELECT value FROM analytics.daily_recovery WHERE user_id = {userId:String}";
    const params = { userId: "user-1" };

    const regularPromise = store.query(schema, query, params);
    const dashboardPromise = store.query(schema, query, params, { priority: "dashboard" });
    expect(regularPromise).not.toBe(dashboardPromise);
    for (let microtaskTurn = 0; microtaskTurn < 5; microtaskTurn += 1) {
      await Promise.resolve();
    }

    expect(delegate.query).toHaveBeenCalledTimes(2);

    rows.resolve([{ value: 1 }]);

    await expect(regularPromise).resolves.toEqual([{ value: 1 }]);
    await expect(dashboardPromise).resolves.toEqual([{ value: 1 }]);
  });

  it("does not deduplicate abortable readiness queries with regular in-flight queries", async () => {
    const sharedRows = deferred<Array<{ value: number }>>();
    const abortableRows = deferred<Array<{ value: number }>>();
    const delegate = makeDelegate({
      query: vi.fn((_schema, _query, _params, options) =>
        options?.abortSignal ? abortableRows.promise : sharedRows.promise,
      ),
    });
    const store = new LimitedActivitySensorStore(delegate, 2);
    const schema = z.object({ value: z.number() });
    const abortController = new AbortController();

    const regularPromise = store.query(schema, "SELECT value");
    await Promise.resolve();
    const abortablePromise = store.query(schema, "SELECT value", undefined, {
      abortSignal: abortController.signal,
    });
    await Promise.resolve();
    sharedRows.resolve([{ value: 1 }]);
    abortableRows.resolve([{ value: 2 }]);

    await expect(regularPromise).resolves.toEqual([{ value: 1 }]);
    await expect(abortablePromise).resolves.toEqual([{ value: 2 }]);
    expect(delegate.query).toHaveBeenCalledTimes(2);
    expect(delegate.query).toHaveBeenNthCalledWith(
      2,
      schema,
      "SELECT value",
      {},
      {
        abortSignal: abortController.signal,
      },
    );
  });

  it("forwards independent metric source selections and returns recorded stream values", async () => {
    const window = makeSensorWindow();
    const sources = { heartRate: "whoop", power: "wahoo", altitude: "garmin" };
    const rows: StreamPointRow[] = [
      {
        recorded_at: window.startedAt,
        heart_rate: 143,
        power: 215,
        speed: 8,
        cadence: 87,
        altitude: 105,
        lat: null,
        lng: null,
      },
    ];
    const delegate = makeDelegate({ getStream: vi.fn().mockResolvedValue(rows) });
    const store = new LimitedActivitySensorStore(delegate, 1);

    await expect(store.getStream(window, 250, sources)).resolves.toEqual(rows);
    expect(delegate.getStream).toHaveBeenCalledExactlyOnceWith(window, 250, sources);
  });

  it.each([undefined, {}])(
    "preserves default stream delegation for sources %j",
    async (sources) => {
      const window = makeSensorWindow();
      const rows: StreamPointRow[] = [
        {
          recorded_at: window.startedAt,
          heart_rate: 150,
          power: 200,
          speed: null,
          cadence: null,
          altitude: null,
          lat: null,
          lng: null,
        },
      ];
      const delegate = makeDelegate({ getStream: vi.fn().mockResolvedValue(rows) });
      const store = new LimitedActivitySensorStore(delegate, 1);

      const result =
        sources === undefined
          ? store.getStream(window, 500)
          : store.getStream(window, 500, sources);
      await expect(result).resolves.toEqual(rows);
      expect(delegate.getStream).toHaveBeenCalledExactlyOnceWith(window, 500);
    },
  );

  it("forwards the selected power source and returns its zone seconds", async () => {
    const window = makeSensorWindow();
    const rows = [{ zone: 2, seconds: 480 }];
    const delegate = makeDelegate({ getPowerZoneSeconds: vi.fn().mockResolvedValue(rows) });
    const store = new LimitedActivitySensorStore(delegate, 1);

    await expect(store.getPowerZoneSeconds(window, 250, "wahoo")).resolves.toEqual(rows);
    expect(delegate.getPowerZoneSeconds).toHaveBeenCalledExactlyOnceWith(window, 250, "wahoo");
  });

  it("preserves default power zone delegation when no source is selected", async () => {
    const window = makeSensorWindow();
    const rows = [{ zone: 3, seconds: 120 }];
    const delegate = makeDelegate({ getPowerZoneSeconds: vi.fn().mockResolvedValue(rows) });
    const store = new LimitedActivitySensorStore(delegate, 1);

    await expect(store.getPowerZoneSeconds(window, 275)).resolves.toEqual(rows);
    expect(delegate.getPowerZoneSeconds).toHaveBeenCalledExactlyOnceWith(window, 275);
  });

  it("forwards running-form options through the limiter and returns the delegate result", async () => {
    const rows = [{ activity_id: "run-1", avg_stride_length: 1.24 }];
    const delegate = makeDelegate({ getActivitySummaries: vi.fn().mockResolvedValue(rows) });
    const store = new LimitedActivitySensorStore(delegate, 1);
    const options = { includeRunningForm: true };

    await expect(store.getActivitySummaries(["run-1"], options)).resolves.toEqual(rows);
    expect(delegate.getActivitySummaries).toHaveBeenCalledExactlyOnceWith(["run-1"], options);
  });

  it("preserves default summary delegation without running-form options", async () => {
    const rows = [{ activity_id: "run-2", avg_stride_length: 1.2 }];
    const delegate = makeDelegate({ getActivitySummaries: vi.fn().mockResolvedValue(rows) });
    const store = new LimitedActivitySensorStore(delegate, 1);

    await expect(store.getActivitySummaries(["run-2"])).resolves.toEqual(rows);
    expect(delegate.getActivitySummaries).toHaveBeenCalledExactlyOnceWith(["run-2"]);
  });
});
