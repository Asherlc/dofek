/**
 * Performance Management Chart (PMC) domain logic.
 *
 * Pure TRIMP calculation and power-based performance-management contracts. No database or infrastructure dependencies.
 * Shared between web and iOS via @dofek/training.
 */

import { z } from "zod";

export interface PmcDataPoint {
  date: string;
  load: number;
  ctl: number;
  atl: number;
  tsb: number;
}

export interface TssModelInfo {
  ftp: number | null;
}

export const pmcTrainingLoadWarningSchema = z.object({
  totalCount: z.number().int().nonnegative(),
  missingPowerCount: z.number().int().nonnegative(),
  missingFtpCount: z.number().int().nonnegative(),
  otherCount: z.number().int().nonnegative(),
});

export type PmcTrainingLoadWarning = z.infer<typeof pmcTrainingLoadWarningSchema>;

export interface PmcChartResult {
  data: PmcDataPoint[];
  model: TssModelInfo;
  trainingLoadWarning: PmcTrainingLoadWarning | null;
}

export type PmcTrainingLoadWarningReasonKind = "missingFtp" | "missingPower" | "other";

export interface PmcTrainingLoadWarningReason {
  kind: PmcTrainingLoadWarningReasonKind;
  text: string;
}

export function formatPmcTrainingLoadWarning(warning: PmcTrainingLoadWarning): {
  heading: string;
  reasons: PmcTrainingLoadWarningReason[];
  scopeNote: string;
} {
  const heading = `Training load unavailable for ${warning.totalCount} ${warning.totalCount === 1 ? "ride" : "rides"}`;
  const reasons: PmcTrainingLoadWarningReason[] = [];
  if (warning.missingFtpCount > 0) {
    reasons.push({
      kind: "missingFtp",
      text:
        warning.missingFtpCount === 1
          ? "1 ride has power but no functional threshold power (FTP) for its ride date. Set an FTP effective on or before that ride date in Cycling FTP settings."
          : `${warning.missingFtpCount} rides have power but no functional threshold power (FTP) for their ride dates. Set an FTP effective on or before each ride date in Cycling FTP settings.`,
    });
  }
  if (warning.missingPowerCount > 0) {
    reasons.push({
      kind: "missingPower",
      text:
        warning.missingPowerCount === 1
          ? "1 ride is missing usable power data. Check whether the original recordings include power in watts."
          : `${warning.missingPowerCount} rides are missing usable power data. Check whether the original recordings include power in watts.`,
    });
  }
  if (warning.otherCount > 0) {
    reasons.push({
      kind: "other",
      text:
        warning.otherCount === 1
          ? "1 ride is missing other data needed to calculate training load."
          : `${warning.otherCount} rides are missing other data needed to calculate training load.`,
    });
  }
  return {
    heading,
    reasons,
    scopeNote:
      "The chart uses rides from before the selected range, so the count may include earlier rides.",
  };
}

/**
 * Compute Bannister TRIMP for an activity.
 *
 * TRIMP = duration_minutes * deltaHR_ratio * genderFactor * e^(exponent * deltaHR_ratio)
 *   where deltaHR_ratio = (avg_hr - resting_hr) / (max_hr - resting_hr)
 *
 * genderFactor and exponent default to 0.64 and 1.92 (Bannister generic)
 * but can be personalized per user.
 */
export function computeTrimp(
  durationMin: number,
  avgHr: number,
  maxHr: number,
  restingHr: number,
  genderFactor = 0.64,
  exponent = 1.92,
): number {
  if (maxHr <= restingHr || durationMin <= 0) return 0;
  const deltaHrRatio = (avgHr - restingHr) / (maxHr - restingHr);
  if (deltaHrRatio <= 0) return 0;
  return durationMin * deltaHrRatio * genderFactor * Math.exp(exponent * deltaHrRatio);
}
