import { describe, expect, it } from "vitest";
import { computeTrimp, formatPmcTrainingLoadWarning } from "./pmc.ts";

describe("computeTrimp", () => {
  it("returns 0 when maxHr equals restingHr", () => {
    expect(computeTrimp(60, 150, 60, 60)).toBe(0);
  });

  it("returns 0 when maxHr less than restingHr", () => {
    expect(computeTrimp(60, 150, 50, 60)).toBe(0);
  });

  it("returns 0 when duration is 0", () => {
    expect(computeTrimp(0, 155, 190, 55)).toBe(0);
  });

  it("returns 0 when duration is negative", () => {
    expect(computeTrimp(-10, 155, 190, 55)).toBe(0);
  });

  it("returns 0 when avgHr equals restingHr (deltaHrRatio is 0)", () => {
    expect(computeTrimp(60, 55, 190, 55)).toBe(0);
  });

  it("returns 0 when avgHr below restingHr (deltaHrRatio negative)", () => {
    expect(computeTrimp(60, 50, 190, 55)).toBe(0);
  });

  it("computes correct TRIMP for known inputs", () => {
    // deltaHrRatio = (155-55)/(190-55) = 100/135
    const deltaHrRatio = (155 - 55) / (190 - 55);
    const expected = 60 * deltaHrRatio * 0.64 * Math.exp(1.92 * deltaHrRatio);
    expect(computeTrimp(60, 155, 190, 55)).toBeCloseTo(expected, 5);
  });

  it("scales linearly with duration", () => {
    const trimp30 = computeTrimp(30, 155, 190, 55);
    const trimp60 = computeTrimp(60, 155, 190, 55);
    expect(trimp60).toBeCloseTo(trimp30 * 2, 5);
  });

  it("increases more than linearly with HR due to exponential", () => {
    const trimpLow = computeTrimp(60, 120, 190, 55);
    const trimpHigh = computeTrimp(60, 170, 190, 55);
    expect(trimpHigh).toBeGreaterThan(trimpLow);
    // Verify exponential by checking ratio > linear HR ratio
    const hrRatioLow = (120 - 55) / (190 - 55);
    const hrRatioHigh = (170 - 55) / (190 - 55);
    expect(trimpHigh / trimpLow).toBeGreaterThan(hrRatioHigh / hrRatioLow);
  });

  it("uses 0.64 coefficient and 1.92 exponent factor", () => {
    // For a simple case: durationMin=1, avgHr=190, maxHr=190, restingHr=0
    // deltaHrRatio = 1.0
    // trimp = 1 * 1.0 * 0.64 * exp(1.92 * 1.0)
    const expected = 1 * 1.0 * 0.64 * Math.exp(1.92);
    expect(computeTrimp(1, 190, 190, 0)).toBeCloseTo(expected, 5);
  });
});

describe("formatPmcTrainingLoadWarning", () => {
  it("puts FTP first, then power, then other, and notes the pre-range rides", () => {
    const formatted = formatPmcTrainingLoadWarning({
      totalCount: 3,
      missingPowerCount: 1,
      missingFtpCount: 1,
      otherCount: 1,
    });
    expect(formatted.heading).toBe("Training load unavailable for 3 rides");
    expect(formatted.reasons).toEqual([
      {
        kind: "missingFtp",
        text: "1 ride has power but no functional threshold power (FTP) for its ride date. Set an FTP effective on or before that ride date in Cycling FTP settings.",
      },
      {
        kind: "missingPower",
        text: "1 ride is missing usable power data. Check whether the original recordings include power in watts.",
      },
      {
        kind: "other",
        text: "1 ride is missing other data needed to calculate training load.",
      },
    ]);
    expect(formatted.scopeNote).toBe(
      "The chart uses rides from before the selected range, so the count may include earlier rides.",
    );
  });

  it.each([
    {
      name: "singular missing FTP",
      warning: { totalCount: 1, missingPowerCount: 0, missingFtpCount: 1, otherCount: 0 },
      heading: "Training load unavailable for 1 ride",
      reasons: [
        {
          kind: "missingFtp",
          text: "1 ride has power but no functional threshold power (FTP) for its ride date. Set an FTP effective on or before that ride date in Cycling FTP settings.",
        },
      ],
    },
    {
      name: "plural missing FTP",
      warning: { totalCount: 2, missingPowerCount: 0, missingFtpCount: 2, otherCount: 0 },
      heading: "Training load unavailable for 2 rides",
      reasons: [
        {
          kind: "missingFtp",
          text: "2 rides have power but no functional threshold power (FTP) for their ride dates. Set an FTP effective on or before each ride date in Cycling FTP settings.",
        },
      ],
    },
    {
      name: "singular missing power",
      warning: { totalCount: 1, missingPowerCount: 1, missingFtpCount: 0, otherCount: 0 },
      heading: "Training load unavailable for 1 ride",
      reasons: [
        {
          kind: "missingPower",
          text: "1 ride is missing usable power data. Check whether the original recordings include power in watts.",
        },
      ],
    },
    {
      name: "plural missing power",
      warning: { totalCount: 2, missingPowerCount: 2, missingFtpCount: 0, otherCount: 0 },
      heading: "Training load unavailable for 2 rides",
      reasons: [
        {
          kind: "missingPower",
          text: "2 rides are missing usable power data. Check whether the original recordings include power in watts.",
        },
      ],
    },
    {
      name: "singular other",
      warning: { totalCount: 1, missingPowerCount: 0, missingFtpCount: 0, otherCount: 1 },
      heading: "Training load unavailable for 1 ride",
      reasons: [
        {
          kind: "other",
          text: "1 ride is missing other data needed to calculate training load.",
        },
      ],
    },
    {
      name: "plural other",
      warning: { totalCount: 2, missingPowerCount: 0, missingFtpCount: 0, otherCount: 2 },
      heading: "Training load unavailable for 2 rides",
      reasons: [
        {
          kind: "other",
          text: "2 rides are missing other data needed to calculate training load.",
        },
      ],
    },
    {
      name: "zero counts omit all reasons",
      warning: { totalCount: 0, missingPowerCount: 0, missingFtpCount: 0, otherCount: 0 },
      heading: "Training load unavailable for 0 rides",
      reasons: [],
    },
  ])("formats $name", ({ warning, heading, reasons }) => {
    const formatted = formatPmcTrainingLoadWarning(warning);
    expect(formatted.heading).toBe(heading);
    expect(formatted.reasons).toEqual(reasons);
  });
});
