import type {
  DeviceDiagnosticsCoverage,
  DeviceDiagnosticsInterval,
} from "../../../server/src/contracts/device-diagnostics.ts";

const dayStart = "2026-11-01T04:00:00.000Z";
const firstHourEnd = "2026-11-01T05:00:00.000Z";
const repeatedHourEnd = "2026-11-01T06:00:00.000Z";
const afternoon = "2026-11-01T20:00:00.000Z";
const dayEnd = "2026-11-02T05:00:00.000Z";

function interval(
  start: string,
  end: string,
  status: DeviceDiagnosticsInterval["status"],
): DeviceDiagnosticsInterval {
  return { start, end, status, processedFrom: null, processedThrough: null };
}

export const diagnosticsCoverage: DeviceDiagnosticsCoverage = {
  date: "2026-11-01",
  timeZone: "America/New_York",
  dayStart,
  dayEnd,
  tracks: [
    {
      key: "whoop-hr",
      deviceKey: "whoop-strap",
      deviceLabel: "WHOOP",
      providerId: "whoop_ble",
      providerLabel: "WHOOP Bluetooth",
      signal: "heartRate",
      intervals: [
        interval(dayStart, firstHourEnd, "noSamples"),
        {
          ...interval(firstHourEnd, repeatedHourEnd, "recorded"),
          processedFrom: "2026-11-02T15:00:00.000Z",
          processedThrough: "2026-11-02T16:45:00.000Z",
        },
        interval(repeatedHourEnd, afternoon, "noSamples"),
        interval(afternoon, dayEnd, "future"),
      ],
    },
    {
      key: "whoop-motion",
      deviceKey: "whoop-strap",
      deviceLabel: "WHOOP",
      providerId: "apple_motion",
      providerLabel: "Apple Motion",
      signal: "motion",
      intervals: [
        interval(dayStart, firstHourEnd, "unavailable"),
        interval(firstHourEnd, repeatedHourEnd, "recorded"),
        interval(repeatedHourEnd, afternoon, "unavailable"),
        interval(afternoon, dayEnd, "future"),
      ],
    },
  ],
};

export const unavailableCoverage: DeviceDiagnosticsCoverage = {
  ...diagnosticsCoverage,
  tracks: [
    {
      key: "legacy-motion",
      deviceKey: "unknown",
      deviceLabel: null,
      providerId: "apple_motion",
      providerLabel: "Apple Motion",
      signal: "motion",
      intervals: [interval(dayStart, dayEnd, "unavailable")],
    },
  ],
};
