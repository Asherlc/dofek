import { z } from "zod";

export const maximumRotationReadings = 20_000;

export const rotationDevicesInputSchema = z.object({ id: z.guid() });
export const rotationReplayInputSchema = rotationDevicesInputSchema.extend({
  sourceId: z.string().min(1).max(4096),
  offsetSeconds: z.number().int().nonnegative(),
});

const motionDeviceIdentitySchema = z.object({
  deviceKey: z.string(),
  deviceName: z.string(),
  deviceType: z.string(),
});

/** Physical devices with one slot each; processing slots never carry replay fields. */
export const motionDeviceSchema = z.discriminatedUnion("status", [
  motionDeviceIdentitySchema.extend({ status: z.literal("processing") }),
  motionDeviceIdentitySchema.extend({
    status: z.literal("ready"),
    sourceId: z.string(),
    firstOffsetSeconds: z.number().nonnegative(),
  }),
]);

export const rotationDevicesSchema = z.object({
  durationSeconds: z.number().nonnegative(),
  devices: z.array(
    z.object({
      sourceId: z.string(),
      label: z.string(),
      firstOffsetSeconds: z.number().nonnegative(),
    }),
  ),
  motionDevices: z.array(motionDeviceSchema).optional(),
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
  /** Normalized [w, x, y, z] orientation of the displayed pose. */
  orientation: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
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
