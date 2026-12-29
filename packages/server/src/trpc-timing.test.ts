import http from "node:http";
import { text } from "node:stream/consumers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "./logger.ts";
import { ActivitiesCalendarRepository } from "./repositories/activities-calendar-repository.ts";
import {
  makeActivityRow,
  makeDatabase,
  makeSensorStore,
} from "./repositories/activity-calendar-test-helpers.ts";
import { ClimbingActivityLogEntryRepository } from "./repositories/climbing-activity-log-entry-repository.ts";
import { activeProcedure, type ProcedureTiming, TrpcTiming } from "./trpc-timing.ts";

vi.mock("./logger.ts", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe("TrpcTiming", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it.each([
    ["streamed", "application/jsonl", "first", true],
    ["buffered", null, "last", false],
  ] as const)("records mixed Overview %s results", (mode, accept, order, closes) => {
    vi.spyOn(Date, "now").mockReturnValue(1030);
    const timing = new TrpcTiming(undefined, { isBatchCall: true, accept });
    const [providers, overview, sibling] = [
      {
        path: "sync.providers",
        startedAt: 1010,
        isQuery: true,
        syncProvidersTiming: { readsMs: 4 },
      },
      { path: "dailyMetrics.trends", startedAt: 1015, isQuery: true },
      { path: "sync.syncStatus", startedAt: 1018, isQuery: true },
    ] as const;
    for (const state of [providers, overview, sibling]) timing.procedureStarted(state);
    const completionOrder =
      order === "first" ? [providers, sibling] : [overview, sibling, providers];
    for (const state of completionOrder) timing.recordProcedure(state, true);
    timing.finish(1000, 130, closes);

    const record = vi.mocked(logger.info).mock.calls[0]?.[1];
    expect(record).toMatchObject({ transportMode: mode });
    expect(JSON.parse(String(record?.procedures))).toContainEqual(
      expect.objectContaining({
        procedure: "sync.providers",
        syncProvidersTiming: { readsMs: 4 },
      }),
    );
    if (closes)
      expect(JSON.parse(String(record?.pendingProcedures))).toEqual([
        { procedure: "dailyMetrics.trends", offsetMs: 15 },
      ]);
  });

  it.each(["training", "activity-detail", "hidden", "other"] as const)(
    "serializes PMC chart timing with the accepted screen hint %s",
    async (trainingScreen) => {
      vi.resetModules();
      // Re-import to execute the module-level header allowlist for every mutation case.
      const { TrpcTiming: RequestTiming } = await import("./trpc-timing.ts");
      const timing = new RequestTiming(trainingScreen);
      const state: ProcedureTiming = {
        path: "pmc.chart",
        startedAt: Date.now(),
        isQuery: true,
        timing,
        pmcChart: {
          parametersMs: 1,
          countMs: 2,
          activitiesMs: 3,
          visibilityMs: 4,
          powerMs: 5,
          currentThresholdMs: 6,
          buildMs: 7,
        },
      };
      timing.procedureStarted(state);
      timing.recordProcedure(state, true);
      timing.finish(state.startedAt, 1000);

      const requestRecord = vi.mocked(logger.info).mock.calls[0]?.[1];
      expect(requestRecord).toMatchObject({ trainingScreen });
      const procedures = JSON.parse(String(requestRecord?.procedures));
      expect(procedures[0].pmcChart).toEqual(state.pmcChart);
    },
  );

  it.each([undefined, "unrecognized-string"] as const)(
    "omits a missing or invalid training screen hint %s",
    (trainingScreen) => {
      const timing = new TrpcTiming(trainingScreen);
      const state: ProcedureTiming = {
        path: "pmc.chart",
        startedAt: Date.now(),
        isQuery: true,
        timing,
      };
      timing.procedureStarted(state);
      timing.recordProcedure(state, true);
      timing.finish(state.startedAt, 1000);

      const record = vi.mocked(logger.info).mock.calls[0]?.[1];
      expect(record).not.toHaveProperty("trainingScreen");
      expect(JSON.stringify(record)).not.toContain("unrecognized-string");
    },
  );

  it("serializes named activity metric timings without inputs or unrelated path data", () => {
    const timing = new TrpcTiming();
    const privateSentinel = "synthetic-private-activity-id";
    const suppliedActivityTiming = {
      identityResolutionMs: 11,
      sensorWindowMs: 22,
      joinedWindow: true as const,
      hardwareMs: 33,
      ancestryMs: 44,
      logSessionsMs: 55,
      sourceTreeMs: 66,
      privateActivityId: privateSentinel,
    };
    const state: ProcedureTiming = {
      path: "activity.metricSources",
      startedAt: Date.now(),
      isQuery: true,
      timing,
      clickhouseReads: [{ offsetMs: 3, waitMs: 5, postAdmissionMs: 7 }],
      activityMetricSources: suppliedActivityTiming,
    };
    const unrelated: ProcedureTiming = {
      path: "activity.stream",
      startedAt: state.startedAt,
      isQuery: true,
      timing,
      activityMetricSources: { identityResolutionMs: 9 },
    };
    timing.procedureStarted(state);
    timing.recordProcedure(state, true);
    timing.procedureStarted(unrelated);
    timing.recordProcedure(unrelated, true);
    timing.finish(state.startedAt, 1000);

    const record = vi.mocked(logger.info).mock.calls[0]?.[1];
    const procedures = JSON.parse(String(record?.procedures));
    expect(procedures[0].activityMetricSources).toEqual({
      identityResolutionMs: 11,
      sensorWindowMs: 22,
      joinedWindow: true,
      hardwareMs: 33,
      ancestryMs: 44,
      logSessionsMs: 55,
      sourceTreeMs: 66,
    });
    expect(procedures[0].clickhouseReads).toEqual([{ offsetMs: 3, waitMs: 5, postAdmissionMs: 7 }]);
    expect(procedures[1]).not.toHaveProperty("activityMetricSources");
    expect(JSON.stringify(record)).not.toContain(privateSentinel);
  });

  it("serializes only numeric dashboardV2 read timing on its own procedure", () => {
    const timing = new TrpcTiming();
    const startedAt = Date.now();
    const suppliedDashboardTiming = {
      queryOffsetMs: 18,
      queryMs: 40,
      requestCreatedOffsetMs: 2,
      socketAssignedOffsetMs: 5,
      requestFinishedOffsetMs: 9,
      responseOffsetMs: 29,
      clickHouseElapsedMs: 35,
      bodyAndJsonMs: 6,
      mapRowsMs: 2,
      privateInput: "synthetic-private-value",
    };
    const states = [
      { path: "mobileDashboard.dashboardV2", dashboardV2Read: suppliedDashboardTiming },
      { path: "mobileDashboard.dashboard", dashboardV2Read: { queryOffsetMs: 3 } },
      { path: "mobileDashboard.dashboardV2", dashboardV2Read: {} },
      {
        path: "dailyMetrics.trends",
        dailyMetricsTrends: { sleepDurationRead: suppliedDashboardTiming },
      },
    ] satisfies Array<Pick<ProcedureTiming, "path" | "dashboardV2Read" | "dailyMetricsTrends">>;
    states.forEach(({ path, dashboardV2Read, dailyMetricsTrends }) => {
      const state: ProcedureTiming = {
        path,
        startedAt,
        isQuery: true,
        timing,
        dashboardV2Read,
        dailyMetricsTrends,
      };
      timing.procedureStarted(state);
      timing.recordProcedure(state, true);
    });
    timing.finish(startedAt, 1000);

    const record = vi.mocked(logger.info).mock.calls[0]?.[1];
    const procedures = JSON.parse(String(record?.procedures));
    expect(procedures[0].dashboardV2Read).toEqual({
      queryOffsetMs: 18,
      queryMs: 40,
      requestCreatedOffsetMs: 2,
      socketAssignedOffsetMs: 5,
      requestFinishedOffsetMs: 9,
      responseOffsetMs: 29,
      clickHouseElapsedMs: 35,
      bodyAndJsonMs: 6,
      mapRowsMs: 2,
    });
    expect(procedures[1]).not.toHaveProperty("dashboardV2Read");
    expect(procedures[2]).not.toHaveProperty("dashboardV2Read");
    expect(procedures[3].dailyMetricsTrends.sleepDurationRead).toEqual({
      queryOffsetMs: 18,
      queryMs: 40,
      clickHouseElapsedMs: 35,
      bodyAndJsonMs: 6,
      mapRowsMs: 2,
    });
    expect(JSON.stringify(record)).not.toContain("synthetic-private-value");
  });

  it("serializes numeric weekListV2 timing for a slow real calendar page", async () => {
    vi.useFakeTimers();
    const database = makeDatabase();
    database.execute.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 206));
      return [{ id: "activity-1" }];
    });
    vi.spyOn(
      ClimbingActivityLogEntryRepository.prototype,
      "getActivityLogSessions",
    ).mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 296));
      return new Map();
    });
    const repository = new ActivitiesCalendarRepository(
      database,
      "test",
      "UTC",
      makeSensorStore([[makeActivityRow({ local_date: "2026-03-18" })], []]),
    );
    const timing = new TrpcTiming();
    const startedAt = Date.now();
    const baseState: ProcedureTiming = {
      path: "calendar.weekListV2",
      startedAt,
      isQuery: true,
      timing,
    };
    const state: ProcedureTiming = { ...baseState };
    timing.procedureStarted(state);
    const pending = activeProcedure.run(state, () =>
      repository.getPage({ weeks: 1, endDate: "2026-03-18", page: 0, pageSize: 20 }),
    );
    await vi.runAllTimersAsync();
    await pending;
    timing.recordProcedure(state, true);
    timing.finish(startedAt, 502);

    expect(JSON.parse(String(vi.mocked(logger.info).mock.calls[0]?.[1].procedures))).toEqual([
      {
        procedure: "calendar.weekListV2",
        offsetMs: 0,
        durationMs: 502,
        outcome: "ok",
        weekListV2: {
          activeRowsMs: 206,
          visibilityMs: 206,
          selectionMs: 0,
          activeGroupsMs: 296,
          routePreviewsMs: 0,
          sourceLocationsMs: 0,
          logSessionsMs: 296,
          mapReadinessMs: 0,
        },
      },
    ]);

    const hiddenState: ProcedureTiming = { ...baseState, startedAt: Date.now() };
    const hiddenRepository = new ActivitiesCalendarRepository(
      makeDatabase(),
      "test",
      "UTC",
      makeSensorStore(Array.from({ length: 8 }, () => [])),
    );
    await activeProcedure.run(hiddenState, () =>
      hiddenRepository.getPage({
        weeks: 1,
        endDate: "2026-03-18",
        page: 0,
        pageSize: 20,
        includeProviderAbsent: true,
      }),
    );
    expect(hiddenState.weekListV2?.hiddenRowsMs).toEqual(expect.any(Number));
    expect(hiddenState.weekListV2?.hiddenGroupsMs).toEqual(expect.any(Number));

    const siblingState: ProcedureTiming = {
      ...baseState,
      path: "calendar.weekList",
      startedAt: Date.now(),
    };
    const siblingRepository = new ActivitiesCalendarRepository(
      makeDatabase(),
      "test",
      "UTC",
      makeSensorStore(Array.from({ length: 8 }, () => [])),
    );
    await activeProcedure.run(siblingState, () =>
      siblingRepository.getPage({ weeks: 1, endDate: "2026-03-18", page: 0, pageSize: 20 }),
    );
    expect(siblingState.weekListV2).toBeUndefined();
  });

  it("serializes only numeric activity route identity and sensor window waits", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    timing.finishContext();
    const state: ProcedureTiming = {
      path: "activity.route",
      startedAt: 1000,
      isQuery: true,
      timing,
      activityRoute: { identityResolutionMs: 23, sensorWindowMs: 41 },
    };
    timing.recordProcedure(state, true);
    now = 1150;
    timing.finish(1000, 150);

    expect(JSON.parse(String(vi.mocked(logger.info).mock.calls[0]?.[1].procedures))).toEqual([
      {
        procedure: "activity.route",
        offsetMs: 0,
        durationMs: 0,
        outcome: "ok",
        activityRoute: { identityResolutionMs: 23, sensorWindowMs: 41 },
      },
    ]);
  });

  it("serializes active sync queue and progress timings as numeric fields only", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    timing.finishContext();
    const activeSyncs = {
      queueMs: 12,
      progressMs: 34,
      dispatchMs: 3,
      queueCount: 4,
      jobCount: 7,
      medianGetJobsMs: 2,
      maxEmptyGetJobsMs: 1,
      maxNonemptyGetJobsMs: 5,
      eventLoopActiveMs: 8,
      maxTickLatenessMs: 0,
      privateValue: "synthetic-secret",
    };
    const state: ProcedureTiming = {
      path: "sync.activeSyncs",
      startedAt: 1000,
      isQuery: true,
      timing,
      activeSyncs,
    };
    const siblingState: ProcedureTiming = {
      path: "sync.syncStatus",
      startedAt: 1000,
      isQuery: true,
      activeSyncs: { queueMs: 99, progressMs: 99 },
    };
    now = 1150;
    timing.recordProcedure(state, true);
    timing.recordProcedure(siblingState, true);
    timing.finish(1000, 150);

    expect(JSON.parse(String(vi.mocked(logger.info).mock.calls[0]?.[1].procedures))).toEqual([
      {
        procedure: "sync.activeSyncs",
        offsetMs: 0,
        durationMs: 150,
        outcome: "ok",
        activeSyncs: {
          queueMs: 12,
          progressMs: 34,
          dispatchMs: 3,
          queueCount: 4,
          jobCount: 7,
          medianGetJobsMs: 2,
          maxEmptyGetJobsMs: 1,
          maxNonemptyGetJobsMs: 5,
          eventLoopActiveMs: 8,
          maxTickLatenessMs: 0,
        },
      },
      {
        procedure: "sync.syncStatus",
        offsetMs: 0,
        durationMs: 150,
        outcome: "ok",
      },
    ]);
  });

  it("serializes activity power-zone phase timings without unrelated procedure data", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    timing.finishContext();
    const state: ProcedureTiming = {
      path: "activity.powerZones",
      startedAt: 1000,
      isQuery: true,
      timing,
      activityPowerZones: {
        activityLookupMs: 11,
        thresholdActivityMs: 22,
        normalizedPowerMs: 33,
        activityWindowMs: 44,
        zoneReadMs: 55,
      },
    };
    timing.recordProcedure(state, true);
    timing.recordProcedure(
      {
        path: "activity.detail",
        startedAt: 1000,
        isQuery: true,
        activityPowerZones: { activityLookupMs: 999 },
      },
      true,
    );
    now = 1150;
    timing.finish(1000, 150);

    expect(JSON.parse(String(vi.mocked(logger.info).mock.calls[0]?.[1].procedures))).toEqual([
      {
        procedure: "activity.powerZones",
        offsetMs: 0,
        durationMs: 0,
        outcome: "ok",
        activityPowerZones: {
          activityLookupMs: 11,
          thresholdActivityMs: 22,
          normalizedPowerMs: 33,
          activityWindowMs: 44,
          zoneReadMs: 55,
        },
      },
      {
        procedure: "activity.detail",
        offsetMs: 0,
        durationMs: 0,
        outcome: "ok",
      },
    ]);
  });

  it("omits skipped activity route phases and keeps joined window waits separate", () => {
    let now = 2000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    timing.finishContext();
    const joined: ProcedureTiming = {
      path: "activity.route",
      startedAt: 2000,
      isQuery: true,
      timing,
      activityRoute: { sensorWindowMs: 37, joinedWindow: true },
    };
    const otherRoute: ProcedureTiming = {
      path: "activity.detail",
      startedAt: 2000,
      isQuery: true,
      timing,
      activityRoute: { identityResolutionMs: 9, sensorWindowMs: 12 },
    };
    timing.recordProcedure(joined, true);
    timing.recordProcedure(otherRoute, false);
    now = 2150;
    timing.finish(2000, 150);

    const procedures = JSON.parse(String(vi.mocked(logger.info).mock.calls[0]?.[1].procedures));
    expect(procedures).toEqual([
      {
        procedure: "activity.route",
        offsetMs: 0,
        durationMs: 0,
        outcome: "ok",
        activityRoute: { sensorWindowMs: 37, joinedWindow: true },
      },
      { procedure: "activity.detail", offsetMs: 0, durationMs: 0, outcome: "error" },
    ]);
  });

  it("retains the first 32 procedures, counts the omitted rest, and tails from the last completion", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    now = 1010;
    timing.finishContext();
    for (let position = 1; position <= 33; position += 1) {
      now = 1000 + position * 10;
      timing.recordProcedure({ path: `p${position}`, startedAt: now - 5, isQuery: false }, true);
    }

    timing.finish(1000, 400);

    const expectedProcedures = Array.from({ length: 32 }, (_, position) => ({
      procedure: `p${position + 1}`,
      offsetMs: 5 + position * 10,
      durationMs: 5,
      outcome: "ok",
    }));
    expect(vi.mocked(logger.info).mock.calls[0]).toEqual([
      "trpc.slow_request",
      {
        totalMs: 400,
        contextMs: 10,
        sessionMs: 0,
        tailMs: 70,
        omittedCount: 1,
        procedures: JSON.stringify(expectedProcedures),
      },
    ]);
  });

  it("counts reads on an omitted 33rd query procedure at 101ms", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    timing.finishContext();
    for (let position = 1; position <= 32; position += 1) {
      now = 1000 + position;
      timing.recordProcedure({ path: `p${position}`, startedAt: now - 1, isQuery: false }, true);
    }
    const queryState = { path: "query", startedAt: 1096, isQuery: true };
    timing.readStarted();
    timing.recordRead(queryState, { offsetMs: 0, waitMs: 0, postAdmissionMs: 5 });
    now = 1101;
    timing.recordProcedure(queryState, true);

    timing.finish(1000, 101);

    const expectedProcedures = Array.from({ length: 32 }, (_, position) => ({
      procedure: `p${position + 1}`,
      offsetMs: position,
      durationMs: 1,
      outcome: "ok",
    }));
    expect(vi.mocked(logger.info).mock.calls[0]).toEqual([
      "trpc.slow_request",
      {
        totalMs: 101,
        contextMs: 0,
        sessionMs: 0,
        tailMs: 0,
        omittedCount: 1,
        omittedReadCount: 1,
        procedures: JSON.stringify(expectedProcedures),
      },
    ]);
  });

  it("caps reads across distinct same-name invocations at 32 retained intervals", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    timing.finishContext();
    const first = { path: "example", startedAt: 1000, isQuery: true };
    const second = { path: "example", startedAt: 1010, isQuery: true };
    for (let index = 0; index < 20; index += 1) {
      timing.readStarted();
      timing.recordRead(first, { offsetMs: index, waitMs: 0, postAdmissionMs: index + 1 });
    }
    for (let index = 0; index < 20; index += 1) {
      timing.readStarted();
      timing.recordRead(second, { offsetMs: index, waitMs: 1, postAdmissionMs: index + 2 });
    }
    now = 1050;
    timing.recordProcedure(first, true);
    now = 1060;
    timing.recordProcedure(second, false);

    timing.finish(1000, 150);

    expect(vi.mocked(logger.info).mock.calls[0]).toEqual([
      "trpc.slow_request",
      {
        totalMs: 150,
        contextMs: 0,
        sessionMs: 0,
        tailMs: 90,
        omittedCount: 0,
        omittedReadCount: 8,
        procedures: JSON.stringify([
          {
            procedure: "example",
            offsetMs: 0,
            durationMs: 50,
            outcome: "ok",
            clickhouseReads: Array.from({ length: 20 }, (_, index) => ({
              offsetMs: index,
              waitMs: 0,
              postAdmissionMs: index + 1,
            })),
          },
          {
            procedure: "example",
            offsetMs: 10,
            durationMs: 50,
            outcome: "error",
            clickhouseReads: Array.from({ length: 12 }, (_, index) => ({
              offsetMs: index,
              waitMs: 1,
              postAdmissionMs: index + 2,
            })),
          },
        ]),
      },
    ]);
  });

  it("includes a read recorded after a failed procedure completes, with no earlier read", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    timing.finishContext();
    now = 1010;
    const state = { path: "example", startedAt: 1010, isQuery: true };
    timing.readStarted();
    now = 1050;
    timing.recordProcedure(state, false);
    now = 1060;
    timing.recordRead(state, { offsetMs: 0, waitMs: 5, postAdmissionMs: 45 });

    timing.finish(1000, 150);

    expect(vi.mocked(logger.info).mock.calls[0]).toEqual([
      "trpc.slow_request",
      {
        totalMs: 150,
        contextMs: 0,
        sessionMs: 0,
        tailMs: 100,
        omittedCount: 0,
        procedures: JSON.stringify([
          {
            procedure: "example",
            offsetMs: 10,
            durationMs: 40,
            outcome: "error",
            clickhouseReads: [{ offsetMs: 0, waitMs: 5, postAdmissionMs: 45 }],
          },
        ]),
      },
    ]);
  });

  it("counts a late read on a dropped procedure as omitted", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    timing.finishContext();
    for (let position = 1; position <= 32; position += 1) {
      now = 1000 + position;
      timing.recordProcedure({ path: `p${position}`, startedAt: now - 1, isQuery: false }, true);
    }
    const droppedState = { path: "dropped", startedAt: 1096, isQuery: true };
    timing.readStarted();
    now = 1101;
    timing.recordProcedure(droppedState, true);
    timing.recordRead(droppedState, { offsetMs: 0, waitMs: 0, postAdmissionMs: 5 });

    timing.finish(1000, 101);

    const expectedProcedures = Array.from({ length: 32 }, (_, position) => ({
      procedure: `p${position + 1}`,
      offsetMs: position,
      durationMs: 1,
      outcome: "ok",
    }));
    expect(vi.mocked(logger.info).mock.calls[0]).toEqual([
      "trpc.slow_request",
      {
        totalMs: 101,
        contextMs: 0,
        sessionMs: 0,
        tailMs: 0,
        omittedCount: 1,
        omittedReadCount: 1,
        procedures: JSON.stringify(expectedProcedures),
      },
    ]);
  });

  it("tails from the context end when no procedure completed", () => {
    let now = 2000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    now = 2012;
    timing.finishContext();

    timing.finish(2000, 200);

    expect(vi.mocked(logger.info).mock.calls[0]).toEqual([
      "trpc.slow_request",
      { totalMs: 200, contextMs: 12, sessionMs: 0, tailMs: 188, omittedCount: 0, procedures: "[]" },
    ]);
  });

  it("includes bounded syncStatus timing only on the entry that recorded it", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    now = 1010;
    timing.finishContext();
    now = 1040;
    timing.recordProcedure(
      {
        path: "sync.syncStatus",
        startedAt: 1015,
        isQuery: true,
        syncStatus: {
          lookupMs: 10,
          progressMs: 5,
          invalidateMs: 8,
          status: "completed",
        },
      },
      true,
    );
    now = 1040;
    timing.recordProcedure({ path: "sync.providers", startedAt: 1016, isQuery: true }, true);

    timing.finish(1000, 200);

    expect(vi.mocked(logger.info).mock.calls[0]).toEqual([
      "trpc.slow_request",
      {
        totalMs: 200,
        contextMs: 10,
        sessionMs: 0,
        tailMs: 160,
        omittedCount: 0,
        procedures: JSON.stringify([
          {
            procedure: "sync.syncStatus",
            offsetMs: 15,
            durationMs: 25,
            outcome: "ok",
            syncStatus: { lookupMs: 10, progressMs: 5, invalidateMs: 8, status: "completed" },
          },
          { procedure: "sync.providers", offsetMs: 16, durationMs: 24, outcome: "ok" },
        ]),
      },
    ]);
  });

  it("serializes calendar read timing only on the procedure that recorded it", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    const suppliedCalendarRead = {
      checkoutMs: 10,
      queryDriverMs: 20,
      rowProcessingMs: 15,
      privateMarker: "synthetic-private-marker",
    };
    const unrelatedCalendarRead = {
      checkoutMs: 99,
      privateMarker: "synthetic-unrelated-marker",
    };
    now = 1010;
    timing.finishContext();
    now = 1040;
    const calendarState: ProcedureTiming = {
      path: "calendar.calendarData",
      startedAt: 1015,
      isQuery: true,
      calendarReadMs: 45,
      calendarRead: suppliedCalendarRead,
    };
    const unrelatedState: ProcedureTiming = {
      path: "calendar.weekList",
      startedAt: 1016,
      isQuery: true,
      calendarRead: unrelatedCalendarRead,
    };
    timing.recordProcedure(calendarState, true);
    timing.recordProcedure(unrelatedState, true);

    timing.finish(1000, 200);

    expect(vi.mocked(logger.info).mock.calls[0]).toEqual([
      "trpc.slow_request",
      {
        totalMs: 200,
        contextMs: 10,
        sessionMs: 0,
        tailMs: 160,
        omittedCount: 0,
        procedures: JSON.stringify([
          {
            procedure: "calendar.calendarData",
            offsetMs: 15,
            durationMs: 25,
            outcome: "ok",
            calendarReadMs: 45,
            calendarRead: { checkoutMs: 10, queryDriverMs: 20, rowProcessingMs: 15 },
          },
          { procedure: "calendar.weekList", offsetMs: 16, durationMs: 24, outcome: "ok" },
        ]),
      },
    ]);
  });

  it("serializes only climbing volume timing on its matching procedure", () => {
    const timing = new TrpcTiming();
    const stages = { repositorySetupMs: 12, weeklyReadMs: 34, extra: "private" };
    const climbing: ProcedureTiming = {
      path: "climbing.volumeOverTime",
      startedAt: 1000,
      isQuery: true,
      climbingVolumeOverTime: stages,
    };
    const other: ProcedureTiming = {
      path: "climbing.volumeByGrade",
      startedAt: 1001,
      isQuery: true,
      climbingVolumeOverTime: { repositorySetupMs: 56 },
    };
    const noWork: ProcedureTiming = {
      path: "climbing.volumeOverTime",
      startedAt: 1002,
      isQuery: true,
    };
    timing.recordProcedure(climbing, true);
    timing.recordProcedure(other, true);
    timing.recordProcedure(noWork, true);
    timing.finish(1000, 200);
    const record = vi.mocked(logger.info).mock.calls[0]?.[1];
    const procedures = JSON.parse(String(record?.procedures));
    expect(procedures[0]).toMatchObject({
      procedure: "climbing.volumeOverTime",
      outcome: "ok",
    });
    expect(procedures[0].climbingVolumeOverTime).toEqual({
      repositorySetupMs: 12,
      weeklyReadMs: 34,
    });
    expect(procedures[1]).not.toHaveProperty("climbingVolumeOverTime");
    expect(procedures[2]).not.toHaveProperty("climbingVolumeOverTime");
  });

  it("omits unset syncStatus fields from the serialized summary", () => {
    let now = 3000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    now = 3010;
    timing.finishContext();
    now = 3020;
    timing.recordProcedure(
      { path: "sync.syncStatus", startedAt: 3012, isQuery: true, syncStatus: { lookupMs: 5 } },
      false,
    );

    timing.finish(3000, 200);

    const attributes = vi.mocked(logger.info).mock.calls[0]?.[1];
    const procedures = JSON.parse(String(attributes?.procedures));
    expect(procedures).toEqual([
      {
        procedure: "sync.syncStatus",
        offsetMs: 12,
        durationMs: 8,
        outcome: "error",
        syncStatus: { lookupMs: 5 },
      },
    ]);
  });

  it("emits one closed-before-finish summary with pending queries and no tail", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    now = 1010;
    timing.finishContext();

    const completed = { path: "done", startedAt: 1020, isQuery: true };
    timing.procedureStarted(completed);
    now = 1030;
    timing.recordProcedure(completed, true);

    const firstPending = { path: "insights.compute", startedAt: 1040, isQuery: true };
    const secondPending = { path: "insights.compute", startedAt: 1050, isQuery: true };
    timing.procedureStarted(firstPending);
    timing.procedureStarted(secondPending);
    timing.readStarted();

    timing.finish(1000, 101, true);

    expect(vi.mocked(logger.info).mock.calls[0]).toEqual([
      "trpc.slow_request",
      {
        totalMs: 101,
        contextMs: 10,
        sessionMs: 0,
        closedBeforeFinish: true,
        omittedCount: 0,
        pendingReadCount: 1,
        procedures: JSON.stringify([
          { procedure: "done", offsetMs: 20, durationMs: 10, outcome: "ok" },
        ]),
        pendingProcedures: JSON.stringify([
          { procedure: "insights.compute", offsetMs: 40 },
          { procedure: "insights.compute", offsetMs: 50 },
        ]),
      },
    ]);
  });

  it.each([
    { name: "fast", totalMs: 100, isQuery: true },
    { name: "mutation-only", totalMs: 200, isQuery: false },
  ])("suppresses early close for a $name request", ({ totalMs, isQuery }) => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    now = 1010;
    timing.finishContext();
    timing.procedureStarted({ path: "work", startedAt: 1010, isQuery });

    timing.finish(1000, totalMs, true);

    expect(vi.mocked(logger.info)).not.toHaveBeenCalled();
  });

  it("bounds pending procedures and counts the rest", () => {
    const now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    timing.finishContext();
    timing.recordProcedure({ path: "done", startedAt: 1000, isQuery: true }, true);
    const first = { path: "same", startedAt: 1001, isQuery: true };
    const pending = [
      first,
      ...Array.from({ length: 32 }, (_, index) => ({
        path: "same",
        startedAt: 1002 + index,
        isQuery: true,
      })),
    ];
    for (const state of pending) {
      timing.procedureStarted(state);
    }
    timing.recordProcedure(first, true);

    timing.finish(1000, 200, true);

    const attributes = vi.mocked(logger.info).mock.calls[0]?.[1];
    expect(JSON.parse(String(attributes?.pendingProcedures))).toEqual(
      Array.from({ length: 31 }, (_, index) => ({ procedure: "same", offsetMs: index + 2 })),
    );
    expect(attributes?.pendingOmittedCount).toBe(1);
  });

  it("stops counting an overflow query as pending once it completes", () => {
    const now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    timing.finishContext();
    const pending = Array.from({ length: 32 }, (_, index) => ({
      path: "same",
      startedAt: 1001 + index,
      isQuery: true,
    }));
    const overflow = { path: "same", startedAt: 1033, isQuery: true };
    for (const state of [...pending, overflow]) {
      timing.procedureStarted(state);
    }
    timing.recordProcedure(overflow, true);

    timing.finish(1000, 200, true);

    const attributes = vi.mocked(logger.info).mock.calls[0]?.[1];
    expect(JSON.parse(String(attributes?.pendingProcedures))).toEqual(
      Array.from({ length: 32 }, (_, index) => ({ procedure: "same", offsetMs: index + 1 })),
    );
    expect(attributes?.pendingOmittedCount).toBeUndefined();
  });

  it("leaves no pending procedures after every started query completes", () => {
    const now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    timing.finishContext();
    const pending = Array.from({ length: 32 }, (_, index) => ({
      path: "same",
      startedAt: 1001 + index,
      isQuery: true,
    }));
    const overflow = { path: "same", startedAt: 1033, isQuery: true };
    for (const state of [...pending, overflow]) {
      timing.procedureStarted(state);
    }
    for (const state of [...pending, overflow]) {
      timing.recordProcedure(state, true);
    }

    timing.finish(1000, 200, true);

    const attributes = vi.mocked(logger.info).mock.calls[0]?.[1];
    expect(attributes?.pendingProcedures).toBe("[]");
    expect(attributes?.pendingOmittedCount).toBeUndefined();
    expect(attributes?.omittedCount).toBe(1);
    expect(JSON.parse(String(attributes?.procedures))).toHaveLength(32);
  });

  it("does not emit a normal finish after an early close", () => {
    const now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    timing.finishContext();
    timing.procedureStarted({ path: "pending", startedAt: 1000, isQuery: true });

    timing.finish(1000, 200, true);
    timing.finish(1000, 250);

    expect(vi.mocked(logger.info)).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "before tail", firstAt: 1059, expected: undefined },
    { name: "at last completion", firstAt: 1060, expected: [0, 100] },
    { name: "inside tail", firstAt: 1110, expected: [50, 50] },
    { name: "at finish", firstAt: 1160, expected: [100, 0] },
    { name: "after finish", firstAt: 1161, expected: undefined },
    { name: "early close", firstAt: 1100, expected: undefined, earlyClose: true },
  ])("uses the first writeHead timestamp ($name)", ({ firstAt, expected, earlyClose }) => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    timing.finishContext();
    if (firstAt < 1060) {
      now = firstAt;
      timing.recordWriteHead();
    }
    now = 1060;
    timing.recordProcedure({ path: "work", startedAt: 1010, isQuery: true }, true);
    if (firstAt >= 1060) {
      now = firstAt;
      timing.recordWriteHead();
    }
    now = Math.max(firstAt, 1100) + 1;
    timing.recordWriteHead();

    timing.finish(1000, 160, earlyClose);

    const attributes = vi.mocked(logger.info).mock.calls[0]?.[1];
    if (expected) {
      expect(attributes).toMatchObject({
        tailMs: 100,
        beforeWriteHeadMs: expected[0],
        writeHeadToFinishMs: expected[1],
      });
    } else {
      if (!earlyClose) expect(attributes).toMatchObject({ tailMs: 100 });
      expect(attributes).not.toHaveProperty("beforeWriteHeadMs");
      expect(attributes).not.toHaveProperty("writeHeadToFinishMs");
    }
  });

  it.each([
    { kind: "implicit", firstWriteAt: 74, beforeMs: 1, afterMs: 70, status: 200 },
    { kind: "implicit", firstWriteAt: 143, beforeMs: 70, afterMs: 1, status: 200 },
    { kind: "explicit", firstWriteAt: 100, beforeMs: 27, afterMs: 44, status: 202 },
  ])(
    "preserves $kind header write at $firstWriteAt ms",
    async ({ kind, firstWriteAt, beforeMs, afterMs, status }) => {
      let elapsed = 0;
      vi.spyOn(Date, "now").mockImplementation(() => elapsed);
      const timing = new TrpcTiming();
      timing.finishContext();
      let returnedResponse = false;
      const server = http.createServer((_request, response) => {
        timing.observeResponse(response);
        elapsed = 73;
        timing.recordProcedure({ path: "synthetic", startedAt: 0, isQuery: true }, true);
        elapsed = firstWriteAt;
        if (kind === "explicit") {
          returnedResponse =
            response.writeHead(status, {
              "x-private-sentinel": "private-header-sentinel",
            }) === response;
        } else {
          response.setHeader("x-private-sentinel", "private-header-sentinel");
        }
        response.write("private-body-sentinel");
        elapsed = 144;
        response.once("finish", () => timing.finish(0, 144));
        response.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("expected TCP address");
        const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
          http
            .get({ hostname: "127.0.0.1", port: address.port, path: "/" }, resolve)
            .on("error", reject);
        });
        const body = await text(response);
        expect(response.statusCode).toBe(status);
        expect(response.headers["x-private-sentinel"]).toBe("private-header-sentinel");
        expect(body).toBe("private-body-sentinel");
        expect(vi.mocked(logger.info).mock.calls[0]?.[1]).toMatchObject({
          totalMs: 144,
          tailMs: 71,
          beforeWriteHeadMs: beforeMs,
          writeHeadToFinishMs: afterMs,
        });
        const logs = JSON.stringify(vi.mocked(logger.info).mock.calls);
        expect(logs).not.toContain("private-header-sentinel");
        expect(logs).not.toContain("private-body-sentinel");
        if (kind === "explicit") expect(returnedResponse).toBe(true);
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    },
  );
});
