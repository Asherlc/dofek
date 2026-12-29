import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { loadUserHomeTimezone } from "../../../../src/db/home-timezone.ts";
import { getAccessWindowForUser } from "../billing/access-window-repository.ts";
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
      return repo.computeInsights(range.days, input.endDate, ctx.accessWindow);
    },
    { keyVersion: "insights-evidence-v4" },
  ),

  findings: protectedProcedure
    .input(
      z.object({ category: findingsCategorySchema.optional() }).strict().optional().default({}),
    )
    .output(insightsFindingsResponseSchema)
    .query(async ({ ctx, input }) => {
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
      const homeTimezone = await loadUserHomeTimezone(ctx.db, ctx.userId);
      const timezone = homeTimezone ?? ctx.timezone;
      const accessWindow =
        ctx.accessWindow.kind === "limited" && timezone !== ctx.timezone
          ? await getAccessWindowForUser(ctx.db, ctx.userId, timezone)
          : ctx.accessWindow;
      const now = new Date();
      return loadInsightsFindings({
        db: ctx.db,
        sensorStore: ctx.sensorStore,
        userId: ctx.userId,
        timezone,
        accessWindow,
        now,
        category: input.category,
      });
    }),
});
