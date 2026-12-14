import { logger } from "../logger.ts";
import { activeProcedure } from "../trpc-timing.ts";

/**
 * Times only the final chart store read of the three Activity Detail chart
 * procedures. Unscoped callers and reads outside those procedures are not logged.
 */
export async function measureActivityChartRead<T>(operation: () => Promise<T>): Promise<T> {
  const procedure = activeProcedure.getStore()?.path;
  if (
    procedure !== "activity.stream" &&
    procedure !== "activity.hrZones" &&
    procedure !== "activity.heartRateContext"
  ) {
    return operation();
  }
  const start = performance.now();
  try {
    return await operation();
  } finally {
    logger.info("activity.chart_read", {
      procedure,
      durationMs: performance.now() - start,
    });
  }
}
