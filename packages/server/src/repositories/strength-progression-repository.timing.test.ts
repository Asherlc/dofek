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

/** Fixed monotonic readings: start, execute completion, validated rows, finish. */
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
