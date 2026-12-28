import { beforeEach, describe, expect, it, vi } from "vitest";
import { activePostgresReadTiming, type PostgresReadTiming } from "./pool-read-timing.ts";
import { afterCommit } from "./transaction-effects.ts";

const mockCaptureException = vi.fn();
const mockLoggerError = vi.fn();
class MockPool {
  constructor() {
    Object.assign(this, mockPoolInstance);
  }

  connect(...args: unknown[]) {
    return mockPoolConnect(...args);
  }
}

const mockDrizzleReturn = {
  query: {},
  execute: vi.fn(),
  transaction: vi.fn(),
  $client: { end: vi.fn() },
};
const mockDrizzle = vi.fn((pool: MockPool) => {
  return Object.assign(mockDrizzleReturn, { $client: pool });
});
const mockPoolInstance = {
  on: vi.fn(),
  totalCount: 0,
  idleCount: 0,
  waitingCount: 0,
};
const mockPoolConnect = vi.fn();
const mockPool = vi.fn(MockPool);
const mockRegisterPostgresPoolMetrics = vi.fn();

vi.mock("@sentry/node", () => ({
  captureException: mockCaptureException,
}));

vi.mock("drizzle-orm/node-postgres", () => ({
  drizzle: mockDrizzle,
}));

vi.mock("../logger.ts", () => ({
  logger: {
    error: mockLoggerError,
  },
}));

vi.mock("./pool-metrics.ts", () => ({
  registerPostgresPoolMetrics: mockRegisterPostgresPoolMetrics,
}));

vi.mock("pg", () => ({
  Pool: mockPool,
}));

describe("db/index", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDrizzleReturn.execute = vi.fn();
    mockDrizzleReturn.transaction = vi.fn();
    mockDrizzleReturn.$client = { end: vi.fn() };
    delete process.env.DATABASE_URL;
  });

  describe("createDatabase", () => {
    it("publishes root and nested observations only after the raw transaction commits", async () => {
      const { createDatabase } = await import("./index.ts");
      const transaction = {
        delete: vi.fn(),
        execute: vi.fn().mockResolvedValue({ rows: [{ value: 7 }] }),
        insert: vi.fn(),
        query: {},
        select: vi.fn(),
        transaction: vi.fn(),
        update: vi.fn(),
      };
      const effect = vi.fn();
      const rolledBack = vi.fn();
      transaction.transaction.mockImplementation(
        (operation: (nested: typeof transaction) => Promise<number>) => operation(transaction),
      );
      const rawTransaction = mockDrizzleReturn.transaction;
      rawTransaction.mockImplementation(
        async (operation: (tx: typeof transaction) => Promise<number>) => {
          const result = await operation(transaction);
          expect(effect).not.toHaveBeenCalled();
          return result;
        },
      );
      const db = createDatabase("postgres://localhost:5432/test");
      const result = await db.transaction(
        async (tx) => {
          afterCommit(effect);
          await expect(
            tx.transaction(async () => {
              afterCommit(rolledBack);
              throw new Error("rollback savepoint");
            }),
          ).rejects.toThrow("rollback savepoint");
          return tx.transaction(async (nested) => {
            afterCommit(effect);
            expect(await nested.execute("SELECT 7 AS value")).toEqual([{ value: 7 }]);
            return 42;
          });
        },
        { isolationLevel: "serializable" },
      );
      expect(result).toBe(42);
      expect(effect).toHaveBeenCalledTimes(2);
      expect(rolledBack).not.toHaveBeenCalled();
      expect(rawTransaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: "serializable",
      });
    });

    it.each([
      { service: undefined, idleTimeoutMillis: 300_000 },
      { service: "dofek-worker", idleTimeoutMillis: 10_000 },
      { service: "dofek-web", idleTimeoutMillis: 10_000 },
      { service: "dofek-analytics-worker", idleTimeoutMillis: 300_000 },
    ])(
      "creates a pool with the given connection string (service: $service)",
      async ({ service, idleTimeoutMillis }) => {
        vi.stubEnv("PGAPPNAME", service);
        try {
          const { createDatabase } = await import("./index.ts");
          createDatabase("postgres://localhost:5432/test");

          expect(mockPool).toHaveBeenCalledWith({
            connectionString: "postgres://localhost:5432/test",
            max: 10,
            idleTimeoutMillis,
            connectionTimeoutMillis: 10_000,
            maxLifetimeSeconds: 600,
            keepAlive: true,
            keepAliveInitialDelayMillis: 60_000,
          });
        } finally {
          vi.unstubAllEnvs();
        }
      },
    );

    it("creates a drizzle instance with the pool and schema", async () => {
      const { createDatabase } = await import("./index.ts");
      const { drizzleSchema } = await import("./drizzle-schema.ts");
      createDatabase("postgres://localhost:5432/test");

      expect(mockDrizzle).toHaveBeenCalledWith(expect.any(MockPool), { schema: drizzleSchema });
    });

    it("registers observable pool state metrics", async () => {
      const { createDatabase } = await import("./index.ts");

      createDatabase("postgres://localhost:5432/test");

      expect(mockRegisterPostgresPoolMetrics).toHaveBeenCalledWith(mockPoolInstance);
    });

    it("reports idle pool client errors", async () => {
      const { createDatabase } = await import("./index.ts");
      const error = new Error("Connection terminated unexpectedly");

      createDatabase("postgres://localhost:5432/test");
      const errorHandler = mockPoolInstance.on.mock.calls.find(
        ([eventName]) => eventName === "error",
      )?.[1];
      expect(errorHandler).toBeTypeOf("function");

      errorHandler?.(error);

      expect(mockLoggerError).toHaveBeenCalledWith(
        "[db] PostgreSQL pool idle client error: Connection terminated unexpectedly",
      );
      expect(mockCaptureException).toHaveBeenCalledWith(error, {
        tags: { source: "postgres-pool" },
      });
    });

    it("associates only each released error with its valid client backend PID", async () => {
      const { createDatabase, getPostgresBackendPid } = await import("./index.ts");
      const firstError = new Error("first query failure");
      const secondError = new Error("second query failure");
      const missingPidError = new Error("client without PID");

      createDatabase("postgres://localhost:5432/test");
      const releaseHandler = mockPoolInstance.on.mock.calls.find(
        ([eventName]) => eventName === "release",
      )?.[1];
      expect(releaseHandler).toBeTypeOf("function");

      releaseHandler?.(firstError, { processID: 481 });
      releaseHandler?.(missingPidError, {});
      releaseHandler?.("non-error release", { processID: 482 });
      releaseHandler?.(secondError, { processID: 482 });

      expect(getPostgresBackendPid(firstError)).toBe(481);
      expect(getPostgresBackendPid(secondError)).toBe(482);
      expect(getPostgresBackendPid(missingPidError)).toBeUndefined();
      expect(getPostgresBackendPid(new Error("unassociated"))).toBeUndefined();
      expect(getPostgresBackendPid(null)).toBeUndefined();
      expect(getPostgresBackendPid("non-error")).toBeUndefined();
      for (const processID of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        const error = new Error("invalid process ID");
        releaseHandler?.(error, { processID });
        expect(getPostgresBackendPid(error)).toBeUndefined();
      }

      const wrappedError = new Error("wrapped", { cause: firstError });
      expect(getPostgresBackendPid(wrappedError)).toBe(481);
    });

    it("preserves the existing row-array execute contract", async () => {
      const { createDatabase } = await import("./index.ts");
      mockDrizzleReturn.execute.mockResolvedValueOnce({ rows: [{ id: 1 }] });

      const db = createDatabase("postgres://localhost:5432/test");
      const rows = await db.execute<{ id: number }>("SELECT 1 AS id");

      expect(rows).toEqual([{ id: 1 }]);
    });

    it("preserves promise and callbacks without timing and times callbacks through release", async () => {
      const { createDatabase } = await import("./index.ts");
      createDatabase("postgres://localhost:5432/test");
      const pool = mockDrizzle.mock.calls.at(-1)?.[0];
      if (!pool) throw new Error("Drizzle did not receive the PostgreSQL pool");
      expect(pool).toBeInstanceOf(MockPool);

      const promiseResult = Promise.resolve({});
      mockPoolConnect.mockReturnValueOnce(promiseResult);
      expect(pool.connect()).toBe(promiseResult);

      const callbackWithoutTiming = vi.fn();
      pool.connect(callbackWithoutTiming);
      expect(mockPoolConnect).toHaveBeenLastCalledWith(callbackWithoutTiming);

      const timing: PostgresReadTiming = { startedAt: 100, postgresReads: [] };
      const error = new Error("synthetic checkout failure");
      const client = { processID: 321, release: vi.fn() };
      const release = vi.fn();
      const timedCallback = vi.fn();
      const clock = vi.spyOn(performance, "now");
      clock
        .mockReturnValueOnce(110)
        .mockReturnValueOnce(114)
        .mockReturnValueOnce(120)
        .mockReturnValueOnce(127)
        .mockReturnValueOnce(135)
        .mockReturnValueOnce(150);
      try {
        activePostgresReadTiming.run(timing, () => {
          pool.connect(timedCallback);
          pool.connect(timedCallback);
        });
        const timedConnectCallbacks = mockPoolConnect.mock.calls
          .slice(-2)
          .map(([callback]) => callback);
        const failedCheckout = timedConnectCallbacks[0];
        const successfulCheckout = timedConnectCallbacks[1];
        if (typeof failedCheckout !== "function" || typeof successfulCheckout !== "function") {
          throw new Error("Timed pool connect callbacks were not registered");
        }
        failedCheckout(error, undefined, release);
        successfulCheckout(undefined, client, release);

        const releaseHandler = mockPoolInstance.on.mock.calls.find(
          ([eventName]) => eventName === "release",
        )?.[1];
        expect(releaseHandler).toBeTypeOf("function");
        releaseHandler?.(undefined, client);
        expect(timing.postgresReads).toEqual([
          { dispatchOffsetMs: 10, checkoutMs: 10, idleCount: 0, waitingCount: 0 },
          { dispatchOffsetMs: 14, checkoutMs: 13, idleCount: 0, waitingCount: 0, heldMs: 8 },
        ]);
        releaseHandler?.(undefined, client);
        expect(timing.postgresReads[1]?.heldMs).toBe(8);
        expect(timedCallback).toHaveBeenNthCalledWith(1, error, undefined, release);
        expect(timedCallback).toHaveBeenNthCalledWith(2, undefined, client, release);
      } finally {
        clock.mockRestore();
      }
    });
  });

  describe("createDatabaseFromEnv", () => {
    it("throws when DATABASE_URL is not set", async () => {
      const { createDatabaseFromEnv } = await import("./index.ts");
      expect(() => createDatabaseFromEnv()).toThrow(
        "DATABASE_URL environment variable is required",
      );
    });

    it("creates a database using DATABASE_URL from env", async () => {
      process.env.DATABASE_URL = "postgres://envhost:5432/envdb";
      const { createDatabaseFromEnv } = await import("./index.ts");
      const db = createDatabaseFromEnv();

      expect(mockPool).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionString: "postgres://envhost:5432/envdb",
          max: 10,
        }),
      );
      expect(db).toBe(mockDrizzleReturn);
    });
  });
});
