import { z } from "zod";

const nativeCoordinateSchema = z
  .string()
  .regex(/^(0|[1-9]\d*)$/)
  .refine((value) => BigInt(value) <= 9223372036854775807n);

export const metricStreamPositionSchema = z.strictObject({
  transport: z.literal("kafka"),
  epoch: z.string().min(1),
  topic: z.string().min(1),
  partition: z.number().int().nonnegative().max(2147483647),
  offset: nativeCoordinateSchema,
});

export type MetricStreamPosition = z.infer<typeof metricStreamPositionSchema>;
