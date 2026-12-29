import { performance } from "node:perf_hooks";
import { Client, Pool, type PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const otelMocks = vi.hoisted(() => ({
  getActiveSpan: vi.fn(),
}));

const loggerMocks = vi.hoisted(() => ({
  info: vi.fn<(message: string, fields?: Record<string, number>) => void>(),
}));

vi.mock("@opentelemetry/api", () => ({
  trace: {
    getActiveSpan: otelMocks.getActiveSpan,
  },
}));

vi.mock("../logger.ts", () => ({
  logger: { info: loggerMocks.info, warn: vi.fn(), error: vi.fn() },
}));

import { createSession, deleteSession, lookupSession, validateSession } from "./session.ts";

const mockExecute = vi.fn();
const AUTHENTICATED_AT = new Date("2026-07-26T12:00:00.000Z");

function validRow(userId = "user-abc", beforeStatementMs = 12.5, statementElapsedMs = 3.25) {
  return {
    user_id: userId,
    created_at: AUTHENTICATED_AT,
    not_expired: true,
    before_statement_ms: beforeStatementMs,
    statement_elapsed_ms: statementElapsedMs,
  };
}

function createSpan(recording = true) {
  return {
    isRecording: vi.fn(() => recording),
    setAttribute: vi.fn<(key: string, value: number) => void>(),
  };
}

type FakeSpan = ReturnType<typeof createSpan>;

const RUNTIME_KEYS = [
  "session.event_loop.active_ms",
  "session.event_loop.max_tick_lateness_ms",
  "session.lookup.duration_ms",
];

const MATCHED_ROW_KEYS = [
  ...RUNTIME_KEYS,
  "session.db.statement_elapsed_ms",
  "session.db.before_statement_ms",
];

function createPoolClient(pool: Pool): PoolClient {
  let client: PoolClient;
  const release = vi.fn((error?: Error | boolean) => pool.emit("release", error, client));
  client = Object.assign(new Client(), { release });
  vi.spyOn(client, "query").mockImplementation(async () => ({
    command: "SELECT",
    fields: [],
    oid: 0,
    rowCount: 1,
    rows: [validRow()],
  }));
  return client;
}

function attrs(span: FakeSpan, keys: string[]) {
  const attributes = new Map(span.setAttribute.mock.calls);
  expect([...attributes.keys()].sort()).toEqual([...keys].sort());
  for (const value of attributes.values()) {
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
  return attributes;
}

describe("session", () => {
  let mockDb: { execute: typeof mockExecute };

  beforeEach(() => {
    vi.clearAllMocks();
    otelMocks.getActiveSpan.mockReset();
    otelMocks.getActiveSpan.mockReturnValue(undefined);
    mockExecute.mockResolvedValue([]);
    mockDb = { execute: mockExecute };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("createSession", () => {
    it("inserts a session and returns session info", async () => {
      const result = await createSession(mockDb, "user-123");

      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(result.userId).toBe("user-123");
      expect(result.sessionId).toHaveLength(64); // 32 bytes = 64 hex chars
      expect(result.expiresAt).toBeInstanceOf(Date);
      // Expires ~30 days from now
      const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
      const diff = result.expiresAt.getTime() - Date.now();
      expect(diff).toBeGreaterThan(thirtyDaysMs - 1000);
      expect(diff).toBeLessThanOrEqual(thirtyDaysMs);
    });

    it("generates unique session tokens", async () => {
      const result1 = await createSession(mockDb, "user-1");
      const result2 = await createSession(mockDb, "user-1");

      expect(result1.sessionId).not.toBe(result2.sessionId);
    });

    it("generates hex-only session tokens", async () => {
      const result = await createSession(mockDb, "user-1");
      expect(result.sessionId).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  describe("validateSession", () => {
    it("returns the exact session and records numeric database timings", async () => {
      const span = createSpan();
      otelMocks.getActiveSpan.mockReturnValue(span);
      mockExecute.mockResolvedValue([validRow()]);

      await expect(validateSession(mockDb, "session-token")).resolves.toEqual({
        authenticatedAt: AUTHENTICATED_AT,
        userId: "user-abc",
      });
      expect(mockExecute).toHaveBeenCalledTimes(1);
      const attributes = attrs(span, MATCHED_ROW_KEYS);
      expect(attributes.get("session.db.before_statement_ms")).toBe(12.5);
      expect(attributes.get("session.db.statement_elapsed_ms")).toBe(3.25);
    });

    it("clamps negative database elapsed values to zero", async () => {
      const span = createSpan();
      otelMocks.getActiveSpan.mockReturnValue(span);
      mockExecute.mockResolvedValue([validRow("user-abc", -4, -0.5)]);

      await validateSession(mockDb, "session-token");

      const attributes = attrs(span, MATCHED_ROW_KEYS);
      expect(attributes.get("session.db.before_statement_ms")).toBe(0);
      expect(attributes.get("session.db.statement_elapsed_ms")).toBe(0);
    });

    it("reports event-loop active time in milliseconds", async () => {
      const span = createSpan();
      otelMocks.getActiveSpan.mockReturnValue(span);
      vi.spyOn(performance, "eventLoopUtilization").mockImplementation((previous) =>
        previous
          ? { active: 37.5, idle: 62.5, utilization: 0.375 }
          : { active: 10, idle: 90, utilization: 0.1 },
      );
      mockExecute.mockResolvedValue([validRow()]);

      await validateSession(mockDb, "session-token");

      expect(attrs(span, MATCHED_ROW_KEYS).get("session.event_loop.active_ms")).toBe(37.5);
    });

    it.each([
      [1090, 85],
      [1140, 115],
    ])(
      "measures interval tick and final-gap lateness with controlled monotonic time (tick at %i)",
      async (tickAt, expectedLateness) => {
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        let now = 1_000;
        vi.spyOn(performance, "now").mockImplementation(() => now);
        const span = createSpan();
        otelMocks.getActiveSpan.mockReturnValue(span);
        const rows = Promise.withResolvers<ReturnType<typeof validRow>[]>();
        mockExecute.mockImplementation(() => rows.promise);

        const validation = validateSession(mockDb, "session-token");
        now = tickAt;
        vi.advanceTimersByTime(25);
        now = 1_200;
        rows.resolve([validRow()]);
        await validation;

        const attributes = attrs(span, MATCHED_ROW_KEYS);
        expect(attributes.get("session.lookup.duration_ms")).toBe(200);
        expect(loggerMocks.info).not.toHaveBeenCalled();
        expect(attributes.get("session.event_loop.max_tick_lateness_ms")).toBe(expectedLateness);
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it("scopes timing attributes to each concurrent caller's span", async () => {
      const spanA = createSpan();
      const spanB = createSpan();
      otelMocks.getActiveSpan.mockReturnValueOnce(spanA).mockReturnValueOnce(spanB);
      const rowsA = Promise.withResolvers<ReturnType<typeof validRow>[]>();
      const rowsB = Promise.withResolvers<ReturnType<typeof validRow>[]>();
      mockExecute.mockImplementationOnce(() => rowsA.promise);
      mockExecute.mockImplementationOnce(() => rowsB.promise);

      const promiseA = validateSession(mockDb, "token-a");
      const promiseB = validateSession(mockDb, "token-b");
      rowsB.resolve([validRow("user-b", 9.25, 1.25)]);
      rowsA.resolve([validRow("user-a", 12.5, 3.25)]);

      await expect(promiseA).resolves.toEqual({
        authenticatedAt: AUTHENTICATED_AT,
        userId: "user-a",
      });
      await expect(promiseB).resolves.toEqual({
        authenticatedAt: AUTHENTICATED_AT,
        userId: "user-b",
      });
      const attributesA = attrs(spanA, MATCHED_ROW_KEYS);
      const attributesB = attrs(spanB, MATCHED_ROW_KEYS);
      expect(attributesA.get("session.db.before_statement_ms")).toBe(12.5);
      expect(attributesA.get("session.db.statement_elapsed_ms")).toBe(3.25);
      expect(attributesB.get("session.db.before_statement_ms")).toBe(9.25);
      expect(attributesB.get("session.db.statement_elapsed_ms")).toBe(1.25);
    });

    it("records runtime timing, clears its interval, and propagates database failures", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const span = createSpan();
      otelMocks.getActiveSpan.mockReturnValue(span);
      const rows = Promise.withResolvers<ReturnType<typeof validRow>[]>();
      mockExecute.mockImplementation(() => rows.promise);
      const failure = new Error("connection failed");

      const validation = validateSession(mockDb, "session-token");
      const assertion = expect(validation).rejects.toBe(failure);
      rows.reject(failure);
      await assertion;

      attrs(span, RUNTIME_KEYS);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("records only runtime timing for a missing session", async () => {
      const span = createSpan();
      otelMocks.getActiveSpan.mockReturnValue(span);
      mockExecute.mockResolvedValue([]);

      await expect(validateSession(mockDb, "nonexistent")).resolves.toBeNull();
      attrs(span, RUNTIME_KEYS);
    });

    it("starts no interval and sets no attributes without a recording span", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      mockExecute.mockResolvedValue([validRow()]);

      const validationWithoutSpan = validateSession(mockDb, "session-token");
      expect(vi.getTimerCount()).toBe(0);
      await validationWithoutSpan;
      expect(vi.getTimerCount()).toBe(0);

      const span = createSpan(false);
      otelMocks.getActiveSpan.mockReturnValue(span);
      const nonRecordingValidation = validateSession(mockDb, "session-token");
      expect(vi.getTimerCount()).toBe(0);
      await nonRecordingValidation;

      expect(span.setAttribute).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("returns null when no matching session exists", async () => {
      mockExecute.mockResolvedValue([]);

      const result = await validateSession(mockDb, "nonexistent");

      expect(result).toBeNull();
    });

    it("returns null when result set is empty", async () => {
      mockExecute.mockResolvedValue([]);

      const result = await validateSession(mockDb, "bad-session");

      expect(result).toBeNull();
    });

    it("returns null when Postgres reports the row as expired", async () => {
      const span = createSpan();
      otelMocks.getActiveSpan.mockReturnValue(span);
      mockExecute.mockResolvedValue([{ ...validRow(), not_expired: false }]);

      const result = await validateSession(mockDb, "expired-session");

      expect(result).toBeNull();
      expect(mockExecute).toHaveBeenCalledTimes(1);
      attrs(span, MATCHED_ROW_KEYS);
    });

    it("logs slow_lookup with timing breakdown when traces are missing", async () => {
      vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(100);
      mockExecute.mockResolvedValue([validRow()]);

      await validateSession(mockDb, "synthetic");

      expect(loggerMocks.info).toHaveBeenCalledWith("session.slow_lookup", {
        durationMs: 100,
        eventLoopActiveMs: expect.any(Number),
        beforeStatementMs: 12.5,
        statementElapsedMs: 3.25,
      });
    });

    it("stays quiet just below 100 ms", async () => {
      vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(99);
      await validateSession(mockDb, "synthetic");
      expect(loggerMocks.info).not.toHaveBeenCalled();
    });

    it("logs only runtime measurements when a slow query fails", async () => {
      vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(189);
      const failure = new Error("connection failed");
      mockExecute.mockRejectedValue(failure);
      await expect(validateSession(mockDb, "synthetic")).rejects.toBe(failure);
      expect(loggerMocks.info.mock.calls).toEqual([
        ["session.slow_lookup", { durationMs: 189, eventLoopActiveMs: expect.any(Number) }],
      ]);
    });

    it("keeps the initial pool counts and numeric timings for a slow expired lookup", async () => {
      vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(323);
      vi.spyOn(performance, "eventLoopUtilization").mockImplementation((previous) =>
        previous
          ? { active: 27.5, idle: 295.5, utilization: 27.5 / 323 }
          : { active: 10, idle: 90, utilization: 0.1 },
      );
      otelMocks.getActiveSpan.mockReturnValue(createSpan(false));
      const pool = new Pool();
      const client = createPoolClient(pool);
      vi.spyOn(client, "query").mockImplementation(async () => ({
        command: "SELECT",
        fields: [],
        oid: 0,
        rowCount: 1,
        rows: [{ ...validRow("synthetic", -2, 270), not_expired: false }],
      }));
      const waitingCount = vi.spyOn(pool, "waitingCount", "get").mockReturnValue(4);
      vi.spyOn(pool, "connect").mockImplementation(async () => {
        waitingCount.mockReturnValue(0);
        pool.emit("acquire", client);
        return client;
      });

      await expect(lookupSession({ ...mockDb, $client: pool }, "synthetic")).resolves.toEqual({
        kind: "rejected",
        reason: "expired",
      });
      expect(loggerMocks.info.mock.calls).toEqual([
        [
          "session.slow_lookup",
          {
            durationMs: 323,
            eventLoopActiveMs: 27.5,
            poolIdleAtStart: 0,
            poolWaitingAtStart: 4,
            checkoutMs: 0,
            handoffSchedulingMs: 0,
            freshConnection: 0,
            beforeStatementMs: 0,
            statementElapsedMs: 270,
          },
        ],
      ]);
    });
  });

  describe("lookupSession", () => {
    it.each([true, false])("records success pool timing with recording=%s", async (recording) => {
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const span = createSpan(recording);
      otelMocks.getActiveSpan.mockReturnValue(span);
      const pool = new Pool();
      const client = createPoolClient(pool);
      vi.spyOn(client, "query").mockImplementation(async () => {
        now = 120;
        return { command: "SELECT", fields: [], oid: 0, rowCount: 1, rows: [validRow()] };
      });
      vi.spyOn(pool, "connect").mockImplementation(async () => {
        now = 20;
        pool.emit("connect", client);
        pool.emit("acquire", client);
        now = 27;
        return client;
      });
      const db = { ...mockDb, $client: pool };

      await expect(lookupSession(db, "synthetic")).resolves.toEqual({
        authenticatedAt: AUTHENTICATED_AT,
        kind: "valid",
        userId: "user-abc",
      });

      if (recording) {
        const attributes = attrs(span, [
          ...MATCHED_ROW_KEYS,
          "session.pool.checkout_ms",
          "session.pool.handoff_scheduling_ms",
          "session.pool.fresh_connection",
        ]);
        expect(attributes.get("session.lookup.duration_ms")).toBe(120);
        expect(attributes.get("session.pool.checkout_ms")).toBe(27);
        expect(attributes.get("session.pool.handoff_scheduling_ms")).toBe(7);
        expect(attributes.get("session.pool.fresh_connection")).toBe(1);
        expect(
          Number(attributes.get("session.lookup.duration_ms")) -
            Number(attributes.get("session.pool.checkout_ms")),
        ).toBe(93);
        expect(loggerMocks.info).not.toHaveBeenCalled();
      } else {
        expect(span.setAttribute).not.toHaveBeenCalled();
        expect(loggerMocks.info).toHaveBeenCalledWith("session.slow_lookup", {
          durationMs: 120,
          eventLoopActiveMs: expect.any(Number),
          poolIdleAtStart: 0,
          poolWaitingAtStart: 0,
          beforeStatementMs: 12.5,
          statementElapsedMs: 3.25,
          checkoutMs: 27,
          handoffSchedulingMs: 7,
          freshConnection: 1,
        });
      }
      expect(client.release).toHaveBeenCalledTimes(1);
      expect(client.release).toHaveBeenCalledWith(undefined);
      expect(client.query).toHaveBeenCalledTimes(1);
      expect(mockExecute).not.toHaveBeenCalled();
      expect(client.listenerCount("error")).toBe(0);
    });

    it.each([true, false])(
      "preserves query failure behavior and timing with recording=%s",
      async (recording) => {
        let now = 0;
        vi.spyOn(performance, "now").mockImplementation(() => now);
        const span = createSpan(recording);
        otelMocks.getActiveSpan.mockReturnValue(span);
        const pool = new Pool();
        const client = createPoolClient(pool);
        const failure = new Error("synthetic socket failure");
        vi.spyOn(client, "query").mockImplementation(async () => {
          now = 150;
          client.emit("error", failure);
          throw failure;
        });
        vi.spyOn(pool, "connect").mockImplementation(async () => {
          now = 20;
          pool.emit("connect", client);
          pool.emit("acquire", client);
          now = 27;
          return client;
        });

        await expect(
          lookupSession({ ...mockDb, $client: pool }, "synthetic"),
        ).rejects.toMatchObject({
          cause: failure,
        });
        expect(client.query).toHaveBeenCalledTimes(1);
        expect(client.release).toHaveBeenCalledTimes(1);
        expect(client.release).toHaveBeenCalledWith(failure);
        expect(client.listenerCount("error")).toBe(0);

        if (recording) {
          const attributes = attrs(span, [
            ...RUNTIME_KEYS,
            "session.pool.checkout_ms",
            "session.pool.handoff_scheduling_ms",
            "session.pool.fresh_connection",
          ]);
          expect(attributes.get("session.pool.checkout_ms")).toBe(27);
          expect(attributes.get("session.pool.handoff_scheduling_ms")).toBe(7);
          expect(attributes.get("session.pool.fresh_connection")).toBe(1);
          expect(loggerMocks.info).not.toHaveBeenCalled();
        } else {
          expect(span.setAttribute).not.toHaveBeenCalled();
          expect(loggerMocks.info).toHaveBeenCalledWith("session.slow_lookup", {
            durationMs: 150,
            eventLoopActiveMs: expect.any(Number),
            poolIdleAtStart: 0,
            poolWaitingAtStart: 0,
            checkoutMs: 27,
            handoffSchedulingMs: 7,
            freshConnection: 1,
          });
        }
      },
    );

    it.each([true, false])(
      "preserves checkout rejection behavior and timing with recording=%s",
      async (recording) => {
        let now = 0;
        vi.spyOn(performance, "now").mockImplementation(() => now);
        const pool = new Pool();
        const span = createSpan(recording);
        otelMocks.getActiveSpan.mockReturnValue(span);
        const failure = new Error("synthetic checkout failure");
        vi.spyOn(pool, "connect").mockImplementation(async () => {
          now = 141;
          throw failure;
        });

        await expect(lookupSession({ ...mockDb, $client: pool }, "synthetic")).rejects.toBe(
          failure,
        );
        if (recording) {
          expect(
            attrs(span, [...RUNTIME_KEYS, "session.pool.checkout_ms"]).get(
              "session.pool.checkout_ms",
            ),
          ).toBe(141);
          expect(loggerMocks.info).not.toHaveBeenCalled();
        } else {
          expect(span.setAttribute).not.toHaveBeenCalled();
          expect(loggerMocks.info).toHaveBeenCalledExactlyOnceWith("session.slow_lookup", {
            durationMs: 141,
            checkoutMs: 141,
            eventLoopActiveMs: expect.any(Number),
            poolIdleAtStart: 0,
            poolWaitingAtStart: 0,
          });
        }
      },
    );

    it("records fresh_connection as numeric zero when a connection is reused", async () => {
      vi.spyOn(performance, "now").mockReturnValue(7);
      const pool = new Pool();
      const client = createPoolClient(pool);
      vi.spyOn(pool, "connect").mockImplementation(async () => {
        pool.emit("acquire", client);
        return client;
      });
      const db = { ...mockDb, $client: pool };
      await lookupSession(db, "initial-synthetic");

      const span = createSpan();
      otelMocks.getActiveSpan.mockReturnValue(span);
      await lookupSession(db, "reused-synthetic");

      const attributes = attrs(span, [
        ...MATCHED_ROW_KEYS,
        "session.pool.checkout_ms",
        "session.pool.handoff_scheduling_ms",
        "session.pool.fresh_connection",
      ]);
      expect(attributes.get("session.pool.checkout_ms")).toBe(0);
      expect(attributes.get("session.pool.handoff_scheduling_ms")).toBe(0);
      expect(attributes.get("session.pool.fresh_connection")).toBe(0);
      expect(client.release).toHaveBeenCalledTimes(2);
      expect(loggerMocks.info).not.toHaveBeenCalled();
    });

    it("keeps fresh connection state isolated across concurrent acquisitions and clears it on reuse", async () => {
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const pool = new Pool();
      const firstClient = createPoolClient(pool);
      const secondClient = createPoolClient(pool);
      const pending = [firstClient, secondClient];
      vi.spyOn(pool, "connect").mockImplementation(async () => {
        const client = pending.shift();
        if (!client) throw new Error("No synthetic client available");
        if (client === firstClient) pool.emit("connect", client);
        now += 100;
        pool.emit("acquire", client);
        now += 5;
        return client;
      });
      const [first, second] = await Promise.all([
        lookupSession({ ...mockDb, $client: pool }, "first-synthetic"),
        lookupSession({ ...mockDb, $client: pool }, "second-synthetic"),
      ]);
      expect(first.kind).toBe("valid");
      expect(second.kind).toBe("valid");
      expect(firstClient.release).toHaveBeenCalledTimes(1);
      expect(secondClient.release).toHaveBeenCalledTimes(1);

      vi.spyOn(pool, "connect").mockImplementation(async () => {
        now += 100;
        pool.emit("acquire", firstClient);
        now += 3;
        return firstClient;
      });
      await lookupSession({ ...mockDb, $client: pool }, "reused-synthetic");
      expect(firstClient.release).toHaveBeenCalledTimes(2);
      expect(loggerMocks.info.mock.calls.map(([, fields]) => fields)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            checkoutMs: 210,
            handoffSchedulingMs: 110,
            freshConnection: 1,
          }),
          expect.objectContaining({
            checkoutMs: 105,
            handoffSchedulingMs: 5,
            freshConnection: 0,
          }),
          expect.objectContaining({
            checkoutMs: 103,
            handoffSchedulingMs: 3,
            freshConnection: 0,
          }),
        ]),
      );
    });

    it("returns a valid lookup for a non-expired row with one query", async () => {
      const span = createSpan();
      otelMocks.getActiveSpan.mockReturnValue(span);
      mockExecute.mockResolvedValue([validRow()]);

      const result = await lookupSession(mockDb, "session-token");

      expect(result).toEqual({
        kind: "valid",
        authenticatedAt: AUTHENTICATED_AT,
        userId: "user-abc",
      });
      expect(mockExecute).toHaveBeenCalledTimes(1);
      const attributes = attrs(span, MATCHED_ROW_KEYS);
      expect(attributes.get("session.db.before_statement_ms")).toBe(12.5);
      expect(attributes.get("session.db.statement_elapsed_ms")).toBe(3.25);
    });

    it("discriminates an expired row without exposing its userId", async () => {
      const span = createSpan();
      otelMocks.getActiveSpan.mockReturnValue(span);
      mockExecute.mockResolvedValue([{ ...validRow(), not_expired: false }]);

      const result = await lookupSession(mockDb, "expired-session");

      expect(result).toEqual({ kind: "rejected", reason: "expired" });
      expect(mockExecute).toHaveBeenCalledTimes(1);
      const attributes = attrs(span, MATCHED_ROW_KEYS);
      expect(attributes.get("session.db.before_statement_ms")).toBe(12.5);
      expect(attributes.get("session.db.statement_elapsed_ms")).toBe(3.25);
    });

    it("reports a missing row as unrecognized_or_revoked with one query", async () => {
      const span = createSpan();
      otelMocks.getActiveSpan.mockReturnValue(span);
      mockExecute.mockResolvedValue([]);

      const result = await lookupSession(mockDb, "deleted-or-unknown-session");

      expect(result).toEqual({ kind: "rejected", reason: "unrecognized_or_revoked" });
      expect(mockExecute).toHaveBeenCalledTimes(1);
      attrs(span, RUNTIME_KEYS);
    });

    it("fails closed when the row is malformed (missing not_expired)", async () => {
      mockExecute.mockResolvedValue([
        { user_id: "user-abc", created_at: new Date("2026-07-26T12:00:00.000Z") },
      ]);

      await expect(lookupSession(mockDb, "session-token")).rejects.toThrow();
    });
  });

  describe("deleteSession", () => {
    it("executes a DELETE query", async () => {
      await deleteSession(mockDb, "session-to-delete");

      expect(mockExecute).toHaveBeenCalledTimes(1);
    });
  });
});
