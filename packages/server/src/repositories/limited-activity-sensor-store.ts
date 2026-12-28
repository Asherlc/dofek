import { randomUUID } from "node:crypto";
import { trace } from "@opentelemetry/api";
import type { z } from "zod";
import type { AccessWindow } from "../billing/entitlement.ts";
import type { ActivityMetricSourceSelection } from "../contracts/activity-metric-sources.ts";
import { ConcurrencyLimiter, type LimitedOperation } from "../lib/concurrency-limiter.ts";
import type { RangeDays } from "../lib/date-window.ts";
import { logger } from "../logger.ts";
import { activeProcedure } from "../trpc-timing.ts";
import { activityChartReadTiming } from "./activity-chart-read-timing.ts";
import type {
  ActivitySensorQueryOptions,
  ActivitySensorStore,
  ActivitySensorWindow,
} from "./activity-repository.ts";
import type { StreamPointRow } from "./activity-sensor-types.ts";

const WEB_CLICKHOUSE_CONCURRENCY = 2;
const DASHBOARD_CLICKHOUSE_CONCURRENCY = 2;

const tracer = trace.getTracer("dofek-server");

/**
 * Bounds ClickHouse query concurrency and records how long each query waits for
 * a running slot as a trace span and log line. The gating itself is delegated
 * to the shared {@link ConcurrencyLimiter}.
 */
class ClickHouseQueueLimiter {
  readonly #name: string;
  readonly #concurrency: number;
  readonly #limiter: ConcurrencyLimiter;

  constructor(name: string, concurrency: number) {
    this.#name = name;
    this.#concurrency = concurrency;
    this.#limiter = new ConcurrencyLimiter(concurrency);
  }

  async run<T>(
    operation: LimitedOperation<T>,
    readStage?: ActivitySensorQueryOptions["readStage"],
    queryId?: string,
  ): Promise<T> {
    const state = activeProcedure.getStore();
    state?.timing?.readStarted();
    const procedure = state?.path;
    const offsetMs = state ? Date.now() - state.startedAt : 0;
    const activeBeforeAcquire = this.#limiter.active;
    const queuedBeforeAcquire = this.#limiter.queueDepth;
    const waitStartedAt = performance.now();
    return tracer.startActiveSpan("clickhouse.queue_wait", (span) => {
      span.setAttribute("clickhouse.queue.name", this.#name);
      span.setAttribute("clickhouse.queue.concurrency", this.#concurrency);
      span.setAttribute("clickhouse.queue.active", activeBeforeAcquire);
      span.setAttribute("clickhouse.queue.depth", queuedBeforeAcquire);
      return this.#limiter.run(async () => {
        const waitMs = performance.now() - waitStartedAt;
        span.setAttribute("clickhouse.queue.wait_ms", waitMs);
        logger.info("clickhouse.queue_wait", {
          active: activeBeforeAcquire,
          concurrency: this.#concurrency,
          depth: queuedBeforeAcquire,
          queue: this.#name,
          waitMs,
          ...(procedure ? { procedure } : {}),
          ...(readStage === "totals" || readStage === "types" ? { stage: readStage } : {}),
        });
        span.end();
        if (!state?.timing) {
          return operation();
        }
        const postAdmissionStartedAt = performance.now();
        try {
          return await operation();
        } finally {
          state.timing.recordRead(state, {
            offsetMs,
            waitMs,
            postAdmissionMs: performance.now() - postAdmissionStartedAt,
            ...(queryId ? { queryId } : {}),
          });
        }
      });
    });
  }
}

export class LimitedActivitySensorStore implements ActivitySensorStore {
  readonly #delegate: ActivitySensorStore;
  readonly #inFlightQueries = new Map<string, Promise<unknown[]>>();
  readonly #regularLimiter: ClickHouseQueueLimiter;
  readonly #dashboardLimiter: ClickHouseQueueLimiter;

  constructor(
    delegate: ActivitySensorStore,
    concurrency = WEB_CLICKHOUSE_CONCURRENCY,
    dashboardConcurrency = DASHBOARD_CLICKHOUSE_CONCURRENCY,
  ) {
    this.#delegate = delegate;
    this.#regularLimiter = new ClickHouseQueueLimiter("regular", concurrency);
    this.#dashboardLimiter = new ClickHouseQueueLimiter("dashboard", dashboardConcurrency);
  }

  async query<TSchema extends z.ZodType>(
    schema: TSchema,
    query: string,
    params: Record<string, unknown> = {},
    options: ActivitySensorQueryOptions = {},
  ): Promise<z.infer<TSchema>[]> {
    const key = JSON.stringify([query, params, options.priority ?? null]);
    if (!options.abortSignal) {
      const existing = this.#inFlightQueries.get(key);
      if (existing) {
        const rows = await existing;
        return rows.map((row) => schema.parse(row));
      }
    }

    const { queryId: _callerQueryId, ...delegateOptions } = options;
    const state = activeProcedure.getStore();
    const durationQueryTiming = state?.dailyMetricsTrends?.sleepDurationRead;
    const queryId =
      state?.timing &&
      ((state.path === "dailyMetrics.trends" &&
        durationQueryTiming !== undefined &&
        durationQueryTiming === activityChartReadTiming.getStore()?.queryTiming) ||
        state.path === "recovery.sleepAnalytics" ||
        state.path === "recovery.sleepConsistency" ||
        state.path === "sleep.stagesByDate" ||
        state.path === "mobileDashboard.dashboardV2" ||
        state.path === "sleep.lateWorkouts")
        ? randomUUID()
        : undefined;
    const queryOptions = queryId ? { ...delegateOptions, queryId } : delegateOptions;

    const limiter =
      options.priority === "dashboard" ? this.#dashboardLimiter : this.#regularLimiter;
    const promise = limiter.run(
      () => this.#delegate.query(schema, query, params, queryOptions),
      options.readStage,
      queryId,
    );
    if (!options.abortSignal) {
      this.#inFlightQueries.set(key, promise);
    }
    try {
      return await promise;
    } finally {
      if (!options.abortSignal) {
        this.#inFlightQueries.delete(key);
      }
    }
  }

  getActivitySummaries(activityIds: string[], options?: { includeRunningForm?: boolean }) {
    return this.#regularLimiter.run(() =>
      options
        ? this.#delegate.getActivitySummaries(activityIds, options)
        : this.#delegate.getActivitySummaries(activityIds),
    );
  }

  getPowerCurveSamples(
    days: number | null,
    userId: string,
    timezone: string,
    activityTypes: readonly string[],
  ) {
    return this.#regularLimiter.run(() =>
      this.#delegate.getPowerCurveSamples(days, userId, timezone, activityTypes),
    );
  }

  getNormalizedPowerSamples(
    days: number | null,
    userId: string,
    timezone: string,
    activityTypes: readonly string[],
  ) {
    return this.#regularLimiter.run(() =>
      this.#delegate.getNormalizedPowerSamples(days, userId, timezone, activityTypes),
    );
  }

  getVo2MaxEstimates(endDate: string, days: number, userId: string, timezone: string) {
    return this.#regularLimiter.run(() =>
      this.#delegate.getVo2MaxEstimates(endDate, days, userId, timezone),
    );
  }

  getHeartRateCurveRows(
    days: RangeDays,
    userId: string,
    timezone: string,
    accessWindow?: AccessWindow,
  ) {
    return this.#regularLimiter.run(() =>
      this.#delegate.getHeartRateCurveRows(days, userId, timezone, accessWindow),
    );
  }

  getPaceCurveRows(days: RangeDays, userId: string, timezone: string, accessWindow?: AccessWindow) {
    return this.#regularLimiter.run(() =>
      this.#delegate.getPaceCurveRows(days, userId, timezone, accessWindow),
    );
  }

  getStream(
    window: ActivitySensorWindow,
    maxPoints: number,
    sources?: ActivityMetricSourceSelection,
  ): Promise<StreamPointRow[]> {
    return this.#regularLimiter.run(() =>
      sources && Object.keys(sources).length > 0
        ? this.#delegate.getStream(window, maxPoints, sources)
        : this.#delegate.getStream(window, maxPoints),
    );
  }

  getHeartRateZoneSeconds(window: ActivitySensorWindow) {
    return this.#regularLimiter.run(() => this.#delegate.getHeartRateZoneSeconds(window));
  }

  getPowerZoneSeconds(window: ActivitySensorWindow, ftp: number, powerSourceId?: string) {
    return this.#regularLimiter.run(() =>
      powerSourceId
        ? this.#delegate.getPowerZoneSeconds(window, ftp, powerSourceId)
        : this.#delegate.getPowerZoneSeconds(window, ftp),
    );
  }

  refreshBodyMeasurements() {
    return this.#regularLimiter.run(() => this.#delegate.refreshBodyMeasurements());
  }
}
