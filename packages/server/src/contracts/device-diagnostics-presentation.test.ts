import { describe, expect, it } from "vitest";
import type { DeviceDiagnosticsCoverage } from "./device-diagnostics.ts";
import { buildDeviceDiagnosticsTimeline } from "./device-diagnostics-presentation.ts";

const fallDay: DeviceDiagnosticsCoverage = {
  date: "2026-11-01",
  timeZone: "America/New_York",
  dayStart: "2026-11-01T04:00:00.000Z",
  dayEnd: "2026-11-02T05:00:00.000Z",
  tracks: [],
};

describe("buildDeviceDiagnosticsTimeline", () => {
  it("groups labeled device tracks and groups unnamed tracks by provider", () => {
    const heartRate = {
      key: "heart-rate",
      deviceKey: "whoop-device",
      deviceLabel: null,
      providerId: "whoop_ble",
      providerLabel: "WHOOP Bluetooth",
      signal: "heartRate",
      intervals: [],
    } as const;
    const motion = {
      ...heartRate,
      key: "motion",
      deviceLabel: "WHOOP",
      providerId: "apple_motion",
      providerLabel: "Motion sync",
      signal: "motion",
    } as const;
    const phone = {
      ...heartRate,
      key: "phone",
      deviceKey: "iphone",
      deviceLabel: "",
      providerId: "apple_health",
      providerLabel: "Apple Health",
      intervals: [],
    } satisfies DeviceDiagnosticsCoverage["tracks"][number];
    const watch = { ...phone, key: "watch", deviceKey: "watch" };

    const { groups } = buildDeviceDiagnosticsTimeline({
      ...fallDay,
      tracks: [{ ...heartRate, intervals: [] }, { ...motion, intervals: [] }, phone, watch],
    });

    expect(groups).toEqual([
      ["device:whoop-device", { label: "WHOOP", tracks: [heartRate, motion] }],
      ["provider:apple_health", { label: "Apple Health", tracks: [phone, watch] }],
    ]);
  });

  it.each([
    [fallDay, 25, [7, 13, 19]],
    [
      {
        ...fallDay,
        date: "2026-03-08",
        dayStart: "2026-03-08T05:00:00.000Z",
        dayEnd: "2026-03-09T04:00:00.000Z",
      },
      23,
      [5, 11, 17],
    ],
  ] as const)("positions local clock ticks across a %j day", (day, duration, tickHours) => {
    const { position, ticks } = buildDeviceDiagnosticsTimeline(day);
    expect(ticks.map((tick) => tick.label)).toEqual(["00:00", "06:00", "12:00", "18:00", "24:00"]);
    expect(ticks.map((tick) => tick.position)).toEqual(
      [0, ...tickHours, duration].map((hour) => expect.closeTo((hour / duration) * 100)),
    );
    expect(position(Date.parse(day.dayEnd))).toBe(100);
  });

  it("labels repeated hours, day end, and processing time in the selected time zone", () => {
    const { intervalTime, processedTime } = buildDeviceDiagnosticsTimeline(fallDay);
    const recorded = {
      status: "recorded",
      start: "2026-11-01T05:30:00.000Z",
      end: "2026-11-01T06:30:00.000Z",
      processedFrom: null,
      processedThrough: null,
    } as const;
    expect(intervalTime(recorded)).toBe("01:30 GMT-4 to 01:30 GMT-5");
    expect(
      intervalTime({ ...recorded, start: "2026-11-02T04:30:00.000Z", end: fallDay.dayEnd }),
    ).toBe("23:30 GMT-5 to 24:00 GMT-5");
    expect(processedTime.format(new Date("2026-11-02T04:30:09.000Z"))).toBe(
      "Nov 1, 2026, 23:30:09 EST",
    );
  });
});
