import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { logger } from "../logger.ts";
import { activeProcedure } from "../trpc-timing.ts";

export interface SensorQueryTiming {
  queryOffsetMs?: number;
  queryMs?: number;
  clickHouseElapsedMs?: number;
  bodyAndJsonMs?: number;
  mapRowsMs?: number;
}

interface ActivityChartReadTiming extends SensorQueryTiming {
  zoneReadKind?: "default" | "sourceSpecific";
  queryTiming?: SensorQueryTiming;
}

export const activityChartReadTiming = new AsyncLocalStorage<ActivityChartReadTiming>();

const clickHouseSummarySchema = z.object({ elapsed_ns: z.string().regex(/^\d+$/) });

export function readClickHouseElapsedMs(header: string | string[] | undefined): number | undefined {
  if (typeof header !== "string") return undefined;
  let summary: unknown;
  try {
    summary = JSON.parse(header);
  } catch {
    return undefined;
  }
  const parsed = clickHouseSummarySchema.safeParse(summary);
  if (!parsed.success) return undefined;
  const elapsedNs = Number(parsed.data.elapsed_ns);
  return Number.isSafeInteger(elapsedNs) ? elapsedNs / 1_000_000 : undefined;
}

/**
 * Times only the final chart store read of the three Activity Detail chart
 * procedures. Unscoped callers and reads outside those procedures are not logged.
 */
export async function measureActivityChartRead<T>(
  operation: () => Promise<T>,
  zoneReadKind?: ActivityChartReadTiming["zoneReadKind"],
): Promise<T> {
  const procedure = activeProcedure.getStore()?.path;
  if (
    procedure !== "activity.stream" &&
    procedure !== "activity.hrZones" &&
    procedure !== "activity.heartRateContext"
  ) {
    return operation();
  }
  const start = performance.now();
  const timing: ActivityChartReadTiming =
    procedure === "activity.hrZones" && zoneReadKind ? { zoneReadKind } : {};
  try {
    return await activityChartReadTiming.run(timing, operation);
  } finally {
    logger.info("activity.chart_read", {
      procedure,
      durationMs: performance.now() - start,
      ...timing,
    });
  }
}
