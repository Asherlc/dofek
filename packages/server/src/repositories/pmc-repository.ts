import type { PmcChartResult, PmcDataPoint, TssModelInfo } from "@dofek/training/pmc";
import { CYCLING_ACTIVITY_TYPES } from "@dofek/training/training";

import type { Database } from "dofek/db";
import { type EffectiveParams, getEffectiveParams } from "dofek/personalization/params";
import { loadPersonalizedParams } from "dofek/personalization/storage";
import { z } from "zod";
import { BaseRepository } from "../lib/base-repository.ts";
import { ChartRange } from "../lib/chart-range.ts";
import { activeProcedure, type PmcChartTiming } from "../trpc-timing.ts";
import type { ActivitySensorStore } from "./activity-repository.ts";
import { activityRepositoryFor } from "./activity-repository.ts";
import { CyclingThresholdRepository } from "./cycling-threshold-repository.ts";
import { PmcChartCalculator } from "./pmc-chart-calculator.ts";
import {
  type PmcActivityRow,
  type PmcNormalizedPowerRow,
  PmcTrainingLoadCalculator,
} from "./pmc-training-load-calculator.ts";

const CYCLING_TYPES: string[] = [...CYCLING_ACTIVITY_TYPES];

async function measure<T>(
  timing: PmcChartTiming | undefined,
  field: keyof PmcChartTiming,
  operation: () => Promise<T>,
): Promise<T> {
  if (!timing) return operation();
  const startedAt = performance.now();
  try {
    return await operation();
  } finally {
    timing[field] = performance.now() - startedAt;
  }
}

// ---------------------------------------------------------------------------
// Zod schemas for raw DB rows
// ---------------------------------------------------------------------------

const combinedActivityRowSchema = z.object({
  id: z.string(),
  date: z.string(),
});

type PmcRepositoryChartResult = PmcChartResult & {
  unavailableReason: string | null;
  data: PmcDataPoint[];
  model: TssModelInfo;
};

export async function buildPmcChartFromRows(input: {
  db: Pick<Database, "execute">;
  userId: string;
  range: ChartRange;
  currentFtp: number | null;
  activityRows: PmcActivityRow[];
  normalizedPowerRows: PmcNormalizedPowerRow[];
  parameters?: PmcChartParameters;
}): Promise<PmcRepositoryChartResult> {
  const parameters =
    input.parameters ?? (await loadPmcChartParameters(input.db, input.userId, input.range));
  const { effective, queryRange } = parameters;
  const { chronicTrainingLoadDays, acuteTrainingLoadDays } = effective.exponentialMovingAverage;
  const trainingLoadCalculator = new PmcTrainingLoadCalculator();
  const chartCalculator = new PmcChartCalculator({
    chronicTrainingLoadDays,
    acuteTrainingLoadDays,
    trainingLoadCalculator,
  });
  const allTimeActivityDays = daysSinceEarliestActivity(input.activityRows);
  return chartCalculator.buildChart({
    currentFtp: input.currentFtp,
    activityRows: input.activityRows,
    normalizedPowerRows: input.normalizedPowerRows,
    queryDays: queryRange.days ?? allTimeActivityDays,
    displayDays: input.range.days ?? allTimeActivityDays,
  });
}

export interface PmcChartParameters {
  effective: EffectiveParams;
  queryRange: ChartRange;
}

export async function loadPmcChartParameters(
  db: Pick<Database, "execute">,
  userId: string,
  range: ChartRange,
  accessWindow?: ConstructorParameters<typeof BaseRepository>[3],
): Promise<PmcChartParameters> {
  const storedParams =
    accessWindow?.kind === "limited" ? null : await loadPersonalizedParams(db, userId);
  const effective = getEffectiveParams(storedParams);
  const displayRangeBaseDays = range.days === null ? null : Math.max(range.days, 365);
  return {
    effective,
    queryRange: ChartRange.fromDays(displayRangeBaseDays).withWarmupDays(
      effective.exponentialMovingAverage.chronicTrainingLoadDays,
    ),
  };
}

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

/** Data access and computation for Performance Management Chart (PMC). */
export class PmcRepository extends BaseRepository {
  readonly #sensorStore: ActivitySensorStore;

  constructor(
    db: Pick<Database, "execute">,
    userId: string,
    timezone: string,
    sensorStore: ActivitySensorStore,
    accessWindow?: ConstructorParameters<typeof BaseRepository>[3],
  ) {
    super(db, userId, timezone, accessWindow);
    this.#sensorStore = sensorStore;
  }

  async getChart(range: ChartRange): Promise<PmcRepositoryChartResult> {
    const state = activeProcedure.getStore();
    let timing: PmcChartTiming | undefined;
    if (state?.path === "pmc.chart" && state.timing) {
      state.pmcChart ??= {};
      timing = state.pmcChart;
    }
    // Fetch enough history for EWMA convergence, regardless of display range.
    const parameters = await measure(timing, "parametersMs", () =>
      loadPmcChartParameters(this.db, this.userId, range, this.accessWindow),
    );
    const { queryRange } = parameters;

    if ((await measure(timing, "countMs", () => this.#loadRawActivityCount(queryRange))) === 0) {
      return {
        data: [],
        unavailableReason: null,
        model: { ftp: null },
        trainingLoadWarning: null,
      };
    }

    const activityRangeFilter = queryRange.clickHouseTimestampAfter("asum.started_at", "queryDays");
    const activityRows = await measure(timing, "activitiesMs", () =>
      this.#sensorStore.query(
        combinedActivityRowSchema,
        `SELECT
        toString(asum.activity_id) AS id,
        toString(toDate(toTimeZone(asum.started_at, {timezone:String}))) AS date
      FROM analytics.activity_summary asum
      WHERE asum.user_id = {userId:UUID}
        ${activityRangeFilter}
        AND has({activityTypes:Array(String)}, asum.canonical_type)
        AND asum.ended_at IS NOT NULL`,
        {
          userId: this.userId,
          timezone: this.timezone,
          ...queryRange.clickHouseParams("queryDays"),
          activityTypes: CYCLING_TYPES,
        },
      ),
    );

    const visibleActivityRows = await measure(timing, "visibilityMs", () =>
      activityRepositoryFor(
        this.db,
        this.userId,
        this.timezone,
        this.accessWindow,
      ).filterToVisibleActivities(activityRows),
    );

    // Canonical per-activity stress retains the threshold applicable to each ride.
    const activityPowerById = await measure(timing, "powerMs", () =>
      new CyclingThresholdRepository(
        this.db,
        this.#sensorStore,
        this.userId,
        this.timezone,
        this.accessWindow,
      ).getForActivities(activityRows.map((row) => row.id)),
    );
    const normalizedPowerRows = [...activityPowerById.entries()].map(([activityId, metrics]) => ({
      activity_id: activityId,
      power_tss: metrics.power_tss,
      normalized_power: metrics.normalized_power,
      ftp: metrics.ftp,
    }));

    const currentThreshold = await measure(timing, "currentThresholdMs", () =>
      new CyclingThresholdRepository(
        this.db,
        this.#sensorStore,
        this.userId,
        this.timezone,
        this.accessWindow,
      ).getCurrent(),
    );

    return measure(timing, "buildMs", () =>
      buildPmcChartFromRows({
        db: this.db,
        userId: this.userId,
        range,
        currentFtp: currentThreshold.value,
        activityRows: visibleActivityRows,
        normalizedPowerRows,
        parameters,
      }),
    );
  }

  async #loadRawActivityCount(range: ChartRange): Promise<number> {
    return activityRepositoryFor(
      this.db,
      this.userId,
      this.timezone,
      this.accessWindow,
    ).countVisibleInWindow({
      days: range.days,
      activityTypes: CYCLING_TYPES,
    });
  }
}

function daysSinceEarliestActivity(activityRows: Array<{ date: string }>): number {
  const earliestDate = activityRows
    .map((row) => row.date)
    .sort((left, right) => left.localeCompare(right))[0];
  if (!earliestDate) return 0;
  const earliest = new Date(`${earliestDate}T00:00:00Z`).getTime();
  const today = new Date(new Date().toISOString().slice(0, 10)).getTime();
  return Math.max(0, Math.ceil((today - earliest) / 86_400_000));
}
