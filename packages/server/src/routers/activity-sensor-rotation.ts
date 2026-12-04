import { TRPCError } from "@trpc/server";
import {
  rotationDevicesInputSchema,
  rotationDevicesSchema,
  rotationReplayInputSchema,
  rotationReplaySchema,
} from "../contracts/activity-sensor-rotation.ts";
import { readActivityMotionEvidence } from "../repositories/activity-motion-evidence-repository.ts";
import { ActivityRepository } from "../repositories/activity-repository.ts";
import { ActivitySensorRotationRepository } from "../repositories/activity-sensor-rotation-repository.ts";
import { type AuthenticatedContext, protectedProcedure, router } from "../trpc.ts";

async function ownedWindow(ctx: AuthenticatedContext, id: string) {
  const activities = new ActivityRepository(ctx.db, ctx.userId, ctx.timezone, ctx.accessWindow);
  const window = await activities.findSensorWindow(id);
  if (!window) throw new TRPCError({ code: "NOT_FOUND", message: "Activity not found." });
  return window;
}

export const activitySensorRotationRouter = router({
  devices: protectedProcedure
    .input(rotationDevicesInputSchema)
    .output(rotationDevicesSchema)
    .query(async ({ ctx, input }) => {
      const window = await ownedWindow(ctx, input.id);
      const evidence = await readActivityMotionEvidence(
        ctx.db,
        window,
        ctx.accessWindow,
        ctx.timezone,
      );
      return new ActivitySensorRotationRepository(
        ctx.sensorStore,
        ctx.accessWindow,
        ctx.timezone,
      ).devices(window, evidence);
    }),
  replay: protectedProcedure
    .input(rotationReplayInputSchema)
    .output(rotationReplaySchema)
    .query(async ({ ctx, input }) => {
      const window = await ownedWindow(ctx, input.id);
      return new ActivitySensorRotationRepository(
        ctx.sensorStore,
        ctx.accessWindow,
        ctx.timezone,
      ).replay(window, input.sourceId, input.offsetSeconds);
    }),
});
