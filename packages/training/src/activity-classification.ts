import { z } from "zod";
import {
  ACTIVITY_MODALITIES,
  type ActivityClassification,
  CANONICAL_ACTIVITY_TYPES,
} from "./activity-types.ts";

export const activityClassificationSchema = z.object({
  canonicalType: z.enum(CANONICAL_ACTIVITY_TYPES),
  modality: z.enum(ACTIVITY_MODALITIES).nullable(),
}) satisfies z.ZodType<ActivityClassification>;
