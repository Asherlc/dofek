import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  findingsCategorySchema,
  insightsFindingsResponseSchema,
} from "../contracts/insights-findings.ts";
import { selectedChartDateRangeQuery } from "../lib/chart-range.ts";
import { InsightsRepository } from "../repositories/insights-repository.ts";
import { loadInsightsFindings } from "../services/insights-findings.ts";
import { CacheTTL, protectedProcedure, router } from "../trpc.ts";

export const insightsRouter = router({
  compute: selectedChartDateRangeQuery(
    "insights.compute",
    CacheTTL.MEDIUM,
    async ({ ctx, input, range }) => {
      if (!ctx.sensorStore) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "insights.compute requires the ClickHouse activity analytics store. Set CLICKHOUSE_URL and retry.",
        });
      }

      const repo = new InsightsRepository(ctx.db, ctx.userId, ctx.timezone, ctx.sensorStore);
      return repo.computeInsights(range.days, input.endDate);
    },
    { keyVersion: "insights-evidence-v4" },
  ),

  findings: protectedProcedure
    .input(
      z.object({ category: findingsCategorySchema.optional() }).strict().optional().default({}),
    )
    .output(insightsFindingsResponseSchema)
    .query(({ ctx, input }) => {
      const requiresClickHouse =
        input.category === undefined ||
        input.category === "sleep" ||
        input.category === "recovery" ||
        input.category === "body";
      if (!ctx.sensorStore && requiresClickHouse) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "insights.findings requires the ClickHouse activity analytics store for the requested categories. Set CLICKHOUSE_URL and retry.",
        });
      }
      return loadInsightsFindings({
        db: ctx.db,
        sensorStore: ctx.sensorStore,
        userId: ctx.userId,
        timezone: ctx.timezone,
        accessWindow: ctx.accessWindow,
        now: new Date(),
        category: input.category,
      });
    }),
});
