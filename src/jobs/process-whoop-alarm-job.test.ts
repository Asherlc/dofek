import type { WhoopSmartAlarmScheduleResponse } from "@dofek/whoop/types";
import { describe, expect, it, vi } from "vitest";
import { processWhoopAlarm } from "./process-whoop-alarm-job.ts";

const now = new Date("2026-11-30T14:30:00Z");
const timezone = "America/Los_Angeles";
const expectedWake = { scheduleId: "wake", at: "2026-11-30T15:00:00Z" };

function setup() {
  const upstream: WhoopSmartAlarmScheduleResponse = {
    schedule_enabled: true,
    alarm_schedule_list: [
      {
        schedule_id: "wake",
        alarm_mode: "EXACT_TIME",
        latest_wake_time: "07:00:00",
        alarm_on: true,
        scheduled_days: ["MONDAY", "TUESDAY"],
      },
    ],
  };
  const client = {
    getSmartAlarmSchedules: vi.fn(async () => upstream),
    overrideSmartAlarm: vi.fn(async () => undefined),
    saveSmartAlarmSchedule: vi.fn(async () => undefined),
    setSmartAlarmSchedulesEnabled: vi.fn(async () => undefined),
  };
  const saveSkip = vi.fn(async () => undefined);
  return { client, saveSkip };
}

describe("processWhoopAlarm", () => {
  it("sends only a temporary override and returns the following wake", async () => {
    const { client, saveSkip } = setup();
    const result = await processWhoopAlarm(
      client,
      { action: "skip", timezone, expectedWake },
      { now: () => now, expiresAt: now.valueOf() + 20_000, savedSkip: null, saveSkip },
    );
    expect(client.overrideSmartAlarm).toHaveBeenCalledExactlyOnceWith(expectedWake.at);
    expect(client.saveSmartAlarmSchedule).not.toHaveBeenCalled();
    expect(client.setSmartAlarmSchedulesEnabled).not.toHaveBeenCalled();
    expect(saveSkip).toHaveBeenCalledExactlyOnceWith(expectedWake);
    expect(result).toMatchObject({
      state: {
        nextWake: { scheduleId: "wake", at: "2026-12-01T15:00:00Z" },
        skippedWake: expectedWake,
      },
    });
  });

  it("rejects a stale expected wake before making a WHOOP write", async () => {
    const { client, saveSkip } = setup();
    const previousWake = { ...expectedWake, at: "2026-11-29T15:00:00Z" };
    const result = await processWhoopAlarm(
      client,
      {
        action: "skip",
        timezone,
        expectedWake: previousWake,
      },
      { now: () => now, expiresAt: now.valueOf() + 20_000, savedSkip: null, saveSkip },
    );
    expect(result).toEqual({ error: "scheduleChanged" });
    expect(client.overrideSmartAlarm).not.toHaveBeenCalled();
    expect(saveSkip).not.toHaveBeenCalled();
  });

  it("does not write when the request expired while reading the schedule", async () => {
    const { client, saveSkip } = setup();
    const result = await processWhoopAlarm(
      client,
      { action: "skip", timezone, expectedWake },
      {
        now: () => now,
        expiresAt: now.valueOf(),
        savedSkip: null,
        saveSkip,
      },
    );
    expect(result).toEqual({ error: "requestExpired" });
    expect(client.overrideSmartAlarm).not.toHaveBeenCalled();
  });

  it("can retry the already applied skip without suppressing another date", async () => {
    const { client, saveSkip } = setup();
    const result = await processWhoopAlarm(
      client,
      { action: "skip", timezone, expectedWake },
      { now: () => now, expiresAt: now.valueOf() + 20_000, savedSkip: expectedWake, saveSkip },
    );
    expect(result).toMatchObject({ state: { skippedWake: expectedWake } });
    expect(client.overrideSmartAlarm).not.toHaveBeenCalled();
  });
});
