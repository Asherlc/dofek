import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "./logger.ts";
import { type ProcedureTiming, TrpcTiming } from "./trpc-timing.ts";

vi.mock("./logger.ts", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe("sensor read timing serialization", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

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
});
