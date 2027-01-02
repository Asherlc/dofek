import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { performance as nodePerformance } from "node:perf_hooks";
import { z } from "zod";
import { billingBatchLabel } from "./billing-batch-timing.ts";
import type { OperationStatus } from "./lib/operation-progress.ts";
import { logger } from "./logger.ts";
import {
  mixedOverviewProviderTransportMode,
  type OverviewProviderRequestInfo,
  type OverviewProviderTransportMode,
  type PostgresResolverTiming,
  postgresResolverTimingFields,
  projectOverviewProviderTransportMode,
  providerTimingFields,
  type SyncProvidersCacheTiming,
  type SyncProvidersTiming,
} from "./overview-provider-timing.ts";
import { parseOverviewRequest } from "./overview-request.ts";
import { processingDemandForRequest } from "./processing-demand.ts";
import type { PoolQueryTiming } from "./repositories/strength-progression-query-timing.ts";
import { type SensorReadTiming, sensorReadTimingFields } from "./sensor-read-timing.ts";

export type {
  ActivitySensorWindowTiming,
  SensorQueryTiming,
} from "./sensor-read-timing.ts";

interface ClickHouseReadTiming {
  offsetMs: number;
  waitMs: number;
  postAdmissionMs: number;
  queryId?: string;
}

export interface SyncStatusTiming {
  lookupMs?: number;
  progressMs?: number;
  invalidateMs?: number;
  status?: OperationStatus["status"];
}

interface ActiveSyncsTiming {
  queueMs?: number;
  progressMs?: number;
  dispatchMs?: number;
  queueCount?: number;
  jobCount?: number;
  medianGetJobsMs?: number;
  maxEmptyGetJobsMs?: number;
  maxNonemptyGetJobsMs?: number;
  eventLoopActiveMs?: number;
  maxTickLatenessMs?: number;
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

interface ClimbingVolumeOverTimeTiming {
  repositorySetupMs?: number;
  weeklyReadMs?: number;
}

const trainingScreenSchema = z.enum(["training", "activity-detail", "hidden", "other"]).optional();

export interface CorrelationTiming {
  sharedLoad?: true;
  loadMs?: number;
  readMs?: number;
  joinMs?: number;
  computeMs?: number;
}

type ActivityMetricSourcesStage = "hardwareMs" | "ancestryMs" | "logSessionsMs";

export interface ProcedureTiming extends PostgresResolverTiming, SensorReadTiming {
  path: string;
  startedAt: number;
  isQuery: boolean;
  timing?: TrpcTiming;
  clickhouseReads?: ClickHouseReadTiming[];
  calendarReadMs?: number;
  calendarRead?: PoolQueryTiming & { rowProcessingMs?: number };
  syncStatus?: SyncStatusTiming;
  providerCache?: SyncProvidersCacheTiming;
  syncProvidersTiming?: SyncProvidersTiming;
  activeSyncs?: ActiveSyncsTiming;
  foodByDate?: { settingsMs?: number; entriesMs?: number; nutritionMs?: number };
  weekListV2?: WeekListV2Timing;
  pmcChart?: PmcChartTiming;
  climbingVolumeOverTime?: ClimbingVolumeOverTimeTiming;
  activityPowerZones?: ActivityPowerZonesTiming;
  correlation?: CorrelationTiming;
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

export async function measureClimbingVolumeOverTimePhase<T>(
  phase: keyof ClimbingVolumeOverTimeTiming,
  work: () => Promise<T>,
): Promise<T> {
  const procedure = activeProcedure.getStore();
  if (procedure?.path !== "climbing.volumeOverTime") return work();
  const startedAt = performance.now();
  try {
    return await work();
  } finally {
    procedure.climbingVolumeOverTime ??= {};
    procedure.climbingVolumeOverTime[phase] = Math.round(performance.now() - startedAt);
  }
}

interface CompletedProcedure {
  state: ProcedureTiming;
  durationMs: number;
  outcome: "ok" | "error";
}

export function observeRawTrpcResponse(
  response: ServerResponse,
  getTiming: () => TrpcTiming | undefined,
): void {
  const rawWrite = response.write;
  const rawEnd = response.end;
  let waitingForDrain = false;
  response.write = function (this: ServerResponse, ...args: unknown[]) {
    const result = Reflect.apply(rawWrite, this, args);
    if (result === false && !waitingForDrain) {
      waitingForDrain = true;
      getTiming()?.recordRawBackpressureStart(Date.now());
      this.prependOnceListener("drain", () => {
        waitingForDrain = false;
        getTiming()?.recordRawBackpressureDrain(Date.now());
      });
    }
    return result;
  };
  response.end = function (this: ServerResponse, ...args: unknown[]) {
    getTiming()?.recordRawEnd(Date.now());
    return Reflect.apply(rawEnd, this, args);
  };
}

const MAX_PENDING_PROCEDURES = 32;

export class TrpcTiming {
  readonly contextStartedAt = Date.now();
  sessionMs = 0;
  contextMs = 0;
  accessWindowMs: number | undefined;

  #lastCompletionAt: number | undefined;
  #firstWriteHeadAt: number | undefined;
  #eventLoopStart: ReturnType<typeof nodePerformance.eventLoopUtilization> | undefined;
  #applicationEndAt: number | undefined;
  #rawEndAt: number | undefined;
  #compression: boolean | undefined;
  #applicationBackpressure = false;
  #rawBackpressure = false;
  #rawBackpressureStartedAt: number | undefined;
  #rawBackpressureMs = 0;
  #procedures: CompletedProcedure[] = [];
  #omittedCount = 0;
  #hasQuery = false;
  #pendingProcedures = new Set<ProcedureTiming>();
  #pendingOmittedCount = 0;
  #completedReadCount = 0;
  #pendingReadCount = 0;
  #emitted = false;
  readonly #trainingScreen: z.infer<typeof trainingScreenSchema>;
  readonly #overviewRequest: ReturnType<typeof parseOverviewRequest>;
  readonly #transportMode: OverviewProviderTransportMode | undefined;
  readonly #processingDemand: ReturnType<typeof processingDemandForRequest>;

  constructor(
    trainingScreen?: string,
    requestInfo?: OverviewProviderRequestInfo & { calls: readonly { path: string }[] },
    overviewHeaders?: IncomingHttpHeaders,
    processingDemand?: string | string[],
  ) {
    this.#trainingScreen = trainingScreenSchema.safeParse(trainingScreen).data;
    this.#transportMode = projectOverviewProviderTransportMode(requestInfo);
    this.#overviewRequest =
      overviewHeaders?.["x-overview-screen"] === undefined
        ? {}
        : parseOverviewRequest(
            overviewHeaders["x-overview-screen"],
            overviewHeaders["x-overview-demand"],
            this.#transportMode === "streamed",
            requestInfo?.calls.map((call) => call.path) ?? [],
          );
    this.#processingDemand = processingDemandForRequest(requestInfo?.calls, processingDemand);
  }

  finishContext(): void {
    this.contextMs = Date.now() - this.contextStartedAt;
  }

  observeResponse(response: ServerResponse): void {
    const writeHead = response.writeHead;
    const write = response.write;
    const end = response.end;
    const timing = this;
    response.write = function (this: ServerResponse, ...args: unknown[]) {
      const result = Reflect.apply(write, this, args);
      if (result === false) timing.#applicationBackpressure = true;
      return result;
    };
    response.end = function (this: ServerResponse, ...args: unknown[]) {
      timing.#applicationEndAt ??= Date.now();
      return Reflect.apply(end, this, args);
    };
    response.writeHead = function (this: ServerResponse, ...args: unknown[]) {
      const label = billingBatchLabel(timing.#procedures, {
        transportMode: timing.#transportMode,
        pendingProcedureCount: timing.#pendingProcedures.size,
        pendingOmittedCount: timing.#pendingOmittedCount,
        omittedCount: timing.#omittedCount,
      });
      if (label) this.setHeader("x-dofek-billing-batch", label);
      timing.recordWriteHead();
      const result = Reflect.apply(writeHead, this, args);
      const encoding = response.getHeader("content-encoding");
      timing.#compression =
        typeof encoding === "string" && ["gzip", "br", "deflate"].includes(encoding.toLowerCase());
      return result;
    };
  }

  recordRawEnd(at: number): void {
    this.#rawEndAt ??= at;
  }

  recordRawBackpressureStart(at: number): void {
    this.#rawBackpressure = true;
    this.#rawBackpressureStartedAt ??= at;
  }

  recordRawBackpressureDrain(at: number): void {
    if (this.#rawBackpressureStartedAt === undefined) return;
    this.#rawBackpressureMs += at - this.#rawBackpressureStartedAt;
    this.#rawBackpressureStartedAt = undefined;
  }

  /** Records only the first response-header write; carries no status, header, or body data. */
  recordWriteHead(): void {
    this.#firstWriteHeadAt ??= Date.now();
    this.#eventLoopStart ??= nodePerformance.eventLoopUtilization();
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
        overviewDemand: this.#overviewRequest.demands?.get(state.path),
        clickhouseReads: state.clickhouseReads,
        calendarReadMs: state.calendarReadMs,
        calendarRead:
          state.path === "calendar.calendarData" && state.calendarRead
            ? {
                checkoutMs: state.calendarRead.checkoutMs,
                queryDriverMs: state.calendarRead.queryDriverMs,
                rowProcessingMs: state.calendarRead.rowProcessingMs,
              }
            : undefined,
        syncStatus: state.syncStatus,
        ...(providerTimingFields(state) ?? {}),
        ...(postgresResolverTimingFields(state) ?? {}),
        activeSyncs:
          state.path === "sync.activeSyncs" && state.activeSyncs
            ? {
                queueMs: state.activeSyncs.queueMs,
                progressMs: state.activeSyncs.progressMs,
                dispatchMs: state.activeSyncs.dispatchMs,
                queueCount: state.activeSyncs.queueCount,
                jobCount: state.activeSyncs.jobCount,
                medianGetJobsMs: state.activeSyncs.medianGetJobsMs,
                maxEmptyGetJobsMs: state.activeSyncs.maxEmptyGetJobsMs,
                maxNonemptyGetJobsMs: state.activeSyncs.maxNonemptyGetJobsMs,
                eventLoopActiveMs: state.activeSyncs.eventLoopActiveMs,
                maxTickLatenessMs: state.activeSyncs.maxTickLatenessMs,
              }
            : undefined,
        foodByDate: state.foodByDate,
        weekListV2: state.weekListV2,
        pmcChart: state.pmcChart,
        activityPowerZones:
          state.path === "activity.powerZones" ? state.activityPowerZones : undefined,
        climbingVolumeOverTime:
          state.path === "climbing.volumeOverTime" && state.climbingVolumeOverTime
            ? {
                repositorySetupMs: state.climbingVolumeOverTime.repositorySetupMs,
                weeklyReadMs: state.climbingVolumeOverTime.weeklyReadMs,
              }
            : undefined,
        ...sensorReadTimingFields(state),
        correlation:
          (state.path === "correlation.computeV2" || state.path === "correlation.observations") &&
          state.correlation
            ? {
                sharedLoad: state.correlation.sharedLoad,
                loadMs: state.correlation.loadMs,
                readMs: state.correlation.readMs,
                joinMs: state.correlation.joinMs,
                computeMs: state.correlation.computeMs,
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
    const tail = {
      tailMs: finishedAt - lastCompletionAt,
      beforeWriteHeadMs: firstWriteHeadAt - lastCompletionAt,
      writeHeadToFinishMs: finishedAt - firstWriteHeadAt,
    };
    const eventLoopActiveMs = this.#eventLoopStart
      ? Math.round(nodePerformance.eventLoopUtilization(this.#eventLoopStart).active)
      : undefined;
    if (
      this.#applicationEndAt === undefined ||
      this.#rawEndAt === undefined ||
      firstWriteHeadAt > this.#applicationEndAt ||
      this.#applicationEndAt > this.#rawEndAt ||
      this.#rawEndAt > finishedAt
    ) {
      return { ...tail, ...(eventLoopActiveMs !== undefined ? { eventLoopActiveMs } : {}) };
    }
    const rawBackpressureMs =
      this.#rawBackpressureMs +
      (this.#rawBackpressureStartedAt === undefined
        ? 0
        : finishedAt - this.#rawBackpressureStartedAt);
    return {
      ...tail,
      writeHeadToApplicationEndMs: this.#applicationEndAt - firstWriteHeadAt,
      applicationEndToRawEndMs: this.#rawEndAt - this.#applicationEndAt,
      rawEndToFinishMs: finishedAt - this.#rawEndAt,
      ...(this.#compression !== undefined ? { compression: this.#compression } : {}),
      ...(this.#applicationBackpressure ? { applicationBackpressure: true } : {}),
      ...(this.#rawBackpressure ? { rawBackpressure: true, rawBackpressureMs } : {}),
      ...(eventLoopActiveMs !== undefined ? { eventLoopActiveMs } : {}),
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
    const procedurePaths = [
      ...this.#procedures.map(({ state }) => state.path),
      ...[...this.#pendingProcedures].map((state) => state.path),
    ];
    const transportMode = mixedOverviewProviderTransportMode(this.#transportMode, procedurePaths);
    const lastCompletionAt = this.#lastCompletionAt ?? this.contextStartedAt + this.contextMs;
    const omittedReadCount = this.#omittedReadCount();
    logger.info("trpc.slow_request", {
      totalMs,
      contextMs: this.contextMs,
      sessionMs: this.sessionMs,
      ...(this.accessWindowMs !== undefined ? { accessWindowMs: this.accessWindowMs } : {}),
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
                overviewDemand: this.#overviewRequest.demands?.get(state.path),
              })),
            ),
          }
        : this.#finishedTail(lastCompletionAt, finishAt)),
      omittedCount: this.#omittedCount,
      ...(omittedReadCount > 0 ? { omittedReadCount } : {}),
      ...(this.#pendingReadCount > 0 ? { pendingReadCount: this.#pendingReadCount } : {}),
      procedures: this.#serializedProcedures(startedAt),
      ...(this.#trainingScreen ? { trainingScreen: this.#trainingScreen } : {}),
      ...(this.#overviewRequest.screen ? { overviewScreen: this.#overviewRequest.screen } : {}),
      ...(this.#processingDemand ? { processingDemand: this.#processingDemand } : {}),
      ...(transportMode ? { transportMode } : {}),
    });
  }
}
