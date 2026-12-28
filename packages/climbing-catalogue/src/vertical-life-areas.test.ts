import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ClimbingCatalogue, type ClimbingCatalogueArea } from "./catalogue.ts";
import type { CatalogueAreaResult } from "./contracts.ts";
import { VerticalLifeCatalogueAdapter } from "./vertical-life.ts";

const api = "https://vlcapi.vertical-life.info";
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const row = {
  zlaggableName: "Midnight Lightning",
  zlaggableSlug: "midnight-lightning",
  zlaggableId: 36615,
  cragName: "Camp 4",
  cragSlug: "camp-4",
  cragId: 5766,
  countrySlug: "united-states",
  countryName: "United States of America",
  areaName: "Yosemite (CA)",
  areaSlug: "yosemite-ca",
  sectorName: "Unknown Sector",
  sectorSlug: "unknown-sector-5dd83",
  sectorId: 11438,
  type: 3,
  category: 1,
  difficulty: "7B+",
};
function crag(overrides = {}) {
  return {
    crag: {
      unifiedId: 5766,
      cragSlug: "camp-4",
      cragName: "Camp 4",
      countrySlug: "united-states",
      areaSlug: "yosemite-ca",
      areaName: "Yosemite (CA)",
      category: 1,
      location: { latitude: 37.741609, longitude: -119.603679 },
      topFlags: [
        { name: "technical", count: 109 },
        { name: "crimpy", count: 36 },
      ],
      description: "<p>Granite <b>boulders</b></p>",
      access: "<p>Use marked trails.</p>",
      totalZlaggables: 277,
      totalAscents: 4774,
      averageRating: 3.91,
      totalSectors: 3,
      ...overrides,
    },
  };
}
function region(overrides = {}) {
  return {
    area: {
      unifiedId: 2902,
      areaSlug: "yosemite-ca",
      areaName: "Yosemite (CA)",
      countrySlug: "united-states",
      description: "<p>Valley climbing.</p>",
      totalZlaggables: 3408,
      totalRoutes: 1260,
      totalBoulders: 2148,
      totalAscents: 24265,
      averageRating: 3.89,
      ...overrides,
    },
  };
}
const camp4 = {
  unified_id: 5766,
  id: 5766,
  name: "Camp 4",
  type: 0,
  latitude: 37.741609,
  longitude: -119.603679,
  slug: "camp-4",
  category: 1,
  area_slug: "yosemite-ca",
  area_name: "Yosemite (CA)",
  country_slug: "united-states",
  country_name: "United States of America",
};
const yosemitePolygon = {
  id: 2902,
  name: "Yosemite (CA)",
  slug: "yosemite-ca",
  country_name: "United States of America",
  country_slug: "united-states",
  area_type: 0,
  b_box: [
    [-119.7186187679443, 37.71696723248673],
    [-119.3595886230469, 37.87322735724644],
  ],
};
const mismatchedClimb = {
  ...row,
  zlaggableName: "Other Climb",
  zlaggableSlug: "other-climb",
  zlaggableId: 137485,
  cragName: "Other Crag",
  cragSlug: "other-crag",
  cragId: 36685,
  countrySlug: "bulgaria",
  countryName: "Bulgaria",
  areaName: "Other Area",
  areaSlug: "other-area",
  sectorName: "Camp 4",
  sectorSlug: "camp-4",
  sectorId: 57204,
  difficulty: "6C",
};
const eastArete = {
  ...row,
  zlaggableName: "East Arete",
  zlaggableSlug: "east-arete",
  zlaggableId: 40001,
  sectorName: "Camp 4 East",
  sectorSlug: "camp-4-east",
  sectorId: 22001,
};
function childCrag(overrides = {}) {
  const { unifiedId, cragSlug, cragName, countrySlug, areaSlug, areaName, category } = crag().crag;
  return {
    unifiedId,
    cragSlug,
    cragName,
    countrySlug,
    countryName: row.countryName,
    areaSlug,
    areaName,
    category,
    ...overrides,
  };
}
function cragPage(items: unknown[], hasNext = true) {
  return {
    items,
    pagination: {
      pageSize: 20,
      totalItems: 145,
      itemsOnPage: items.length,
      pageCount: 8,
      hasNext,
      pageIndex: 1,
    },
  };
}
function selected(area: CatalogueAreaResult["areas"][number]): ClimbingCatalogueArea {
  const attribution = {
    sourceLabel: "8a.nu",
    providerId: "eight-a" as const,
    externalId: area.externalId,
    url: area.url,
  };
  return { area, attribution, sources: [{ area, attribution }] };
}
function adapter() {
  return new VerticalLifeCatalogueAdapter(fetch);
}
function catalogue() {
  return new ClimbingCatalogue({ adapters: [adapter()] });
}
const yosemiteArea = {
  externalId: "area:2902:united-states:yosemite-ca",
  name: "Yosemite (CA)",
  scope: "area" as const,
  coordinates: null,
  url: "https://www.8a.nu/areas/united-states/yosemite-ca",
  ancestors: ["United States of America"],
};
const camp4Area = {
  externalId: "crag:5766:1:united-states:camp-4",
  name: "Camp 4",
  scope: "area" as const,
  coordinates: { latitude: 37.741609, longitude: -119.603679 },
  url: "https://www.8a.nu/crags/bouldering/united-states/camp-4",
  ancestors: ["United States of America", "Yosemite (CA)"],
};
const areaHit = {
  areaName: "Yosemite (CA)",
  areaSlug: "yosemite-ca",
  areaId: 2902,
  countrySlug: "united-states",
  countryName: "United States of America",
  type: 0,
  coordinates: { latitude: 37.7872, longitude: -119.546 },
};
const cragHit = {
  areaName: "Yosemite (CA)",
  areaSlug: "yosemite-ca",
  cragName: "Camp 4",
  cragSlug: "camp-4",
  cragId: 5766,
  countrySlug: "united-states",
  countryName: "United States of America",
  category: 1,
  type: 1,
  coordinates: { latitude: 37.741609, longitude: -119.603679 },
};
function areaPage(items: unknown[], totals = { totalAreas: 1, totalCrags: 1 }) {
  return { items, totals: 4430, ...totals };
}
function nearbyBounds(latitude: number, longitude: number, radiusMeters: number) {
  const angular = radiusMeters / 6_371_000;
  const latitudeDelta = (angular * 180) / Math.PI;
  const south = Math.max(-90, latitude - latitudeDelta);
  const north = Math.min(90, latitude + latitudeDelta);
  const ratio = Math.sin(angular) / Math.cos((latitude * Math.PI) / 180);
  if (south <= -90 || north >= 90 || Math.abs(ratio) >= 1)
    return [{ south, west: -180, north, east: 180 }];
  const longitudeDelta = (Math.asin(ratio) * 180) / Math.PI;
  const west = longitude - longitudeDelta;
  const east = longitude + longitudeDelta;
  if (west < -180)
    return [
      { south, west: west + 360, north, east: 180 },
      { south, west: -180, north, east },
    ];
  if (east > 180)
    return [
      { south, west, north, east: 180 },
      { south, west: -180, north, east: east - 360 },
    ];
  return [{ south, west, north, east }];
}

describe("Vertical-Life area discovery", () => {
  it("does not mark a nested state namesake as a US state", async () => {
    server.use(
      http.get(`${api}/collection/v1/web/search`, () =>
        HttpResponse.json(
          areaPage([
            {
              ...areaHit,
              areaName: "California",
              areaSlug: "california/northern",
            },
          ]),
        ),
      ),
    );
    const result = await adapter().searchAreas("California");
    expect(result.areas[0]).not.toHaveProperty("regionKind");
  });

  it("discovers named areas and crags with namespaced IDs, URLs and ancestry", async () => {
    const requests: URL[] = [];
    server.use(
      http.get(`${api}/collection/v1/web/search`, ({ request }) => {
        requests.push(new URL(request.url));
        return HttpResponse.json(areaPage([areaHit, cragHit]));
      }),
    );
    const result = await adapter().searchAreas("  Yosemite ");
    expect(result).toEqual({
      complete: true,
      coverage: "confirmed",
      areas: [
        {
          externalId: "area:2902:united-states:yosemite-ca",
          name: "Yosemite (CA)",
          scope: "area",
          coordinates: { latitude: 37.7872, longitude: -119.546 },
          url: "https://www.8a.nu/areas/united-states/yosemite-ca",
          ancestors: ["United States of America"],
        },
        {
          externalId: "crag:5766:1:united-states:camp-4",
          name: "Camp 4",
          scope: "area",
          coordinates: { latitude: 37.741609, longitude: -119.603679 },
          url: "https://www.8a.nu/crags/bouldering/united-states/camp-4",
          ancestors: ["United States of America", "Yosemite (CA)"],
        },
      ],
    });
    const url = requests[0];
    expect(url?.origin + url?.pathname).toBe(`${api}/collection/v1/web/search`);
    expect(url?.searchParams.get("query")).toBe("Yosemite");
    expect(url?.searchParams.get("pageIndex")).toBe("0");
    expect(url?.searchParams.get("pageSize")).toBe("25");
    expect(url?.searchParams.getAll("entityTypes[]")).toEqual(["0", "1"]);
    expect(requests).toHaveLength(1);
  });

  it("keeps colliding numeric IDs distinct and retains nullable coordinates", async () => {
    server.use(
      http.get(`${api}/collection/v1/web/search`, () =>
        HttpResponse.json(
          areaPage(
            [
              { ...areaHit, areaId: 5766 },
              {
                ...cragHit,
                areaName: null,
                areaSlug: null,
                category: 0,
                coordinates: null,
              },
            ],
            { totalAreas: 1, totalCrags: 1 },
          ),
        ),
      ),
    );
    const result = await adapter().searchAreas("Camp 4");
    expect(result.areas.map((area) => area.externalId)).toEqual([
      "area:5766:united-states:yosemite-ca",
      "crag:5766:0:united-states:camp-4",
    ]);
    expect(result.areas[1]).toMatchObject({
      coordinates: null,
      url: "https://www.8a.nu/crags/sportclimbing/united-states/camp-4",
      ancestors: ["United States of America"],
    });
  });

  it("marks a direct US state area but never marks a crag as a state", async () => {
    server.use(
      http.get(`${api}/collection/v1/web/search`, () =>
        HttpResponse.json(
          areaPage([
            { ...areaHit, areaName: "California", areaSlug: "california" },
            { ...cragHit, cragName: "California", areaName: null, areaSlug: null },
          ]),
        ),
      ),
    );
    const result = await adapter().searchAreas("California");
    expect(result.areas[0]?.regionKind).toBe("us-state");
    expect(result.areas[1]?.regionKind).toBeUndefined();
  });

  it("encodes hierarchical area slugs and reports incomplete or empty coverage from totals", async () => {
    const pages = [
      areaPage(
        [{ ...areaHit, areaSlug: "scotland/speyside-moray", areaName: "Speyside & Moray" }],
        {
          totalAreas: 1,
          totalCrags: 0,
        },
      ),
      areaPage([areaHit, cragHit], { totalAreas: 1, totalCrags: 158 }),
      areaPage([], { totalAreas: 0, totalCrags: 0 }),
      areaPage(
        Array.from({ length: 26 }, (_, index) => ({ ...cragHit, cragId: index + 1 })),
        { totalAreas: 0, totalCrags: 26 },
      ),
      areaPage([areaHit, areaHit], { totalAreas: 1, totalCrags: 0 }),
    ];
    server.use(http.get(`${api}/collection/v1/web/search`, () => HttpResponse.json(pages.shift())));
    const search = adapter();
    expect((await search.searchAreas("Speyside")).areas[0]).toMatchObject({
      externalId: "area:2902:united-states:scotland/speyside-moray",
      url: "https://www.8a.nu/areas/united-states/scotland/speyside-moray",
    });
    expect(await search.searchAreas("Yosemite")).toMatchObject({ complete: false });
    expect(await search.searchAreas("No matching area")).toEqual({
      areas: [],
      complete: true,
      coverage: "confirmed",
    });
    const capped = await search.searchAreas("Wall");
    expect(capped.areas).toHaveLength(25);
    expect(capped.coverage).toBe("truncated");
    expect(await search.searchAreas("Repeated")).toMatchObject({
      areas: [{ name: areaHit.areaName }],
      coverage: "truncated",
    });
  });

  it("rejects blank names, route hits and malformed area identities", async () => {
    const pages = [
      areaPage([{ ...row, type: 3 }]),
      areaPage([{ ...areaHit, areaId: 0 }]),
      areaPage([{ ...cragHit, coordinates: { latitude: 100, longitude: 0 } }]),
      areaPage([{ ...areaHit, areaSlug: "../secret" }]),
    ];
    let calls = 0;
    server.use(
      http.get(`${api}/collection/v1/web/search`, () => {
        calls += 1;
        return HttpResponse.json(pages.shift());
      }),
    );
    const search = adapter();
    await expect(search.searchAreas("  ")).rejects.toThrow();
    expect(calls).toBe(0);
    await expect(search.searchAreas("Yosemite")).rejects.toThrow();
    await expect(search.searchAreas("Yosemite")).rejects.toThrow();
    await expect(search.searchAreas("Yosemite")).rejects.toThrow();
    await expect(search.searchAreas("Yosemite")).rejects.toThrow();
  });
});

describe("Vertical-Life nearby and area routes", () => {
  it("maps nearby type-0 crags through the facade and keeps the page incomplete", async () => {
    const latitude = 37.741609;
    const longitude = -119.603679;
    const radiusMeters = 1000;
    const [bounds] = nearbyBounds(latitude, longitude, radiusMeters);
    if (!bounds) throw new Error("Expected one nearby map box.");
    const requests: URL[] = [];
    server.use(
      http.get(`${api}/collection/v1/web/map/items`, ({ request }) => {
        requests.push(new URL(request.url));
        return HttpResponse.json({
          items: [
            yosemitePolygon,
            camp4,
            {
              ...camp4,
              unified_id: 22204,
              id: 22204,
              name: "Housekeeping",
              slug: "housekeeping",
              latitude: latitude + bounds.north - latitude,
              longitude: longitude + (bounds.east - longitude),
            },
          ],
          counts: { total: 3, map_collections: 1, locations: 2, gyms: 0, pois: 0 },
        });
      }),
    );
    const result = await catalogue().searchNearby(latitude, longitude, radiusMeters);
    expect(result).toMatchObject({ complete: false, coverage: "unverified", issues: [] });
    expect(result.areas).toHaveLength(1);
    expect(result.areas[0]).toMatchObject({
      area: camp4Area,
      attribution: {
        sourceLabel: "8a.nu",
        providerId: "eight-a",
        externalId: camp4Area.externalId,
        url: camp4Area.url,
      },
    });
    const requested = requests[0];
    expect(requested?.origin + requested?.pathname).toBe(`${api}/collection/v1/web/map/items`);
    expect(requested?.searchParams.get("south_west_latitude")).toBe(String(bounds.south));
    expect(requested?.searchParams.get("south_west_longitude")).toBe(String(bounds.west));
    expect(requested?.searchParams.get("north_east_latitude")).toBe(String(bounds.north));
    expect(requested?.searchParams.get("north_east_longitude")).toBe(String(bounds.east));
    expect(requested?.searchParams.get("zoom")).toBe("14");
    expect(requested?.searchParams.get("page_index")).toBe("0");
    expect(requested?.searchParams.get("page_size")).toBe("50");
    expect(requests).toHaveLength(1);
  });

  it("includes a crag inside the radius that a short bounding box would exclude", async () => {
    const requests: URL[] = [];
    server.use(
      http.get(`${api}/collection/v1/web/map/items`, ({ request }) => {
        const url = new URL(request.url);
        requests.push(url);
        const south = Number(url.searchParams.get("south_west_latitude"));
        const north = Number(url.searchParams.get("north_east_latitude"));
        const items =
          south <= 0.00899 && north >= 0.00899
            ? [
                {
                  ...camp4,
                  unified_id: 1,
                  id: 1,
                  name: "Equator Crag",
                  slug: "equator-crag",
                  latitude: 0.00899,
                  longitude: 0,
                  country_slug: "null-island",
                  country_name: "Null Island",
                  area_slug: null,
                  area_name: null,
                },
              ]
            : [];
        return HttpResponse.json({ items });
      }),
    );
    const result = await catalogue().searchNearby(0, 0, 1000);
    expect(result.areas.map((area) => area.area.externalId)).toEqual([
      "crag:1:1:null-island:equator-crag",
    ]);
    expect(requests).toHaveLength(1);
  });

  it("requests every longitude near the poles and splits wrapped antimeridian boxes", async () => {
    const polarRequests: URL[] = [];
    server.use(
      http.get(`${api}/collection/v1/web/map/items`, ({ request }) => {
        polarRequests.push(new URL(request.url));
        return HttpResponse.json({
          items: [
            {
              ...camp4,
              unified_id: 2,
              id: 2,
              name: "Polar Crag",
              slug: "polar-crag",
              latitude: 89.995,
              longitude: 10,
              country_slug: "greenland",
              country_name: "Greenland",
              area_slug: null,
              area_name: null,
            },
          ],
        });
      }),
    );
    const polar = await catalogue().searchNearby(89.995, 0, 1000);
    expect(polar.areas.map((area) => area.area.externalId)).toEqual([
      "crag:2:1:greenland:polar-crag",
    ]);
    expect(polarRequests).toHaveLength(1);
    expect(polarRequests[0]?.searchParams.get("south_west_longitude")).toBe("-180");
    expect(polarRequests[0]?.searchParams.get("north_east_longitude")).toBe("180");

    const wrappedRequests: URL[] = [];
    server.use(
      http.get(`${api}/collection/v1/web/map/items`, ({ request }) => {
        const url = new URL(request.url);
        wrappedRequests.push(url);
        const west = Number(url.searchParams.get("south_west_longitude"));
        const items =
          west === -180
            ? [
                {
                  ...camp4,
                  unified_id: 3,
                  id: 3,
                  name: "Date Line Crag",
                  slug: "date-line-crag",
                  latitude: 0,
                  longitude: -179.996,
                  country_slug: "fiji",
                  country_name: "Fiji",
                  area_slug: null,
                  area_name: null,
                },
              ]
            : [
                {
                  ...camp4,
                  unified_id: 3,
                  id: 3,
                  name: "Date Line Crag",
                  slug: "date-line-crag",
                  latitude: 0,
                  longitude: -179.996,
                  country_slug: "fiji",
                  country_name: "Fiji",
                  area_slug: null,
                  area_name: null,
                },
              ];
        return HttpResponse.json({ items });
      }),
    );
    const wrapped = await catalogue().searchNearby(0, 179.996, 1000);
    expect(wrapped.areas.map((area) => area.area.externalId)).toEqual([
      "crag:3:1:fiji:date-line-crag",
    ]);
    expect(wrappedRequests).toHaveLength(2);
    const boxes = nearbyBounds(0, 179.996, 1000);
    expect(
      wrappedRequests.map((url) => [
        url.searchParams.get("south_west_longitude"),
        url.searchParams.get("north_east_longitude"),
      ]),
    ).toEqual(boxes.map((box) => [String(box.west), String(box.east)]));
  });

  it("rejects invalid nearby input and out-of-range crag coordinates", async () => {
    let calls = 0;
    server.use(
      http.get(`${api}/collection/v1/web/map/items`, () => {
        calls += 1;
        return HttpResponse.json({ items: [{ ...camp4, latitude: 100 }], counts: { total: 1 } });
      }),
    );
    const search = catalogue();
    await expect(search.searchNearby(91, 0, 1000)).rejects.toThrow();
    expect(calls).toBe(0);
    await expect(search.searchNearby(37.74, -119.6, 1000)).resolves.toMatchObject({
      areas: [],
      complete: false,
      issues: [expect.objectContaining({ providerId: "eight-a", status: "failed" })],
    });
  });

  it("reports a full nearby map page or crag search page as truncated", async () => {
    server.use(
      http.get(`${api}/collection/v1/web/map/items`, () =>
        HttpResponse.json({ items: Array.from({ length: 50 }, () => camp4) }),
      ),
      http.get(`${api}/outdoor/v1/web/crags/bouldering/united-states/camp-4`, () =>
        HttpResponse.json(crag()),
      ),
      http.get(`${api}/collection/v1/web/search`, () =>
        HttpResponse.json({
          items: Array.from({ length: 20 }, (_, index) => ({ ...row, zlaggableId: index + 1 })),
        }),
      ),
    );
    const adapter = new VerticalLifeCatalogueAdapter(fetch);
    const nearby = await adapter.searchNearby(37.741609, -119.603679, 1000);
    expect(nearby.areas).toHaveLength(1);
    expect(nearby.coverage).toBe("truncated");
    const routes = await adapter.getAreaRoutes(camp4Area.externalId);
    expect(routes.candidates).toHaveLength(20);
    expect(routes.coverage).toBe("truncated");
  });

  it("reports a short crag page without repeated climbs as unverified", async () => {
    server.use(
      http.get(`${api}/outdoor/v1/web/crags/bouldering/united-states/camp-4`, () =>
        HttpResponse.json(crag()),
      ),
      http.get(`${api}/collection/v1/web/search`, () => HttpResponse.json({ items: [row] })),
    );
    const result = await catalogue().getAreaRoutes(selected(camp4Area));
    expect(result.coverage).toBe("unverified");
    expect(result.issues).toEqual([expect.objectContaining({ status: "unsupported" })]);
  });

  it("stops at 25 nearby crags and reports the list as truncated", async () => {
    server.use(
      http.get(`${api}/collection/v1/web/map/items`, () =>
        HttpResponse.json({
          items: Array.from({ length: 26 }, (_, index) => ({
            ...camp4,
            id: index + 1,
            unified_id: index + 1,
          })),
        }),
      ),
    );
    const result = await new VerticalLifeCatalogueAdapter(fetch).searchNearby(
      37.741609,
      -119.603679,
      1000,
    );
    expect(result.areas).toHaveLength(25);
    expect(result).toMatchObject({ complete: false, coverage: "truncated" });
  });

  it("does not request child crags of a broad area unless asked", async () => {
    server.use(
      http.get(`${api}/collection/v1/web/areas/united-states/yosemite-ca`, () =>
        HttpResponse.json(region()),
      ),
    );
    const adapter = new VerticalLifeCatalogueAdapter(fetch);
    for (const options of [undefined, { includeChildren: false }])
      expect(await adapter.getAreaRoutes(yosemiteArea.externalId, options)).toEqual({
        candidates: [],
        complete: false,
        coverage: "unverified",
        searchArea: {
          externalId: yosemiteArea.externalId,
          name: "Yosemite (CA)",
          scope: "area",
          coordinates: null,
        },
      });
  });

  it("lists matching Yosemite child crags with null coordinates and no direct climbs", async () => {
    const requests: URL[] = [];
    server.use(
      http.get(`${api}/collection/v1/web/areas/united-states/yosemite-ca`, ({ request }) => {
        requests.push(new URL(request.url));
        return HttpResponse.json(region());
      }),
      http.get(`${api}/outdoor/v1/web/crags`, ({ request }) => {
        requests.push(new URL(request.url));
        return HttpResponse.json(
          cragPage([
            childCrag(),
            childCrag({
              unifiedId: 19699,
              cragSlug: "chapel-wall",
              cragName: "Chapel Wall",
              category: 0,
            }),
            childCrag({
              unifiedId: 1,
              cragSlug: "elsewhere",
              cragName: "Elsewhere",
              areaSlug: "joshua-tree",
              areaName: "Joshua Tree",
            }),
          ]),
        );
      }),
    );
    const result = await catalogue().getAreaRoutes(selected(yosemiteArea));
    expect(result.climbs).toEqual([]);
    expect(result.complete).toBe(false);
    expect(result.childAreas.map((child) => child.area)).toEqual([
      {
        externalId: "crag:5766:1:united-states:camp-4",
        name: "Camp 4",
        scope: "area",
        coordinates: null,
        url: "https://www.8a.nu/crags/bouldering/united-states/camp-4",
        ancestors: ["United States of America", "Yosemite (CA)"],
      },
      {
        externalId: "crag:19699:0:united-states:chapel-wall",
        name: "Chapel Wall",
        scope: "area",
        coordinates: null,
        url: "https://www.8a.nu/crags/sportclimbing/united-states/chapel-wall",
        ancestors: ["United States of America", "Yosemite (CA)"],
      },
    ]);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerId: "eight-a",
          status: "incomplete",
          message: "The provider returned a partial child-area list.",
        }),
      ]),
    );
    const listed = requests[1];
    expect(listed?.pathname).toBe("/outdoor/v1/web/crags");
    expect(listed?.searchParams.get("pageIndex")).toBe("0");
    expect(listed?.searchParams.get("sortField")).toBe("totalascents");
    expect(listed?.searchParams.get("category")).toBe("69");
    expect(listed?.searchParams.get("order")).toBe("desc");
    expect(listed?.searchParams.get("countrySlug")).toBe("united-states");
    expect(listed?.searchParams.get("areaSlug")).toBe("yosemite-ca");
    expect(requests).toHaveLength(2);
  });

  it("treats a last child page as complete only when every crag matches and is unique", async () => {
    server.use(
      http.get(`${api}/collection/v1/web/areas/united-states/yosemite-ca`, () =>
        HttpResponse.json(region()),
      ),
      http.get(`${api}/outdoor/v1/web/crags`, () =>
        HttpResponse.json(
          cragPage(
            [
              childCrag(),
              childCrag({
                unifiedId: 19699,
                cragSlug: "chapel-wall",
                cragName: "Chapel Wall",
                category: 0,
              }),
            ],
            false,
          ),
        ),
      ),
    );
    const completeChildren = await catalogue().getAreaRoutes(selected(yosemiteArea));
    expect(completeChildren.childAreas).toHaveLength(2);
    expect(completeChildren.issues).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: "The provider returned a partial child-area list.",
        }),
      ]),
    );

    server.use(
      http.get(`${api}/collection/v1/web/areas/united-states/yosemite-ca`, () =>
        HttpResponse.json(region()),
      ),
      http.get(`${api}/outdoor/v1/web/crags`, () =>
        HttpResponse.json(
          cragPage(
            [
              childCrag(),
              childCrag(),
              childCrag({
                unifiedId: 1,
                cragSlug: "elsewhere",
                cragName: "Elsewhere",
                areaSlug: "joshua-tree",
                areaName: "Joshua Tree",
              }),
            ],
            false,
          ),
        ),
      ),
    );
    const incompleteChildren = await catalogue().getAreaRoutes(selected(yosemiteArea));
    expect(incompleteChildren.childAreas.map((child) => child.area.externalId)).toEqual([
      "crag:5766:1:united-states:camp-4",
    ]);
    expect(incompleteChildren.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerId: "eight-a",
          status: "incomplete",
          message: "The provider returned a partial child-area list.",
        }),
      ]),
    );
  });

  it.each([{ unifiedId: 999 }, { category: 0 }, { countrySlug: "italy" }, { cragSlug: "other" }])(
    "rejects mismatched crag detail %o",
    async (mismatch) => {
      server.use(
        http.get(`${api}/outdoor/v1/web/crags/bouldering/united-states/camp-4`, () =>
          HttpResponse.json(crag(mismatch)),
        ),
      );
      await expect(
        new VerticalLifeCatalogueAdapter(fetch).getAreaRoutes(camp4Area.externalId),
      ).rejects.toThrow("crag identity does not match");
    },
  );

  it("discovers Camp 4 climbs from one public name page and drops mismatched hits", async () => {
    const requests: URL[] = [];
    server.use(
      http.get(`${api}/outdoor/v1/web/crags/bouldering/united-states/camp-4`, ({ request }) => {
        requests.push(new URL(request.url));
        return HttpResponse.json(crag());
      }),
      http.get(`${api}/collection/v1/web/search`, ({ request }) => {
        requests.push(new URL(request.url));
        return HttpResponse.json({
          items: [
            row,
            mismatchedClimb,
            { ...row, zlaggableName: "Duplicate" },
            eastArete,
            { ...row, zlaggableId: 501, cragId: 999 },
            { ...row, zlaggableId: 502, category: 0 },
            { ...row, zlaggableId: 503, countrySlug: "italy" },
            { ...row, zlaggableId: 504, cragSlug: "other" },
          ],
        });
      }),
    );
    const result = await catalogue().getAreaRoutes(selected(camp4Area));
    expect(result).toMatchObject({ complete: false, coverage: "truncated", childAreas: [] });
    expect(result.issues).toEqual([
      expect.objectContaining({ providerId: "eight-a", status: "incomplete" }),
      expect.objectContaining({
        providerId: "eight-a",
        status: "unsupported",
        message: "Direct child areas are unsupported.",
      }),
    ]);
    expect(result.climbs.map((climb) => climb.climb.externalId)).toEqual(["36615", "40001"]);
    expect(result.climbs[0]?.climb).toMatchObject({
      name: "Midnight Lightning",
      url: "https://www.8a.nu/crags/bouldering/united-states/camp-4/sectors/unknown-sector-5dd83/routes/midnight-lightning",
    });
    expect(result.climbs[0]?.climb.locations.map((location) => location.name)).toEqual([
      "United States of America",
      "Yosemite (CA)",
      "Camp 4",
    ]);
    expect(result.climbs[0]?.climb.locations[2]).toMatchObject({
      externalId: "5766",
      coordinates: { latitude: 37.741609, longitude: -119.603679 },
      context: {
        url: "https://www.8a.nu/crags/bouldering/united-states/camp-4",
        sections: [
          {
            sourceKey: "description",
            label: "Description",
            text: "Granite boulders",
            inheritedFrom: null,
          },
          { sourceKey: "access", label: "Access", text: "Use marked trails.", inheritedFrom: null },
        ],
      },
    });
    expect(result.climbs[1]?.climb.locations.map((location) => location.name)).toEqual([
      "United States of America",
      "Yosemite (CA)",
      "Camp 4",
      "Camp 4 East",
    ]);
    expect(result.climbs[1]?.climb.locations[2]?.coordinates).toEqual({
      latitude: 37.741609,
      longitude: -119.603679,
    });
    expect(result.climbs[0]?.attribution).toMatchObject({
      providerId: "eight-a",
      externalId: "36615",
    });
    const searched = requests[1];
    expect(searched?.pathname).toBe("/collection/v1/web/search");
    expect(searched?.searchParams.get("query")).toBe("Camp 4");
    expect(searched?.searchParams.get("pageIndex")).toBe("0");
    expect(searched?.searchParams.get("pageSize")).toBe("20");
    expect(searched?.searchParams.getAll("entityTypes[]")).toEqual(["3"]);
    expect(requests).toHaveLength(2);
  });

  it("rejects encoded ID, native detail and truncated child-list mismatches", async () => {
    server.use(
      http.get(`${api}/collection/v1/web/areas/united-states/yosemite-ca`, () =>
        HttpResponse.json(region({ unifiedId: 1 })),
      ),
      http.get(`${api}/outdoor/v1/web/crags/bouldering/united-states/camp-4`, () =>
        HttpResponse.json(crag({ cragSlug: "other-crag" })),
      ),
    );
    const search = catalogue();
    await expect(
      search.getAreaRoutes(
        selected({ ...yosemiteArea, externalId: "2902", url: yosemiteArea.url }),
      ),
    ).resolves.toMatchObject({
      climbs: [],
      issues: [expect.objectContaining({ status: "failed" })],
    });
    await expect(search.getAreaRoutes(selected(yosemiteArea))).resolves.toMatchObject({
      issues: [expect.objectContaining({ status: "failed" })],
    });
    await expect(search.getAreaRoutes(selected(camp4Area))).resolves.toMatchObject({
      issues: [expect.objectContaining({ status: "failed" })],
    });
  });
});
