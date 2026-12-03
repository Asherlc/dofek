import { z } from "zod";

export const rotationWindowSeconds = 30;
export const maximumRotationReadings = 20_000;

export const rotationDevicesInputSchema = z.object({ id: z.guid() });
export const rotationReplayInputSchema = rotationDevicesInputSchema.extend({
  sourceId: z.string().min(1).max(4096),
  offsetSeconds: z.number().int().nonnegative(),
});

export const rotationDevicesSchema = z.object({
  durationSeconds: z.number().nonnegative(),
  devices: z.array(
    z.object({
      sourceId: z.string(),
      label: z.string(),
      firstOffsetSeconds: z.number().nonnegative(),
    }),
  ),
});

const rotationPoseSchema = z.object({
  method: z.enum(["recorded", "estimated", "tilt"]),
  rollDegrees: z.number(),
  pitchDegrees: z.number(),
  headingDegrees: z.number().nullable(),
  faces: z.array(
    z.object({
      face: z.enum(["top", "bottom", "left", "right", "front", "back"]),
      points: z.string(),
    }),
  ),
});

const rotationFrameSchema = z.object({
  offsetSeconds: z.number().nonnegative(),
  pose: rotationPoseSchema.nullable(),
});

export const rotationReplaySchema = z.object({
  sourceId: z.string(),
  startOffsetSeconds: z.number().nonnegative(),
  endOffsetSeconds: z.number().nonnegative(),
  frames: z.array(rotationFrameSchema).max(301),
});

export type RotationPose = z.infer<typeof rotationPoseSchema>;
export type RotationFrame = z.infer<typeof rotationFrameSchema>;
