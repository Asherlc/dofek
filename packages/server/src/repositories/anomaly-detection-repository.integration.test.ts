import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { dailyMetrics } from "../../../../src/db/schema/activity.ts";
import { provider, userProfile } from "../../../../src/db/schema/reference.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import type { ActivitySensorStore } from "./activity-repository.ts";
import { AnomalyDetectionRepository } from "./anomaly-detection-repository.ts";

const timezone = "UTC";
const endDate = "2026-11-29";
const hrvProvider = `anomaly-selection-${randomUUID()}`;

const sensorStore: Pick<ActivitySensorStore, "query"> = {
  async query<TSchema extends z.ZodType>(_schema: TSchema): Promise<z.infer<TSchema>[]> {
    return [];
  },
};

const sleepFixture = [
  ...Array.from({ length: 20 }, (_unused, index) => {
    const date = dateDaysBefore(20 - index);
    return {
      date,
      provider_id: "whoop",
      source_name: null,
      source_providers: ["whoop"],
      timezone: null,
      start_utc_offset_minutes: null,
      end_utc_offset_minutes: null,
      local_time_source: "unknown",
      started_at: `${date}T23:00:00Z`,
      ended_at: `${date}T07:00:00Z`,
      duration_minutes: index % 2 === 0 ? 420 : 540,
      deep_minutes: null,
      rem_minutes: null,
      light_minutes: null,
      awake_minutes: null,
      efficiency_pct: null,
      staging_available: false,
    };
  }),
  {
    date: endDate,
    provider_id: "whoop",
    source_name: null,
    source_providers: ["whoop"],
    timezone: null,
    start_utc_offset_minutes: null,
    end_utc_offset_minutes: null,
    local_time_source: "unknown",
    started_at: `${endDate}T23:00:00Z`,
    ended_at: `${endDate}T07:00:00Z`,
    duration_minutes: 300,
    deep_minutes: null,
    rem_minutes: null,
    light_minutes: null,
    awake_minutes: null,
    efficiency_pct: null,
    staging_available: false,
  },
];

const sleepSensorStore: Pick<ActivitySensorStore, "query"> = {
  async query<TSchema extends z.ZodType>(
    schema: TSchema,
    query: string,
  ): Promise<z.infer<TSchema>[]> {
    return query.includes("analytics.daily_sleep") ? z.array(schema).parse(sleepFixture) : [];
  },
};

function dateDaysBefore(daysBefore: number): string {
  const date = new Date(`${endDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - daysBefore);
  return date.toISOString().slice(0, 10);
}

describe("AnomalyDetectionRepository metric selection on Postgres", () => {
  let context: TestContext;
  let userId: string;

  beforeAll(async () => {
    context = await setupTestDatabase();
    await context.db.insert(provider).values({ id: hrvProvider, name: hrvProvider });
  }, 60_000);

  beforeEach(async () => {
    userId = randomUUID();
    await context.db.insert(userProfile).values({ id: userId, name: "Anomaly selection test" });
    const baseline = Array.from({ length: 20 }, (_unused, index) => ({
      userId,
      providerId: hrvProvider,
      date: dateDaysBefore(20 - index),
      hrv: index % 2 === 0 ? 49 : 51,
    }));
    await context.db
      .insert(dailyMetrics)
      .values([...baseline, { userId, providerId: hrvProvider, date: endDate, hrv: 10 }]);
  });

  afterAll(async () => {
    await context?.cleanup();
  });

  function repository() {
    return new AnomalyDetectionRepository(context.db, userId, timezone, sensorStore);
  }

  it("does not use a free account's earlier observations as a baseline", async () => {
    const limited = new AnomalyDetectionRepository(context.db, userId, timezone, sensorStore, {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: dateDaysBefore(6),
      endDateExclusive: dateDaysBefore(-1),
    });
    expect(await limited.check(endDate, { metrics: ["hrv"] })).toEqual({
      anomalies: [],
      checkedMetrics: [],
    });
    expect(await limited.getHistory(90, endDate)).toEqual([]);
  });

  it("does not expose a recovered HRV anomaly to a sleep-only selection", async () => {
    const result = await repository().check(endDate, { metrics: ["sleep_duration"] });

    expect(result.checkedMetrics).not.toContain("hrv");
    expect(result.anomalies).toEqual([]);
  });

  it("returns a qualifying sleep-only anomaly dated endDate without a Postgres row", async () => {
    const result = await new AnomalyDetectionRepository(
      context.db,
      userId,
      timezone,
      sleepSensorStore,
    ).check(endDate, { metrics: ["sleep_duration"], includeRawZScore: true });

    expect(result.anomalies).toEqual([
      expect.objectContaining({
        date: endDate,
        metric: "Sleep Duration",
        zScore: -3,
        rawZScore: -3,
      }),
    ]);
  });

  it("keeps the shared HRV candidate for a recovery selection", async () => {
    const result = await repository().check(endDate, { metrics: ["resting_hr", "hrv"] });

    expect(result.checkedMetrics).toContain("hrv");
    expect(result.anomalies).toEqual([
      expect.objectContaining({ metric: "Heart Rate Variability", zScore: -40 }),
    ]);
  });

  it("preserves the legacy all-metric result", async () => {
    const result = await repository().check(endDate);

    expect(result.anomalies.map((anomaly) => anomaly.metric)).toEqual(["Heart Rate Variability"]);
  });
});
