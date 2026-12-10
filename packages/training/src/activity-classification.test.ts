import { describe, expect, it } from "vitest";
import { activityClassificationSchema } from "./activity-classification.ts";

describe("activityClassificationSchema", () => {
  it.each([
    ["climbing with null modality", { canonicalType: "climbing", modality: null }],
    ["running with trail modality", { canonicalType: "running", modality: "trail" }],
  ])("accepts %s", (_label, input) => {
    expect(activityClassificationSchema.safeParse(input)).toMatchObject({
      success: true,
      data: input,
    });
  });

  it.each([
    [
      "rejects raw rock-climbing canonical type",
      { canonicalType: "rock-climbing", modality: null },
      "canonicalType",
    ],
    [
      "rejects arbitrary sport canonical type",
      { canonicalType: "arbitrary_sport", modality: null },
      "canonicalType",
    ],
    [
      "rejects unknown modality",
      { canonicalType: "running", modality: "unknown_modality" },
      "modality",
    ],
  ])("%s", (_label, input, failingField) => {
    expect(activityClassificationSchema.safeParse(input)).toMatchObject({
      success: false,
      error: {
        issues: expect.arrayContaining([expect.objectContaining({ path: [failingField] })]),
      },
    });
  });
});
