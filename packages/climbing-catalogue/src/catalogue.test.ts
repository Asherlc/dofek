import { ClimbingCatalogue } from "@dofek/climbing-catalogue/catalogue";
import { describe, expect, it, vi } from "vitest";
import type { ClimbingCatalogueAdapter, ClimbingCatalogueAttribution } from "./contracts.ts";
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
  it("adds opt-in nested paths from bounded Mountain Project ancestry searches across regions", async () => {
    const point = { latitude: 37.89, longitude: -122.26 };
    const ancestors = ["California", "San Francisco Bay Area", "East Bay Area"];
    const bay = {
      ...area("mountain-project", "mp-child", "San Francisco Bay Area", ["California"], point),
      childAreasCount: 5,
    };
    const berkeleyHit = area("mountain-project", "hit", "Berkeley", ancestors, point);
    const california = area("mountain-project", "mp-parent", "California", ["USA"]);
    const mpSearch = vi.fn(async function (this: ClimbingCatalogueAdapter, query: string) {
      expect(this.adapterId).toBe("mountain-project-search");
      return { areas: [query === "California" ? california : berkeleyHit], complete: true };
    });
    const routes = (id: string, areas: ReturnType<typeof area>[]) => ({
      candidates: [],
      complete: true as const,
      searchArea: { externalId: id, scope: "area" as const, name: "California", coordinates: null },
      childAreas: { complete: true as const, areas },
    });
    const routesOnly = {
      ...adapter("mountain-project", { getAreaRoutes: async (id) => routes(id, [bay]) }),
      adapterId: "mountain-project-routes-only",
    };
    const mp = {
      ...adapter("mountain-project", {
        searchAreas: mpSearch,
        getAreaRoutes: async (id) => routes(id, [bay]),
      }),
      adapterId: "mountain-project-search",
    };
    const ob = adapter("openbeta", {
      searchAreas: async () => ({
        areas: [area("openbeta", openBetaId, "California", ["USA"])],
        complete: true,
      }),
      getAreaRoutes: async (id) =>
        routes(id, [area("openbeta", "ob-berkeley", "Berkeley", ["USA", "California"], point)]),
    });
    const catalogue = new ClimbingCatalogue({ adapters: [routesOnly, mp, ob] });
    const parent = required((await catalogue.searchAreas("California")).areas[0]);
    const direct = await catalogue.getAreaRoutes(parent);
    expect(direct.childAreas.every((child) => child.nestedPath === undefined)).toBe(true);
    const result = await catalogue.getAreaRoutes(parent, { includeChildPaths: true });
    expect(
      result.childAreas.find((child) => child.attribution.providerId === "openbeta")?.nestedPath,
    ).toEqual(["San Francisco Bay Area", "East Bay Area"]);
    expect(mpSearch).toHaveBeenCalledTimes(2);
  });
  it("uses one caller batch to group regional aliases without dropping their original sources", async () => {
    const californiaChild = (provider: "openbeta" | "mountain-project", id: string, name: string) =>
      adapter(provider, {
        searchAreas: async () => ({
          areas: [area(provider, id, "California", ["USA"])],
          complete: true,
        }),
        getAreaRoutes: async (externalId) => ({
          candidates: [],
          complete: true,
          searchArea: { externalId, scope: "area", name: "California", coordinates: null },
          childAreas: {
            complete: true,
            areas: [
              area(
                provider,
                provider === "openbeta" ? "00000000-0000-4000-8000-000000000022" : "105734661",
                name,
                ["California"],
              ),
            ],
          },
        }),
      });
    const catalogue = new ClimbingCatalogue({
      adapters: [
        californiaChild("mountain-project", mountainProjectId, "Northwest California"),
        californiaChild("openbeta", openBetaId, "Redwood Coast"),
      ],
    });
    const californiaArea = required((await catalogue.searchAreas("California")).areas[0]);
    expect((await catalogue.getAreaRoutes(californiaArea)).childAreas).toHaveLength(2);

    const childAreaNamesById = vi.fn(
      async (_children: readonly ClimbingCatalogueAttribution[]) =>
        new Map([
          [
            "mountain-project:105734661",
            ["Moonstone Beach", "Marble Mountain", "Footsteps Rock", "Strawberry Rock"],
          ],
          [
            "openbeta:00000000-0000-4000-8000-000000000022",
            ["Moonstone Beach", "Marble Mountain", "Footsteps Rock", "Strawberry Rock"],
          ],
        ]),
    );

    const listing = await catalogue.getAreaRoutes(californiaArea, { childAreaNamesById });

    expect(childAreaNamesById).toHaveBeenCalledTimes(1);
    expect(childAreaNamesById).toHaveBeenCalledWith([
      expect.objectContaining({
        providerId: "mountain-project",
        externalId: "105734661",
        url: "https://www.mountainproject.com/area/105734661",
      }),
      expect.objectContaining({
        providerId: "openbeta",
        externalId: "00000000-0000-4000-8000-000000000022",
        url: "https://openbeta.io/area/00000000-0000-4000-8000-000000000022",
      }),
    ]);
    expect(
      listing.childAreas.map((childArea) =>
        childArea.sources.map((source) => ({
          name: source.area.name,
          providerId: source.attribution.providerId,
        })),
      ),
    ).toEqual([
      [
        { name: "Northwest California", providerId: "mountain-project" },
        { name: "Redwood Coast", providerId: "openbeta" },
      ],
    ]);
  });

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

  it("keeps namesakes apart when the pins alone agree", async () => {
    const wall = wallLocation("1", "West Wall");
    const first = climb("kaya", "42", "Sunshine", { locations: wall });
    const second = climb("openbeta", openBetaId, "Sunshine", { locations: wall });
    async function count(left: typeof first, right: typeof second) {
      const adapters = [left, right].map((row) =>
        adapter(row.providerId, { search: async () => ({ candidates: [row], complete: true }) }),
      );
      const listing = await new ClimbingCatalogue({ adapters }).searchClimbs("Sunshine");
      return listing.climbs.length;
    }
    expect(await count(first, second)).toBe(1);
    expect(await count(first, { ...second, name: "Sunshine Left" })).toBe(2);
    expect(await count({ ...first, kind: null }, { ...second, kind: null })).toBe(2);
    expect(await count(first, { ...second, kind: "boulder" })).toBe(2);
    expect(await count({ ...first, setting: "indoor" }, second)).toBe(2);
    expect(await count(first, { ...second, setting: "indoor" })).toBe(2);
    expect(await count({ ...first, setting: null }, { ...second, setting: null })).toBe(2);
    expect(await count(first, { ...second, locations: wallLocation("2", "East Wall") })).toBe(2);
    const north = [...wallLocation("3", "North"), ...wall];
    expect(await count({ ...first, locations: north }, second)).toBe(1);
    const south = [...wallLocation("4", "South"), ...wall];
    expect(await count({ ...first, locations: north }, { ...second, locations: south })).toBe(2);
    expect(await count({ ...first, locations: north }, { ...second, locations: north })).toBe(1);
    const reference = { providerId: "mountain-project" as const, externalId: "50" };
    const linked = { ...first, references: [reference] };
    expect(await count(linked, { ...second, references: [reference] })).toBe(1);
    expect(
      await count(linked, { ...second, references: [{ ...reference, externalId: "51" }] }),
    ).toBe(2);
  });

  it("withholds a destination when loading its routes fails in a grouped area", async () => {
    const linked = climb("openbeta", openBetaId, "Corner", {
      references: [{ providerId: "mountain-project", externalId: mountainProjectId }],
    });
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", {
          searchAreas: searchAreas(area("openbeta", openBetaId, "Wall", ["Park"])),
          getAreaRoutes: routesFor(linked),
        }),
        adapter("mountain-project", {
          searchAreas: searchAreas(area("mountain-project", "10", "Wall", ["Park"])),
          getAreaRoutes: async () => {
            throw new Error("Unavailable");
          },
        }),
      ],
    });
    const listing = await catalogue.searchAreas("Wall");
    const result = await catalogue.getAreaRoutes(required(listing.areas[0]));
    expect(result.issues).toContainEqual(
      expect.objectContaining({ providerId: "mountain-project", status: "failed" }),
    );
    expect(result.climbs[0]?.verifiedIds).toEqual({ openbeta: openBetaId });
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
