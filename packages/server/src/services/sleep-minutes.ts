/** The stage evidence behind one night's recorded time asleep. */
export interface SleepMinutesEvidence {
  providerId: string | null;
  durationMinutes: number | null;
  stagingAvailable: boolean;
  stagesMinutes: {
    deep: number | null;
    rem: number | null;
    light: number | null;
    awake: number | null;
  };
}

type ValidStages = Record<"deep" | "rem" | "light" | "awake", number>;

/** A night has stage detail only when every stage was reported. */
export function hasValidSleepStages(
  evidence: SleepMinutesEvidence,
): evidence is SleepMinutesEvidence & { stagesMinutes: ValidStages } {
  const { deep, rem, light, awake } = evidence.stagesMinutes;
  return evidence.stagingAvailable && deep != null && rem != null && light != null && awake != null;
}

export interface AsleepMinutesOptions {
  /** Derive time asleep for providers whose clock duration includes awake time. */
  useStagesForElapsedProviders?: boolean;
}

/**
 * Apple Health records time in bed, so derive time asleep from its asleep
 * stages. Fitbit's stored duration is elapsed time too, but only the dashboard
 * opts into stage-derived minutes for it; the Sleep analytics page keeps its
 * existing behavior. Other providers already exclude awake time from duration.
 */
export function asleepMinutes(
  evidence: SleepMinutesEvidence,
  options: AsleepMinutesOptions = {},
): number | null {
  const elapsedDurationProvider =
    evidence.providerId === "apple_health" ||
    (options.useStagesForElapsedProviders === true && evidence.providerId === "fitbit");
  if (!elapsedDurationProvider) return evidence.durationMinutes;
  if (!hasValidSleepStages(evidence)) return null;
  const { deep, rem, light } = evidence.stagesMinutes;
  return deep + rem + light;
}
