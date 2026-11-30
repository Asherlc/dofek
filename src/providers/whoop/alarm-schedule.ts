/// <reference lib="esnext.temporal" />

import type { WhoopSmartAlarmScheduleResponse } from "@dofek/whoop/types";
import { z } from "zod";
import { isGeographicTimezone } from "../../db/home-timezone.ts";

const alarmWeekdaySchema = z.enum([
  "MONDAY",
  "TUESDAY",
  "WEDNESDAY",
  "THURSDAY",
  "FRIDAY",
  "SATURDAY",
  "SUNDAY",
]);

const alarmTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/);

export const whoopAlarmTimezoneSchema = z.string().refine(isGeographicTimezone);
export const whoopAlarmWakeSchema = z.object({
  scheduleId: z.string().min(1),
  at: z.iso.datetime(),
});

export const whoopAlarmScheduleSchema = z.object({
  id: z.string().min(1),
  wakeTime: alarmTimeSchema,
  enabled: z.boolean(),
  days: z.array(alarmWeekdaySchema).min(1).max(7),
});

export const whoopAlarmStateSchema = z.object({
  enabled: z.boolean(),
  schedules: z.array(whoopAlarmScheduleSchema),
  nextWake: whoopAlarmWakeSchema.nullable(),
  skippedWake: whoopAlarmWakeSchema.nullable(),
  canSkip: z.boolean(),
  hasOtherActiveAlarms: z.boolean(),
});

export type WhoopAlarmWake = z.infer<typeof whoopAlarmWakeSchema>;
export type WhoopAlarmState = z.infer<typeof whoopAlarmStateSchema>;
type WhoopAlarmSchedule = z.infer<typeof whoopAlarmScheduleSchema>;

export function whoopAlarmSkipKey(userId: string): string {
  return `whoop:alarm-skip:${userId}`;
}

function nextOccurrence(
  schedule: WhoopAlarmSchedule,
  localNow: Temporal.ZonedDateTime,
  skippedWake: WhoopAlarmWake | null,
): WhoopAlarmWake | null {
  const wakeTime = Temporal.PlainTime.from(schedule.wakeTime);
  const today = localNow.toPlainDate();
  const now = localNow.toInstant();
  const horizonDays = skippedWake ? 14 : 7;
  for (let offset = 0; offset <= horizonDays; offset += 1) {
    const date = today.add({ days: offset });
    const weekday = alarmWeekdaySchema.options[date.dayOfWeek - 1];
    if (!weekday || !schedule.days.includes(weekday)) continue;
    const instant = date
      .toZonedDateTime({ timeZone: localNow.timeZoneId, plainTime: wakeTime })
      .toInstant();
    const at = instant.toString({ smallestUnit: "second" });
    if (Temporal.Instant.compare(instant, now) <= 0 || at === skippedWake?.at) continue;
    return { scheduleId: schedule.id, at };
  }
  return null;
}

export function whoopAlarmState(
  upstream: WhoopSmartAlarmScheduleResponse,
  timezone: string,
  now: Date,
  savedSkip: WhoopAlarmWake | null,
): WhoopAlarmState {
  const schedules: WhoopAlarmSchedule[] = [];
  let hasOtherActiveAlarms = false;
  for (const schedule of upstream.alarm_schedule_list) {
    const parsed = whoopAlarmScheduleSchema.safeParse({
      id: schedule.schedule_id,
      wakeTime: schedule.latest_wake_time,
      enabled: schedule.alarm_on,
      days: schedule.scheduled_days,
    });
    if (schedule.alarm_mode === "EXACT_TIME" && parsed.success) {
      schedules.push(parsed.data);
    } else if (schedule.alarm_on && schedule.alarm_mode !== "NO_ALARM") {
      hasOtherActiveAlarms ||= upstream.schedule_enabled;
    }
  }
  const skippedWake = savedSkip && Date.parse(savedSkip.at) > now.valueOf() ? savedSkip : null;
  const localNow = Temporal.Instant.fromEpochMilliseconds(now.valueOf()).toZonedDateTimeISO(
    timezone,
  );
  const upcoming = upstream.schedule_enabled
    ? schedules
        .filter((schedule) => schedule.enabled)
        .flatMap((schedule) => nextOccurrence(schedule, localNow, skippedWake) ?? [])
        .sort((first, second) => first.at.localeCompare(second.at))
    : [];

  const nextWake = upcoming[0] ?? null;
  return {
    enabled: upstream.schedule_enabled,
    schedules,
    skippedWake,
    nextWake,
    hasOtherActiveAlarms,
    canSkip:
      nextWake !== null &&
      skippedWake === null &&
      !hasOtherActiveAlarms &&
      upcoming[1]?.at !== nextWake.at,
  };
}
