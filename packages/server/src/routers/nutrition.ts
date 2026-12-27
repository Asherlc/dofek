import { formatDateYmdInTimeZone } from "@dofek/format/format";
import { z } from "zod";
import { dateWindowInput, dateWindowStartString } from "../lib/date-window.ts";
import { NutritionRepository } from "../repositories/nutrition-repository.ts";
import { CacheTTL, cachedProtectedQuery, router } from "../trpc.ts";

export const nutritionRouter = router({
  daily: cachedProtectedQuery({ maxAge: CacheTTL.MEDIUM, expiresAt: "localDayBoundary" })
    .input(dateWindowInput.extend({ endDate: z.iso.date().optional() }))
    .query(async ({ ctx, input }) => {
      const endDate = input.endDate ?? formatDateYmdInTimeZone(new Date(), ctx.timezone);
      const startDate = dateWindowStartString(endDate, input.days);
      const repo = new NutritionRepository(ctx.db, ctx.userId, ctx.timezone, ctx.accessWindow);
      const days = await repo.getDailyNutrition(startDate, endDate);
      return days.map((day) => day.toDetail());
    }),
});
