import { TRPCError } from "@trpc/server";
import { enqueueWhoopAlarm } from "dofek/jobs/enqueue-whoop-alarm";
import {
  isWhoopAlarmNetworkFailure,
  recordWhoopAlarmNetworkFailure,
  WHOOP_ALARM_NETWORK_FAILURE_MESSAGE,
  type WhoopAlarmJobData,
  whoopAlarmInputs,
} from "dofek/jobs/process-whoop-alarm-job";
import { captureException } from "dofek/lib/error-reporting";
import { whoopAlarmStateSchema } from "dofek/providers/whoop/alarm-schedule";
import { protectedProcedure, router } from "../trpc.ts";

const unavailableMessage =
  "The WHOOP alarm service is unavailable. Check that WHOOP is connected in Dofek and refresh before trying again.";

function gatewayError(): TRPCError {
  return new TRPCError({ code: "BAD_GATEWAY", message: unavailableMessage });
}

async function runAlarmOperation(userId: string, operation: WhoopAlarmJobData["operation"]) {
  let result: Awaited<ReturnType<typeof enqueueWhoopAlarm>>;
  try {
    result = await enqueueWhoopAlarm(userId, operation);
  } catch (error: unknown) {
    if (error instanceof Error && error.message === WHOOP_ALARM_NETWORK_FAILURE_MESSAGE) {
      throw gatewayError();
    }
    if (isWhoopAlarmNetworkFailure(error)) {
      recordWhoopAlarmNetworkFailure("queue");
      throw gatewayError();
    }
    captureException(error, { tags: { operation: "whoopAlarm" } });
    throw gatewayError();
  }

  if ("state" in result) return result.state;
  switch (result.error) {
    case "scheduleChanged":
      throw new TRPCError({
        code: "CONFLICT",
        message: "The wake schedule changed. Refresh and try again.",
      });
    case "cannotSkip":
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "This wake cannot be skipped independently of your other WHOOP alarms.",
      });
    case "requestExpired":
      throw new TRPCError({
        code: "TIMEOUT",
        message: "The alarm request expired. Refresh and try again.",
      });
    case "accountUnavailable":
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "This Dofek account cannot change WHOOP alarms.",
      });
    case "connectionRequired":
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Connect WHOOP in Dofek before using cloud alarm controls.",
      });
  }
}

export const whoopAlarmRouter = router({
  schedule: protectedProcedure
    .input(whoopAlarmInputs.read)
    .output(whoopAlarmStateSchema)
    .query(({ ctx, input }) => runAlarmOperation(ctx.userId, { action: "read", ...input })),
  save: protectedProcedure
    .input(whoopAlarmInputs.save)
    .output(whoopAlarmStateSchema)
    .mutation(({ ctx, input }) => runAlarmOperation(ctx.userId, { action: "save", ...input })),
  setEnabled: protectedProcedure
    .input(whoopAlarmInputs.enable)
    .output(whoopAlarmStateSchema)
    .mutation(({ ctx, input }) => runAlarmOperation(ctx.userId, { action: "enable", ...input })),
  skipNext: protectedProcedure
    .input(whoopAlarmInputs.skip)
    .output(whoopAlarmStateSchema)
    .mutation(({ ctx, input }) => runAlarmOperation(ctx.userId, { action: "skip", ...input })),
});
