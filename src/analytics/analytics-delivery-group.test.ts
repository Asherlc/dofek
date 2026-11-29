import { describe, expect, it } from "vitest";
import {
  analyticsDeliveryGroupIngestionTimes,
  analyticsDeliveryGroupIntentId,
} from "./analytics-delivery-group.ts";
import { analyticsDeliveryGroupFixture } from "./analytics-delivery-group-test-helpers.ts";

describe("analytics delivery group identity", () => {
  it("links the query owner intent to the group membership digest", () => {
    const first = {
      transport: "kafka" as const,
      epoch: "capture-one",
      topic: "sensor",
      partition: 0,
      offset: "9007199254740993",
    };
    const group = analyticsDeliveryGroupFixture([first, { ...first, offset: "9007199254741011" }]);
    expect(analyticsDeliveryGroupIntentId(group)).toBe(
      "source-group:f2dd2ccf3255716225a42d924e10a8983ab478acadae5542a8b3251006359976",
    );
  });
});

describe("analytics delivery group ingestion times", () => {
  it("assignsDistinctOrderedMicrosecondsWithoutRoundingTheOriginalFraction", () => {
    expect(analyticsDeliveryGroupIngestionTimes("2026-11-04T01:02:03.123456Z", 3)).toEqual([
      "2026-11-04T01:02:03.123456Z",
      "2026-11-04T01:02:03.123457Z",
      "2026-11-04T01:02:03.123458Z",
    ]);
  });

  it.each([
    {
      base: "2026-11-04T01:02:03.999999Z",
      expected: ["2026-11-04T01:02:03.999999Z", "2026-11-04T01:02:04.000000Z"],
    },
    {
      base: "2026-11-04T23:59:59.999999Z",
      expected: ["2026-11-04T23:59:59.999999Z", "2026-11-05T00:00:00.000000Z"],
    },
    {
      base: "2024-02-28T23:59:59.999999Z",
      expected: ["2024-02-28T23:59:59.999999Z", "2024-02-29T00:00:00.000000Z"],
    },
    {
      base: "2026-12-31T23:59:59.999999Z",
      expected: ["2026-12-31T23:59:59.999999Z", "2027-01-01T00:00:00.000000Z"],
    },
    {
      base: "1969-12-31T23:59:59.999999Z",
      expected: ["1969-12-31T23:59:59.999999Z", "1970-01-01T00:00:00.000000Z"],
    },
  ])("preservesSixDecimalsAcrossCalendarBoundary: $base", ({ base, expected }) => {
    expect(analyticsDeliveryGroupIngestionTimes(base, 2)).toEqual(expected);
  });

  it("reservesExactlyFiveHundredMicrosecondsAtTheBoundedMaximum", () => {
    const times = analyticsDeliveryGroupIngestionTimes("2026-11-04T01:02:03.999900Z", 500);
    expect(times).toHaveLength(500);
    expect(times[0]).toBe("2026-11-04T01:02:03.999900Z");
    expect(times[499]).toBe("2026-11-04T01:02:04.000399Z");
    expect(new Set(times).size).toBe(500);
    expect(analyticsDeliveryGroupIngestionTimes("2026-11-04T01:02:03.000001Z", 1)).toEqual([
      "2026-11-04T01:02:03.000001Z",
    ]);
  });

  it.each([0, 501, 1.5, Number.NaN])("rejectsInvalidReservationCount: %s", (count) => {
    expect(() =>
      analyticsDeliveryGroupIngestionTimes("2026-11-04T01:02:03.123456Z", count),
    ).toThrow(/count/i);
  });

  it.each([
    "2026-11-04T01:02:03.123Z",
    "2026-11-04T01:02:03.123456789Z",
    "2026-11-04T01:02:03.123456+00:00",
    "2026-02-30T01:02:03.123456Z",
    "not-a-timestamp",
  ])("rejectsNonCanonicalOrInvalidBaseTimestamp: %s", (base) => {
    expect(() => analyticsDeliveryGroupIngestionTimes(base, 1)).toThrow(/timestamp|base/i);
  });

  it("rejectsTimestampRangeOverflow", () => {
    expect(() => analyticsDeliveryGroupIngestionTimes("9999-12-31T23:59:59.999999Z", 2)).toThrow(
      /timestamp|range/i,
    );
  });
});
