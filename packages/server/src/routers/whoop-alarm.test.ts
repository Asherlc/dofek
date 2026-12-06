import { describe, expect, it, vi } from "vitest";
import { registry } from "../lib/metrics.ts";
import { whoopAlarmRouter } from "./whoop-alarm.ts";

const { enqueue, captureException } = vi.hoisted(() => ({
  enqueue: vi.fn(),
  captureException: vi.fn(),
}));

vi.mock("dofek/jobs/enqueue-whoop-alarm", () => ({ enqueueWhoopAlarm: enqueue }));
vi.mock("dofek/lib/error-reporting", () => ({ captureException }));
vi.mock("../trpc.ts", async () => {
  const { initTRPC, TRPCError } = await import("@trpc/server");
  const trpc = initTRPC.context<{ userId: string | null }>().create();
  return {
    router: trpc.router,
    protectedProcedure: trpc.procedure.use(({ ctx, next }) => {
      if (!ctx.userId) throw new TRPCError({ code: "UNAUTHORIZED" });
      return next({ ctx: { userId: ctx.userId } });
    }),
  };
});

const timezone = "America/Los_Angeles";
const gatewayMessage =
  "The WHOOP alarm service is unavailable. Check that WHOOP is connected in Dofek and refresh before trying again.";

async function networkFailureCount(): Promise<number> {
  const metric = registry.getSingleMetric("whoop_alarm_network_failures_total");
  if (!metric) return 0;
  const { values } = await metric.get();
  return values[0]?.value ?? 0;
}

const state = {
  enabled: true,
  schedules: [],
  nextWake: null,
  skippedWake: null,
  canSkip: false,
  hasOtherActiveAlarms: false,
};

describe("whoopAlarmRouter", () => {
  it("passes the authenticated user's identity to the worker", async () => {
    enqueue.mockResolvedValueOnce({ state });
    const caller = whoopAlarmRouter.createCaller({ userId: "signed-in-user" });
    await expect(caller.schedule({ timezone })).resolves.toEqual(state);
    expect(enqueue).toHaveBeenCalledWith("signed-in-user", { action: "read", timezone });
  });

  it("dispatches a recurring schedule and an enable change", async () => {
    const caller = whoopAlarmRouter.createCaller({ userId: "signed-in-user" });
    const input = {
      timezone,
      schedule: { wakeTime: "07:00:00", enabled: true, days: ["MONDAY"] },
    } satisfies Parameters<typeof caller.save>[0];
    enqueue.mockResolvedValueOnce({ state });
    await expect(caller.save(input)).resolves.toEqual(state);
    expect(enqueue).toHaveBeenLastCalledWith("signed-in-user", { action: "save", ...input });

    const disabled = { ...state, enabled: false };
    enqueue.mockResolvedValueOnce({ state: disabled });
    await expect(caller.setEnabled({ timezone, enabled: false })).resolves.toEqual(disabled);
    expect(enqueue).toHaveBeenLastCalledWith("signed-in-user", {
      action: "enable",
      timezone,
      enabled: false,
    });
  });

  it("rejects unauthenticated alarm changes", async () => {
    const caller = whoopAlarmRouter.createCaller({ userId: null });
    await expect(caller.setEnabled({ enabled: false, timezone })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });

  it("returns a conflict when the next wake changed", async () => {
    enqueue.mockResolvedValueOnce({ error: "scheduleChanged" });
    const caller = whoopAlarmRouter.createCaller({ userId: "signed-in-user" });
    await expect(
      caller.skipNext({
        timezone,
        expectedWake: { scheduleId: "alarm", at: "2026-12-01T15:00:00Z" },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it.each([
    ["cannotSkip", "PRECONDITION_FAILED"],
    ["requestExpired", "TIMEOUT"],
    ["accountUnavailable", "FORBIDDEN"],
  ])("maps a worker %s result to %s", async (error, code) => {
    enqueue.mockResolvedValueOnce({ error });
    const caller = whoopAlarmRouter.createCaller({ userId: "signed-in-user" });
    const expectedWake = { scheduleId: "alarm", at: "2026-12-01T15:00:00Z" };
    await expect(caller.skipNext({ timezone, expectedWake })).rejects.toMatchObject({ code });
    expect(enqueue).toHaveBeenLastCalledWith("signed-in-user", {
      action: "skip",
      timezone,
      expectedWake,
    });
  });

  it("maps connectionRequired to PRECONDITION_FAILED without counting a network failure", async () => {
    captureException.mockClear();
    const before = await networkFailureCount();
    enqueue.mockResolvedValueOnce({ error: "connectionRequired" });
    const caller = whoopAlarmRouter.createCaller({ userId: "signed-in-user" });
    await expect(caller.schedule({ timezone })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Connect WHOOP in Dofek before using cloud alarm controls.",
    });
    expect(enqueue).toHaveBeenLastCalledWith("signed-in-user", {
      action: "read",
      timezone,
    });
    expect(captureException).not.toHaveBeenCalled();
    expect(await networkFailureCount()).toBe(before);
  });

  it("reports unknown queue failures and returns a gateway error", async () => {
    captureException.mockClear();
    const before = await networkFailureCount();
    const failure = new Error("Queue connection failed");
    enqueue.mockRejectedValueOnce(failure);
    const caller = whoopAlarmRouter.createCaller({ userId: "signed-in-user" });
    await expect(caller.schedule({ timezone })).rejects.toMatchObject({
      code: "BAD_GATEWAY",
      message: gatewayMessage,
    });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(failure, {
      tags: { operation: "whoopAlarm" },
    });
    expect(await networkFailureCount()).toBe(before);
  });

  it("counts a confirmed enqueue transport failure once and suppresses Sentry", async () => {
    captureException.mockClear();
    const before = await networkFailureCount();
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:6379"), {
      code: "ECONNREFUSED",
    });
    enqueue.mockRejectedValueOnce(new Error("Queue connection failed", { cause }));
    const caller = whoopAlarmRouter.createCaller({ userId: "signed-in-user" });
    await expect(caller.schedule({ timezone })).rejects.toMatchObject({
      code: "BAD_GATEWAY",
      message: gatewayMessage,
    });
    expect(await networkFailureCount()).toBe(before + 1);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("counts a typed worker network result once and suppresses Sentry", async () => {
    captureException.mockClear();
    const before = await networkFailureCount();
    enqueue.mockResolvedValueOnce({ error: "networkFailure" });
    const caller = whoopAlarmRouter.createCaller({ userId: "signed-in-user" });
    await expect(caller.schedule({ timezone })).rejects.toMatchObject({
      code: "BAD_GATEWAY",
      message: gatewayMessage,
    });
    expect(await networkFailureCount()).toBe(before + 1);
    expect(captureException).not.toHaveBeenCalled();
  });
});
