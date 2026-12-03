import { describe, expect, it, vi } from "vitest";
import { createTestCallerFactory, makeMockSensorStore } from "./test-helpers.ts";

const { cachedProtectedQuery } = vi.hoisted(() => ({ cachedProtectedQuery: vi.fn() }));

vi.mock("../trpc.ts", async () => {
  const { initTRPC } = await import("@trpc/server");
  const trpc = initTRPC.create();
  cachedProtectedQuery.mockReturnValue(trpc.procedure);
  return { router: trpc.router, cachedProtectedQuery };
});

describe("deviceDiagnosticsRouter", () => {
  it("scopes cached results to the caller’s data access window", async () => {
    await import("./device-diagnostics.ts");
    expect(cachedProtectedQuery).toHaveBeenCalledWith(
      expect.objectContaining({ scopeByAccessWindow: true }),
    );
  });

  it.each(["2026-02-29", "2099-01-01"])(
    "rejects an invalid or future day %s before querying sensors",
    async (date) => {
      const { deviceDiagnosticsRouter } = await import("./device-diagnostics.ts");
      const sensorStore = makeMockSensorStore([]);
      const caller = createTestCallerFactory(deviceDiagnosticsRouter)({
        db: { execute: vi.fn() },
        sensorStore,
        userId: "10000000-0000-4000-8000-000000000001",
        timezone: "America/Los_Angeles",
        accessWindow: { kind: "full", paid: true, reason: "paid_grant" },
      });

      await expect(caller.dailyCoverage({ date })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(sensorStore.query).not.toHaveBeenCalled();
    },
  );

  it("reports an inaccessible date instead of returning an empty timeline", async () => {
    const { deviceDiagnosticsRouter } = await import("./device-diagnostics.ts");
    const sensorStore = makeMockSensorStore([]);
    const caller = createTestCallerFactory(deviceDiagnosticsRouter)({
      db: { execute: vi.fn() },
      sensorStore,
      userId: "10000000-0000-4000-8000-000000000001",
      timezone: "America/Los_Angeles",
      accessWindow: {
        kind: "limited",
        paid: false,
        reason: "free_recent_week",
        startDate: "2026-11-03",
        endDateExclusive: "2026-11-10",
      },
    });

    await expect(caller.dailyCoverage({ date: "2026-11-01" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(sensorStore.query).not.toHaveBeenCalled();
  });
});
