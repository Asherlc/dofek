import type { WhoopSmartAlarmSchedule } from "@dofek/whoop/types";
import { describe, expect, it } from "vitest";
import { whoopAlarmState } from "./alarm-schedule.ts";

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
});
