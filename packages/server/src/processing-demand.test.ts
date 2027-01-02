import { describe, expect, it } from "vitest";
import { processingDemandForRequest } from "./processing-demand.ts";

const statusCall = [{ path: "processing.status" }];

describe("processing demand request projection", () => {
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
  ])("projects $name request demand", ({ calls, header, expected }) => {
    expect(processingDemandForRequest(calls, header)).toBe(expected);
  });
});
