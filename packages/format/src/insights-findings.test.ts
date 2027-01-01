import { assert, describe, expect, it } from "vitest";
import { formatClimbingAttemptIncrease, formatClimbingVolumeIncrease } from "./climbing-volume.ts";
import {
  bodyTrendFinding,
  climbingVolumeFinding,
  dashboardFindingsFixture,
  hrvAnomalyFinding,
  hrvDeviationFinding,
  mixedDashboard,
  sleepDurationFinding,
  sleepOnsetFinding,
  strengthFinding,
} from "./insights-findings.fixtures.ts";
import {
  dashboardFindingCard,
  formatFindingCard,
  formatFindingDetail,
  formatFindingTitle,
  groupInsightFindings,
  type InsightFindingLike,
  nextFindingsRefreshMs,
  sectionInsightFindings,
} from "./insights-findings.ts";
import { UnitConverter } from "./units.ts";

const respiratoryRateFinding = {
  id: "baseline_deviation:respiratory_rate",
  kind: "baseline_deviation",
  evidence: {
    metric: "respiratory_rate",
    observedOn: "2026-04-18",
    value: 14.6,
    baselineMean: 13.2,
    baselineStddev: 2,
    deviation: 1.8,
    statusToken: "notable_deviation",
    intent: "neutral",
    comparison: null,
  },
} satisfies InsightFindingLike;

const metricUnits = new UnitConverter("metric");
const imperialUnits = new UnitConverter("imperial");

describe("insights findings formatting", () => {
  it("formats an overnight reading and its earlier observation date", () => {
    assert(hrvAnomalyFinding.kind === "daily_anomaly");
    const finding = {
      ...hrvAnomalyFinding,
      evidence: { ...hrvAnomalyFinding.evidence, value: 42.4, baselineMean: 59.8 },
    };
    expect(formatFindingCard(finding, metricUnits, "en-US", "2026-04-19")).toMatchObject({
      value: "42",
      unit: "ms",
      context: "Typical 60 ms · Apr 18",
      direction: "down",
      periods: null,
    });
  });

  it("includes delta only when server provides it for daily anomaly", () => {
    assert(hrvAnomalyFinding.kind === "daily_anomaly");
    const finding = {
      ...hrvAnomalyFinding,
      evidence: {
        ...hrvAnomalyFinding.evidence,
        value: 42.4,
        baselineMean: 59.8,
        zScore: -2.9,
      },
    };
    const card = formatFindingCard(finding, metricUnits, "en-US", "2026-04-19");
    expect(card).not.toBeNull();
    if (card) {
      expect(card.delta).toBeUndefined();
    }
  });

  it("includes delta only when server provides it for baseline deviation", () => {
    const deviation = {
      ...respiratoryRateFinding,
      evidence: {
        ...respiratoryRateFinding.evidence,
        value: 14.6,
        baselineMean: 13.2,
        deviation: 1.4,
      },
    };
    const card = formatFindingCard(deviation, metricUnits, "en-US");
    expect(card).not.toBeNull();
    if (card) {
      expect(card.delta).toBeUndefined();
    }
  });

  it("formats server-provided delta for daily anomaly", () => {
    assert(hrvAnomalyFinding.kind === "daily_anomaly");
    const finding = {
      ...hrvAnomalyFinding,
      evidence: {
        ...hrvAnomalyFinding.evidence,
        value: 42.4,
        baselineMean: 59.8,
        zScore: -2.9,
        delta: -17.4,
      },
    };
    const card = formatFindingCard(finding, metricUnits, "en-US", "2026-04-19");
    expect(card).not.toBeNull();
    if (card) {
      expect(card.value).toBe("42");
      expect(card.context).toBe("Typical 60 ms · Apr 18");
      expect(card.delta).toEqual({ value: "17.4", unit: "ms", direction: "down" });
    }
  });

  it("formats server-provided delta for baseline deviation", () => {
    const deviation = {
      ...respiratoryRateFinding,
      evidence: {
        ...respiratoryRateFinding.evidence,
        value: 14.6,
        baselineMean: 13.2,
        deviation: 1.4,
        delta: 1.4,
      },
    };
    const card = formatFindingCard(deviation, metricUnits, "en-US");
    expect(card).not.toBeNull();
    if (card) {
      expect(card.delta).toEqual({ value: "1.4", unit: "breaths/min", direction: "up" });
    }
  });

  it("formats the signed change and both trend periods in the preferred units", () => {
    expect(
      formatFindingCard(bodyTrendFinding, new UnitConverter("imperial"), "en-US"),
    ).toMatchObject({
      value: "+8.8",
      unit: "lb",
      direction: "up",
      context: "185.2 lb · Nov 16–Nov 29",
      periods: [
        { range: "Nov 16–Nov 29", value: "185.2 lb", count: "7 measurements" },
        { range: "Sep 21–Nov 15", value: "176.4 lb", count: "28 measurements" },
      ],
    });
  });

  it("titles each kind with plain language and keeps the existing climbing titles", () => {
    expect(formatFindingTitle(sleepDurationFinding)).toBe("Sleep duration changed");
    expect(formatFindingTitle(sleepOnsetFinding)).toBe("Sleep onset changed");
    expect(formatFindingTitle(climbingVolumeFinding)).toBe("Climbing volume increased");
    expect(formatFindingTitle(hrvAnomalyFinding)).toBe("Heart rate variability change");
    expect(formatFindingTitle(strengthFinding)).toBe("Bench press · Barbell");
  });

  it("describes sleep onset against the 7-day and preceding 28-day windows", () => {
    const detail = formatFindingDetail(sleepOnsetFinding, "en-US");
    expect(detail).toContain("Over the last 7 days 11:30 PM");
    expect(detail).toContain("11:00 PM over the preceding 28 days");
    expect(detail).toContain("30 minutes later");
    expect(formatFindingDetail(sleepDurationFinding, "en-US")).toContain("8 hours");
  });

  it("labels observation units and omits the date clause when it is absent", () => {
    if (hrvAnomalyFinding.kind !== "daily_anomaly") {
      throw new Error("Expected a daily anomaly fixture");
    }
    const detail = formatFindingDetail(hrvAnomalyFinding, "en-US");
    expect(detail).toContain("42.0 ms on 2026-04-18");
    expect(detail).toContain("typical 60.0 ms");
    const withoutDate: InsightFindingLike = {
      ...hrvAnomalyFinding,
      evidence: { ...hrvAnomalyFinding.evidence, observedOn: null },
    };
    expect(formatFindingDetail(withoutDate, "en-US")).not.toContain("the latest day");
    expect(formatFindingDetail(withoutDate, "en-US")).toContain("42.0 ms; typical 60.0 ms");
  });

  it("reuses the existing climbing evidence formatters", () => {
    expect(formatFindingDetail(climbingVolumeFinding, "en-US")).toBe(
      formatClimbingVolumeIncrease({
        recentMinutes: 300,
        baselineMinutes: 210,
        increasePercent: 42.86,
      }),
    );
    const attempts: InsightFindingLike = {
      id: "climbing_attempts",
      kind: "climbing_attempts",
      evidence: {
        recentValue: 300,
        baselineWeeklyAverage: 210,
        increasePercent: 42.86,
        recentWindow: { startDate: "2026-04-12", endDate: "2026-04-18" },
        baselineWindow: { startDate: "2026-02-15", endDate: "2026-04-11" },
      },
    };
    expect(formatFindingDetail(attempts, "en-US")).toBe(
      formatClimbingAttemptIncrease({
        recentAttempts: 300,
        baselineAttempts: 210,
        increasePercent: 42.86,
      }),
    );
  });

  it("describes body trend evidence with dated periods and unit-aware change", () => {
    const metric = formatFindingDetail(bodyTrendFinding, "en-US", new UnitConverter("metric"));
    expect(metric).toContain("84.0 kg across Nov 16–Nov 29");
    expect(metric).toContain("80.0 kg across Sep 21–Nov 15");
    expect(metric).toContain("up 4.0 kg");

    const imperial = new UnitConverter("imperial");
    expect(formatFindingDetail(bodyTrendFinding, "en-US", imperial)).toContain("up 8.8 lb");

    const british = formatFindingDetail(bodyTrendFinding, "en-GB", new UnitConverter("metric"));
    expect(british).toContain("16 Nov–29 Nov");

    const bodyFat: InsightFindingLike = {
      id: "baseline_deviation:body_fat_percentage",
      kind: "baseline_deviation",
      evidence: {
        metric: "body_fat_percentage",
        observedOn: null,
        value: 24,
        baselineMean: 20,
        baselineStddev: null,
        deviation: null,
        statusToken: "notable_deviation",
        intent: "neutral",
        comparison: null,
        trend: {
          recent: {
            startDate: "2026-11-16",
            endDate: "2026-11-29",
            median: 24,
            observationCount: 7,
          },
          baseline: {
            startDate: "2026-09-21",
            endDate: "2026-11-15",
            median: 20,
            observationCount: 28,
          },
          change: 4,
        },
      },
    };
    expect(formatFindingDetail(bodyFat, "en-US", imperial)).toContain("up 4.0 percentage points");
    expect(formatFindingTitle(bodyFat)).toBe("Body fat percentage change");
  });

  it("keeps the single-reading wording when trend evidence is absent", () => {
    expect(formatFindingDetail(hrvDeviationFinding, "en-US")).toContain("outside your usual range");
  });

  it("groups anomaly and health status findings by metric while keeping both", () => {
    const groups = groupInsightFindings([
      sleepDurationFinding,
      hrvAnomalyFinding,
      hrvDeviationFinding,
      climbingVolumeFinding,
    ]);
    expect(groups.map((group) => group.key)).toEqual([
      "finding:sleep_duration",
      "metric:hrv",
      "finding:climbing_volume",
    ]);
    expect(groups[1]?.title).toBe("Heart rate variability");
    expect(groups[1]?.findings.map((finding) => finding.kind)).toEqual([
      "daily_anomaly",
      "baseline_deviation",
    ]);
    expect(groups[1]?.findings.map((finding) => formatFindingTitle(finding))).toEqual([
      "Heart rate variability change",
      "Heart rate variability change",
    ]);
    expect(groups[1]?.findings.map((finding) => formatFindingDetail(finding, "en-US"))).toEqual([
      expect.stringContaining("42"),
      expect.stringContaining("outside"),
    ]);
  });

  it("converts unit-bearing metric evidence when a converter is supplied", () => {
    const imperial = new UnitConverter("imperial");
    const weight: InsightFindingLike = {
      id: "daily_anomaly:trend_weight",
      kind: "daily_anomaly",
      evidence: {
        metric: "trend_weight",
        observedOn: "2026-04-18",
        value: 80,
        baselineMean: 82,
        baselineStddev: 2,
        zScore: -1,
      },
    };
    expect(formatFindingDetail(weight, "en-US", imperial)).toContain("176.4 lb");
    expect(formatFindingDetail(weight, "en-US", imperial)).toContain("typical 180.8 lb");
    expect(formatFindingDetail(weight, "en-US")).toContain("80.0");

    const temperature: InsightFindingLike = {
      id: "baseline_deviation:skin_temperature",
      kind: "baseline_deviation",
      evidence: {
        metric: "skin_temperature",
        observedOn: "2026-04-18",
        value: 36.5,
        baselineMean: 36,
        baselineStddev: 0.5,
        deviation: 0.5,
        statusToken: "notable_deviation",
        intent: "neutral",
        comparison: null,
      },
    };
    expect(formatFindingDetail(temperature, "en-US", imperial)).toContain("97.7°F");
    expect(formatFindingDetail(temperature, "en-US", imperial)).toContain("96.8°F");
  });

  it("puts overnight before recent changes, preserving the order inside each section", () => {
    const [, restingHeartRate, weight, bodyFat] = dashboardFindingsFixture.findings;
    const groups = groupInsightFindings<InsightFindingLike>([
      sleepDurationFinding,
      respiratoryRateFinding,
      weight,
      climbingVolumeFinding,
      restingHeartRate,
      bodyFat,
    ]);
    expect(
      sectionInsightFindings(groups, true).map(({ key, title, groups }) => [
        key,
        title,
        groups.map((group) => group.title),
      ]),
    ).toEqual([
      ["Overnight", "Overnight", ["Respiratory rate", "Resting heart rate"]],
      [
        "Recent changes",
        "Recent changes",
        ["Sleep duration changed", "Trend weight", "Body fat percentage"],
      ],
      ["finding:climbing_volume", null, ["Climbing volume increased"]],
    ]);
    expect(sectionInsightFindings(groups, false)).toEqual(
      groups.map((group) => ({ key: group.key, title: null, groups: [group] })),
    );
  });

  it("uses percentage points for the change and percent for each dated body-fat period", () => {
    const bodyFat = dashboardFindingsFixture.findings[3];
    expect(formatFindingCard(bodyFat, metricUnits, "en-GB")).toEqual({
      value: "+1.2",
      unit: "percentage points",
      context: "18.4% · 16 Nov–29 Nov",
      direction: "up",
      periods: [
        { range: "16 Nov–29 Nov", value: "18.4%", count: "8 measurements" },
        { range: "21 Sept–15 Nov", value: "17.2%", count: "25 measurements" },
      ],
    });
    expect(formatFindingDetail(bodyFat, "en-US", metricUnits)).toContain(
      "up 1.2 percentage points",
    );
  });

  it("shows declining weight and formats unsigned comparison values", () => {
    const base = bodyTrendFinding.evidence.trend;
    const fallingWeight = {
      ...bodyTrendFinding,
      evidence: {
        ...bodyTrendFinding.evidence,
        value: 78,
        trend: { ...base, recent: { ...base.recent, median: 78 }, change: -2 },
      },
    };
    expect(formatFindingCard(fallingWeight, metricUnits, "en-US")).toMatchObject({
      value: "-2.0",
      unit: "kg",
      direction: "down",
      periods: [{ value: "78.0 kg" }, { value: "80.0 kg" }],
    });
    expect(formatFindingDetail(fallingWeight, "en-US")).toContain("down 2.0");
  });

  it("keeps fractional values and a rising direction on the current overnight date", () => {
    expect(formatFindingCard(respiratoryRateFinding, metricUnits, "en-US", "2026-04-18")).toEqual({
      value: "14.6",
      unit: "breaths/min",
      context: "Typical 13.2 breaths/min",
      direction: "up",
      delta: undefined,
      position: null,
      periods: null,
    });
  });

  it("formats spo2 with the same rounding as formatSpO2Measurement and carries server marker position", () => {
    const spo2 = mixedDashboard.findings.find(
      (f) => "metric" in f.evidence && f.evidence.metric === "spo2",
    );
    assert(spo2);
    const card = formatFindingCard(spo2, metricUnits, "en-US", "2026-11-29");
    assert(card);
    expect(card.value).toBe("95");
    expect(card.context).toBe("Typical 96%");
    expect(card.delta).toEqual({ value: "1.5", unit: "pts", direction: "down" });
    expect(card.position).toBe(25);
  });

  it.each([0, null])(
    "omits the arrow for deviation %s and leaves an unknown date unlabeled",
    (deviation) => {
      const finding = {
        ...respiratoryRateFinding,
        evidence: { ...respiratoryRateFinding.evidence, observedOn: null, deviation },
      };
      expect(formatFindingCard(finding, metricUnits, "en-US")).toMatchObject({
        context: "Typical 13.2 breaths/min",
        direction: null,
      });
    },
  );

  it.each(["value", "baselineMean"])("falls back when %s is missing", (missing) => {
    const finding = {
      ...respiratoryRateFinding,
      evidence: { ...respiratoryRateFinding.evidence, [missing]: null },
    };
    expect(formatFindingCard(finding, metricUnits)).toBeNull();
  });

  it("supports sleep changes and leaves legacy body readings to the detail formatter", () => {
    const legacyWeight = {
      ...bodyTrendFinding,
      evidence: { ...bodyTrendFinding.evidence, trend: undefined },
    };
    expect(formatFindingCard(sleepDurationFinding, metricUnits)).toMatchObject({
      value: "60",
      unit: "min longer",
    });
    expect(formatFindingCard(legacyWeight, metricUnits)).toBeNull();
    expect(formatFindingDetail(legacyWeight, "en-US", metricUnits)).toBe(
      "Trend weight: 84.0 kg; typical 80.0 kg, outside your usual range.",
    );
  });

  // --- New tests for mixedDashboard and dashboardFindingCard ---
  it("groups HRV daily anomaly and health status with exact evidence rows and rail position", () => {
    const groups = groupInsightFindings(mixedDashboard.findings);
    const hrvGroup = groups.find((g) => g.key === "metric:hrv");
    assert(hrvGroup);
    expect(hrvGroup.findings.map((f) => f.kind)).toEqual(["daily_anomaly", "baseline_deviation"]);
    expect(hrvGroup.findings.map((f) => f.id)).toEqual([
      "daily_anomaly:hrv",
      "baseline_deviation:hrv",
    ]);

    const evaluationDate = mixedDashboard.evaluation.evaluatedAt
      ? mixedDashboard.evaluation.evaluatedAt.slice(0, 10)
      : "2026-11-29";
    const card = dashboardFindingCard(hrvGroup, imperialUnits, "en-US", evaluationDate);
    assert(card);
    // Primary is baseline_deviation (Health status)
    expect(card.title).toBe("Heart rate variability");
    expect(card.icon.tone).toBe("danger");
    // 2 findings, no periods on primary -> action = "2 comparisons"
    expect(card.action).toBe("2 comparisons");
    expect(card.label).toBe("View comparisons for Heart rate variability");
    // primary delta is -20 (from baseline_deviation overnight delta param)
    expect(card.changeLabel).toBe("20 ms below typical");
    // primary deviation = -2, offset = -2, position = 50 + 50 * (-2/3) = 16.67
    expect(card.position).toBeCloseTo(16.67, 1);
    // Exact BOTH evidence rows
    expect(card.evidence).toHaveLength(2);
    // Daily check (first finding: daily_anomaly)
    expect(card.evidence[0]).toMatchObject({
      range: "Daily check",
      value: expect.stringContaining("48 ms · Typical 63 ms"),
      count: null,
    });
    // Health status (second finding: baseline_deviation)
    expect(card.evidence[1]).toMatchObject({
      range: "Health status",
      value: expect.stringContaining("48 ms · Typical 68 ms"),
      count: "Outside your usual range",
    });
  });

  it("renders exact temperature delta in both imperial and metric with correct sign and unit", () => {
    const tempFinding = mixedDashboard.findings.find(
      (f) => "metric" in f.evidence && f.evidence.metric === "skin_temperature",
    );
    assert(tempFinding);
    const evaluationDate = "2026-11-29";

    // Metric: value 36.5°C, baselineMean 35.5°C, delta = 1
    const metricCard = formatFindingCard(tempFinding, metricUnits, "en-US", evaluationDate);
    assert(metricCard);
    expect(metricCard.value).toBe("36.5");
    expect(metricCard.unit).toBe("°C");
    expect(metricCard.direction).toBe("up");
    // formatTemperatureDelta(1) returns "1.0°C" with unit null
    expect(metricCard.delta).toEqual({ value: "1.0°C", unit: null, direction: "up" });
    // deviation = 2.5, offset = 2.5, position = 50 + 50 * (2.5/3) = 91.67
    expect(metricCard.position).toBeCloseTo(91.67, 1);

    // Imperial: value 97.7°F, delta = 1°C = 1.8°F
    const imperialCard = formatFindingCard(tempFinding, imperialUnits, "en-US", evaluationDate);
    assert(imperialCard);
    expect(imperialCard.value).toBe("97.7");
    expect(imperialCard.unit).toBe("°F");
    expect(imperialCard.direction).toBe("up");
    expect(imperialCard.delta).toEqual({ value: "1.8°F", unit: null, direction: "up" });
  });

  it("formats trend weight with signed change and two dated periods", () => {
    const trendWeight = mixedDashboard.findings.find(
      (f) => "metric" in f.evidence && f.evidence.metric === "trend_weight",
    );
    assert(trendWeight);
    const evaluationDate = "2026-11-29";

    const metricCard = formatFindingCard(trendWeight, metricUnits, "en-US", evaluationDate);
    assert(metricCard);
    expect(metricCard.value).toBe("+4.0");
    expect(metricCard.unit).toBe("kg");
    expect(metricCard.direction).toBe("up");
    expect(metricCard.periods).toEqual([
      { range: "Nov 16–Nov 29", value: "84.0 kg", count: "7 measurements" },
      { range: "Sep 21–Nov 15", value: "80.0 kg", count: "28 measurements" },
    ]);
    // For trend_weight, card.delta is undefined (no delta in trend path)
    expect(metricCard.delta).toBeUndefined();

    const imperialCard = formatFindingCard(trendWeight, imperialUnits, "en-US", evaluationDate);
    assert(imperialCard);
    expect(imperialCard.value).toBe("+8.8");
    expect(imperialCard.unit).toBe("lb");
    expect(imperialCard.direction).toBe("up");
    expect(imperialCard.periods).toEqual([
      { range: "Nov 16–Nov 29", value: "185.2 lb", count: "7 measurements" },
      { range: "Sep 21–Nov 15", value: "176.4 lb", count: "28 measurements" },
    ]);
  });

  it("formats sleep onset crossing midnight as 30 minutes later", () => {
    const sleepOnset = mixedDashboard.findings.find((f) => f.kind === "sleep_onset");
    assert(sleepOnset);
    const card = formatFindingCard(sleepOnset, metricUnits, "en-US", "2026-11-29");
    assert(card);
    expect(card.value).toBe("30");
    expect(card.unit).toBe("min later");
    expect(card.context).toContain("11:45 PM → 12:15 AM");
    expect(card.direction).toBeNull();
  });

  it("formats wake earlier and duration shorter for negative changes", () => {
    const wakeEarlier: InsightFindingLike = {
      id: "sleep_wake_time",
      category: "sleep",
      kind: "sleep_wake_time",
      evidence: {
        recent: { startDate: "2026-11-23", endDate: "2026-11-29", value: 390, nights: 7 },
        baseline: { startDate: "2026-10-26", endDate: "2026-11-22", value: 420, nights: 26 },
        changeMinutes: -30,
      },
    };
    const wakeCard = formatFindingCard(wakeEarlier, metricUnits, "en-US");
    assert(wakeCard);
    expect(wakeCard.value).toBe("30");
    expect(wakeCard.unit).toBe("min earlier");
    expect(wakeCard.context).toContain("7:00 AM → 6:30 AM");

    const durationShorter: InsightFindingLike = {
      id: "sleep_duration",
      category: "sleep",
      kind: "sleep_duration",
      evidence: {
        recent: { startDate: "2026-11-23", endDate: "2026-11-29", value: 420, nights: 7 },
        baseline: { startDate: "2026-10-26", endDate: "2026-11-22", value: 480, nights: 26 },
        changeMinutes: -60,
      },
    };
    const durationCard = formatFindingCard(durationShorter, metricUnits, "en-US");
    assert(durationCard);
    expect(durationCard.value).toBe("60");
    expect(durationCard.unit).toBe("min shorter");
  });

  it("formats body fat percentage with percentage points for change and percent for periods", () => {
    const bodyFat = dashboardFindingsFixture.findings[3];
    const card = formatFindingCard(bodyFat, metricUnits, "en-US");
    assert(card);
    expect(card.value).toBe("+1.2");
    expect(card.unit).toBe("percentage points");
    expect(card.direction).toBe("up");
    expect(card.periods).toEqual([
      { range: "Nov 16–Nov 29", value: "18.4%", count: "8 measurements" },
      { range: "Sep 21–Nov 15", value: "17.2%", count: "25 measurements" },
    ]);
  });

  it("handles single anomaly with older observation date correctly", () => {
    const olderAnomaly: InsightFindingLike = {
      id: "daily_anomaly:hrv:2026-11-27",
      kind: "daily_anomaly",
      evidence: {
        metric: "hrv",
        observedOn: "2026-11-27",
        value: 48,
        baselineMean: 63,
        baselineStddev: 6,
        zScore: -2.5,
        delta: -15,
      },
    };
    const card = formatFindingCard(olderAnomaly, metricUnits, "en-US", "2026-11-29");
    assert(card);
    expect(card.context).toContain("Nov 27");
    expect(card.value).toBe("48");
    expect(card.unit).toBe("ms");
    expect(card.direction).toBe("down");
    expect(card.delta).toEqual({ value: "15", unit: "ms", direction: "down" });
  });

  it("handles missing deviation, zero deviation, and null deviation position", () => {
    // Missing deviation
    const missingDev = {
      ...respiratoryRateFinding,
      evidence: { ...respiratoryRateFinding.evidence, deviation: null },
    };
    let card = formatFindingCard(missingDev, metricUnits, "en-US");
    assert(card);
    expect(card.direction).toBeNull();
    expect(card.position).toBeNull();

    // Zero deviation
    const zeroDev = {
      ...respiratoryRateFinding,
      evidence: { ...respiratoryRateFinding.evidence, deviation: 0 },
    };
    card = formatFindingCard(zeroDev, metricUnits, "en-US");
    assert(card);
    expect(card.direction).toBeNull();
    expect(card.position).toBeNull();

    // Null value/baseline -> null card
    const nullValue = {
      ...respiratoryRateFinding,
      evidence: { ...respiratoryRateFinding.evidence, value: null },
    };
    expect(formatFindingCard(nullValue, metricUnits)).toBeNull();
  });

  it("uses a valid daily anomaly when baseline deviation is missing baseline fields but keeps both evidence rows", () => {
    const findings = [
      {
        id: "daily_anomaly:respiratory_rate:2026-11-29",
        kind: "daily_anomaly" as const,
        evidence: {
          metric: "respiratory_rate",
          observedOn: "2026-11-29",
          value: 14.6,
          baselineMean: 13.2,
          baselineStddev: 2,
          zScore: 0.7,
          delta: 1.4,
          markerPosition: 61.666666666666664,
        },
      },
      {
        id: "baseline_deviation:respiratory_rate",
        kind: "baseline_deviation" as const,
        evidence: {
          metric: "respiratory_rate",
          observedOn: "2026-11-29",
          value: 14.6,
          baselineMean: null,
          baselineStddev: null,
          deviation: 1.8,
          statusToken: "notable_deviation" as const,
          intent: "neutral",
          comparison: null,
        },
      },
    ];
    const groups = groupInsightFindings(findings);
    expect(groups).toHaveLength(1);
    const group = groups[0];
    assert(group);
    const card = dashboardFindingCard(group, metricUnits, "en-US", "2026-11-29");
    assert(card);
    expect(card.position).toBeCloseTo(61.67, 1);
    expect(card.evidence).toHaveLength(2);
    expect(card.evidence[0]).toMatchObject({ range: "Daily check" });
    expect(card.evidence[1]).toMatchObject({ range: "Health status" });
  });

  it("uses supplied marker position and omits it when absent", () => {
    const withMarker = {
      ...respiratoryRateFinding,
      evidence: { ...respiratoryRateFinding.evidence, markerPosition: 100 },
    };
    expect(formatFindingCard(withMarker, metricUnits, "en-US")?.position).toBe(100);
    const withLowMarker = {
      ...respiratoryRateFinding,
      evidence: { ...respiratoryRateFinding.evidence, markerPosition: 0 },
    };
    expect(formatFindingCard(withLowMarker, metricUnits, "en-US")?.position).toBe(0);
    expect(formatFindingCard(respiratoryRateFinding, metricUnits, "en-US")?.position).toBeNull();
  });

  it("handles integer delta and default null climbing with section ordering", () => {
    // Integer delta for respiratory rate
    const integerDelta = {
      ...respiratoryRateFinding,
      evidence: { ...respiratoryRateFinding.evidence, delta: 2 },
    };
    const card = formatFindingCard(integerDelta, metricUnits, "en-US");
    assert(card);
    expect(card.delta).toEqual({ value: "2", unit: "breaths/min", direction: "up" });

    // Default null climbing (climbing_volume) -> no card
    const groups = groupInsightFindings([climbingVolumeFinding]);
    const group = groups[0];
    assert(group);
    expect(group.key).toBe("finding:climbing_volume");
    expect(group.title).toBe("Climbing volume increased");
    expect(dashboardFindingCard(group, metricUnits, "en-US")).toBeNull();
  });

  it("orders sections: Overnight first, Recent changes second", () => {
    const groups = groupInsightFindings(mixedDashboard.findings);
    const sections = sectionInsightFindings(groups, true);
    expect(sections.map((s) => s.key)).toEqual(["Overnight", "Recent changes"]);
    expect(sections[0]?.groups.map((g) => g.title)).toEqual([
      "Heart rate variability",
      "Sleep efficiency",
      "Oxygen saturation",
      "Skin temperature",
    ]);
    // Recent changes includes Trend weight and Sleep onset
    expect(sections[1]?.groups.map((g) => g.title)).toEqual([
      "Sleep onset changed",
      "Trend weight",
    ]);
  });
});

describe("nextFindingsRefreshMs", () => {
  it("waits until the account timezone's next local date", () => {
    expect(nextFindingsRefreshMs(undefined, new Date("2026-03-08T23:30:00.000Z"))).toBe(false);
    const utc = nextFindingsRefreshMs("UTC", new Date("2026-03-08T23:30:00.000Z"));
    expect(utc).toBeGreaterThanOrEqual(30 * 60 * 1000);
    expect(utc).toBeLessThanOrEqual(30 * 60 * 1000 + 1000);
  });

  it("follows DST changes instead of a fixed 24-hour interval", () => {
    const eastern = nextFindingsRefreshMs("America/New_York", new Date("2026-03-08T12:00:00.000Z"));
    // DST starts that morning, so the next local midnight is 16 hours away.
    expect(eastern).toBeGreaterThanOrEqual(16 * 60 * 60 * 1000);
    expect(eastern).toBeLessThanOrEqual(16 * 60 * 60 * 1000 + 1000);
  });
});
