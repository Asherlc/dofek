import { queryCache } from "dofek/lib/cache";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { createSession } from "../auth/session.ts";
import type { AccessWindow } from "../billing/entitlement.ts";
import { healthStatusMetricSchema } from "../contracts/mobile-dashboard-contracts.ts";
import { createApp } from "../index.ts";
import { dateWindowStartString } from "../lib/date-window.ts";
import type { ActivitySensorStore } from "../repositories/activity-repository.ts";
import { getSleepDurationReading } from "../services/sleep-duration-status.ts";
import {
  createClickHouseTestSleepEpisodeStore,
  getClickHouseTestClient,
} from "./clickhouse-integration-test-helpers.ts";
import { buildTestAnalyticsTableStatement } from "./clickhouse-integration-test-models.ts";

const fullUserId = "00000000-0000-4000-8000-00000000b001";
const limitedUserId = "00000000-0000-4000-8000-00000000b002";
const reviewUserId = "00000000-0000-4000-8000-00000000b003";

interface SleepDurationStatus {
  metric: string;
  label: string;
  value: number | null;
  valueText: string | null;
  baseline: number | null;
  baselineText: string | null;
  statusToken: string;
  statusLabel: string;
  provenance: {
    latestDate: string | null;
    sourceProviders: string[];
    observedDays: number;
    windowDays: number;
  } | null;
  baselineProgress: {
    observedObservationDays: number;
    blocker: string | null;
  };
}

interface TrendsResult {
  healthStatus: SleepDurationStatus[];
}

interface SeedSleep {
  userId: string;
  providerId: string;
  sourceName?: string;
  wakeDate: string;
  durationMinutes: number | null;
  isNap?: boolean;
  stagingAvailable?: boolean;
  stages?: { deep: number; rem: number; light: number; awake: number };
  unfinished?: boolean;
  /** Clock time the sleep starts on the night before the wake date. */
  startTime?: string;
  /** Clock time the episode wakes on the wake date. */
  endTime?: string;
  /** Days before the wake date that the episode starts; naps start the same day. */
  startDaysBefore?: number;
}

/**
 * Real-engine regression for the dashboard sleep duration tile. The canonical
 * sleep episode reader supplies wake-date-attributed, time-asleep evidence:
 * Apple Health stages count, naps and unfinished nights are excluded, the
 * baseline is bounded to the prior 30 nights, and the billing access window
 * applies to both the reading and its baseline.
 */
describe("dailyMetrics.trends sleep duration status", () => {
  let server: ReturnType<import("express").Express["listen"]>;
  let baseUrl: string;
  let testCtx: TestContext;
  let sensorStore: ActivitySensorStore;
  let fullAccessCookie: string;
  let limitedAccessCookie: string;
  let reviewAccessCookie: string;
  let endDate: string;

  async function seedSession(input: SeedSleep): Promise<void> {
    const startedAt = `${dateWindowStartString(input.wakeDate, input.startDaysBefore ?? 1)}T${
      input.startTime ?? "22:00:00"
    }Z`;
    const endedAt = input.unfinished ? null : `${input.wakeDate}T${input.endTime ?? "06:00:00"}Z`;
    const stages = input.stages ?? { deep: 60, rem: 90, light: 220, awake: 40 };
    await testCtx.db.execute(sql`
      INSERT INTO fitness.sleep_session (
        provider_id, user_id, started_at, ended_at, duration_minutes,
        deep_minutes, rem_minutes, light_minutes, awake_minutes, source_name,
        efficiency_pct, staging_available, sleep_type, is_nap
      ) VALUES (
        ${input.providerId}, ${input.userId}, ${startedAt}, ${endedAt}, ${input.durationMinutes},
        ${stages.deep}, ${stages.rem}, ${stages.light}, ${stages.awake}, ${input.sourceName ?? null},
        88, ${input.stagingAvailable ?? false}, ${input.isNap ? "nap" : "sleep"}, ${input.isNap ?? false}
      )
    `);
  }

  beforeAll(async () => {
    testCtx = await setupTestDatabase();
    await queryCache.invalidateAll();

    const [{ today }] = await testCtx.db.execute<{ today: string }>(
      sql`SELECT CURRENT_DATE::text AS today`,
    );
    endDate = today;

    for (const userId of [fullUserId, limitedUserId, reviewUserId]) {
      await testCtx.db.execute(
        sql`INSERT INTO fitness.user_profile (id, name)
            VALUES (${userId}, ${userId === fullUserId ? "Full access" : userId === limitedUserId ? "Limited access" : "Review access"})
            ON CONFLICT (id) DO NOTHING`,
      );
    }
    await testCtx.db.execute(
      sql`INSERT INTO fitness.user_billing (user_id, paid_grant_reason)
          VALUES (${fullUserId}, 'existing_account'), (${reviewUserId}, 'existing_account')
          ON CONFLICT (user_id) DO NOTHING`,
    );
    const fullSession = await createSession(testCtx.db, fullUserId);
    const limitedSession = await createSession(testCtx.db, limitedUserId);
    const reviewSession = await createSession(testCtx.db, reviewUserId);
    fullAccessCookie = `session=${fullSession.sessionId}`;
    limitedAccessCookie = `session=${limitedSession.sessionId}`;
    reviewAccessCookie = `session=${reviewSession.sessionId}`;

    await testCtx.db.execute(
      sql`INSERT INTO fitness.provider (id, name)
          VALUES ('whoop', 'WHOOP'), ('apple_health', 'Apple Health'), ('fitbit', 'Fitbit')
          ON CONFLICT DO NOTHING`,
    );
    await testCtx.db.execute(
      sql`INSERT INTO fitness.provider_priority (provider_id, priority, sleep_priority)
          VALUES ('whoop', 1, 1), ('apple_health', 2, 2), ('fitbit', 3, 3)
          ON CONFLICT (provider_id) DO UPDATE SET sleep_priority = excluded.sleep_priority`,
    );
    await testCtx.db.execute(
      sql`INSERT INTO fitness.device_priority (provider_id, source_name_pattern, sleep_priority)
          VALUES ('apple_health', 'Device%', 20), ('apple_health', 'Device Pro%', 0)`,
    );

    // Full-access nights. Prior durations 420/400/450/390 (mean 415). Apple
    // Health reports 600 minutes in bed but only 400 staged asleep minutes.
    await seedSession({
      userId: fullUserId,
      providerId: "whoop",
      wakeDate: endDate,
      durationMinutes: 465,
    });
    await seedSession({
      userId: fullUserId,
      providerId: "whoop",
      wakeDate: dateWindowStartString(endDate, 1),
      durationMinutes: 420,
    });
    await seedSession({
      userId: fullUserId,
      providerId: "apple_health",
      wakeDate: dateWindowStartString(endDate, 2),
      durationMinutes: 600,
      stagingAvailable: true,
      stages: { deep: 60, rem: 90, light: 250, awake: 200 },
    });
    await seedSession({
      userId: fullUserId,
      providerId: "whoop",
      wakeDate: dateWindowStartString(endDate, 3),
      durationMinutes: 450,
    });
    await seedSession({
      userId: fullUserId,
      providerId: "whoop",
      wakeDate: dateWindowStartString(endDate, 4),
      durationMinutes: 390,
    });
    // A midday nap on the wake date cannot overlap the 22:00-06:00 episode, and
    // an unfinished night must not contribute either.
    await seedSession({
      userId: fullUserId,
      providerId: "whoop",
      wakeDate: endDate,
      durationMinutes: 900,
      isNap: true,
      startTime: "12:00:00",
      endTime: "13:00:00",
      startDaysBefore: 0,
    });
    await seedSession({
      userId: fullUserId,
      providerId: "whoop",
      wakeDate: dateWindowStartString(endDate, 5),
      durationMinutes: 480,
      unfinished: true,
    });
    // Outside the bounded 31-date range.
    await seedSession({
      userId: fullUserId,
      providerId: "whoop",
      wakeDate: dateWindowStartString(endDate, 35),
      durationMinutes: 999,
    });

    // Review-user fixtures are isolated from the baseline expectations above.
    // Fitbit's parsed duration is elapsed time in bed: 480 minutes elapsed but
    // only 450 staged asleep minutes from the parser fixture's stage bundle.
    await seedSession({
      userId: reviewUserId,
      providerId: "fitbit",
      wakeDate: dateWindowStartString(endDate, 6),
      durationMinutes: 480,
      stagingAvailable: true,
      stages: { deep: 90, rem: 120, light: 240, awake: 30 },
    });
    await seedSession({
      userId: reviewUserId,
      providerId: "fitbit",
      wakeDate: dateWindowStartString(endDate, 7),
      durationMinutes: null,
    });
    // A higher-priority unfinished session spans the whole night and hides an
    // overlapping completed Apple Health session unless unfinished candidates
    // are removed before canonical winner selection.
    await seedSession({
      userId: reviewUserId,
      providerId: "whoop",
      wakeDate: dateWindowStartString(endDate, 8),
      durationMinutes: 480,
      unfinished: true,
    });
    await seedSession({
      userId: reviewUserId,
      providerId: "apple_health",
      wakeDate: dateWindowStartString(endDate, 8),
      durationMinutes: 400,
      stagingAvailable: true,
      stages: { deep: 60, rem: 90, light: 250, awake: 20 },
    });
    // Apple Health has higher provider priority but reports no usable stages;
    // a lower-priority staged Fitbit night overlaps it and must win selection.
    await seedSession({
      userId: reviewUserId,
      providerId: "apple_health",
      wakeDate: dateWindowStartString(endDate, 9),
      durationMinutes: 600,
    });
    await seedSession({
      userId: reviewUserId,
      providerId: "fitbit",
      wakeDate: dateWindowStartString(endDate, 9),
      durationMinutes: 480,
      stagingAvailable: true,
      stages: { deep: 90, rem: 120, light: 240, awake: 30 },
    });

    // Limited access covers the most recent seven calendar days; the night ten
    // days back must not leak into the baseline.
    await seedSession({
      userId: limitedUserId,
      providerId: "whoop",
      wakeDate: endDate,
      durationMinutes: 480,
    });
    await seedSession({
      userId: limitedUserId,
      providerId: "whoop",
      wakeDate: dateWindowStartString(endDate, 1),
      durationMinutes: 420,
    });
    await seedSession({
      userId: limitedUserId,
      providerId: "whoop",
      wakeDate: dateWindowStartString(endDate, 2),
      durationMinutes: 400,
    });
    await seedSession({
      userId: limitedUserId,
      providerId: "whoop",
      wakeDate: dateWindowStartString(endDate, 3),
      durationMinutes: 460,
    });
    await seedSession({
      userId: limitedUserId,
      providerId: "whoop",
      wakeDate: dateWindowStartString(endDate, 10),
      durationMinutes: 999,
    });
    await seedSession({
      userId: reviewUserId,
      providerId: "whoop",
      wakeDate: dateWindowStartString(endDate, 11),
      durationMinutes: 430,
    });
    await seedSession({
      userId: reviewUserId,
      providerId: "fitbit",
      wakeDate: dateWindowStartString(endDate, 11),
      durationMinutes: 410,
      stagingAvailable: true,
      stages: { deep: 80, rem: 110, light: 210, awake: 30 },
    });
    await seedSession({
      userId: reviewUserId,
      providerId: "apple_health",
      sourceName: "Device Pro Strap",
      wakeDate: dateWindowStartString(endDate, 12),
      durationMinutes: 450,
      stagingAvailable: true,
      stages: { deep: 70, rem: 100, light: 240, awake: 40 },
    });
    await seedSession({
      userId: reviewUserId,
      providerId: "whoop",
      sourceName: "Device Lite Strap",
      wakeDate: dateWindowStartString(endDate, 12),
      durationMinutes: 430,
    });

    sensorStore = await createClickHouseTestSleepEpisodeStore(testCtx);
    const clickhouse = getClickHouseTestClient(testCtx);
    for (const table of [
      "analytics.daily_recovery",
      "analytics.resting_heart_rate_sleep_window",
      "analytics.daily_health_sensor",
      "analytics.daily_health_measurement",
    ]) {
      await clickhouse.command({ query: buildTestAnalyticsTableStatement(table) });
    }
    const app = createApp(testCtx.db, sensorStore);
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        baseUrl = `http://localhost:${port}`;
        resolve();
      });
    });
  }, 120_000);

  afterAll(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await testCtx?.cleanup();
  });

  /** GET a tRPC query using the same input encoding as the other router integration tests. */
  async function queryTrends(
    cookie: string,
    input: Record<string, unknown>,
  ): Promise<TrendsResult> {
    await queryCache.invalidateAll();
    const encoded = encodeURIComponent(JSON.stringify(input));
    const response = await fetch(`${baseUrl}/api/trpc/dailyMetrics.trends?input=${encoded}`, {
      headers: {
        Cookie: cookie,
        "x-timezone": "UTC",
      },
    });
    const data = await response.json();
    if (data.error) {
      throw new Error(`dailyMetrics.trends error: ${JSON.stringify(data.error)}`);
    }
    return z.object({ healthStatus: z.array(healthStatusMetricSchema) }).parse(data.result?.data);
  }

  function sleepStatus(result: TrendsResult): SleepDurationStatus {
    const status = result.healthStatus.find((metric) => metric.metric === "sleep_duration");
    if (!status) throw new Error("sleep_duration status was not returned");
    return status;
  }

  it("reports last night's time asleep and a 30-night baseline only when opted in", async () => {
    const optedIn = await queryTrends(fullAccessCookie, {
      days: 30,
      endDate,
      includeSleepDuration: true,
    });
    const status = sleepStatus(optedIn);

    expect(status.value).toBe(465);
    expect(status.valueText).toBe("7h 45m");
    expect(status.baseline).toBeCloseTo(415, 5);
    expect(status.baselineText).toBe("6h 55m");
    expect(status.provenance).toMatchObject({ windowDays: 30 });
    expect(status.baselineProgress.observedObservationDays).toBeGreaterThanOrEqual(3);
    expect(status.statusToken).not.toBe("insufficient_data");

    const optedOut = await queryTrends(fullAccessCookie, { days: 30, endDate });
    expect(optedOut.healthStatus.some((metric) => metric.metric === "sleep_duration")).toBe(false);
  });

  it("uses staged asleep minutes for Apple Health rather than in-bed duration", async () => {
    const result = await queryTrends(fullAccessCookie, {
      days: 30,
      endDate: dateWindowStartString(endDate, 2),
      includeSleepDuration: true,
    });
    const status = sleepStatus(result);

    expect(status.value).toBe(400);
    expect(status.valueText).toBe("6h 40m");
    expect(status.baseline).toBeCloseTo(420, 5);
    expect(status.baselineText).toBe("7h 0m");
  });

  it("shows the approved missing label when last night has no wake timestamp", async () => {
    // The next calendar day has no episode; last night (465m) becomes a prior
    // observation alongside 420/400/450/390, for a mean of 425 minutes.
    const result = await queryTrends(fullAccessCookie, {
      days: 30,
      endDate: dateWindowStartString(endDate, -1),
      includeSleepDuration: true,
    });
    const status = sleepStatus(result);

    expect(status.value).toBeNull();
    expect(status.valueText).toBeNull();
    expect(status.statusLabel).toBe("No sleep recorded for last night");
    expect(status.baseline).toBeCloseTo(425, 5);
    expect(status.baselineText).toBe("7h 5m");
    expect(status.baselineProgress.blocker).toBe("missing_source_data");
  });

  it("honors the limited access window for the reading and its baseline", async () => {
    const result = await queryTrends(limitedAccessCookie, {
      days: 30,
      endDate,
      includeSleepDuration: true,
    });
    const status = sleepStatus(result);

    expect(status.value).toBe(480);
    expect(status.valueText).toBe("8h 0m");
    expect(status.baseline).toBeCloseTo((420 + 400 + 460) / 3, 5);
    expect(status.provenance).toMatchObject({ windowDays: 30 });
  });

  it("uses Fitbit's staged asleep minutes instead of its elapsed duration", async () => {
    const result = await queryTrends(reviewAccessCookie, {
      days: 30,
      endDate: dateWindowStartString(endDate, 6),
      includeSleepDuration: true,
    });
    const status = sleepStatus(result);

    expect(status.value).toBe(450);
    expect(status.valueText).toBe("7h 30m");
  });

  it("keeps a Fitbit night missing when neither duration nor staged evidence exists", async () => {
    const result = await queryTrends(reviewAccessCookie, {
      days: 30,
      endDate: dateWindowStartString(endDate, 7),
      includeSleepDuration: true,
    });
    const status = sleepStatus(result);

    expect(status.value).toBeNull();
    expect(status.valueText).toBeNull();
    expect(status.statusLabel).toBe("No sleep recorded for last night");
  });

  it("selects a completed episode over a higher-priority unfinished spanning session", async () => {
    const result = await queryTrends(reviewAccessCookie, {
      days: 30,
      endDate: dateWindowStartString(endDate, 8),
      includeSleepDuration: true,
    });
    const status = sleepStatus(result);

    expect(status.value).toBe(400);
    expect(status.valueText).toBe("6h 40m");
  });

  it("selects a staged Fitbit night over an overlapping unstaged higher-priority Apple night", async () => {
    const result = await queryTrends(reviewAccessCookie, {
      days: 30,
      endDate: dateWindowStartString(endDate, 9),
      includeSleepDuration: true,
    });
    const status = sleepStatus(result);

    expect(status.value).toBe(450);
    expect(status.valueText).toBe("7h 30m");
  });

  it("returns correct duration and provenance without the sleep_stage detail table", async () => {
    const clickhouse = getClickHouseTestClient(testCtx);
    const renamedTable = "postgres_fitness.sleep_stage_renamed_test";
    await clickhouse.command({
      query: `RENAME TABLE postgres_fitness.sleep_stage TO ${renamedTable}`,
    });
    try {
      const result = await queryTrends(fullAccessCookie, {
        days: 30,
        endDate,
        includeSleepDuration: true,
      });
      const status = sleepStatus(result);

      expect(status.value).toBe(465);
      expect(status.provenance).toMatchObject({ windowDays: 30 });
      expect(status.provenance?.sourceProviders).toContain("whoop");
      expect(status.baselineProgress.observedObservationDays).toBeGreaterThanOrEqual(3);
    } finally {
      await clickhouse.command({
        query: `RENAME TABLE ${renamedTable} TO postgres_fitness.sleep_stage`,
      });
    }
  });

  it("reads the winner from overlapping eligible sessions without efficiency_pct", async () => {
    const clickhouse = getClickHouseTestClient(testCtx);
    const renamedColumn = "efficiency_pct_renamed_test";
    await clickhouse.command({
      query: `ALTER TABLE postgres_fitness.sleep_session RENAME COLUMN efficiency_pct TO ${renamedColumn}`,
    });
    try {
      const fullAccessWindow: AccessWindow = { kind: "full", paid: true, reason: "paid_grant" };
      const readerResult = await getSleepDurationReading({
        sensorStore,
        userId: reviewUserId,
        timezone: "UTC",
        accessWindow: fullAccessWindow,
        endDate: dateWindowStartString(endDate, 11),
      });

      expect(readerResult.value).toBe(430);
      expect(readerResult.provenance.sourceProviders).toEqual(["fitbit", "whoop"]);
    } finally {
      await clickhouse.command({
        query: `ALTER TABLE postgres_fitness.sleep_session RENAME COLUMN ${renamedColumn} TO efficiency_pct`,
      });
    }
  });

  it("uses the longest matching device priority", async () => {
    const fullAccessWindow: AccessWindow = { kind: "full", paid: true, reason: "paid_grant" };
    const readerResult = await getSleepDurationReading({
      sensorStore,
      userId: reviewUserId,
      timezone: "UTC",
      accessWindow: fullAccessWindow,
      endDate: dateWindowStartString(endDate, 12),
    });

    expect(readerResult.value).toBe(410);
    expect(readerResult.provenance.sourceProviders).toEqual(["apple_health", "whoop"]);
  });

  it("attributes an early UTC wake to the prior local date", async () => {
    const fullAccessWindow: AccessWindow = { kind: "full", paid: true, reason: "paid_grant" };
    const localWakeDate = dateWindowStartString(endDate, 1);
    const readerResult = await getSleepDurationReading({
      sensorStore,
      userId: fullUserId,
      timezone: "America/Los_Angeles",
      accessWindow: fullAccessWindow,
      endDate: localWakeDate,
    });

    expect(readerResult.value).toBe(465);
    expect(readerResult.provenance.latestDate).toBe(localWakeDate);
    expect(readerResult.provenance.sourceProviders).toEqual(["whoop"]);
  });
});
