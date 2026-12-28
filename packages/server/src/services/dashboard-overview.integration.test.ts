import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { setupTestDatabase } from "../../../../src/db/test-helpers.ts";
import {
  createClickHouseTestActivitySensorReaderStore,
  executeClickHouseTestCommand,
} from "../routers/clickhouse-integration-test-helpers.ts";
import { loadDashboardOverview } from "./dashboard-overview.ts";

describe("dashboard-overview integration", () => {
  it("returns two visible dates and picks the newest recent duration", async () => {
    const testContext = await setupTestDatabase();
    const userId = randomUUID();
    try {
      const sensorStore = await createClickHouseTestActivitySensorReaderStore(testContext);
      await executeClickHouseTestCommand(
        testContext,
        `
        INSERT INTO analytics.daily_sleep (user_id, date, duration_minutes, is_deleted)
        SELECT
          toUUID('${userId}'),
          toDate('2026-06-30') - number,
          if(number = 0, NULL, 1),
          number = 2
        FROM numbers(90)
      `,
      );

      const queryMock = vi.spyOn(sensorStore, "query");

      const fullAccessInput = {
        accessWindow: { kind: "full" as const },
        endDate: "2026-06-30",
        sensorStore,
        userId,
      };
      const fullAccessResult = await loadDashboardOverview(fullAccessInput);
      expect(fullAccessResult.latestDate).toBe("2026-06-30");
      expect(fullAccessResult.sleep?.lastNight?.date).toBe("2026-06-29");
      await expect(queryMock.mock.results[0]?.value).resolves.toHaveLength(2);

      const restrictedResult = await loadDashboardOverview({
        ...fullAccessInput,
        accessWindow: {
          kind: "limited",
          startDate: "2026-06-01",
          endDateExclusive: "2026-06-29",
        },
      });
      expect(restrictedResult.latestDate).toBe("2026-06-27");
      expect(restrictedResult.sleep?.lastNight).toBeNull();

      const emptyResult = await loadDashboardOverview({
        ...fullAccessInput,
        endDate: "2026-09-28",
      });
      expect(emptyResult.latestDate).toBeNull();

      const validResult = await loadDashboardOverview({
        ...fullAccessInput,
        endDate: "2026-06-29",
      });
      expect(validResult.latestDate).toBe("2026-06-29");
      expect(validResult.sleep?.lastNight?.date).toBe("2026-06-29");
    } finally {
      await testContext.cleanup();
    }
  });
});
