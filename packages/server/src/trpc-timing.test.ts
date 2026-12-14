import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "./logger.ts";
import { TrpcTiming } from "./trpc-timing.ts";

vi.mock("./logger.ts", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe("TrpcTiming", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("retains the first 32 procedures, counts the omitted rest, and tails from the last completion", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    now = 1010;
    timing.finishContext();
    for (let position = 1; position <= 33; position += 1) {
      now = 1000 + position * 10;
      timing.recordProcedure(`p${position}`, now - 5, true);
    }

    timing.finish(1000, 400);

    const expectedProcedures = Array.from({ length: 32 }, (_, position) => ({
      procedure: `p${position + 1}`,
      offsetMs: 5 + position * 10,
      durationMs: 5,
      outcome: "ok",
    }));
    expect(vi.mocked(logger.info).mock.calls[0]).toEqual([
      "trpc.slow_request",
      {
        totalMs: 400,
        contextMs: 10,
        sessionMs: 0,
        tailMs: 70,
        omittedCount: 1,
        procedures: JSON.stringify(expectedProcedures),
      },
    ]);
  });

  it("tails from the context end when no procedure completed", () => {
    let now = 2000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    now = 2012;
    timing.finishContext();

    timing.finish(2000, 200);

    expect(vi.mocked(logger.info).mock.calls[0]).toEqual([
      "trpc.slow_request",
      { totalMs: 200, contextMs: 12, sessionMs: 0, tailMs: 188, omittedCount: 0, procedures: "[]" },
    ]);
  });
});
