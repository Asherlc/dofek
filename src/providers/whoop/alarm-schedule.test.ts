import type { WhoopSmartAlarmSchedule } from "@dofek/whoop/types";
import { describe, expect, it } from "vitest";
import {
  whoopAlarmScheduleSchema,
  whoopAlarmState,
  whoopAlarmWakeSchema,
} from "./alarm-schedule.ts";

const timezone = "America/Los_Angeles";
const now = new Date("2026-11-30T14:30:00Z");
const weekdays = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"];
const schedule: WhoopSmartAlarmSchedule = {
  schedule_id: "wake",
  alarm_mode: "EXACT_TIME",
  latest_wake_time: "07:00:00",
  alarm_on: true,
  scheduled_days: weekdays,
};

describe("whoopAlarmState", () => {
  it("keeps the weekday schedule and advances one occurrence after a skip", () => {
    const schedules = { schedule_enabled: true, alarm_schedule_list: [schedule] };
    const before = whoopAlarmState(schedules, timezone, now, null);
    expect(before.nextWake).toEqual({ scheduleId: "wake", at: "2026-11-30T15:00:00Z" });
    expect(before.canSkip).toBe(true);
    const after = whoopAlarmState(schedules, timezone, now, before.nextWake);
    expect(after.nextWake).toEqual({ scheduleId: "wake", at: "2026-12-01T15:00:00Z" });
    expect(after.skippedWake).toEqual(before.nextWake);
    expect(after.schedules[0]).toMatchObject({ enabled: true, days: weekdays });
  });

  it("handles a nonconsecutive repeat across the daylight savings change", () => {
    const saturday = new Date("2026-03-07T14:00:00Z");
    const schedules = {
      schedule_enabled: true,
      alarm_schedule_list: [{ ...schedule, scheduled_days: ["SATURDAY", "MONDAY"] }],
    };
    const state = whoopAlarmState(schedules, timezone, saturday, {
      scheduleId: "wake",
      at: "2026-03-07T15:00:00Z",
    });
    expect(state.nextWake?.at).toBe("2026-03-09T14:00:00Z");
  });

  it("advances through a full week when the skipped wake is the only repeat day", () => {
    const sunday = new Date("2026-11-29T18:00:00Z");
    const schedules = {
      schedule_enabled: true,
      alarm_schedule_list: [{ ...schedule, scheduled_days: ["MONDAY"] }],
    };
    const next = whoopAlarmState(schedules, timezone, sunday, {
      scheduleId: "wake",
      at: "2026-11-30T15:00:00Z",
    });
    expect(next.nextWake?.at).toBe("2026-12-07T15:00:00Z");
  });

  it("ignores expired overrides and keeps disabled schedules editable", () => {
    const schedules = { schedule_enabled: false, alarm_schedule_list: [schedule] };
    const state = whoopAlarmState(schedules, timezone, now, {
      scheduleId: "wake",
      at: "2026-11-29T15:00:00Z",
    });
    expect(state.schedules).toHaveLength(1);
    expect(state.nextWake).toBeNull();
    expect(state.skippedWake).toBeNull();
    expect(state.canSkip).toBe(false);
  });

  it("does not override when an active smart mode could be affected", () => {
    const state = whoopAlarmState(
      {
        schedule_enabled: true,
        alarm_schedule_list: [
          schedule,
          { ...schedule, schedule_id: "smart", alarm_mode: "SLEEP_GOAL" },
        ],
      },
      timezone,
      now,
      null,
    );
    expect(state.nextWake).toEqual({ scheduleId: "wake", at: "2026-11-30T15:00:00Z" });
    expect(state.canSkip).toBe(false);
  });

  it("selects the earliest enabled alarm and blocks skipping simultaneous alarms", () => {
    const schedules = {
      schedule_enabled: true,
      alarm_schedule_list: [
        { ...schedule, schedule_id: "later", latest_wake_time: "08:00:00" },
        schedule,
        { ...schedule, schedule_id: "disabled", alarm_on: false, latest_wake_time: "06:45:00" },
        { ...schedule, schedule_id: "none", alarm_mode: "NO_ALARM" },
      ],
    };
    const nextWake = { scheduleId: "wake", at: "2026-11-30T15:00:00Z" };
    expect(whoopAlarmState(schedules, timezone, now, null)).toMatchObject({
      nextWake,
      hasOtherActiveAlarms: false,
      canSkip: true,
    });
    schedules.alarm_schedule_list.push({ ...schedule, schedule_id: "simultaneous" });
    expect(whoopAlarmState(schedules, timezone, now, null)).toMatchObject({
      nextWake,
      hasOtherActiveAlarms: false,
      canSkip: false,
    });
  });

  it("moves to the next occurrence when the saved skip and wake are exactly due", () => {
    const due = { scheduleId: "wake", at: "2026-11-30T15:00:00Z" };
    expect(
      whoopAlarmState(
        { schedule_enabled: true, alarm_schedule_list: [schedule] },
        timezone,
        new Date(due.at),
        due,
      ),
    ).toMatchObject({
      skippedWake: null,
      nextWake: { scheduleId: "wake", at: "2026-12-01T15:00:00Z" },
      canSkip: true,
    });
  });

  it("ignores disabled smart alarms and reports other active alarms only when globally enabled", () => {
    const smartAlarm = { ...schedule, alarm_mode: "SLEEP_GOAL" };
    expect(
      whoopAlarmState(
        {
          schedule_enabled: true,
          alarm_schedule_list: [schedule, { ...smartAlarm, alarm_on: false }],
        },
        timezone,
        now,
        null,
      ),
    ).toMatchObject({ hasOtherActiveAlarms: false, canSkip: true });
    expect(
      whoopAlarmState(
        { schedule_enabled: false, alarm_schedule_list: [schedule, smartAlarm] },
        timezone,
        now,
        null,
      ),
    ).toMatchObject({ hasOtherActiveAlarms: false, canSkip: false });
  });
});

describe("WHOOP alarm schemas", () => {
  const valid = { id: "wake", wakeTime: "23:59:59", enabled: true, days: weekdays };

  it.each([
    { id: "" },
    { wakeTime: "7:00:00" },
    { wakeTime: "24:00:00" },
    { wakeTime: "07:60:00" },
    { wakeTime: "07:00:60" },
    { days: [] },
    { days: Array.from({ length: 8 }, () => "MONDAY") },
  ])("rejects an invalid recurring schedule %j", (input) => {
    expect(whoopAlarmScheduleSchema.safeParse({ ...valid, ...input }).success).toBe(false);
  });

  it("keeps a valid late wake and a Sunday repeat", () => {
    const sunday = { ...valid, days: ["SUNDAY"] };
    expect(whoopAlarmScheduleSchema.parse(sunday)).toEqual(sunday);
  });

  it("requires an ID and an ISO timestamp on a wake", () => {
    expect(
      whoopAlarmWakeSchema.safeParse({ scheduleId: "", at: "2026-12-01T15:00:00Z" }).success,
    ).toBe(false);
    expect(whoopAlarmWakeSchema.safeParse({ scheduleId: "wake", at: "tomorrow" }).success).toBe(
      false,
    );
  });
});
