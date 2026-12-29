import {
  recordWhoopAlarmNetworkFailure,
  WHOOP_ALARM_NETWORK_FAILURE_MESSAGE,
} from "dofek/jobs/process-whoop-alarm-job";
import { describe, expect, it, vi } from "vitest";
import { whoopAlarmRouter } from "./whoop-alarm.ts";

const { enqueue, captureException } = vi.hoisted(() => ({
  enqueue: vi.fn(),
  captureException: vi.fn(),
}));

vi.mock("dofek/jobs/enqueue-whoop-alarm", () => ({ enqueueWhoopAlarm: enqueue }));
vi.mock("dofek/lib/error-reporting", () => ({ captureException }));
vi.mock("dofek/jobs/process-whoop-alarm-job", async (importOriginal) => {
  const actual = await importOriginal<typeof import("dofek/jobs/process-whoop-alarm-job")>();
  return {
    ...actual,
    isWhoopAlarmNetworkFailure: vi.fn(actual.isWhoopAlarmNetworkFailure),
    recordWhoopAlarmNetworkFailure: vi.fn(),
  };
});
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
    vi.mocked(recordWhoopAlarmNetworkFailure).mockClear();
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
    expect(recordWhoopAlarmNetworkFailure).not.toHaveBeenCalled();
  });

  it("reports unknown queue failures and returns a gateway error", async () => {
    captureException.mockClear();
    vi.mocked(recordWhoopAlarmNetworkFailure).mockClear();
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
    expect(recordWhoopAlarmNetworkFailure).not.toHaveBeenCalled();
  });

  it("counts a confirmed enqueue transport failure once and suppresses Sentry", async () => {
    captureException.mockClear();
    vi.mocked(recordWhoopAlarmNetworkFailure).mockClear();
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:6379"), {
      code: "ECONNREFUSED",
    });
    enqueue.mockRejectedValueOnce(new Error("Queue connection failed", { cause }));
    const caller = whoopAlarmRouter.createCaller({ userId: "signed-in-user" });
    await expect(caller.schedule({ timezone })).rejects.toMatchObject({
      code: "BAD_GATEWAY",
      message: gatewayMessage,
    });
    expect(recordWhoopAlarmNetworkFailure).toHaveBeenCalledExactlyOnceWith("queue");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("maps a failed job with the exact WHOOP network marker to 502 without recounting or Sentry", async () => {
    captureException.mockClear();
    vi.mocked(recordWhoopAlarmNetworkFailure).mockClear();
    enqueue.mockRejectedValueOnce(new Error(WHOOP_ALARM_NETWORK_FAILURE_MESSAGE));
    const caller = whoopAlarmRouter.createCaller({ userId: "signed-in-user" });
    await expect(caller.schedule({ timezone })).rejects.toMatchObject({
      code: "BAD_GATEWAY",
      message: gatewayMessage,
    });
    expect(recordWhoopAlarmNetworkFailure).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });
});
