import { AsyncLocalStorage } from "node:async_hooks";
import type { ServerResponse } from "node:http";
import type { TRPCRequestInfo } from "@trpc/server/http";
import { z } from "zod";
import type { OperationStatus } from "./lib/operation-progress.ts";
import { logger } from "./logger.ts";

interface ClickHouseReadTiming {
  offsetMs: number;
  waitMs: number;
  postAdmissionMs: number;
}

export interface SyncStatusTiming {
  lookupMs?: number;
  progressMs?: number;
  invalidateMs?: number;
  status?: OperationStatus["status"];
}

interface ProviderCacheTiming {
  hit: boolean;
  lookupMs: number;
}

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

interface ActiveSyncsTiming {
  queueMs?: number;
  progressMs?: number;
}

export interface WeekListV2Timing {
  activeRowsMs?: number;
  visibilityMs?: number;
  hiddenRowsMs?: number;
  selectionMs?: number;
  activeGroupsMs?: number;
  hiddenGroupsMs?: number;
  routePreviewsMs?: number;
  sourceLocationsMs?: number;
  logSessionsMs?: number;
  mapReadinessMs?: number;
}

export interface PmcChartTiming {
  parametersMs?: number;
  countMs?: number;
  activitiesMs?: number;
  visibilityMs?: number;
  powerMs?: number;
  currentThresholdMs?: number;
  buildMs?: number;
}

interface ActivityPowerZonesTiming {
  activityLookupMs?: number;
  thresholdActivityMs?: number;
  normalizedPowerMs?: number;
  activityWindowMs?: number;
  zoneReadMs?: number;
}

const trainingScreenSchema = z.enum(["training", "activity-detail", "hidden", "other"]).optional();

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

type ActivityMetricSourcesStage = "hardwareMs" | "ancestryMs" | "logSessionsMs";

export interface ProcedureTiming {
  path: string;
  startedAt: number;
  isQuery: boolean;
  timing?: TrpcTiming;
  clickhouseReads?: ClickHouseReadTiming[];
  calendarReadMs?: number;
  syncStatus?: SyncStatusTiming;
  providerCache?: ProviderCacheTiming;
  syncProvidersTiming?: SyncProvidersTiming;
  activeSyncs?: ActiveSyncsTiming;
  foodByDate?: { settingsMs?: number; entriesMs?: number; nutritionMs?: number };
  weekListV2?: WeekListV2Timing;
  pmcChart?: PmcChartTiming;
  activityRoute?: ActivitySensorWindowTiming;
  activityMetricSources?: ActivityMetricSourcesTiming;
  activityPowerZones?: ActivityPowerZonesTiming;
}

export const activeProcedure = new AsyncLocalStorage<ProcedureTiming>();

export async function measureActivityMetricSourcesStage<T>(
  field: ActivityMetricSourcesStage,
  work: () => Promise<T>,
): Promise<T> {
  const timing = activeProcedure.getStore();
  if (timing?.path !== "activity.metricSources") return work();
  const startedAt = performance.now();
  try {
    return await work();
  } finally {
    timing.activityMetricSources ??= {};
    timing.activityMetricSources[field] = Math.round(performance.now() - startedAt);
  }
}

export async function measurePowerZonePhase<T>(
  phase: keyof ActivityPowerZonesTiming,
  read: () => Promise<T>,
): Promise<T> {
  const procedure = activeProcedure.getStore();
  if (procedure?.path !== "activity.powerZones") return read();
  const startedAt = performance.now();
  try {
    return await read();
  } finally {
    procedure.activityPowerZones ??= {};
    procedure.activityPowerZones[phase] = Math.round(performance.now() - startedAt);
  }
}

interface CompletedProcedure {
  state: ProcedureTiming;
  durationMs: number;
  outcome: "ok" | "error";
}

const MAX_PENDING_PROCEDURES = 32;

export class TrpcTiming {
  readonly contextStartedAt = Date.now();
  sessionMs = 0;
  contextMs = 0;

  #lastCompletionAt: number | undefined;
  #firstWriteHeadAt: number | undefined;
  #procedures: CompletedProcedure[] = [];
  #omittedCount = 0;
  #hasQuery = false;
  #pendingProcedures = new Set<ProcedureTiming>();
  #pendingOmittedCount = 0;
  #completedReadCount = 0;
  #pendingReadCount = 0;
  #emitted = false;
  readonly #trainingScreen: z.infer<typeof trainingScreenSchema>;
  readonly #transportMode: "buffered" | "streamed" | undefined;

  constructor(
    trainingScreen?: string,
    requestInfo?: Pick<TRPCRequestInfo, "isBatchCall" | "accept">,
  ) {
    this.#trainingScreen = trainingScreenSchema.safeParse(trainingScreen).data;
    this.#transportMode = requestInfo?.isBatchCall
      ? requestInfo.accept === "application/jsonl"
        ? "streamed"
        : "buffered"
      : undefined;
  }

  finishContext(): void {
    this.contextMs = Date.now() - this.contextStartedAt;
  }

  observeResponse(response: ServerResponse): void {
    const writeHead = response.writeHead;
    const timing = this;
    response.writeHead = function (this: ServerResponse, ...args: unknown[]) {
      timing.recordWriteHead();
      return Reflect.apply(writeHead, this, args);
    };
  }

  /** Records only the first response-header write; carries no status, header, or body data. */
  recordWriteHead(): void {
    this.#firstWriteHeadAt ??= Date.now();
  }

  /** Registers a procedure as soon as it starts, so a query still in flight at close is visible. */
  procedureStarted(state: ProcedureTiming): void {
    if (!state.isQuery) {
      return;
    }
    this.#hasQuery = true;
    if (this.#pendingProcedures.size >= MAX_PENDING_PROCEDURES) {
      this.#pendingOmittedCount += 1;
      return;
    }
    this.#pendingProcedures.add(state);
  }

  readStarted(): void {
    this.#pendingReadCount += 1;
  }

  recordRead(state: ProcedureTiming, interval: ClickHouseReadTiming): void {
    this.#pendingReadCount -= 1;
    this.#completedReadCount += 1;
    if (this.#completedReadCount > 32) {
      return;
    }
    if (!state.clickhouseReads) {
      state.clickhouseReads = [];
    }
    state.clickhouseReads.push(interval);
  }

  recordProcedure(state: ProcedureTiming, ok: boolean): void {
    this.#hasQuery ||= state.isQuery;
    if (!this.#pendingProcedures.delete(state) && state.isQuery && this.#pendingOmittedCount > 0) {
      this.#pendingOmittedCount -= 1;
    }
    const completedAt = Date.now();
    this.#lastCompletionAt = completedAt;
    if (this.#procedures.length >= 32) {
      this.#omittedCount += 1;
      return;
    }
    this.#procedures.push({
      state,
      durationMs: completedAt - state.startedAt,
      outcome: ok ? "ok" : "error",
    });
  }

  #serializedProcedures(startedAt: number): string {
    return JSON.stringify(
      this.#procedures.map(({ state, durationMs, outcome }) => ({
        procedure: state.path,
        offsetMs: state.startedAt - startedAt,
        durationMs,
        outcome,
        clickhouseReads: state.clickhouseReads,
        calendarReadMs: state.calendarReadMs,
        syncStatus: state.syncStatus,
        providerCache:
          state.path === "sync.providers" && state.providerCache
            ? { hit: state.providerCache.hit, lookupMs: state.providerCache.lookupMs }
            : undefined,
        syncProvidersTiming:
          state.path === "sync.providers" && state.syncProvidersTiming
            ? {
                registrationMs: state.syncProvidersTiming.registrationMs,
                readsMs: state.syncProvidersTiming.readsMs,
                cooldownMs: state.syncProvidersTiming.cooldownMs,
                lastCompletedRead: state.syncProvidersTiming.lastCompletedRead,
                failedRead: state.syncProvidersTiming.failedRead,
                connectedProviderIdsMs: state.syncProvidersTiming.connectedProviderIdsMs,
                lastSyncTimesMs: state.syncProvidersTiming.lastSyncTimesMs,
                latestErrorsMs: state.syncProvidersTiming.latestErrorsMs,
                lastSuccessfulSyncTimesMs: state.syncProvidersTiming.lastSuccessfulSyncTimesMs,
                recentLogsByProviderMs: state.syncProvidersTiming.recentLogsByProviderMs,
                lastProcessedUpdateTimesMs: state.syncProvidersTiming.lastProcessedUpdateTimesMs,
                recentPushUpdatesByProviderMs:
                  state.syncProvidersTiming.recentPushUpdatesByProviderMs,
              }
            : undefined,
        activeSyncs:
          state.path === "sync.activeSyncs" && state.activeSyncs
            ? { queueMs: state.activeSyncs.queueMs, progressMs: state.activeSyncs.progressMs }
            : undefined,
        foodByDate: state.foodByDate,
        weekListV2: state.weekListV2,
        pmcChart: state.pmcChart,
        activityPowerZones:
          state.path === "activity.powerZones" ? state.activityPowerZones : undefined,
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
      })),
    );
  }

  #omittedReadCount(): number {
    const visibleReadCount = this.#procedures.reduce(
      (total, { state }) => total + (state.clickhouseReads?.length ?? 0),
      0,
    );
    return this.#completedReadCount - visibleReadCount;
  }

  #finishedTail(lastCompletionAt: number, finishedAt: number) {
    const firstWriteHeadAt = this.#firstWriteHeadAt;
    if (
      firstWriteHeadAt === undefined ||
      firstWriteHeadAt < lastCompletionAt ||
      firstWriteHeadAt > finishedAt
    ) {
      return { tailMs: finishedAt - lastCompletionAt };
    }
    return {
      tailMs: finishedAt - lastCompletionAt,
      beforeWriteHeadMs: firstWriteHeadAt - lastCompletionAt,
      writeHeadToFinishMs: finishedAt - firstWriteHeadAt,
    };
  }

  finish(startedAt: number, totalMs: number, closedBeforeFinish = false): void {
    if (
      this.#emitted ||
      totalMs <= 100 ||
      (!this.#hasQuery && (closedBeforeFinish || totalMs < 150))
    ) {
      return;
    }
    this.#emitted = true;
    const finishAt = startedAt + totalMs;
    const procedurePaths = new Set([
      ...this.#procedures.map(({ state }) => state.path),
      ...[...this.#pendingProcedures].map((state) => state.path),
    ]);
    const hasOverview =
      procedurePaths.has("dailyMetrics.trends") || procedurePaths.has("dailyMetrics.hrvBaseline");
    const transportMode =
      this.#transportMode && procedurePaths.has("sync.providers") && hasOverview
        ? this.#transportMode
        : undefined;
    const lastCompletionAt = this.#lastCompletionAt ?? this.contextStartedAt + this.contextMs;
    const omittedReadCount = this.#omittedReadCount();
    logger.info("trpc.slow_request", {
      totalMs,
      contextMs: this.contextMs,
      sessionMs: this.sessionMs,
      ...(closedBeforeFinish
        ? {
            closedBeforeFinish: true,
            ...(this.#pendingOmittedCount > 0
              ? { pendingOmittedCount: this.#pendingOmittedCount }
              : {}),
            pendingProcedures: JSON.stringify(
              [...this.#pendingProcedures].map((state) => ({
                procedure: state.path,
                offsetMs: state.startedAt - startedAt,
              })),
            ),
          }
        : this.#finishedTail(lastCompletionAt, finishAt)),
      omittedCount: this.#omittedCount,
      ...(omittedReadCount > 0 ? { omittedReadCount } : {}),
      ...(this.#pendingReadCount > 0 ? { pendingReadCount: this.#pendingReadCount } : {}),
      procedures: this.#serializedProcedures(startedAt),
      ...(this.#trainingScreen ? { trainingScreen: this.#trainingScreen } : {}),
      ...(transportMode ? { transportMode } : {}),
    });
  }
}
