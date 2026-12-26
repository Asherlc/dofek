import { describe, expect, it, vi } from "vitest";
import { ClimbingCatalogue } from "./catalogue.ts";
import {
  adapter,
  attemptTick,
  climb,
  logbook,
  mountainProjectId,
  openBetaId,
  required,
  wallLocation,
} from "./fixtures/test-helpers.ts";
import { interruptSearch } from "./search.ts";

describe("cross-provider references", () => {
  const primary = climb("openbeta", openBetaId, "Cragmont Crack", {
    locations: wallLocation(openBetaId),
    references: [{ providerId: "mountain-project", externalId: mountainProjectId }],
  });
  const secondary = climb("mountain-project", mountainProjectId, "Cragmont Crack", {
    locations: wallLocation("11"),
  });
  it.each(["source", "target", "source without target"])(
    "retains results without forwarding IDs after an interrupted %s",
    async (scenario) => {
      const post = vi.fn(async () => "receipt");
      const catalogue = new ClimbingCatalogue({
        adapters: [
          adapter("openbeta", {
            search: async () =>
              scenario === "target"
                ? { candidates: [primary], complete: true }
                : interruptSearch(new Error("parent"), [primary]),
          }),
          adapter("mountain-project", {
            search: async () =>
              scenario === "target"
                ? interruptSearch(new Error("page"), [secondary])
                : { candidates: scenario === "source" ? [secondary] : [], complete: true },
          }),
        ],
        logbooks: [logbook("mountain-project", post)],
      });
      const result = await catalogue.searchClimbs("Cragmont Crack");
      expect(result.issues).toContainEqual(expect.objectContaining({ status: "failed" }));
      const selected = required(result.climbs[0]);
      expect(selected.verifiedIds).toEqual({ openbeta: openBetaId });
      await catalogue.postTick(selected, attemptTick);
      expect(post).not.toHaveBeenCalled();
    },
  );
  it.each([true, false])(
    "keeps the endpoints of an ambiguous reference chain separate (reverse=%s)",
    async (reverse) => {
      const chain = [
        primary,
        { ...secondary, references: [{ providerId: "kaya" as const, externalId: "14" }] },
        climb("kaya", "14", "Cragmont Crack", { locations: wallLocation("12") }),
      ];
      const adapters = chain.map((row) =>
        adapter(row.providerId, { search: async () => ({ candidates: [row], complete: true }) }),
      );
      const result = await new ClimbingCatalogue({
        adapters: reverse ? adapters.reverse() : adapters,
      }).searchClimbs("Cragmont Crack");
      expect(result.climbs.map((group) => group.sources.length)).toEqual([1, 1, 1]);
    },
  );
});
