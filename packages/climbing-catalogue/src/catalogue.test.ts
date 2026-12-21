import { ClimbingCatalogue } from "@dofek/climbing-catalogue/catalogue";
import { describe, expect, it, vi } from "vitest";
import type {
  CatalogueAreaResult,
  CatalogueCandidate,
  CatalogueProviderId,
  ClimbingCatalogueAdapter,
} from "./contracts.ts";
import type { ClimbTick, TickProvider } from "./ticks.ts";

const openBetaId = "00000000-0000-4000-8000-000000000021";
const mountainProjectId = "105734660";
const area = (
  providerId: CatalogueProviderId,
  externalId: string,
  name: string,
  ancestors: string[] = [],
  coordinates: CatalogueAreaResult["areas"][number]["coordinates"] = null,
): CatalogueAreaResult["areas"][number] => {
  const hosts = {
    kaya: "https://kaya-app.kayaclimb.com",
    "mountain-project": "https://www.mountainproject.com",
    thecrag: "https://www.thecrag.com",
    openbeta: "https://openbeta.io",
    "eight-a": "https://www.8a.nu",
  };
  return {
    externalId,
    name,
    scope: "area",
    coordinates,
    url: `${hosts[providerId]}/area/${externalId}`,
    ancestors,
  };
};

const climb = (
  providerId: CatalogueProviderId,
  externalId: string,
  name = "Cragmont Crack",
  overrides: Partial<CatalogueCandidate> = {},
): CatalogueCandidate => {
  const hosts = {
    kaya: "https://kaya-app.kayaclimb.com",
    "mountain-project": "https://www.mountainproject.com",
    thecrag: "https://www.thecrag.com",
    openbeta: "https://openbeta.io",
    "eight-a": "https://www.8a.nu",
  };
  return {
    providerId,
    externalId,
    url: `${hosts[providerId]}/route/${externalId}`,
    name,
    kind: "route",
    setting: "outdoor",
    locations: [],
    grade: "5.10a",
    angle: null,
    tags: [],
    ...overrides,
  };
};

function adapter(
  providerId: CatalogueProviderId,
  methods: Partial<ClimbingCatalogueAdapter> = {},
): ClimbingCatalogueAdapter {
  return {
    providerId,
    search: async () => ({ candidates: [], complete: false }),
    ...methods,
  };
}

function logbook(providerId: CatalogueProviderId, post: TickProvider["post"]): TickProvider {
  return {
    providerId,
    routeUrl: (externalId) => `https://example.test/route/${externalId}`,
    post,
  };
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected test result item.");
  return value;
}

describe("ClimbingCatalogue", () => {
  it("groups areas only when shared ancestry or coordinates support the match", async () => {
    const openBetaArea = area("openbeta", openBetaId, "Cragmont Park", ["California", "Berkeley"], {
      latitude: 37.89,
      longitude: -122.26,
    });
    const mountainProjectArea = area(
      "mountain-project",
      "105733893",
      "Cragmont Park",
      ["California", "Berkeley"],
      { latitude: 37.8901, longitude: -122.2601 },
    );
    const unlocatedArea = area("kaya", "1712", "Cragmont Park");
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", {
          searchAreas: async () => ({ areas: [openBetaArea], complete: false }),
        }),
        adapter("mountain-project", {
          searchAreas: async () => ({ areas: [mountainProjectArea], complete: false }),
        }),
        adapter("kaya", { searchAreas: async () => ({ areas: [unlocatedArea], complete: false }) }),
      ],
    });
    const result = await catalogue.searchAreas("Cragmont Park");
    expect(result.areas).toHaveLength(2);
    expect(result.areas[0]?.sources.map((source) => source.attribution.providerId)).toEqual([
      "openbeta",
      "mountain-project",
    ]);
    expect(result.areas[1]?.attribution.providerId).toBe("kaya");
  });

  it("keeps unsupported provider operations explicit", async () => {
    const result = await new ClimbingCatalogue({
      adapters: [adapter("kaya")],
    }).searchAreas("Cragmont Park");
    expect(result).toMatchObject({
      complete: false,
      areas: [],
      issues: [{ sourceLabel: "KAYA", status: "unsupported" }],
    });
  });

  it("uses one setup for area, nearby, child, route, tick, and name discovery", async () => {
    const parent = area("openbeta", openBetaId, "Cragmont Park", ["California"]);
    const child = area("openbeta", "00000000-0000-4000-8000-000000000022", "Northeast Face", [
      "California",
      "Cragmont Park",
    ]);
    const route = climb("openbeta", "00000000-0000-4000-8000-000000000023", "Cragmont Crack", {
      locations: [
        { externalId: child.externalId, name: child.name, scope: "area", coordinates: null },
      ],
      pitches: [{ pitchNumber: 1, grades: { yds: "5.10a" } }],
    });
    const routeLookup = vi.fn<NonNullable<ClimbingCatalogueAdapter["getAreaRoutes"]>>(
      async (areaId) => ({
        candidates: [route],
        complete: true,
        searchArea: { externalId: areaId, name: child.name, scope: "area", coordinates: null },
        childAreas: { areas: areaId === openBetaId ? [child] : [], complete: true },
      }),
    );
    const adapterSetup = adapter("openbeta", {
      searchAreas: async () => ({ areas: [parent], complete: true }),
      searchNearby: async () => ({ areas: [parent], complete: true }),
      getAreaRoutes: routeLookup,
      search: async () => ({ candidates: [route], complete: true }),
    });
    const post = vi.fn(async (tick: ClimbTick) => `saved-${tick.climbId}`);
    const catalogue = new ClimbingCatalogue({
      adapters: [adapterSetup],
      logbooks: [logbook("openbeta", post)],
    });

    const namedAreas = await catalogue.searchAreas("Cragmont Park");
    const nearbyAreas = await catalogue.searchNearby(37.89, -122.26, 1000);
    const listed = await catalogue.getAreaRoutes(required(namedAreas.areas[0]));
    const followed = await catalogue.getAreaRoutes(required(listed.childAreas[0]));
    const tickResult = await catalogue.postTick(required(listed.climbs[0]), {
      date: "2026-12-20",
      discipline: "lead",
      outcome: "Redpoint",
      grade: "5.10b",
      notes: "Caller grade and notes",
    });
    const nameResults = await catalogue.searchClimbs("Cragmont Crack");

    expect(namedAreas.areas[0]?.attribution).toMatchObject({
      sourceLabel: "OpenBeta",
      providerId: "openbeta",
      externalId: openBetaId,
      url: parent.url,
    });
    expect(nearbyAreas.areas).toHaveLength(1);
    expect(followed.climbs[0]?.climb.pitches).toEqual(route.pitches);
    expect(routeLookup.mock.calls.map(([, options]) => options?.includeChildren)).toEqual([
      true,
      true,
    ]);
    expect(post).toHaveBeenCalledOnce();
    expect(tickResult.complete).toBe(true);
    expect(post).toHaveBeenCalledWith({
      climbId: route.externalId,
      name: route.name,
      date: "2026-12-20",
      discipline: "lead",
      outcome: "Redpoint",
      grade: "5.10b",
      notes: "Caller grade and notes",
    });
    expect(nameResults.climbs[0]?.climb.name).toBe("Cragmont Crack");
  });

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
    const write = await ambiguous.postTick(required(sameName.climbs[0]), {
      date: "2026-12-20",
      discipline: "lead",
      outcome: "Attempt",
    });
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
    const location = (id: string) => [
      {
        externalId: id,
        name: "Wall",
        scope: "area" as const,
        coordinates: { latitude: 37.89, longitude: -122.26 },
      },
    ];
    const mp11 = climb("mountain-project", "11", "Route", { locations: location("wall") });
    const kaya12 = climb("kaya", "12", "Route", { locations: location("wall") });
    const openBeta = climb("openbeta", openBetaId, "Route", {
      grade: "5.11a",
      references: [{ providerId: "mountain-project", externalId: "11" }],
      locations: location("wall"),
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

    const mp17 = climb("mountain-project", "17", "Route", { locations: location("wall") });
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
    const write = await catalogue.postTick(required(result.climbs[0]), {
      date: "2026-12-20",
      discipline: "lead",
      outcome: "Attempt",
    });
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ climbId: "11" }));
    expect(write.complete).toBe(true);
  });

  it("never posts through conflicted, competing, or multiple declared references", async () => {
    const local = (name: string) => [
      {
        externalId: name,
        name,
        scope: "area" as const,
        coordinates: { latitude: 37.89, longitude: -122.26 },
      },
    ];
    const target = climb("mountain-project", "11", "Route", { locations: local("Other Wall") });
    const primary = climb("openbeta", openBetaId, "Route", {
      references: [{ providerId: "mountain-project", externalId: "11" }],
      locations: local("Wall"),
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
    await conflicting.postTick(required(conflictResult.climbs[0]), {
      date: "2026-12-20",
      discipline: "lead",
      outcome: "Attempt",
    });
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
    await two.postTick(required((await two.searchClimbs("Route")).climbs[0]), {
      date: "2026-12-20",
      discipline: "lead",
      outcome: "Attempt",
    });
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
    await competition.postTick(required((await competition.searchClimbs("Route")).climbs[0]), {
      date: "2026-12-20",
      discipline: "lead",
      outcome: "Attempt",
    });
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
    const write = await catalogue.postTick(required(result.climbs[0]), {
      date: "2026-12-20",
      discipline: "lead",
      outcome: "Attempt",
    });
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
    const write = await catalogue.postTick(required(result.climbs[0]), {
      date: "2026-12-20",
      discipline: "lead",
      outcome: "Attempt",
    });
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
    const write = await catalogue.postTick(required(result.climbs[0]), {
      date: "2026-12-20",
      discipline: "lead",
      outcome: "Redpoint",
    });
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

  it("reports partial read failures and makes one write attempt per verified logbook", async () => {
    const primary = climb("openbeta", openBetaId, "Cragmont Crack", {
      references: [{ providerId: "mountain-project", externalId: mountainProjectId }],
    });
    const secondary = climb("mountain-project", mountainProjectId, "Cragmont Crack");
    const successfulPost = vi.fn(async () => "saved-mp");
    const failedPost = vi.fn(async () => {
      throw new Error("Provider write failed");
    });
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", { search: async () => ({ candidates: [primary], complete: false }) }),
        adapter("mountain-project", {
          search: async () => ({ candidates: [secondary], complete: false }),
        }),
        adapter("kaya", {
          search: async () => {
            throw new Error("KAYA read failed");
          },
        }),
      ],
      logbooks: [
        logbook("openbeta", failedPost),
        logbook("mountain-project", successfulPost),
        logbook("thecrag", successfulPost),
      ],
    });
    const result = await catalogue.searchClimbs("Cragmont Crack");
    expect(result.complete).toBe(false);
    expect(result.issues).toContainEqual(
      expect.objectContaining({ sourceLabel: "KAYA", status: "failed" }),
    );
    const write = await catalogue.postTick(required(result.climbs[0]), {
      date: "2026-12-20",
      discipline: "lead",
      outcome: "Redpoint",
    });
    expect(failedPost).toHaveBeenCalledOnce();
    expect(successfulPost).toHaveBeenCalledOnce();
    expect(write.complete).toBe(false);
    expect(write.outcomes).toMatchObject([
      { providerId: "openbeta", status: "failed" },
      { providerId: "mountain-project", status: "posted" },
      { providerId: "thecrag", status: "unresolved" },
    ]);
  });
});
