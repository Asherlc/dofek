import { describe, expect, it } from "vitest";
import { normalizeSettingsCategory } from "./settings-categories";

describe("normalizeSettingsCategory", () => {
  it("keeps current categories and maps legacy names", () => {
    expect(normalizeSettingsCategory("billing")).toBe("billing");
    expect(normalizeSettingsCategory("connections")).toBe("data-sources");
    expect(normalizeSettingsCategory("general")).toBe("models-units");
    expect(normalizeSettingsCategory("health")).toBe("models-units");
  });

  it("ignores values that are not categories", () => {
    expect(normalizeSettingsCategory("unknown")).toBeUndefined();
    expect(normalizeSettingsCategory(undefined)).toBeUndefined();
    expect(normalizeSettingsCategory(42)).toBeUndefined();
  });
});
