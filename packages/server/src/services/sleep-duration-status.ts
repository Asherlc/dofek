import { mean, sampleStandardDeviation } from "simple-statistics";
import type { AccessWindow } from "../billing/entitlement.ts";
import type { HealthMetricProvenance } from "../contracts/mobile-dashboard-contracts.ts";
import { dateWindowStartString } from "../lib/date-window.ts";
import type { ActivitySensorStore } from "../repositories/activity-repository.ts";
import { listSleepEpisodes } from "../repositories/sleep-episode-analysis.ts";
import { asleepMinutes } from "./sleep-minutes.ts";

/** Number of prior nights compared with the current wake date. */
const BASELINE_NIGHTS = 30;

export interface SleepDurationReadingInput {
  sensorStore: ActivitySensorStore;
  userId: string;
  timezone: string;
  accessWindow: AccessWindow;
  endDate: string;
}

export interface SleepDurationReading {
  value: number | null;
  baseline: number | null;
  sampleDeviation: number | null;
  observedDays: number;
  provenance: HealthMetricProvenance;
}

/**
 * Wake-date-attributed time asleep for the dashboard card. The episode reader
 * already bounds the wake-date range and excludes naps; unfinished nights are
 * dropped here, each wake date keeps its longest observed duration, and the
 * billing access window bounds both the reading and its baseline.
 */
export async function getSleepDurationReading(
  input: SleepDurationReadingInput,
): Promise<SleepDurationReading> {
  const startDate = dateWindowStartString(input.endDate, BASELINE_NIGHTS);
  const access = input.accessWindow;
  const limitedAccess =
    access.kind === "limited"
      ? {
          startDate: access.startDate,
          endDate: dateWindowStartString(access.endDateExclusive, 1),
          timezone: input.timezone,
        }
      : undefined;
  const episodes = await listSleepEpisodes(input.sensorStore, {
    userId: input.userId,
    startDate,
    endDate: input.endDate,
    profileTimezone: input.timezone,
    alignToProfileTimezone: true,
    recordedAsleepOnly: true,
    ...(limitedAccess && { access: limitedAccess }),
  });

  const byWakeDate = new Map<string, { minutes: number; providers: Set<string> }>();
  for (const episode of episodes) {
    if (episode.timing.ended_at === null) continue;
    const minutes = asleepMinutes(
      {
        providerId: episode.timing.source_provider,
        durationMinutes: episode.duration_minutes,
        stagingAvailable: episode.staging_available,
        stagesMinutes: episode.stages_minutes,
      },
      { useStagesForElapsedProviders: true },
    );
    if (minutes === null || !Number.isFinite(minutes) || minutes < 0) continue;
    const date = episode.date;
    const existing = byWakeDate.get(date);
    if (existing && existing.minutes >= minutes) continue;
    byWakeDate.set(date, {
      minutes,
      providers: new Set([...episode.timing.source_providers, episode.timing.source_provider]),
    });
  }

  const currentEntry = byWakeDate.get(input.endDate);
  const value = currentEntry?.minutes ?? null;
  const priorEntries = [...byWakeDate.entries()]
    .filter(([date]) => date < input.endDate)
    .sort(([first], [second]) => first.localeCompare(second));
  const priorValues = priorEntries.map(([, entry]) => entry.minutes);
  const baseline = priorValues.length > 0 ? mean(priorValues) : null;
  const sampleDeviation = priorValues.length > 1 ? sampleStandardDeviation(priorValues) : null;
  const latestPrior = priorEntries.at(-1);
  const latestEntry = currentEntry ?? latestPrior?.[1];

  return {
    value,
    baseline,
    sampleDeviation,
    observedDays: priorValues.length,
    provenance: {
      latestDate: currentEntry ? input.endDate : (latestPrior?.[0] ?? null),
      sourceProviders: latestEntry
        ? [...latestEntry.providers].sort((first, second) => first.localeCompare(second))
        : [],
      observedDays: priorValues.length,
      windowDays: BASELINE_NIGHTS,
    },
  };
}
