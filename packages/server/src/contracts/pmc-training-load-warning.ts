import type { PmcTrainingLoadWarning } from "@dofek/training/pmc";
import { z } from "zod";

export const pmcTrainingLoadWarningSchema = z.object({
  totalCount: z.number().int().nonnegative(),
  missingPowerCount: z.number().int().nonnegative(),
  missingFtpCount: z.number().int().nonnegative(),
  otherCount: z.number().int().nonnegative(),
}) satisfies z.ZodType<PmcTrainingLoadWarning>;
