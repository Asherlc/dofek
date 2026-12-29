import { ClimbingCatalogue } from "@dofek/climbing-catalogue/catalogue";
import { describe, expect, it, vi } from "vitest";
import {
  adapter,
  attemptTick,
  climb,
  logbook,
  mountainProjectId,
  openBetaId,
  redpointTick,
  required,
  wallLocation,
} from "./fixtures/test-helpers.ts";
import { interruptSearch } from "./search.ts";

describe("Catalogue references and tick permissions", () => {
  it("groups strict identities and verified references, but does not authorize name-only writes", async () => {
    const openBetaClimb = climb("openbeta", openBetaId, "Cragmont Crack", {
      grade: "5.10a",
      references: [{ providerId: "mountain-project", externalId: mountainProjectId }],
      locations: [
        {
          externalId: openBetaId,
          name: "Cragmont",
          scope: "area",
          coordinates: { latitude: 37.89, longitude: -122.26 },
        },
      ],
    });
    const mountainProjectClimb = climb("mountain-project", mountainProjectId, "Cragmont Crack", {
      grade: "5.10b",
      locations: [
        {
          externalId: "105733893",
          name: "Cragmont",
          scope: "area",
          coordinates: { latitude: 37.89, longitude: -122.26 },
        },
      ],
    });
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", {
          search: async () => ({ candidates: [openBetaClimb], complete: false }),
        }),
        adapter("mountain-project", {
          search: async () => ({ candidates: [mountainProjectClimb], complete: false }),
        }),
      ],
    });
    const found = await catalogue.searchClimbs("Cragmont Crack");
    expect(found.climbs).toHaveLength(1);
    expect(found.climbs[0]?.sources.map((source) => source.attribution.providerId)).toEqual([
      "openbeta",
      "mountain-project",
    ]);

    const indoor = climb("openbeta", openBetaId, "Same Name", {
      setting: "indoor",
      references: [{ providerId: "mountain-project", externalId: mountainProjectId }],
    });
    const outdoor = climb("mountain-project", mountainProjectId, "Same Name");
    const post = vi.fn(async () => "saved");
    const ambiguous = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", { search: async () => ({ candidates: [indoor], complete: false }) }),
        adapter("mountain-project", {
          search: async () => ({ candidates: [outdoor], complete: false }),
        }),
      ],
      logbooks: [logbook("mountain-project", post)],
    });
    const sameName = await ambiguous.searchClimbs("Same Name");
    expect(sameName.climbs).toHaveLength(2);
    const write = await ambiguous.postTick(required(sameName.climbs[0]), attemptTick);
    expect(post).not.toHaveBeenCalled();
    expect(write.outcomes).toMatchObject([
      {
        providerId: "mountain-project",
        status: "missing",
        message: "No unique, conflict-free reference was available.",
      },
    ]);
  });

  it("prioritizes a verified reference over a strict display match and keeps ambiguous identities separate", async () => {
    const mp11 = climb("mountain-project", "11", "Route", { locations: wallLocation("wall") });
    const kaya12 = climb("kaya", "12", "Route", { locations: wallLocation("wall") });
    const openBeta = climb("openbeta", openBetaId, "Route", {
      grade: "5.11a",
      references: [{ providerId: "mountain-project", externalId: "11" }],
      locations: wallLocation("wall"),
    });
    const found = await new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", {
          search: async () => ({ candidates: [mp11], complete: true }),
        }),
        adapter("kaya", { search: async () => ({ candidates: [kaya12], complete: true }) }),
        adapter("openbeta", { search: async () => ({ candidates: [openBeta], complete: true }) }),
      ],
    }).searchClimbs("Route");
    expect(
      found.climbs.map((group) => group.sources.map((source) => source.climb.externalId)),
    ).toEqual([["11", openBetaId], ["12"]]);

    const mp17 = climb("mountain-project", "17", "Route", { locations: wallLocation("wall") });
    const separate = await new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", {
          search: async () => ({ candidates: [mp11, mp17], complete: true }),
        }),
        adapter("kaya", { search: async () => ({ candidates: [kaya12], complete: true }) }),
      ],
    }).searchClimbs("Route");
    expect(separate.climbs).toHaveLength(3);
  });

  it("posts an explicit unique primary reference when its target was not discovered", async () => {
    const primary = climb("openbeta", openBetaId, "Route", {
      references: [{ providerId: "mountain-project", externalId: "11" }],
    });
    const post = vi.fn(async () => "saved");
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", { search: async () => ({ candidates: [primary], complete: true }) }),
      ],
      logbooks: [logbook("mountain-project", post)],
    });
    const result = await catalogue.searchClimbs("Route");
    const write = await catalogue.postTick(required(result.climbs[0]), attemptTick);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ climbId: "11" }));
    expect(write.complete).toBe(true);
  });

  it("never posts through conflicted, competing, or multiple declared references", async () => {
    const target = climb("mountain-project", "11", "Route", {
      locations: wallLocation("Other Wall", "Other Wall"),
    });
    const primary = climb("openbeta", openBetaId, "Route", {
      references: [{ providerId: "mountain-project", externalId: "11" }],
      locations: wallLocation("Wall", "Wall"),
    });
    const post = vi.fn(async () => "saved");
    const conflicting = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", { search: async () => ({ candidates: [primary], complete: true }) }),
        adapter("mountain-project", {
          search: async () => ({ candidates: [target], complete: true }),
        }),
      ],
      logbooks: [logbook("mountain-project", post)],
    });
    const conflictResult = await conflicting.searchClimbs("Route");
    await conflicting.postTick(required(conflictResult.climbs[0]), attemptTick);
    expect(post).not.toHaveBeenCalled();

    const twoIds = climb("openbeta", openBetaId, "Route", {
      references: [
        { providerId: "mountain-project", externalId: "11" },
        { providerId: "mountain-project", externalId: "17" },
      ],
    });
    const two = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", { search: async () => ({ candidates: [twoIds], complete: true }) }),
      ],
      logbooks: [logbook("mountain-project", post)],
    });
    await two.postTick(required((await two.searchClimbs("Route")).climbs[0]), attemptTick);
    expect(post).not.toHaveBeenCalled();

    const competing = climb("openbeta", "00000000-0000-4000-8000-000000000031", "Route", {
      references: [{ providerId: "mountain-project", externalId: "11" }],
    });
    const competition = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", {
          search: async () => ({ candidates: [primary, competing], complete: true }),
        }),
      ],
      logbooks: [logbook("mountain-project", post)],
    });
    await competition.postTick(
      required((await competition.searchClimbs("Route")).climbs[0]),
      attemptTick,
    );
    expect(post).not.toHaveBeenCalled();
  });

  it("reports an unconfirmed write without saying the provider rejected it", async () => {
    const primary = climb("openbeta", openBetaId, "Route", {
      references: [{ providerId: "mountain-project", externalId: "11" }],
    });
    const post = vi.fn(async () => {
      throw new Error("connection lost");
    });
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", { search: async () => ({ candidates: [primary], complete: true }) }),
      ],
      logbooks: [logbook("mountain-project", post)],
    });
    const result = await catalogue.searchClimbs("Route");
    const write = await catalogue.postTick(required(result.climbs[0]), attemptTick);
    expect(write.outcomes[0]).toMatchObject({
      status: "failed",
      message: "Could not confirm this tick. Check the logbook before retrying.",
    });
  });

  it("does not let display-only grouping authorize a second provider write", async () => {
    const sharedLocation = {
      externalId: "105733893",
      name: "Cragmont Park",
      scope: "area" as const,
      coordinates: { latitude: 37.89, longitude: -122.26 },
    };
    const primary = climb("openbeta", openBetaId, "Cragmont Crack", {
      locations: [{ ...sharedLocation, externalId: openBetaId }],
    });
    const secondary = climb("mountain-project", mountainProjectId, "Cragmont Crack", {
      locations: [sharedLocation],
    });
    const post = vi.fn(async () => "saved");
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", { search: async () => ({ candidates: [primary], complete: false }) }),
        adapter("mountain-project", {
          search: async () => ({ candidates: [secondary], complete: false }),
        }),
      ],
      logbooks: [logbook("mountain-project", post)],
    });
    const result = await catalogue.searchClimbs("Cragmont Crack");
    expect(result.climbs).toHaveLength(1);
    const write = await catalogue.postTick(required(result.climbs[0]), attemptTick);
    expect(post).not.toHaveBeenCalled();
    expect(write.outcomes[0]).toMatchObject({
      providerId: "mountain-project",
      status: "unresolved",
    });
  });

  it("uses a reverse explicit reference from a grouped member for the configured logbook", async () => {
    const mountainProjectClimb = climb("mountain-project", mountainProjectId);
    const openBetaClimb = climb("openbeta", openBetaId, "Cragmont Crack", {
      references: [{ providerId: "mountain-project", externalId: mountainProjectId }],
    });
    const mountainProjectPost = vi.fn(async () => "saved-mp");
    const openBetaPost = vi.fn(async () => "saved-ob");
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", {
          search: async () => ({ candidates: [mountainProjectClimb], complete: false }),
        }),
        adapter("openbeta", {
          search: async () => ({ candidates: [openBetaClimb], complete: false }),
        }),
      ],
      logbooks: [
        logbook("mountain-project", mountainProjectPost),
        logbook("openbeta", openBetaPost),
      ],
    });
    const result = await catalogue.searchClimbs("Cragmont Crack");
    expect(result.climbs).toHaveLength(1);
    const write = await catalogue.postTick(required(result.climbs[0]), redpointTick);
    expect(write.complete).toBe(true);
    expect(mountainProjectPost).toHaveBeenCalledOnce();
    expect(openBetaPost).toHaveBeenCalledOnce();
  });

  it("does not join ambiguous same-provider alternatives through one reference", async () => {
    const firstAlternative = climb("openbeta", openBetaId, "Cragmont Crack", {
      references: [{ providerId: "mountain-project", externalId: mountainProjectId }],
    });
    const secondAlternative = climb(
      "openbeta",
      "00000000-0000-4000-8000-000000000024",
      "Cragmont Crack",
      {
        grade: "5.10b",
        references: [{ providerId: "mountain-project", externalId: mountainProjectId }],
      },
    );
    const referencedClimb = climb("mountain-project", mountainProjectId);
    const result = await new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", {
          search: async () => ({
            candidates: [firstAlternative, secondAlternative],
            complete: false,
          }),
        }),
        adapter("mountain-project", {
          search: async () => ({ candidates: [referencedClimb], complete: false }),
        }),
      ],
    }).searchClimbs("Cragmont Crack");
    expect(result.climbs).toHaveLength(3);
    expect(result.climbs.map((group) => group.sources.length)).toEqual([1, 1, 1]);
  });
});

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
