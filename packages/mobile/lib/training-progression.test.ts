import { describe, expect, it } from "vitest";
import {
  flatBenchmarkRow,
  repImprovementRow,
  repImprovementWithoutBadge,
} from "../components/training-progression-fixture.ts";
import { strengthEvidenceSummary, strengthHeadline } from "./training-progression.ts";

describe("training progression client formatting", () => {
  it("uses the shared headline for exercises with and without equipment", () => {
    expect(strengthHeadline(repImprovementRow)).toBe("Bench press · Barbell");
    expect(strengthHeadline({ ...repImprovementRow, equipment: null })).toBe("Bench press");
  });

  it("summarizes recorded rep improvement without assigning a status", () => {
    expect(strengthEvidenceSummary(repImprovementWithoutBadge)).toBe(
      "More reps at the same weight",
    );
    expect(strengthEvidenceSummary(repImprovementRow)).toBe("More reps at the same weight");
  });

  it("summarizes flat benchmark evidence with its observed session count", () => {
    expect(strengthEvidenceSummary(flatBenchmarkRow)).toBe(
      "Estimated strength held steady across 7 comparable sessions.",
    );
  });
});
