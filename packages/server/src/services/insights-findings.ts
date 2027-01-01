import { formatDateYmdInTimeZone } from "@dofek/format/format";
import type { Database } from "dofek/db";
import {
  activePostgresReadTiming,
  type PostgresPoolRead,
  type PostgresReadTiming,
} from "dofek/db/pool-read-timing";
import type { AccessWindow } from "../billing/entitlement.ts";
import {
  type BodyTrendEvidence,
  type FindingsCategory,
  type InsightFinding,
  type InsightsFindingsResponse,
  insightFindingSchema,
  qualifiedStrengthRowSchema,
} from "../contracts/insights-findings.ts";
import type {
  HealthMetricKey,
  HealthStatusMetric,
} from "../contracts/mobile-dashboard-contracts.ts";
import { dateWindowStartString } from "../lib/date-window.ts";
import { logger } from "../logger.ts";
import type { ActivitySensorStore } from "../repositories/activity-repository.ts";
import {
  BASELINE_LOOKBACK_DAYS,
  checkAnomalies,
} from "../repositories/anomaly-detection-repository.ts";
import { fetchBodyCompRows, fetchBodyWeightRows } from "../repositories/body-clickhouse.ts";
import {
  climbingVolumeDaysPerWeek,
  climbingVolumeWindowDays,
} from "../repositories/climbing-volume-increase.ts";
import { ClimbingVolumeRepository } from "../repositories/climbing-volume-repository.ts";
import { DailyMetricsRepository } from "../repositories/daily-metrics-repository.ts";
import {
  latestRecoveryBaselineMetrics,
  RecoveryBaselineRepository,
} from "../repositories/recovery-baseline-repository.ts";
import {
  fetchRestingHeartRateRows,
  restingHeartRateValuesCte,
} from "../repositories/resting-heart-rate-query.ts";
import { loadSleepChangeFindings } from "../repositories/sleep-change-findings.ts";
import { StrengthProgressionRepository } from "../repositories/strength-progression-repository.ts";
import { projectPostgresPoolRead } from "../sensor-read-timing.ts";
import { lookupGoalWeightKg } from "./body-status.ts";
import { BODY_TREND_HISTORY_DAYS, evaluateBodyTrend } from "./body-trend-finding.ts";
import {
  buildDailyMetricHealthStatuses,
  buildHealthStatusFromBaselineMetric,
  type HealthMetricIntent,
  resolveWeightGoalIntent,
} from "./health-status.ts";

const HEALTH_STATUS_RHR_LOOKBACK_DAYS = 90;
const NOTABLE_TOKENS = new Set(["notable_deviation", "far_from_baseline"]);
type AnomalyFindingMetric = "resting_heart_rate" | "hrv" | "sleep_duration";
const ANOMALY_METRIC_KEYS: Record<string, AnomalyFindingMetric> = {
  "Resting Heart Rate": "resting_heart_rate",
  "Heart Rate Variability": "hrv",
  "Sleep Duration": "sleep_duration",
};

function anomalyCategory(metric: AnomalyFindingMetric): "sleep" | "recovery" {
  return metric === "sleep_duration" ? "sleep" : "recovery";
}

/**
 * A category request must not evaluate a baseline whose history it cannot read.
 * The legacy route keeps its own behavior; this gate applies to the new feed.
 */
function hasFullBaselineAccess(accessWindow: AccessWindow, endDate: string): boolean {
  if (accessWindow.kind === "full") return true;
  const baselineStart = dateWindowStartString(endDate, BASELINE_LOOKBACK_DAYS);
  return accessWindow.startDate <= baselineStart && accessWindow.endDateExclusive > endDate;
}

/** A body trend needs every local date in the evaluator's history window. */
function hasFullBodyTrendAccess(accessWindow: AccessWindow, endDate: string): boolean {
  if (accessWindow.kind === "full") return true;
  const trendStart = dateWindowStartString(endDate, BODY_TREND_HISTORY_DAYS - 1);
  return accessWindow.startDate <= trendStart && accessWindow.endDateExclusive > endDate;
}

export interface LoadInsightsFindingsInput {
  db: Pick<Database, "execute" | "transaction">;
  sensorStore: Pick<ActivitySensorStore, "query">;
  userId: string;
  timezone: string;
  accessWindow: AccessWindow;
  now: Date;
  category?: FindingsCategory;
}

function readingComparison(value: number | null, baseline: number | null, offset: number | null) {
  if (value === null || baseline === null || offset === null) return {};
  return {
    delta: value - baseline,
    markerPosition: 50 + 50 * Math.max(-1, Math.min(1, offset / 3)),
  };
}

function baselineDeviationFinding(
  status: HealthStatusMetric,
  category: "sleep" | "recovery" | "body",
  measuredOn: string | null = null,
): InsightFinding {
  return insightFindingSchema.parse({
    id: `baseline_deviation:${status.metric}`,
    category,
    kind: "baseline_deviation",
    evidence: {
      metric: status.metric,
      observedOn: measuredOn ?? status.provenance?.latestDate ?? null,
      value: status.value,
      baselineMean: status.baseline,
      baselineStddev: status.sampleDeviation,
      deviation: status.deviation,
      ...readingComparison(status.value, status.baseline, status.deviation),
      statusToken: status.statusToken,
      intent: status.intent,
      comparison: status.comparison,
    },
  });
}

function bodyTrendFinding(
  metric: "trend_weight" | "body_fat_percentage",
  trend: BodyTrendEvidence,
  intent: HealthMetricIntent,
): InsightFinding {
  return insightFindingSchema.parse({
    id: `baseline_deviation:${metric}`,
    category: "body",
    kind: "baseline_deviation",
    evidence: {
      metric,
      observedOn: null,
      value: trend.recent.median,
      baselineMean: trend.baseline.median,
      baselineStddev: null,
      deviation: null,
      statusToken: "notable_deviation",
      intent,
      comparison: null,
      trend,
    },
  });
}

/** Movement toward an explicit weight goal is not a deviation worth reporting. */
function goalAlignedWeightChange(intent: HealthMetricIntent, change: number): boolean {
  return (intent === "lower" && change < 0) || (intent === "higher" && change > 0);
}

export async function loadInsightsFindings(
  input: LoadInsightsFindingsInput,
): Promise<InsightsFindingsResponse> {
  const { db, sensorStore, userId, timezone, accessWindow, now, category } = input;
  const endDate = formatDateYmdInTimeZone(now, timezone);
  const fullBaselineAccess = hasFullBaselineAccess(accessWindow, endDate);

  type FindingsTimingField =
    | "sharedInputMs"
    | "sleepChangeMs"
    | "climbingMs"
    | "anomalyMs"
    | "healthStatusMs"
    | "bodyMs"
    | "strengthMs";
  const startedAt = performance.now();
  const timings: Partial<Record<FindingsTimingField, number>> &
    HealthStatusTimings &
    ClimbingTimings = {};
  async function recordTiming<Value>(
    field: FindingsTimingField,
    promise: Promise<Value>,
  ): Promise<Value> {
    const result = await promise;
    timings[field] = Math.round(performance.now() - startedAt);
    return result;
  }

  const wants = (requested: FindingsCategory) => category === undefined || category === requested;
  const wantsSleep = wants("sleep");
  const wantsRecovery = wants("recovery");
  const anomalyCategories: Array<"sleep" | "recovery"> =
    category === undefined
      ? ["sleep", "recovery"]
      : category === "sleep" || category === "recovery"
        ? [category]
        : [];

  // One bounded read serves both consumers, but each gets its own CTE: Health
  // Status keeps the full 90-day fallback while anomaly only sees 35 dates.
  const needsRecoveryReads = wantsRecovery || anomalyCategories.includes("recovery");
  const restingHeartRateRowsPromise = needsRecoveryReads
    ? recordTiming(
        "sharedInputMs",
        fetchRestingHeartRateRows({
          sensorStore,
          userId,
          timezone,
          endDate,
          days: HEALTH_STATUS_RHR_LOOKBACK_DAYS,
        }),
      )
    : undefined;
  const healthStatusRhrCte = async () => {
    const start = performance.now();
    const cte = restingHeartRateValuesCte((await restingHeartRateRowsPromise) ?? []);
    timings.healthStatusInputMs = Math.round(performance.now() - start);
    return cte;
  };
  const anomalyRhrCte = async () =>
    restingHeartRateValuesCte(
      ((await restingHeartRateRowsPromise) ?? []).filter(
        (row) => row.date > dateWindowStartString(endDate, BASELINE_LOOKBACK_DAYS),
      ),
    );

  const jobs: Array<
    [Exclude<FindingsTimingField, "sharedInputMs">, () => Promise<InsightFinding[]>]
  > = [];

  if (wantsSleep) {
    jobs.push([
      "sleepChangeMs",
      async () =>
        (await loadSleepChangeFindings({ sensorStore, userId, timezone, accessWindow, now })).map(
          (finding) => insightFindingSchema.parse(finding),
        ),
    ]);
  }

  if (wants("climbing")) {
    jobs.push(["climbingMs", () => loadClimbingFindings(input, now, endDate, timings)]);
  }

  if (anomalyCategories.length > 0) {
    jobs.push([
      "anomalyMs",
      async () =>
        loadAnomalyFindings({
          db,
          userId,
          timezone,
          sensorStore,
          endDate,
          categories: anomalyCategories,
          fullBaselineAccess,
          restingHeartRateCte: anomalyCategories.includes("recovery")
            ? await anomalyRhrCte()
            : undefined,
        }),
    ]);
  }

  if (wantsSleep || wantsRecovery) {
    jobs.push([
      "healthStatusMs",
      async () =>
        loadHealthStatusFindings(
          {
            db,
            sensorStore,
            userId,
            timezone,
            now,
            accessWindow,
            endDate,
            fullBaselineAccess,
            wantsSleep,
            wantsRecovery,
            restingHeartRateCte: wantsRecovery ? healthStatusRhrCte() : undefined,
          },
          timings,
        ),
    ]);
  }

  if (wants("body")) {
    jobs.push(["bodyMs", () => loadBodyFindings(input, endDate)]);
  }

  if (wants("strength")) {
    jobs.push(["strengthMs", () => loadStrengthFindings(input)]);
  }

  const groups = await Promise.all(jobs.map(([field, job]) => recordTiming(field, job())));
  logger.info("insights.findings.timing", timings);
  return {
    evaluatedAt: now.toISOString(),
    timezone,
    findings: groups.flat(),
  };
}

interface ClimbingTimings {
  climbingVolumeMs?: number;
  climbingAttemptsMs?: number;
  climbingAttemptsCheckoutMs?: number;
  climbingAttemptsHeldMs?: number;
}

async function loadClimbingFindings(
  input: LoadInsightsFindingsInput,
  now: Date,
  endDate: string,
  timings: ClimbingTimings,
): Promise<InsightFinding[]> {
  const repository = new ClimbingVolumeRepository(
    input.db,
    input.userId,
    input.timezone,
    input.accessWindow,
  );
  async function timed<Value>(
    field: keyof ClimbingTimings,
    operation: () => Promise<Value>,
  ): Promise<Value> {
    const startedAt = performance.now();
    const result = await operation();
    timings[field] = Math.round(performance.now() - startedAt);
    return result;
  }
  const attemptsReadTiming: PostgresReadTiming = {
    startedAt: performance.now(),
    postgresReads: [],
  };
  const [volume, attempts] = await Promise.all([
    timed("climbingVolumeMs", () => repository.getIncrease(now)),
    activePostgresReadTiming.run(attemptsReadTiming, () =>
      timed("climbingAttemptsMs", () => repository.getAttemptIncrease(now)),
    ),
  ]);
  const [attemptsRead] = attemptsReadTiming.postgresReads;
  if (attemptsRead?.checkoutMs !== undefined)
    timings.climbingAttemptsCheckoutMs = attemptsRead.checkoutMs;
  if (attemptsRead?.heldMs !== undefined) timings.climbingAttemptsHeldMs = attemptsRead.heldMs;
  const windows = {
    recentWindow: {
      startDate: dateWindowStartString(endDate, climbingVolumeDaysPerWeek - 1),
      endDate,
    },
    baselineWindow: {
      startDate: dateWindowStartString(endDate, climbingVolumeWindowDays - 1),
      endDate: dateWindowStartString(endDate, climbingVolumeDaysPerWeek),
    },
  };
  const findings: InsightFinding[] = [];
  if (volume.status === "increase") {
    findings.push(
      insightFindingSchema.parse({
        id: "climbing_volume",
        category: "climbing",
        kind: "climbing_volume",
        evidence: {
          recentValue: volume.recentMinutes,
          baselineWeeklyAverage: volume.baselineMinutes,
          increasePercent: volume.increasePercent,
          ...windows,
        },
      }),
    );
  }
  if (attempts.status === "increase") {
    findings.push(
      insightFindingSchema.parse({
        id: "climbing_attempts",
        category: "climbing",
        kind: "climbing_attempts",
        evidence: {
          recentValue: attempts.recentAttempts,
          baselineWeeklyAverage: attempts.baselineAttempts,
          increasePercent: attempts.increasePercent,
          ...windows,
        },
      }),
    );
  }
  return findings;
}

interface AnomalyFindingsInput {
  db: Pick<Database, "execute">;
  userId: string;
  timezone: string;
  sensorStore: Pick<ActivitySensorStore, "query">;
  endDate: string;
  categories: readonly ("sleep" | "recovery")[];
  fullBaselineAccess: boolean;
  restingHeartRateCte: ReturnType<typeof restingHeartRateValuesCte> | undefined;
}

async function loadAnomalyFindings(input: AnomalyFindingsInput): Promise<InsightFinding[]> {
  if (!input.fullBaselineAccess) return [];
  const checks = await Promise.all(
    input.categories.map((category) =>
      checkAnomalies(input.db, input.userId, input.timezone, input.endDate, input.sensorStore, {
        metrics: category === "sleep" ? ["sleep_duration"] : ["resting_hr", "hrv"],
        includeRawZScore: true,
        ...(category === "recovery" && input.restingHeartRateCte
          ? { restingHeartRateCte: input.restingHeartRateCte }
          : {}),
      }),
    ),
  );

  return checks
    .flatMap((result) =>
      result.anomalies.map((anomaly) => {
        const metric = ANOMALY_METRIC_KEYS[anomaly.metric];
        if (!metric) {
          throw new Error(`Unrecognized daily anomaly metric: ${anomaly.metric}`);
        }
        const category = anomalyCategory(metric);
        if (!input.categories.includes(category)) return null;
        if (anomaly.rawZScore == null) {
          throw new Error(`Daily anomaly ${metric} is missing its unrounded z-score`);
        }
        return insightFindingSchema.parse({
          id: `daily_anomaly:${metric}`,
          category,
          kind: "daily_anomaly",
          evidence: {
            metric,
            observedOn: anomaly.date,
            value: anomaly.value,
            baselineMean: anomaly.baselineMean,
            baselineStddev: anomaly.baselineStddev,
            zScore: anomaly.rawZScore,
            ...readingComparison(anomaly.value, anomaly.baselineMean, anomaly.rawZScore),
          },
        });
      }),
    )
    .filter((finding): finding is InsightFinding => finding !== null);
}

interface HealthStatusTimings {
  healthStatusInputMs?: number;
  healthStatusBaselineMs?: number;
  healthStatusTrendsMs?: number;
  healthStatusTrendsSourceMs?: number;
  healthStatusTrendsQueryMs?: number;
  healthStatusTrendsPostgresRead?: PostgresPoolRead;
  healthStatusProcessingMs?: number;
}

interface HealthStatusFindingsInput extends LoadInsightsFindingsInput {
  endDate: string;
  fullBaselineAccess: boolean;
  wantsSleep: boolean;
  wantsRecovery: boolean;
  restingHeartRateCte: Promise<ReturnType<typeof restingHeartRateValuesCte>> | undefined;
}

async function loadHealthStatusFindings(
  input: HealthStatusFindingsInput,
  timings: HealthStatusTimings,
): Promise<InsightFinding[]> {
  // Processing status only changes insufficient-data states, which never enter
  // this feed, so evaluators receive null and no status query is issued.
  const baselineStart = performance.now();
  const baselinePromise = input.fullBaselineAccess
    ? new RecoveryBaselineRepository(input.userId, input.sensorStore, input.accessWindow)
        .listRange(
          dateWindowStartString(input.endDate, HEALTH_STATUS_RHR_LOOKBACK_DAYS - 1),
          input.endDate,
        )
        .then((rows) => {
          timings.healthStatusBaselineMs = Math.round(performance.now() - baselineStart);
          return rows;
        })
    : Promise.resolve([]);
  const trendsStart = performance.now();
  const trendsPromise =
    input.wantsRecovery && input.restingHeartRateCte
      ? new DailyMetricsRepository(
          input.db,
          input.userId,
          input.timezone,
          input.sensorStore,
          input.accessWindow,
        )
          .getTrends(90, input.endDate, input.restingHeartRateCte, (sourceMs, queryMs, read) => {
            timings.healthStatusTrendsSourceMs = sourceMs;
            timings.healthStatusTrendsQueryMs = queryMs;
            const postgresRead = projectPostgresPoolRead(read);
            if (postgresRead) timings.healthStatusTrendsPostgresRead = postgresRead;
          })
          .then((result) => {
            timings.healthStatusTrendsMs = Math.round(performance.now() - trendsStart);
            return result;
          })
      : Promise.resolve(null);
  const [baselineRows, trends] = await Promise.all([baselinePromise, trendsPromise]);
  const processingStart = performance.now();
  const baseMetrics = latestRecoveryBaselineMetrics(baselineRows);
  const measuredDates = new Map<HealthMetricKey, string | null>(
    baseMetrics.map((metric) => {
      let measuredOn: string | null = null;
      for (let index = baselineRows.length - 1; index >= 0; index -= 1) {
        const row = baselineRows[index];
        if (
          row?.metrics.some(
            (candidate) => candidate.metric === metric.metric && candidate.value != null,
          )
        ) {
          measuredOn = row.date;
          break;
        }
      }
      return [metric.metric, measuredOn] as const;
    }),
  );
  const notable = new Map<HealthMetricKey, HealthStatusMetric>();

  if (trends) {
    for (const status of buildDailyMetricHealthStatuses(trends, baseMetrics, null, 90)) {
      if (NOTABLE_TOKENS.has(status.statusToken)) notable.set(status.metric, status);
    }
  }

  if (input.wantsSleep) {
    for (const metric of baseMetrics) {
      if (metric.metric !== "sleep_efficiency") continue;
      const status = buildHealthStatusFromBaselineMetric(metric, null);
      if (NOTABLE_TOKENS.has(status.statusToken) && !notable.has(status.metric)) {
        notable.set(status.metric, status);
      }
    }
  }

  const findings = [...notable].flatMap(([metric, status]) => {
    const measuredOn = measuredDates.get(metric) ?? null;
    if (metric === "sleep_efficiency") {
      return input.wantsSleep ? [baselineDeviationFinding(status, "sleep", measuredOn)] : [];
    }
    return input.wantsRecovery ? [baselineDeviationFinding(status, "recovery", measuredOn)] : [];
  });
  timings.healthStatusProcessingMs = Math.round(performance.now() - processingStart);
  return findings;
}

async function loadBodyFindings(
  input: LoadInsightsFindingsInput,
  endDate: string,
): Promise<InsightFinding[]> {
  if (!hasFullBodyTrendAccess(input.accessWindow, endDate)) return [];

  // Read each metric independently: a missing body-fat value must not hide a
  // qualifying weight trend, or the other way around.
  const [goalWeightKg, weightRows, bodyFatRows] = await Promise.all([
    lookupGoalWeightKg(input.db, input.userId),
    fetchBodyWeightRows(
      input.sensorStore,
      input.userId,
      input.timezone,
      endDate,
      BODY_TREND_HISTORY_DAYS,
      { requireBodyFat: false, accessWindow: input.accessWindow },
    ),
    fetchBodyCompRows(
      input.sensorStore,
      input.userId,
      input.timezone,
      endDate,
      BODY_TREND_HISTORY_DAYS,
    ),
  ]);
  const weightTrend = evaluateBodyTrend({
    observations: weightRows.map((row) => ({ date: row.date, value: row.weight_kg })),
    evaluationDate: endDate,
    minimumChange: 1,
  });
  const bodyFatTrend = evaluateBodyTrend({
    // The reader orders canonical observations by recorded_at. The evaluator
    // keeps the first finite body-fat reading on each local date.
    observations: bodyFatRows.flatMap((row) =>
      row.body_fat_pct == null ? [] : [{ date: row.date, value: row.body_fat_pct }],
    ),
    evaluationDate: endDate,
    minimumChange: 1,
  });

  const findings: InsightFinding[] = [];
  if (weightTrend) {
    const intent = resolveWeightGoalIntent({
      goalWeightKg,
      currentWeightKg: weightTrend.recent.median,
      baselineKg: weightTrend.baseline.median,
    });
    if (!goalAlignedWeightChange(intent, weightTrend.change)) {
      findings.push(bodyTrendFinding("trend_weight", weightTrend, intent));
    }
  }
  if (bodyFatTrend) {
    findings.push(bodyTrendFinding("body_fat_percentage", bodyFatTrend, "neutral"));
  }
  return findings;
}

async function loadStrengthFindings(input: LoadInsightsFindingsInput): Promise<InsightFinding[]> {
  const rows = await new StrengthProgressionRepository(
    input.db,
    input.userId,
    input.timezone,
    input.accessWindow,
  ).getStrengthProgression();
  return rows
    .filter((row) => row.status !== null)
    .map((row) => {
      const qualified = qualifiedStrengthRowSchema.parse(row);
      return insightFindingSchema.parse({
        id: `strength_progression:${qualified.identityKey}`,
        category: "strength",
        kind: "strength_progression",
        evidence: qualified,
      });
    });
}
