import { describe, expect, it } from "vitest";
import { createActivitySearchErasureIndexFromEnv } from "./config.ts";
import { ActivitySearchIndex } from "./opensearch.ts";

const fixtureUrl = "https://reader:password@search.example.test";

describe("activity search configuration", () => {
  it("keeps the erasure client available with search paused", () => {
    expect(
      createActivitySearchErasureIndexFromEnv({
        ACTIVITY_SEARCH_ENABLED: "false",
        ACTIVITY_SEARCH_ERASE_URL: fixtureUrl,
      }),
    ).toBeInstanceOf(ActivitySearchIndex);
    expect(createActivitySearchErasureIndexFromEnv({})).toBeUndefined();
  });

  it.each([
    { ACTIVITY_SEARCH_ENABLED: "true" },
    { ACTIVITY_SEARCH_ENABLED: "false", ACTIVITY_SEARCH_RETENTION_TOKEN: "fixture-token" },
  ])(
    "requires the erasure URL with active search or a retained retention credential",
    (environment) => {
      expect(() => createActivitySearchErasureIndexFromEnv(environment)).toThrow(
        "ACTIVITY_SEARCH_ERASE_URL is required for activity search erasure.",
      );
    },
  );
});
