import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { reconcileActivityGroups } from "../../../../src/db/activity-group-reconciliation.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import {
  createMetricStreamEvent,
  type MetricStreamEventV2,
  type MetricStreamRowInput,
} from "../../../../src/metric-stream/events.ts";
import type { MetricStreamEventPublisher } from "../../../../src/metric-stream/publisher.ts";
import { createSession, deleteSession } from "../auth/session.ts";
import { createApp } from "../index.ts";
import { logger } from "../logger.ts";
import { makeMockSensorStore } from "./test-helpers.ts";

const WORKOUT_SYNC_WINDOW = {
  windowStart: "2025-06-01T00:00:00.000Z",
  windowEnd: "2025-07-01T00:00:00.000Z",
};

describe("HealthKit sync router", () => {
  let server: ReturnType<import("express").Express["listen"]>;
  let baseUrl: string;
  let testCtx: TestContext;
  let sessionCookie: string;
  let metricStreamPublisher: MetricStreamEventPublisher;
  const publishedMetricStreamEvents: MetricStreamEventV2[] = [];

  beforeAll(async () => {
    testCtx = await setupTestDatabase();

    const TEST_USER_ID = "00000000-0000-0000-0000-000000000001";
    const session = await createSession(testCtx.db, TEST_USER_ID);
    sessionCookie = `session=${session.sessionId}`;
    metricStreamPublisher = {
      publishRows: async (rows: readonly MetricStreamRowInput[], options) => {
        const events = rows.map((row) => createMetricStreamEvent(row, options.operationRevision));
        publishedMetricStreamEvents.push(...events);
        return events;
      },
    };

    const app = createApp(testCtx.db, makeMockSensorStore(), { metricStreamPublisher });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        baseUrl = `http://localhost:${port}`;
        resolve();
      });
    });
  }, 60_000);

  afterAll(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    await testCtx?.cleanup();
  });

  async function mutate(path: string, input: Record<string, unknown> = {}) {
    const res = await fetch(`${baseUrl}/api/trpc/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: sessionCookie },
      body: JSON.stringify(input),
    });
    return res.json();
  }

  describe("pushQuantitySamples - body measurements", () => {
    it("routes body mass samples to metric_stream", async () => {
      const result = await mutate("healthKitSync.pushQuantitySamples", {
        samples: [
          {
            type: "HKQuantityTypeIdentifierBodyMass",
            value: 82.5,
            unit: "kg",
            startDate: "2025-06-01T08:00:00Z",
            endDate: "2025-06-01T08:00:00Z",
            sourceName: "Apple Health",
            sourceBundle: "com.apple.Health",
            uuid: "body-mass-uuid-1",
          },
        ],
      });

      expect(result.result.data.inserted).toBe(1);
      expect(result.result.data.errors).toEqual([]);

      // Verify published metric stream events
      const bodyMassEvent = publishedMetricStreamEvents.find(
        (event) =>
          event.providerId === "apple_health" &&
          event.externalId === "hk:body-mass-uuid-1" &&
          event.channel === "body_weight",
      );
      expect(bodyMassEvent).toBeDefined();
      expect(bodyMassEvent?.scalar).toBeCloseTo(82.5, 1);
    });

    it("routes body fat percentage and multiplies by 100", async () => {
      const result = await mutate("healthKitSync.pushQuantitySamples", {
        samples: [
          {
            type: "HKQuantityTypeIdentifierBodyFatPercentage",
            value: 0.18,
            unit: "%",
            startDate: "2025-06-01T08:00:00Z",
            endDate: "2025-06-01T08:00:00Z",
            sourceName: "Apple Health",
            sourceBundle: "com.apple.Health",
            uuid: "body-fat-uuid-1",
          },
        ],
      });

      expect(result.result.data.inserted).toBe(1);

      const bodyFatEvent = publishedMetricStreamEvents.find(
        (event) =>
          event.providerId === "apple_health" &&
          event.externalId === "hk:body-fat-uuid-1" &&
          event.channel === "body_fat_percentage",
      );
      expect(bodyFatEvent).toBeDefined();
      expect(bodyFatEvent?.scalar).toBeCloseTo(18, 1);
    });
  });

  describe("pushQuantitySamples - daily metrics", () => {
    it("routes daily metric samples and aggregates additive metrics by date", async () => {
      const result = await mutate("healthKitSync.pushQuantitySamples", {
        samples: [
          {
            type: "HKQuantityTypeIdentifierStepCount",
            value: 3000,
            unit: "count",
            startDate: "2025-06-02T09:00:00Z",
            endDate: "2025-06-02T09:30:00Z",
            sourceName: "Apple Watch",
            sourceBundle: "com.apple.health",
            uuid: "steps-uuid-1",
          },
          {
            type: "HKQuantityTypeIdentifierStepCount",
            value: 5000,
            unit: "count",
            startDate: "2025-06-02T14:00:00Z",
            endDate: "2025-06-02T14:30:00Z",
            sourceName: "Apple Watch",
            sourceBundle: "com.apple.health",
            uuid: "steps-uuid-2",
          },
          {
            type: "HKQuantityTypeIdentifierDistanceWalkingRunning",
            value: 2500,
            unit: "m",
            startDate: "2025-06-02T09:00:00Z",
            endDate: "2025-06-02T09:30:00Z",
            sourceName: "Apple Watch",
            sourceBundle: "com.apple.health",
            uuid: "distance-uuid-1",
          },
        ],
      });

      expect(result.result.data.inserted).toBe(3);
      expect(result.result.data.errors).toEqual([]);

      // Check aggregated daily metrics
      const rows = await testCtx.db.execute(
        sql`SELECT * FROM fitness.daily_metrics
            WHERE provider_id = 'apple_health'
              AND date = '2025-06-02'`,
      );
      expect(rows.length).toBe(1);
      // Steps should be summed: 3000 + 5000
      expect(rows[0]?.steps).toBe(8000);
      // Distance in km: 2500m / 1000
      expect(rows[0]?.distance_km).toBeCloseTo(2.5, 1);
    });

    it("uses average HRV for the day, including all samples", async () => {
      const result = await mutate("healthKitSync.pushQuantitySamples", {
        samples: [
          {
            type: "HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
            value: 40,
            unit: "ms",
            startDate: "2025-06-02T01:00:00Z", // overnight reading
            endDate: "2025-06-02T01:00:05Z",
            sourceName: "Apple Watch",
            sourceBundle: "com.apple.health",
            uuid: "hrv-integ-1",
          },
          {
            type: "HKQuantityTypeIdentifierHeartRateVariabilitySDNN",
            value: 120,
            unit: "ms",
            startDate: "2025-06-02T23:00:00Z", // Breathe session (inflated)
            endDate: "2025-06-02T23:00:05Z",
            sourceName: "Apple Watch",
            sourceBundle: "com.apple.health",
            uuid: "hrv-integ-2",
          },
        ],
      });

      expect(result.result.data.inserted).toBe(2);
      expect(result.result.data.errors).toEqual([]);

      const rows = await testCtx.db.execute(
        sql`SELECT hrv FROM fitness.daily_metrics
            WHERE provider_id = 'apple_health'
              AND date = '2025-06-02'`,
      );
      expect(rows.length).toBe(1);
      // Average of 40ms and 120ms => 80ms
      expect(rows[0]?.hrv).toBeCloseTo(80, 1);
    });

    it("does not store provider VO2 Max as a daily metric", async () => {
      const result = await mutate("healthKitSync.pushQuantitySamples", {
        samples: [
          {
            type: "HKQuantityTypeIdentifierVO2Max",
            value: 48.5,
            unit: "mL/min·kg",
            startDate: "2025-06-03T10:00:00Z",
            endDate: "2025-06-03T10:00:00Z",
            sourceName: "Apple Watch",
            sourceBundle: "com.apple.health",
            uuid: "vo2max-uuid-1",
          },
        ],
      });

      expect(result.result.data.inserted).toBe(1);

      const rows = await testCtx.db.execute(
        sql`SELECT * FROM fitness.daily_metrics
            WHERE provider_id = 'apple_health'
              AND date = '2025-06-03'`,
      );
      expect(rows.length).toBe(0);
    });
  });

  describe("pushQuantitySamples - metric stream", () => {
    it("routes heart rate samples to metric stream", async () => {
      const result = await mutate("healthKitSync.pushQuantitySamples", {
        samples: [
          {
            type: "HKQuantityTypeIdentifierHeartRate",
            value: 72,
            unit: "count/min",
            startDate: "2025-06-04T12:00:00Z",
            endDate: "2025-06-04T12:00:05Z",
            sourceName: "Apple Watch",
            sourceBundle: "com.apple.health",
            uuid: "hr-uuid-1",
          },
          {
            type: "HKQuantityTypeIdentifierOxygenSaturation",
            value: 0.98,
            unit: "%",
            startDate: "2025-06-04T12:00:00Z",
            endDate: "2025-06-04T12:00:00Z",
            sourceName: "Apple Watch",
            sourceBundle: "com.apple.health",
            uuid: "spo2-uuid-1",
          },
        ],
      });

      expect(result.result.data.inserted).toBe(2);

      const hrEvent = publishedMetricStreamEvents.find(
        (event) =>
          event.providerId === "apple_health" &&
          event.externalId === "hk:hr-uuid-1" &&
          event.channel === "heart_rate",
      );
      expect(hrEvent).toBeDefined();
      expect(hrEvent?.scalar).toBe(72);

      const spo2Event = publishedMetricStreamEvents.find(
        (event) =>
          event.providerId === "apple_health" &&
          event.externalId === "hk:spo2-uuid-1" &&
          event.channel === "spo2",
      );
      expect(spo2Event).toBeDefined();
      expect(spo2Event?.scalar).toBeCloseTo(0.98, 2);
    });

    it("aggregates SpO2 from metric_stream into daily_metrics as percentage", async () => {
      // Push multiple SpO2 readings for the same day (stored as fractions 0-1)
      const result = await mutate("healthKitSync.pushQuantitySamples", {
        samples: [
          {
            type: "HKQuantityTypeIdentifierOxygenSaturation",
            value: 0.96,
            unit: "%",
            startDate: "2025-07-01T08:00:00Z",
            endDate: "2025-07-01T08:00:00Z",
            sourceName: "Apple Watch",
            sourceBundle: "com.apple.health",
            uuid: "spo2-agg-uuid-1",
          },
          {
            type: "HKQuantityTypeIdentifierOxygenSaturation",
            value: 0.98,
            unit: "%",
            startDate: "2025-07-01T14:00:00Z",
            endDate: "2025-07-01T14:00:00Z",
            sourceName: "Apple Watch",
            sourceBundle: "com.apple.health",
            uuid: "spo2-agg-uuid-2",
          },
          {
            type: "HKQuantityTypeIdentifierOxygenSaturation",
            value: 0.97,
            unit: "%",
            startDate: "2025-07-01T20:00:00Z",
            endDate: "2025-07-01T20:00:00Z",
            sourceName: "Apple Watch",
            sourceBundle: "com.apple.health",
            uuid: "spo2-agg-uuid-3",
          },
        ],
      });

      expect(result.result.data.inserted).toBe(3);
      expect(result.result.data.errors).toEqual([]);

      // Verify daily_metrics.spo2_avg is populated as percentage (0-100 scale)
      const rows = await testCtx.db.execute(
        sql`SELECT spo2_avg FROM fitness.daily_metrics
            WHERE provider_id = 'apple_health'
              AND date = '2025-07-01'`,
      );
      expect(rows.length).toBe(1);
      // Average of 0.96, 0.98, 0.97 = 0.97 → 97% on 0-100 scale
      expect(rows[0]?.spo2_avg).toBeCloseTo(97, 0);
    });

    it("aggregates wrist temperature from metric_stream into daily_metrics", async () => {
      const result = await mutate("healthKitSync.pushQuantitySamples", {
        samples: [
          {
            type: "HKQuantityTypeIdentifierAppleSleepingWristTemperature",
            value: 33.2,
            unit: "degC",
            startDate: "2025-07-02T02:00:00Z",
            endDate: "2025-07-02T02:00:00Z",
            sourceName: "Apple Watch",
            sourceBundle: "com.apple.health",
            uuid: "wrist-temp-uuid-1",
          },
          {
            type: "HKQuantityTypeIdentifierAppleSleepingWristTemperature",
            value: 33.6,
            unit: "degC",
            startDate: "2025-07-02T04:00:00Z",
            endDate: "2025-07-02T04:00:00Z",
            sourceName: "Apple Watch",
            sourceBundle: "com.apple.health",
            uuid: "wrist-temp-uuid-2",
          },
        ],
      });

      expect(result.result.data.inserted).toBe(2);
      expect(result.result.data.errors).toEqual([]);

      // Verify daily_metrics.skin_temp_c is populated (average of 33.2 and 33.6 = 33.4)
      const rows = await testCtx.db.execute(
        sql`SELECT skin_temp_c FROM fitness.daily_metrics
            WHERE provider_id = 'apple_health'
              AND date = '2025-07-02'`,
      );
      expect(rows.length).toBe(1);
      expect(rows[0]?.skin_temp_c).toBeCloseTo(33.4, 1);
    });
  });

  describe("pushQuantitySamples - catch-all health events", () => {
    it("routes unknown types to health_event table", async () => {
      const result = await mutate("healthKitSync.pushQuantitySamples", {
        samples: [
          {
            type: "HKQuantityTypeIdentifierSomeUnknownType",
            value: 42,
            unit: "count",
            startDate: "2025-06-05T10:00:00Z",
            endDate: "2025-06-05T10:00:00Z",
            sourceName: "Third Party App",
            sourceBundle: "com.thirdparty.app",
            uuid: "unknown-uuid-1",
          },
        ],
      });

      expect(result.result.data.inserted).toBe(1);

      const rows = await testCtx.db.execute(
        sql`SELECT * FROM fitness.health_event
            WHERE provider_id = 'apple_health'
              AND external_id = 'hk:unknown-uuid-1'`,
      );
      expect(rows.length).toBe(1);
      expect(rows[0]?.type).toBe("HKQuantityTypeIdentifierSomeUnknownType");
      expect(rows[0]?.value).toBeCloseTo(42, 0);
    });
  });

  describe("pushWorkouts", () => {
    it("groups a late WHOOP HealthKit copy with the original workout while retaining both records", async () => {
      const userId = "00000000-0000-0000-0000-000000000001";
      await testCtx.db.execute(
        sql`INSERT INTO fitness.provider (id, name) VALUES ('whoop', 'WHOOP')
            ON CONFLICT (id) DO NOTHING`,
      );
      const [original] = await testCtx.db.execute<{ id: string; group_id: string }>(
        sql`INSERT INTO fitness.activity
              (user_id, provider_id, external_id, canonical_type, provider_type, started_at, ended_at, created_at)
            VALUES (${userId}, 'whoop', 'late-healthkit-original', 'walking', 'walking',
              '2025-06-25T18:01:00.350Z', '2025-06-25T18:31:59.310Z', '2025-06-25T19:00:00Z')
            RETURNING id, group_id`,
      );

      const result = await mutate("healthKitSync.pushWorkouts", {
        ...WORKOUT_SYNC_WINDOW,
        workouts: [
          {
            uuid: "late-whoop-healthkit-copy",
            workoutType: "52",
            startDate: "2025-06-25T18:01:00Z",
            endDate: "2025-06-25T18:31:59Z",
            duration: 1859,
            totalDistance: null,
            sourceName: "WHOOP",
            sourceBundle: "com.whoop.app",
          },
        ],
      });
      expect(result.result.data.inserted).toBe(1);

      const rawRecords = await testCtx.db.execute<{ id: string; group_id: string }>(
        sql`SELECT id, group_id FROM fitness.activity
            WHERE user_id = ${userId}
              AND external_id IN ('late-healthkit-original', 'hk:workout:late-whoop-healthkit-copy')`,
      );
      expect(rawRecords).toHaveLength(2);
      expect(rawRecords.map((record) => record.group_id)).toEqual([
        original?.group_id,
        original?.group_id,
      ]);

      const visible = await testCtx.db.execute<{ id: string; member_activity_ids: string[] }>(
        sql`SELECT id, member_activity_ids FROM fitness.v_activity
            WHERE user_id = ${userId}
              AND started_at >= '2025-06-25T18:00:00Z' AND started_at < '2025-06-25T19:00:00Z'`,
      );
      expect(visible).toHaveLength(1);
      expect(visible[0]?.id).toBe(original?.group_id);
      expect(visible[0]?.member_activity_ids).toEqual(
        expect.arrayContaining(rawRecords.map((record) => record.id)),
      );
    });

    it("splits a group when a later HealthKit list removes its bridging workout", async () => {
      const userId = "00000000-0000-0000-0000-000000000001";
      await testCtx.db.execute(
        sql`INSERT INTO fitness.provider (id, name) VALUES ('whoop', 'WHOOP')
            ON CONFLICT (id) DO NOTHING`,
      );
      await testCtx.db.execute(
        sql`INSERT INTO fitness.activity
              (user_id, provider_id, external_id, canonical_type, provider_type, started_at, ended_at)
            VALUES
              (${userId}, 'whoop', 'healthkit-bridge-first', 'walking', 'walking',
                '2025-06-26T10:00:00Z', '2025-06-26T11:00:00Z'),
              (${userId}, 'whoop', 'healthkit-bridge-second', 'walking', 'walking',
                '2025-06-26T12:00:00Z', '2025-06-26T13:00:00Z')`,
      );
      const bridge = {
        uuid: "healthkit-bridging-workout",
        workoutType: "52",
        startDate: "2025-06-26T10:00:00Z",
        endDate: "2025-06-26T13:00:00Z",
        duration: 10800,
        totalDistance: null,
        sourceName: "WHOOP",
        sourceBundle: "com.whoop.app",
      };
      const retained = {
        ...bridge,
        uuid: "healthkit-retained-workout",
        startDate: "2025-06-27T10:00:00Z",
        endDate: "2025-06-27T11:00:00Z",
        duration: 3600,
      };
      const initial = await mutate("healthKitSync.pushWorkouts", {
        ...WORKOUT_SYNC_WINDOW,
        workouts: [bridge, retained],
      });
      expect(initial.result.data.inserted).toBe(2);
      await testCtx.db.transaction((transaction) => reconcileActivityGroups(transaction, userId));

      const before = await testCtx.db.execute(
        sql`SELECT id FROM fitness.v_activity WHERE user_id = ${userId}
            AND started_at >= '2025-06-26T00:00:00Z' AND started_at < '2025-06-27T00:00:00Z'`,
      );
      expect(before).toHaveLength(1);

      const result = await mutate("healthKitSync.pushWorkouts", {
        ...WORKOUT_SYNC_WINDOW,
        workouts: [retained],
      });
      expect(result.result.data.inserted).toBe(1);

      const [removed] = await testCtx.db.execute(
        sql`SELECT provider_absent_at FROM fitness.activity
            WHERE user_id = ${userId} AND external_id = 'hk:workout:healthkit-bridging-workout'`,
      );
      expect(removed).toBeDefined();
      expect(removed?.provider_absent_at).not.toBeNull();
      const activeRecords = await testCtx.db.execute<{ external_id: string; group_id: string }>(
        sql`SELECT external_id, group_id FROM fitness.activity
            WHERE user_id = ${userId}
              AND external_id IN ('healthkit-bridge-first', 'healthkit-bridge-second')
              AND provider_absent_at IS NULL AND deleted_at IS NULL
            ORDER BY external_id`,
      );
      expect(activeRecords.map((record) => record.external_id)).toEqual([
        "healthkit-bridge-first",
        "healthkit-bridge-second",
      ]);
      expect(activeRecords[0]?.group_id).not.toBe(activeRecords[1]?.group_id);
    });

    it("rolls back workout absence when grouping fails while retaining independently committed uploads", async () => {
      const userId = "00000000-0000-0000-0000-000000000001";
      await testCtx.db.execute(
        sql`INSERT INTO fitness.provider (id, name) VALUES ('whoop', 'WHOOP')
            ON CONFLICT (id) DO NOTHING`,
      );
      await testCtx.db.execute(
        sql`INSERT INTO fitness.activity
              (user_id, provider_id, external_id, canonical_type, provider_type, started_at, ended_at)
            VALUES
              (${userId}, 'whoop', 'atomic-healthkit-native-first', 'walking', 'walking',
                '2025-06-28T10:00:00Z', '2025-06-28T11:00:00Z'),
              (${userId}, 'whoop', 'atomic-healthkit-native-second', 'walking', 'walking',
                '2025-06-28T12:00:00Z', '2025-06-28T13:00:00Z')`,
      );
      const bridge = {
        uuid: "atomic-healthkit-bridge",
        workoutType: "52",
        startDate: "2025-06-28T10:00:00Z",
        endDate: "2025-06-28T13:00:00Z",
        duration: 10800,
        totalDistance: null,
        sourceName: "WHOOP",
        sourceBundle: "com.whoop.app",
      };
      const initial = await mutate("healthKitSync.pushWorkouts", {
        ...WORKOUT_SYNC_WINDOW,
        workouts: [bridge],
      });
      expect(initial.result.data.inserted).toBe(1);

      await testCtx.db.execute(sql`CREATE FUNCTION fitness.reject_healthkit_group_split()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF OLD.external_id IN ('atomic-healthkit-native-first', 'atomic-healthkit-native-second') THEN
            RAISE EXCEPTION 'Fixture activity grouping failure';
          END IF;
          RETURN NEW;
        END
        $$`);
      try {
        await testCtx.db.execute(sql`CREATE TRIGGER reject_healthkit_group_split
          BEFORE UPDATE OF group_id ON fitness.activity
          FOR EACH ROW WHEN (OLD.group_id IS DISTINCT FROM NEW.group_id)
          EXECUTE FUNCTION fitness.reject_healthkit_group_split()`);
        const result = await mutate("healthKitSync.pushWorkouts", {
          ...WORKOUT_SYNC_WINDOW,
          workouts: [
            {
              ...bridge,
              uuid: "atomic-healthkit-new-workout",
              startDate: "2025-06-29T10:00:00Z",
              endDate: "2025-06-29T11:00:00Z",
              duration: 3600,
            },
          ],
        });
        expect(result.error?.data.code).toBe("INTERNAL_SERVER_ERROR");

        const [retainedBridge] = await testCtx.db.execute(
          sql`SELECT provider_absent_at FROM fitness.activity
              WHERE user_id = ${userId} AND external_id = 'hk:workout:atomic-healthkit-bridge'`,
        );
        expect(retainedBridge).toBeDefined();
        expect(retainedBridge?.provider_absent_at).toBeNull();
        const uploads = await testCtx.db.execute(
          sql`SELECT external_id, provider_absent_at, deleted_at FROM fitness.activity
              WHERE user_id = ${userId} AND external_id = 'hk:workout:atomic-healthkit-new-workout'`,
        );
        expect(uploads).toEqual([
          {
            external_id: "hk:workout:atomic-healthkit-new-workout",
            provider_absent_at: null,
            deleted_at: null,
          },
        ]);
      } finally {
        await testCtx.db.execute(
          sql`DROP TRIGGER IF EXISTS reject_healthkit_group_split ON fitness.activity`,
        );
        await testCtx.db.execute(sql`DROP FUNCTION fitness.reject_healthkit_group_split()`);
      }
    });

    it("stores Hang Ten HealthKit workouts as hangboard sessions with intervals", async () => {
      const result = await mutate("healthKitSync.pushWorkouts", {
        ...WORKOUT_SYNC_WINDOW,
        workouts: [
          {
            uuid: "hang-ten-workout-uuid",
            workoutType: "20",
            startDate: "2025-06-06T06:00:00Z",
            endDate: "2025-06-06T06:00:10Z",
            duration: 10,
            totalDistance: null,
            sourceName: "Hang Ten",
            sourceBundle: "com.asherlc.hangten",
            device: { name: "My Watch", model: "Watch7,12", manufacturer: "Apple" },
            metadata: {
              HKMetadataKeyWorkoutBrandName: "Hang Ten",
              "HangTen.PlanName": "7/3 Repeaters",
              "HangTen.SessionID": "hang-ten-session-1",
              "HangTen.BoardID": "metolius-compact-ii",
              "HangTen.BoardName": "Metolius Compact II",
              "HangTen.ActivitySegments": JSON.stringify({
                version: 1,
                segments: [
                  {
                    stepID: "step-1",
                    stepNumber: 1,
                    kind: "work",
                    holdIDs: ["edge-19"],
                    holdType: "edge",
                    sizeMillimeters: 19,
                    durationSeconds: 7,
                  },
                  {
                    stepID: "step-1-rest",
                    stepNumber: 1,
                    kind: "rest",
                    holdIDs: [],
                    durationSeconds: 3,
                  },
                ],
              }),
            },
          },
        ],
      });

      expect(result.result.data.inserted).toBe(1);

      const activities = await testCtx.db.execute(
        sql`SELECT id, canonical_type, source_name, raw
            FROM fitness.activity
            WHERE provider_id = 'apple_health'
              AND external_id = 'hk:workout:hang-ten-workout-uuid'`,
      );
      expect(activities).toHaveLength(1);
      expect(activities[0]).toMatchObject({
        canonical_type: "hangboard",
        source_name: "Hang Ten",
        raw: {
          device: { name: "My Watch", model: "Watch7,12", manufacturer: "Apple" },
          hangTen: {
            sessionId: "hang-ten-session-1",
            planName: "7/3 Repeaters",
            boardId: "metolius-compact-ii",
            boardName: "Metolius Compact II",
          },
        },
      });

      const intervals = await testCtx.db.execute(
        sql`SELECT label, interval_type, started_at, ended_at
            FROM fitness.activity_interval
            WHERE activity_id = ${activities[0]?.id}
            ORDER BY interval_index`,
      );
      expect(intervals).toHaveLength(2);
      expect(intervals[0]).toMatchObject({
        label: "Step 1: 19 mm edge",
        interval_type: "work",
      });
      expect(new Date(intervals[0]?.started_at).toISOString()).toBe("2025-06-06T06:00:00.000Z");
      expect(new Date(intervals[0]?.ended_at).toISOString()).toBe("2025-06-06T06:00:07.000Z");
      expect(intervals[1]).toMatchObject({
        label: "Step 1: Rest",
        interval_type: "rest",
      });
      expect(new Date(intervals[1]?.started_at).toISOString()).toBe("2025-06-06T06:00:07.000Z");
      expect(new Date(intervals[1]?.ended_at).toISOString()).toBe("2025-06-06T06:00:10.000Z");
    });

    it("creates activity records from workout samples", async () => {
      const result = await mutate("healthKitSync.pushWorkouts", {
        ...WORKOUT_SYNC_WINDOW,
        workouts: [
          {
            uuid: "workout-uuid-1",
            workoutType: "37",
            startDate: "2025-06-06T06:00:00Z",
            endDate: "2025-06-06T06:45:00Z",
            duration: 2700,
            totalDistance: 5000,
            sourceName: "Apple Watch",
            sourceBundle: "com.apple.health",
          },
        ],
      });

      expect(result.result.data.inserted).toBe(1);

      const rows = await testCtx.db.execute(
        sql`SELECT * FROM fitness.activity
            WHERE provider_id = 'apple_health'
              AND external_id = 'hk:workout:workout-uuid-1'`,
      );
      expect(rows.length).toBe(1);
      expect(rows[0]?.canonical_type).toBe("running");
      expect(rows[0]?.raw).toEqual(expect.objectContaining({ sourceBundle: "com.apple.health" }));
    });

    it("maps unknown workout types to 'other'", async () => {
      const result = await mutate("healthKitSync.pushWorkouts", {
        ...WORKOUT_SYNC_WINDOW,
        workouts: [
          {
            uuid: "workout-uuid-unknown",
            workoutType: "999",
            startDate: "2025-06-06T10:00:00Z",
            endDate: "2025-06-06T10:30:00Z",
            duration: 1800,
            totalDistance: null,
            sourceName: "Apple Watch",
            sourceBundle: "com.apple.health",
          },
        ],
      });

      expect(result.result.data.inserted).toBe(1);

      const rows = await testCtx.db.execute(
        sql`SELECT * FROM fitness.activity
            WHERE provider_id = 'apple_health'
              AND external_id = 'hk:workout:workout-uuid-unknown'`,
      );
      expect(rows.length).toBe(1);
      expect(rows[0]?.canonical_type).toBe("other");
    });

    it("does not tombstone apple_health workouts when HealthKit returns an empty workout list", async () => {
      await mutate("healthKitSync.pushWorkouts", {
        ...WORKOUT_SYNC_WINDOW,
        workouts: [
          {
            uuid: "removed-workout-uuid",
            workoutType: "31",
            startDate: "2025-06-20T21:49:00Z",
            endDate: "2025-06-20T22:17:59Z",
            duration: 1738,
            totalDistance: null,
            sourceName: "WHOOP",
            sourceBundle: "com.whoop.app",
          },
        ],
      });

      await mutate("healthKitSync.pushWorkouts", {
        ...WORKOUT_SYNC_WINDOW,
        workouts: [],
      });

      const rows = await testCtx.db.execute(
        sql`SELECT provider_absent_at
            FROM fitness.activity
            WHERE provider_id = 'apple_health'
              AND external_id = 'hk:workout:removed-workout-uuid'`,
      );
      expect(rows[0]?.provider_absent_at).toBeNull();

      const visibleRows = await testCtx.db.execute(
        sql`SELECT v.id
            FROM fitness.v_activity v
            INNER JOIN fitness.activity a
              ON a.id = ANY(v.member_activity_ids)
            WHERE a.external_id = 'hk:workout:removed-workout-uuid'`,
      );
      expect(visibleRows).toHaveLength(1);
    });

    it("tombstones apple_health workouts missing from a later non-empty HealthKit sync window", async () => {
      await mutate("healthKitSync.pushWorkouts", {
        ...WORKOUT_SYNC_WINDOW,
        workouts: [
          {
            uuid: "removed-workout-uuid",
            workoutType: "31",
            startDate: "2025-06-20T21:49:00Z",
            endDate: "2025-06-20T22:17:59Z",
            duration: 1738,
            totalDistance: null,
            sourceName: "WHOOP",
            sourceBundle: "com.whoop.app",
          },
          {
            uuid: "still-present-workout-uuid",
            workoutType: "31",
            startDate: "2025-06-21T21:49:00Z",
            endDate: "2025-06-21T22:17:59Z",
            duration: 1738,
            totalDistance: null,
            sourceName: "WHOOP",
            sourceBundle: "com.whoop.app",
          },
        ],
      });

      await mutate("healthKitSync.pushWorkouts", {
        ...WORKOUT_SYNC_WINDOW,
        workouts: [
          {
            uuid: "still-present-workout-uuid",
            workoutType: "31",
            startDate: "2025-06-21T21:49:00Z",
            endDate: "2025-06-21T22:17:59Z",
            duration: 1738,
            totalDistance: null,
            sourceName: "WHOOP",
            sourceBundle: "com.whoop.app",
          },
        ],
      });

      const rows = await testCtx.db.execute(
        sql`SELECT provider_absent_at
            FROM fitness.activity
            WHERE provider_id = 'apple_health'
              AND external_id = 'hk:workout:removed-workout-uuid'`,
      );
      expect(rows[0]?.provider_absent_at).not.toBeNull();
    });

    it("does not tombstone an older apple_health workout when a duplicate sync identifier is present", async () => {
      const workout = {
        workoutType: "13",
        startDate: "2025-06-20T21:49:00Z",
        endDate: "2025-06-20T22:17:59Z",
        duration: 1738,
        totalDistance: 19642.3,
        sourceName: "Strava",
        sourceBundle: "com.strava.strava",
        metadata: {
          HKMetadataKeySyncIdentifier: "19016909441",
          HKMetadataKeySyncVersion: 1782091828,
        },
      };

      await mutate("healthKitSync.pushWorkouts", {
        ...WORKOUT_SYNC_WINDOW,
        workouts: [{ ...workout, uuid: "old-strava-workout-uuid" }],
      });

      await mutate("healthKitSync.pushWorkouts", {
        ...WORKOUT_SYNC_WINDOW,
        workouts: [
          {
            ...workout,
            uuid: "new-strava-workout-uuid",
            metadata: {
              HKMetadataKeySyncIdentifier: "19016909441",
              HKMetadataKeySyncVersion: 1782092778,
            },
          },
        ],
      });

      const rows = await testCtx.db.execute(
        sql`SELECT external_id, provider_absent_at
            FROM fitness.activity
            WHERE provider_id = 'apple_health'
              AND external_id IN (
                'hk:workout:old-strava-workout-uuid',
                'hk:workout:new-strava-workout-uuid'
              )
            ORDER BY external_id`,
      );
      expect(rows).toHaveLength(2);
      expect(rows[0]?.provider_absent_at).toBeNull();
      expect(rows[1]?.provider_absent_at).toBeNull();
    });
  });

  describe("pushSleepSamples", () => {
    it("creates sleep sessions with correct stage minutes", async () => {
      const result = await mutate("healthKitSync.pushSleepSamples", {
        samples: [
          {
            uuid: "sleep-inbed-1",
            startDate: "2025-06-07T22:00:00Z",
            endDate: "2025-06-08T06:30:00Z",
            value: "inBed",
            sourceName: "Apple Watch",
          },
          {
            uuid: "sleep-deep-1",
            startDate: "2025-06-07T22:30:00Z",
            endDate: "2025-06-07T23:30:00Z",
            value: "asleepDeep",
            sourceName: "Apple Watch",
          },
          {
            uuid: "sleep-rem-1",
            startDate: "2025-06-07T23:30:00Z",
            endDate: "2025-06-08T00:30:00Z",
            value: "asleepREM",
            sourceName: "Apple Watch",
          },
          {
            uuid: "sleep-light-1",
            startDate: "2025-06-08T00:30:00Z",
            endDate: "2025-06-08T04:30:00Z",
            value: "asleepCore",
            sourceName: "Apple Watch",
          },
          {
            uuid: "sleep-awake-1",
            startDate: "2025-06-08T04:30:00Z",
            endDate: "2025-06-08T04:45:00Z",
            value: "awake",
            sourceName: "Apple Watch",
          },
        ],
      });

      expect(result.result.data.inserted).toBe(1);

      const rows = await testCtx.db.execute(
        sql`SELECT * FROM fitness.sleep_session
            WHERE provider_id = 'apple_health'
              AND external_id = 'hk:sleep:sleep-inbed-1:Apple Watch'`,
      );
      expect(rows.length).toBe(1);
      expect(rows[0]?.deep_minutes).toBe(60);
      expect(rows[0]?.rem_minutes).toBe(60);
      expect(rows[0]?.light_minutes).toBe(240);
      expect(rows[0]?.awake_minutes).toBe(15);
      // Efficiency is not stored — derived in v_sleep view
      expect(rows[0]?.efficiency_pct).toBeNull();
    });

    it("derives a session from stage-only samples when inBed is missing", async () => {
      const result = await mutate("healthKitSync.pushSleepSamples", {
        samples: [
          {
            uuid: "stage-only-light-1",
            startDate: "2025-06-09T22:00:00Z",
            endDate: "2025-06-10T01:00:00Z",
            value: "asleepCore",
            sourceName: "Apple Watch",
          },
          {
            uuid: "stage-only-rem-1",
            startDate: "2025-06-10T01:00:00Z",
            endDate: "2025-06-10T02:00:00Z",
            value: "asleepREM",
            sourceName: "Apple Watch",
          },
          {
            uuid: "stage-only-deep-1",
            startDate: "2025-06-10T02:00:00Z",
            endDate: "2025-06-10T05:00:00Z",
            value: "asleepDeep",
            sourceName: "Apple Watch",
          },
          {
            uuid: "stage-only-awake-1",
            startDate: "2025-06-10T05:00:00Z",
            endDate: "2025-06-10T05:15:00Z",
            value: "awake",
            sourceName: "Apple Watch",
          },
        ],
      });

      expect(result.result.data.inserted).toBe(1);

      const rows = await testCtx.db.execute(
        sql`SELECT * FROM fitness.sleep_session
            WHERE provider_id = 'apple_health'
              AND external_id = 'hk:sleep:stage-only-light-1:Apple Watch'`,
      );
      expect(rows.length).toBe(1);
      expect(rows[0]?.deep_minutes).toBe(180);
      expect(rows[0]?.rem_minutes).toBe(60);
      expect(rows[0]?.light_minutes).toBe(180);
      expect(rows[0]?.awake_minutes).toBe(15);
      // Efficiency is not stored — derived in v_sleep view
      expect(rows[0]?.efficiency_pct).toBeNull();
    });
  });

  describe("pushWorkoutRoutes", () => {
    it("preserves the route source name on location metric rows", async () => {
      await mutate("healthKitSync.pushWorkouts", {
        ...WORKOUT_SYNC_WINDOW,
        workouts: [
          {
            uuid: "route-source-workout-1",
            workoutType: "37",
            startDate: "2025-06-09T06:00:00Z",
            endDate: "2025-06-09T06:30:00Z",
            duration: 1800,
            totalDistance: 4000,
            sourceName: "Route Watch",
            sourceBundle: "com.apple.health",
          },
        ],
      });

      const result = await mutate("healthKitSync.pushWorkoutRoutes", {
        routes: [
          {
            workoutUuid: "route-source-workout-1",
            sourceName: "Route Watch",
            locations: [
              {
                date: "2025-06-09T06:10:00Z",
                lat: 40.7128,
                lng: -74.006,
              },
            ],
          },
        ],
      });

      expect(result.result.data.inserted).toBe(1);

      const locationEvent = publishedMetricStreamEvents.find(
        (event) =>
          event.providerId === "apple_health" &&
          event.channel === "location" &&
          event.deviceId === "Route Watch",
      );
      expect(locationEvent).toBeDefined();
    });
  });

  describe("deduplication", () => {
    it("re-push publishes idempotent body metric stream events", async () => {
      const samples = [
        {
          type: "HKQuantityTypeIdentifierBodyMass",
          value: 80.0,
          unit: "kg",
          startDate: "2025-06-10T08:00:00Z",
          endDate: "2025-06-10T08:00:00Z",
          sourceName: "Apple Health",
          sourceBundle: "com.apple.Health",
          uuid: "dedup-body-uuid-1",
        },
      ];

      await mutate("healthKitSync.pushQuantitySamples", { samples });
      await mutate("healthKitSync.pushQuantitySamples", { samples });

      const dedupEvents = publishedMetricStreamEvents.filter(
        (event) =>
          event.providerId === "apple_health" &&
          event.externalId === "hk:dedup-body-uuid-1" &&
          event.channel === "body_weight",
      );
      // Metric stream ingestion is append-only; ClickHouse dedupes on deterministic event id.
      expect(dedupEvents.length).toBe(2);
      expect(new Set(dedupEvents.map((event) => event.id)).size).toBe(1);
    });

    it("does not create duplicate workouts on re-push", async () => {
      const workouts = [
        {
          uuid: "dedup-workout-uuid-1",
          workoutType: "37",
          startDate: "2025-06-10T06:00:00Z",
          endDate: "2025-06-10T06:45:00Z",
          duration: 2700,
          totalDistance: 5000,
          sourceName: "Apple Watch",
          sourceBundle: "com.apple.health",
        },
      ];

      await mutate("healthKitSync.pushWorkouts", { ...WORKOUT_SYNC_WINDOW, workouts });
      await mutate("healthKitSync.pushWorkouts", { ...WORKOUT_SYNC_WINDOW, workouts });

      const rows = await testCtx.db.execute(
        sql`SELECT * FROM fitness.activity
            WHERE provider_id = 'apple_health'
              AND external_id = 'hk:workout:dedup-workout-uuid-1'`,
      );
      expect(rows.length).toBe(1);
    });

    it("does not create duplicate sleep sessions on re-push", async () => {
      const samples = [
        {
          uuid: "dedup-sleep-inbed-1",
          startDate: "2025-06-10T22:00:00Z",
          endDate: "2025-06-11T06:00:00Z",
          value: "inBed",
          sourceName: "Apple Watch",
        },
        {
          uuid: "dedup-sleep-deep-1",
          startDate: "2025-06-10T23:00:00Z",
          endDate: "2025-06-11T00:00:00Z",
          value: "asleepDeep",
          sourceName: "Apple Watch",
        },
      ];

      await mutate("healthKitSync.pushSleepSamples", { samples });
      await mutate("healthKitSync.pushSleepSamples", { samples });

      const rows = await testCtx.db.execute(
        sql`SELECT * FROM fitness.sleep_session
            WHERE provider_id = 'apple_health'
              AND external_id = 'hk:sleep:dedup-sleep-inbed-1:Apple Watch'`,
      );
      expect(rows.length).toBe(1);
    });
  });

  describe("authentication rejection telemetry", () => {
    const TEST_USER_ID = "00000000-0000-0000-0000-000000000001";

    async function insertExpiredSession(): Promise<string> {
      const sessionId = randomUUID();
      await testCtx.db.execute(
        sql`INSERT INTO fitness.session (id, user_id, expires_at)
            VALUES (${sessionId}, ${TEST_USER_ID}, ${new Date("2020-01-01").toISOString()})`,
      );
      return sessionId;
    }

    async function mutateWithHeaders(
      path: string,
      headers: Record<string, string>,
      input: Record<string, unknown> = { samples: [] },
    ) {
      const res = await fetch(`${baseUrl}/api/trpc/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(input),
      });
      return { status: res.status, body: await res.json() };
    }

    function rejectionLogCalls(infoSpy: ReturnType<typeof vi.spyOn<typeof logger, "info">>) {
      return infoSpy.mock.calls.filter(([message]) => message === "healthkit_auth_rejected");
    }

    async function expectUnauthorizedRejection(
      headers: Record<string, string>,
      expected: { reason: string; sessionSource: string },
    ) {
      const infoSpy = vi.spyOn(logger, "info");
      try {
        const { status, body } = await mutateWithHeaders(
          "healthKitSync.pushQuantitySamples",
          headers,
        );

        expect(status).toBe(401);
        expect(body.error.data.code).toBe("UNAUTHORIZED");
        const rejectionId = body.error.data.healthKitRejectionId;
        expect(z.uuid({ version: "v4" }).safeParse(rejectionId).success).toBe(true);
        expect(body.error.data.healthKitAuthRejectionReason).toBeUndefined();
        expect(body.error.data.healthKitAuthSessionSource).toBeUndefined();
        expect(JSON.stringify(body)).not.toContain(expected.reason);

        const logs = rejectionLogCalls(infoSpy);
        expect(logs).toHaveLength(1);
        expect(logs[0]?.[1]).toEqual({
          event: "healthkit_auth_rejected",
          healthKitRejectionId: rejectionId,
          procedure: "healthKitSync.pushQuantitySamples",
          healthKitAuthRejectionReason: expected.reason,
          healthKitAuthSessionSource: expected.sessionSource,
        });
        return rejectionId;
      } finally {
        infoSpy.mockRestore();
      }
    }

    it.each([
      {
        name: "expired cookie session",
        makeHeaders: async () => ({ Cookie: `session=${await insertExpiredSession()}` }),
        reason: "expired",
        sessionSource: "cookie",
      },
      {
        name: "expired bearer session",
        makeHeaders: async () => ({ Authorization: `Bearer ${await insertExpiredSession()}` }),
        reason: "expired",
        sessionSource: "bearer",
      },
      {
        name: "deleted session",
        makeHeaders: async () => {
          const session = await createSession(testCtx.db, TEST_USER_ID);
          await deleteSession(testCtx.db, session.sessionId);
          return { Cookie: `session=${session.sessionId}` };
        },
        reason: "unknown_or_revoked",
        sessionSource: "cookie",
      },
      {
        name: "unknown session",
        makeHeaders: async () => ({ Cookie: `session=${randomUUID()}` }),
        reason: "unknown_or_revoked",
        sessionSource: "cookie",
      },
      {
        name: "missing credential",
        makeHeaders: async () => ({}),
        reason: "missing_credential",
        sessionSource: "none",
      },
    ])(
      "returns a rejection id and logs $reason for $name",
      async ({ makeHeaders, reason, sessionSource }) => {
        await expectUnauthorizedRejection(await makeHeaders(), { reason, sessionSource });
      },
    );
  });
});
