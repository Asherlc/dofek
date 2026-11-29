import { describe, expect, it } from "vitest";

import { standardViewHeader } from "./clickhouse-sql-helpers.ts";

describe("standardViewHeader", () => {
  it("creates a ClickHouse view header for a qualified view name", () => {
    expect(
      standardViewHeader("analytics.daily_sleep"),
    ).toBe(`CREATE VIEW IF NOT EXISTS analytics.daily_sleep
AS`);
  });

  it.each(["daily_sleep", "analytics.daily_sleep;", "DROP analytics.daily_sleep"])(
    "rejects invalid qualified view name %s",
    (viewName) => {
      expect(() => standardViewHeader(viewName)).toThrow(
        `Invalid ClickHouse qualified name: ${viewName}`,
      );
    },
  );
});
