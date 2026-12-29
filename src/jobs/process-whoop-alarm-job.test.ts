import {
  ProviderRequestTimeoutError,
  ProviderServiceUnavailableError,
} from "@dofek/provider-http/rate-limit";
import type { WhoopSmartAlarmScheduleResponse } from "@dofek/whoop/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockDatabase } from "../providers/test-helpers.ts";
import { resolveWhoopTokens, WhoopNotConnectedError } from "../providers/whoop/resolve-tokens.ts";
import {
  isWhoopAlarmNetworkFailure,
  processWhoopAlarm,
  processWhoopAlarmJob,
  type WhoopAlarmJobData,
} from "./process-whoop-alarm-job.ts";
import { getSharedRedisConnection } from "./queues.ts";

const { createClient, redis } = vi.hoisted(() => ({
  createClient: vi.fn(),
  redis: { get: vi.fn(), set: vi.fn() },
}));

vi.mock("@dofek/whoop/client", () => ({ WhoopClient: createClient }));
vi.mock(import("../providers/whoop/resolve-tokens.ts"), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveWhoopTokens: vi.fn(),
}));
vi.mock("./queues.ts", () => ({
  getSharedRedisConnection: vi.fn(() => ({ client: Promise.resolve(redis) })),
}));

const now = new Date("2026-11-30T14:30:00Z");
const timezone = "America/Los_Angeles";
const expectedWake = { scheduleId: "wake", at: "2026-11-30T15:00:00Z" };

function setup() {
  const upstream: WhoopSmartAlarmScheduleResponse = {
    schedule_enabled: true,
    alarm_schedule_list: [
      {
        schedule_id: "wake",
        alarm_mode: "EXACT_TIME",
        latest_wake_time: "07:00:00",
        alarm_on: true,
        scheduled_days: ["MONDAY", "TUESDAY"],
      },
    ],
  };
  const client = {
    getSmartAlarmSchedules: vi.fn(async () => upstream),
    overrideSmartAlarm: vi.fn(async () => undefined),
    saveSmartAlarmSchedule: vi.fn(async () => undefined),
    setSmartAlarmSchedulesEnabled: vi.fn(async () => undefined),
  };
  const saveSkip = vi.fn(async () => undefined);
  const context = { now: () => now, expiresAt: now.valueOf() + 20_000, savedSkip: null, saveSkip };
  return { client, saveSkip, context, upstream };
}

describe("processWhoopAlarm", () => {
  it("sends only a temporary override and returns the following wake", async () => {
    const { client, saveSkip } = setup();
    const result = await processWhoopAlarm(
      client,
      { action: "skip", timezone, expectedWake },
      { now: () => now, expiresAt: now.valueOf() + 20_000, savedSkip: null, saveSkip },
    );
    expect(client.overrideSmartAlarm).toHaveBeenCalledExactlyOnceWith(expectedWake.at);
    expect(client.saveSmartAlarmSchedule).not.toHaveBeenCalled();
    expect(client.setSmartAlarmSchedulesEnabled).not.toHaveBeenCalled();
    expect(saveSkip).toHaveBeenCalledExactlyOnceWith(expectedWake);
    expect(result).toMatchObject({
      state: {
        nextWake: { scheduleId: "wake", at: "2026-12-01T15:00:00Z" },
        skippedWake: expectedWake,
      },
    });
  });

  it("rejects a stale expected wake before making a WHOOP write", async () => {
    const { client, saveSkip } = setup();
    const previousWake = { ...expectedWake, at: "2026-11-29T15:00:00Z" };
    const result = await processWhoopAlarm(
      client,
      {
        action: "skip",
        timezone,
        expectedWake: previousWake,
      },
      { now: () => now, expiresAt: now.valueOf() + 20_000, savedSkip: null, saveSkip },
    );
    expect(result).toEqual({ error: "scheduleChanged" });
    expect(client.overrideSmartAlarm).not.toHaveBeenCalled();
    expect(saveSkip).not.toHaveBeenCalled();
  });

  it("does not write when the request expired while reading the schedule", async () => {
    const { client, saveSkip } = setup();
    const result = await processWhoopAlarm(
      client,
      { action: "skip", timezone, expectedWake },
      {
        now: () => now,
        expiresAt: now.valueOf(),
        savedSkip: null,
        saveSkip,
      },
    );
    expect(result).toEqual({ error: "requestExpired" });
    expect(client.overrideSmartAlarm).not.toHaveBeenCalled();
  });

  it("can retry the already applied skip without suppressing another date", async () => {
    const { client, saveSkip } = setup();
    const result = await processWhoopAlarm(
      client,
      { action: "skip", timezone, expectedWake },
      { now: () => now, expiresAt: now.valueOf() + 20_000, savedSkip: expectedWake, saveSkip },
    );
    expect(result).toMatchObject({ state: { skippedWake: expectedWake } });
    expect(client.overrideSmartAlarm).not.toHaveBeenCalled();
  });

  it("rejects a skip when another active alarm would also be affected", async () => {
    const { client, context, upstream } = setup();
    upstream.alarm_schedule_list.push({
      schedule_id: "smart",
      alarm_mode: "SLEEP_GOAL",
      latest_wake_time: "07:30:00",
      alarm_on: true,
      scheduled_days: ["MONDAY"],
    });
    await expect(
      processWhoopAlarm(client, { action: "skip", timezone, expectedWake }, context),
    ).resolves.toEqual({ error: "cannotSkip" });
    expect(client.overrideSmartAlarm).not.toHaveBeenCalled();
    expect(context.saveSkip).not.toHaveBeenCalled();
  });

  it("uses the account timezone offset when updating a schedule and reads back the change", async () => {
    const { client, context, upstream } = setup();
    const schedule = {
      id: "wake",
      wakeTime: "08:00:00",
      enabled: true,
      days: ["MONDAY"],
    } satisfies Extract<WhoopAlarmJobData["operation"], { action: "save" }>["schedule"];
    client.getSmartAlarmSchedules.mockResolvedValueOnce(upstream).mockResolvedValueOnce({
      schedule_enabled: true,
      alarm_schedule_list: [
        {
          schedule_id: "wake",
          alarm_mode: "EXACT_TIME",
          latest_wake_time: schedule.wakeTime,
          alarm_on: true,
          scheduled_days: schedule.days,
        },
      ],
    });
    await expect(
      processWhoopAlarm(client, { action: "save", timezone, schedule }, context),
    ).resolves.toMatchObject({
      state: {
        schedules: [schedule],
        nextWake: { scheduleId: "wake", at: "2026-11-30T16:00:00Z" },
      },
    });
    expect(client.saveSmartAlarmSchedule).toHaveBeenCalledExactlyOnceWith({
      ...schedule,
      timezoneOffset: "-0800",
    });
    expect(client.getSmartAlarmSchedules).toHaveBeenCalledTimes(2);
  });

  it("creates a schedule without an upstream ID and refuses to update an unknown ID", async () => {
    const { client, context } = setup();
    const schedule = {
      wakeTime: "08:00:00",
      enabled: true,
      days: ["MONDAY"],
    } satisfies Extract<WhoopAlarmJobData["operation"], { action: "save" }>["schedule"];
    await expect(
      processWhoopAlarm(
        client,
        { action: "save", timezone, schedule: { ...schedule, id: "missing" } },
        context,
      ),
    ).resolves.toEqual({ error: "scheduleChanged" });
    expect(client.saveSmartAlarmSchedule).not.toHaveBeenCalled();

    await processWhoopAlarm(client, { action: "save", timezone, schedule }, context);
    expect(client.saveSmartAlarmSchedule).toHaveBeenCalledExactlyOnceWith({
      ...schedule,
      timezoneOffset: "-0800",
    });
  });

  it("returns the upstream state after disabling recurring alarms", async () => {
    const { client, context, upstream } = setup();
    client.getSmartAlarmSchedules
      .mockResolvedValueOnce(upstream)
      .mockResolvedValueOnce({ ...upstream, schedule_enabled: false });
    await expect(
      processWhoopAlarm(client, { action: "enable", timezone, enabled: false }, context),
    ).resolves.toMatchObject({ state: { enabled: false, nextWake: null } });
    expect(client.setSmartAlarmSchedulesEnabled).toHaveBeenCalledExactlyOnceWith(false);
    expect(client.getSmartAlarmSchedules).toHaveBeenCalledTimes(2);
  });
});

describe("processWhoopAlarmJob", () => {
  const { db } = createMockDatabase();
  const userId = "20000000-0000-4000-8000-000000000002";
  const key = `whoop:alarm-skip:${userId}`;
  const job: WhoopAlarmJobData = {
    userId,
    expiresAt: now.valueOf() + 20_000,
    operation: { action: "read", timezone },
  };
  const token = {
    userId: 42,
    accessToken: "alarm-access-token",
    refreshToken: "alarm-refresh-token",
    expiresInSeconds: 3600,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    redis.get.mockResolvedValue(null);
    vi.mocked(resolveWhoopTokens).mockResolvedValue(token);
    createClient.mockImplementation(function vitestConstructor() {
      return setup().client;
    });
  });

  afterEach(() => vi.useRealTimers());

  it("rejects an invalid owner and stops an expired job before accessing Redis", async () => {
    await expect(processWhoopAlarmJob({ ...job, userId: "invalid" }, db)).rejects.toThrow();
    await expect(processWhoopAlarmJob({ ...job, expiresAt: Date.now() }, db)).resolves.toEqual({
      error: "requestExpired",
    });
    expect(getSharedRedisConnection).not.toHaveBeenCalled();
    expect(resolveWhoopTokens).not.toHaveBeenCalled();
  });

  it("checks the deadline again after reading the account token", async () => {
    vi.mocked(resolveWhoopTokens).mockImplementationOnce(async () => {
      vi.setSystemTime(job.expiresAt);
      return token;
    });
    await expect(processWhoopAlarmJob(job, db)).resolves.toEqual({ error: "requestExpired" });
    expect(createClient).not.toHaveBeenCalled();
  });

  it.each([
    {
      whoopUserId: 42,
      skippedWake: expectedWake,
      nextWake: { ...expectedWake, at: "2026-12-01T15:00:00Z" },
    },
    { whoopUserId: 43, skippedWake: null, nextWake: expectedWake },
  ])(
    "scopes the stored skip to the linked WHOOP account ($whoopUserId)",
    async ({ whoopUserId, skippedWake, nextWake }) => {
      redis.get.mockResolvedValueOnce(JSON.stringify({ whoopUserId, wake: expectedWake }));
      await expect(processWhoopAlarmJob(job, db)).resolves.toMatchObject({
        state: { skippedWake, nextWake },
      });
      expect(redis.get).toHaveBeenCalledExactlyOnceWith(key);
      expect(resolveWhoopTokens).toHaveBeenCalledExactlyOnceWith({ db, userId });
      expect(createClient).toHaveBeenCalledExactlyOnceWith(token);
      expect(redis.set).not.toHaveBeenCalled();
    },
  );

  it.each([
    { afterOverride: now, writeSkip: true },
    { afterOverride: new Date(expectedWake.at), writeSkip: false },
  ])(
    "only retains the skip while the wake is in the future ($writeSkip)",
    async ({ afterOverride, writeSkip }) => {
      const { client } = setup();
      client.overrideSmartAlarm.mockImplementationOnce(async () => {
        vi.setSystemTime(afterOverride);
        return undefined;
      });
      createClient.mockImplementationOnce(function vitestConstructor() {
        return client;
      });
      await expect(
        processWhoopAlarmJob({ ...job, operation: { action: "skip", timezone, expectedWake } }, db),
      ).resolves.toMatchObject({ state: { skippedWake: expectedWake } });
      expect(client.overrideSmartAlarm).toHaveBeenCalledExactlyOnceWith(expectedWake.at);
      if (writeSkip) {
        expect(redis.set).toHaveBeenCalledExactlyOnceWith(
          key,
          JSON.stringify({ whoopUserId: token.userId, wake: expectedWake }),
          "PX",
          30 * 60 * 1000,
        );
      } else {
        expect(redis.set).not.toHaveBeenCalled();
      }
    },
  );

  it("handles WhoopNotConnectedError and returns connectionRequired", async () => {
    vi.mocked(resolveWhoopTokens).mockRejectedValueOnce(new WhoopNotConnectedError());
    await expect(processWhoopAlarmJob(job, db)).resolves.toEqual({
      error: "connectionRequired",
    });
    expect(createClient).not.toHaveBeenCalled();
  });

  it("propagates unexpected token lookup failures", async () => {
    const error = new Error("Token lookup failed");
    vi.mocked(resolveWhoopTokens).mockRejectedValueOnce(error);
    await expect(processWhoopAlarmJob(job, db)).rejects.toBe(error);
    expect(createClient).not.toHaveBeenCalled();
  });
});

describe("isWhoopAlarmNetworkFailure", () => {
  const transportError = (code: string) => Object.assign(new Error(`connect ${code}`), { code });
  const cyclicCause = new Error("cyclic");
  cyclicCause.cause = cyclicCause;
  const cyclicAggregate = new AggregateError([new Error("placeholder")]);
  cyclicAggregate.errors[0] = cyclicAggregate;

  it("accepts a typed provider request timeout", () => {
    expect(
      isWhoopAlarmNetworkFailure(
        new ProviderRequestTimeoutError({ providerId: "whoop", timeoutMs: 1000 }),
      ),
    ).toBe(true);
  });

  it.each([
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
  ])("accepts transport code %s in the cause chain", (code) => {
    expect(
      isWhoopAlarmNetworkFailure(new TypeError("fetch failed", { cause: transportError(code) })),
    ).toBe(true);
  });

  it("accepts an all-network aggregate wrapped by fetch", () => {
    const aggregate = new AggregateError([
      transportError("ECONNREFUSED"),
      transportError("ECONNRESET"),
    ]);
    expect(isWhoopAlarmNetworkFailure(new TypeError("fetch failed", { cause: aggregate }))).toBe(
      true,
    );
  });

  it("accepts an undici connect timeout name", () => {
    const failure = new Error("connect timeout");
    failure.name = "ConnectTimeoutError";
    expect(isWhoopAlarmNetworkFailure(failure)).toBe(true);
  });

  it.each([
    [
      "a non-network cause under an authoritative transport error",
      Object.assign(transportError("ECONNREFUSED"), { cause: new TypeError("bad response shape") }),
    ],
    [
      "an all-network aggregate with an explicit network cause",
      Object.assign(new AggregateError([transportError("ECONNREFUSED")]), {
        cause: transportError("ECONNRESET"),
      }),
    ],
    [
      "an empty aggregate with a network cause",
      Object.assign(new AggregateError([]), { cause: transportError("ECONNREFUSED") }),
    ],
    [
      "a repeated sibling error",
      (() => {
        const sibling = transportError("ECONNREFUSED");
        return new AggregateError([sibling, sibling]);
      })(),
    ],
  ] as const)("accepts %s", (_label, error) => {
    expect(isWhoopAlarmNetworkFailure(error)).toBe(true);
  });

  it.each([
    ["an error without a code", new Error("Queue connection failed")],
    ["null", null],
    ["a primitive string", "ECONNREFUSED"],
    [
      "an unrelated error code",
      Object.assign(new Error("invalid input"), { code: "ERR_INVALID_ARG_TYPE" }),
    ],
    [
      "an AbortError wrapping a connection error",
      Object.assign(new Error("cancelled", { cause: transportError("ECONNREFUSED") }), {
        name: "AbortError",
      }),
    ],
    [
      "an unknown wrapper with an unknown cause",
      new TypeError("fetch failed", { cause: new Error("Queue connection failed") }),
    ],
    ["a generic timeout name", Object.assign(new Error("timed out"), { name: "TimeoutError" })],
    ["a cancelled request", Object.assign(new Error("cancelled"), { name: "AbortError" })],
    [
      "an HTTP status-only failure",
      new ProviderServiceUnavailableError({
        providerId: "whoop",
        statusCode: 502,
        message: "WHOOP API service unavailable (502)",
        responseBody: "",
      }),
    ],
    ["missing WHOOP credentials", new WhoopNotConnectedError()],
    [
      "a mixed network and programming aggregate",
      new AggregateError([transportError("ECONNREFUSED"), new TypeError("bad response shape")]),
    ],
    [
      "an otherwise network aggregate with an explicit programming cause",
      Object.assign(new AggregateError([transportError("ECONNREFUSED")]), {
        cause: new TypeError("bad response shape"),
      }),
    ],
    [
      "a typed outer transport code with a mixed aggregate cause",
      Object.assign(new Error("fetch failed"), {
        code: "ECONNRESET",
        cause: new AggregateError([
          transportError("ECONNREFUSED"),
          new TypeError("bad response shape"),
        ]),
      }),
    ],
    [
      "an aggregate with a cancelled member",
      new AggregateError([
        transportError("ECONNREFUSED"),
        Object.assign(new Error("cancelled"), { name: "AbortError" }),
      ]),
    ],
    ["an empty aggregate", new AggregateError([])],
    ["a cyclic aggregate", cyclicAggregate],
    ["a cyclic cause chain", cyclicCause],
  ] as const)("rejects %s", (_label, error) => {
    expect(isWhoopAlarmNetworkFailure(error)).toBe(false);
  });
});
