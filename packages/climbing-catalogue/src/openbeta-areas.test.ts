import { describe, expect, it, vi } from "vitest";
import type { CatalogueLocation, CatalogueSeed } from "./contracts.ts";
import { goatRockArea, goatRockDiscovery } from "./fixtures/openbeta.ts";
import {
  areaId,
  client,
  climb,
  id,
  lookup,
  page,
  seed,
  testAdapter,
} from "./fixtures/openbeta-helpers.ts";
import { OpenBetaCatalogueAdapter, OpenBetaTicks } from "./openbeta.ts";
import { ClimbingCatalogueSearch } from "./search.ts";
import type { ClimbTick } from "./ticks.ts";

describe("OpenBeta bounded local-area discovery", () => {
  const localArea: CatalogueLocation = {
    externalId: "105734054",
    name: "Goat Rock",
    scope: "area",
    coordinates: { latitude: 37.2282, longitude: -122.1079 },
  };
  const localSeed: CatalogueSeed = {
    ...seed,
    providerId: "mountain-project",
    externalId: "105736399",
    name: "Cheddar Corner",
    kind: "route",
    setting: "outdoor",
    locations: [
      {
        externalId: "105734054",
        name: "Goat Rock",
        scope: "area",
        coordinates: { latitude: 37.2282, longitude: -122.1079 },
      },
    ],
  };
  const summary = (area: { climbs: unknown } & Record<string, unknown> = goatRockArea) => {
    const { climbs: _, ...facts } = area;
    return { data: { area: facts } };
  };
  const nearby = (areas: unknown[] = goatRockDiscovery) => ({ data: { cragsWithin: areas } });

  it("keeps a real name result when a recorded non-leaf area cannot select its nearby leaf area", async () => {
    const leafArea = {
      uuid: areaId,
      area_name: "Northeast Face",
      metadata: { lat: 37.89, lng: -122.26, leaf: true },
    };
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "typesense-01.openbeta.io" && url.searchParams.get("q") === seed.name)
        return Response.json(page());
      const body = JSON.parse(String(init?.body));
      if (body.query.includes("cragsWithin")) return Response.json(nearby([leafArea]));
      if (body.query.includes("CatalogueClimb") && body.variables.uuid === id)
        return Response.json({ data: { climb: climb() } });
      throw new Error("Unexpected OpenBeta request");
    });
    const adapter = testAdapter(fetchFn);
    const unlocated = await adapter.search(seed);
    const located = await adapter.search({
      ...seed,
      locations: [
        {
          externalId: null,
          name: "Cragmont Park",
          scope: "area",
          coordinates: { latitude: 37.89, longitude: -122.26 },
        },
      ],
    });
    expect(unlocated.candidates.map((candidate) => candidate.name)).toEqual(["Cragmont Crack"]);
    expect(unlocated.complete).toBe(true);
    expect(located.candidates).toEqual(unlocated.candidates);
    expect(located.complete).toBe(false);
    expect(located.searchArea).toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(5);
  });

  it("preserves complete empty coverage of a matched leaf area", async () => {
    const area = { ...goatRockArea, totalClimbs: 0, climbs: [] };
    const fetchFn = client([nearby(), summary(area), { data: { area } }]);
    expect(await testAdapter(fetchFn).search(localSeed)).toMatchObject({
      candidates: [],
      complete: true,
      searchArea: { externalId: goatRockArea.uuid },
    });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("supplements 200 unrelated local climbs with a name result from a later area", async () => {
    const first = {
      ...goatRockArea,
      totalClimbs: 200,
      climbs: Array.from({ length: 200 }, (_, index) => ({
        ...climb(),
        uuid: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        name: "Unrelated summit",
      })),
    };
    const later = { ...goatRockArea, uuid: areaId, totalClimbs: 1, climbs: [] };
    const fetchFn = client([
      nearby([first, later]),
      summary(first),
      { data: { area: first } },
      page(1, 1, [{ document: { climbUUID: id, climbName: "Cheddar Corner" } }]),
      { data: { climb: climb({ name: "Cheddar Corner" }) } },
    ]);
    const result = await testAdapter(fetchFn).search({
      ...localSeed,
      providerId: "kaya",
    });
    expect(result.candidates).toHaveLength(201);
    expect(result.candidates.find((candidate) => candidate.externalId === id)).toMatchObject({
      name: "Cheddar Corner",
    });
    expect(
      result.candidates.filter((candidate) => candidate.name === "Unrelated summit"),
    ).toHaveLength(200);
    expect(result.complete).toBe(false);
    expect(result.searchArea).toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(5);
    expect(new URL(String(fetchFn.mock.calls[3]?.[0])).searchParams.get("q")).toBe(
      "Cheddar Corner",
    );
  });

  it("retains partial local facts and deduplicates name hits within the shared alias budget", async () => {
    const extraId = "00000000-0000-4000-8000-000000000999";
    const area = {
      ...goatRockArea,
      totalClimbs: 2,
      climbs: [climb({ name: "Cheddar Corner", metadata: { mp_id: "105736399" } })],
    };
    const fetchFn = client([
      nearby(),
      summary(area),
      { data: { area } },
      page(1, 1, [{ document: { climbUUID: id, climbName: "Cheddar Corner" } }]),
      page(2, 1, [
        { document: { climbUUID: id, climbName: "Up" } },
        { document: { climbUUID: extraId, climbName: "Up" } },
      ]),
      page(0, 1, []),
      { data: { climb: climb({ uuid: extraId, name: "Up" }) } },
    ]);
    const result = await testAdapter(fetchFn).search({
      ...localSeed,
      aliases: ["Up", "Down", "Left start"],
    });
    expect(result.candidates.map((candidate) => candidate.externalId)).toEqual([id, extraId]);
    expect(result.candidates[0]).toMatchObject({
      name: "Cheddar Corner",
      grade: "5.6",
      references: [{ providerId: "mountain-project", externalId: "105736399" }],
      locations: expect.arrayContaining([
        expect.objectContaining({ ...localArea, externalId: goatRockArea.uuid }),
      ]),
    });
    expect(result.complete).toBe(false);
    expect(result.searchArea).toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(7);
    expect(
      fetchFn.mock.calls.slice(3, 6).map(([input]) => {
        const url = new URL(String(input));
        return [
          url.searchParams.get("q"),
          url.searchParams.get("page"),
          url.searchParams.get("per_page"),
        ];
      }),
    ).toEqual([
      ["Cheddar Corner", "1", "20"],
      ["Up", "1", "20"],
      ["Down", "1", "20"],
    ]);
    expect(JSON.parse(String(fetchFn.mock.calls[6]?.[1]?.body)).variables).toEqual({
      uuid: extraId,
    });
  });

  it.each([
    { response: () => new Response("", { status: 503 }), error: /HTTP 503/ },
    { response: () => Response.json({}), error: /search response is invalid/ },
  ])(
    "surfaces supplemental name search errors despite partial local facts: $error",
    async ({ response, error }) => {
      const area = { ...goatRockArea, totalClimbs: 2, climbs: [goatRockArea.climbs[0]] };
      const fetchFn = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(nearby()))
        .mockResolvedValueOnce(Response.json(summary(area)))
        .mockResolvedValueOnce(Response.json({ data: { area } }))
        .mockResolvedValueOnce(response());
      await expect(testAdapter(fetchFn).search(localSeed)).rejects.toThrow(error);
      expect(fetchFn).toHaveBeenCalledTimes(4);
    },
  );

  it.each([
    { response: () => new Response("", { status: 503 }), error: /HTTP 503/ },
    {
      response: () => Response.json({ data: { cragsWithin: null } }),
      error: /discovery is invalid/,
    },
  ])(
    "surfaces local discovery errors without continuing name discovery: $error",
    async ({ response, error }) => {
      const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => response());
      await expect(testAdapter(fetchFn).search(localSeed)).rejects.toThrow(error);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    },
  );

  it("finds Corner Route independently of Cheddar Corner and retains hydrated MP references", async () => {
    const fetchFn = client([nearby(), summary(), { data: { area: goatRockArea } }]);
    const result = await testAdapter(fetchFn).search(localSeed);
    expect(result.complete).toBe(true);
    expect(result.candidates).toHaveLength(12);
    expect(result.searchArea).toEqual({
      externalId: "0045f7bf-6b6c-5d8a-bc9a-30f9168aea37",
      name: "Goat Rock",
      scope: "area",
      coordinates: { latitude: 37.2282, longitude: -122.1079 },
    });
    expect(result.candidates.find((candidate) => candidate.name === "Corner Route")).toMatchObject({
      externalId: "f3a2b199-c2d3-59b8-8f12-dd7ce734e88b",
      references: [{ providerId: "mountain-project", externalId: "105736399" }],
      setting: null,
      locations: expect.arrayContaining([
        expect.objectContaining({
          externalId: goatRockArea.uuid,
          name: "Goat Rock",
          scope: "area",
          coordinates: { latitude: 37.2282, longitude: -122.1079 },
        }),
      ]),
    });
    const requests = fetchFn.mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
    expect(requests[0].query).toContain("cragsWithin");
    expect(requests[0].variables.zoom).toBe(15);
    expect(requests[0].variables.bbox[0]).toBeCloseTo(-122.10903, 5);
    expect(requests[0].variables.bbox[1]).toBeCloseTo(37.2273, 5);
    expect(requests[0].variables.bbox[2]).toBeCloseTo(-122.10677, 5);
    expect(requests[0].variables.bbox[3]).toBeCloseTo(37.2291, 5);
    expect(requests[1].query).not.toContain("climbs {");
    expect(requests[2].variables).toEqual({ uuid: goatRockArea.uuid });
  });

  it("selects an owned area reference despite an area rename", async () => {
    const result = await testAdapter(
      client([nearby(), summary(), { data: { area: goatRockArea } }]),
    ).search({
      ...localSeed,
      locations: [{ ...localArea, name: "Old Goat Rock name" }],
    });
    expect(result.candidates).toHaveLength(12);
    expect(result.complete).toBe(true);
  });

  it("uses normalized area names and distance when area IDs belong to another provider", async () => {
    const result = await testAdapter(
      client([nearby(), summary(), { data: { area: goatRockArea } }]),
    ).search({
      ...localSeed,
      providerId: "kaya",
      locations: [{ ...localArea, externalId: "46774", name: "GOAT   ROCK" }],
    });
    expect(result.complete).toBe(true);
    expect(result.candidates).toHaveLength(12);
  });

  it("does not treat a same-name area with a different owned reference as matched", async () => {
    const fetchFn = client([nearby(), page(0, 1, [])]);
    expect(
      await testAdapter(fetchFn).search({
        ...localSeed,
        locations: [{ ...localArea, externalId: "999" }],
      }),
    ).toMatchObject({ candidates: [], complete: false, coverage: "unverified" });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it.each([
    { ...goatRockArea, uuid: areaId },
    { ...goatRockArea, metadata: { ...goatRockArea.metadata, mp_id: "999" } },
  ])("rejects mismatched hydrated area identity", async (area) => {
    await expect(testAdapter(client([nearby(), summary(area)])).search(localSeed)).rejects.toThrow(
      /area.*identity/i,
    );
  });

  it("preserves incompatible kinds on repeated local UUIDs", async () => {
    const route = goatRockArea.climbs.at(-1);
    if (!route) throw new Error("Missing fixture");
    const other = { ...route, type: { bouldering: true } };
    for (const climbs of [
      [route, other],
      [other, route],
    ]) {
      const area = { ...goatRockArea, climbs };
      const fetchFn = client([nearby(), summary(), { data: { area } }, page(0, 1, [])]);
      const [result] = await new ClimbingCatalogueSearch([testAdapter(fetchFn)]).search(localSeed);
      expect(result?.matches.map((match) => match.confidence)).toEqual(["possible"]);
    }
  });
  it("deduplicates repeated discovery areas and climbs without claiming partial counts complete", async () => {
    const area = { ...goatRockArea, climbs: [goatRockArea.climbs[0], goatRockArea.climbs[0]] };
    const fetchFn = client([
      nearby([goatRockArea, goatRockArea]),
      summary(),
      { data: { area } },
      page(0, 1, []),
    ]);
    const result = await testAdapter(fetchFn).search(localSeed);
    expect(result).toMatchObject({
      complete: false,
      coverage: "truncated",
      candidates: [{ externalId: "0e68c732-da31-510e-8986-948d65689d45" }],
    });
    expect(result.searchArea).toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it("skips full climb hydration when metadata exceeds the 200-climb budget", async () => {
    const fetchFn = client([
      nearby(),
      summary({ ...goatRockArea, totalClimbs: 201 }),
      page(0, 1, []),
    ]);
    expect(await testAdapter(fetchFn).search(localSeed)).toMatchObject({
      candidates: [],
      complete: false,
      coverage: "truncated",
    });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("bounds local hydration to three areas and name discovery to three pages across aliases", async () => {
    const areas = [goatRockArea.uuid, areaId, id, "00000000-0000-4000-8000-000000000001"].map(
      (uuid) => ({
        ...goatRockArea,
        uuid,
        pathTokens: ["Goat Rock"],
        ancestors: [uuid],
        climbs: [],
        totalClimbs: 0,
      }),
    );
    const fetchFn = client([
      nearby(areas),
      ...areas.slice(0, 3).flatMap((area) => [summary(area), { data: { area } }]),
      ...Array.from({ length: 3 }, () => page(0, 1, [])),
    ]);
    const result = await testAdapter(fetchFn).search({
      ...localSeed,
      providerId: "kaya",
      aliases: ["Up", "Down", "Left start"],
    });
    expect(result).toMatchObject({ candidates: [], complete: false, coverage: "truncated" });
    expect(fetchFn).toHaveBeenCalledTimes(10);
    expect(
      fetchFn.mock.calls.slice(7).map(([input]) => new URL(String(input)).searchParams.get("q")),
    ).toEqual(["Cheddar Corner", "Up", "Down"]);
  });

  it("keeps name discovery available when the nearest recorded area has unknown coordinates", async () => {
    const fetchFn = client([page(0, 1, [])]);
    expect(
      await testAdapter(fetchFn).search({
        ...localSeed,
        locations: [{ ...localArea, coordinates: null }],
      }),
    ).toEqual({ candidates: [], complete: true, coverage: "confirmed" });
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain("typesense");
  });

  it.each([37.22909, 37.22911, null])(
    "uses the shared 100 metre distance policy for unreferenced area point %s",
    async (lat) => {
      const area = { ...goatRockArea, metadata: { ...goatRockArea.metadata, lat } };
      const fetchFn = client([
        nearby([area]),
        ...(lat === 37.22909 ? [summary(area), { data: { area } }] : []),
        ...(lat === 37.22909 ? [] : [page(0, 1, [])]),
      ]);
      const result = await testAdapter(fetchFn).search({
        ...localSeed,
        providerId: "kaya",
      });
      expect(result.complete).toBe(lat === 37.22909);
      expect(result.candidates).toHaveLength(lat === 37.22909 ? 12 : 0);
    },
  );

  it("uses the remaining shared climb budget before hydrating another matching area", async () => {
    const areas = [goatRockArea.uuid, areaId, id].map((uuid) => ({
      ...goatRockArea,
      uuid,
      pathTokens: ["Goat Rock"],
      ancestors: [uuid],
      totalClimbs: 80,
      climbs: Array.from({ length: 80 }, (_, i) => ({
        ...climb(),
        uuid: `00000000-0000-4000-8000-${String((uuid === id ? 160 : uuid === areaId ? 80 : 0) + i).padStart(12, "0")}`,
      })),
    }));
    const fetchFn = client([
      nearby(areas),
      ...areas.slice(0, 2).flatMap((area) => [summary(area), { data: { area } }]),
      ...areas.slice(2).map((area) => summary(area)),
      page(0, 1, []),
    ]);
    const result = await testAdapter(fetchFn).search({
      ...localSeed,
      providerId: "kaya",
    });
    expect(result.complete).toBe(false);
    expect(result.candidates).toHaveLength(160);
    expect(fetchFn).toHaveBeenCalledTimes(7);
  });

  it("counts hydrated facts against the budget even when areas repeat the same climb IDs", async () => {
    const climbs = Array.from({ length: 80 }, (_, i) => ({
      ...climb(),
      uuid: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    }));
    const areas = [goatRockArea.uuid, areaId, id].map((uuid) => ({
      ...goatRockArea,
      uuid,
      pathTokens: ["Goat Rock"],
      ancestors: [uuid],
      totalClimbs: 80,
      climbs,
    }));
    const fetchFn = client([
      nearby(areas),
      ...areas.slice(0, 2).flatMap((area) => [summary(area), { data: { area } }]),
      ...areas.slice(2).map((area) => summary(area)),
      page(0, 1, []),
    ]);
    const result = await testAdapter(fetchFn).search({
      ...localSeed,
      providerId: "kaya",
    });
    expect(result.complete).toBe(false);
    expect(result.candidates).toHaveLength(80);
    expect(fetchFn).toHaveBeenCalledTimes(7);
  });
  it("bounds duplicate-heavy full responses even when the unique count equals advertised metadata", async () => {
    const area = {
      ...goatRockArea,
      totalClimbs: 1,
      climbs: Array.from({ length: 201 }, (_, i) => ({
        ...climb(),
        name: i === 200 ? "Unprocessed overflow" : "First retained fact",
      })),
    };
    const fetchFn = client([nearby(), summary(area), { data: { area } }, page(0, 1, [])]);
    const result = await testAdapter(fetchFn).search(localSeed);
    expect(result.complete).toBe(false);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.name).toBe("First retained fact");
  });
  it("stops further area hydration when an unpaginated full response exhausts the fact budget", async () => {
    const areas = [goatRockArea.uuid, areaId].map((uuid) => ({
      ...goatRockArea,
      uuid,
      pathTokens: ["Goat Rock"],
      ancestors: [uuid],
      totalClimbs: 1,
      climbs: Array.from({ length: 201 }, () => climb()),
    }));
    const fetchFn = client([
      nearby(areas),
      summary(areas[0]),
      { data: { area: areas[0] } },
      page(0, 1, []),
    ]);
    const result = await testAdapter(fetchFn).search({
      ...localSeed,
      providerId: "kaya",
    });
    expect(result.complete).toBe(false);
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });
});

it.each(["Great Roof, The", "The Great Roofs", "The Great Roof extension"])(
  "retains presentation and approximate discovery suggestion %s with qualifiers intact",
  async (name) => {
    const fetchFn = client([
      page(1, 1, [{ document: { climbUUID: id, climbName: name } }]),
      { data: { climb: climb({ name }) } },
    ]);
    const result = await testAdapter(fetchFn).search({
      ...seed,
      name: "The Great Roof",
    });
    expect(result.candidates[0]?.name).toBe(name);
  },
);

it("retains hydrated native-climb MP identity references", async () => {
  const result = await lookup({ metadata: { mp_id: "105736399" } });
  expect(result.candidates[0]?.references).toEqual([
    { providerId: "mountain-project", externalId: "105736399" },
  ]);
});

it("accepts an absent MP reference encoded as an empty string on climbs and parent areas", async () => {
  const result = await lookup({
    metadata: { mp_id: "" },
    parent: { ...climb().parent, metadata: { lat: 37.89, lng: -122.26, mp_id: "" } },
  });
  expect(result.candidates[0]).toMatchObject({
    externalId: id,
    locations: expect.arrayContaining([
      expect.objectContaining({
        externalId: areaId,
        context: expect.objectContaining({ url: `https://openbeta.io/area/${areaId}` }),
      }),
    ]),
  });
  expect(result.candidates[0]?.references).toBeUndefined();
});

it("rejects a malformed nonempty MP identity reference", async () => {
  await expect(lookup({ metadata: { mp_id: "not-a-provider-id" } })).rejects.toThrow(
    /unavailable or invalid/,
  );
});

it("hydrates parent prose and overlapping distributions only as area context", async () => {
  const fetchFn = client([
    { data: { climb: climb() } },
    {
      data: {
        area: {
          uuid: areaId,
          area_name: "Northeast Face",
          metadata: { lat: 37.89, lng: -122.26, leaf: true },
          ancestors: [areaId],
          pathTokens: ["Northeast Face"],
          totalClimbs: 7,
          content: { description: "<p>Sandstone slab.</p>", areaLocation: "Follow the path." },
          aggregate: {
            byGrade: [{ label: "5.6", count: 4 }],
            byDiscipline: { trad: { total: 4 }, tr: { total: 7 } },
            byGradeBand: { beginner: 7 },
          },
        },
      },
    },
  ]);
  const result = await new OpenBetaCatalogueAdapter(fetchFn).search({
    ...seed,
    providerId: "openbeta",
    externalId: id,
  });
  expect(result.candidates[0]?.locations.at(-1)?.context).toMatchObject({
    url: `https://openbeta.io/area/${areaId}`,
    sections: [
      {
        sourceKey: "content.description",
        label: "Description",
        text: "Sandstone slab.",
        inheritedFrom: null,
      },
      {
        sourceKey: "content.areaLocation",
        label: "Location",
        text: "Follow the path.",
        inheritedFrom: null,
      },
    ],
    statistics: expect.arrayContaining([
      { sourceKey: "totalClimbs", label: "Total climbs", value: 7 },
      { sourceKey: "aggregate.byDiscipline.trad", label: "Trad", value: 4 },
      { sourceKey: "aggregate.byDiscipline.tr", label: "Top rope", value: 7 },
    ]),
  });
  expect(result.candidates[0]?.tags).toHaveLength(2);
});

it("reuses two parent requests across discovered climbs and preserves their root ancestry", async () => {
  const parentId = "00000000-0000-4000-8000-000000000002";
  const rootId = "00000000-0000-4000-8000-000000000003";
  const second = "00000000-0000-4000-8000-000000000004";
  const fetchFn = client([
    page(
      2,
      1,
      [id, second].map((climbUUID) => ({ document: { climbUUID, climbName: seed.name } })),
    ),
    { data: { climb: climb() } },
    { data: { climb: climb({ uuid: second }) } },
    {
      data: {
        area: {
          uuid: areaId,
          area_name: "Northeast Face",
          metadata: {},
          totalClimbs: 7,
          pathTokens: ["California", "Cragmont Park", "Northeast Face"],
          ancestors: [rootId, parentId, areaId],
        },
      },
    },
    {
      data: {
        area: {
          uuid: parentId,
          area_name: "Cragmont Park",
          metadata: { lat: 37.9, lng: -122.2 },
          totalClimbs: 15,
          content: { description: "Park access." },
        },
      },
    },
  ]);
  const result = await new OpenBetaCatalogueAdapter(fetchFn).search(seed);
  expect(fetchFn).toHaveBeenCalledTimes(5);
  for (const candidate of result.candidates) {
    expect(
      candidate.locations
        .filter((location) => location.scope === "area")
        .map((location) => location.name),
    ).toEqual(["California", "Cragmont Park", "Northeast Face"]);
    expect(
      candidate.locations.find((location) => location.externalId === parentId)?.context?.sections[0]
        ?.text,
    ).toBe("Park access.");
    expect(candidate.locations[0]?.coordinates).toEqual({ latitude: 0, longitude: 0 });
  }
});

it.each([
  null,
  { uuid: id, area_name: "Wrong area", metadata: {}, totalClimbs: 1 },
  {
    uuid: areaId,
    area_name: "Wrong ancestry",
    metadata: {},
    totalClimbs: 1,
    ancestors: [id],
    pathTokens: ["Wrong"],
  },
])("rejects unavailable, mismatched, or malformed parent context", async (area) => {
  await expect(
    new OpenBetaCatalogueAdapter(client([{ data: { climb: climb() } }, { data: { area } }])).search(
      { ...seed, providerId: "openbeta", externalId: id },
    ),
  ).rejects.toThrow(/area.*(?:invalid|unavailable)/);
});

describe("OpenBeta area discovery", () => {
  const area = {
    uuid: areaId,
    area_name: "Wall",
    metadata: { lat: 0, lng: 0, leaf: true },
    totalClimbs: 1,
  };
  it("filters the bounding box by metres and keeps nearby results incomplete", async () => {
    const fetchFn = client([
      {
        data: { cragsWithin: [area, { ...area, uuid: id, metadata: { lat: 0.008, lng: 0.008 } }] },
      },
    ]);
    expect(await new OpenBetaCatalogueAdapter(fetchFn).searchNearby(0, 0, 1000)).toMatchObject({
      complete: false,
      coverage: "unverified",
      areas: [{ scope: "area", externalId: areaId, url: `https://openbeta.io/area/${areaId}` }],
    });
    const request = JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body));
    expect(request.variables.bbox[2]).toBeCloseTo(0.008993, 5);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it("retains usable GraphQL results when the source reports errors", async () => {
    const fetchFn = client([{ data: { areas: [area] }, errors: [{ message: "partial" }] }]);
    expect(await new OpenBetaCatalogueAdapter(fetchFn).searchAreas("Wall")).toMatchObject({
      complete: false,
      coverage: "truncated",
      areas: [{ name: "Wall" }],
    });
    expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body)).variables.name).toEqual("Wall");
  });
  it("keeps numbered published grades ordered, without treating a centroid as a route point", async () => {
    const pitches = [
      { pitchNumber: 3, grades: { yds: "5.8", french: null } },
      { pitchNumber: 1, grades: { yds: "5.6", french: "4c" } },
    ];
    const fetchFn = client([
      { data: { area } },
      { data: { area: { ...area, climbs: [climb({ pitches })] } } },
    ]);
    const result = await new OpenBetaCatalogueAdapter(fetchFn).getAreaRoutes(areaId);
    expect(result).toMatchObject({
      complete: true,
      candidates: [
        {
          locations: [
            { scope: "climb", coordinates: null },
            { scope: "area", coordinates: { latitude: 0, longitude: 0 } },
          ],
          pitches: [
            { pitchNumber: 1, grades: { yds: "5.6", french: "4c" } },
            { pitchNumber: 3, grades: { yds: "5.8" } },
          ],
        },
      ],
    });
    expect(String(fetchFn.mock.calls[1]?.[1]?.body)).toContain("pitchNumber");
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(
      (await lookup({ pitches })).candidates[0]?.pitches?.map((pitch) => pitch.pitchNumber),
    ).toEqual([1, 3]);
  });
  it.each([
    { leaf: false, totalClimbs: 1 },
    { leaf: true, totalClimbs: 201 },
  ])("does not expand unbounded areas %j", async ({ leaf, totalClimbs }) => {
    const fetchFn = client([{ data: { area: { ...area, metadata: { leaf }, totalClimbs } } }]);
    expect(await new OpenBetaCatalogueAdapter(fetchFn).getAreaRoutes(areaId)).toMatchObject({
      complete: false,
      coverage: leaf ? "truncated" : "unverified",
      candidates: [],
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it("preserves validated routes from partial GraphQL hydration", async () => {
    const fetchFn = client([
      { data: { area } },
      {
        errors: [{ message: "missing grades" }],
        data: { area: { ...area, climbs: [climb({ pitches: null })] } },
      },
    ]);
    const result = await new OpenBetaCatalogueAdapter(fetchFn).getAreaRoutes(areaId);
    expect(result).toMatchObject({ complete: false, candidates: [{ externalId: id }] });
    expect(result.candidates[0]?.pitches).toBeUndefined();
  });
  it("rejects a changed area identity during hydration", async () => {
    const fetchFn = client([
      { data: { area } },
      { data: { area: { ...area, uuid: id, climbs: [] } } },
    ]);
    await expect(new OpenBetaCatalogueAdapter(fetchFn).getAreaRoutes(areaId)).rejects.toThrow(
      /identity/,
    );
  });
});

it("skips null OpenBeta pitch entries without renumbering in native and area reads", async () => {
  const pitches = [
    null,
    { pitchNumber: 4, grades: { yds: "5.7" } },
    null,
    { pitchNumber: 0, grades: { yds: "5.6" } },
    { pitchNumber: 2, grades: null },
  ];
  const native = await lookup({ pitches });
  const area = { ...climb().parent, metadata: { leaf: true }, totalClimbs: 1 };
  const fetchFn = client([
    { data: { area } },
    { data: { area: { ...area, climbs: [climb({ pitches })] } } },
  ]);
  for (const result of [
    native,
    await new OpenBetaCatalogueAdapter(fetchFn).getAreaRoutes(areaId),
  ]) {
    expect(result.candidates[0]?.pitches).toEqual([{ pitchNumber: 4, grades: { yds: "5.7" } }]);
  }
});

it("omits ambiguous OpenBeta pitch numbers without discarding the climb or other grades", async () => {
  const result = await lookup({
    pitches: [
      { pitchNumber: 2, grades: { yds: "5.8" } },
      { pitchNumber: 1, grades: { yds: "5.6" } },
      { pitchNumber: 2, grades: { yds: "5.9" } },
      { pitchNumber: 2, grades: { yds: "5.8" } },
    ],
  });
  expect(result.candidates[0]).toMatchObject({
    externalId: id,
    pitches: [{ pitchNumber: 1, grades: { yds: "5.6" } }],
  });
});

describe("OpenBetaTicks", () => {
  const tick: ClimbTick = {
    climbId: id,
    name: "Cragmont Crack",
    date: "2026-12-20",
    grade: "5.6",
    discipline: "lead",
    outcome: "Flash",
  };
  const userId = "f93f615d-286d-4763-abe0-bde3ec6f9aaf";
  const data = { addTick: { _id: "receipt" } };

  it("supports route links without sharing account credentials", async () => {
    const provider = new OpenBetaTicks();
    expect(provider.routeUrl(id)).toBe(`https://openbeta.io/climb/${id}`);
    expect(provider.routeUrl("bad")).toBeNull();
    await expect(provider.post(tick)).rejects.toThrow("Connect");
  });

  it.each([
    ["lead", "Redpoint", "Lead", "Redpoint"],
    ["top-rope", "Flash", "TR", "Send"],
    ["top-rope", "Attempt", "TR", "Attempt"],
    ["boulder", "Flash", "Boulder", "Flash"],
    ["boulder", "Redpoint", "Boulder", "Send"],
    ["boulder", "Onsight", "Boulder", "Send"],
  ] as const)(
    "submits %s %s via the injected account",
    async (discipline, outcome, style, attemptType) => {
      const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data }));
      const provider = new OpenBetaTicks({ userId, request });
      expect(await provider.post({ ...tick, discipline, outcome, notes: "Good day" })).toBe(
        "receipt",
      );
      expect(request).toHaveBeenCalledWith(
        "https://api.openbeta.io",
        expect.objectContaining({ method: "POST", redirect: "error" }),
      );
      expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body)).variables.input).toEqual({
        climbId: id,
        userId,
        source: "OB",
        name: tick.name,
        grade: tick.grade,
        notes: "Good day",
        dateClimbed: "2026-12-20T12:00:00.000Z",
        style,
        attemptType,
      });
    },
  );

  it("rejects invalid ticks before making a request", async () => {
    const request = vi.fn<typeof fetch>();
    const provider = new OpenBetaTicks({ userId, request });
    for (const fields of [{ date: "2025-02-29" }, { climbId: "invalid" }, { name: "  " }]) {
      await expect(provider.post({ ...tick, ...fields })).rejects.toThrow();
    }
    await expect(new OpenBetaTicks({ userId: "wrong", request }).post(tick)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("fails closed on HTTP errors, partial data and missing receipts", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ data, errors: [{ message: "private" }] }))
      .mockResolvedValueOnce(Response.json({ data: { addTick: { _id: " " } } }));
    const provider = new OpenBetaTicks({ userId, request });
    await expect(provider.post(tick)).rejects.toThrow("401");
    await expect(provider.post(tick)).rejects.toThrow("did not confirm");
    await expect(provider.post(tick)).rejects.toThrow("did not confirm");
  });
});
