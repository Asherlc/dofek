import { shiftDateYmd } from "@dofek/format/format";
import { median } from "simple-statistics";
import { z } from "zod";
import type { AccessWindow } from "../billing/entitlement.ts";
import { dateSchema } from "../lib/date-schema.ts";
import type { ActivitySensorStore } from "./activity-repository.ts";
import {
  analysisLocalClock,
  listSleepEpisodes,
  type SleepEpisode,
} from "./sleep-episode-analysis.ts";

const RECENT_NIGHTS = 7;
const BASELINE_NIGHTS = 28;
const MIN_RECENT_OBSERVATIONS = 5;
const MIN_BASELINE_OBSERVATIONS = 20;
const MIN_CHANGE_MINUTES = 30;
const MINUTES_PER_DAY = 1440;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_DAY = MINUTES_PER_DAY * SECONDS_PER_MINUTE;

const sleepChangeKindSchema = z.enum(["sleep_duration", "sleep_onset", "sleep_wake_time"]);

const sleepChangeWindowSchema = z.object({
  startDate: dateSchema,
  endDate: dateSchema,
  value: z.number(),
  nights: z.number().int(),
});

export const sleepChangeFindingSchema = z.object({
  id: sleepChangeKindSchema,
  category: z.literal("sleep"),
  kind: sleepChangeKindSchema,
  evidence: z.object({
    recent: sleepChangeWindowSchema,
    baseline: sleepChangeWindowSchema,
    changeMinutes: z.number(),
  }),
});

export type SleepChangeFinding = z.infer<typeof sleepChangeFindingSchema>;

export interface LoadSleepChangeFindingsInput {
  sensorStore: Pick<ActivitySensorStore, "query">;
  userId: string;
  timezone: string;
  accessWindow: AccessWindow;
  now: Date;
}

interface EpisodeFacts {
  timeAsleep: number | null;
  onsetSeconds: number | null;
  wakeSeconds: number | null;
}

function secondsOfDay(time: string): number {
  const [hours, minutes, seconds] = time.split(":");
  return Number(hours) * 3600 + Number(minutes) * SECONDS_PER_MINUTE + Number(seconds ?? 0);
}

/**
 * Median on a 24-hour circle, in seconds. The circular mean supplies an unwrapping
 * anchor so values just either side of midnight stay adjacent; antipodal sets fall
 * back to the smallest value for a deterministic anchor. The result is [0, 86400).
 */
function circularMedian(values: number[]): number {
  let sin = 0;
  let cos = 0;
  for (const value of values) {
    const angle = (value / SECONDS_PER_DAY) * 2 * Math.PI;
    sin += Math.sin(angle);
    cos += Math.cos(angle);
  }
  const anchor =
    Math.hypot(sin, cos) < 1e-9
      ? Math.min(...values)
      : (((Math.atan2(sin, cos) * SECONDS_PER_DAY) / (2 * Math.PI)) % SECONDS_PER_DAY) +
        SECONDS_PER_DAY;
  const unwrapped = values.map(
    (value) =>
      value + SECONDS_PER_DAY * Math.round(((anchor % SECONDS_PER_DAY) - value) / SECONDS_PER_DAY),
  );
  const result = median(unwrapped);
  return ((result % SECONDS_PER_DAY) + SECONDS_PER_DAY) % SECONDS_PER_DAY;
}

/** Clock deltas are measured in seconds, so a 29m59s shift never rounds up to 30. */
function clockChangeMinutes(recentSeconds: number, baselineSeconds: number): number {
  let change = recentSeconds - baselineSeconds;
  if (change > SECONDS_PER_DAY / 2) change -= SECONDS_PER_DAY;
  if (change < -SECONDS_PER_DAY / 2) change += SECONDS_PER_DAY;
  return change / SECONDS_PER_MINUTE;
}

function episodeFacts(episode: SleepEpisode, timezone: string): EpisodeFacts {
  const evidence = episode.timing.sleep_onset;
  // Canonical late-workout policy: the evidence member's duration when an evidence
  // object exists, otherwise the selected source's known time-asleep duration.
  const duration = evidence ? evidence.duration_minutes : episode.knownTimeAsleepMinutes;
  return {
    timeAsleep: duration !== null && duration > 0 ? duration : null,
    onsetSeconds: evidence
      ? secondsOfDay(analysisLocalClock(evidence.timestamp, timezone).time)
      : null,
    wakeSeconds: episode.timing.local_wake_time
      ? secondsOfDay(episode.timing.local_wake_time)
      : null,
  };
}

/** Longest elapsed duration wins; ties break on earliest start, then session id. */
function isBetterEpisode(candidate: SleepEpisode, incumbent: SleepEpisode): boolean {
  const candidateElapsed = candidate.timing.elapsed_minutes ?? 0;
  const incumbentElapsed = incumbent.timing.elapsed_minutes ?? 0;
  if (candidateElapsed !== incumbentElapsed) return candidateElapsed > incumbentElapsed;
  const startOrder = candidate.timing.started_at.localeCompare(incumbent.timing.started_at);
  if (startOrder !== 0) return startOrder < 0;
  return (
    candidate.timing.selected_session_id.localeCompare(incumbent.timing.selected_session_id) < 0
  );
}

function canonicalByWakeDate(
  episodes: readonly SleepEpisode[],
  startDate: string,
  endDate: string,
  evaluationTimeMs: number,
): Map<string, SleepEpisode> {
  const selected = new Map<string, SleepEpisode>();
  for (const episode of episodes) {
    if (episode.timing.is_nap) continue;
    const endedAt = episode.timing.ended_at;
    // A record ending after evaluation is not complete yet, so none of its
    // evidence can qualify for any metric.
    if (endedAt === null || Date.parse(endedAt) > evaluationTimeMs) continue;
    if (episode.date < startDate || episode.date > endDate) continue;
    const incumbent = selected.get(episode.date);
    if (!incumbent || isBetterEpisode(episode, incumbent)) selected.set(episode.date, episode);
  }
  return selected;
}

type ChangeKind = z.infer<typeof sleepChangeKindSchema>;

interface Candidate {
  kind: ChangeKind;
  recentValues: number[];
  baselineValues: number[];
  aggregate: (values: number[]) => number;
  change: (recent: number, baseline: number) => number;
  toMinutes: (value: number) => number;
}

function findingFor(
  kind: ChangeKind,
  recentValues: number[],
  baselineValues: number[],
  aggregate: (values: number[]) => number,
  change: (recent: number, baseline: number) => number,
  toMinutes: (value: number) => number,
  window: {
    recentStart: string;
    today: string;
    baselineStart: string;
    baselineEnd: string;
  },
): SleepChangeFinding | null {
  if (
    recentValues.length < MIN_RECENT_OBSERVATIONS ||
    baselineValues.length < MIN_BASELINE_OBSERVATIONS
  ) {
    return null;
  }
  const recentMedian = aggregate(recentValues);
  const baselineMedian = aggregate(baselineValues);
  const changeMinutes = change(recentMedian, baselineMedian);
  if (Math.abs(changeMinutes) < MIN_CHANGE_MINUTES) return null;
  return {
    id: kind,
    category: "sleep",
    kind,
    evidence: {
      recent: {
        startDate: window.recentStart,
        endDate: window.today,
        value: toMinutes(recentMedian),
        nights: recentValues.length,
      },
      baseline: {
        startDate: window.baselineStart,
        endDate: window.baselineEnd,
        value: toMinutes(baselineMedian),
        nights: baselineValues.length,
      },
      changeMinutes,
    },
  };
}

export async function loadSleepChangeFindings(
  input: LoadSleepChangeFindingsInput,
): Promise<SleepChangeFinding[]> {
  const today = analysisLocalClock(input.now.toISOString(), input.timezone).date;
  const recentStart = shiftDateYmd(today, -(RECENT_NIGHTS - 1));
  const baselineEnd = shiftDateYmd(today, -RECENT_NIGHTS);
  const baselineStart = shiftDateYmd(today, -(RECENT_NIGHTS + BASELINE_NIGHTS - 1));

  if (
    input.accessWindow.kind === "limited" &&
    (input.accessWindow.startDate > baselineStart || input.accessWindow.endDateExclusive <= today)
  ) {
    return [];
  }

  const episodes = await listSleepEpisodes(input.sensorStore, {
    userId: input.userId,
    startDate: baselineStart,
    endDate: today,
    profileTimezone: input.timezone,
    analysisTimezone: input.timezone,
    ...(input.accessWindow.kind === "limited" && {
      access: { startDate: baselineStart, endDate: today, timezone: input.timezone },
    }),
  });

  const canonical = canonicalByWakeDate(episodes, baselineStart, today, input.now.getTime());
  const facts = new Map(
    [...canonical].map(([date, episode]) => [date, episodeFacts(episode, input.timezone)]),
  );
  const recentDates = Array.from({ length: RECENT_NIGHTS }, (_, index) =>
    shiftDateYmd(today, -(RECENT_NIGHTS - 1 - index)),
  );
  const baselineDates = Array.from({ length: BASELINE_NIGHTS }, (_, index) =>
    shiftDateYmd(baselineStart, index),
  );
  const valuesFor = (dates: readonly string[], pick: (entry: EpisodeFacts) => number | null) =>
    dates.flatMap((date) => {
      const entry = facts.get(date);
      const value = entry ? pick(entry) : null;
      return value === null ? [] : [value];
    });
  const window = { recentStart, today, baselineStart, baselineEnd };
  const identity = (value: number): number => value;
  const secondsToMinutes = (value: number): number => value / SECONDS_PER_MINUTE;
  const candidates: Candidate[] = [
    {
      kind: "sleep_duration",
      recentValues: valuesFor(recentDates, (entry) => entry.timeAsleep),
      baselineValues: valuesFor(baselineDates, (entry) => entry.timeAsleep),
      aggregate: median,
      change: (recent, baseline) => recent - baseline,
      toMinutes: identity,
    },
    {
      kind: "sleep_onset",
      recentValues: valuesFor(recentDates, (entry) => entry.onsetSeconds),
      baselineValues: valuesFor(baselineDates, (entry) => entry.onsetSeconds),
      aggregate: circularMedian,
      change: clockChangeMinutes,
      toMinutes: secondsToMinutes,
    },
    {
      kind: "sleep_wake_time",
      recentValues: valuesFor(recentDates, (entry) => entry.wakeSeconds),
      baselineValues: valuesFor(baselineDates, (entry) => entry.wakeSeconds),
      aggregate: circularMedian,
      change: clockChangeMinutes,
      toMinutes: secondsToMinutes,
    },
  ];

  return candidates.flatMap((candidate) => {
    const finding = findingFor(
      candidate.kind,
      candidate.recentValues,
      candidate.baselineValues,
      candidate.aggregate,
      candidate.change,
      candidate.toMinutes,
      window,
    );
    return finding ? [finding] : [];
  });
}
