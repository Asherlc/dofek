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

  it("includes bounded syncStatus timing only on the entry that recorded it", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    now = 1010;
    timing.finishContext();
    now = 1040;
    timing.recordProcedure("sync.syncStatus", 1015, true, {
      lookupMs: 10,
      progressMs: 5,
      invalidateMs: 8,
      status: "completed",
    });
    now = 1040;
    timing.recordProcedure("sync.providers", 1016, true);

    timing.finish(1000, 200);

    expect(vi.mocked(logger.info).mock.calls[0]).toEqual([
      "trpc.slow_request",
      {
        totalMs: 200,
        contextMs: 10,
        sessionMs: 0,
        tailMs: 160,
        omittedCount: 0,
        procedures: JSON.stringify([
          {
            procedure: "sync.syncStatus",
            offsetMs: 15,
            durationMs: 25,
            outcome: "ok",
            syncStatus: { lookupMs: 10, progressMs: 5, invalidateMs: 8, status: "completed" },
          },
          { procedure: "sync.providers", offsetMs: 16, durationMs: 24, outcome: "ok" },
        ]),
      },
    ]);
  });

  it("omits unset syncStatus fields from the serialized summary", () => {
    let now = 3000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    now = 3010;
    timing.finishContext();
    now = 3020;
    timing.recordProcedure("sync.syncStatus", 3012, false, { lookupMs: 5 });

    timing.finish(3000, 200);

    const attributes = vi.mocked(logger.info).mock.calls[0]?.[1];
    const procedures = JSON.parse(String(attributes?.procedures));
    expect(procedures).toEqual([
      {
        procedure: "sync.syncStatus",
        offsetMs: 12,
        durationMs: 8,
        outcome: "error",
        syncStatus: { lookupMs: 5 },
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
