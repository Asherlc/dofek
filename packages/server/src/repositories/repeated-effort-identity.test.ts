import { describe, expect, it } from "vitest";
import { rankEquivalenceStrength } from "./repeated-effort-identity.ts";

describe("repeated effort identity", () => {
  it("ranks exact above strong inferred above caller asserted above weak", () => {
    expect(rankEquivalenceStrength("exact", "strong_inferred")).toBeGreaterThan(0);
    expect(rankEquivalenceStrength("strong_inferred", "caller_asserted")).toBeGreaterThan(0);
    expect(rankEquivalenceStrength("caller_asserted", "weak_similarity")).toBeGreaterThan(0);
    expect(rankEquivalenceStrength("weak_similarity", "weak_similarity")).toBe(0);
  });
});
