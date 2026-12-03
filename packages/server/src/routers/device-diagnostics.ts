import { formatDateYmdInTimeZone } from "@dofek/format/format";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { deviceDiagnosticsCoverageSchema } from "../contracts/device-diagnostics.ts";
import { DeviceDiagnosticsRepository } from "../repositories/device-diagnostics-repository.ts";
import { cachedProtectedQuery, router } from "../trpc.ts";

export const deviceDiagnosticsRouter = router({
  dailyCoverage: cachedProtectedQuery({ maxAge: 30_000, scopeByAccessWindow: true })
    .input(z.object({ date: z.iso.date() }))
    .output(deviceDiagnosticsCoverageSchema)
    .query(({ ctx, input }) => {
      const now = new Date();
      if (input.date > formatDateYmdInTimeZone(now, ctx.timezone)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Choose today or an earlier day." });
      }
      const window = ctx.accessWindow;
      if (
        window.kind === "limited" &&
        (input.date < window.startDate || input.date >= window.endDateExclusive)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Device coverage for this date is outside your account’s history window.",
        });
      }
      const repository = new DeviceDiagnosticsRepository(
        ctx.sensorStore,
        ctx.userId,
        ctx.timezone,
        ctx.accessWindow,
      );
      return repository.dailyCoverage(input.date, now);
    }),
});
