import { TRPCError } from "@trpc/server";
import {
  rotationDevicesInputSchema,
  rotationDevicesSchema,
  rotationReplayInputSchema,
  rotationReplaySchema,
  rotationTimelineInputSchema,
  rotationTimelinePageSchema,
} from "../contracts/activity-sensor-rotation.ts";
import { readActivityMotionEvidence } from "../repositories/activity-motion-evidence-repository.ts";
import { ActivityRepository } from "../repositories/activity-repository.ts";
import { ActivitySensorRotationRepository } from "../repositories/activity-sensor-rotation-repository.ts";
import { type AuthenticatedContext, protectedProcedure, router } from "../trpc.ts";

async function ownedWindow(ctx: AuthenticatedContext, id: string) {
  const activities = new ActivityRepository(
    ctx.db,
    ctx.userId,
    ctx.timezone,
    ctx.accessWindow,
    undefined,
    ctx.sensorWindowRequests,
  );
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
      const inventory = await new ActivitySensorRotationRepository(
        ctx.sensorStore,
        ctx.accessWindow,
        ctx.timezone,
      ).devices(window, evidence);
      return { ...inventory, continuousReplay: true as const };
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
  timelinePage: protectedProcedure
    .input(rotationTimelineInputSchema)
    .output(rotationTimelinePageSchema)
    .query(async ({ ctx, input, signal }) => {
      const window = await ownedWindow(ctx, input.id);
      const repository = new ActivitySensorRotationRepository(
        ctx.sensorStore,
        ctx.accessWindow,
        ctx.timezone,
      );
      try {
        return await repository.timelinePage(window, input.sourceId, input.cursor, signal);
      } catch (error) {
        if (signal?.aborted) {
          throw new TRPCError({ code: "CLIENT_CLOSED_REQUEST", cause: error });
        }
        throw error;
      }
    }),
});
