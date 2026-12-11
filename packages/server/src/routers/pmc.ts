import type {
  PmcChartResult,
  PmcDataPoint,
  PmcTrainingLoadWarning,
  TssModelInfo,
} from "@dofek/training/pmc";

export type { PmcChartResult, PmcDataPoint, PmcTrainingLoadWarning, TssModelInfo };

import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { pmcTrainingLoadWarningSchema } from "../contracts/pmc-training-load-warning.ts";
import {
  makeTrainingChartAvailability,
  type TrainingChartAvailability,
  trainingChartAvailabilitySchema,
} from "../contracts/training-chart-availability.ts";
import { selectedChartRangeQuery } from "../lib/chart-range.ts";
import type { ActivitySensorStore } from "../repositories/activity-repository.ts";
import { PmcRepository } from "../repositories/pmc-repository.ts";
import { CacheTTL, router } from "../trpc.ts";

type PmcChartResultWithAvailability = PmcChartResult & {
  availability: TrainingChartAvailability;
};

const pmcChartOutputSchema = z.object({
  data: z.array(
    z.object({
      date: z.string(),
      load: z.number(),
      ctl: z.number(),
      atl: z.number(),
      tsb: z.number(),
    }),
  ),
  model: z.object({
    ftp: z.number().nullable(),
  }),
  trainingLoadWarning: pmcTrainingLoadWarningSchema.nullable(),
  availability: trainingChartAvailabilitySchema,
}) satisfies z.ZodType<PmcChartResultWithAvailability>;

function requireSensorStore(
  sensorStore: ActivitySensorStore | undefined,
  feature: string,
): ActivitySensorStore {
  if (!sensorStore) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `${feature} requires the ClickHouse activity analytics store. Set CLICKHOUSE_URL and retry.`,
    });
  }
  return sensorStore;
}

export const pmcRouter = router({
  /**
   * Performance Management Chart data.
   * Reads activities + Normalized Power from ClickHouse analytics tables.
   * Uses canonical per-activity power TSS; incomplete power history is unavailable.
   * Derives CTL (42d), ATL (7d), TSB from daily TSS.
   */
  chart: selectedChartRangeQuery(
    "pmc.chart",
    CacheTTL.LONG,
    async ({ ctx, range }): Promise<PmcChartResultWithAvailability> => {
      const sensorStore = requireSensorStore(ctx.sensorStore, "pmc.chart");
      const repo = new PmcRepository(
        ctx.db,
        ctx.userId,
        ctx.timezone,
        sensorStore,
        ctx.accessWindow,
      );
      const result = await repo.getChart(range);
      return {
        ...result,
        availability: makeTrainingChartAvailability({
          sourceLabel: "Training load read model",
          observedCount: result.data.length,
          minimumCount: 1,
          messages: {
            available: "Training load data is available from the training load read model.",
            insufficientData:
              result.unavailableReason ??
              "No training load data is available from the training load read model. Set a dated FTP and record cycling power to show this chart.",
          },
        }),
      };
    },
    {
      expiresAt: "localDayBoundary",
      keyVersion: "pmc-chart-manual-ftp-v4",
      outputSchema: pmcChartOutputSchema,
    },
  ),
});
