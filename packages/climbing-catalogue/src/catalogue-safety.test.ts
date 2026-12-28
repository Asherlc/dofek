import { http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { ClimbingCatalogue } from "./catalogue.ts";
import type { CatalogueCandidate, ClimbingCatalogueAdapter } from "./contracts.ts";
import { server } from "./fixtures/server.ts";
import { adapter as makeAdapter, area as makeArea } from "./fixtures/test-helpers.ts";
import { MountainProjectCatalogueAdapter } from "./mountain-project.ts";
import { MountainProjectTicks } from "./ticks.ts";

const openBetaId = "00000000-0000-4000-8000-000000000021";
const mountainProjectId = "11";
const searchUrl = "https://www.mountainproject.com/api/v2/search";
const hosts = {
  openbeta: "https://openbeta.io",
  "mountain-project": "https://www.mountainproject.com",
} as const;

function candidate(
  providerId: "openbeta" | "mountain-project",
  externalId: string,
  references?: CatalogueCandidate["references"],
  overrides: Partial<CatalogueCandidate> = {},
): CatalogueCandidate {
  return {
    providerId,
    externalId,
    url: `${hosts[providerId]}/route/${externalId}`,
    name: "Test Route",
    kind: "route",
    setting: "outdoor",
    grade: "5.10a",
    angle: null,
    tags: [],
    locations: [],
    ...(references ? { references } : {}),
    ...overrides,
  };
}

function source(providerId: "openbeta" | "mountain-project", results: CatalogueCandidate[]) {
  const adapter: ClimbingCatalogueAdapter = {
    providerId,
    search: async () => ({ candidates: results, complete: true }),
  };
  return adapter;
}

const tick = { date: "2026-12-20", discipline: "lead" as const, outcome: "Attempt" as const };

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected a catalogue climb.");
  return value;
}

it("uses a verified direct listing parent for cached children without overriding conflicting IDs", async () => {
  const parent = makeArea("kaya", "1720", "Berkeley");
  const children = ["14466", "46806"].map((id) =>
    makeArea("kaya", id, "Cragmont Park", ["United States", "Berkeley"], {
      latitude: 37.8922,
      longitude: -122.2642,
    }),
  );
  const catalogue = new ClimbingCatalogue({
    adapters: [
      makeAdapter("kaya", {
        searchAreas: async () => ({ areas: [parent], complete: true }),
        getAreaRoutes: async () => ({
          searchArea: {
            externalId: parent.externalId,
            name: parent.name,
            scope: "area",
            coordinates: null,
          },
          candidates: [],
          complete: true,
          childAreas: { areas: children, complete: true },
        }),
      }),
    ],
  });
  const selected = required((await catalogue.searchAreas(parent.name)).areas[0]);
  const read = async () => (await catalogue.getAreaRoutes(selected)).childAreas;
  expect((await read()).map((row) => row.sources.map((member) => member.area.externalId))).toEqual([
    ["14466", "46806"],
  ]);
  required(children[0]).parentExternalId = "999";
  const conflicting = await read();
  expect(conflicting).toHaveLength(2);
  expect(conflicting[0]?.area.parentExternalId).toBe("999");
  required(children[1]).parentExternalId = "999";
  expect(await read()).toHaveLength(2);
});

it("blocks the whole native ID when one adapter contradicts the verified parent", async () => {
  const parent = makeArea("kaya", "123", "Granite Valley");
  const child = (id: string, parentExternalId: string) => ({
    ...makeArea("kaya", id, "Granite Gardens", [parent.name], { latitude: 40, longitude: -121 }),
    parentExternalId,
  });
  const adapter = (adapterId: string, parentId: string) =>
    makeAdapter("kaya", {
      adapterId,
      searchAreas: async () => ({ areas: [parent], complete: true }),
      getAreaRoutes: async () => ({
        searchArea: {
          externalId: parent.externalId,
          name: parent.name,
          scope: "area",
          coordinates: null,
        },
        candidates: [],
        complete: true,
        childAreas: { areas: [child("401", parentId), child("402", "123")], complete: true },
      }),
    });
  async function groups(adapters: ClimbingCatalogueAdapter[]) {
    const catalogue = new ClimbingCatalogue({ adapters });
    const selected = required((await catalogue.searchAreas(parent.name)).areas[0]);
    const { childAreas } = await catalogue.getAreaRoutes(selected);
    return childAreas.map((row) => row.sources.map((member) => member.area.externalId).sort());
  }
  const first = adapter("first", "123");
  const other = adapter("other", "999");
  expect(await groups([first, adapter("second", "123")])).toEqual([["401", "401", "402", "402"]]);
  for (const adapters of [
    [first, other],
    [other, first],
  ]) {
    expect(await groups(adapters)).toEqual([
      ["401", "401"],
      ["402", "402"],
    ]);
  }

  const listed = {
    ...makeArea("mountain-project", "11", "East Ridge", [parent.name]),
    childAreasCount: 3,
  };
  const project = makeAdapter("mountain-project", {
    searchAreas: async (name) => ({
      areas:
        name === parent.name
          ? [makeArea("mountain-project", "10", parent.name)]
          : [
              makeArea("mountain-project", "12", "Granite Gardens", [parent.name, listed.name], {
                latitude: 40,
                longitude: -121,
              }),
            ],
      complete: true,
    }),
    getAreaRoutes: async () => ({
      searchArea: { externalId: "10", name: parent.name, scope: "area", coordinates: null },
      candidates: [],
      complete: true,
      childAreas: { areas: [listed], complete: true },
    }),
  });
  const catalogue = new ClimbingCatalogue({ adapters: [first, other, project] });
  const { areas } = await catalogue.searchAreas(parent.name);
  const selected = { ...required(areas[0]), sources: areas.flatMap((row) => row.sources) };
  const result = await catalogue.getAreaRoutes(selected, { includeChildPaths: true });
  expect(result.childAreas.map((row) => [row.area.externalId, row.nestedPath])).toEqual([
    ["401", undefined],
    ["402", ["East Ridge"]],
    ["11", undefined],
  ]);
});

it("rejects direct children from a response without a search area", async () => {
  const parent = makeArea("kaya", "123", "Granite Valley");
  const catalogue = new ClimbingCatalogue({
    adapters: [
      makeAdapter("kaya", {
        searchAreas: async () => ({ areas: [parent], complete: true }),
        getAreaRoutes: async () => ({
          candidates: [],
          complete: true,
          childAreas: {
            areas: [makeArea("kaya", "401", "Granite Gardens", [parent.name])],
            complete: true,
          },
        }),
      }),
    ],
  });
  const selected = required((await catalogue.searchAreas(parent.name)).areas[0]);
  const result = await catalogue.getAreaRoutes(selected);
  expect(result.childAreas).toEqual([]);
  expect(result.issues).toMatchObject([{ providerId: "kaya", status: "failed" }]);
});

describe("catalogue tick reference safety", () => {
  it.each([
    ["The Yodel King", false],
    ["Old Route", false],
    ["Old Route", true],
  ] as const)(
    "blocks a real Mountain Project boulder hit with title %s (reversed=%s) through a conflicting reference",
    async (title, reverse) => {
      const primary = candidate(
        "openbeta",
        openBetaId,
        [{ providerId: "mountain-project", externalId: mountainProjectId }],
        { name: "The Yodel King" },
      );
      const post = vi.fn(async () => "saved");
      server.use(
        http.post(searchUrl, () =>
          Response.json({
            total: { relation: "eq", value: 1 },
            hits: [
              {
                _source: {
                  id: `routes.${mountainProjectId}`,
                  type: "Route",
                  title,
                  url: `${hosts["mountain-project"]}/route/${mountainProjectId}`,
                  breadcrumbs: "California > Goat Rock",
                  location: [-122.1079, 37.2282],
                  tags: ["Boulder"],
                  difficulty: { string: "V4" },
                },
              },
            ],
          }),
        ),
      );
      const mountainProject = new MountainProjectCatalogueAdapter();
      const openBeta = source("openbeta", [primary]);
      const catalogue = new ClimbingCatalogue({
        adapters: reverse ? [mountainProject, openBeta] : [openBeta, mountainProject],
        logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
      });
      const result = await catalogue.searchClimbs("The Yodel King");
      const selected = required(result.climbs.find((item) => item.climb.providerId === "openbeta"));
      expect(selected.verifiedIds["mountain-project"]).toBeUndefined();
      await catalogue.postTick(selected, tick);
      expect(post).not.toHaveBeenCalled();
    },
  );

  it.each([
    { kind: "boulder" as const },
    { setting: "indoor" as const },
    { name: "Different Route" },
    {
      locations: [
        { name: "Other Wall", externalId: "43", scope: "area" as const, coordinates: null },
      ],
    },
    { references: [{ providerId: "kaya" as const, externalId: "13" }] },
  ])("does not forward an absent target from a disputed source %j", async (change) => {
    const primary = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: mountainProjectId },
    ]);
    const post = vi.fn(async () => "saved");
    const catalogue = new ClimbingCatalogue({
      adapters: [source("openbeta", [primary, { ...primary, ...change }])],
      logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
    });
    const result = await catalogue.searchClimbs("Test Route");
    const selected = required(result.climbs[0]);
    expect(selected.verifiedIds).toEqual({ openbeta: openBetaId });
    await catalogue.postTick(selected, tick);
    expect(post).not.toHaveBeenCalled();
  });
  it("withholds unchecked destination IDs when the destination lookup failed", async () => {
    server.use(http.post(searchUrl, () => new Response(null, { status: 503 })));
    const primary = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: mountainProjectId },
    ]);
    const post = vi.fn(async () => "saved");
    const catalogue = new ClimbingCatalogue({
      adapters: [source("openbeta", [primary]), new MountainProjectCatalogueAdapter()],
      logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
    });
    const result = await catalogue.searchClimbs(primary.name ?? "Route");
    await catalogue.postTick(required(result.climbs[0]), tick);
    expect(post).not.toHaveBeenCalled();
  });
  it("posts once when the real Mountain Project adapter does not return the referenced ID", async () => {
    const primary = candidate(
      "openbeta",
      openBetaId,
      [{ providerId: "mountain-project", externalId: mountainProjectId }],
      { name: "The Yodel King" },
    );
    const post = vi.fn(async () => "saved");
    server.use(
      http.post(searchUrl, () =>
        Response.json({
          total: { relation: "eq", value: 1 },
          hits: [
            {
              _source: {
                id: "routes.99",
                type: "Route",
                title: "The Yodel King",
                url: `${hosts["mountain-project"]}/route/99`,
                breadcrumbs: "California > Goat Rock",
                location: [-122.1079, 37.2282],
                tags: ["Sport"],
                difficulty: { string: "5.9" },
              },
            },
          ],
        }),
      ),
    );
    const mountainProject = new MountainProjectCatalogueAdapter();
    const catalogue = new ClimbingCatalogue({
      adapters: [source("openbeta", [primary]), mountainProject],
      logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
    });
    const result = await catalogue.searchClimbs("The Yodel King");
    const selected = required(result.climbs.find((item) => item.climb.providerId === "openbeta"));
    expect(selected.verifiedIds["mountain-project"]).toBe(mountainProjectId);
    await catalogue.postTick(selected, tick);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each(["openbeta", "mountain-project"] as const)(
    "blocks an absent explicit target when reverse evidence conflicts (%s adapter first)",
    async (firstProvider) => {
      const primary = candidate("openbeta", openBetaId, [
        { providerId: "mountain-project", externalId: mountainProjectId },
      ]);
      const reverse = candidate("mountain-project", "17", [
        { providerId: "openbeta", externalId: openBetaId },
      ]);
      const post = vi.fn(async () => "saved");
      const providers = {
        openbeta: source("openbeta", [primary]),
        "mountain-project": source("mountain-project", [reverse]),
      };
      const catalogue = new ClimbingCatalogue({
        adapters:
          firstProvider === "openbeta"
            ? [providers.openbeta, providers["mountain-project"]]
            : [providers["mountain-project"], providers.openbeta],
        logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
      });
      const result = await catalogue.searchClimbs(primary.name);
      const selected = result.climbs.find((item) => item.climb.providerId === "openbeta");
      await catalogue.postTick(required(selected), tick);
      expect(post).not.toHaveBeenCalled();
    },
  );

  it("blocks an explicitly referenced target returned but hidden by name and kind matching", async () => {
    const primary = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: mountainProjectId },
    ]);
    const conflictingTarget = candidate("mountain-project", mountainProjectId, undefined, {
      name: "Heliotrope Chimney",
      kind: "boulder",
    });
    const post = vi.fn(async () => "saved");
    const catalogue = new ClimbingCatalogue({
      adapters: [source("openbeta", [primary]), source("mountain-project", [conflictingTarget])],
      logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
    });
    const result = await catalogue.searchClimbs(primary.name);
    expect(result.climbs).toHaveLength(1);
    expect(result.climbs[0]?.sources.map((item) => item.climb.externalId)).toEqual([openBetaId]);
    expect(result.climbs[0]?.verifiedIds["mountain-project"]).toBeUndefined();
    await catalogue.postTick(required(result.climbs[0]), tick);
    expect(post).not.toHaveBeenCalled();
  });

  it("blocks a returned reference target when another returned provider ID points back", async () => {
    const primary = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: mountainProjectId },
    ]);
    const target = candidate("mountain-project", mountainProjectId);
    const reverse = candidate(
      "mountain-project",
      "17",
      [{ providerId: "openbeta", externalId: openBetaId }],
      { name: "Heliotrope Chimney" },
    );
    const post = vi.fn(async () => "saved");
    const catalogue = new ClimbingCatalogue({
      adapters: [source("openbeta", [primary]), source("mountain-project", [target, reverse])],
      logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
    });
    const result = await catalogue.searchClimbs(primary.name);
    const selected = result.climbs.find((item) => item.climb.providerId === "openbeta");
    expect(required(selected).verifiedIds["mountain-project"]).toBeUndefined();
    await catalogue.postTick(required(selected), tick);
    expect(post).not.toHaveBeenCalled();
  });

  it("blocks a returned target claimed by a filtered second climb", async () => {
    const primary = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: mountainProjectId },
    ]);
    const otherOpenBeta = candidate(
      "openbeta",
      "00000000-0000-4000-8000-000000000022",
      [{ providerId: "mountain-project", externalId: mountainProjectId }],
      { name: "Heliotrope Chimney" },
    );
    const target = candidate("mountain-project", mountainProjectId);
    const post = vi.fn(async () => "saved");
    const catalogue = new ClimbingCatalogue({
      adapters: [
        source("openbeta", [primary, otherOpenBeta]),
        source("mountain-project", [target]),
      ],
      logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
    });
    const result = await catalogue.searchClimbs(primary.name);
    const selected = result.climbs.find((item) => item.climb.providerId === "openbeta");
    expect(required(selected).verifiedIds["mountain-project"]).toBeUndefined();
    await catalogue.postTick(required(selected), tick);
    expect(post).not.toHaveBeenCalled();
  });

  it("blocks duplicate native rows that declare different returned destinations", async () => {
    const primary = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: mountainProjectId },
    ]);
    const duplicate = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: "12" },
    ]);
    const target = candidate("mountain-project", mountainProjectId);
    const otherTarget = candidate("mountain-project", "12");
    const post = vi.fn(async () => "saved");
    const catalogue = new ClimbingCatalogue({
      adapters: [
        source("openbeta", [primary, duplicate]),
        source("mountain-project", [target, otherTarget]),
      ],
      logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
    });
    const result = await catalogue.searchClimbs(primary.name);
    const selected = result.climbs.find((item) => item.climb.providerId === "openbeta");
    expect(required(selected).verifiedIds["mountain-project"]).toBeUndefined();
    await catalogue.postTick(required(selected), tick);
    expect(post).not.toHaveBeenCalled();
  });

  it("keeps a unique absent reference eligible and marks no-session Mountain Project manual", async () => {
    const primary = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: mountainProjectId },
    ]);
    const catalogue = new ClimbingCatalogue({
      adapters: [source("openbeta", [primary])],
      logbooks: [new MountainProjectTicks()],
    });
    const result = await catalogue.searchClimbs(primary.name);
    const selected = required(result.climbs[0]);
    expect(selected.verifiedIds["mountain-project"]).toBe(mountainProjectId);
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    try {
      await expect(catalogue.postTick(selected, tick)).resolves.toMatchObject({
        complete: false,
        outcomes: [{ providerId: "mountain-project", status: "skipped" }],
      });
      expect(request).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("posts once to a unique absent explicit destination", async () => {
    const primary = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: mountainProjectId },
    ]);
    const post = vi.fn(async () => "saved");
    const catalogue = new ClimbingCatalogue({
      adapters: [source("openbeta", [primary])],
      logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
    });
    const result = await catalogue.searchClimbs(primary.name);
    await expect(catalogue.postTick(required(result.climbs[0]), tick)).resolves.toMatchObject({
      complete: true,
      outcomes: [{ status: "posted", savedId: "saved" }],
    });
    expect(post).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith({
      climbId: mountainProjectId,
      name: primary.name,
      ...tick,
    });
  });
});

describe("catalogue state-root grouping", () => {
  it("groups unlocated state roots in named search but retains an unmarked local", async () => {
    const kayaState = {
      ...makeArea("kaya", "6503", "California", ["United States"]),
      regionKind: "us-state" as const,
    };
    const mountainProjectState = {
      ...makeArea("mountain-project", "105708959", "California"),
      regionKind: "us-state" as const,
    };
    const unmarkedLocal = makeArea("openbeta", openBetaId, "California");
    const result = await new ClimbingCatalogue({
      adapters: [
        makeAdapter("kaya", { searchAreas: async () => ({ areas: [kayaState], complete: true }) }),
        makeAdapter("mountain-project", {
          searchAreas: async () => ({ areas: [mountainProjectState], complete: true }),
        }),
        makeAdapter("openbeta", {
          searchAreas: async () => ({ areas: [unmarkedLocal], complete: true }),
        }),
      ],
    }).searchAreas("California");

    expect(result.areas).toHaveLength(2);
    expect(
      result.areas
        .find((entry) => entry.sources.length === 2)
        ?.sources.map((source) => source.attribution.providerId),
    ).toEqual(["kaya", "mountain-project"]);
    expect(
      result.areas.find((entry) => entry.attribution.providerId === "openbeta")?.area.name,
    ).toBe("California");
  });

  it("groups evidenced state roots across distant pins, keeping local and Welsh names separate", async () => {
    const stateArea = {
      ...makeArea("kaya", "6503", "California", ["United States"], {
        latitude: 36.7,
        longitude: -119.4,
      }),
      regionKind: "us-state" as const,
    };
    const otherStateArea = {
      ...makeArea("mountain-project", "105708959", "California", [], {
        latitude: 38.5,
        longitude: -121.5,
      }),
      regionKind: "us-state" as const,
    };
    const welshArea = makeArea("openbeta", "california-wales", "California", ["Wales"], {
      latitude: 52.1,
      longitude: -3.8,
    });
    const unverifiedLocal = makeArea("eight-a", "100", "California", ["United States"], {
      latitude: 38.5,
      longitude: -121.5,
    });
    const result = await new ClimbingCatalogue({
      adapters: [
        makeAdapter("kaya", { searchAreas: async () => ({ areas: [stateArea], complete: true }) }),
        makeAdapter("mountain-project", {
          searchAreas: async () => ({ areas: [otherStateArea], complete: true }),
        }),
        makeAdapter("openbeta", {
          searchAreas: async () => ({ areas: [welshArea], complete: true }),
        }),
        makeAdapter("eight-a", {
          searchAreas: async () => ({ areas: [unverifiedLocal], complete: true }),
        }),
      ],
    }).searchAreas("California");
    expect(result.areas).toHaveLength(3);
    expect(result.areas.find((entry) => entry.area.regionKind)?.sources).toHaveLength(2);
  });

  it("does not apply state-root grouping to nearby discovery", async () => {
    const kayaState = {
      ...makeArea("kaya", "6503", "California", ["United States"], {
        latitude: 36.7,
        longitude: -119.4,
      }),
      regionKind: "us-state" as const,
    };
    const mountainProjectState = {
      ...makeArea("mountain-project", "105708959", "California", ["United States"], {
        latitude: 38.5,
        longitude: -121.5,
      }),
      regionKind: "us-state" as const,
    };
    const result = await new ClimbingCatalogue({
      adapters: [
        makeAdapter("kaya", { searchNearby: async () => ({ areas: [kayaState], complete: true }) }),
        makeAdapter("mountain-project", {
          searchNearby: async () => ({ areas: [mountainProjectState], complete: true }),
        }),
      ],
    }).searchNearby(37, -120, 50_000);
    expect(result.areas).toHaveLength(2);
  });

  it("blocks cross-provider state grouping when duplicate KAYA IDs conflict", async () => {
    const kayaSouth = {
      ...makeArea("kaya", "6503", "California", ["United States"], {
        latitude: 36.7,
        longitude: -119.4,
      }),
      regionKind: "us-state" as const,
    };
    const kayaNorth = {
      ...makeArea("kaya", "6503", "California", ["United States"], {
        latitude: 38.5,
        longitude: -121.5,
      }),
      regionKind: "us-state" as const,
    };
    const mountainProjectState = {
      ...makeArea("mountain-project", "105708959", "California", ["United States"], {
        latitude: 38.5,
        longitude: -121.5,
      }),
      regionKind: "us-state" as const,
    };
    const result = await new ClimbingCatalogue({
      adapters: [
        makeAdapter("kaya", {
          adapterId: "kaya-one",
          searchAreas: async () => ({ areas: [kayaSouth], complete: true }),
        }),
        makeAdapter("kaya", {
          adapterId: "kaya-two",
          searchAreas: async () => ({ areas: [kayaNorth], complete: true }),
        }),
        makeAdapter("mountain-project", {
          searchAreas: async () => ({ areas: [mountainProjectState], complete: true }),
        }),
      ],
    }).searchAreas("California");
    expect(result.areas).toHaveLength(2);
    expect(
      result.areas.find((entry) => entry.attribution.providerId === "mountain-project")?.sources,
    ).toHaveLength(1);
  });
});
