import { type ActivitySensorWindowTiming, activeProcedure } from "../trpc-timing.ts";
import type { ActivityIdResolution } from "./activity-repository-schemas.ts";
import type { ActivitySensorWindow } from "./activity-sensor-types.ts";

export type ActivitySensorWindowRequest = {
  resolution: Promise<ActivityIdResolution | null>;
  window?: Promise<ActivitySensorWindow | null>;
  windowStartedAt?: number;
  members?: Promise<string[] | null>;
};

export async function findSharedActivitySensorWindow(
  entry: ActivitySensorWindowRequest,
  cleanup: (kind: "window" | "members") => void,
  callerStartedAt: number,
  findWindow: (resolution: ActivityIdResolution) => Promise<ActivitySensorWindow | null>,
): Promise<ActivitySensorWindow | null> {
  const joinedWindow = entry.window !== undefined;
  const joinedDuringWindowRead = joinedWindow && entry.windowStartedAt !== undefined;
  if (!entry.window) {
    entry.windowStartedAt = undefined;
    entry.window = entry.resolution
      .then((resolution) => {
        if (!resolution) return null;
        entry.windowStartedAt = performance.now();
        return findWindow(resolution);
      })
      .finally(() => cleanup("window"));
  }
  try {
    return await entry.window;
  } finally {
    const timing = activeProcedure.getStore();
    let activityWindowTiming: ActivitySensorWindowTiming | undefined;
    if (timing?.path === "activity.route") {
      timing.activityRoute ??= {};
      activityWindowTiming = timing.activityRoute;
    } else if (timing?.path === "activity.metricSources") {
      timing.activityMetricSources ??= {};
      activityWindowTiming = timing.activityMetricSources;
    }
    if (activityWindowTiming) {
      const finishedAt = performance.now();
      const windowStartedAt = entry.windowStartedAt;
      if (windowStartedAt === undefined) {
        activityWindowTiming.identityResolutionMs = Math.round(finishedAt - callerStartedAt);
      } else {
        if (!joinedDuringWindowRead) {
          activityWindowTiming.identityResolutionMs = Math.round(windowStartedAt - callerStartedAt);
        }
        activityWindowTiming.sensorWindowMs = Math.round(
          finishedAt - Math.max(callerStartedAt, windowStartedAt),
        );
      }
      if (joinedWindow) activityWindowTiming.joinedWindow = true;
    }
  }
}
