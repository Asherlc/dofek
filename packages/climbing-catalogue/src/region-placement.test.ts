// cspell:words Baja Llanberis Dreamin Patapsco Ilchester
import { describe, expect, it } from "vitest";
import { ClimbingCatalogue } from "./catalogue.ts";
import type { ClimbingCatalogueAdapter } from "./contracts.ts";
import { californiaAdapters } from "./fixtures/california-region.ts";
import { catalogueRegionPlacement } from "./regions.ts";

type Area = import("./contracts.ts").CatalogueAreaResult["areas"][number];

function must<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new Error(message);
  return value;
}

function adapter(
  providerId: ClimbingCatalogueAdapter["providerId"],
  areas: Area[],
): ClimbingCatalogueAdapter {
  return {
    providerId,
    search: async () => ({ candidates: [], complete: true }),
    searchAreas: async () => ({ areas, complete: true }),
  };
}

function area(
  providerId: ClimbingCatalogueAdapter["providerId"],
  externalId: string,
  name: string,
  ancestors: string[],
  regionKind?: "us-state",
): Area {
  const hosts = {
    kaya: "https://kaya-app.kayaclimb.com",
    "mountain-project": "https://www.mountainproject.com",
    thecrag: "https://www.thecrag.com",
    openbeta: "https://openbeta.io",
    "eight-a": "https://www.8a.nu",
  } as const;
  return {
    externalId,
    name,
    scope: "area",
    coordinates: null,
    url: `${hosts[providerId]}/area/${externalId}`,
    ancestors,
    ...(regionKind ? { regionKind } : {}),
  };
}

function sourceIds(items: { sources: readonly { area: { externalId: string } }[] }[]): string[] {
  return items.flatMap((item) => item.sources.map((source) => source.area.externalId)).sort();
}

function onlyRegion<T>(result: { regions: readonly T[] }): T {
  return must(result.regions[0], "Expected a region.");
}

describe("region placement", () => {
  it("California areas: placement agrees with searchRegions; namesakes and content outside", async () => {
    const catalogue = new ClimbingCatalogue({ adapters: californiaAdapters });
    const { areas } = await catalogue.searchAreas("California");
    const result = await catalogue.searchRegions("California");
    expect(result.regions).toHaveLength(1);
    const region = onlyRegion(result);
    const inside = new Set(sourceIds(region.areas));
    const unlocated = new Set(sourceIds(region.unlocatedAreas));
    const regionIds = new Set(sourceIds([region.region]));

    for (const item of areas) {
      const placement = catalogueRegionPlacement(item, "California");
      const ids = sourceIds([item]);
      const isInside = ids.some((id) => inside.has(id));
      const isUnlocated = ids.some((id) => unlocated.has(id));
      const isRegion = ids.some((id) => regionIds.has(id));
      if (isRegion || isInside) expect(placement, ids.join(",")).toBe("inside");
      else if (isUnlocated) expect(placement, ids.join(",")).toBe("unlocated");
      else expect(placement, ids.join(",")).toBe("outside");
    }

    // Explicit namesakes/content
    expect(
      catalogueRegionPlacement(
        must(
          areas.find((a) => sourceIds([a]).includes("106225181")),
          "Baja California MP",
        ),
        "California",
      ),
    ).toBe("outside"); // Baja California (MP)
    expect(
      catalogueRegionPlacement(
        must(
          areas.find((a) => sourceIds([a]).includes("107778437")),
          "Baja California OB",
        ),
        "California",
      ),
    ).toBe("outside"); // Baja California (OB)
    expect(
      catalogueRegionPlacement(
        must(
          areas.find((a) => sourceIds([a]).includes("107334816")),
          "Welsh crag",
        ),
        "California",
      ),
    ).toBe("outside"); // Welsh crag
    expect(
      catalogueRegionPlacement(
        must(
          areas.find((a) => sourceIds([a]).includes("682891f3-fccd-553c-891f-b2eec8994a87")),
          "CA area",
        ),
        "California",
      ),
    ).toBe("inside"); // Real California area (MP 682891f3 is a California destination)
    expect(
      catalogueRegionPlacement(
        {
          sources: [
            {
              attribution: { providerId: "mountain-project" },
              area: {
                name: "Upper Tier",
                ancestors: [
                  "United Kingdom",
                  "Wales",
                  "South Wales",
                  "Llanberis Slate Quarries",
                  "California",
                ],
              },
            },
          ],
        },
        "California",
      ),
    ).toBe("outside"); // Welsh-crag CONTENT under the Wales "California" crag
    // a real California one
    expect(
      catalogueRegionPlacement(
        must(
          areas.find((a) => sourceIds([a]).includes("105733968")),
          "Yosemite Valley",
        ),
        "California",
      ),
    ).toBe("inside");
  });

  it("Climb names: Welsh-crag/Baja outside California; real CA inside; partial KAYA unlocated; MP adapter breadcrumbs", async () => {
    const catalogue = new ClimbingCatalogue({
      adapters: [
        {
          providerId: "mountain-project",
          search: async () => ({
            complete: true,
            candidates: [
              {
                providerId: "mountain-project",
                externalId: "106823282",
                url: "https://www.mountainproject.com/route/106823282/california",
                name: "California",
                kind: "route",
                setting: "outdoor",
                grade: "HVS 5a",
                angle: null,
                tags: [],
                locations: [
                  { externalId: null, name: "United Kingdom", scope: "area", coordinates: null },
                  { externalId: null, name: "Wales", scope: "area", coordinates: null },
                  { externalId: null, name: "South Wales", scope: "area", coordinates: null },
                  {
                    externalId: null,
                    name: "Llanberis Slate Quarries",
                    scope: "area",
                    coordinates: null,
                  },
                  { externalId: null, name: "California", scope: "area", coordinates: null },
                ],
              },
              {
                providerId: "mountain-project",
                externalId: "107778595",
                url: "https://www.mountainproject.com/route/107778595/california-baja",
                name: "California",
                kind: "route",
                setting: "outdoor",
                grade: null,
                angle: null,
                tags: [],
                locations: [
                  { externalId: null, name: "International", scope: "area", coordinates: null },
                  { externalId: null, name: "North America", scope: "area", coordinates: null },
                  { externalId: null, name: "Mexico", scope: "area", coordinates: null },
                  { externalId: null, name: "Baja California", scope: "area", coordinates: null },
                ],
              },
              {
                providerId: "mountain-project",
                externalId: "105733991",
                url: "https://www.mountainproject.com/route/105733991/california-dreamin",
                name: "California Dreamin",
                kind: "route",
                setting: "outdoor",
                grade: "5.10b",
                angle: null,
                tags: [],
                locations: [
                  { externalId: null, name: "California", scope: "area", coordinates: null },
                  { externalId: null, name: "Yosemite Valley", scope: "area", coordinates: null },
                  { externalId: null, name: "El Capitan", scope: "area", coordinates: null },
                ],
              },
            ],
          }),
          searchAreas: async () => ({ areas: [], complete: true }),
        },
        {
          providerId: "kaya",
          search: async () => ({
            complete: true,
            candidates: [
              {
                providerId: "kaya",
                externalId: "kaya-ca-crack",
                url: "https://kaya-app.kayaclimb.com/climb/kaya-ca-crack",
                name: "Center route / California Crack",
                kind: "boulder",
                setting: "outdoor",
                grade: "V0",
                angle: null,
                tags: [],
                locations: [
                  { externalId: null, name: "Yosemite Valley", scope: "area", coordinates: null },
                  { externalId: null, name: "Camp 4", scope: "area", coordinates: null },
                ],
              },
            ],
          }),
          searchAreas: async () => ({ areas: [], complete: true }),
        },
      ],
    });

    const { climbs } = await catalogue.searchClimbs("California");

    const welsh = must(
      climbs.find((c) => c.climb.url.includes("106823282")),
      "Welsh climb",
    );
    expect(catalogueRegionPlacement(welsh, "California")).toBe("outside");

    const baja = must(
      climbs.find((c) => c.climb.url.includes("mountainproject.com/route/107778595")),
      "Baja climb",
    );
    expect(catalogueRegionPlacement(baja, "California")).toBe("outside");

    const realCa = must(
      climbs.find((c) => c.climb.url.includes("mountainproject.com/route/105733991")),
      "CA climb",
    );
    expect(catalogueRegionPlacement(realCa, "California")).toBe("inside");

    const kayaPartial = must(
      climbs.find(
        (c) => c.climb.providerId === "kaya" && c.climb.name === "Center route / California Crack",
      ),
      "KAYA partial climb",
    );
    expect(catalogueRegionPlacement(kayaPartial, "California")).toBe("unlocated");

    // MP climb via real adapter with fake fetch and full breadcrumbs
    const { MountainProjectCatalogueAdapter } = await import("./mountain-project.ts");
    const mp = new MountainProjectCatalogueAdapter(
      async () =>
        new Response(
          JSON.stringify({
            total: { value: 1, relation: "eq" },
            hits: [
              {
                _source: {
                  id: "routes.106197441",
                  type: "Route",
                  title: "California Night",
                  url: "https://www.mountainproject.com/route/106197441/california-night",
                  breadcrumbs:
                    "California > Joshua Tree National Park > Wonderland of Rocks > South Wonderland > The Astro Domes > The Astro Dome",
                  difficulty: { string: "5.11a" },
                  location: [-116.1669, 34.0072],
                  tags: ["Trad"],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const mpResult = await mp.search({
      providerId: "catalogue",
      externalId: null,
      sourceUrl: null,
      name: "California Night",
      kind: null,
      setting: null,
      locations: [],
    });
    expect(mpResult.complete).toBe(true);
    const mpClimb = must(mpResult.candidates[0], "MP climb");
    // one location per breadcrumb label
    expect(mpClimb.locations.map((l) => l.name)).toEqual([
      "California",
      "Joshua Tree National Park",
      "Wonderland of Rocks",
      "South Wonderland",
      "The Astro Domes",
      "The Astro Dome",
    ]);
    expect(
      catalogueRegionPlacement(
        { sources: [{ attribution: { providerId: "mountain-project" }, climb: mpClimb }] },
        "California",
      ),
    ).toBe("inside");
  });

  it("Yosemite + Midnight Lightning: MP in Yosemite inside, Maryland outside, KAYA partial inside", () => {
    const yosemiteMp = {
      sources: [
        {
          attribution: { providerId: "mountain-project" },
          climb: {
            locations: [
              "California",
              "Yosemite National Park",
              "Yosemite Valley",
              "* Yosemite Valley Bouldering",
              "Camp 4 Boulders",
              "Big Columbia Boulder",
            ].map((name) => ({ name, scope: "area" as const })),
          },
        },
      ],
    };
    expect(catalogueRegionPlacement(yosemiteMp, "Yosemite")).toBe("inside");

    const marylandMp = {
      sources: [
        {
          attribution: { providerId: "mountain-project" },
          climb: {
            locations: ["Maryland", "Patapsco Valley State Park", "Ilchester"].map((name) => ({
              name,
              scope: "area" as const,
            })),
          },
        },
      ],
    };
    expect(catalogueRegionPlacement(marylandMp, "Yosemite")).toBe("outside");

    const kaya = {
      sources: [
        {
          attribution: { providerId: "kaya" },
          climb: {
            locations: ["Yosemite Valley", "Camp 4", "Camp 4 Columbia"].map((name) => ({
              name,
              scope: "area" as const,
            })),
          },
        },
      ],
    };
    expect(catalogueRegionPlacement(kaya, "Yosemite")).toBe("inside");
  });

  it("Georgia: US state contents and country contents both inside; Strait/GA-crag outside; both resolved", async () => {
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [
          area("mountain-project", "mp-ga-us", "Georgia", [], "us-state"),
          area("mountain-project", "mp-ga-country-asia", "Georgia", ["International", "Asia"]),
          area("mountain-project", "mp-ga-country-europe", "Georgia", ["International", "Europe"]),
          area("mountain-project", "mp-jt-crag", "Georgia", [
            "California",
            "Joshua Tree National Park",
            "Pinto Basin",
            "White Tank Campground",
          ]),
          area("mountain-project", "mp-strait", "Strait of Georgia", [
            "International",
            "North America",
            "Canada",
            "British Columbia",
          ]),
          area("mountain-project", "mp-nw", "North West Georgia Region", ["Georgia"]),
        ]),
        adapter("openbeta", [
          area("openbeta", "ob-ga-us", "Georgia", ["USA"], "us-state"),
          area("openbeta", "ob-ga-none", "Georgia", []),
        ]),
        adapter("eight-a", [
          area("eight-a", "8a-ga-us", "Georgia", ["United States of America"], "us-state"),
        ]),
      ],
    });
    const result = await catalogue.searchRegions("Georgia");
    expect(result.regions).toHaveLength(2);
    expect(result.regions.every((r) => r.resolved === true)).toBe(true);

    const us = must(
      result.regions.find((r) => sourceIds([r.region]).includes("mp-ga-us")),
      "US Georgia",
    );
    expect(sourceIds(us.areas)).toContain("mp-nw");
    const gaAreas = (await catalogue.searchAreas("Georgia")).areas;
    expect(
      catalogueRegionPlacement(
        must(
          gaAreas.find((a) => sourceIds([a]).includes("mp-nw")),
          "NW Georgia",
        ),
        "Georgia",
      ),
    ).toBe("inside");
    const strait = must(
      gaAreas.find((a) => sourceIds([a]).includes("mp-strait")),
      "Strait",
    );
    const jtCrag = must(
      gaAreas.find((a) => sourceIds([a]).includes("mp-jt-crag")),
      "JT crag",
    );
    expect(catalogueRegionPlacement(strait, "Georgia")).toBe("outside");
    expect(catalogueRegionPlacement(jtCrag, "Georgia")).toBe("outside");
  });

  it("Mexico excludes New Mexico; Virginia excludes West Virginia (placement and searchRegions)", async () => {
    const mx = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [
          area("mountain-project", "mx", "Mexico", ["International", "North America"]),
          area("mountain-project", "nm", "New Mexico", []),
        ]),
        adapter("openbeta", [area("openbeta", "nm-ob", "New Mexico", ["USA"], "us-state")]),
      ],
    });
    const mxResult = await mx.searchRegions("Mexico");
    expect(mxResult.regions).toHaveLength(1);
    const mxRegion = onlyRegion(mxResult);
    expect(sourceIds(mxRegion.areas)).not.toContain("nm");
    expect(sourceIds(mxRegion.areas)).not.toContain("nm-ob");
    const nmArea = must(
      (await mx.searchAreas("New Mexico")).areas.find((a) => sourceIds([a]).includes("nm")),
      "New Mexico",
    );
    expect(catalogueRegionPlacement(nmArea, "Mexico")).toBe("outside");

    const va = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [
          area("mountain-project", "va", "Virginia", []),
          area("mountain-project", "wv", "West Virginia", []),
        ]),
      ],
    });
    const vaResult = await va.searchRegions("Virginia");
    expect(vaResult.regions).toHaveLength(1);
    const vaRegion = onlyRegion(vaResult);
    expect(sourceIds(vaRegion.areas)).not.toContain("wv");
    const wvArea = must(
      (await va.searchAreas("West Virginia")).areas.find((a) => sourceIds([a]).includes("wv")),
      "West Virginia",
    );
    expect(catalogueRegionPlacement(wvArea, "Virginia")).toBe("outside");
  });

  it("Outage: MP returns only Welsh crag, others throw => resolved false; healthy => resolved true", async () => {
    const outage = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [
          area("mountain-project", "107334816", "California", [
            "United Kingdom",
            "Wales",
            "South Wales",
            "Llanberis Slate Quarries",
          ]),
        ]),
        {
          providerId: "openbeta",
          search: async () => ({ candidates: [], complete: true }),
          searchAreas: async () => {
            throw new Error("boom");
          },
        },
        {
          providerId: "kaya",
          search: async () => ({ candidates: [], complete: true }),
          searchAreas: async () => {
            throw new Error("boom");
          },
        },
      ],
    });
    const out = await outage.searchRegions("California");
    expect(out.regions).toHaveLength(1);
    expect(onlyRegion(out).resolved).toBe(false);

    const healthy = new ClimbingCatalogue({ adapters: californiaAdapters });
    const ok = await healthy.searchRegions("California");
    expect(ok.regions).toHaveLength(1);
    expect(onlyRegion(ok).resolved).toBe(true);
  });

  it("Single healthy non-state match (Northern Ireland under UK) resolved true; several candidates false", async () => {
    const ni = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [
          area("mountain-project", "ni", "Northern Ireland", [
            "International",
            "Europe",
            "United Kingdom",
          ]),
        ]),
      ],
    });
    const niResult = await ni.searchRegions("Northern Ireland");
    expect(niResult.regions).toHaveLength(1);
    expect(onlyRegion(niResult).resolved).toBe(true);

    const multi = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [
          area("mountain-project", "y-np", "Yosemite", ["California"]),
          area("mountain-project", "y-sp", "Yosemite", ["International", "Europe", "Spain"]),
        ]),
      ],
    });
    const multiResult = await multi.searchRegions("Yosemite");
    expect(multiResult.regions.length).toBeGreaterThan(1);
    expect(multiResult.regions.every((r) => r.resolved === false)).toBe(true);
  });

  it("healthy adapters where one returns complete:false still give resolved true for California", async () => {
    const partial: ClimbingCatalogueAdapter = {
      providerId: "openbeta",
      search: async () => ({ candidates: [], complete: true }),
      searchAreas: async () => ({
        areas: [area("openbeta", "ob-ca", "California", ["USA"], "us-state")],
        complete: false,
      }),
    };
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [
          area("mountain-project", "mp-ca", "California", [], "us-state"),
        ]),
        partial,
      ],
    });
    const result = await catalogue.searchRegions("California");
    expect(result.complete).toBe(false);
    expect(result.regions).toHaveLength(1);
    expect(onlyRegion(result).resolved).toBe(true);
  });

  it('a country name that is also a crag name: "Turkey" still offers "Turkey Rocks"', async () => {
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [
          area("mountain-project", "turkey-rocks", "Turkey Rocks", ["Colorado", "South Platte"]),
        ]),
      ],
    });
    const result = await catalogue.searchRegions("Turkey");
    expect(sourceIds(result.regions.map((entry) => entry.region))).toEqual(["turkey-rocks"]);
    expect(onlyRegion(result).resolved).toBe(false);
    const crag = must(result.regions[0], "Turkey Rocks").region;
    expect(catalogueRegionPlacement(crag, "Turkey")).toBe("outside");
  });

  it('a theCrag area "Yosemite Valley" with ancestors [] is "inside" "Yosemite"', () => {
    const crag = {
      sources: [
        {
          attribution: { providerId: "thecrag" },
          area: { name: "Yosemite Valley", ancestors: [] },
        },
      ],
    };
    expect(catalogueRegionPlacement(crag, "Yosemite")).toBe("inside");
  });

  it('an MP area with ancestors ["International","Europe"] is "inside" "Europe"', () => {
    const europe = {
      sources: [
        {
          attribution: { providerId: "mountain-project" },
          area: { name: "Some Crag", ancestors: ["International", "Europe"] },
        },
      ],
    };
    expect(catalogueRegionPlacement(europe, "Europe")).toBe("inside");
  });

  it("China: OpenBeta PRC joins China; Taiwan not China; Laos with Lao PDR inside", async () => {
    const cn = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [
          area("mountain-project", "cn-mp", "China", ["International", "Asia"]),
        ]),
        adapter("openbeta", [
          area("openbeta", "cn-ob", "People's Republic of China", []),
          area("openbeta", "tw", "Taiwan, Province of China", []),
          area("openbeta", "cn-area", "Liming", ["People's Republic of China", "Yunnan"]),
        ]),
      ],
    });
    const cnResult = await cn.searchRegions("China");
    expect(cnResult.regions).toHaveLength(1);
    const cnRegion = onlyRegion(cnResult);
    expect(sourceIds([cnRegion.region])).toEqual(["cn-mp", "cn-ob"]);
    expect(sourceIds(cnRegion.areas)).toContain("cn-area");
    const allCn = new Set([
      ...sourceIds([cnRegion.region]),
      ...sourceIds(cnRegion.areas),
      ...sourceIds(cnRegion.unlocatedAreas),
    ]);
    expect(allCn.has("tw")).toBe(false);
    const tw = must(
      (await cn.searchAreas("China")).areas.find((a) => sourceIds([a]).includes("tw")),
      "Taiwan",
    );
    expect(catalogueRegionPlacement(tw, "China")).toBe("outside");

    const la = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [
          area("mountain-project", "la-mp", "Laos", ["International", "Asia"]),
        ]),
        adapter("openbeta", [area("openbeta", "la-ob", "Lao People's Democratic Republic", [])]),
      ],
    });
    const laResult = await la.searchRegions("Laos");
    expect(laResult.regions).toHaveLength(1);
    const laRegion = onlyRegion(laResult);
    const laOb = must(
      (await la.searchAreas("Laos")).areas.find((a) => sourceIds([a]).includes("la-ob")),
      "Lao PDR",
    );
    expect(catalogueRegionPlacement(laOb, "Laos")).toBe("inside");
    expect(sourceIds([laRegion.region])).toContain("la-mp");
  });

  it("Hong Kong: MP International > Asia > China > Hong Kong => unlocated for Hong Kong, not outside", () => {
    const hk = {
      sources: [
        {
          attribution: { providerId: "mountain-project" },
          area: {
            name: "Hong Kong",
            ancestors: ["International", "Asia", "China"],
          },
        },
      ],
    };
    expect(catalogueRegionPlacement(hk, "Hong Kong")).toBe("unlocated");
  });

  it("8a.nu Unknown > ... => unlocated for California", () => {
    const unknown = {
      sources: [
        {
          attribution: { providerId: "eight-a" },
          area: { name: "Some Crag", ancestors: ["Unknown", "Europe"] },
        },
      ],
    };
    expect(catalogueRegionPlacement(unknown, "California")).toBe("unlocated");
  });

  it("One wrapped single provider record (area shape and climb shape)", () => {
    const areaPlace = {
      sources: [
        {
          attribution: { providerId: "openbeta" },
          area: { name: "France", ancestors: [] },
        },
      ],
    };
    expect(catalogueRegionPlacement(areaPlace, "France")).toBe("inside");

    const climbPlace = {
      sources: [
        {
          attribution: { providerId: "mountain-project" },
          climb: {
            locations: [
              { name: "California", scope: "area" as const },
              { name: "Yosemite Valley", scope: "area" as const },
            ],
          },
        },
      ],
    };
    expect(catalogueRegionPlacement(climbPlace, "California")).toBe("inside");
  });

  it("Sudan excludes South Sudan", async () => {
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [
          area("mountain-project", "sd", "Sudan", ["International", "Africa"]),
          area("mountain-project", "ss", "South Sudan", ["International", "Africa"]),
        ]),
        adapter("openbeta", [area("openbeta", "ss-ob", "South Sudan", [])]),
      ],
    });
    const result = await catalogue.searchRegions("Sudan");
    expect(result.regions).toHaveLength(1);
    const region = onlyRegion(result);
    expect(sourceIds([region.region])).toContain("sd");
    const all = new Set([
      ...sourceIds([region.region]),
      ...sourceIds(region.areas),
      ...sourceIds(region.unlocatedAreas),
    ]);
    expect(all.has("ss")).toBe(false);
    expect(all.has("ss-ob")).toBe(false);

    const ss = must(
      (await catalogue.searchAreas("Sudan")).areas.find((a) => sourceIds([a]).includes("ss")),
      "South Sudan",
    );
    expect(catalogueRegionPlacement(ss, "Sudan")).toBe("outside");
  });
});
