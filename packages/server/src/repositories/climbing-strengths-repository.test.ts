import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import { ClimbingStrengthsRepository } from "./climbing-strengths-repository.ts";

describe("ClimbingStrengthsRepository date bindings", () => {
  it("binds the explicit bounded activity window", async () => {
    const execute = vi.fn().mockResolvedValue([]);
    const repository = new ClimbingStrengthsRepository({ execute }, "user", "UTC");

    await repository.getObservations(30, {}, "2026-10-20");

    const query = new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0]);
    expect(query.params).toContain("2026-09-21");
    expect(query.params).toContain("2026-10-20");
  });

  it("binds the caller-local end date and all-time start", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-27T01:00:00Z"));
    try {
      const execute = vi.fn().mockResolvedValue([]);
      const repository = new ClimbingStrengthsRepository(
        { execute },
        "user",
        "America/Los_Angeles",
      );

      await repository.getObservations(null);

      const query = new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0]);
      expect(query.params).toContain("-infinity");
      expect(query.params).toContain("2026-10-26");
      expect(query.params).not.toContain(undefined);
    } finally {
      vi.useRealTimers();
    }
  });
});
