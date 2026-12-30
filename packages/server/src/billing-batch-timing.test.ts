import { describe, expect, it } from "vitest";
import { billingBatchLabel } from "./billing-batch-timing.ts";

const billing = {
  state: { path: "billing.status", startedAt: 0 },
  durationMs: 50,
  outcome: "ok",
} as const;

const buffered = {
  transportMode: "buffered",
  pendingProcedureCount: 0,
  pendingOmittedCount: 0,
  omittedCount: 0,
} as const;

describe("billingBatchLabel", () => {
  it.each([
    ["solo", [billing], buffered, "solo"],
    [
      "100ms sibling",
      [billing, { state: { path: "settings.get", startedAt: 10 }, durationMs: 140, outcome: "ok" }],
      buffered,
      "no-significant-lag",
    ],
    [
      "101ms sibling",
      [billing, { state: { path: "settings.get", startedAt: 10 }, durationMs: 141, outcome: "ok" }],
      buffered,
      "other-procedure-lag",
    ],
    ["duplicate billing", [billing, billing], buffered, undefined],
    ["non-batch request", [billing], { ...buffered, transportMode: undefined }, undefined],
    [
      "no billing",
      [{ ...billing, state: { ...billing.state, path: "settings.get" } }],
      buffered,
      undefined,
    ],
    ["failed billing", [{ ...billing, outcome: "error" }], buffered, undefined],
    ["streamed batch", [billing], { ...buffered, transportMode: "streamed" }, undefined],
    ["pending procedure", [billing], { ...buffered, pendingProcedureCount: 1 }, undefined],
    ["pending omitted procedure", [billing], { ...buffered, pendingOmittedCount: 1 }, undefined],
    ["truncated batch", [billing], { ...buffered, omittedCount: 1 }, undefined],
  ] as const)("classifies %s", (_name, procedures, eligible, expected) => {
    expect(billingBatchLabel(procedures, eligible)).toBe(expected);
  });
});
