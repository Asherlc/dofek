import type { Database } from "dofek/db";
import { Client, Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.ts";
import { activeProcedure } from "../trpc-timing.ts";
import { StrengthProgressionRepository } from "./strength-progression-repository.ts";

const userId = "00000000-0000-4000-8000-000000000009";
const startedAt = 1_700_000_000_000;

const summaryRow = {
  activity_id: "00000000-0000-4000-8000-000000000001",
  activity_started_at: "2026-07-01T18:00:00.000Z",
  session_date: "2026-07-01",
  set_id: "00000000-0000-4000-8000-000000000101",
  set_activity_id: "00000000-0000-4000-8000-000000000011",
  set_provider: "strong",
  exercise_id: "00000000-0000-4000-8000-000000000201",
  exercise_name: "Bench Press",
  equipment: "Barbell",
  exercise_index: 0,
  set_index: 0,
  set_type: "working",
  weight_kg: 100,
  reps: 5,
  distance_meters: null,
  duration_seconds: null,
  rpe: null,
  notes: null,
  raw: {},
};

function repository(execute: ReturnType<typeof vi.fn>) {
  return new StrengthProgressionRepository({ execute }, userId, "UTC");
}

function inFindings<T>(operation: () => Promise<T>) {
  return activeProcedure.run({ path: "insights.findings", startedAt, isQuery: true }, operation);
}

/** Fixed monotonic readings for timing assertions. */
function clock(values: readonly number[]) {
  let index = 0;
  const now = vi.spyOn(performance, "now");
  now.mockImplementation(() => values[Math.min(index++, values.length - 1)] ?? 0);
  return now;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("StrengthProgressionRepository strength timing", () => {
  it("separates synthetic pool checkout and driver delays", async () => {
    const loggerInfo = vi.spyOn(logger, "info").mockReturnValue(logger);
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const pool = new Pool();
    const release = vi.fn();
    const client = Object.assign(new Client(), { release });
    vi.spyOn(pool, "connect").mockImplementation(async () => {
      elapsed += 10;
      return client;
    });
    const query = vi.spyOn(client, "query").mockImplementation(async () => {
      elapsed += 20;
      return { command: "SELECT", fields: [], oid: 0, rowCount: 1, rows: [summaryRow] };
    });
    const execute = vi.fn<Database["execute"]>();
    const db = { execute, $client: pool } satisfies Pick<Database, "execute"> & { $client?: Pool };

    await inFindings(() =>
      new StrengthProgressionRepository(db, userId, "UTC").getStrengthProgression(),
    );

    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(undefined);
    expect(loggerInfo).toHaveBeenCalledExactlyOnceWith("insights.findings.strength_timing", {
      status: "ok",
      totalMs: 30,
      dbMs: 30,
      checkoutMs: 10,
      queryDriverMs: 20,
      validationMs: 0,
      processingMs: 0,
    });
  });

  it("records driver rejection time and discards a failed client", async () => {
    const loggerInfo = vi.spyOn(logger, "info").mockReturnValue(logger);
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const pool = new Pool();
    const error = new Error("synthetic driver failure");
    const release = vi.fn();
    const client = Object.assign(new Client(), { release });
    vi.spyOn(pool, "connect").mockImplementation(async () => {
      elapsed += 10;
      return client;
    });
    vi.spyOn(client, "query").mockImplementation(async () => {
      elapsed += 15;
      throw error;
    });
    const initialErrorListeners = client.listenerCount("error");
    const execute = vi.fn<Database["execute"]>();
    const db = { execute, $client: pool } satisfies Pick<Database, "execute"> & { $client?: Pool };

    await expect(
      inFindings(() =>
        new StrengthProgressionRepository(db, userId, "UTC").getStrengthProgression(),
      ),
    ).rejects.toThrow();

    expect(release).toHaveBeenCalledWith(error);
    expect(client.listenerCount("error")).toBe(initialErrorListeners);
    expect(loggerInfo.mock.calls[0]?.[1]).toMatchObject({
      checkoutMs: 10,
      queryDriverMs: 15,
      dbMs: 25,
      status: "error",
    });
  });

  it("logs checkout rejection without query timing", async () => {
    const loggerInfo = vi.spyOn(logger, "info").mockReturnValue(logger);
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const pool = new Pool();
    const error = new Error("synthetic checkout failure");
    vi.spyOn(pool, "connect").mockImplementation(async () => {
      elapsed += 7;
      throw error;
    });
    const execute = vi.fn<Database["execute"]>();
    const db = { execute, $client: pool } satisfies Pick<Database, "execute"> & { $client?: Pool };

    await expect(
      inFindings(() =>
        new StrengthProgressionRepository(db, userId, "UTC").getStrengthProgression(),
      ),
    ).rejects.toBe(error);

    expect(loggerInfo).toHaveBeenCalledExactlyOnceWith("insights.findings.strength_timing", {
      status: "error",
      totalMs: 7,
      dbMs: 7,
      checkoutMs: 7,
      validationMs: 0,
      processingMs: 0,
    });
  });

  it("cleans up the client error listener and discards on an emitted client error", async () => {
    const loggerInfo = vi.spyOn(logger, "info").mockReturnValue(logger);
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const pool = new Pool();
    const clientError = new Error("synthetic emitted client error");
    const release = vi.fn();
    const client = Object.assign(new Client(), { release });
    vi.spyOn(pool, "connect").mockImplementation(async () => client);
    vi.spyOn(client, "query").mockImplementation(async () => {
      elapsed += 4;
      client.emit("error", clientError);
      return { command: "SELECT", fields: [], oid: 0, rowCount: 1, rows: [summaryRow] };
    });
    const initialErrorListeners = client.listenerCount("error");
    const execute = vi.fn<Database["execute"]>();
    const db = { execute, $client: pool } satisfies Pick<Database, "execute"> & { $client?: Pool };

    await expect(
      inFindings(() =>
        new StrengthProgressionRepository(db, userId, "UTC").getStrengthProgression(),
      ),
    ).rejects.toThrow();

    expect(release).toHaveBeenCalledWith(clientError);
    expect(client.listenerCount("error")).toBe(initialErrorListeners);
    expect(loggerInfo.mock.calls[0]?.[1]).toMatchObject({ status: "error", queryDriverMs: 4 });
  });

  it("logs one scoped event with separate execute, validation and processing durations", async () => {
    const loggerInfo = vi.spyOn(logger, "info").mockReturnValue(logger);
    const now = clock([100, 120, 125, 140]);
    const execute = vi.fn().mockResolvedValue([summaryRow]);

    await inFindings(() => repository(execute).getStrengthProgression());

    expect(execute).toHaveBeenCalledTimes(1);
    expect(now).toHaveBeenCalledTimes(4);
    expect(loggerInfo.mock.calls).toEqual([
      [
        "insights.findings.strength_timing",
        { status: "ok", totalMs: 40, dbMs: 20, validationMs: 5, processingMs: 15 },
      ],
    ]);
  });

  it.each([
    {
      label: "slow execute",
      values: [100, 200, 202, 205],
      totalMs: 105,
      validationMs: 2,
      dbMs: 100,
      processingMs: 3,
    },
    {
      label: "slow processing",
      values: [100, 101, 102, 150],
      totalMs: 50,
      validationMs: 1,
      dbMs: 1,
      processingMs: 48,
    },
  ])(
    "keeps $label in its own field",
    async ({ values, totalMs, validationMs, dbMs, processingMs }) => {
      const loggerInfo = vi.spyOn(logger, "info").mockReturnValue(logger);
      clock(values);
      const execute = vi.fn().mockResolvedValue([summaryRow]);

      await inFindings(() => repository(execute).getStrengthProgression());

      expect(loggerInfo).toHaveBeenCalledExactlyOnceWith("insights.findings.strength_timing", {
        status: "ok",
        totalMs,
        dbMs,
        validationMs,
        processingMs,
      });
    },
  );

  it("reports a failed execute with bounded status and preserves the error identity", async () => {
    const loggerInfo = vi.spyOn(logger, "info").mockReturnValue(logger);
    const now = clock([100, 120]);
    const error = new Error("synthetic execute failure");
    const execute = vi.fn().mockRejectedValue(error);

    await expect(inFindings(() => repository(execute).getStrengthProgression())).rejects.toBe(
      error,
    );

    expect(now).toHaveBeenCalledTimes(2);
    expect(loggerInfo).toHaveBeenCalledExactlyOnceWith("insights.findings.strength_timing", {
      status: "error",
      totalMs: 20,
      dbMs: 20,
      validationMs: 0,
      processingMs: 0,
    });
  });

  it("still reports validation failures without leaking the error", async () => {
    const loggerInfo = vi.spyOn(logger, "info").mockReturnValue(logger);
    clock([100, 105, 110]);
    const execute = vi.fn().mockResolvedValue([{ ...summaryRow, weight_kg: "invalid" }]);

    await expect(inFindings(() => repository(execute).getStrengthProgression())).rejects.toThrow();

    expect(loggerInfo).toHaveBeenCalledExactlyOnceWith("insights.findings.strength_timing", {
      status: "error",
      totalMs: 10,
      dbMs: 5,
      validationMs: 5,
      processingMs: 0,
    });
  });

  it("stays silent for unrelated procedures and unscoped callers", async () => {
    const loggerInfo = vi.spyOn(logger, "info").mockReturnValue(logger);
    const now = clock([]);
    const execute = vi.fn().mockResolvedValue([summaryRow]);

    await activeProcedure.run({ path: "insights.compute", startedAt, isQuery: true }, () =>
      repository(execute).getStrengthProgression(),
    );
    await repository(execute).getStrengthProgression();

    expect(now).not.toHaveBeenCalled();
    expect(loggerInfo).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("uses monotonic time rather than wall-clock time", async () => {
    const loggerInfo = vi.spyOn(logger, "info").mockReturnValue(logger);
    const dateNow = vi.spyOn(Date, "now").mockReturnValue(0);
    clock([0, 7, 9, 10]);
    const execute = vi.fn().mockResolvedValue([summaryRow]);

    await inFindings(() => repository(execute).getStrengthProgression());

    expect(dateNow).not.toHaveBeenCalled();
    expect(loggerInfo).toHaveBeenCalledExactlyOnceWith("insights.findings.strength_timing", {
      status: "ok",
      totalMs: 10,
      dbMs: 7,
      validationMs: 2,
      processingMs: 1,
    });
  });

  it("keeps one read and an unchanged response for scoped and unscoped callers", async () => {
    vi.spyOn(logger, "info").mockReturnValue(logger);
    clock([1, 2, 3, 4]);
    const scopedExecute = vi.fn().mockResolvedValue([summaryRow]);
    const plainExecute = vi.fn().mockResolvedValue([summaryRow]);

    const scoped = await inFindings(() => repository(scopedExecute).getStrengthProgression());
    const plain = await repository(plainExecute).getStrengthProgression();

    expect(scopedExecute).toHaveBeenCalledTimes(1);
    expect(plainExecute).toHaveBeenCalledTimes(1);
    expect(scoped).toEqual(plain);
  });
});
