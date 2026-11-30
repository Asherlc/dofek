import { describe, expect, it, vi } from "vitest";
import { whoopAlarmRouter } from "./whoop-alarm.ts";

const { enqueue } = vi.hoisted(() => ({ enqueue: vi.fn() }));

vi.mock("dofek/jobs/enqueue-whoop-alarm", () => ({ enqueueWhoopAlarm: enqueue }));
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

describe("whoopAlarmRouter", () => {
  it("passes the authenticated user's identity to the worker", async () => {
    const state = {
      enabled: true,
      schedules: [],
      nextWake: null,
      skippedWake: null,
      canSkip: false,
      hasOtherActiveAlarms: false,
    };
    enqueue.mockResolvedValueOnce({ state });
    const caller = whoopAlarmRouter.createCaller({ userId: "signed-in-user" });
    await expect(caller.schedule({ timezone })).resolves.toEqual(state);
    expect(enqueue).toHaveBeenCalledWith("signed-in-user", { action: "read", timezone });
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
});
