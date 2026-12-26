import type { TRPCRequestInfo } from "@trpc/server/http";

export type OverviewProviderTransportMode = "buffered" | "streamed";
export type OverviewProviderRequestInfo = Pick<TRPCRequestInfo, "isBatchCall" | "accept">;

export type SyncProvidersReadTimingKey =
  | "connectedProviderIdsMs"
  | "lastSyncTimesMs"
  | "latestErrorsMs"
  | "lastSuccessfulSyncTimesMs"
  | "recentLogsByProviderMs"
  | "lastProcessedUpdateTimesMs"
  | "recentPushUpdatesByProviderMs";

export type SyncProvidersTiming = {
  registrationMs?: number;
  readsMs?: number;
  cooldownMs?: number;
  lastCompletedRead?: SyncProvidersReadTimingKey;
  failedRead?: SyncProvidersReadTimingKey;
} & Partial<Record<SyncProvidersReadTimingKey, number>>;

export interface SyncProvidersCacheTiming {
  hit: boolean;
  lookupMs: number;
}

interface ProviderTimingState {
  path: string;
  providerCache?: SyncProvidersCacheTiming;
  syncProvidersTiming?: SyncProvidersTiming;
}

export function projectOverviewProviderTransportMode(
  requestInfo: OverviewProviderRequestInfo | undefined,
): OverviewProviderTransportMode | undefined {
  if (!requestInfo?.isBatchCall) return undefined;
  return requestInfo.accept === "application/jsonl" ? "streamed" : "buffered";
}

export function mixedOverviewProviderTransportMode(
  mode: OverviewProviderTransportMode | undefined,
  procedurePaths: Iterable<string>,
): OverviewProviderTransportMode | undefined {
  if (!mode) return undefined;
  const paths = new Set(procedurePaths);
  return paths.has("sync.providers") &&
    (paths.has("dailyMetrics.trends") || paths.has("dailyMetrics.hrvBaseline"))
    ? mode
    : undefined;
}

function projectSyncProvidersCacheTiming(timing: SyncProvidersCacheTiming) {
  return { hit: timing.hit, lookupMs: timing.lookupMs };
}

function snapshotSyncProvidersTiming(timing: SyncProvidersTiming): SyncProvidersTiming {
  return {
    registrationMs: timing.registrationMs,
    readsMs: timing.readsMs,
    cooldownMs: timing.cooldownMs,
    lastCompletedRead: timing.lastCompletedRead,
    failedRead: timing.failedRead,
    connectedProviderIdsMs: timing.connectedProviderIdsMs,
    lastSyncTimesMs: timing.lastSyncTimesMs,
    latestErrorsMs: timing.latestErrorsMs,
    lastSuccessfulSyncTimesMs: timing.lastSuccessfulSyncTimesMs,
    recentLogsByProviderMs: timing.recentLogsByProviderMs,
    lastProcessedUpdateTimesMs: timing.lastProcessedUpdateTimesMs,
    recentPushUpdatesByProviderMs: timing.recentPushUpdatesByProviderMs,
  };
}

export function recordSyncProvidersTiming(
  state: ProviderTimingState | undefined,
  timing: SyncProvidersTiming,
): void {
  if (state?.path === "sync.providers")
    state.syncProvidersTiming = snapshotSyncProvidersTiming(timing);
}

export function providerTimingFields(state: ProviderTimingState) {
  if (state.path !== "sync.providers") return;
  return {
    providerCache: state.providerCache
      ? projectSyncProvidersCacheTiming(state.providerCache)
      : undefined,
    syncProvidersTiming: state.syncProvidersTiming
      ? snapshotSyncProvidersTiming(state.syncProvidersTiming)
      : undefined,
  };
}
