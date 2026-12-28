import { afterEach, describe, expect, it, vi } from "vitest";
import { activeProcedure, type ProcedureTiming, TrpcTiming } from "../trpc-timing.ts";
import type { ActivitySensorWindow } from "./activity-sensor-types.ts";
import {
  type ActivitySensorWindowRequest,
  findSharedActivitySensorWindow,
} from "./activity-sensor-window-request.ts";

const loggerInfo = vi.hoisted(() => vi.fn());
vi.mock("../logger.ts", () => ({ logger: { info: loggerInfo } }));

const window: ActivitySensorWindow = {
  activityId: "group-id",
  userId: "user-1",
  startedAt: "2024-01-15T10:00:00.000Z",
  endedAt: "2024-01-15T11:00:00.000Z",
  memberActivityIds: ["member-a", "member-b"],
  providerType: "cycling",
};

const windowTimingPaths = ["activity.route", "activity.metricSources"] as const;
const resolution = {
  requested_id: "private-activity-sentinel",
  resolved_group_id: "group-id",
  resolution_kind: "member",
} as const;

function makeDelayedRequest(resolutionDelay: number, windowDelay: number) {
  const entry: ActivitySensorWindowRequest = {
    resolution: new Promise((resolve) => setTimeout(() => resolve(resolution), resolutionDelay)),
  };
  const findWindow = vi.fn(
    () =>
      new Promise<ActivitySensorWindow>((resolve) =>
        setTimeout(() => resolve(window), windowDelay),
      ),
  );
  return { entry, findWindow };
}

describe("findSharedActivitySensorWindow", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(windowTimingPaths)(
    "measures standalone resolution and window waits for %s",
    async (path) => {
      vi.useFakeTimers();
      const { entry, findWindow } = makeDelayedRequest(6, 20);
      const cleanup = vi.fn();
      const state: ProcedureTiming = { path, startedAt: Date.now(), isQuery: true };
      const pending = activeProcedure.run(state, () =>
        findSharedActivitySensorWindow(entry, cleanup, performance.now(), findWindow),
      );

      await vi.advanceTimersByTimeAsync(6);
      await vi.advanceTimersByTimeAsync(20);
      await expect(pending).resolves.toBe(window);
      expect(path === "activity.route" ? state.activityRoute : state.activityMetricSources).toEqual(
        {
          identityResolutionMs: 6,
          sensorWindowMs: 20,
        },
      );
      expect(cleanup).toHaveBeenCalledExactlyOnceWith("window");
    },
  );

  it.each(windowTimingPaths)(
    "measures the caller-relative remaining window wait when %s joins",
    async (path) => {
      vi.useFakeTimers();
      const { entry, findWindow } = makeDelayedRequest(6, 20);
      const cleanup = vi.fn();
      const ownerState: ProcedureTiming = {
        path: "activity.route",
        startedAt: Date.now(),
        isQuery: true,
      };
      const owner = activeProcedure.run(ownerState, () =>
        findSharedActivitySensorWindow(entry, cleanup, performance.now(), findWindow),
      );
      await vi.advanceTimersByTimeAsync(6);
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(4);
      const joinedState: ProcedureTiming = { path, startedAt: Date.now(), isQuery: true };
      const joined = activeProcedure.run(joinedState, () =>
        findSharedActivitySensorWindow(entry, cleanup, performance.now(), findWindow),
      );
      await vi.advanceTimersByTimeAsync(16);
      await Promise.all([owner, joined]);

      expect(ownerState.activityRoute).toEqual({ identityResolutionMs: 6, sensorWindowMs: 20 });
      expect(
        path === "activity.route" ? joinedState.activityRoute : joinedState.activityMetricSources,
      ).toEqual({ sensorWindowMs: 16, joinedWindow: true });
      expect(findWindow).toHaveBeenCalledTimes(1);
    },
  );

  it.each(windowTimingPaths)(
    "measures remaining identity and window waits when %s joins before window read",
    async (path) => {
      vi.useFakeTimers();
      const { entry, findWindow } = makeDelayedRequest(6, 20);
      const cleanup = vi.fn();
      const owner = findSharedActivitySensorWindow(entry, cleanup, performance.now(), findWindow);
      await vi.advanceTimersByTimeAsync(2);
      const state: ProcedureTiming = { path, startedAt: Date.now(), isQuery: true };
      const joined = activeProcedure.run(state, () =>
        findSharedActivitySensorWindow(entry, cleanup, performance.now(), findWindow),
      );
      await vi.advanceTimersByTimeAsync(24);
      await Promise.all([owner, joined]);

      expect(path === "activity.route" ? state.activityRoute : state.activityMetricSources).toEqual(
        {
          identityResolutionMs: 4,
          sensorWindowMs: 20,
          joinedWindow: true,
        },
      );
      expect(findWindow).toHaveBeenCalledTimes(1);
    },
  );

  it.each(windowTimingPaths)("records an absent resolution for %s", async (path) => {
    vi.useFakeTimers();
    const cleanup = vi.fn();
    const entry: ActivitySensorWindowRequest = { resolution: Promise.resolve(null) };
    const findWindow = vi.fn();
    const state: ProcedureTiming = { path, startedAt: Date.now(), isQuery: true };
    await expect(
      activeProcedure.run(state, () =>
        findSharedActivitySensorWindow(entry, cleanup, performance.now(), findWindow),
      ),
    ).resolves.toBeNull();
    expect(path === "activity.route" ? state.activityRoute : state.activityMetricSources).toEqual({
      identityResolutionMs: 0,
    });
    expect(findWindow).not.toHaveBeenCalled();
  });

  it.each(windowTimingPaths)("records a missing sensor window for %s", async (path) => {
    vi.useFakeTimers();
    const cleanup = vi.fn();
    const entry: ActivitySensorWindowRequest = { resolution: Promise.resolve(resolution) };
    const findWindow = vi.fn().mockResolvedValue(null);
    const state: ProcedureTiming = { path, startedAt: Date.now(), isQuery: true };
    await expect(
      activeProcedure.run(state, () =>
        findSharedActivitySensorWindow(entry, cleanup, performance.now(), findWindow),
      ),
    ).resolves.toBeNull();
    expect(path === "activity.route" ? state.activityRoute : state.activityMetricSources).toEqual({
      identityResolutionMs: 0,
      sensorWindowMs: 0,
    });
    expect(cleanup).toHaveBeenCalledExactlyOnceWith("window");
  });

  it.each(windowTimingPaths)("preserves a failed resolution for %s", async (path) => {
    vi.useFakeTimers();
    const failure = new Error("synthetic resolution failure");
    const cleanup = vi.fn();
    const entry: ActivitySensorWindowRequest = { resolution: Promise.reject(failure) };
    const state: ProcedureTiming = { path, startedAt: Date.now(), isQuery: true };
    await expect(
      activeProcedure.run(state, () =>
        findSharedActivitySensorWindow(entry, cleanup, performance.now(), async () => window),
      ),
    ).rejects.toBe(failure);
    expect(path === "activity.route" ? state.activityRoute : state.activityMetricSources).toEqual({
      identityResolutionMs: expect.any(Number),
    });
    expect(cleanup).toHaveBeenCalledExactlyOnceWith("window");
  });

  it.each(windowTimingPaths)("preserves a failed sensor-window read for %s", async (path) => {
    vi.useFakeTimers();
    const failure = new Error("synthetic window failure");
    const cleanup = vi.fn();
    const entry: ActivitySensorWindowRequest = { resolution: Promise.resolve(resolution) };
    const findWindow = vi.fn().mockRejectedValue(failure);
    const state: ProcedureTiming = { path, startedAt: Date.now(), isQuery: true };
    await expect(
      activeProcedure.run(state, () =>
        findSharedActivitySensorWindow(entry, cleanup, performance.now(), findWindow),
      ),
    ).rejects.toBe(failure);
    expect(path === "activity.route" ? state.activityRoute : state.activityMetricSources).toEqual({
      identityResolutionMs: expect.any(Number),
      sensorWindowMs: expect.any(Number),
    });
    expect(cleanup).toHaveBeenCalledExactlyOnceWith("window");
  });

  it("serializes metric-source timing without the resolution input", async () => {
    const timing = new TrpcTiming();
    const state: ProcedureTiming = {
      path: "activity.metricSources",
      startedAt: Date.now(),
      isQuery: true,
      timing,
    };
    const cleanup = vi.fn();
    const entry: ActivitySensorWindowRequest = { resolution: Promise.resolve(resolution) };
    loggerInfo.mockClear();
    timing.procedureStarted(state);
    await activeProcedure.run(state, () =>
      findSharedActivitySensorWindow(entry, cleanup, performance.now(), async () => window),
    );
    timing.recordProcedure(state, true);
    timing.finish(state.startedAt, 150);

    const event = vi
      .mocked(loggerInfo)
      .mock.calls.find(([name]) => name === "trpc.slow_request")?.[1];
    expect(event).toBeDefined();
    const procedures = JSON.parse(String(event?.procedures));
    expect(procedures[0].activityMetricSources).toMatchObject({
      identityResolutionMs: expect.any(Number),
      sensorWindowMs: expect.any(Number),
    });
    expect(JSON.stringify(procedures)).not.toContain(resolution.requested_id);
  });
});
