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
  formatSpO2Measurement,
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
  category: "sleep";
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
    delta?: number;
    markerPosition?: number;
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
    delta?: number;
    markerPosition?: number;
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
  sleep_duration: "min",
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

const overnightMetrics = new Set([
  "hrv",
  "resting_heart_rate",
  "respiratory_rate",
  "sleep_efficiency",
  "spo2",
  "skin_temperature",
  "sleep_duration",
]);
const bodyTrendMetrics = new Set(["trend_weight", "body_fat_percentage"]);

function formatPeriodRange(period: DateWindow, locale?: string): string {
  const options = { locale, timeZone: "UTC" };
  return `${formatDateShort(period.startDate, options)}–${formatDateShort(period.endDate, options)}`;
}

export function formatFindingCard(
  finding: InsightFindingLike,
  units: UnitConverter,
  locale?: string,
  evaluationDate?: string,
) {
  if (
    finding.kind === "sleep_onset" ||
    finding.kind === "sleep_wake_time" ||
    finding.kind === "sleep_duration"
  ) {
    const { changeMinutes, recent, baseline } = finding.evidence;
    const duration = finding.kind === "sleep_duration";
    const period = (window: FindingWindow) => ({
      range: formatPeriodRange(window, locale),
      value: duration ? formatDurationMinutes(window.value) : formatHour(window.value / 60, locale),
      count: `${window.nights} nights`,
    });
    const current = period(recent);
    const previous = period(baseline);
    const change = duration
      ? changeMinutes > 0
        ? "longer"
        : "shorter"
      : changeMinutes > 0
        ? "later"
        : "earlier";
    return {
      value: formatNumber(Math.abs(changeMinutes), 0),
      unit: `min ${change}`,
      context: `${previous.value} → ${current.value}`,
      periods: [current, previous],
      direction: null,
    };
  }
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
  const temperature = metric === "skin_temperature";
  const unit = temperature ? units.temperatureLabel : METRIC_UNITS[metric];
  const reading = (amount: number) => {
    if (temperature) return formatNumber(units.convertTemperature(amount));
    if (metric === "hrv") return formatHRVMeasurement(amount).text.replace(/ ms$/, "");
    if (metric === "spo2") return formatSpO2Measurement(amount).text.replace(/%$/, "");
    return formatNumber(amount, Number.isInteger(amount) ? 0 : 1);
  };
  const dateLabel =
    observedOn && observedOn !== evaluationDate
      ? ` · ${formatDateShort(observedOn, { locale, timeZone: "UTC" })}`
      : "";
  const offset =
    finding.kind === "daily_anomaly" ? finding.evidence.zScore : finding.evidence.deviation;
  const { delta } = finding.evidence;
  const difference = delta == null ? null : Math.abs(delta);
  return {
    value: reading(value),
    unit,
    context: `Typical ${reading(baselineMean)}${temperature || unit === "%" ? "" : " "}${unit}${dateLabel}`,
    direction: offset == null || offset === 0 ? null : offset > 0 ? "up" : "down",
    position: finding.evidence.markerPosition ?? null,
    delta:
      difference == null
        ? undefined
        : {
            value: temperature
              ? units.formatTemperatureDelta(difference).text
              : formatNumber(difference, Number.isInteger(difference) ? 0 : 1),
            unit: temperature ? null : unit === "%" ? "pts" : unit,
            direction: delta == null || delta === 0 ? null : delta > 0 ? "up" : "down",
          },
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

// Use the same small line icons on the web and native cards.
const heart = {
  tone: "danger",
  path: "M20 5a5 5 0 0 0-8 1 5 5 0 0 0-8 8l8 7 8-7a6 6 0 0 0 0-9ZM3 12h5l2-3 3 6 2-3h6",
} as const;
const moon = {
  tone: "purple",
  path: "M21 13A9 9 0 0 1 11 3 9 9 0 1 0 21 13ZM17 3v4m-2-2h4",
} as const;
const scale = {
  tone: "accent",
  path: "M6 3h12q3 0 3 3v12q0 3-3 3H6q-3 0-3-3V6q0-3 3-3ZM7 9q5-4 10 0m-5 3 2-4",
} as const;
function findingIcon(metric: string) {
  switch (metric) {
    case "hrv":
    case "resting_heart_rate":
      return heart;
    case "skin_temperature":
      return {
        tone: "orange",
        path: "M15 13.5V5a3 3 0 0 0-6 0v8.5a5 5 0 1 0 6 0ZM12 9v8",
      } as const;
    case "spo2":
    case "respiratory_rate":
      return {
        tone: "blue",
        path: "M12 2C9 7 5 11 5 15a7 7 0 0 0 14 0c0-4-4-8-7-13ZM9 15a3 3 0 0 0 3 3",
      } as const;
    case "trend_weight":
    case "body_fat_percentage":
      return scale;
    default:
      return moon;
  }
}

/** One primary reading and its own baseline, with all methods kept in the disclosure. */
export function dashboardFindingCard(
  group: FindingGroup<InsightFindingLike>,
  units: UnitConverter,
  locale?: string,
  evaluationDate?: string,
) {
  const primary =
    group.findings.find(
      (item) =>
        item.kind === "baseline_deviation" &&
        item.evidence.value != null &&
        item.evidence.baselineMean != null,
    ) ??
    group.findings.find((item) => item.kind === "daily_anomaly") ??
    group.findings[0];
  if (!primary) return null;
  const card = formatFindingCard(primary, units, locale, evaluationDate);
  if (!card) return null;
  const metric =
    primary.kind === "daily_anomaly" || primary.kind === "baseline_deviation"
      ? primary.evidence.metric
      : primary.kind;
  const title =
    primary.kind === "sleep_onset"
      ? "Sleep onset"
      : primary.kind === "sleep_wake_time"
        ? "Wake time"
        : primary.kind === "sleep_duration"
          ? "Sleep duration"
          : group.title;
  const multiple = group.findings.length > 1;
  const action = card.periods
    ? "View comparison"
    : multiple
      ? `${group.findings.length} comparisons`
      : "View details";
  const evidence =
    card.periods ??
    group.findings.map((item) => {
      const reading =
        item === primary ? card : formatFindingCard(item, units, locale, evaluationDate);
      return {
        range: item.kind === "daily_anomaly" ? "Daily check" : "Health status",
        value: reading
          ? `${reading.value}${reading.unit === "%" || reading.unit?.startsWith("°") ? "" : " "}${reading.unit} · ${reading.context}`
          : formatFindingDetail(item, locale, units),
        count: item.kind === "baseline_deviation" ? "Outside your usual range" : null,
      };
    });
  return {
    ...card,
    icon: findingIcon(metric),
    changeLabel: card.delta
      ? `${card.delta.value}${card.delta.unit === "pts" ? " percentage points" : card.delta.unit ? ` ${card.delta.unit}` : ""} ${card.delta.direction === "up" ? "above" : card.delta.direction === "down" ? "below" : "at"} typical`
      : undefined,
    title,
    evidence,
    action,
    label: `${multiple ? "View comparisons" : action} for ${title}`,
  };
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
      (finding?.kind === "sleep_duration" ||
        finding?.kind === "sleep_onset" ||
        finding?.kind === "sleep_wake_time")
    )
      title = "Recent changes";
    if (
      dashboard &&
      (finding?.kind === "daily_anomaly" || finding?.kind === "baseline_deviation")
    ) {
      if (
        finding.kind === "baseline_deviation" &&
        finding.evidence.trend &&
        bodyTrendMetrics.has(finding.evidence.metric)
      )
        title = "Recent changes";
      else if (overnightMetrics.has(finding.evidence.metric)) title = "Overnight";
    }
    const key = title ?? group.key;
    const section = sections.get(key);
    if (section) section.groups.push(group);
    else sections.set(key, { key, title, groups: [group] });
  }
  const order = (key: string) => (key === "Overnight" ? 0 : key === "Recent changes" ? 1 : 2);
  return [...sections.values()].sort((left, right) => order(left.key) - order(right.key));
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
