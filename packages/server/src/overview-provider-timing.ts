import type { TRPCRequestInfo } from "@trpc/server/http";
import type { PostgresPoolRead } from "dofek/db/pool-read-timing";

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

const POSTGRES_TIMED_PROCEDURES = new Set([
  "sync.providers",
  "sync.logs",
  "providerDetail.logs",
  "processing.status",
  "processing.alerts",
  "dailyMetrics.hrvBaseline",
]);

export function hasPostgresResolverTiming(path: string): boolean {
  return POSTGRES_TIMED_PROCEDURES.has(path);
}

export interface PostgresResolverTiming {
  postgresReads?: PostgresPoolRead[];
  baselineRowProcessingMs?: number;
  eventLoop?: { durationMs: number; activeMs: number; maxTickLatenessMs: number };
}

export function postgresResolverTimingFields(state: ProviderTimingState & PostgresResolverTiming) {
  if (!POSTGRES_TIMED_PROCEDURES.has(state.path)) return;
  return {
    postgresReads: state.postgresReads?.slice(0, 8).map((read) => ({
      dispatchOffsetMs: read.dispatchOffsetMs,
      checkoutMs: read.checkoutMs,
      heldMs: read.heldMs,
      idleCount: read.idleCount,
      waitingCount: read.waitingCount,
    })),
    ...(state.path === "dailyMetrics.hrvBaseline"
      ? { baselineRowProcessingMs: state.baselineRowProcessingMs }
      : {}),
    eventLoop: state.eventLoop
      ? {
          durationMs: state.eventLoop.durationMs,
          activeMs: state.eventLoop.activeMs,
          maxTickLatenessMs: state.eventLoop.maxTickLatenessMs,
        }
      : undefined,
  };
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
