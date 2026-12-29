import { shiftDateYmd } from "@dofek/format/format";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { TEST_USER_ID } from "../../../../src/db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import type { AccessWindow } from "../billing/entitlement.ts";
import {
  createClickHouseTestSleepEpisodeStore,
  syncClickHouseTestSleepEpisodeStore,
} from "../routers/clickhouse-integration-test-helpers.ts";
import type { ActivitySensorStore } from "./activity-repository.ts";
import { loadSleepChangeFindings, type SleepChangeFinding } from "./sleep-change-findings.ts";
import { listSleepEpisodes } from "./sleep-episode-analysis.ts";

const today = "2026-04-18";
const recentStart = "2026-04-12";
const baselineStart = "2026-03-15";
const baselineEnd = "2026-04-11";
const now = new Date("2026-04-18T12:00:00.000Z");
const fullAccess: AccessWindow = { kind: "full", paid: true, reason: "paid_grant" };

const mainPrefix = "00000000-0000-4000-8000-00000001";
const duplicateId = "00000000-0000-4000-8000-000000020001";
const napId = "00000000-0000-4000-8000-000000020002";
const incompleteId = "00000000-0000-4000-8000-000000020003";
const beforeRangeId = "00000000-0000-4000-8000-000000020004";
const afterRangeId = "00000000-0000-4000-8000-000000020005";
const futureEndedId = "00000000-0000-4000-8000-000000020006";
const duplicateDate = "2026-04-15";

function uuid(suffix: number): string {
  return `${mainPrefix}${String(suffix).padStart(4, "0")}`;
}

interface SeedRow {
  id: string;
  externalId: string;
  startedAt: string;
  endedAt: string | null;
  durationMinutes: number | null;
  sleepType?: "sleep" | "nap";
  isNap?: boolean;
}

function expectedFindings(): SleepChangeFinding[] {
  return [
    {
      id: "sleep_duration",
      category: "sleep",
      kind: "sleep_duration",
      evidence: {
        recent: { startDate: recentStart, endDate: today, value: 510, nights: 7 },
        baseline: { startDate: baselineStart, endDate: baselineEnd, value: 480, nights: 28 },
        changeMinutes: 30,
      },
    },
    {
      id: "sleep_onset",
      category: "sleep",
      kind: "sleep_onset",
      evidence: {
        recent: { startDate: recentStart, endDate: today, value: 1410, nights: 7 },
        baseline: { startDate: baselineStart, endDate: baselineEnd, value: 1380, nights: 28 },
        changeMinutes: 30,
      },
    },
    {
      id: "sleep_wake_time",
      category: "sleep",
      kind: "sleep_wake_time",
      evidence: {
        recent: { startDate: recentStart, endDate: today, value: 480, nights: 7 },
        baseline: { startDate: baselineStart, endDate: baselineEnd, value: 420, nights: 28 },
        changeMinutes: 60,
      },
    },
  ];
}

/**
 * Real-engine coverage for the canonical sleep range: one reconciled episode per
 * wake date, with naps, incomplete records, duplicates and out-of-range nights
 * excluded from the 35-day comparison.
 */
describe("loadSleepChangeFindings canonical range", () => {
  let context: TestContext;
  let sensorStore: ActivitySensorStore;

  beforeAll(async () => {
    context = await setupTestDatabase();
    await context.db.execute(sql`
      INSERT INTO fitness.provider (id, name)
      VALUES ('polar', 'Polar')
      ON CONFLICT DO NOTHING
    `);
    await context.db.execute(sql`
      INSERT INTO fitness.provider_priority (provider_id, priority, sleep_priority)
      VALUES ('polar', 1, 1)
      ON CONFLICT (provider_id) DO UPDATE SET sleep_priority = excluded.sleep_priority
    `);

    const rows: SeedRow[] = Array.from({ length: 35 }, (_, index) => {
      const wakeDate = shiftDateYmd(today, index - 34);
      const recent = index >= 28;
      return {
        id: uuid(index + 1),
        externalId: `canonical-${wakeDate}`,
        startedAt: `${shiftDateYmd(wakeDate, -1)}T${recent ? "23:30" : "23:00"}:00.000Z`,
        endedAt: `${wakeDate}T${recent ? "08:00" : "07:00"}:00.000Z`,
        durationMinutes: recent ? 510 : 480,
      };
    });
    // Same wake date as a canonical night: a shorter completed main record, a
    // nap, and an incomplete record. Only the longest completed main record wins.
    rows.push(
      {
        id: duplicateId,
        externalId: "shorter-duplicate",
        startedAt: `${duplicateDate}T04:00:00.000Z`,
        endedAt: `${duplicateDate}T05:00:00.000Z`,
        durationMinutes: 60,
      },
      {
        id: napId,
        externalId: "long-nap",
        startedAt: `${duplicateDate}T08:30:00.000Z`,
        endedAt: `${duplicateDate}T10:00:00.000Z`,
        durationMinutes: 90,
        sleepType: "nap",
        isNap: true,
      },
      {
        id: incompleteId,
        externalId: "incomplete",
        startedAt: `${duplicateDate}T11:00:00.000Z`,
        endedAt: null,
        durationMinutes: null,
      },
    );
    // Extreme values just outside the comparison window must not move any median.
    rows.push(
      {
        id: beforeRangeId,
        externalId: "before-range",
        startedAt: `${shiftDateYmd(baselineStart, -2)}T23:30:00.000Z`,
        endedAt: `${shiftDateYmd(baselineStart, -1)}T08:00:00.000Z`,
        durationMinutes: 900,
      },
      {
        id: afterRangeId,
        externalId: "after-range",
        startedAt: `${shiftDateYmd(today, 0)}T23:30:00.000Z`,
        endedAt: `${shiftDateYmd(today, 1)}T08:00:00.000Z`,
        durationMinutes: 900,
      },
    );
    // A record whose end is after the evaluation instant is not complete yet:
    // it must not displace the completed episode for the same wake date.
    rows.push({
      id: futureEndedId,
      externalId: "future-ended",
      startedAt: `${shiftDateYmd(today, -1)}T20:00:00.000Z`,
      endedAt: `${today}T23:00:00.000Z`,
      durationMinutes: null,
    });

    await context.db.execute(sql`
      INSERT INTO fitness.sleep_session (
        id, provider_id, user_id, external_id, started_at, ended_at, duration_minutes,
        sleep_type, is_nap
      )
      VALUES ${sql.join(
        rows.map(
          (row) =>
            sql`(${row.id}, 'polar', ${TEST_USER_ID}, ${row.externalId}, ${row.startedAt}, ${row.endedAt}, ${row.durationMinutes}, ${row.sleepType ?? "sleep"}, ${row.isNap ?? false})`,
        ),
        sql`, `,
      )}
    `);
    // Competing stage records for recent nights only, so expectedFindings() detects choosing the wrong onset.
    await context.db.execute(sql`INSERT INTO fitness.sleep_stage (id, session_id, stage, started_at, ended_at)
      SELECT gen_random_uuid(), id, 'deep', started_at + interval '15 minutes', started_at + interval '30 minutes'
      FROM fitness.sleep_session
      WHERE user_id = ${TEST_USER_ID} AND started_at >= '2026-04-11T20:00:00Z' AND ended_at > started_at + interval '30 minutes'
    `);
    sensorStore = await createClickHouseTestSleepEpisodeStore(context);
    await syncClickHouseTestSleepEpisodeStore(context);
  }, 120_000);

  afterAll(async () => {
    await context?.cleanup();
  });

  function load(accessWindow: AccessWindow = fullAccess) {
    return loadSleepChangeFindings({
      sensorStore,
      userId: TEST_USER_ID,
      timezone: "UTC",
      accessWindow,
      now,
    });
  }

  it("preserves findings without repeating episode joins", async () => {
    let joinCount = 0;
    const findings = await loadSleepChangeFindings({
      userId: TEST_USER_ID,
      timezone: "UTC",
      accessWindow: fullAccess,
      now,
      sensorStore: {
        async query(schema, query, params, options) {
          const plan = await sensorStore.query(
            z.object({ explain: z.string() }),
            `EXPLAIN PLAN ${query}`,
            params,
            options,
          );
          const result = await sensorStore.query(schema, query, params, options);
          joinCount = plan.filter((row) => row.explain.includes("Join (JOIN ")).length;
          return result;
        },
      },
    });
    expect(findings).toEqual(expectedFindings());
    expect(joinCount).toBeGreaterThan(0);
    // This fixture measured 9 nodes, including 2 redundant group joins.
    expect(joinCount).toBeLessThanOrEqual(7);
  });

  it("excludes episodes ending after evaluation for every metric", async () => {
    const findings = await load();
    expect(findings.map((finding) => finding.evidence.recent.nights)).toEqual([7, 7, 7]);
    expect(findings).toEqual(expectedFindings());
  });

  it("keeps the longest completed main episode when a wake date has duplicates", async () => {
    const episodes = await listSleepEpisodes(sensorStore, {
      userId: TEST_USER_ID,
      startDate: duplicateDate,
      endDate: duplicateDate,
      profileTimezone: "UTC",
    });
    const ids = episodes.map((episode) => episode.timing.selected_session_id);
    expect(ids).toContain(duplicateId);
    expect(episodes.some((episode) => episode.timing.is_nap)).toBe(false);
    expect(episodes.some((episode) => episode.timing.ended_at === null)).toBe(true);
    expect((await load()).map((finding) => finding.evidence.recent.value)).toEqual([
      510, 1410, 480,
    ]);
  });

  it("withholds findings when access excludes part of the comparison", async () => {
    const limited: AccessWindow = {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: recentStart,
      endDateExclusive: shiftDateYmd(today, 1),
    };
    expect(await load(limited)).toEqual([]);
  });

  it("applies the same findings when access covers the full comparison", async () => {
    const limited: AccessWindow = {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: baselineStart,
      endDateExclusive: shiftDateYmd(today, 1),
    };
    expect(await load(limited)).toEqual(expectedFindings());
  });
});
