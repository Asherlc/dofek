import { expect, it, vi } from "vitest";
import type { ClimbingLogEntryDetail } from "../contracts/climbing-log-contracts.ts";
import { ClimbingActivityLogEntryRepository } from "./climbing-activity-log-entry-repository.ts";
import {
  climbingAttemptFixture,
  climbingGradeSortFixtures,
  climbingLogDatabaseFixture,
  climbingLogEntryFixture,
} from "./climbing-test-helpers.ts";

function repository(logs: ClimbingLogEntryDetail[]) {
  const execute = vi.fn().mockResolvedValue(logs.map(climbingLogDatabaseFixture));
  return new ClimbingActivityLogEntryRepository(
    { execute },
    "20000000-0000-4000-8000-000000000002",
    "UTC",
  );
}

it("normalizes FIT split details and sorts numeric ordinals ahead of grade-ordered logs", async () => {
  const activityId = "233f492b-29f7-4c4e-8aa1-1a1fdffd7e26";
  const splits = [10, 2, 1].map((ordinal) => {
    const entry = climbingLogEntryFixture({
      id: `30000000-0000-4000-8000-0000000000${String(ordinal).padStart(2, "0")}`,
      activityId,
      providerId: "fit-file",
      externalId: `fit:climb:${activityId}:${ordinal}`,
      title: `Climb ${ordinal}`,
      discipline: "rock_climbing",
      reportedGrades: [{ system: "v_scale", value: ordinal === 10 ? "V9" : "V1" }],
      raw: {
        total_timer_time: 12,
        num_falls: 0,
        climb_send: 1,
        start_time: "2026-11-10T12:00:00Z",
        end_time: "2026-11-10T12:00:15Z",
      },
    });
    entry.attempts = [climbingAttemptFixture(entry.id, { outcome: "completed" })];
    return entry;
  });
  const { sortRows, sortedRows } = climbingGradeSortFixtures();
  const result = (await repository([...sortRows, ...splits]).getActivityLogEntries(activityId)).map(
    (row) => row.toDetail(),
  );
  expect(result.map((row) => row.id)).toEqual([
    ...splits
      .slice()
      .reverse()
      .map((row) => row.id),
    ...sortedRows.map((row) => row.id),
  ]);
  expect(result[0]).toMatchObject({
    raw: null,
    splitDetails: { activeSeconds: 12, falls: 0, outcome: "Sent" },
    chartAnnotations: [
      { startedAt: "2026-11-10T12:00:00.000Z", endedAt: "2026-11-10T12:00:15.000Z" },
    ],
  });
});

it.each([
  ["completed", 1, "Sent"],
  ["completed", undefined, "Completed"],
  ["completed", 0, null],
  ["failed", 1, null],
  ["failed", 0, "Attempted"],
  [null, 1, null],
] as const)(
  "projects detached Garmin split outcome %s and send %s as %s",
  async (outcome, send, expected) => {
    const entry = climbingLogEntryFixture({
      providerId: "garmin",
      externalId: "fit:climb:233f492b-29f7-4c4e-8aa1-1a1fdffd7e26:1",
      raw: send === undefined ? { num_falls: 0 } : { num_falls: 0, climb_send: send },
    });
    entry.attempts = [climbingAttemptFixture(entry.id, { outcome })];
    const [result] = await repository([entry]).getLogEntries([entry.id]);
    expect(result?.toDetail()).toMatchObject({
      raw: null,
      splitDetails: { activeSeconds: null, falls: 0, outcome: expected },
    });
  },
);
