export interface SensorQueryTiming {
  queryOffsetMs?: number;
  queryMs?: number;
  requestCreatedOffsetMs?: number;
  socketAssignedOffsetMs?: number;
  requestFinishedOffsetMs?: number;
  responseOffsetMs?: number;
  clickHouseElapsedMs?: number;
  bodyAndJsonMs?: number;
  mapRowsMs?: number;
}

export interface ActivitySensorWindowTiming {
  identityResolutionMs?: number;
  sensorWindowMs?: number;
  joinedWindow?: true;
}

interface ActivityMetricSourcesTiming extends ActivitySensorWindowTiming {
  hardwareMs?: number;
  ancestryMs?: number;
  logSessionsMs?: number;
  sourceTreeMs?: number;
}

interface DailyMetricsTrendsTiming {
  dispatchOffsetMs?: number;
  restingHeartRateMs?: number;
  baselineMs?: number;
  processingStatusMs?: number;
  sleepDurationMs?: number;
  trendsMs?: number;
  sleepDurationRead?: SensorQueryTiming;
}

export interface SensorReadTiming {
  activityRoute?: ActivitySensorWindowTiming;
  activityMetricSources?: ActivityMetricSourcesTiming;
  dashboardV2Read?: SensorQueryTiming;
  dailyMetricsTrends?: DailyMetricsTrendsTiming;
}

function projectSensorQueryTiming(
  timing: SensorQueryTiming | undefined,
): SensorQueryTiming | undefined {
  return timing?.queryOffsetMs !== undefined
    ? {
        queryOffsetMs: timing.queryOffsetMs,
        queryMs: timing.queryMs,
        clickHouseElapsedMs: timing.clickHouseElapsedMs,
        bodyAndJsonMs: timing.bodyAndJsonMs,
        mapRowsMs: timing.mapRowsMs,
      }
    : undefined;
}

function projectDashboardSensorQueryTiming(
  timing: SensorQueryTiming,
): SensorQueryTiming | undefined {
  const projected = projectSensorQueryTiming(timing);
  return projected
    ? {
        ...projected,
        requestCreatedOffsetMs: timing.requestCreatedOffsetMs,
        socketAssignedOffsetMs: timing.socketAssignedOffsetMs,
        requestFinishedOffsetMs: timing.requestFinishedOffsetMs,
        responseOffsetMs: timing.responseOffsetMs,
      }
    : undefined;
}

export function sensorReadTimingFields(state: SensorReadTiming & { path: string }) {
  return {
    activityRoute: state.path === "activity.route" ? state.activityRoute : undefined,
    activityMetricSources:
      state.path === "activity.metricSources" && state.activityMetricSources
        ? {
            identityResolutionMs: state.activityMetricSources.identityResolutionMs,
            sensorWindowMs: state.activityMetricSources.sensorWindowMs,
            joinedWindow: state.activityMetricSources.joinedWindow,
            hardwareMs: state.activityMetricSources.hardwareMs,
            ancestryMs: state.activityMetricSources.ancestryMs,
            logSessionsMs: state.activityMetricSources.logSessionsMs,
            sourceTreeMs: state.activityMetricSources.sourceTreeMs,
          }
        : undefined,
    dashboardV2Read:
      state.path === "mobileDashboard.dashboardV2" && state.dashboardV2Read
        ? projectDashboardSensorQueryTiming(state.dashboardV2Read)
        : undefined,
    dailyMetricsTrends:
      state.path === "dailyMetrics.trends" && state.dailyMetricsTrends
        ? {
            dispatchOffsetMs: state.dailyMetricsTrends.dispatchOffsetMs,
            restingHeartRateMs: state.dailyMetricsTrends.restingHeartRateMs,
            baselineMs: state.dailyMetricsTrends.baselineMs,
            processingStatusMs: state.dailyMetricsTrends.processingStatusMs,
            sleepDurationMs: state.dailyMetricsTrends.sleepDurationMs,
            trendsMs: state.dailyMetricsTrends.trendsMs,
            sleepDurationRead: projectSensorQueryTiming(state.dailyMetricsTrends.sleepDurationRead),
          }
        : undefined,
  };
}
