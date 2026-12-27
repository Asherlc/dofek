import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { drizzleSchema as schema } from "../../db/drizzle-schema.ts";
import { TEST_USER_ID } from "../../db/schema/core.ts";
import { setupTestDatabase } from "../../db/test-helpers.ts";
import { runWithTokenUser } from "../../db/token-user-context.ts";
import { createCapturingMetricStreamPublisher } from "../test-helpers.ts";
import { importAppleHealthFile } from "./import.ts";

function record(type: string, date: string, unit: string, value: number, source = "Watch") {
  return `<Record type="HKQuantityTypeIdentifier${type}" sourceName="${source}" unit="${unit}" value="${value}" startDate="${date}" endDate="${date}" creationDate="${date}"/>`;
}

it("replaces whole source days while replaying only stream samples at or after the cutoff", async () => {
  const context = await setupTestDatabase();
  const dir = mkdtempSync(join(tmpdir(), "apple-health-replay-"));
  const path = join(dir, "export.xml");
  const west = "2024-03-01 20:00:00 -0800";
  const east = "2024-03-02 02:00:00 +0800";
  const morning = "2024-03-02 11:00:00 +0000";
  const noon = "2024-03-02 12:00:00 +0000";
  const capture = createCapturingMetricStreamPublisher();
  const run = (since: string) =>
    runWithTokenUser(TEST_USER_ID, () =>
      importAppleHealthFile(context.db, path, new Date(since), () => {}, capture.publisher),
    );
  try {
    // Only the full import splits the two stand samples across the 5,000-record batch boundary.
    writeFileSync(
      path,
      `<HealthData>
      ${record("ActiveEnergyBurned", "2024-03-01 01:00:00 +0000", "kcal", 1).repeat(4999)}
      ${record("AppleStandTime", morning, "min", 30)}
      ${record("AppleStandTime", noon, "min", 30)}
      ${record("BodyMass", noon, "lb", 150, "Scale A")}
      ${record("BodyMass", noon, "kg", 80, "Scale B")}
      ${record("Height", noon, "in", 70)}
      ${record("DistanceWalkingRunning", morning, "m", 500)}
      ${record("DistanceWalkingRunning", noon, "km", 1)}
      ${record("DistanceWheelchair", noon, "km", 2)}
      ${record("AppleSleepingWristTemperature", east, "degF", 95)}
      ${record("AppleSleepingWristTemperature", noon, "degC", 37)}
      ${record("StepCount", west, "count", 100)}
      ${record("StepCount", east, "count", 200)}
      ${record("StepCount", morning, "count", 300)}
      ${record("DietaryWater", morning, "L", 1.5)}
      ${record("OxygenSaturation", west, "%", 0.94)}
      ${record("OxygenSaturation", east, "%", 0.96)}
      ${record("OxygenSaturation", noon, "%", 0.98)}
    </HealthData>`,
    );
    for (const since of ["2024-03-01", "2024-03-02", "2024-03-02T12:00:00Z"]) {
      capture.publishedMetricStreamRows.length = 0;
      expect((await run(since)).errors).toEqual([]);
      const days = await context.db
        .select()
        .from(schema.dailyMetrics)
        .orderBy(schema.dailyMetrics.date);
      expect.soft(days).toMatchObject([
        { date: "2024-03-01", steps: 100, spo2Avg: 94 },
        {
          date: "2024-03-02",
          steps: 500,
          standHours: 1,
          spo2Avg: 97,
          distanceKm: 1.5,
          wheelchairDistanceKm: 2,
          skinTempC: 36,
        },
      ]);
      expect
        .soft(await context.db.select().from(schema.foodEntryNutrient))
        .toMatchObject([{ amount: 1500 }]);
      const weights = capture.publishedMetricStreamRows.filter(
        (row) => row.channel === "body_weight",
      );
      expect.soft(weights).toMatchObject([
        { deviceId: "Scale A", scalar: expect.closeTo(68.03886, 4) },
        { deviceId: "Scale B", scalar: 80 },
      ]);
      expect
        .soft(capture.publishedMetricStreamRows.find((row) => row.channel === "height")?.scalar)
        .toBeCloseTo(177.8);
      const samples = capture.publishedMetricStreamRows.filter((row) => row.channel === "spo2");
      expect
        .soft(samples.map((row) => row.scalar).sort())
        .toEqual(
          since === "2024-03-01"
            ? [0.94, 0.96, 0.98]
            : since === "2024-03-02"
              ? [0.94, 0.98]
              : [0.98],
        );
    }
    for (const [type, date] of [
      ["BodyMass", noon],
      ["DietaryWater", morning],
      ["AppleSleepingWristTemperature", east],
    ] as const) {
      writeFileSync(path, `<HealthData>${record(type, date, "unsupported", 100)}</HealthData>`);
      capture.deletedMetricStreamScopes.length = 0;
      const invalid = await run("2024-03-02T12:00:00Z");
      expect(invalid.errors[0]?.message).toContain("unsupported");
      expect(capture.deletedMetricStreamScopes).toHaveLength(0);
      expect(await context.db.select().from(schema.dailyMetrics)).toHaveLength(2);
      expect(await context.db.select().from(schema.foodEntryNutrient)).toMatchObject([
        { amount: 1500 },
      ]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await context.cleanup();
  }
}, 120_000);
