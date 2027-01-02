import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "./logger.ts";
import { TrpcTiming } from "./trpc-timing.ts";

vi.mock("./logger.ts", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const statusCall = [{ path: "processing.status" }];

describe("processing demand request projection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it.each([
    { name: "waiting", calls: statusCall, header: "waiting", expected: "waiting" },
    { name: "cached", calls: statusCall, header: "cached", expected: "cached" },
    { name: "missing header", calls: statusCall, header: undefined },
    { name: "invalid value", calls: statusCall, header: "private-value" },
    { name: "duplicate header", calls: statusCall, header: ["waiting", "cached"] },
    { name: "unrelated singleton", calls: [{ path: "sync.providers" }], header: "waiting" },
    {
      name: "mixed batch",
      calls: [...statusCall, { path: "sync.providers" }],
      header: "cached",
    },
  ])("logs one slow request for $name", ({ calls, header, expected }) => {
    vi.spyOn(Date, "now").mockReturnValue(1000);
    const timing = new TrpcTiming(
      undefined,
      { isBatchCall: true, accept: "application/jsonl", calls },
      undefined,
      header,
    );
    timing.finish(0, 200);

    const records = vi.mocked(logger.info).mock.calls;
    expect(records).toHaveLength(1);
    expect(records[0]?.[0]).toBe("trpc.slow_request");
    const record = records[0]?.[1];
    if (expected) {
      expect(record).toMatchObject({ processingDemand: expected });
      return;
    }

    expect(record).not.toHaveProperty("processingDemand");
    if (header !== undefined) {
      for (const value of typeof header === "string" ? [header] : header)
        expect(JSON.stringify(record)).not.toContain(value);
    }
  });
});
