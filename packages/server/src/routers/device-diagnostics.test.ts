import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestCallerFactory, makeMockSensorStore } from "./test-helpers.ts";

const { cachedProtectedQuery } = vi.hoisted(() => ({ cachedProtectedQuery: vi.fn() }));

vi.mock("../trpc.ts", async () => {
  const { initTRPC } = await import("@trpc/server");
  const trpc = initTRPC.create();
  cachedProtectedQuery.mockReturnValue(trpc.procedure);
  return { router: trpc.router, cachedProtectedQuery };
});

describe("deviceDiagnosticsRouter", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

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

  it("includes the first accessible day and excludes dates outside the window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-12T07:30:00.000Z"));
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
    await expect(caller.dailyCoverage({ date: "2026-11-10" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(sensorStore.query).not.toHaveBeenCalled();
    await expect(caller.dailyCoverage({ date: "2026-11-03" })).resolves.toMatchObject({
      date: "2026-11-03",
      tracks: [],
    });
    expect(sensorStore.query).toHaveBeenCalledOnce();
  });

  it("accepts today in the caller's time zone for full access", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-12T07:30:00.000Z"));
    const { deviceDiagnosticsRouter } = await import("./device-diagnostics.ts");
    const caller = createTestCallerFactory(deviceDiagnosticsRouter)({
      db: { execute: vi.fn() },
      sensorStore: makeMockSensorStore([[{ observations: [], pending: 0 }], []]),
      userId: "10000000-0000-4000-8000-000000000001",
      timezone: "America/Los_Angeles",
      accessWindow: { kind: "full", paid: true, reason: "paid_grant" },
    });

    await expect(caller.dailyCoverage({ date: "2026-11-11" })).resolves.toMatchObject({
      date: "2026-11-11",
      timeZone: "America/Los_Angeles",
      dayStart: "2026-11-11T08:00:00.000Z",
      dayEnd: "2026-11-12T08:00:00.000Z",
    });
    await expect(caller.dailyCoverage({ date: "2026-11-12" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });
});
