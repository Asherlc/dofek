import { describe, expect, it } from "vitest";
import { formatClimbingAttemptIncrease, formatClimbingVolumeIncrease } from "./climbing-volume.ts";
import {
  climbingVolumeFinding,
  hrvAnomalyFinding,
  hrvDeviationFinding,
  sleepDurationFinding,
  sleepOnsetFinding,
  strengthFinding,
} from "./insights-findings.fixtures.ts";
import {
  formatFindingDetail,
  formatFindingTitle,
  groupInsightFindings,
  type InsightFindingLike,
  nextFindingsRefreshMs,
} from "./insights-findings.ts";
import { UnitConverter } from "./units.ts";

describe("insights findings formatting", () => {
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
