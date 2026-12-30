import { channel } from "node:diagnostics_channel";
import { ClientRequest } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { activeProcedure, type ProcedureTiming, TrpcTiming } from "../trpc-timing.ts";
import { activityChartReadTiming } from "./activity-chart-read-timing.ts";
import { ClickHouseActivitySensorStore } from "./clickhouse-activity-sensor-store.ts";
import { LimitedActivitySensorStore } from "./limited-activity-sensor-store.ts";

describe("ClickHouseActivitySensorStore", () => {
  function makeSyntheticClientRequest(): ClientRequest {
    return Object.create(ClientRequest.prototype);
  }

  function makeStore(rows: Record<string, unknown>[] = []) {
    const json = vi.fn().mockResolvedValue(rows);
    const query = vi.fn().mockResolvedValue({ json });
    const command = vi.fn().mockResolvedValue(undefined);
    const client = { command, query };
    return { store: new ClickHouseActivitySensorStore(client), command, query, json };
  }

  const window = {
    activityId: "22222222-2222-2222-2222-222222222222",
    userId: "11111111-1111-1111-1111-111111111111",
    startedAt: "2024-01-15T10:00:00.000Z",
    endedAt: "2024-01-15T11:00:00.000Z",
    memberActivityIds: [
      "22222222-2222-2222-2222-222222222222",
      "33333333-3333-3333-3333-333333333333",
    ],
  };

  it("passes abort signals to raw ClickHouse queries", async () => {
    const { store, query } = makeStore([{ ok: 1 }]);
    const abortController = new AbortController();

    await store.query(z.object({ ok: z.number() }), "SELECT 1 AS ok", undefined, {
      abortSignal: abortController.signal,
    });

    expect(query).toHaveBeenCalledWith({
      query: "SELECT 1 AS ok",
      format: "JSONEachRow",
      query_params: {},
      abort_signal: abortController.signal,
    });
  });

  it("forwards a query ID to the ClickHouse client", async () => {
    const { store, query } = makeStore([{ ok: 1 }]);

    await store.query(z.object({ ok: z.number() }), "SELECT 1 AS ok", undefined, {
      queryId: "generated-query-id",
    });

    expect(query).toHaveBeenCalledWith({
      query: "SELECT 1 AS ok",
      format: "JSONEachRow",
      query_params: {},
      query_id: "generated-query-id",
    });
  });

  it("requests multipart params for large bounded array sets", async () => {
    const { store, query } = makeStore([{ ok: 1 }]);

    await store.query(
      z.object({ ok: z.number() }),
      "SELECT 1 AS ok",
      { ids: [1, 2] },
      {
        useMultipartParams: true,
      },
    );

    expect(query).toHaveBeenCalledWith({
      query: "SELECT 1 AS ok",
      format: "JSONEachRow",
      query_params: { ids: [1, 2] },
      use_multipart_params: true,
    });
  });

  it("records dashboardV2 generic query phases and a numeric procedure offset", async () => {
    const json = vi.fn().mockResolvedValue([{ value: 42 }]);
    const query = vi.fn().mockResolvedValue({
      json,
      response_headers: { "x-clickhouse-summary": '{"elapsed_ns":"7000000"}' },
    });
    const store = new ClickHouseActivitySensorStore({ command: vi.fn(), query });
    const queryTiming: Record<string, number> = {};
    const procedure = {
      path: "mobileDashboard.dashboardV2",
      startedAt: Date.now() - 80,
      isQuery: true,
    };
    vi.spyOn(performance, "now")
      .mockReturnValueOnce(10)
      .mockReturnValueOnce(19)
      .mockReturnValueOnce(20)
      .mockReturnValueOnce(32)
      .mockReturnValueOnce(33)
      .mockReturnValueOnce(47);

    try {
      await activeProcedure.run(procedure, () =>
        activityChartReadTiming.run({ queryTiming }, () =>
          store.query(z.object({ value: z.number() }), "SELECT 42 AS value", {
            privateInput: "synthetic-private-value",
          }),
        ),
      );

      expect(queryTiming).toEqual({
        queryOffsetMs: expect.any(Number),
        queryMs: 9,
        clickHouseElapsedMs: 7,
        bodyAndJsonMs: 12,
        mapRowsMs: 14,
      });
      expect(queryTiming.queryOffsetMs).toBeGreaterThanOrEqual(80);
      expect(JSON.stringify(queryTiming)).not.toContain("synthetic-private-value");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("captures isolated dashboard HTTP offsets with interleaved synthetic requests", async () => {
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const requests: ClientRequest[] = [];
    const completions: Array<() => void> = [];
    const json = vi.fn().mockResolvedValue([{ value: 42 }]);
    const query = vi.fn(
      () =>
        new Promise<{ json: typeof json }>((resolve) => {
          const request = makeSyntheticClientRequest();
          requests.push(request);
          completions.push(() => resolve({ json }));
          queueMicrotask(() => {
            channel("http.client.request.created").publish({ request });
            channel("http.client.request.created").publish({
              request: makeSyntheticClientRequest(),
            });
          });
        }),
    );
    const store = new ClickHouseActivitySensorStore({ command: vi.fn(), query });
    const first: Record<string, number> = {};
    const second: Record<string, number> = {};
    const unrelated: Record<string, number> = {};
    const read = (path: string, timing: Record<string, number>) =>
      activeProcedure.run({ path, startedAt: now, isQuery: true }, () =>
        activityChartReadTiming.run({ queryTiming: timing }, () =>
          store.query(z.object({ value: z.number() }), "SELECT 42 AS value"),
        ),
      );

    try {
      const firstRead = read("mobileDashboard.dashboardV2", first);
      now = 102;
      const secondRead = read("mobileDashboard.dashboardV2", second);
      now = 105;
      await Promise.resolve();

      now = 110;
      requests[0]?.emit("socket", {});
      now = 113;
      requests[1]?.emit("socket", {});
      now = 120;
      requests[0]?.emit("finish");
      now = 124;
      requests[1]?.emit("finish");
      now = 139;
      requests[0]?.emit("response", {});
      now = 144;
      requests[1]?.emit("response", {});
      now = 150;
      completions[0]?.();
      completions[1]?.();
      await Promise.all([firstRead, secondRead]);

      expect(first).toMatchObject({
        requestCreatedOffsetMs: 5,
        socketAssignedOffsetMs: 10,
        requestFinishedOffsetMs: 20,
        responseOffsetMs: 39,
        queryMs: 50,
      });
      expect(second).toMatchObject({
        requestCreatedOffsetMs: 3,
        socketAssignedOffsetMs: 11,
        requestFinishedOffsetMs: 22,
        responseOffsetMs: 42,
        queryMs: 48,
      });

      now = 200;
      const unrelatedRead = read("activity.stream", unrelated);
      now = 205;
      await Promise.resolve();
      requests[2]?.emit("socket", {});
      requests[2]?.emit("finish");
      requests[2]?.emit("response", {});
      now = 210;
      completions[2]?.();
      await unrelatedRead;

      expect(unrelated).not.toHaveProperty("requestCreatedOffsetMs");
      expect(unrelated).not.toHaveProperty("socketAssignedOffsetMs");
      expect(unrelated).not.toHaveProperty("requestFinishedOffsetMs");
      expect(unrelated).not.toHaveProperty("responseOffsetMs");
      expect(JSON.stringify([first, second, unrelated])).not.toContain("SELECT");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("omits unavailable dashboardV2 phases and keeps the read scoped to its procedure", async () => {
    const query = vi.fn().mockRejectedValue(new Error("synthetic query failure"));
    const store = new ClickHouseActivitySensorStore({ command: vi.fn(), query });
    const queryTiming: Record<string, number> = {};
    const procedure = {
      path: "mobileDashboard.dashboardV2",
      startedAt: Date.now(),
      isQuery: true,
    };

    await expect(
      activeProcedure.run(procedure, () =>
        activityChartReadTiming.run({ queryTiming }, () =>
          store.query(z.object({ value: z.number() }), "SELECT 1 AS value"),
        ),
      ),
    ).rejects.toThrow("synthetic query failure");

    expect(queryTiming).toMatchObject({ queryOffsetMs: expect.any(Number) });
    expect(queryTiming).not.toHaveProperty("queryMs");
    expect(queryTiming).not.toHaveProperty("clickHouseElapsedMs");
    expect(queryTiming).not.toHaveProperty("bodyAndJsonMs");
    expect(queryTiming).not.toHaveProperty("mapRowsMs");
  });

  it("omits an unavailable ClickHouse summary while recording completed dashboardV2 phases", async () => {
    const json = vi.fn().mockResolvedValue([{ value: 1 }]);
    const query = vi.fn().mockResolvedValue({ json });
    const store = new ClickHouseActivitySensorStore({ command: vi.fn(), query });
    const queryTiming: Record<string, number> = {};

    await activityChartReadTiming.run({ queryTiming }, () =>
      store.query(z.object({ value: z.number() }), "SELECT 1 AS value"),
    );

    expect(queryTiming).toMatchObject({
      queryMs: expect.any(Number),
      bodyAndJsonMs: expect.any(Number),
      mapRowsMs: expect.any(Number),
    });
    expect(queryTiming).not.toHaveProperty("clickHouseElapsedMs");
  });

  it("does not instrument generic reads outside an opted-in query context", async () => {
    const { store } = makeStore([{ value: 1 }]);

    await store.query(z.object({ value: z.number() }), "SELECT 1 AS value");

    expect(activityChartReadTiming.getStore()).toBeUndefined();
  });

  it("keeps concurrent dashboardV2 timings scoped while the limited store queues one read", async () => {
    const firstGate = Promise.withResolvers<{
      json: () => Promise<Array<Record<string, unknown>>>;
      response_headers: { "x-clickhouse-summary": string };
    }>();
    const firstStarted = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const query = vi
      .fn()
      .mockImplementationOnce(() => {
        firstStarted.resolve();
        return firstGate.promise;
      })
      .mockImplementationOnce(async () => {
        secondStarted.resolve();
        return {
          json: async () => [{ value: 2 }],
          response_headers: { "x-clickhouse-summary": '{"elapsed_ns":"22000000"}' },
        };
      });
    const clickHouseStore = new ClickHouseActivitySensorStore({ command: vi.fn(), query });
    const store = new LimitedActivitySensorStore(clickHouseStore, 1);
    const firstTiming: Record<string, number> = {};
    const secondTiming: Record<string, number> = {};
    const firstProcedure: ProcedureTiming = {
      path: "mobileDashboard.dashboardV2",
      startedAt: 10_000,
      isQuery: true,
      timing: new TrpcTiming(),
    };
    const secondProcedure: ProcedureTiming = {
      path: "mobileDashboard.dashboardV2",
      startedAt: 20_000,
      isQuery: true,
      timing: new TrpcTiming(),
    };
    const dateNow = vi.spyOn(Date, "now").mockReturnValue(50_000);

    try {
      const firstRead = activeProcedure.run(firstProcedure, () =>
        activityChartReadTiming.run({ queryTiming: firstTiming }, () =>
          store.query(z.object({ value: z.number() }), "first distinct query"),
        ),
      );
      await firstStarted.promise;
      const secondRead = activeProcedure.run(secondProcedure, () =>
        activityChartReadTiming.run({ queryTiming: secondTiming }, () =>
          store.query(z.object({ value: z.number() }), "second distinct query"),
        ),
      );
      await Promise.resolve();

      expect(query).toHaveBeenCalledTimes(1);
      expect(firstTiming.queryOffsetMs).toBe(40_000);
      expect(secondTiming.queryOffsetMs).toBeUndefined();

      firstGate.resolve({
        json: async () => [{ value: 1 }],
        response_headers: { "x-clickhouse-summary": '{"elapsed_ns":"11000000"}' },
      });
      await expect(firstRead).resolves.toEqual([{ value: 1 }]);
      await secondStarted.promise;
      await expect(secondRead).resolves.toEqual([{ value: 2 }]);

      expect(secondTiming.queryOffsetMs).toBe(30_000);
      expect(firstTiming.clickHouseElapsedMs).toBe(11);
      expect(secondTiming.clickHouseElapsedMs).toBe(22);
      expect(firstProcedure.clickhouseReads?.[0]?.queryId).toBe(query.mock.calls[0]?.[0].query_id);
      expect(secondProcedure.clickhouseReads?.[0]?.queryId).toBe(query.mock.calls[1]?.[0].query_id);
      expect(firstProcedure.clickhouseReads?.[0]?.queryId).not.toBe(
        secondProcedure.clickhouseReads?.[0]?.queryId,
      );
    } finally {
      dateNow.mockRestore();
    }
  });

  it("queries precomputed activity stream points from the ClickHouse read model", async () => {
    const { store, query } = makeStore([
      {
        recorded_at: "2024-01-15 10:00:00.000",
        heart_rate: 140,
        power: null,
        speed: null,
        cadence: null,
        altitude: null,
        lat: null,
        lng: null,
      },
    ]);

    const rows = await store.getStream(window, 500);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.recorded_at).toBe("2024-01-15T10:00:00.000Z");
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "JSONEachRow",
        query: expect.stringContaining("analytics.activity_stream_points"),
        query_params: {
          activityId: window.activityId,
          isPointOnly: false,
          maxPoints: 500,
          memberActivityIds: window.memberActivityIds,
          selectedChannels: [],
          selectedSources: [],
          userId: window.userId,
          windowEndedAt: window.endedAt,
          windowStartedAt: window.startedAt,
        },
      }),
    );
    const queryText = query.mock.calls[0]?.[0]?.query;
    expect(queryText).not.toContain("analytics.daily_health_sensor");
    expect(queryText).not.toContain("analytics.activity_sensor_sample");
    expect(queryText).not.toContain("analytics.activity_location_sample");
    expect(queryText).not.toContain("fitness.metric_stream");
    expect(queryText).not.toContain("fitness.deduped_sensor");
    expect(queryText).not.toContain("analytics.deduped_sensor");
    expect(queryText).not.toContain("analytics.deduped_location");
  });

  it("selects HR and power independently while preserving other chart channels", async () => {
    const { store, query } = makeStore([]);
    await store.getStream(window, 500, { heartRate: "garmin", power: "wahoo" });
    const options = query.mock.calls[0]?.[0];
    expect(options.query_params).toMatchObject({
      selectedChannels: ["heart_rate", "power"],
      selectedSources: ["garmin", "wahoo"],
      memberActivityIds: window.memberActivityIds,
    });
    expect(options.query).toContain("analytics.sensor_scalar_sample FINAL");
    expect(options.query).not.toContain("analytics.daily_health_sensor");
  });

  it("retains decoded skin-temperature sample time independently of the shared point time", async () => {
    const { store, query } = makeStore([
      {
        recorded_at: "2024-01-15 10:00:00.000",
        heart_rate: 140,
        power: null,
        speed: null,
        cadence: null,
        altitude: null,
        lat: null,
        lng: null,
        skin_temperature: 32.18,
        skin_temperature_recorded_at: "2024-01-15 10:00:17.000",
      },
    ]);

    const rows = await store.getStream(window, 500, {
      skinTemperature: '["whoop_ble","strap-a"]',
    });

    expect(rows[0]).toMatchObject({
      recorded_at: "2024-01-15T10:00:00.000Z",
      heart_rate: 140,
      skin_temperature: 32.18,
      skin_temperature_recorded_at: "2024-01-15T10:00:17.000Z",
    });
    const options = query.mock.calls[0]?.[0];
    expect(options.query_params).toMatchObject({
      selectedChannels: ["skin_temperature"],
      selectedSources: ['["whoop_ble","strap-a"]'],
    });
    expect(options.query).toContain("analytics.daily_health_sensor AS health_sensor FINAL");
    expect(options.query).not.toContain("analytics.activity_sensor_sample");
    expect(options.query).not.toContain("ingest.metric_stream");
  });

  it("returns no stream points when the read model has no rows", async () => {
    const { store } = makeStore([]);

    await expect(store.getStream(window, 500)).resolves.toEqual([]);
  });

  it("returns no sensor data for a point-only climbing window", async () => {
    const staleRows = [{ zone: 1, seconds: 12 }];
    const { store, query } = makeStore(staleRows);
    const pointOnlyWindow = { ...window, providerType: "climbing_log", endedAt: null };

    await expect(store.getStream(pointOnlyWindow, 500)).resolves.toEqual([]);
    await expect(store.getHeartRateZoneSeconds(pointOnlyWindow)).resolves.toEqual([]);
    await expect(store.getPowerZoneSeconds(pointOnlyWindow, 275)).resolves.toEqual([]);

    expect(query).not.toHaveBeenCalled();
  });

  it("queries activity summaries from the ClickHouse analytics schema", async () => {
    const { store, query } = makeStore([
      {
        activity_id: window.activityId,
        avg_hr: 145,
        max_hr: 170,
        avg_power: 210,
        max_power: 400,
        avg_speed: 8,
        max_speed: 12,
        avg_cadence: 85,
        total_distance: 30000,
        elevation_gain_m: 500,
        elevation_loss_m: 450,
        sample_count: 3600,
      },
    ]);

    const rows = await store.getActivitySummaries([window.activityId]);

    expect(rows[0]?.avg_hr).toBe(145);
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        query: expect.stringContaining("FROM analytics.activity_summary"),
        query_params: { activityIds: [window.activityId] },
      }),
    );
    const queryText = query.mock.calls[0]?.[0]?.query;
    expect(queryText).not.toContain("analytics.v_activity");
    expect(queryText).not.toContain("cadence_basis");
    expect(queryText).toContain(
      "SELECT arrayJoin(CAST({activityIds:Array(String)}, 'Array(UUID)'))",
    );
  });

  it("zips history IDs and versions from the same ordered entries", async () => {
    const { store, query } = makeStore([]);
    const entries = [
      { id: "22222222-2222-2222-2222-222222222222", refreshVersion: "2" },
      { id: "11111111-1111-1111-1111-111111111111", refreshVersion: "1" },
    ];

    await store.getActivitySummaries(["99999999-9999-9999-9999-999999999999"], {
      history: { userId: "owner-user", entries },
    });

    const params = z
      .object({
        userId: z.string(),
        activityIds: z.array(z.string()),
        refreshVersions: z.array(z.string()),
      })
      .parse(query.mock.calls[0]?.[0]?.query_params);
    expect(params.userId).toBe("owner-user");
    expect(params.activityIds).toEqual(entries.map((entry) => entry.id));
    expect(params.refreshVersions).toEqual(entries.map((entry) => entry.refreshVersion));
    expect(query.mock.calls[0]?.[0]?.query).toContain(
      "arrayZip({activityIds:Array(UUID)}, {refreshVersions:Array(String)})",
    );
  });

  it("adds running form columns only when opted in", async () => {
    const { store, query } = makeStore([]);

    await store.getActivitySummaries([window.activityId], { includeRunningForm: true });

    const queryText = query.mock.calls[0]?.[0]?.query;
    expect(queryText).toContain("cadence_basis");
    expect(queryText).toContain("cadence_coverage_percent");
    expect(queryText).toContain("coalesce(avg_ground_contact_time, avg_stance_time)");
  });

  it("returns no activity summaries when ClickHouse returns no rows", async () => {
    const { store } = makeStore([]);

    await expect(store.getActivitySummaries([window.activityId])).resolves.toEqual([]);
  });

  it("loads power curve samples from activity summary", async () => {
    const { store, query } = makeStore([]);

    await store.getPowerCurveSamples(90, window.userId, "UTC", ["cycling"]);

    const queryText = query.mock.calls[0]?.[0]?.query;
    expect(queryText).toContain("analytics.deduped_activities");
    expect(queryText).not.toContain("analytics.v_activity");
    expect(queryText).toContain("activity.activity_id AS activity_id");
    expect(queryText).toContain("analytics.deduped_sensor");
    expect(queryText).toContain("activity.started_at > now() - toIntervalDay({days:UInt32})");
    expect(query.mock.calls[0]?.[0]?.query_params).toMatchObject({
      days: 90,
      activityTypes: ["cycling"],
    });
  });

  it("omits the activity date lower bound for unbounded power curve samples", async () => {
    const { store, query } = makeStore([]);

    await store.getPowerCurveSamples(null, window.userId, "UTC", ["cycling"]);

    const queryText = query.mock.calls[0]?.[0]?.query;
    expect(queryText).toContain("analytics.deduped_activities");
    expect(queryText).not.toContain("activity.started_at > now() - toIntervalDay");
    expect(query.mock.calls[0]?.[0]?.query_params).not.toHaveProperty("days");
  });

  it("loads normalized power samples from activity summary", async () => {
    const { store, query } = makeStore([]);

    await store.getNormalizedPowerSamples(365, window.userId, "UTC", ["cycling"]);

    const queryText = query.mock.calls[0]?.[0]?.query;
    expect(queryText).toContain("analytics.deduped_activities");
    expect(queryText).not.toContain("analytics.v_activity");
    expect(queryText).toContain("activity.activity_id AS activity_id");
    expect(queryText).toContain("analytics.deduped_sensor");
    expect(queryText).toContain("has({activityTypes:Array(String)}, activity.canonical_type)");
    expect(queryText).toContain("activity.started_at > now() - toIntervalDay({days:UInt32})");
    expect(queryText).not.toContain("enduranceActivityTypes");
    expect(query.mock.calls[0]?.[0]?.query_params).toMatchObject({
      days: 365,
      activityTypes: ["cycling"],
    });
  });

  it("omits the activity date lower bound for unbounded normalized power samples", async () => {
    const { store, query } = makeStore([]);

    await store.getNormalizedPowerSamples(null, window.userId, "UTC", ["cycling"]);

    const queryText = query.mock.calls[0]?.[0]?.query;
    expect(queryText).toContain("analytics.deduped_activities");
    expect(queryText).not.toContain("activity.started_at > now() - toIntervalDay");
    expect(query.mock.calls[0]?.[0]?.query_params).not.toHaveProperty("days");
  });

  it("loads VO2 max estimates from the compact activity read model", async () => {
    const { store, query } = makeStore([
      {
        activity_id: window.activityId,
        activity_date: "2026-04-28",
        method: "cycling_power",
        vo2max: 50,
      },
    ]);

    const rows = await store.getVo2MaxEstimates("2026-04-28", 90, window.userId, "UTC");

    expect(rows).toEqual([
      {
        activity_id: window.activityId,
        activity_date: "2026-04-28",
        method: "cycling_power",
        vo2max: 50,
      },
    ]);
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "JSONEachRow",
        query_params: expect.objectContaining({
          endDate: "2026-04-28",
          days: 90,
          userId: window.userId,
          timezone: "UTC",
        }),
      }),
    );
    const queryText = query.mock.calls[0]?.[0]?.query;
    expect(queryText).toContain("FROM analytics.activity_vo2max_estimate FINAL");
    expect(queryText).not.toContain("analytics.deduped_sensor");
    expect(queryText).not.toContain("analytics.v_activity");
    expect(queryText).not.toContain("analytics.v_body_measurement");
    expect(queryText).not.toContain("resting_heart_rate AS");
    expect(queryText).not.toContain("analytics.resting_heart_rate_sleep_window");
    expect(queryText).not.toContain("fitness.derived_vo2max_estimates");
    expect(queryText).not.toContain("fitness.metric_stream");
  });

  it("counts power zones from the same bounded source selection", async () => {
    const { store, query } = makeStore([{ zone: 1, seconds: 5 }]);

    const rows = await store.getPowerZoneSeconds(window, 275);

    expect(rows).toEqual([{ zone: 1, seconds: 5 }]);
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "JSONEachRow",
        query_params: {
          activityId: window.activityId,
          ftp: 275,
          userId: window.userId,
          windowEndedAt: window.endedAt,
          windowStartedAt: window.startedAt,
        },
      }),
    );
    const queryText = query.mock.calls[0]?.[0]?.query;
    expect(queryText).toContain("FROM analytics.activity_sensor_sample FINAL");
    expect(queryText).toContain("user_id = {userId:UUID}");
    expect(queryText).toContain("activity_id = {activityId:UUID}");
    expect(queryText).not.toContain("analytics.deduped_sensor");
    expect(queryText).toContain(
      "recorded_at >= parseDateTime64BestEffort({windowStartedAt:String})",
    );
    expect(queryText).toContain("recorded_at <= parseDateTime64BestEffort({windowEndedAt:String})");
    expect(queryText).toContain("is_deleted = 0");
    expect(queryText).toContain("channel = 'power'");
  });

  it("caps open-ended activity windows before reading precomputed stream points", async () => {
    const openEndedWindow = { ...window, endedAt: undefined };
    const { store, query } = makeStore([]);

    await store.getStream(openEndedWindow, 500);

    const queryText = query.mock.calls[0]?.[0]?.query;
    expect(query.mock.calls[0]?.[0]?.query_params).toEqual(
      expect.objectContaining({
        windowEndedAt: "2024-01-15T22:00:00.000Z",
      }),
    );
    expect(queryText).toContain("point.1 <= parseDateTime64BestEffort({windowEndedAt:String})");
  });

  it("loads heart-rate zones from the ClickHouse read model", async () => {
    const { store, query } = makeStore([{ zone: 0, seconds: 5 }]);

    const rows = await store.getHeartRateZoneSeconds(window);

    expect(rows).toEqual([{ zone: 0, seconds: 5 }]);
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "JSONEachRow",
        query_params: {
          activityId: window.activityId,
          userId: window.userId,
          windowEndedAt: window.endedAt,
          windowStartedAt: window.startedAt,
        },
      }),
    );
    const queryText = query.mock.calls[0]?.[0]?.query;
    expect(queryText).toContain("activity_id = {activityId:UUID}");
    expect(queryText).not.toContain("activity_id IN {activityIds:Array(UUID)}");
    expect(queryText).toContain("analytics.activity_heart_rate_zones");
    expect(queryText).toContain("ARRAY JOIN zones AS zone_tuple");
    expect(queryText).toContain("AND is_deleted = 0");
    expect(queryText).toContain("sum(zone_tuple.2) AS seconds");
    expect(queryText).toContain("GROUP BY zone_tuple.1");
    expect(queryText).not.toContain("analytics.deduped_sensor");
    expect(queryText).not.toContain("analytics.activity_sensor_sample");
    expect(queryText).not.toContain("FROM (SELECT number AS zone FROM numbers(6)) AS zones");
  });

  it("returns no heart-rate zones when the read model has no rows", async () => {
    const { store } = makeStore([]);

    await expect(store.getHeartRateZoneSeconds(window)).resolves.toEqual([]);
  });

  it("coerces numeric ClickHouse read-model rows at runtime", async () => {
    const { store } = makeStore([
      {
        recorded_at: "2024-01-15 10:00:00.000",
        heart_rate: "140",
        power: "225.5",
        speed: null,
        cadence: "90",
        altitude: null,
        lat: "37.1",
        lng: "-122.1",
      },
    ]);

    const rows = await store.getStream(window, 500);

    expect(rows).toEqual([
      {
        recorded_at: "2024-01-15T10:00:00.000Z",
        heart_rate: 140,
        power: 225.5,
        speed: null,
        cadence: 90,
        altitude: null,
        lat: 37.1,
        lng: -122.1,
        skin_temperature: null,
        skin_temperature_recorded_at: null,
      },
    ]);
  });

  it("rejects invalid numeric ClickHouse stream values", async () => {
    const { store } = makeStore([
      {
        recorded_at: "2024-01-15 10:00:00.000",
        heart_rate: "not-a-number",
        power: null,
        speed: null,
        cadence: null,
        altitude: null,
        lat: null,
        lng: null,
      },
    ]);

    await expect(store.getStream(window, 500)).rejects.toThrow();
  });

  it("coerces heart-rate zone rows at runtime", async () => {
    const { store } = makeStore([{ zone: "2", seconds: "15" }]);

    const rows = await store.getHeartRateZoneSeconds(window);

    expect(rows).toEqual([{ zone: 2, seconds: 15 }]);
  });

  it("rejects invalid numeric ClickHouse heart-rate zone values", async () => {
    const { store } = makeStore([{ zone: "not-a-number", seconds: "15" }]);

    await expect(store.getHeartRateZoneSeconds(window)).rejects.toThrow();
  });

  it("clamps heart-rate duration windows to at least one sample", async () => {
    const { store, query } = makeStore([]);

    await store.getHeartRateCurveRows(30, window.userId, "UTC");

    const queryText = query.mock.calls[0]?.[0]?.query;
    expect(queryText).toContain(
      "greatest(1, toInt32(round(duration_values.duration_s / sample_rate.interval_s)))",
    );
    expect(queryText).toContain("analytics.deduped_activities");
    expect(queryText).toContain("activity.activity_id AS activity_id");
    expect(queryText).toContain(
      "deduped_samples.recorded_date >= toDate(now() - toIntervalDay({days:UInt32}))",
    );
    expect(queryText).not.toContain("analytics.v_activity");
  });

  it.each(["getHeartRateCurveRows", "getPaceCurveRows"] as const)(
    "restricts %s before aggregating duration rows",
    async (method) => {
      const { store, query } = makeStore([]);
      await store[method](null, window.userId, "America/Los_Angeles", {
        kind: "limited",
        paid: false,
        reason: "free_recent_week",
        startDate: "2026-04-10",
        endDateExclusive: "2026-04-17",
      });
      const options = query.mock.calls[0]?.[0];
      expect(options?.query).toContain(
        "activity.started_at >= parseDateTime64BestEffort({accessStartDate:String}",
      );
      expect(options?.query).toContain(
        "activity.started_at < parseDateTime64BestEffort({accessEndDateExclusive:String}",
      );
      expect(options?.query).toContain("analytics.deduped_sensor AS deduped_samples FINAL");
      expect(options?.query).toContain("activity.recorded_date = deduped_samples.recorded_date");
      expect(options?.query_params).toMatchObject({
        accessStartDate: "2026-04-10",
        accessEndDateExclusive: "2026-04-17",
        accessTimezone: "America/Los_Angeles",
      });
    },
  );

  it("omits lower-bound filters from heart-rate duration rows when days is null", async () => {
    const { store, query } = makeStore([]);

    await store.getHeartRateCurveRows(null, window.userId, "UTC");

    const queryOptions = query.mock.calls[0]?.[0];
    expect(queryOptions?.query).not.toContain(
      "activity.started_at > now() - toIntervalDay({days:UInt32})",
    );
    expect(queryOptions?.query).not.toContain(
      "deduped_samples.recorded_date >= toDate(now() - toIntervalDay({days:UInt32}))",
    );
    expect(queryOptions?.query_params).not.toHaveProperty("days");
  });

  it("clamps pace duration windows to at least one sample", async () => {
    const { store, query } = makeStore([]);

    await store.getPaceCurveRows(30, window.userId, "UTC");

    const queryText = query.mock.calls[0]?.[0]?.query;
    expect(queryText).toContain(
      "greatest(1, toInt32(round(duration_values.duration_s / sample_rate.interval_s)))",
    );
    expect(queryText).toContain("analytics.deduped_activities");
    expect(queryText).toContain("activity.activity_id AS activity_id");
    expect(queryText).not.toContain("analytics.v_activity");
  });

  it("applies finite lower-bound filters to pace duration rows", async () => {
    const { store, query } = makeStore([]);

    await store.getPaceCurveRows(30, window.userId, "UTC");

    const queryOptions = query.mock.calls[0]?.[0];
    expect(queryOptions?.query).toContain(
      "activity.started_at > now() - toIntervalDay({days:UInt32})",
    );
    expect(queryOptions?.query).toContain(
      "deduped_samples.recorded_date >= toDate(now() - toIntervalDay({days:UInt32}))",
    );
    expect(queryOptions?.query_params).toMatchObject({ days: 30, userId: window.userId });
  });

  it("omits lower-bound filters from pace duration rows when days is null", async () => {
    const { store, query } = makeStore([]);

    await store.getPaceCurveRows(null, window.userId, "UTC");

    const queryOptions = query.mock.calls[0]?.[0];
    expect(queryOptions?.query).not.toContain(
      "activity.started_at > now() - toIntervalDay({days:UInt32})",
    );
    expect(queryOptions?.query).not.toContain(
      "deduped_samples.recorded_date >= toDate(now() - toIntervalDay({days:UInt32}))",
    );
    expect(queryOptions?.query_params).not.toHaveProperty("days");
  });
});
