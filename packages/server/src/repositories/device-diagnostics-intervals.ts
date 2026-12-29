import type { DeviceDiagnosticsInterval } from "../contracts/device-diagnostics.ts";

const MINUTE_MS = 60_000;

export function deviceDiagnosticsDayBounds(date: string, timeZone: string) {
  const localDay = Temporal.PlainDate.from(date);
  return {
    startMs: localDay.toZonedDateTime(timeZone).epochMilliseconds,
    endMs: localDay.add({ days: 1 }).toZonedDateTime(timeZone).epochMilliseconds,
  };
}

interface ProcessingRange {
  processedFromMs: number | null;
  processedThroughMs: number | null;
}

interface Interval extends ProcessingRange {
  status: DeviceDiagnosticsInterval["status"];
  startMs: number;
  endMs: number;
}

export function buildDeviceDiagnosticsIntervals({
  startMs,
  endMs,
  nowMs,
  unavailableBeforeMs,
  minutes,
}: {
  startMs: number;
  endMs: number;
  nowMs: number;
  unavailableBeforeMs?: number;
  minutes: ReadonlyMap<number, ProcessingRange>;
}): DeviceDiagnosticsInterval[] {
  const intervals: Interval[] = [];
  for (let minuteStart = startMs; minuteStart < endMs; minuteStart += MINUTE_MS) {
    const minuteEnd = Math.min(minuteStart + MINUTE_MS, endMs);
    const sample = minutes.get(minuteStart);
    const status = sample
      ? "recorded"
      : minuteEnd > nowMs
        ? "future"
        : minuteStart < (unavailableBeforeMs ?? startMs)
          ? "unavailable"
          : "noSamples";
    const previous = intervals.at(-1);
    if (previous?.status === status) {
      previous.endMs = minuteEnd;
      if (sample?.processedFromMs != null) {
        previous.processedFromMs = Math.min(
          previous.processedFromMs ?? Infinity,
          sample.processedFromMs,
        );
      }
      if (sample?.processedThroughMs != null) {
        previous.processedThroughMs = Math.max(
          previous.processedThroughMs ?? -Infinity,
          sample.processedThroughMs,
        );
      }
    } else {
      intervals.push({
        status,
        startMs: minuteStart,
        endMs: minuteEnd,
        processedFromMs: sample?.processedFromMs ?? null,
        processedThroughMs: sample?.processedThroughMs ?? null,
      });
    }
  }
  return intervals.map((interval) => ({
    start: new Date(interval.startMs).toISOString(),
    end: new Date(interval.endMs).toISOString(),
    status: interval.status,
    processedFrom:
      interval.processedFromMs === null ? null : new Date(interval.processedFromMs).toISOString(),
    processedThrough:
      interval.processedThroughMs === null
        ? null
        : new Date(interval.processedThroughMs).toISOString(),
  }));
}
