import { createTRPCClient, createTRPCUntypedClient } from "@trpc/client";
import type { AppRouter } from "dofek-server/router";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { OverviewDisplayTiming } from "./overview-display-timing";
import { SettingsBillingDisplayTiming } from "./settings-billing-display-timing";
import { createMobileTrpcLinks } from "./trpc-links";

describe("createMobileTrpcLinks", () => {
  const server = setupServer();
  beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
  afterEach(() => {
    server.resetHandlers();
    vi.restoreAllMocks();
  });
  afterAll(() => server.close());

  it("reads only the allowlisted billing label from the shared batch response", async () => {
    let batchedPaths = "";
    server.use(
      http.get("https://dofek.test/api/trpc/:procedures", ({ params }) => {
        batchedPaths = String(params.procedures);
        return HttpResponse.json([{ result: { data: {} } }, { result: { data: {} } }], {
          headers: { "x-dofek-billing-batch": "other-procedure-lag" },
        });
      }),
    );
    const client = createTRPCUntypedClient<AppRouter>({
      links: createMobileTrpcLinks({ url: "https://dofek.test/api/trpc" }),
    });
    const capture = vi.fn();
    const timing = new SettingsBillingDisplayTiming(capture);
    timing.start();
    await Promise.all([
      client.query("billing.status", undefined, {
        context: { settingsBillingTiming: timing, settingsBillingSelected: true },
      }),
      client.query("settings.get", { key: "unitSystem" }),
    ]);
    expect(batchedPaths.split(",")).toEqual(
      expect.arrayContaining(["billing.status", "settings.get"]),
    );
    timing.captureEvent({
      surface: "settings-billing",
      state: "waiting",
      outcome: "ready",
      duration: "1-2s",
    });
    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({ surface: "settings-billing", outcome: "ready" }),
      undefined,
      "other-procedure-lag",
    );
  });

  it("omits unrecognized response labels from the wait event", async () => {
    server.use(
      http.get("https://dofek.test/api/trpc/:procedures", () =>
        HttpResponse.json(
          { result: { data: {} } },
          {
            headers: { "x-dofek-billing-batch": "private-user-value" },
          },
        ),
      ),
    );
    const client = createTRPCUntypedClient<AppRouter>({
      links: createMobileTrpcLinks({ url: "https://dofek.test/api/trpc" }),
    });
    const capture = vi.fn();
    const timing = new SettingsBillingDisplayTiming(capture);
    timing.start();
    await client.query("billing.status", undefined, {
      context: { settingsBillingTiming: timing, settingsBillingSelected: true },
    });
    const event = {
      surface: "settings-billing",
      state: "waiting",
      outcome: "ready",
      duration: "1-2s",
    } as const;
    timing.captureEvent(event);
    expect(capture).toHaveBeenCalledExactlyOnceWith(event);
    expect(JSON.stringify(capture.mock.calls)).not.toContain("private-user-value");
  });

  it("marks a request from another visible Settings category as already pending", async () => {
    const reached = Promise.withResolvers<void>();
    const response = Promise.withResolvers<void>();
    server.use(
      http.get("https://dofek.test/api/trpc/:procedures", async () => {
        reached.resolve();
        await response.promise;
        return HttpResponse.json(
          { result: { data: {} } },
          { headers: { "x-dofek-billing-batch": "other-procedure-lag" } },
        );
      }),
    );
    const client = createTRPCUntypedClient<AppRouter>({
      links: createMobileTrpcLinks({ url: "https://dofek.test/api/trpc" }),
    });
    const capture = vi.fn();
    const timing = new SettingsBillingDisplayTiming(capture);
    const query = client.query("billing.status", undefined, {
      context: {
        settingsBillingTiming: timing,
        settingsBillingSelected: false,
      },
    });
    await reached.promise;
    timing.start();
    response.resolve();
    await query;
    const event = {
      surface: "settings-billing",
      state: "waiting",
      outcome: "ready",
      duration: "1-2s",
    } as const;
    timing.captureEvent(event);

    expect(capture).toHaveBeenCalledExactlyOnceWith(event, undefined, "other-procedure-lag", true);
  });

  it("reports boundaries only for explicitly scoped Overview operations", async () => {
    let clock = 10;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      clock = 50;
      const response = Response.json({ result: { data: {} } });
      const readJson = response.json.bind(response);
      response.json = async () => {
        clock = 250;
        return readJson();
      };
      return response;
    });
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const client = createTRPCUntypedClient<AppRouter>({
      links: createMobileTrpcLinks({
        url: "https://dofek.test/api/trpc",
        fetch: fetchImpl,
        methodOverride: "POST",
      }),
    });
    const ready = {
      surface: "overview-findings",
      state: "waiting",
      outcome: "ready",
      duration: "0.1-1s",
    } as const;
    const findingsCapture = vi.fn();
    const findingsTiming = new OverviewDisplayTiming(findingsCapture);
    findingsTiming.start();

    await client.query(
      "insights.findings",
      {},
      {
        context: { overviewDisplayWait: findingsTiming },
      },
    );
    clock = 350;
    findingsTiming.captureEvent(ready, clock);
    expect(findingsCapture).toHaveBeenCalledWith(ready, {
      fetchDuration: "<50ms",
      postFetchDuration: "250-500ms",
    });

    clock = 10;
    const dashboardCapture = vi.fn();
    const dashboardTiming = new OverviewDisplayTiming(dashboardCapture);
    dashboardTiming.start();
    await client.query(
      "mobileDashboard.dashboardV2",
      { endDate: "2026-12-28" },
      {
        context: { overviewDisplayWait: dashboardTiming },
      },
    );
    clock = 350;
    const dashboardReady = { ...ready, surface: "overview" };
    dashboardTiming.captureEvent(dashboardReady, clock);
    expect(dashboardCapture).toHaveBeenCalledWith(dashboardReady, {
      fetchDuration: "<50ms",
      postFetchDuration: "250-500ms",
    });

    clock = 10;
    const recoveryCapture = vi.fn();
    const recoveryTiming = new OverviewDisplayTiming(recoveryCapture);
    recoveryTiming.start();
    await client.query(
      "mobileDashboard.recovery",
      { days: 7, endDate: "2026-12-28" },
      {
        context: { overviewDisplayWait: recoveryTiming },
      },
    );
    recoveryTiming.captureEvent(ready, 350);
    expect(recoveryCapture).toHaveBeenCalledWith(ready);
  });

  it("lets realtime finish independently while the motion HTTP response is pending", async () => {
    const motionResponse = Promise.withResolvers<void>();
    const realtimeResponse = Promise.withResolvers<void>();
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const paths = url.pathname.split("/").at(-1)?.split(",") ?? [];
      await (paths.includes("inertialMeasurementUnitSync.pushSamples")
        ? motionResponse.promise
        : realtimeResponse.promise);
      const results = paths.map(() => ({ result: { data: { inserted: 1 } } }));
      return Response.json(url.searchParams.has("batch") ? results : results[0]);
    });
    const client = createTRPCClient<AppRouter>({
      links: createMobileTrpcLinks({
        url: "https://dofek.test/api/trpc",
        fetch: fetchImpl,
        methodOverride: "POST",
        headers: { Authorization: "Bearer session-token" },
      }),
    });
    const motion = client.inertialMeasurementUnitSync.pushSamples.mutate({
      deviceId: "whoop-123",
      deviceType: "whoop",
      samples: [],
      telemetry: { batchId: "11111111-1111-4111-8111-111111111111" },
    });
    const realtime = client.whoopBleSync.pushRealtimeData.mutate({
      deviceId: "whoop-123",
      samples: [],
      telemetry: { batchId: "22222222-2222-4222-8222-222222222222" },
    });
    const motionFinished = vi.fn();
    void motion.then(motionFinished);

    try {
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
      expect(fetchImpl.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
        "/api/trpc/inertialMeasurementUnitSync.pushSamples",
        "/api/trpc/whoopBleSync.pushRealtimeData",
      ]);
      for (const [input, init] of fetchImpl.mock.calls) {
        expect(new URL(String(input)).searchParams.has("batch")).toBe(false);
        expect(init?.method).toBe("POST");
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer session-token");
        expect(new Headers(init?.headers).get("x-dofek-upload-id")).toBe(
          String(input).includes("inertialMeasurementUnitSync")
            ? "11111111-1111-4111-8111-111111111111"
            : "22222222-2222-4222-8222-222222222222",
        );
      }
      realtimeResponse.resolve();
      await expect(realtime).resolves.toEqual({ inserted: 1 });
      expect(motionFinished).not.toHaveBeenCalled();
    } finally {
      realtimeResponse.resolve();
      motionResponse.resolve();
      await Promise.all([motion, realtime]);
    }
    expect(motionFinished).toHaveBeenCalledOnce();
  });

  it("cancels a timeline request while another request completes", async () => {
    let timelineSignal: AbortSignal | null | undefined;
    const fetchImpl = vi.fn<typeof fetch>((input, options) => {
      if (!String(input).includes("activitySensorRotation.timelinePage")) {
        return Promise.resolve(Response.json([{ result: { data: "ok" } }]));
      }
      const signal = options?.signal;
      if (!signal) throw new Error("Expected the timeline request to carry an abort signal");
      timelineSignal = signal;
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const client = createTRPCUntypedClient<AppRouter>({
      links: createMobileTrpcLinks({
        url: "https://dofek.test/api/trpc",
        fetch: fetchImpl,
        methodOverride: "POST",
      }),
    });
    const controller = new AbortController();
    const timeline = client.query(
      "activitySensorRotation.timelinePage",
      {},
      { signal: controller.signal },
    );
    const result = expect(timeline).rejects.toThrow();
    const inventory = client.query("processing.status");

    await vi.waitFor(() => expect(timelineSignal).toBeDefined());
    controller.abort();
    await result;
    await expect(inventory).resolves.toBe("ok");
    expect(timelineSignal).toMatchObject({ aborted: true });
  });

  it("keeps workloadRatio independent while other requests batch", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const results = [{ result: { data: {} } }];
      return Response.json(url.searchParams.has("batch") ? results : results[0]);
    });
    const client = createTRPCUntypedClient<AppRouter>({
      links: createMobileTrpcLinks({
        url: "https://dofek.test/api/trpc",
        fetch: fetchImpl,
        methodOverride: "POST",
      }),
    });
    void client.query("recovery.workloadRatio", { days: 7, endDate: "2026-12-08" });
    void client.query("processing.status");

    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));

    const urls = fetchImpl.mock.calls.map(([input]) => new URL(String(input)));
    expect(urls.filter((url) => !url.searchParams.has("batch")).map((url) => url.pathname)).toEqual(
      ["/api/trpc/recovery.workloadRatio"],
    );
    expect(urls.filter((url) => url.searchParams.has("batch")).map((url) => url.pathname)).toEqual([
      "/api/trpc/processing.status",
    ]);
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "POST"]);
  });

  it("lets climbing strengths and a sibling finish while volume is pending", async () => {
    const volumeStarted = Promise.withResolvers<void>();
    const volumeResponse = Promise.withResolvers<void>();
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const paths = url.pathname.split("/").at(-1)?.split(",") ?? [];
      if (paths.includes("climbing.volumeOverTime")) {
        volumeStarted.resolve();
        await volumeResponse.promise;
      }
      const results = paths.map((path) => ({
        result: { data: path },
      }));
      return Response.json(url.searchParams.has("batch") ? results : results[0]);
    });
    const client = createTRPCUntypedClient<AppRouter>({
      links: createMobileTrpcLinks({
        url: "https://dofek.test/api/trpc",
        fetch: fetchImpl,
        methodOverride: "POST",
      }),
    });
    const volumeInput = { days: 30 };
    const volume = client.query("climbing.volumeOverTime", volumeInput);
    const strengths = client.query("climbing.strengths", {
      days: 30,
      endDate: "2026-12-26",
      responseVersion: 2,
      includeAreaMetadata: false,
    });
    const sibling = client.query("climbing.locationMap", { days: 30 });

    try {
      await volumeStarted.promise;
      const volumeRequest = new Request(...fetchImpl.mock.calls[0]);
      expect(new URL(volumeRequest.url).pathname).toBe("/api/trpc/climbing.volumeOverTime");
      expect(new URL(volumeRequest.url).searchParams.has("batch")).toBe(false);
      expect(volumeRequest.method).toBe("POST");
      await expect(volumeRequest.json()).resolves.toEqual(volumeInput);
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
      const requests = fetchImpl.mock.calls.map(([input, init]) => new Request(input, init));
      const batchedPaths = requests
        .filter((request) => new URL(request.url).searchParams.has("batch"))
        .map((request) => new URL(request.url).pathname);
      expect(batchedPaths).toEqual(["/api/trpc/climbing.strengths,climbing.locationMap"]);

      await expect(strengths).resolves.toBe("climbing.strengths");
      await expect(sibling).resolves.toBe("climbing.locationMap");
    } finally {
      volumeResponse.resolve();
      await Promise.allSettled([volume, strengths, sibling]);
    }
    await expect(volume).resolves.toBe("climbing.volumeOverTime");
  });

  it("keeps dashboard and timeline requests independent and batches other requests by operation type", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const paths = url.pathname.split("/").at(-1)?.split(",") ?? [];
      const results = paths.map(() => ({ result: { data: {} } }));
      return Response.json(url.searchParams.has("batch") ? results : results[0]);
    });
    const client = createTRPCUntypedClient<AppRouter>({
      links: createMobileTrpcLinks({
        url: "https://dofek.test/api/trpc",
        fetch: fetchImpl,
        methodOverride: "POST",
      }),
    });
    await Promise.all([
      client.query("mobileDashboard.dashboard"),
      client.query("mobileDashboard.dashboardV2"),
      client.query("mobileDashboard.recovery"),
      client.query("mobileDashboard.trainingV2"),
      client.query("insights.findings", {}),
      client.query("activitySensorRotation.timelinePage", {}),
      client.query("calendar.weekListV2", { weeks: 4, page: 0, pageSize: 20 }),
      client.query("processing.status"),
      client.query("anomalyDetection.check"),
      client.mutation("healthKitSync.recordSync", {}),
      client.mutation("healthKitSync.pushQuantitySamples", {}),
    ]);

    const urls = fetchImpl.mock.calls.map(([input]) => new URL(String(input)));
    expect(urls.filter((url) => !url.searchParams.has("batch")).map((url) => url.pathname)).toEqual(
      [
        "/api/trpc/mobileDashboard.dashboard",
        "/api/trpc/mobileDashboard.dashboardV2",
        "/api/trpc/mobileDashboard.recovery",
        "/api/trpc/mobileDashboard.trainingV2",
        "/api/trpc/insights.findings",
        "/api/trpc/activitySensorRotation.timelinePage",
        "/api/trpc/calendar.weekListV2",
      ],
    );
    expect(urls.filter((url) => url.searchParams.has("batch")).map((url) => url.pathname)).toEqual([
      "/api/trpc/processing.status,anomalyDetection.check",
      "/api/trpc/healthKitSync.recordSync,healthKitSync.pushQuantitySamples",
    ]);
  });

  it("keeps provider detail history and processing status independent while provider stats is held", async () => {
    const statsStarted = Promise.withResolvers<void>();
    const releaseStats = Promise.withResolvers<void>();
    const statsData = [{ providerId: "wahoo", totalRecords: 1 }];
    const logsData = [{ id: "log-1" }];
    const statusData = { status: "ok" };
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const paths = url.pathname.split("/").at(-1)?.split(",") ?? [];
      if (paths.includes("sync.providerStats")) {
        statsStarted.resolve();
        await releaseStats.promise;
      }
      const dataFor = (path: string) =>
        path === "sync.providerStats"
          ? statsData
          : path === "providerDetail.logs"
            ? logsData
            : statusData;
      const results = paths.map((path) => ({ result: { data: dataFor(path) } }));
      return Response.json(url.searchParams.has("batch") ? results : results[0]);
    });
    const client = createTRPCUntypedClient<AppRouter>({
      links: createMobileTrpcLinks({
        url: "https://dofek.test/api/trpc",
        fetch: fetchImpl,
        methodOverride: "POST",
      }),
    });
    const stats = client.query("sync.providerStats");
    const logs = client.query("providerDetail.logs", { providerId: "wahoo" });
    const status = client.query("processing.status");
    const statsFinished = vi.fn();
    void stats.then(statsFinished);

    try {
      await statsStarted.promise;
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
      const requests = fetchImpl.mock.calls.map(([input, init]) => new Request(input, init));
      const statsRequest = requests.find(
        (request) => new URL(request.url).pathname === "/api/trpc/sync.providerStats",
      );
      if (!statsRequest) {
        throw new Error("Expected a provider stats request");
      }
      await expect(statsRequest.json()).resolves.toEqual({});
      expect(statsRequest.method).toBe("POST");
      expect(new URL(statsRequest.url).searchParams.has("input")).toBe(false);
      const batchPathnames = requests
        .filter((request) => new URL(request.url).searchParams.has("batch"))
        .map((request) => new URL(request.url).pathname);
      expect(batchPathnames).toHaveLength(2);
      expect(batchPathnames).toEqual(
        expect.arrayContaining([
          "/api/trpc/sync.providerStats",
          "/api/trpc/providerDetail.logs,processing.status",
        ]),
      );

      await expect(logs).resolves.toEqual(logsData);
      await expect(status).resolves.toEqual(statusData);
      expect(statsFinished).not.toHaveBeenCalled();
    } finally {
      releaseStats.resolve();
      await Promise.allSettled([stats, logs, status]);
    }
    await expect(stats).resolves.toEqual(statsData);
    expect(statsFinished).toHaveBeenCalledOnce();
  });

  it("delivers Overview metrics and status while insights.compute is pending", async () => {
    const computeStarted = Promise.withResolvers<void>();
    const releaseCompute = Promise.withResolvers<void>();
    const trendsStarted = Promise.withResolvers<void>();
    const releaseTrends = Promise.withResolvers<void>();
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const paths = url.pathname.split("/").at(-1)?.split(",") ?? [];
      if (paths.includes("insights.compute")) {
        computeStarted.resolve();
        await releaseCompute.promise;
        return Response.json(
          { error: { code: -32603, message: "Synthetic server failure" } },
          { status: 500 },
        );
      }
      if (paths.includes("dailyMetrics.trends")) {
        trendsStarted.resolve();
        await releaseTrends.promise;
      }
      const results = paths.map((path) => ({ result: { data: path } }));
      return Response.json(url.searchParams.has("batch") ? results : results[0]);
    });
    const client = createTRPCUntypedClient<AppRouter>({
      links: createMobileTrpcLinks({
        url: "https://dofek.test/api/trpc",
        fetch: fetchImpl,
        methodOverride: "POST",
        headers: () => ({ "x-test": "synthetic" }),
      }),
    });
    const overviewInput = { days: 30, endDate: "2026-12-22" };
    const compute = client.query("insights.compute", overviewInput);
    const trends = client.query("dailyMetrics.trends", {
      ...overviewInput,
      includeSleepDuration: true,
    });
    const baseline = client.query("dailyMetrics.hrvBaseline", overviewInput);
    const status = client.query("processing.status");

    try {
      await computeStarted.promise;
      await trendsStarted.promise;
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      const requests = fetchImpl.mock.calls.map(([input, init]) => new Request(input, init));
      const paths = requests.map((request) => new URL(request.url).pathname);
      expect(paths.sort()).toEqual([
        "/api/trpc/dailyMetrics.hrvBaseline",
        "/api/trpc/dailyMetrics.trends,processing.status",
        "/api/trpc/insights.compute",
      ]);
      expect(requests.every((request) => request.method === "POST")).toBe(true);
      expect(requests.every((request) => request.headers.get("x-test") === "synthetic")).toBe(true);
      const baselineRequest = requests.find(
        (request) => new URL(request.url).pathname === "/api/trpc/dailyMetrics.hrvBaseline",
      );
      const computeRequest = requests.find(
        (request) => new URL(request.url).pathname === "/api/trpc/insights.compute",
      );
      const trendsStatusRequest = requests.find((request) =>
        new URL(request.url).pathname.endsWith("dailyMetrics.trends,processing.status"),
      );
      if (!baselineRequest || !computeRequest || !trendsStatusRequest) {
        throw new Error("Expected Overview requests were not dispatched");
      }
      expect(new URL(computeRequest.url).searchParams.has("batch")).toBe(false);
      expect(new URL(baselineRequest.url).searchParams.has("batch")).toBe(false);
      expect(new URL(trendsStatusRequest.url).searchParams.get("batch")).toBe("1");
      await expect(baselineRequest.json()).resolves.toEqual(overviewInput);

      await expect(baseline).resolves.toEqual("dailyMetrics.hrvBaseline");
      releaseTrends.resolve();
      await expect(Promise.all([trends, status])).resolves.toEqual([
        "dailyMetrics.trends",
        "processing.status",
      ]);
      releaseCompute.resolve();
      await expect(compute).rejects.toThrow("Synthetic server failure");
    } finally {
      releaseCompute.resolve();
      releaseTrends.resolve();
      await Promise.allSettled([compute, trends, baseline, status]);
    }
  });

  it("delivers weekListV2 feeds over its own POST while the shared Activities batch is held", async () => {
    const cards = Array.from({ length: 20 }, (_, index) => ({
      id: `seeded-no-map-${index + 1}`,
      name: `Activity ${index + 1}`,
      location: null,
    }));
    const feedData = { days: [{ activities: cards }], totalCount: cards.length };
    const delayedPaths = [
      "calendar.activityOverview",
      "calendar.calendarData",
      "activity.images",
      "sync.providers",
    ];
    const batchStarted = Promise.withResolvers<void>();
    const releaseBatch = Promise.withResolvers<void>();
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const paths = url.pathname.split("/").at(-1)?.split(",") ?? [];
      if (paths.some((path) => delayedPaths.includes(path))) {
        batchStarted.resolve();
        await releaseBatch.promise;
      }
      const results = paths.map((path) => ({
        result: { data: path === "calendar.weekListV2" ? feedData : [] },
      }));
      return Response.json(url.searchParams.has("batch") ? results : results[0]);
    });
    const client = createTRPCUntypedClient<AppRouter>({
      links: createMobileTrpcLinks({
        url: "https://dofek.test/api/trpc",
        fetch: fetchImpl,
        methodOverride: "POST",
        headers: () => ({
          Authorization: "Bearer session-token",
          "x-timezone": "America/Los_Angeles",
        }),
      }),
    });
    const feed = client.query("calendar.weekListV2", {
      weeks: 4,
      page: 0,
      pageSize: 20,
    });
    const siblings = Promise.all([
      client.query("calendar.activityOverview", { weeks: 4, endDate: "2026-11-30" }),
      client.query("calendar.calendarData", { days: 28 }),
      client.query("activity.images", { id: "activity-1" }),
      client.query("sync.providers", {}),
    ]);
    const siblingsFinished = vi.fn();
    void siblings.then(siblingsFinished);

    try {
      await batchStarted.promise;
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
      const urls = fetchImpl.mock.calls.map(([input]) => new URL(String(input)));
      const individual = urls.filter((url) => !url.searchParams.has("batch"));
      expect(individual.map((url) => url.pathname)).toEqual(["/api/trpc/calendar.weekListV2"]);
      const batches = urls.filter((url) => url.searchParams.has("batch"));
      expect(batches).toHaveLength(1);
      expect(batches.map((url) => url.pathname.split("/").at(-1)?.split(","))).toEqual([
        delayedPaths,
      ]);
      for (const [, init] of fetchImpl.mock.calls) {
        expect(init?.method).toBe("POST");
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer session-token");
        expect(new Headers(init?.headers).get("x-timezone")).toBe("America/Los_Angeles");
      }

      await expect(feed).resolves.toEqual(feedData);
      expect(siblingsFinished).not.toHaveBeenCalled();
    } finally {
      releaseBatch.resolve();
      await Promise.allSettled([feed, siblings]);
    }
    expect(siblingsFinished).toHaveBeenCalledOnce();
  });

  it("delivers sleep chart reads while the late-workouts batch is held", async () => {
    const releaseConsistency = Promise.withResolvers<void>();
    const releaseLateWorkouts = Promise.withResolvers<void>();
    const chartsDelivered = vi.fn();
    const statusDelivered = vi.fn();
    const consistencyDelivered = vi.fn();
    const lateWorkoutsDelivered = vi.fn();
    const requestPaths = vi.fn();
    const analyticsPath = "recovery.sleepAnalytics";
    const stagesPath = "sleep.stagesByDate";
    const consistencyPath = "recovery.sleepConsistency";
    const statusPath = "processing.status";
    const latePath = "sleep.lateWorkouts";
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const paths = url.pathname.split("/").at(-1)?.split(",") ?? [];
      requestPaths(paths);
      if (paths.includes(consistencyPath)) {
        await releaseConsistency.promise;
      }
      if (paths.includes(latePath) || paths.includes("sync.providerStats")) {
        await releaseLateWorkouts.promise;
      }
      const results = paths.map((path) => ({ result: { data: path } }));
      return Response.json(url.searchParams.has("batch") ? results : results[0]);
    });
    const client = createTRPCUntypedClient<AppRouter>({
      links: createMobileTrpcLinks({
        url: "https://dofek.test/api/trpc",
        fetch: fetchImpl,
        methodOverride: "POST",
      }),
    });
    const days = 90;
    const endDate = "2026-12-13";
    const analytics = client.query(analyticsPath, { days });
    const stageWithoutInput = client.query(stagesPath);
    const stages = client.query(stagesPath, { date: endDate });
    const consistency = client.query(consistencyPath, { days });
    const status = client.query(statusPath);
    void status.then(statusDelivered);
    void consistency.then(consistencyDelivered);
    const providerStats = client.query("sync.providerStats");
    const lateWorkouts = client.query(latePath, { days, endDate });
    void lateWorkouts.then(lateWorkoutsDelivered);
    void Promise.all([analytics, stageWithoutInput, stages]).then(chartsDelivered);

    try {
      await vi.waitFor(() => {
        expect(statusDelivered).toHaveBeenCalledWith(statusPath);
        expect(chartsDelivered).toHaveBeenCalledWith([analyticsPath, stagesPath, stagesPath]);
        expect(requestPaths).toHaveBeenCalledWith([consistencyPath]);
        expect(requestPaths).toHaveBeenCalledWith([latePath]);
      });
      expect(lateWorkoutsDelivered).not.toHaveBeenCalled();
      releaseConsistency.resolve();
      await vi.waitFor(() => expect(consistencyDelivered).toHaveBeenCalledWith(consistencyPath));
      expect(lateWorkoutsDelivered).not.toHaveBeenCalled();

      const requests = fetchImpl.mock.calls.map(([input, init]) => new Request(input, init));
      const stageRequests = requests.filter(
        (request) => new URL(request.url).pathname === `/api/trpc/${stagesPath}`,
      );
      expect(stageRequests).toHaveLength(2);
      expect(
        stageRequests.map((request) => new URL(request.url).searchParams.has("batch")),
      ).toEqual([true, true]);
      const stageBodies = await Promise.all(stageRequests.map((request) => request.json()));
      expect(stageBodies).toEqual(expect.arrayContaining([{}, { "0": { date: endDate } }]));
    } finally {
      releaseConsistency.resolve();
      releaseLateWorkouts.resolve();
      await Promise.allSettled([
        analytics,
        stageWithoutInput,
        stages,
        consistency,
        status,
        providerStats,
        lateWorkouts,
      ]);
    }

    await expect(stageWithoutInput).resolves.toEqual(stagesPath);
    await expect(consistency).resolves.toEqual(consistencyPath);
    await expect(status).resolves.toEqual(statusPath);
    await expect(providerStats).resolves.toEqual("sync.providerStats");
    await expect(lateWorkouts).resolves.toEqual(latePath);
  });

  it("delivers the activity header while metric sources hold the detail batch", async () => {
    const activityId = "synthetic-activity";
    const byIdPath = "activity.byId";
    const siblingPaths = [
      "activity.images",
      "activity.hardware",
      "activity.metricSources",
      "activity.route",
    ];
    const metricSourcesStarted = Promise.withResolvers<void>();
    const releaseMetricSources = Promise.withResolvers<void>();
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const paths = url.pathname.split("/").at(-1)?.split(",") ?? [];
      if (paths.includes("activity.metricSources")) {
        metricSourcesStarted.resolve();
        await releaseMetricSources.promise;
      }
      const results = paths.map((path) => ({ result: { data: path } }));
      return Response.json(url.searchParams.has("batch") ? results : results[0]);
    });
    const client = createTRPCUntypedClient<AppRouter>({
      links: createMobileTrpcLinks({
        url: "https://example.invalid/api/trpc",
        fetch: fetchImpl,
        methodOverride: "POST",
        headers: () => ({ "x-test": "synthetic" }),
      }),
    });
    const byId = client.query(byIdPath, { id: activityId });
    const siblings = siblingPaths.map((path) => client.query(path, { id: activityId }));

    try {
      await metricSourcesStarted.promise;
      const calls = fetchImpl.mock.calls.map(([input, init]) => ({
        url: new URL(String(input)),
        init,
      }));
      const individual = calls.filter((call) => !call.url.searchParams.has("batch"));
      expect(individual.map((call) => call.url.pathname)).toEqual([`/api/trpc/${byIdPath}`]);
      expect(individual[0].init?.method).toBe("POST");
      expect(new Headers(individual[0].init?.headers).get("x-test")).toBe("synthetic");
      const batches = calls.filter((call) => call.url.searchParams.has("batch"));
      expect(batches.map((call) => call.url.pathname.split("/").at(-1)?.split(","))).toEqual([
        siblingPaths,
      ]);
      await expect(byId).resolves.toBe(byIdPath);
    } finally {
      releaseMetricSources.resolve();
    }
    await expect(Promise.all(siblings)).resolves.toEqual(siblingPaths);
  });
});
