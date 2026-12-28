import { describe, expect, it, vi } from "vitest";
import {
  activePostgresReadTiming,
  type PostgresReadTiming,
  startPostgresCheckout,
} from "./pool-read-timing.ts";

function readTiming(): PostgresReadTiming {
  return { startedAt: 0, postgresReads: [] };
}

describe("PostgreSQL checkout timing", () => {
  it("reserves dispatch order and captures pool counts before checkout completes", () => {
    const timing = readTiming();
    activePostgresReadTiming.run(timing, () => {
      const first = startPostgresCheckout({ idleCount: 2, waitingCount: 3 });
      const second = startPostgresCheckout({ idleCount: 4, waitingCount: 5 });
      second?.();
      first?.();
    });
    expect(timing.postgresReads).toHaveLength(2);
    expect(timing.postgresReads[0]).toMatchObject({ idleCount: 2, waitingCount: 3 });
    expect(timing.postgresReads[1]).toMatchObject({ idleCount: 4, waitingCount: 5 });
    expect(timing.postgresReads[0]?.dispatchOffsetMs).toBeLessThanOrEqual(
      timing.postgresReads[1]?.dispatchOffsetMs ?? 0,
    );
    expect(timing.postgresReads.every((read) => typeof read.checkoutMs === "number")).toBe(true);
  });

  it("computes nonzero dispatch offset and checkout duration", () => {
    const timing: PostgresReadTiming = { startedAt: 100, postgresReads: [] };
    const clock = vi.spyOn(performance, "now");
    clock.mockReturnValueOnce(125).mockReturnValueOnce(133);
    try {
      activePostgresReadTiming.run(timing, () => {
        startPostgresCheckout({ idleCount: 2, waitingCount: 3 })?.();
      });
    } finally {
      clock.mockRestore();
    }
    expect(timing.postgresReads[0]).toEqual({
      dispatchOffsetMs: 25,
      checkoutMs: 8,
      idleCount: 2,
      waitingCount: 3,
    });
  });

  it("does no pool or clock work without timing or after the eight-record cap", () => {
    const readIdleCount = vi.fn(() => 1);
    const readWaitingCount = vi.fn(() => 0);
    const pool = {
      get idleCount() {
        return readIdleCount();
      },
      get waitingCount() {
        return readWaitingCount();
      },
    };
    expect(startPostgresCheckout(pool)).toBeUndefined();
    expect(readIdleCount).not.toHaveBeenCalled();
    expect(readWaitingCount).not.toHaveBeenCalled();

    const timing = readTiming();
    activePostgresReadTiming.run(timing, () => {
      for (let count = 0; count < 8; count += 1) {
        startPostgresCheckout(pool);
      }
      expect(startPostgresCheckout(pool)).toBeUndefined();
    });
    expect(readIdleCount).toHaveBeenCalledTimes(8);
    expect(readWaitingCount).toHaveBeenCalledTimes(8);
    expect(timing.postgresReads).toHaveLength(8);
  });

  it("isolates concurrent resolver records", async () => {
    const first = readTiming();
    const second = readTiming();
    await Promise.all([
      activePostgresReadTiming.run(first, async () => {
        await Promise.resolve();
        startPostgresCheckout({ idleCount: 3, waitingCount: 4 })?.();
      }),
      activePostgresReadTiming.run(second, async () => {
        await Promise.resolve();
        startPostgresCheckout({ idleCount: 7, waitingCount: 8 })?.();
      }),
    ]);
    expect(first.postgresReads).toMatchObject([{ idleCount: 3, waitingCount: 4 }]);
    expect(second.postgresReads).toMatchObject([{ idleCount: 7, waitingCount: 8 }]);
  });

  it("completes failed checkouts without recording a held interval", () => {
    const timing = readTiming();
    activePostgresReadTiming.run(timing, () => {
      startPostgresCheckout({ idleCount: 0, waitingCount: 1 })?.();
    });
    expect(timing.postgresReads[0]?.checkoutMs).toEqual(expect.any(Number));
    expect(timing.postgresReads[0]).not.toHaveProperty("heldMs");
  });
});
