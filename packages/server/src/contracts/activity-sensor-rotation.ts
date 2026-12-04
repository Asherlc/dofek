import { z } from "zod";

export const maximumRotationReadings = 20_000;
export const rotationTimelinePageSeconds = 120;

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
  continuousReplay: z.literal(true).optional(),
});

const quaternionSchema = z.tuple([z.number(), z.number(), z.number(), z.number()]);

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
  orientation: quaternionSchema.optional(),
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

const timedOrientationSchema = z.object({
  offset: z.number().nonnegative(),
  orientation: quaternionSchema.refine(
    (orientation) => Math.abs(Math.hypot(...orientation) - 1) < 1e-6,
    "Expected a unit rotation quaternion",
  ),
});
const rotationEstimatorStateSchema = z.object({
  recorded: timedOrientationSchema.optional(),
  estimated: timedOrientationSchema.optional(),
  tilt: timedOrientationSchema.optional(),
});
const rotationTimelineCursorSchema = z
  .object({
    offsetSeconds: z.number().int().positive().multipleOf(rotationTimelinePageSeconds),
    state: rotationEstimatorStateSchema,
  })
  .refine(
    ({ offsetSeconds, state }) =>
      Object.values(state).every((pose) => pose === undefined || pose.offset <= offsetSeconds),
    "Orientation state must precede or match the page offset",
  );

export const rotationTimelineInputSchema = rotationReplayInputSchema
  .omit({ offsetSeconds: true })
  .extend({ cursor: rotationTimelineCursorSchema.optional() });

export const rotationTimelinePageSchema = z.object({
  sourceId: z.string(),
  frames: z.array(rotationFrameSchema).max(rotationTimelinePageSeconds * 10 + 1),
  nextCursor: rotationTimelineCursorSchema.nullable(),
});

export type RotationPose = z.infer<typeof rotationPoseSchema>;
export type RotationFrame = z.infer<typeof rotationFrameSchema>;
export type RotationEstimatorState = z.infer<typeof rotationEstimatorStateSchema>;
export type RotationTimelineCursor = z.infer<typeof rotationTimelineCursorSchema>;
