/// <reference lib="esnext.temporal" />

import { ProviderRequestTimeoutError } from "@dofek/provider-http/rate-limit";
import { WhoopClient } from "@dofek/whoop/client";
import type { WhoopAuthToken } from "@dofek/whoop/types";
import { metrics } from "@opentelemetry/api";
import { z } from "zod";
import type { SyncDatabase } from "../db/index.ts";
import {
  type WhoopAlarmWake,
  whoopAlarmScheduleSchema,
  whoopAlarmSkipKey,
  whoopAlarmState,
  whoopAlarmStateSchema,
  whoopAlarmTimezoneSchema,
  whoopAlarmWakeSchema,
} from "../providers/whoop/alarm-schedule.ts";
import { resolveWhoopTokens, WhoopNotConnectedError } from "../providers/whoop/resolve-tokens.ts";
import { getSharedRedisConnection } from "./queues.ts";

const readAlarmInput = z.object({ timezone: whoopAlarmTimezoneSchema });
const saveAlarmInput = readAlarmInput.extend({
  schedule: whoopAlarmScheduleSchema.partial({ id: true }),
});
const enableAlarmInput = readAlarmInput.extend({ enabled: z.boolean() });
const skipAlarmInput = readAlarmInput.extend({ expectedWake: whoopAlarmWakeSchema });

export const whoopAlarmInputs = {
  read: readAlarmInput,
  save: saveAlarmInput,
  enable: enableAlarmInput,
  skip: skipAlarmInput,
};

export const whoopAlarmJobDataSchema = z.object({
  userId: z.uuid(),
  expiresAt: z.number(),
  operation: z.discriminatedUnion("action", [
    readAlarmInput.extend({ action: z.literal("read") }),
    saveAlarmInput.extend({ action: z.literal("save") }),
    enableAlarmInput.extend({ action: z.literal("enable") }),
    skipAlarmInput.extend({ action: z.literal("skip") }),
  ]),
});

export const whoopAlarmJobResultSchema = z.union([
  z.object({ state: whoopAlarmStateSchema }),
  z.object({
    error: z.enum([
      "scheduleChanged",
      "cannotSkip",
      "requestExpired",
      "accountUnavailable",
      "connectionRequired",
    ]),
  }),
]);

const WHOOP_ALARM_TRANSPORT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const whoopAlarmMeter = metrics.getMeter("dofek-whoop-alarm", "1.0.0");
const whoopAlarmNetworkFailures = whoopAlarmMeter.createCounter("whoop.alarm.network.failures", {
  description: "WHOOP alarm requests that reached a confirmed transport failure",
  unit: "{failures}",
});

export function recordWhoopAlarmNetworkFailure(phase: "queue" | "worker"): void {
  whoopAlarmNetworkFailures.add(1, { phase });
}

export const WHOOP_ALARM_NETWORK_FAILURE_MESSAGE =
  "WHOOP alarm request failed due to a network error";

export class WhoopAlarmNetworkFailure extends Error {
  override name = "WhoopAlarmNetworkFailure";

  constructor() {
    super(WHOOP_ALARM_NETWORK_FAILURE_MESSAGE);
  }
}

export function isWhoopAlarmNetworkFailureMessage(message: unknown): boolean {
  return message === WHOOP_ALARM_NETWORK_FAILURE_MESSAGE;
}

function hasNetworkEvidence(error: unknown, ancestors: Set<unknown>, confirmed = false): boolean {
  if (error === null || typeof error !== "object") return confirmed;
  if (ancestors.has(error)) return false;

  ancestors.add(error);
  try {
    if (error instanceof AggregateError) {
      const members: unknown[] = [
        ...error.errors,
        ...("cause" in error && error.cause !== undefined ? [error.cause] : []),
      ];
      // An aggregate classifies on its own: inherited evidence never rescues a
      // mixed member, so a mixed aggregate vetoes the whole chain.
      return members.length > 0 && members.every((member) => hasNetworkEvidence(member, ancestors));
    }
    if (error instanceof Error && error.name === "AbortError") return false;

    const code = "code" in error ? error.code : undefined;
    const directNetwork =
      error instanceof ProviderRequestTimeoutError ||
      (error instanceof Error && error.name === "ConnectTimeoutError") ||
      (typeof code === "string" && WHOOP_ALARM_TRANSPORT_CODES.has(code));

    if (!("cause" in error) || error.cause === undefined) return confirmed || directNetwork;
    return hasNetworkEvidence(error.cause, ancestors, confirmed || directNetwork);
  } finally {
    ancestors.delete(error);
  }
}

/**
 * Count only transport failures with positive evidence: a typed provider
 * timeout, a connect-timeout name or a finite connection/DNS/Undici code.
 * Cancellations, bare HTTP statuses, unknown causes and mixed, empty or cyclic
 * aggregates stay on the existing error path.
 */
export function isWhoopAlarmNetworkFailure(error: unknown): boolean {
  return hasNetworkEvidence(error, new Set());
}

export type WhoopAlarmJobData = z.infer<typeof whoopAlarmJobDataSchema>;
export type WhoopAlarmJobResult = z.infer<typeof whoopAlarmJobResultSchema>;
const skipRecordSchema = z.object({
  whoopUserId: z.number().int().positive(),
  wake: whoopAlarmWakeSchema,
});
type WhoopAlarmClient = Pick<
  WhoopClient,
  | "getSmartAlarmSchedules"
  | "overrideSmartAlarm"
  | "saveSmartAlarmSchedule"
  | "setSmartAlarmSchedulesEnabled"
>;

export async function processWhoopAlarmJob(
  input: WhoopAlarmJobData,
  db: SyncDatabase,
): Promise<WhoopAlarmJobResult> {
  const job = whoopAlarmJobDataSchema.parse(input);
  if (Date.now() >= job.expiresAt) return { error: "requestExpired" };
  const connection = await getSharedRedisConnection().client;
  const key = whoopAlarmSkipKey(job.userId);
  const rawSkip = await connection.get(key);
  const record = rawSkip === null ? null : skipRecordSchema.parse(JSON.parse(rawSkip));
  let token: WhoopAuthToken;
  try {
    token = await resolveWhoopTokens({ db, userId: job.userId });
  } catch (error) {
    if (error instanceof WhoopNotConnectedError) {
      return { error: "connectionRequired" };
    }
    throw error;
  }

  if (Date.now() >= job.expiresAt) return { error: "requestExpired" };

  return processWhoopAlarm(new WhoopClient(token), job.operation, {
    now: () => new Date(),
    expiresAt: job.expiresAt,
    savedSkip: record?.whoopUserId === token.userId ? record.wake : null,
    saveSkip: async (wake) => {
      const remainingMs = Date.parse(wake.at) - Date.now();
      if (remainingMs > 0) {
        await connection.set(
          key,
          JSON.stringify({ whoopUserId: token.userId, wake }),
          "PX",
          remainingMs,
        );
      }
    },
  });
}

function sameWake(first: WhoopAlarmWake | null, second: WhoopAlarmWake): boolean {
  return first?.scheduleId === second.scheduleId && Date.parse(first.at) === Date.parse(second.at);
}

export async function processWhoopAlarm(
  client: WhoopAlarmClient,
  operation: WhoopAlarmJobData["operation"],
  context: {
    now(): Date;
    expiresAt: number;
    savedSkip: WhoopAlarmWake | null;
    saveSkip(wake: WhoopAlarmWake): Promise<void>;
  },
): Promise<WhoopAlarmJobResult> {
  const upstream = await client.getSmartAlarmSchedules();
  const now = context.now();
  if (now.valueOf() >= context.expiresAt) return { error: "requestExpired" };
  const state = whoopAlarmState(upstream, operation.timezone, now, context.savedSkip);

  switch (operation.action) {
    case "read":
      return { state };
    case "skip": {
      if (sameWake(state.skippedWake, operation.expectedWake)) return { state };
      if (!state.nextWake || !sameWake(state.nextWake, operation.expectedWake)) {
        return { error: "scheduleChanged" };
      }
      if (!state.canSkip) return { error: "cannotSkip" };

      const wake = state.nextWake;
      await client.overrideSmartAlarm(wake.at);
      await context.saveSkip(wake);
      return { state: whoopAlarmState(upstream, operation.timezone, now, wake) };
    }
    case "save": {
      const schedule = operation.schedule;
      if (schedule.id && !state.schedules.some((item) => item.id === schedule.id)) {
        return { error: "scheduleChanged" };
      }
      const timezoneOffset = Temporal.Instant.fromEpochMilliseconds(now.valueOf())
        .toZonedDateTimeISO(operation.timezone)
        .offset.replaceAll(":", "");
      await client.saveSmartAlarmSchedule({ ...schedule, timezoneOffset });
      break;
    }
    case "enable":
      await client.setSmartAlarmSchedulesEnabled(operation.enabled);
      break;
  }

  return {
    state: whoopAlarmState(
      await client.getSmartAlarmSchedules(),
      operation.timezone,
      context.now(),
      context.savedSkip,
    ),
  };
}
