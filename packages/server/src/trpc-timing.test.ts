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
      timing.recordProcedure({ path: `p${position}`, startedAt: now - 5, isQuery: false }, true);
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

  it("counts reads on an omitted 33rd query procedure at 101ms", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    timing.finishContext();
    for (let position = 1; position <= 32; position += 1) {
      now = 1000 + position;
      timing.recordProcedure({ path: `p${position}`, startedAt: now - 1, isQuery: false }, true);
    }
    const queryState = { path: "query", startedAt: 1096, isQuery: true };
    timing.recordRead(queryState, { offsetMs: 0, waitMs: 0, postAdmissionMs: 5 });
    now = 1101;
    timing.recordProcedure(queryState, true);

    timing.finish(1000, 101);

    const expectedProcedures = Array.from({ length: 32 }, (_, position) => ({
      procedure: `p${position + 1}`,
      offsetMs: position,
      durationMs: 1,
      outcome: "ok",
    }));
    expect(vi.mocked(logger.info).mock.calls[0]).toEqual([
      "trpc.slow_request",
      {
        totalMs: 101,
        contextMs: 0,
        sessionMs: 0,
        tailMs: 0,
        omittedCount: 1,
        omittedReadCount: 1,
        procedures: JSON.stringify(expectedProcedures),
      },
    ]);
  });

  it("caps reads across distinct same-name invocations at 32 retained intervals", () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const timing = new TrpcTiming();
    timing.finishContext();
    const first = { path: "example", startedAt: 1000, isQuery: true };
    const second = { path: "example", startedAt: 1010, isQuery: true };
    for (let index = 0; index < 20; index += 1) {
      timing.recordRead(first, { offsetMs: index, waitMs: 0, postAdmissionMs: index + 1 });
    }
    for (let index = 0; index < 20; index += 1) {
      timing.recordRead(second, { offsetMs: index, waitMs: 1, postAdmissionMs: index + 2 });
    }
    now = 1050;
    timing.recordProcedure(first, true);
    now = 1060;
    timing.recordProcedure(second, false);

    timing.finish(1000, 150);

    expect(vi.mocked(logger.info).mock.calls[0]).toEqual([
      "trpc.slow_request",
      {
        totalMs: 150,
        contextMs: 0,
        sessionMs: 0,
        tailMs: 90,
        omittedCount: 0,
        omittedReadCount: 8,
        procedures: JSON.stringify([
          {
            procedure: "example",
            offsetMs: 0,
            durationMs: 50,
            outcome: "ok",
            clickhouseReads: Array.from({ length: 20 }, (_, index) => ({
              offsetMs: index,
              waitMs: 0,
              postAdmissionMs: index + 1,
            })),
          },
          {
            procedure: "example",
            offsetMs: 10,
            durationMs: 50,
            outcome: "error",
            clickhouseReads: Array.from({ length: 12 }, (_, index) => ({
              offsetMs: index,
              waitMs: 1,
              postAdmissionMs: index + 2,
            })),
          },
        ]),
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
