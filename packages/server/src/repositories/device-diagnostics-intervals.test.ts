import { describe, expect, it } from "vitest";
import {
  buildDeviceDiagnosticsIntervals,
  deviceDiagnosticsDayBounds,
} from "./device-diagnostics-intervals.ts";

describe("device diagnostics intervals", () => {
  it.each([
    ["2026-03-08", 23],
    ["2026-11-01", 25],
  ])("uses both local midnights on %s", (date, hours) => {
    const { startMs, endMs } = deviceDiagnosticsDayBounds(date, "America/Los_Angeles");
    expect((endMs - startMs) / 3_600_000).toBe(hours);
  });

  it("distinguishes unknown, observed, elapsed gaps, and future time", () => {
    const startMs = Date.parse("2026-01-02T00:00:00Z");
    const minuteMs = 60_000;
    const timeline = buildDeviceDiagnosticsIntervals({
      startMs,
      endMs: startMs + 6 * minuteMs,
      nowMs: startMs + 4.5 * minuteMs,
      unavailableBeforeMs: startMs + 2 * minuteMs,
      minutes: new Map([
        [startMs + minuteMs, { processedFromMs: startMs + 5 * minuteMs, processedThroughMs: null }],
        [
          startMs + 2 * minuteMs,
          { processedFromMs: startMs + 4 * minuteMs, processedThroughMs: startMs + 8 * minuteMs },
        ],
      ]),
    });
    expect(timeline).toEqual([
      {
        start: "2026-01-02T00:00:00.000Z",
        end: "2026-01-02T00:01:00.000Z",
        status: "unavailable",
        processedFrom: null,
        processedThrough: null,
      },
      {
        start: "2026-01-02T00:01:00.000Z",
        end: "2026-01-02T00:03:00.000Z",
        status: "recorded",
        processedFrom: "2026-01-02T00:04:00.000Z",
        processedThrough: "2026-01-02T00:08:00.000Z",
      },
      {
        start: "2026-01-02T00:03:00.000Z",
        end: "2026-01-02T00:04:00.000Z",
        status: "noSamples",
        processedFrom: null,
        processedThrough: null,
      },
      {
        start: "2026-01-02T00:04:00.000Z",
        end: "2026-01-02T00:06:00.000Z",
        status: "future",
        processedFrom: null,
        processedThrough: null,
      },
    ]);
  });
});
