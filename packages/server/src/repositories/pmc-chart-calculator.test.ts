import { describe, expect, it } from "vitest";
import { PmcChartCalculator } from "./pmc-chart-calculator.ts";
import { type PmcActivityRow, PmcTrainingLoadCalculator } from "./pmc-training-load-calculator.ts";

function makeTrainingLoadCalculator(): PmcTrainingLoadCalculator {
  return new PmcTrainingLoadCalculator();
}

function makeCalculator(): PmcChartCalculator {
  return new PmcChartCalculator({
    chronicTrainingLoadDays: 42,
    acuteTrainingLoadDays: 7,
    trainingLoadCalculator: makeTrainingLoadCalculator(),
  });
}

function makeActivityRow(overrides: Partial<PmcActivityRow> = {}): PmcActivityRow {
  const date = new Date();
  date.setDate(date.getDate() - 2);

  return {
    id: "activity-1",
    date: date.toISOString().slice(0, 10),
    ...overrides,
  };
}

describe("PmcChartCalculator", () => {
  it("passes the configured chronic and acute time constants into the chart", () => {
    const calculator = new PmcChartCalculator({
      chronicTrainingLoadDays: 2,
      acuteTrainingLoadDays: 1,
      trainingLoadCalculator: makeTrainingLoadCalculator(),
    });
    const activity = makeActivityRow();
    const result = calculator.buildChart({
      currentFtp: null,
      activityRows: [activity],
      normalizedPowerRows: [
        { activity_id: activity.id, power_tss: 100, normalized_power: 180, ftp: 200 },
      ],
      queryDays: 4,
      displayDays: 4,
    });
    expect(result.data.find((point) => point.date === activity.date)).toEqual({
      date: activity.date,
      load: 100,
      ctl: 50,
      atl: 100,
      tsb: -50,
    });
  });
  it("returns an empty chart and threshold metadata when no activities are present", () => {
    expect(
      makeCalculator().buildChart({
        currentFtp: 265,
        activityRows: [],
        normalizedPowerRows: [],
        queryDays: 407,
        displayDays: 90,
      }),
    ).toEqual({
      data: [],
      unavailableReason: null,
      model: { ftp: 265 },
      trainingLoadWarning: null,
    });
  });

  it("treats a canonical null stress row as unknown and reports multiple unsupported activities", () => {
    const result = makeCalculator().buildChart({
      currentFtp: 190,
      activityRows: [makeActivityRow({ id: "one" }), makeActivityRow({ id: "two" })],
      normalizedPowerRows: [],
      queryDays: 407,
      displayDays: 90,
    });
    expect(result.data).toEqual([]);
    expect(result.trainingLoadWarning).toEqual({
      totalCount: 2,
      missingPowerCount: 0,
      missingFtpCount: 0,
      otherCount: 2,
    });
    expect(result.unavailableReason).toBe(
      "Training load unavailable for 2 rides: 2 rides are missing other data needed to calculate training load.",
    );
  });

  it("keeps measured zero canonical stress available without heart-rate evidence", () => {
    const activity = makeActivityRow();
    const result = makeCalculator().buildChart({
      currentFtp: null,
      activityRows: [activity],
      normalizedPowerRows: [
        { activity_id: activity.id, power_tss: 0, normalized_power: 0, ftp: 200 },
      ],
      queryDays: 407,
      displayDays: 90,
    });
    expect(result.unavailableReason).toBeNull();
    expect(result.trainingLoadWarning).toBeNull();
    expect(result.data.find((point) => point.date === activity.date)?.load).toBe(0);
  });
  it("withholds a chart when any activity has unknown load", () => {
    const result = makeCalculator().buildChart({
      currentFtp: 190,
      activityRows: [makeActivityRow({ id: "known" }), makeActivityRow({ id: "unknown" })],
      normalizedPowerRows: [
        { activity_id: "known", power_tss: 100, normalized_power: 180, ftp: 200 },
      ],
      queryDays: 407,
      displayDays: 90,
    });
    expect(result.data).toEqual([]);
    expect(result.trainingLoadWarning).toEqual({
      totalCount: 1,
      missingPowerCount: 0,
      missingFtpCount: 0,
      otherCount: 1,
    });
    expect(result.unavailableReason).toContain("Training load unavailable for 1 ride");
  });

  it("returns an unavailable chart when canonical stress is missing", () => {
    const calculator = makeCalculator();

    const result = calculator.buildChart({
      currentFtp: 190,
      activityRows: [makeActivityRow()],
      normalizedPowerRows: [],
      queryDays: 407,
      displayDays: 90,
    });

    expect(result).toEqual({
      data: [],
      unavailableReason:
        "Training load unavailable for 1 ride: 1 ride is missing other data needed to calculate training load.",
      model: { ftp: 190 },
      trainingLoadWarning: {
        totalCount: 1,
        missingPowerCount: 0,
        missingFtpCount: 0,
        otherCount: 1,
      },
    });
  });

  it("classifies rides with usable power but no ride-date FTP", () => {
    const result = makeCalculator().buildChart({
      currentFtp: 200,
      activityRows: [makeActivityRow({ id: "one" }), makeActivityRow({ id: "two" })],
      normalizedPowerRows: [
        { activity_id: "one", power_tss: null, normalized_power: 180, ftp: null },
        { activity_id: "two", power_tss: null, normalized_power: 190, ftp: null },
      ],
      queryDays: 407,
      displayDays: 90,
    });
    expect(result.trainingLoadWarning).toEqual({
      totalCount: 2,
      missingPowerCount: 0,
      missingFtpCount: 2,
      otherCount: 0,
    });
    expect(result.unavailableReason).toBe(
      "Training load unavailable for 2 rides: 2 rides have power but no functional threshold power (FTP) for their ride dates. Set an FTP effective on or before each ride date in Cycling FTP settings.",
    );
  });

  it("classifies usable power and FTP without canonical stress as other", () => {
    const result = makeCalculator().buildChart({
      currentFtp: 200,
      activityRows: [makeActivityRow({ id: "other" })],
      normalizedPowerRows: [
        { activity_id: "other", power_tss: null, normalized_power: 180, ftp: 200 },
      ],
      queryDays: 407,
      displayDays: 90,
    });
    expect(result.trainingLoadWarning).toEqual({
      totalCount: 1,
      missingPowerCount: 0,
      missingFtpCount: 0,
      otherCount: 1,
    });
  });

  it("classifies mutually exclusive missing-power, missing-FTP, and other reasons", () => {
    const result = makeCalculator().buildChart({
      currentFtp: 200,
      activityRows: [
        makeActivityRow({ id: "missing-power" }),
        makeActivityRow({ id: "missing-ftp" }),
        makeActivityRow({ id: "other" }),
        makeActivityRow({ id: "supported" }),
      ],
      normalizedPowerRows: [
        { activity_id: "missing-power", power_tss: null, normalized_power: null, ftp: 200 },
        { activity_id: "missing-ftp", power_tss: null, normalized_power: 200, ftp: null },
        { activity_id: "supported", power_tss: 0, normalized_power: 0, ftp: 200 },
      ],
      queryDays: 407,
      displayDays: 90,
    });
    expect(result.data).toEqual([]);
    expect(result.trainingLoadWarning).toEqual({
      totalCount: 3,
      missingPowerCount: 1,
      missingFtpCount: 1,
      otherCount: 1,
    });
    expect(result.unavailableReason).toBe(
      "Training load unavailable for 3 rides: 1 ride has power but no functional threshold power (FTP) for its ride date. Set an FTP effective on or before that ride date in Cycling FTP settings. 1 ride is missing usable power data. Check whether the original recordings include power in watts. 1 ride is missing other data needed to calculate training load.",
    );
  });

  it("builds a power-only chart from canonical per-activity stress", () => {
    const calculator = makeCalculator();

    const result = calculator.buildChart({
      currentFtp: 190,
      activityRows: [
        makeActivityRow({
          id: "power-activity",
        }),
      ],
      normalizedPowerRows: [
        { activity_id: "power-activity", power_tss: 125, normalized_power: 180, ftp: 200 },
      ],
      queryDays: 407,
      displayDays: 90,
    });

    expect(result.model.ftp).toBe(190);
    expect(result.data.length).toBeGreaterThan(0);
  });
});
