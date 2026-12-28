import { buildSleepDurationSelectSql } from "dofek/db/clickhouse-sleep-episodes";
import { mean, sampleStandardDeviation } from "simple-statistics";
import { z } from "zod";
import type { AccessWindow } from "../billing/entitlement.ts";
import type { HealthMetricProvenance } from "../contracts/mobile-dashboard-contracts.ts";
import { dateWindowStartString } from "../lib/date-window.ts";
import type { ActivitySensorStore } from "../repositories/activity-repository.ts";
import { asleepMinutes } from "./sleep-minutes.ts";

const sleepDurationRowSchema = z.object({
  wake_date: z.string(),
  provider_id: z.string(),
  source_providers: z.array(z.string()),
  duration_minutes: z.number().nullable(),
  staging_available: z.boolean(),
  deep_minutes: z.number().nullable(),
  rem_minutes: z.number().nullable(),
  light_minutes: z.number().nullable(),
  awake_minutes: z.number().nullable(),
});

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

export async function getSleepDurationReading(
  input: SleepDurationReadingInput,
): Promise<SleepDurationReading> {
  const startDate = dateWindowStartString(input.endDate, BASELINE_NIGHTS);
  const access = input.accessWindow;
  // Execute the duration-specific SQL query.
  const rows = await input.sensorStore.query(
    sleepDurationRowSchema,
    buildSleepDurationSelectSql(access.kind === "limited"),
    {
      userId: input.userId,
      startDate,
      endDate: input.endDate,
      analysisTimezone: input.timezone,
      ...(access.kind === "limited" && {
        accessStartDate: access.startDate,
        accessEndDate: dateWindowStartString(access.endDateExclusive, 1),
      }),
    },
  );

  const byWakeDate = new Map<string, { minutes: number; providers: Set<string> }>();
  for (const row of rows) {
    const minutes = asleepMinutes(
      {
        providerId: row.provider_id,
        durationMinutes: row.duration_minutes,
        stagingAvailable: row.staging_available,
        stagesMinutes: {
          deep: row.deep_minutes,
          rem: row.rem_minutes,
          light: row.light_minutes,
          awake: row.awake_minutes,
        },
      },
      { useStagesForElapsedProviders: true },
    );
    if (minutes === null || !Number.isFinite(minutes) || minutes < 0) continue;

    const existing = byWakeDate.get(row.wake_date);
    if (existing && existing.minutes >= minutes) continue;
    byWakeDate.set(row.wake_date, {
      minutes,
      providers: new Set(row.source_providers),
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
