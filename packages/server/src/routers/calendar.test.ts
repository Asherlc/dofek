import { TRPCError } from "@trpc/server";
import { Client, Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeProcedure, type ProcedureTiming } from "../trpc-timing.ts";
import { createTestCallerFactory } from "./test-helpers.ts";

const repositoryResultMock = vi.hoisted(() => vi.fn());
const repositoryInputMock = vi.hoisted(() => vi.fn());
const cachedQueryOptions = vi.hoisted(() => vi.fn());
const calendarConstructorMock = vi.hoisted(() => vi.fn());
const plannedRepoMock = vi.hoisted(() => vi.fn());
const plannedUpcomingMock = vi.hoisted(() => vi.fn());

vi.mock("../trpc.ts", async () => {
  const { initTRPC } = await import("@trpc/server");
  const trpc = initTRPC
    .context<{
      db: unknown;
      userId: string | null;
      timezone: string;
      sensorStore?: unknown;
      accessWindow?: unknown;
    }>()
    .create();
  return {
    router: trpc.router,
    protectedProcedure: trpc.procedure,
    cachedProtectedQuery: (options: unknown) => {
      cachedQueryOptions(options);
      return trpc.procedure;
    },
    CacheTTL: { SHORT: 120_000, MEDIUM: 600_000, LONG: 3_600_000 },
  };
});

vi.mock("../repositories/activities-calendar-repository.ts", () => ({
  ActivitiesCalendarRepository: class {
    constructor(...args: unknown[]) {
      calendarConstructorMock(...args);
    }
    getWeekList(input: unknown) {
      repositoryInputMock(input);
      return repositoryResultMock();
    }
    async getPage(input: { page: number; pageSize: number; startDate?: string; endDate?: string }) {
      repositoryInputMock(input);
      const days = await repositoryResultMock();
      return {
        days,
        totalCount: days.flatMap((day: { activities: unknown[] }) => day.activities).length,
        page: input.page,
        pageSize: input.pageSize,
        ...(input.startDate
          ? {
              plannedWindow: {
                startDate: input.startDate,
                endDate: input.endDate ?? "2026-03-20",
              },
            }
          : {}),
      };
    }
  },
}));

vi.mock("../repositories/activity-overview-repository.ts", () => ({
  ActivityOverviewRepository: class {
    getActivityOverview(input: unknown) {
      repositoryInputMock(input);
      return repositoryResultMock();
    }
  },
}));

vi.mock("../repositories/planned-workout-repository.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../repositories/planned-workout-repository.ts")>()),
  PlannedWorkoutRepository: class {
    constructor(...args: unknown[]) {
      plannedRepoMock(...args);
    }
    upcoming(...args: unknown[]) {
      return plannedUpcomingMock(...args);
    }
  },
}));

import { calendarRouter } from "./calendar.ts";

const createCaller = createTestCallerFactory(calendarRouter);

describe("calendarRouter", () => {
  beforeEach(() => {
    repositoryResultMock.mockReset();
    repositoryInputMock.mockReset();
    calendarConstructorMock.mockReset();
    plannedRepoMock.mockReset();
    plannedUpcomingMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each(["success", "failure"] as const)(
    "records calendar read duration on %s",
    async (outcome) => {
      let now = 100;
      const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
      const failure = new Error("calendar read failed");
      const db = {
        execute: vi.fn(async () => {
          now += 12;
          if (outcome === "failure") throw failure;
          return [];
        }),
      };
      const state: ProcedureTiming = {
        path: "calendar.calendarData",
        startedAt: now,
        isQuery: true,
      };

      try {
        const result = activeProcedure.run(state, () =>
          createCaller({ db, userId: "test", timezone: "UTC" }).calendarData({ days: 7 }),
        );
        if (outcome === "failure") {
          await expect(result).rejects.toMatchObject({
            code: "INTERNAL_SERVER_ERROR",
            cause: failure,
          });
        } else {
          await expect(result).resolves.toEqual([]);
        }
        expect(state.calendarReadMs).toBe(12);
        expect(state.calendarRead).toBeUndefined();
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it.each([
    {
      stage: "success",
      total: 45,
      expected: { checkoutMs: 10, queryDriverMs: 20, rowProcessingMs: 15 },
    },
    { stage: "checkout failure", total: 10, expected: { checkoutMs: 10 } },
    { stage: "query failure", total: 30, expected: { checkoutMs: 10, queryDriverMs: 20 } },
  ] as const)("records calendar read phases for $stage", async (scenario) => {
    const failure = new Error("synthetic calendar read failure");
    let elapsed = 100;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const pool = new Pool();
    const release = vi.fn();
    const client = Object.assign(new Client(), { release });
    const row = {
      date: "2026-03-18",
      activity_count: 1,
      total_minutes: 45,
      get canonical_types() {
        elapsed += 15;
        return ["running"];
      },
    };
    const connect = vi.spyOn(pool, "connect").mockImplementation(async () => {
      elapsed += 10;
      if (scenario.stage === "checkout failure") throw failure;
      return client;
    });
    const query = vi.spyOn(client, "query").mockImplementation(async () => {
      elapsed += 20;
      if (scenario.stage === "query failure") throw failure;
      return { command: "SELECT", fields: [], oid: 0, rowCount: 1, rows: [row] };
    });
    const execute =
      scenario.stage === "success"
        ? vi.fn().mockResolvedValue([row])
        : vi.fn().mockRejectedValue(failure);
    const db = { execute, $client: pool };
    const state: ProcedureTiming = {
      path: "calendar.calendarData",
      startedAt: 100,
      isQuery: true,
    };

    try {
      const result = activeProcedure.run(state, () =>
        createCaller({ db, userId: "test", timezone: "UTC" }).calendarData({ days: 7 }),
      );

      if (scenario.stage === "success") {
        await expect(result).resolves.toMatchObject([
          { date: "2026-03-18", activityCount: 1, totalMinutes: 45, activityTypes: ["running"] },
        ]);
      } else {
        await expect(result).rejects.toMatchObject({
          code: "INTERNAL_SERVER_ERROR",
          cause: scenario.stage === "checkout failure" ? failure : { cause: failure },
        });
      }
      expect(connect).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledTimes(scenario.stage === "checkout failure" ? 0 : 1);
      expect(state.calendarReadMs).toBe(scenario.total);
      expect(state.calendarRead).toEqual(scenario.expected);
      if (scenario.stage === "success") expect(release).toHaveBeenCalledWith(undefined);
      if (scenario.stage === "query failure") expect(release).toHaveBeenCalledWith(failure);
    } finally {
      nowSpy.mockRestore();
    }
  });

  describe("upcomingWorkouts", () => {
    const context = {
      db: {},
      userId: "user-1",
      timezone: "America/Los_Angeles",
      accessWindow: {
        kind: "limited" as const,
        startDate: "2026-03-01",
        endDateExclusive: "2026-03-08",
      },
    };

    it("passes the timezone-derived day, access window and optional provider filter", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-03-08T05:30:00.000Z")); // 2026-03-07 in Los Angeles
      plannedUpcomingMock.mockResolvedValueOnce([]);
      await expect(
        createCaller(context).upcomingWorkouts({ providerId: "intervals.icu" }),
      ).resolves.toEqual([]);
      expect(plannedRepoMock).toHaveBeenCalledWith(
        context.db,
        "user-1",
        "2026-03-07",
        "intervals.icu",
        context.accessWindow,
      );
    });

    it("allows an omitted input and leaves the provider filter unset", async () => {
      plannedUpcomingMock.mockResolvedValueOnce([]);
      await expect(createCaller(context).upcomingWorkouts()).resolves.toEqual([]);
      expect(plannedRepoMock).toHaveBeenCalledWith(
        context.db,
        "user-1",
        expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        undefined,
        context.accessWindow,
      );
    });

    it("forwards an explicit date range and activity type to the repository", async () => {
      plannedUpcomingMock.mockResolvedValueOnce([]);
      await expect(
        createCaller(context).upcomingWorkouts({
          dateRange: { startDate: "2026-03-10", endDate: "2026-03-20" },
          activityType: "cycling",
        }),
      ).resolves.toEqual([]);
      expect(plannedUpcomingMock).toHaveBeenCalledWith({
        dateRange: { startDate: "2026-03-10", endDate: "2026-03-20" },
        activityType: "cycling",
      });
    });

    it.each([
      { startDate: "2026-03-20", endDate: "2026-03-10" },
      { startDate: "2026-01-01", endDate: "2026-04-02" },
      { startDate: "2026-02-30", endDate: "2026-03-01" },
      { startDate: "9999-10-01", endDate: "9999-12-30" },
    ])("rejects an invalid planned date range %j", async (dateRange) => {
      await expect(createCaller(context).upcomingWorkouts({ dateRange })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(plannedUpcomingMock).not.toHaveBeenCalled();
    });

    it("accepts a short year-end range that would overflow a +89 day shift", async () => {
      plannedUpcomingMock.mockResolvedValueOnce([]);
      await expect(
        createCaller(context).upcomingWorkouts({
          dateRange: { startDate: "9999-12-01", endDate: "9999-12-20" },
        }),
      ).resolves.toEqual([]);
      expect(plannedUpcomingMock).toHaveBeenCalledWith({
        dateRange: { startDate: "9999-12-01", endDate: "9999-12-20" },
        activityType: undefined,
      });
    });
  });

  it("keeps the released unpaged API and returns a page envelope from V2", async () => {
    const caller = createCaller({
      db: {},
      userId: "user-1",
      timezone: "UTC",
      sensorStore: { query: vi.fn() },
    });
    repositoryResultMock.mockResolvedValueOnce([]);
    await expect(caller.weekList({ weeks: 4, endDate: "2026-03-20" })).resolves.toEqual([]);
    repositoryResultMock.mockResolvedValueOnce([]);
    await expect(
      caller.weekListV2({ weeks: 4, endDate: "2026-03-20", page: 2, pageSize: 10 }),
    ).resolves.toEqual({ days: [], totalCount: 0, page: 2, pageSize: 10 });
    expect(repositoryInputMock).toHaveBeenLastCalledWith({
      weeks: 4,
      endDate: "2026-03-20",
      includeProviderAbsent: false,
      page: 2,
      pageSize: 10,
    });
  });

  it.each([{ query: "hill" }, { title: "hill" }, { location: { kind: "name", name: "Boulder" } }])(
    "rejects retired search filters on the activity feed: %j",
    async (legacyFilter) => {
      const caller = createCaller({
        db: {},
        userId: "user-1",
        timezone: "UTC",
        sensorStore: { query: vi.fn() },
      });
      repositoryResultMock.mockResolvedValue([]);
      const legacyInput = {
        weeks: 4,
        endDate: "2026-03-20",
        ...legacyFilter,
      };
      await expect(caller.weekListV2(legacyInput)).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(repositoryInputMock).not.toHaveBeenCalled();
    },
  );

  it("forwards startDate and returns plannedWindow only for explicit ranges", async () => {
    const caller = createCaller({
      db: {},
      userId: "user-1",
      timezone: "UTC",
      sensorStore: { query: vi.fn() },
    });
    repositoryResultMock.mockResolvedValueOnce([]);
    await expect(
      caller.weekListV2({
        weeks: 4,
        startDate: "2026-03-01",
        endDate: "2026-03-20",
        page: 0,
        pageSize: 10,
      }),
    ).resolves.toEqual({
      days: [],
      totalCount: 0,
      page: 0,
      pageSize: 10,
      plannedWindow: { startDate: "2026-03-01", endDate: "2026-03-20" },
    });
    expect(repositoryInputMock).toHaveBeenLastCalledWith({
      weeks: 4,
      startDate: "2026-03-01",
      endDate: "2026-03-20",
      includeProviderAbsent: false,
      page: 0,
      pageSize: 10,
    });
  });

  it("forwards dateOrder for explicit agenda ranges", async () => {
    const caller = createCaller({
      db: {},
      userId: "user-1",
      timezone: "UTC",
      sensorStore: { query: vi.fn() },
    });
    repositoryResultMock.mockResolvedValueOnce([]);
    await expect(
      caller.weekListV2({
        weeks: 1,
        startDate: "2026-03-01",
        endDate: "2026-03-07",
        dateOrder: "oldest",
        page: 0,
        pageSize: 10,
      }),
    ).resolves.toEqual({
      days: [],
      totalCount: 0,
      page: 0,
      pageSize: 10,
      plannedWindow: { startDate: "2026-03-01", endDate: "2026-03-07" },
    });
    expect(repositoryInputMock).toHaveBeenLastCalledWith({
      weeks: 1,
      startDate: "2026-03-01",
      endDate: "2026-03-07",
      dateOrder: "oldest",
      includeProviderAbsent: false,
      page: 0,
      pageSize: 10,
    });
  });

  it.each([{ page: -1 }, { page: 0.5 }, { pageSize: 0 }, { pageSize: 101 }])(
    "rejects invalid pagination %j",
    async (pagination) => {
      const caller = createCaller({
        db: {},
        userId: "user-1",
        timezone: "UTC",
        sensorStore: { query: vi.fn() },
      });
      await expect(
        caller.weekListV2({ weeks: 4, endDate: "2026-03-20", ...pagination }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(repositoryInputMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    { startDate: "2026-02-30", endDate: "2026-03-01" },
    { startDate: "9999-10-01", endDate: "9999-12-30" },
  ])("rejects an invalid explicit weekListV2 range %j", async (range) => {
    const caller = createCaller({
      db: {},
      userId: "user-1",
      timezone: "UTC",
      sensorStore: { query: vi.fn() },
    });
    await expect(
      caller.weekListV2({
        weeks: 4,
        ...range,
        page: 0,
        pageSize: 10,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(repositoryInputMock).not.toHaveBeenCalled();
  });

  it("accepts a short year-end weekListV2 range that would overflow a +89 day shift", async () => {
    const caller = createCaller({
      db: {},
      userId: "user-1",
      timezone: "UTC",
      sensorStore: { query: vi.fn() },
    });
    repositoryResultMock.mockResolvedValueOnce([]);
    await expect(
      caller.weekListV2({
        weeks: 4,
        startDate: "9999-12-01",
        endDate: "9999-12-20",
        page: 0,
        pageSize: 10,
      }),
    ).resolves.toMatchObject({
      plannedWindow: { startDate: "9999-12-01", endDate: "9999-12-20" },
    });
    expect(repositoryInputMock).toHaveBeenCalled();
  });

  it("versions the activity state cache contract", () => {
    expect(cachedQueryOptions).toHaveBeenCalledWith({
      maxAge: 600_000,
      keyVersion: "activity-calendar-list-v16",
    });
    expect(cachedQueryOptions).toHaveBeenCalledWith({
      maxAge: 600_000,
      keyVersion: "activity-calendar-page-v8",
      scopeByAccessWindow: true,
    });
    expect(cachedQueryOptions).toHaveBeenCalledWith({
      maxAge: 600_000,
      keyVersion: "activity-calendar-overview-v6",
      scopeByAccessWindow: true,
    });
    expect(cachedQueryOptions).toHaveBeenCalledWith({
      maxAge: 3_600_000,
      keyVersion: "calendar-calendarData-v3",
    });
    expect(cachedQueryOptions).toHaveBeenCalledTimes(4);
  });

  it.each(["weekList", "weekListV2"] as const)(
    "surfaces missing ClickHouse analytics store for %s as a precondition error",
    async (procedure) => {
      const caller = createCaller({ db: {}, userId: "user-1", timezone: "UTC" });

      await expect(caller[procedure]({ weeks: 4, endDate: "2026-03-20" })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message:
          "Activity calendar requires the ClickHouse activity analytics store. Set CLICKHOUSE_URL and retry.",
      });
    },
  );

  it("validates weekList output at the API boundary", async () => {
    repositoryResultMock.mockResolvedValueOnce([{ date: "2026-03-18", activities: [{ id: 123 }] }]);
    const caller = createCaller({
      db: {},
      userId: "user-1",
      timezone: "UTC",
      sensorStore: { query: vi.fn() },
    });

    await expect(caller.weekListV2({ weeks: 4, endDate: "2026-03-20" })).rejects.toBeInstanceOf(
      TRPCError,
    );
  });

  it.each(["indoor", "virtual", "road", null])(
    "preserves cycling modality %s and normalizes weekList dates at the API boundary",
    async (modality) => {
      repositoryResultMock.mockResolvedValueOnce([
        {
          date: new Date("2026-03-18T12:00:00.000Z"),
          activities: [
            {
              id: "activity-1",
              name: "Trainer Ride",
              activityType: "cycling",
              primaryActivityType: "running",
              modality,
              startedAt: new Date("2026-03-18T07:00:00.000Z"),
              endedAt: "2026-03-18 08:00:00+00",
              localTimeContext: {
                timezone: null,
                startUtcOffsetMinutes: null,
                endUtcOffsetMinutes: null,
                source: "unknown",
              },
              durationMin: 60,
              source: {
                origin: { status: "unresolved", candidateMemberActivityIds: [] },
                primarySourceLabel: null,
                sourceCount: 2,
                overlapSummary: "2 matched source records",
                tree: { primary: null, otherSources: [] },
              },
              lastProcessedAt: "2026-03-18 08:07:00+00",
              distanceMeters: 0,
              distanceState: { status: "available" },
              elevationGainM: 0,
              elevationState: { status: "available" },
              location: null,
              tss: null,
              stats: [
                {
                  status: "missing",
                  label: "Training Stress Score",
                  reason:
                    "Record average power and set functional threshold power, or record average heart rate and set maximum heart rate.",
                },
              ],
            },
          ],
        },
      ]);
      const caller = createCaller({
        db: {},
        userId: "user-1",
        timezone: "UTC",
        sensorStore: { query: vi.fn() },
      });

      await expect(
        caller.weekListV2({ weeks: 4, endDate: "2026-03-20" }).then((result) => result.days),
      ).resolves.toEqual([
        {
          date: "2026-03-18",
          activities: [
            expect.objectContaining({
              activityType: "cycling",
              primaryActivityType: "running",
              modality,
              startedAt: "2026-03-18T07:00:00.000Z",
              endedAt: "2026-03-18T08:00:00.000Z",
              source: {
                origin: { status: "unresolved", candidateMemberActivityIds: [] },
                primarySourceLabel: null,
                sourceCount: 2,
                overlapSummary: "2 matched source records",
                tree: { primary: null, otherSources: [] },
              },
              lastProcessedAt: "2026-03-18T08:07:00.000Z",
            }),
          ],
        },
      ]);
    },
  );

  it("accepts a server-authored unavailable activity stat at the API boundary", async () => {
    repositoryResultMock.mockResolvedValueOnce([
      {
        date: "2026-03-18",
        activities: [
          {
            id: "activity-1",
            name: "Trainer Ride",
            activityType: "indoor_cycling",
            primaryActivityType: null,
            modality: "indoor",
            startedAt: "2026-03-18T07:00:00.000Z",
            endedAt: "2026-03-18T08:00:00.000Z",
            localTimeContext: {
              timezone: null,
              startUtcOffsetMinutes: null,
              endUtcOffsetMinutes: null,
              source: "unknown",
            },
            durationMin: 60,
            source: {
              origin: { status: "unresolved", candidateMemberActivityIds: [] },
              primarySourceLabel: null,
              sourceCount: 1,
              overlapSummary: null,
              tree: { primary: null, otherSources: [] },
            },
            lastProcessedAt: "2026-03-18T08:07:00.000Z",
            distanceMeters: null,
            distanceState: { status: "missing", reason: "Distance not recorded" },
            elevationGainM: null,
            elevationState: { status: "missing", reason: "Elevation gain not recorded" },
            location: null,
            tss: null,
            stats: [
              {
                status: "missing",
                label: "Training Stress Score",
                reason:
                  "Record average power, or record average heart rate and set maximum heart rate.",
              },
            ],
          },
        ],
      },
    ]);
    const caller = createCaller({
      db: {},
      userId: "user-1",
      timezone: "UTC",
      sensorStore: { query: vi.fn() },
    });

    await expect(
      caller.weekListV2({ weeks: 4, endDate: "2026-03-20" }).then((result) => result.days),
    ).resolves.toEqual([
      {
        date: "2026-03-18",
        activities: [
          expect.objectContaining({
            stats: [
              {
                status: "missing",
                label: "Training Stress Score",
                reason:
                  "Record average power, or record average heart rate and set maximum heart rate.",
              },
            ],
          }),
        ],
      },
    ]);
  });

  it("preserves exported map previews on activity location at the API boundary", async () => {
    repositoryResultMock.mockResolvedValueOnce([
      {
        date: "2026-03-18",
        activities: [
          {
            id: "activity-1",
            name: "Morning Run",
            activityType: "running",
            primaryActivityType: null,
            modality: null,
            startedAt: "2026-03-18T07:00:00.000Z",
            endedAt: "2026-03-18T08:00:00.000Z",
            localTimeContext: {
              timezone: null,
              startUtcOffsetMinutes: null,
              endUtcOffsetMinutes: null,
              source: "unknown",
            },
            durationMin: 60,
            source: {
              origin: { status: "unresolved", candidateMemberActivityIds: [] },
              primarySourceLabel: null,
              sourceCount: 1,
              overlapSummary: null,
              tree: { primary: null, otherSources: [] },
            },
            lastProcessedAt: "2026-03-18T08:07:00.000Z",
            distanceMeters: 5000,
            distanceState: { status: "available" },
            elevationGainM: 120,
            elevationState: { status: "available" },
            location: {
              kind: "recorded_gps",
              centroidLat: 37.7749,
              centroidLng: -122.4194,
              mapPreview: {
                width: 1024,
                height: 576,
                center: [-122.40966797, 37.77505678],
                zoom: 14,
                routePath: [
                  { x: 400, y: 250 },
                  { x: 480, y: 220 },
                ],
              },
            },
            tss: null,
            stats: [
              {
                status: "missing",
                label: "Training Stress Score",
                reason:
                  "Record average power and set functional threshold power, or record average heart rate and set maximum heart rate.",
              },
            ],
          },
        ],
      },
    ]);
    const caller = createCaller({
      db: {},
      userId: "user-1",
      timezone: "UTC",
      sensorStore: { query: vi.fn() },
    });

    await expect(
      caller.weekListV2({ weeks: 4, endDate: "2026-03-20" }).then((result) => result.days),
    ).resolves.toEqual([
      {
        date: "2026-03-18",
        activities: [
          expect.objectContaining({
            location: {
              kind: "recorded_gps",
              centroidLat: 37.7749,
              centroidLng: -122.4194,
              mapPreview: {
                width: 1024,
                height: 576,
                center: [-122.40966797, 37.77505678],
                zoom: 14,
                routePath: [
                  { x: 400, y: 250 },
                  { x: 480, y: 220 },
                ],
              },
            },
          }),
        ],
      },
    ]);
  });

  it("passes the selected activity type through to weekList", async () => {
    repositoryResultMock.mockResolvedValueOnce([]);
    const caller = createCaller({
      db: {},
      userId: "user-1",
      timezone: "UTC",
      sensorStore: { query: vi.fn() },
    });

    await caller.weekListV2({ weeks: 8, endDate: "2026-03-20", activityType: "running" });

    expect(repositoryInputMock).toHaveBeenCalledWith({
      weeks: 8,
      endDate: "2026-03-20",
      activityType: "running",
      includeProviderAbsent: false,
      page: 0,
      pageSize: 20,
    });
  });

  it("returns server-computed activity overview totals", async () => {
    repositoryResultMock.mockResolvedValueOnce({
      activityCount: 2,
      totalMinutes: 150,
      totalDistanceMeters: null,
      totalDistanceState: { status: "missing", reason: "Distance not recorded" },
      totalElevationGainM: null,
      totalElevationState: { status: "missing", reason: "Elevation gain not recorded" },
      activityTypes: ["cycling", "running"],
      comparison: {
        periodLabel: "previous 4 weeks",
        activityCount: { magnitude: 2, trend: "higher" },
        totalMinutes: { magnitude: 150, trend: "higher" },
        totalDistanceMeters: {
          magnitude: null,
          trend: "unavailable",
          state: { status: "missing", reason: "Distance not recorded" },
        },
        totalElevationGainM: {
          magnitude: null,
          trend: "unavailable",
          state: { status: "missing", reason: "Elevation gain not recorded" },
        },
      },
    });
    const caller = createCaller({
      db: {},
      userId: "user-1",
      timezone: "UTC",
      sensorStore: { query: vi.fn() },
    });

    await expect(caller.activityOverview({ weeks: 4, endDate: "2026-03-20" })).resolves.toEqual({
      activityCount: 2,
      totalMinutes: 150,
      totalDistanceMeters: null,
      totalDistanceState: { status: "missing", reason: "Distance not recorded" },
      totalElevationGainM: null,
      totalElevationState: { status: "missing", reason: "Elevation gain not recorded" },
      activityTypes: ["cycling", "running"],
      comparison: {
        periodLabel: "previous 4 weeks",
        activityCount: { magnitude: 2, trend: "higher" },
        totalMinutes: { magnitude: 150, trend: "higher" },
        totalDistanceMeters: {
          magnitude: null,
          trend: "unavailable",
          state: { status: "missing", reason: "Distance not recorded" },
        },
        totalElevationGainM: {
          magnitude: null,
          trend: "unavailable",
          state: { status: "missing", reason: "Elevation gain not recorded" },
        },
      },
    });
  });

  it("passes the selected activity type through to activityOverview", async () => {
    repositoryResultMock.mockResolvedValueOnce({
      activityCount: 1,
      totalMinutes: 60,
      totalDistanceMeters: 5000,
      totalDistanceState: { status: "available" },
      totalElevationGainM: 120,
      totalElevationState: { status: "available" },
      activityTypes: ["cycling", "running"],
      comparison: {
        periodLabel: "previous 4 weeks",
        activityCount: { magnitude: 1, trend: "higher" },
        totalMinutes: { magnitude: 60, trend: "higher" },
        totalDistanceMeters: {
          magnitude: 5000,
          trend: "higher",
          state: { status: "available" },
        },
        totalElevationGainM: {
          magnitude: 120,
          trend: "higher",
          state: { status: "available" },
        },
      },
    });
    const caller = createCaller({
      db: {},
      userId: "user-1",
      timezone: "UTC",
      sensorStore: { query: vi.fn() },
    });

    await caller.activityOverview({ weeks: 4, endDate: "2026-03-20", activityType: "running" });

    expect(repositoryInputMock).toHaveBeenCalledWith({
      weeks: 4,
      endDate: "2026-03-20",
      activityType: "running",
      includeProviderAbsent: false,
    });
  });
});
