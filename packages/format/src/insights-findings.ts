import {
  climbingAttemptIncreaseTitle,
  climbingVolumeIncreaseTitle,
  formatClimbingAttemptIncrease,
  formatClimbingVolumeIncrease,
} from "./climbing-volume.ts";
import {
  formatBodyCompositionNumber,
  formatDateShort,
  formatDateYmdInTimeZone,
  formatDurationMinutes,
  formatHour,
  formatHRVMeasurement,
  formatNumber,
  formatSigned,
} from "./format.ts";
import type { UnitConverter } from "./units.ts";

/**
 * Server-independent view of the findings feed. Clients pass the typed
 * `insights.findings` response; these types describe only the fields the
 * shared formatters read, so `@dofek/format` stays independent of the server.
 */
interface FindingWindow {
  startDate: string;
  endDate: string;
  value: number;
  nights: number;
}

interface DateWindow {
  startDate: string;
  endDate: string;
}

interface SleepFindingLike {
  id: string;
  kind: "sleep_duration" | "sleep_onset" | "sleep_wake_time";
  evidence: {
    recent: FindingWindow;
    baseline: FindingWindow;
    changeMinutes: number;
  };
}

interface ClimbingFindingLike {
  id: string;
  kind: "climbing_volume" | "climbing_attempts";
  evidence: {
    recentValue: number;
    baselineWeeklyAverage: number;
    increasePercent: number;
    recentWindow: DateWindow;
    baselineWindow: DateWindow;
  };
}

interface DailyAnomalyFindingLike {
  id: string;
  kind: "daily_anomaly";
  evidence: {
    metric: string;
    observedOn: string | null;
    value: number;
    baselineMean: number;
    baselineStddev: number;
    zScore: number;
  };
}

interface TrendPeriodLike {
  startDate: string;
  endDate: string;
  median: number;
  observationCount: number;
}

interface TrendEvidenceLike {
  recent: TrendPeriodLike;
  baseline: TrendPeriodLike;
  change: number;
}

interface BaselineDeviationFindingLike {
  id: string;
  kind: "baseline_deviation";
  evidence: {
    metric: string;
    observedOn: string | null;
    value: number | null;
    baselineMean: number | null;
    baselineStddev: number | null;
    deviation: number | null;
    statusToken: "notable_deviation" | "far_from_baseline";
    intent: string;
    comparison: unknown;
    trend?: TrendEvidenceLike;
  };
}

interface StrengthFindingLike {
  id: string;
  kind: "strength_progression";
  evidence: {
    identityKey: string;
    exerciseId: string;
    exerciseName: string;
    equipment: string | null;
    status: "ready" | "stagnating";
    evidence: Record<string, unknown>;
    latestEvidenceDate: string;
  };
}

export type InsightFindingLike =
  | SleepFindingLike
  | ClimbingFindingLike
  | DailyAnomalyFindingLike
  | BaselineDeviationFindingLike
  | StrengthFindingLike;

const METRIC_LABELS: Record<string, string> = {
  hrv: "Heart rate variability",
  resting_heart_rate: "Resting heart rate",
  respiratory_rate: "Respiratory rate",
  sleep_duration: "Sleep duration",
  sleep_efficiency: "Sleep efficiency",
  spo2: "Oxygen saturation",
  steps: "Steps",
  skin_temperature: "Skin temperature",
  trend_weight: "Trend weight",
  body_fat_percentage: "Body fat percentage",
};

const METRIC_UNITS: Record<string, string> = {
  hrv: "ms",
  resting_heart_rate: "bpm",
  respiratory_rate: "breaths/min",
  sleep_efficiency: "%",
  spo2: "%",
  body_fat_percentage: "%",
};

function findingMetricLabel(metric: string): string {
  return METRIC_LABELS[metric] ?? metric.replace(/_/g, " ");
}

function strengthHeadline(finding: StrengthFindingLike): string {
  const { exerciseName, equipment } = finding.evidence;
  return equipment ? `${exerciseName} · ${equipment}` : exerciseName;
}

export function formatFindingTitle(finding: InsightFindingLike): string {
  switch (finding.kind) {
    case "sleep_duration":
      return "Sleep duration changed";
    case "sleep_onset":
      return "Sleep onset changed";
    case "sleep_wake_time":
      return "Wake time changed";
    case "climbing_volume":
      return climbingVolumeIncreaseTitle;
    case "climbing_attempts":
      return climbingAttemptIncreaseTitle;
    case "daily_anomaly":
    case "baseline_deviation":
      return `${findingMetricLabel(finding.evidence.metric)} change`;
    case "strength_progression":
      return strengthHeadline(finding);
  }
}

/** Convert unit-bearing metrics, then label displayed observations with their established unit. */
function formatMetricValue(
  metric: string,
  value: number | null,
  units: UnitConverter | undefined,
): string {
  if (value === null) return "unavailable";
  if (units && metric === "trend_weight") return units.formatWeight(value).text;
  if (units && metric === "skin_temperature") return units.formatTemperature(value).text;
  if (metric === "sleep_duration") return formatDurationMinutes(value, { style: "long" });
  const unit = METRIC_UNITS[metric];
  return unit ? `${formatNumber(value)} ${unit}` : formatNumber(value);
}

const overnightMetrics = new Set(["hrv", "resting_heart_rate", "respiratory_rate"]);
const bodyTrendMetrics = new Set(["trend_weight", "body_fat_percentage"]);

function formatPeriodRange(period: TrendPeriodLike, locale?: string): string {
  const options = { locale, timeZone: "UTC" };
  return `${formatDateShort(period.startDate, options)}–${formatDateShort(period.endDate, options)}`;
}

export function formatFindingCard(
  finding: InsightFindingLike,
  units: UnitConverter,
  locale?: string,
  evaluationDate?: string,
) {
  if (finding.kind !== "daily_anomaly" && finding.kind !== "baseline_deviation") return null;
  const { metric, value, baselineMean, observedOn } = finding.evidence;
  if (
    finding.kind === "baseline_deviation" &&
    finding.evidence.trend &&
    bodyTrendMetrics.has(metric)
  ) {
    const { recent, baseline, change } = finding.evidence.trend;
    const weight = metric === "trend_weight";
    const weightUnit = weight
      ? (units.formatWeight(change).parts.find((part) => part.type === "unit")?.value ??
        units.weightLabel)
      : null;
    const formatPeriod = (period: TrendPeriodLike) => ({
      range: formatPeriodRange(period, locale),
      value: weight
        ? units.formatWeight(period.median).text
        : `${formatBodyCompositionNumber(period.median)}%`,
      count: `${period.observationCount} measurements`,
    });
    const recentPeriod = formatPeriod(recent);
    const displayChange = weight
      ? formatSigned(units.convertWeight(change))
      : `${change > 0 && Number.isFinite(change) ? "+" : ""}${formatBodyCompositionNumber(change)}`;
    return {
      value: displayChange,
      unit: weightUnit ?? "percentage points",
      context: `${recentPeriod.value} · ${recentPeriod.range}`,
      direction: change > 0 ? "up" : "down",
      periods: [recentPeriod, formatPeriod(baseline)],
    };
  }
  if (!overnightMetrics.has(metric) || value == null || baselineMean == null) return null;
  const unit = METRIC_UNITS[metric];
  const formatReading = (reading: number) =>
    metric === "hrv"
      ? formatHRVMeasurement(reading).text.replace(/ ms$/, "")
      : formatNumber(reading, Number.isInteger(reading) ? 0 : 1);
  const dateLabel =
    observedOn && observedOn !== evaluationDate
      ? ` · ${formatDateShort(observedOn, { locale, timeZone: "UTC" })}`
      : "";
  const direction =
    finding.kind === "daily_anomaly" ? finding.evidence.zScore : finding.evidence.deviation;
  return {
    value: formatReading(value),
    unit,
    context: `Usually ${formatReading(baselineMean)} ${unit}${dateLabel}`,
    direction: direction == null || direction === 0 ? null : direction > 0 ? "up" : "down",
    periods: null,
  };
}

function formatTrendPeriod(
  period: TrendPeriodLike,
  metric: string,
  units: UnitConverter | undefined,
  locale?: string,
): string {
  const range = formatPeriodRange(period, locale);
  const value =
    metric === "body_fat_percentage"
      ? `${formatBodyCompositionNumber(period.median)} %`
      : formatMetricValue(metric, period.median, units);
  return `${value} across ${range} (${period.observationCount} measurements)`;
}

function formatTrendChange(metric: string, change: number, units?: UnitConverter): string {
  const direction = change >= 0 ? "up" : "down";
  if (metric === "trend_weight" && units) {
    return `${direction} ${units.formatWeight(Math.abs(change)).text}`;
  }
  if (metric === "body_fat_percentage") {
    return `${direction} ${formatBodyCompositionNumber(Math.abs(change))} percentage points`;
  }
  return `${direction} ${formatNumber(Math.abs(change))}`;
}

/** One plain-language evidence line; UTC dates are the server's canonical dates. */
export function formatFindingDetail(
  finding: InsightFindingLike,
  locale?: string,
  units?: UnitConverter,
): string {
  switch (finding.kind) {
    case "sleep_duration": {
      const { recent, baseline, changeMinutes } = finding.evidence;
      return `Typically ${formatDurationMinutes(recent.value, { style: "long" })} across ${recent.nights} nights, versus ${formatDurationMinutes(baseline.value, { style: "long" })} across ${baseline.nights} earlier nights; ${changeMinutes >= 0 ? "up" : "down"} ${formatDurationMinutes(Math.abs(changeMinutes), { style: "long" })}.`;
    }
    case "sleep_onset":
    case "sleep_wake_time": {
      const { recent, baseline, changeMinutes } = finding.evidence;
      return `Over the last 7 days ${formatHour(recent.value / 60, locale)}, versus ${formatHour(baseline.value / 60, locale)} over the preceding 28 days — ${formatDurationMinutes(Math.abs(changeMinutes), { style: "long" })} ${changeMinutes >= 0 ? "later" : "earlier"}.`;
    }
    case "climbing_volume":
      return formatClimbingVolumeIncrease({
        recentMinutes: finding.evidence.recentValue,
        baselineMinutes: finding.evidence.baselineWeeklyAverage,
        increasePercent: finding.evidence.increasePercent,
      });
    case "climbing_attempts":
      return formatClimbingAttemptIncrease({
        recentAttempts: finding.evidence.recentValue,
        baselineAttempts: finding.evidence.baselineWeeklyAverage,
        increasePercent: finding.evidence.increasePercent,
      });
    case "daily_anomaly": {
      const { metric, observedOn, value, baselineMean } = finding.evidence;
      const when = observedOn ? ` on ${observedOn}` : "";
      return `${findingMetricLabel(metric)}: ${formatMetricValue(metric, value, units)}${when}; typical ${formatMetricValue(metric, baselineMean, units)}.`;
    }
    case "baseline_deviation": {
      const { metric, observedOn, value, baselineMean, trend } = finding.evidence;
      if (trend) {
        return `${findingMetricLabel(metric)}: ${formatTrendPeriod(trend.recent, metric, units, locale)} versus ${formatTrendPeriod(trend.baseline, metric, units, locale)}; ${formatTrendChange(metric, trend.change, units)}.`;
      }
      const when = observedOn ? ` on ${observedOn}` : "";
      return `${findingMetricLabel(metric)}: ${formatMetricValue(metric, value, units)}${when}; typical ${formatMetricValue(metric, baselineMean, units)}, outside your usual range.`;
    }
    case "strength_progression":
      return `${finding.evidence.status === "ready" ? "Ready to progress" : "Stagnating"}; latest recorded set ${finding.evidence.latestEvidenceDate}.`;
  }
}

interface FindingGroup<T> {
  key: string;
  title: string;
  findings: T[];
}

/** Preserve server order while placing both signals for one metric in one card. */
export function groupInsightFindings<T extends InsightFindingLike>(
  findings: readonly T[],
): FindingGroup<T>[] {
  const groups = new Map<string, FindingGroup<T>>();
  for (const finding of findings) {
    const metric =
      finding.kind === "daily_anomaly" || finding.kind === "baseline_deviation"
        ? finding.evidence.metric
        : null;
    const key = metric === null ? `finding:${finding.id}` : `metric:${metric}`;
    const existing = groups.get(key);
    if (existing) {
      existing.findings.push(finding);
      continue;
    }
    groups.set(key, {
      key,
      title: metric === null ? formatFindingTitle(finding) : findingMetricLabel(metric),
      findings: [finding],
    });
  }
  return [...groups.values()];
}

export function sectionInsightFindings<T extends InsightFindingLike>(
  groups: FindingGroup<T>[],
  dashboard: boolean,
): Array<{ key: string; title: string | null; groups: FindingGroup<T>[] }> {
  const sections = new Map<
    string,
    { key: string; title: string | null; groups: FindingGroup<T>[] }
  >();
  for (const group of groups) {
    const finding = group.findings[0];
    let title = null;
    if (
      dashboard &&
      (finding?.kind === "daily_anomaly" || finding?.kind === "baseline_deviation")
    ) {
      if (
        finding.kind === "baseline_deviation" &&
        finding.evidence.trend &&
        bodyTrendMetrics.has(finding.evidence.metric)
      )
        title = "Body trends";
      else if (overnightMetrics.has(finding.evidence.metric)) title = "Overnight";
    }
    const key = title ?? group.key;
    const section = sections.get(key);
    if (section) section.groups.push(group);
    else sections.set(key, { key, title, groups: [group] });
  }
  return [...sections.values()];
}

/**
 * Milliseconds until the account's next local date changes, so a findings
 * feed can refresh with the user's timezone rather than the device midnight.
 * Returns false until the timezone is known or if it cannot be interpreted.
 */
export function nextFindingsRefreshMs(
  timezone: string | undefined,
  now: Date = new Date(),
): number | false {
  if (!timezone) return false;
  try {
    const currentDate = formatDateYmdInTimeZone(now, timezone);
    const nowMs = now.getTime();
    let lowerMs = nowMs;
    let upperMs = nowMs + 48 * 60 * 60 * 1000;
    while (upperMs - lowerMs > 1000) {
      const midpointMs = Math.floor((lowerMs + upperMs) / 2);
      if (formatDateYmdInTimeZone(new Date(midpointMs), timezone) === currentDate) {
        lowerMs = midpointMs;
      } else {
        upperMs = midpointMs;
      }
    }
    return Math.max(1000, upperMs - nowMs);
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}
