import { ClimbingCatalogue } from "@dofek/climbing-catalogue/catalogue";
import { describe, expect, it, vi } from "vitest";
import type { ClimbingCatalogueAdapter } from "./contracts.ts";
import { boyScout, separateAreasCases } from "./fixtures/boy-scout.ts";
import {
  adapter,
  area,
  attemptTick,
  callerTick,
  climb,
  conflictingAreas,
  crag,
  locationOrders,
  logbook,
  mountainProjectId,
  openBetaId,
  readCrag,
  redpointTick,
  required,
  routesFor,
  searchAreas,
  shared,
  wallLocation,
} from "./fixtures/test-helpers.ts";
import type { ClimbTick } from "./ticks.ts";

describe("ClimbingCatalogue", () => {
  it("groups Alaska and California sources and pairs direct children", async () => {
    const catalogue = new ClimbingCatalogue({ adapters: boyScout.adapters });
    const { areas } = await catalogue.searchAreas("Boy Scout");
    expect(areas.map((item) => item.sources.map((source) => source.area))).toEqual(
      boyScout.expectedAreas,
    );
    const { childAreas } = await catalogue.getAreaRoutes(required(areas[0]));
    expect(childAreas.map((item) => item.sources.map((source) => source.area))).toEqual(
      boyScout.expectedChildren,
    );
  });
  it.each(separateAreasCases)("keeps areas separate for $reason", async ({ adapters, count }) => {
    const { areas } = await new ClimbingCatalogue({ adapters }).searchAreas("Boy Scout");
    expect(areas).toHaveLength(count);
  });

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
    const tickResult = await catalogue.postTick(required(listed.climbs[0]), callerTick);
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
      ...callerTick,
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
    const write = await catalogue.postTick(required(result.climbs[0]), redpointTick);
    expect(failedPost).toHaveBeenCalledOnce();
    expect(successfulPost).toHaveBeenCalledOnce();
    expect(write.complete).toBe(false);
    expect(write.outcomes).toMatchObject([
      { providerId: "openbeta", status: "failed" },
      { providerId: "mountain-project", status: "posted" },
      { providerId: "thecrag", status: "unresolved" },
    ]);
  });

  it("returns exact complete and partial search summaries across public methods", async () => {
    const foundArea = area("openbeta", openBetaId, "Shared Wall", ["Crag"], {
      latitude: 37.89,
      longitude: -122.26,
    });
    const route = climb("openbeta", "00000000-0000-4000-8000-000000000042");
    const good = adapter("openbeta", {
      searchAreas: async () => ({ areas: [foundArea], complete: true }),
      searchNearby: async () => ({ areas: [foundArea], complete: true }),
      search: async () => ({ candidates: [route], complete: true }),
      getAreaRoutes: async (id) => ({
        candidates: [route],
        complete: true,
        searchArea: {
          externalId: id,
          name: foundArea.name,
          scope: "area",
          coordinates: foundArea.coordinates,
        },
        childAreas: { areas: [], complete: true },
      }),
    });
    const catalogue = new ClimbingCatalogue({ adapters: [good] });
    const areas = await catalogue.searchAreas("Shared Wall");
    const nearby = await catalogue.searchNearby(37.89, -122.26, 500);
    const climbs = await catalogue.searchClimbs("Cragmont Crack");
    const routes = await catalogue.getAreaRoutes(required(areas.areas[0]));
    expect(areas).toMatchObject({ complete: true, issues: [], areas: [{ area: foundArea }] });
    expect(nearby).toMatchObject({ complete: true, issues: [], areas: [{ area: foundArea }] });
    expect(climbs).toMatchObject({ complete: true, issues: [], climbs: [{ climb: route }] });
    expect(routes).toMatchObject({
      complete: true,
      issues: [],
      climbs: [{ climb: route }],
      childAreas: [],
    });

    const broken = adapter("kaya", {
      searchAreas: async () => {
        throw new Error("private area token");
      },
      searchNearby: async () => ({ areas: [], complete: false }),
      search: async () => {
        throw new Error("private climb token");
      },
      getAreaRoutes: async () => {
        throw new Error("private route token");
      },
    });
    const mixed = new ClimbingCatalogue({ adapters: [good, broken] });
    const mixedAreas = await mixed.searchAreas("Shared Wall");
    const mixedNearby = await mixed.searchNearby(37.89, -122.26, 500);
    const mixedClimbs = await mixed.searchClimbs("Cragmont Crack");
    const routeBroken = adapter("mountain-project", {
      searchAreas: async () => ({
        areas: [
          {
            ...foundArea,
            externalId: "105733893",
            url: "https://www.mountainproject.com/area/105733893",
          },
        ],
        complete: true,
      }),
      getAreaRoutes: async () => {
        throw new Error("private route token");
      },
    });
    const routeMixed = new ClimbingCatalogue({ adapters: [good, routeBroken] });
    const routeAreas = await routeMixed.searchAreas("Shared Wall");
    const mixedRoutes = await routeMixed.getAreaRoutes(required(routeAreas.areas[0]));
    expect(mixedAreas).toMatchObject({
      complete: false,
      areas: [{ area: foundArea }],
      issues: [
        {
          sourceLabel: "KAYA",
          providerId: "kaya",
          status: "failed",
          message: "Provider lookup failed.",
        },
      ],
    });
    expect(mixedNearby).toMatchObject({
      complete: false,
      coverage: "unverified",
      areas: [{ area: foundArea }],
      issues: [],
    });
    expect(mixedClimbs).toMatchObject({
      complete: false,
      climbs: [{ climb: route }],
      issues: [{ sourceLabel: "KAYA", status: "failed", message: "Provider lookup failed." }],
    });
    expect(mixedRoutes).toMatchObject({
      complete: false,
      climbs: [{ climb: route }],
      issues: [
        { sourceLabel: "Mountain Project", status: "failed", message: "Provider lookup failed." },
      ],
    });
    const empty = new ClimbingCatalogue({ adapters: [] });
    expect(await empty.searchAreas("Shared Wall")).toEqual({
      areas: [],
      complete: false,
      coverage: "unverified",
      issues: [],
    });
    expect(await empty.searchNearby(37.89, -122.26, 500)).toEqual({
      areas: [],
      complete: false,
      coverage: "unverified",
      issues: [],
    });
    expect(await empty.searchClimbs("Cragmont Crack")).toEqual({
      climbs: [],
      complete: false,
      coverage: "unverified",
      issues: [],
    });
    expect(
      await empty.getAreaRoutes({
        area: foundArea,
        attribution: {
          sourceLabel: "OpenBeta",
          providerId: "openbeta",
          externalId: openBetaId,
          url: foundArea.url,
        },
        sources: [],
      }),
    ).toEqual({ climbs: [], childAreas: [], complete: false, coverage: "unverified", issues: [] });
  });

  it("merges only area names supported by ancestry or equal pins and follows both merged sources", async () => {
    const rootless = [
      area("openbeta", openBetaId, "Same Wall"),
      area("mountain-project", "105733893", "Same Wall"),
    ];
    const noParent = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", {
          searchAreas: async () => ({ areas: [required(rootless[0])], complete: true }),
        }),
        adapter("mountain-project", {
          searchAreas: async () => ({ areas: [required(rootless[1])], complete: true }),
        }),
      ],
    });
    expect((await noParent.searchAreas("Same Wall")).areas).toHaveLength(2);
    const placed = rootless.map((item) => ({
      ...item,
      coordinates: { latitude: 37.89, longitude: -122.26 },
    }));
    const calls: string[] = [];
    const merged = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", {
          searchAreas: async () => ({ areas: [required(placed[0])], complete: true }),
          getAreaRoutes: async (id) => {
            calls.push(`openbeta:${id}`);
            return {
              candidates: [climb("openbeta", "route-ob")],
              complete: true,
              searchArea: {
                externalId: id,
                name: "Same Wall",
                scope: "area",
                coordinates: required(placed[0]).coordinates,
              },
              childAreas: {
                areas: [
                  area("openbeta", "00000000-0000-4000-8000-000000000055", "Lower Wall", [
                    "Same Wall",
                  ]),
                ],
                complete: false,
                coverage: "truncated",
              },
            };
          },
        }),
        adapter("mountain-project", {
          searchAreas: async () => ({ areas: [required(placed[1])], complete: true }),
          getAreaRoutes: async (id) => {
            calls.push(`mountain-project:${id}`);
            throw new Error("private");
          },
        }),
      ],
    });
    const result = await merged.searchAreas("Same Wall");
    expect(result.areas).toHaveLength(1);
    const followed = await merged.getAreaRoutes(required(result.areas[0]));
    expect(calls).toEqual([`openbeta:${openBetaId}`, "mountain-project:105733893"]);
    expect(followed.complete).toBe(false);
    expect(followed.climbs.map((item) => item.climb.externalId)).toEqual(["route-ob"]);
    expect(followed.childAreas).toHaveLength(1);
    expect(followed.issues).toEqual([
      {
        sourceLabel: "OpenBeta",
        adapterId: "openbeta",
        providerId: "openbeta",
        status: "incomplete",
        message: "The provider returned a partial child-area list.",
      },
      {
        sourceLabel: "Mountain Project",
        adapterId: "mountain-project",
        providerId: "mountain-project",
        status: "failed",
        message: "Provider lookup failed.",
      },
    ]);
  });

  it("reports exact tick summaries for posted, skipped, unresolved, missing, and rejected writes", async () => {
    const primary = climb("openbeta", openBetaId, "Route", {
      references: [{ providerId: "mountain-project", externalId: "11" }],
    });
    const posted = vi.fn(async () => "saved");
    const allPosted = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", { search: async () => ({ candidates: [primary], complete: true }) }),
      ],
      logbooks: [logbook("openbeta", posted)],
    });
    const selected = required((await allPosted.searchClimbs("Route")).climbs[0]);
    const tick = { date: "2026-12-20", discipline: "lead" as const, outcome: "Attempt" as const };
    expect(await allPosted.postTick(selected, tick)).toEqual({
      complete: true,
      summary: { posted: 1, failed: 0, unresolved: 0, missing: 0, skipped: 0 },
      outcomes: [
        { sourceLabel: "OpenBeta", providerId: "openbeta", status: "posted", savedId: "saved" },
      ],
      issues: [],
    });
    const manual = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", { search: async () => ({ candidates: [primary], complete: true }) }),
      ],
      logbooks: [logbook("openbeta", undefined)],
    });
    const manualResult = await manual.postTick(
      required((await manual.searchClimbs("Route")).climbs[0]),
      tick,
    );
    expect(manualResult).toEqual({
      complete: false,
      summary: { posted: 0, failed: 0, unresolved: 0, missing: 0, skipped: 1 },
      outcomes: [
        {
          sourceLabel: "OpenBeta",
          providerId: "openbeta",
          status: "skipped",
          message: "This configured logbook requires manual entry.",
        },
      ],
      issues: [
        {
          sourceLabel: "OpenBeta",
          providerId: "openbeta",
          status: "incomplete",
          message: "This configured logbook requires manual entry.",
        },
      ],
    });
    const emptyLogbooks = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", { search: async () => ({ candidates: [primary], complete: true }) }),
      ],
    });
    expect(
      await emptyLogbooks.postTick(
        required((await emptyLogbooks.searchClimbs("Route")).climbs[0]),
        tick,
      ),
    ).toEqual({
      complete: false,
      summary: { posted: 0, failed: 0, unresolved: 0, missing: 0, skipped: 0 },
      outcomes: [],
      issues: [],
    });
  });

  it("reports exact counters and issues for missing, unresolved, manual, and rejected destinations", async () => {
    const first = climb("openbeta", openBetaId, "Route", {
      references: [
        { providerId: "mountain-project", externalId: "11" },
        { providerId: "kaya", externalId: "22" },
        { providerId: "thecrag", externalId: "33" },
      ],
    });
    const second = climb("openbeta", "00000000-0000-4000-8000-000000000056", "Route", {
      references: [{ providerId: "mountain-project", externalId: "11" }],
      grade: "5.11a",
    });
    const failing = vi.fn(async () => {
      throw new Error("private receipt detail");
    });
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", {
          search: async () => ({ candidates: [first, second], complete: true }),
        }),
      ],
      logbooks: [
        logbook(
          "mountain-project",
          vi.fn(async () => "unused"),
        ),
        logbook("kaya", undefined),
        logbook("thecrag", failing),
        logbook(
          "eight-a",
          vi.fn(async () => "unused"),
        ),
      ],
    });
    const result = await catalogue.searchClimbs("Route");
    const write = await catalogue.postTick(required(result.climbs[0]), attemptTick);
    const outcomes = [
      {
        sourceLabel: "Mountain Project",
        providerId: "mountain-project",
        status: "missing",
        message: "No unique, conflict-free reference was available.",
      },
      {
        sourceLabel: "KAYA",
        providerId: "kaya",
        status: "skipped",
        message: "This configured logbook requires manual entry.",
      },
      {
        sourceLabel: "theCrag",
        providerId: "thecrag",
        status: "failed",
        message: "Could not confirm this tick. Check the logbook before retrying.",
      },
      {
        sourceLabel: "8a.nu",
        providerId: "eight-a",
        status: "unresolved",
        message: "No unique, conflict-free reference was available.",
      },
    ];
    expect(write).toEqual({
      complete: false,
      summary: { posted: 0, failed: 1, unresolved: 1, missing: 1, skipped: 1 },
      outcomes,
      issues: outcomes.map((outcome) => ({
        ...outcome,
        status: outcome.status === "failed" ? "failed" : "incomplete",
      })),
    });
    expect(failing).toHaveBeenCalledOnce();
  });

  it.each([37, 37.0008, 38])(
    "checks all display locations in both orders at %s",
    async (latitude) => {
      for (const adapters of locationOrders(latitude)) {
        const { climbs } = await new ClimbingCatalogue({ adapters }).searchClimbs("Test Route");
        expect(climbs.map((item) => item.sources.length)).toEqual(latitude === 37 ? [3] : [2, 1]);
      }
    },
  );

  it("retains independent sources with colon-delimited IDs", async () => {
    const adapters = [
      readCrag("x", { searchAreas: searchAreas({ ...crag, externalId: "a:thecrag:42" }) }),
      readCrag("x:thecrag:a"),
    ];
    const { areas } = await new ClimbingCatalogue({ adapters }).searchAreas(crag.name);
    expect(areas).toHaveLength(2);
  });

  it("uses pinned outdoor evidence for display only, preserving grade variants", async () => {
    const pinned = wallLocation("wall", "Goat Rock");
    const unpinned = pinned.map((location) => ({
      ...location,
      name: "Main Wall",
      coordinates: null,
    }));
    const left = climb("kaya", "12", "Sunshine", { locations: pinned });
    const right = climb("openbeta", openBetaId, "Sunshine!", {
      locations: [...wallLocation("country", "USA"), ...pinned],
      grade: null,
      setting: null,
    });
    const group = async (rows: (typeof left)[]) =>
      (
        await new ClimbingCatalogue({
          adapters: rows.map((row) =>
            adapter(row.providerId, {
              search: async () => ({ candidates: [row], complete: true }),
            }),
          ),
        }).searchClimbs("Sunshine")
      ).climbs;
    const grouped = await group([left, right]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.verifiedIds).toEqual({ kaya: "12" });
    expect(await group([left, { ...right, grade: "5.10b" }])).toHaveLength(2);
    for (const setting of ["indoor", "outdoor"] as const) {
      expect(
        await group(
          [left, right].map((row) => ({
            ...row,
            name: left.name,
            grade: left.grade,
            setting,
            locations: unpinned,
          })),
        ),
      ).toHaveLength(2);
    }
    const chain = [left, right, climb("mountain-project", "11")].map((row, index) => ({
      ...row,
      grade: left.grade,
      setting: left.setting,
      name: left.name,
      locations: pinned.map((location) => ({
        ...location,
        coordinates: { latitude: 37 + index * 0.0008, longitude: -122 },
      })),
    }));
    expect(await group(chain)).toHaveLength(3);
    expect(await group(chain.reverse())).toHaveLength(3);
  });

  it("returns one result per native climb ID", async () => {
    const first = climb("openbeta", openBetaId, "Cragmont Crack", { grade: "5.10a" });
    const duplicate = climb("openbeta", openBetaId, "Cragmont Crack", { grade: "5.11a" });
    const result = await new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", {
          search: async () => ({ candidates: [first, duplicate], complete: true }),
        }),
      ],
    }).searchClimbs("Cragmont Crack");
    expect(result.climbs).toHaveLength(1);
    expect(result.climbs[0]?.climb.externalId).toBe(openBetaId);
    expect(result.climbs[0]?.sources.map((source) => source.climb.name)).toEqual([
      "Cragmont Crack",
    ]);
  });

  const web = "thecrag-web";
  const api = "thecrag-api";

  it("exposes unverified lists as coverage and reports only truncated lists as issues", async () => {
    const run = async (coverage: "truncated" | "unverified") => {
      const flags = { complete: false, coverage };
      const catalogue = new ClimbingCatalogue({
        adapters: [
          readCrag(web, {
            searchAreas: async () => ({ areas: [crag], ...flags }),
            searchNearby: async () => ({ areas: [crag], ...flags }),
            search: async () => ({ candidates: [shared], ...flags }),
            getAreaRoutes: async (id) => ({
              ...(await routesFor(shared)(id)),
              ...flags,
              childAreas: { areas: [], ...flags },
            }),
          }),
        ],
      });
      const areas = await catalogue.searchAreas(crag.name);
      return [
        areas,
        await catalogue.searchRegions(crag.name),
        await catalogue.searchNearby(37, -122, 500),
        await catalogue.searchClimbs("Route"),
        await catalogue.getAreaRoutes(required(areas.areas[0])),
      ].map((result) => ({
        complete: result.complete,
        coverage: result.coverage,
        issues: result.issues.map((item) => item.status),
      }));
    };
    const unverified = { complete: false, coverage: "unverified", issues: [] };
    expect(await run("unverified")).toEqual(Array.from({ length: 5 }, () => unverified));
    const truncated = { complete: false, coverage: "truncated", issues: ["incomplete"] };
    expect(await run("truncated")).toEqual([
      truncated,
      truncated,
      truncated,
      truncated,
      { ...truncated, issues: ["incomplete", "incomplete"] },
    ]);
  });

  it("keeps theCrag lookup issues distinguishable", async () => {
    const catalogue = new ClimbingCatalogue({
      adapters: [
        readCrag(web, {
          searchAreas: async () => ({ areas: [crag], complete: false, coverage: "truncated" }),
          search: async () => ({ candidates: [shared], complete: false, coverage: "truncated" }),
          getAreaRoutes: async (id) => ({
            ...(await routesFor(shared)(id)),
            complete: false,
            coverage: "truncated",
          }),
        }),
        readCrag(api, {
          searchAreas: async () => {
            throw new Error("application key rejected");
          },
          search: async () => ({
            candidates: [climb("thecrag", "100", "API Route")],
            complete: false,
            coverage: "truncated",
          }),
        }),
      ],
    });
    const areas = await catalogue.searchAreas(crag.name);
    expect(areas.areas).toMatchObject([
      {
        attribution: { providerId: "thecrag", externalId: "42", sourceLabel: "theCrag" },
        sources: [{ adapterId: web }],
      },
    ]);
    expect(areas.issues).toMatchObject([
      { adapterId: web, status: "incomplete" },
      { adapterId: api, status: "failed" },
    ]);
    const climbs = await catalogue.searchClimbs("Route");
    expect(climbs.climbs.map((item) => item.climb.externalId).sort()).toEqual(["100", "99"]);
    expect(climbs.issues).toMatchObject([
      { adapterId: web, status: "incomplete" },
      { adapterId: api, status: "incomplete" },
    ]);
    const routes = await catalogue.getAreaRoutes(required(areas.areas[0]));
    expect(routes.climbs.map((item) => item.climb.externalId)).toEqual(["99"]);
    expect(routes.issues).toMatchObject([{ adapterId: web, status: "incomplete" }]);
  });

  it("preserves both adapter observations for one native climb and one tick target", async () => {
    const catalogue = new ClimbingCatalogue({ adapters: [readCrag(web), readCrag(api)] });
    const areas = await catalogue.searchAreas(crag.name);
    expect(areas.areas).toMatchObject([{ sources: [{ adapterId: web }, { adapterId: api }] }]);
    for (const result of [
      await catalogue.searchClimbs("Shared Route"),
      await catalogue.getAreaRoutes(required(areas.areas[0])),
    ]) {
      expect(result.climbs).toMatchObject([
        { sources: [{ adapterId: web }, { adapterId: api }], verifiedIds: { thecrag: "99" } },
      ]);
    }
  });

  it("retains web routes on an API failure for the same area", async () => {
    const failed = vi.fn(async () => {
      throw new Error("facet routes failed");
    });
    const catalogue = new ClimbingCatalogue({
      adapters: [
        readCrag(web, { searchAreas: searchAreas({ ...crag, childAreasCount: 4 }) }),
        readCrag(api, {
          searchAreas: searchAreas({ ...crag, childAreasCount: 0 }),
          getAreaRoutes: failed,
        }),
      ],
    });
    const areas = await catalogue.searchAreas(crag.name);
    const routes = await catalogue.getAreaRoutes(required(areas.areas[0]));
    expect(failed).toHaveBeenCalledWith("42", {
      includeChildren: true,
      expectedChildAreasCount: 0,
    });
    expect(routes.climbs).toMatchObject([{ climb: { providerId: "thecrag", externalId: "99" } }]);
    expect(routes.issues).toMatchObject([{ adapterId: api, status: "failed" }]);
  });

  it.each([web, api])("checks every native observation when %s is first", async (first) => {
    for (const [left, right, other] of conflictingAreas) {
      const sources = [
        readCrag(web, { searchAreas: searchAreas(left) }),
        readCrag(api, { searchAreas: searchAreas(right) }),
      ];
      if (first === api) sources.reverse();
      const catalogue = new ClimbingCatalogue({
        adapters: [...sources, adapter("openbeta", { searchAreas: searchAreas(other) })],
      });
      const result = await catalogue.searchAreas(crag.name);
      expect(result.areas.map((item) => item.sources.map((source) => source.adapterId))).toEqual([
        sources.map((source) => source.adapterId),
        ["openbeta"],
      ]);
    }
  });

  it.each([undefined, "custom-x", "reassigned"])(
    "keeps sibling routes with stale or ambiguous source %s",
    async (adapterId) => {
      const wrongProvider = vi.fn(routesFor(climb("kaya", "103", "Wrong Route")));
      const other = area("mountain-project", "99", crag.name, crag.ancestors, crag.coordinates);
      const catalogue = new ClimbingCatalogue({
        adapters: [
          readCrag(web),
          readCrag(api),
          adapter("kaya", { adapterId: "reassigned", getAreaRoutes: wrongProvider }),
          adapter("mountain-project", {
            searchAreas: searchAreas(other),
            getAreaRoutes: routesFor(climb("mountain-project", "102", "MP Route")),
          }),
        ],
      });
      const selected = required((await catalogue.searchAreas(crag.name)).areas[0]);
      const routes = await catalogue.getAreaRoutes({
        ...selected,
        sources: [{ ...required(selected.sources[0]), adapterId }, required(selected.sources[2])],
      });
      expect(wrongProvider).not.toHaveBeenCalled();
      expect(routes.climbs.map((item) => item.climb.externalId)).toEqual(["102"]);
      expect(routes.issues).toMatchObject([
        { adapterId: adapterId ?? "thecrag", providerId: "thecrag", status: "failed" },
      ]);
    },
  );
});
