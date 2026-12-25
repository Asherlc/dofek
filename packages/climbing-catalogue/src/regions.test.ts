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

function locationName(name: string): { name: string; scope: "area" | "climb" } {
  return { name, scope: "area" };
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
  const [region] = result.regions;
  if (!region) throw new Error("Expected a region.");
  return region;
}

describe("ClimbingCatalogue.searchRegions", () => {
  it("groups the California state rows into a single region", async () => {
    const result = await new ClimbingCatalogue({ adapters: californiaAdapters }).searchRegions(
      "California",
    );
    expect(result.regions).toHaveLength(1);
    const region = onlyRegion(result);
    expect(sourceIds([region.region])).toEqual([
      "105708959",
      "1e18b6dd-d8b1-5c36-b555-175190184622",
      "area:2804:united-states:california",
    ]);
  });

  it("keeps confirmed California name hits inside the state region", async () => {
    const result = await new ClimbingCatalogue({ adapters: californiaAdapters }).searchRegions(
      "California",
    );
    const region = onlyRegion(result);
    expect(sourceIds(region.areas)).toEqual([
      "0813ce6e-7c5e-5a36-b213-b73b2db08227",
      "105733968",
      "105846963",
      "106388625",
      "106997086",
      "106997098",
      "106997209",
      "108047566",
      "121801917",
      "1a8ca51c-5dce-508c-9059-0720ba2e4f13",
      "204390400",
      "3faac9c3-a97d-546f-bd17-95f0bd8f56ce",
      "682891f3-fccd-553c-891f-b2eec8994a87",
      "845d660e-22ba-57fc-99c2-c225473a186e",
      "a57ea188-9fb7-5064-8d66-8e43fd813579",
    ]);
  });

  it("keeps KAYA location-ambiguous California hits out of the region's area list", async () => {
    const result = await new ClimbingCatalogue({ adapters: californiaAdapters }).searchRegions(
      "California",
    );
    const region = onlyRegion(result);
    expect(sourceIds(region.unlocatedAreas)).toEqual(["13661", "43046", "5807", "9885"]);
  });

  it("excludes same-named places that are outside California", async () => {
    const result = await new ClimbingCatalogue({ adapters: californiaAdapters }).searchRegions(
      "California",
    );
    const region = onlyRegion(result);
    const all = new Set([
      ...sourceIds([region.region]),
      ...sourceIds(region.areas),
      ...sourceIds(region.unlocatedAreas),
    ]);
    for (const id of [
      "107334816",
      "31d5c9c7-ba8d-4c5b-b0c7-9cc04bc2e434",
      "114981639",
      "201311709",
      "d2a714c5-a8f9-559b-9194-86335d21e3aa",
      "106225181",
      "107778437",
      "105991689",
      "37913764-b07b-5876-b601-8071e59e338a",
      "105818929",
      "d43c3002-9668-522f-b8ce-5903938f637c",
      "111943770",
      "28fc1e35-8916-5f84-806f-5b1c6475192e",
      "122656825",
      "200584511",
      "47440",
      "201682473",
    ]) {
      expect(all.has(id), id).toBe(false);
    }
  });

  it("merges duplicate country rows that resolve to the same region path", async () => {
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [
          area("mountain-project", "mp-fr", "France", ["International", "Europe"]),
          area("mountain-project", "mp-fr-alps", "Alps", ["International", "Europe", "France"]),
        ]),
        adapter("openbeta", [
          area("openbeta", "ob-fr", "France", []),
          area("openbeta", "ob-fr-south", "South", ["France"]),
        ]),
      ],
    });
    const result = await catalogue.searchRegions("France");
    expect(result.regions).toHaveLength(1);
    const region = onlyRegion(result);
    expect(sourceIds([region.region])).toEqual(["mp-fr", "ob-fr"]);
    expect(sourceIds(region.areas)).toEqual(["mp-fr-alps", "ob-fr-south"]);
    expect(sourceIds(region.unlocatedAreas)).toEqual([]);
  });

  it("returns ambiguous Georgia candidates and keeps their contents separate", async () => {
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
    const regionKeys = result.regions.map((entry) => sourceIds([entry.region]).sort().join("|"));
    expect(regionKeys).toContain("8a-ga-us|mp-ga-us|ob-ga-us");
    // Both MP country entries and the no-ancestor OB row share the same qualifying
    // path ("georgia"), so they merge into one country region.
    expect(regionKeys).toContain("mp-ga-country-asia|mp-ga-country-europe|ob-ga-none");
    expect(regionKeys).not.toContain("mp-jt-crag");

    const us = result.regions.find((entry) => sourceIds([entry.region]).includes("mp-ga-us"));
    if (!us) throw new Error("Expected US Georgia region.");
    expect(sourceIds(us.areas)).toEqual(["mp-nw"]);
    const usAll = new Set([
      ...sourceIds([us.region]),
      ...sourceIds(us.areas),
      ...sourceIds(us.unlocatedAreas),
    ]);
    expect(usAll.has("mp-strait")).toBe(false);
    expect(usAll.has("mp-jt-crag")).toBe(false);
    expect(usAll.has("mp-ga-country-asia")).toBe(false);

    const country = result.regions.find((entry) =>
      sourceIds([entry.region]).includes("mp-ga-country-asia"),
    );
    if (!country) throw new Error("Expected Georgia country region.");
    const countryAll = new Set([
      ...sourceIds([country.region]),
      ...sourceIds(country.areas),
      ...sourceIds(country.unlocatedAreas),
    ]);
    expect(countryAll.has("mp-ga-us")).toBe(false);
  });

  it("ranks Yosemite National Park ahead of a same-named Spanish crag without guessing", async () => {
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [
          // A same-named Peruvian crag listed before the park: it should not outrank
          // the park once the park contains more of the named matches.
          area("mountain-project", "mp-yose-peru", "Yosemite Pequeño", [
            "International",
            "South America",
            "Peru",
            "Cusco",
          ]),
          area("mountain-project", "mp-yose-spain", "Yosemite", [
            "International",
            "Europe",
            "Spain",
            "Extremadura",
            "Valencia de Alcantera",
          ]),
          area("mountain-project", "mp-yose-np", "Yosemite National Park", ["California"]),
          area("mountain-project", "mp-yose-point", "Yosemite Point", [
            "California",
            "Yosemite National Park",
            "Yosemite Valley",
            "Valley North Side",
          ]),
          area("mountain-project", "mp-yose-slab", "Yosemite Slab", ["Illinois", "*Jackson Falls"]),
        ]),
      ],
    });
    const result = await catalogue.searchRegions("Yosemite");
    expect(result.regions.length).toBeGreaterThan(1);
    const first = onlyRegion(result);
    expect(sourceIds([first.region])).toEqual(["mp-yose-np"]);
    expect(sourceIds(first.areas)).toEqual(["mp-yose-point"]);
    const npAll = new Set([
      ...sourceIds([first.region]),
      ...sourceIds(first.areas),
      ...sourceIds(first.unlocatedAreas),
    ]);
    expect(npAll.has("mp-yose-spain")).toBe(false);
    expect(npAll.has("mp-yose-slab")).toBe(false);
    expect(npAll.has("mp-yose-peru")).toBe(false);
  });

  it("treats a no-ancestor theCrag name hit as unlocated, not a top-level region", async () => {
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [
          area("mountain-project", "mp-ga-us", "Georgia", [], "us-state"),
        ]),
        adapter("thecrag", [area("thecrag", "tc-ga-none", "Georgia", [])]),
      ],
    });
    const result = await catalogue.searchRegions("Georgia");
    expect(result.regions).toHaveLength(1);
    const region = onlyRegion(result);
    expect(sourceIds([region.region])).toEqual(["mp-ga-us"]);
    expect(sourceIds(region.unlocatedAreas)).toEqual(["tc-ga-none"]);
  });

  it("returns an exact non-region name as a candidate and leaves searchAreas unchanged", async () => {
    const hotel = area("mountain-project", "201682473", "Hotel California", [
      "International",
      "Europe",
      "France",
      "04 Northern Alps",
      "Chamonix Mont Blanc",
      "Aiguilles Rouges",
      "Planpraz",
    ]);
    const catalogue = new ClimbingCatalogue({ adapters: [adapter("mountain-project", [hotel])] });
    const regions = await catalogue.searchRegions("Hotel California");
    expect(sourceIds([onlyRegion(regions).region])).toEqual(["201682473"]);

    const areas = await catalogue.searchAreas("California");
    expect(sourceIds(areas.areas)).toEqual(["201682473"]);
  });

  it("keeps a KAYA hit with partial ancestry unlocated, but excludes a conflicting KAYA hit", async () => {
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [area("mountain-project", "mp-ca", "California", [])]),
        adapter("kaya", [
          area("kaya", "kaya-ca-corner", "California Corner", ["Berkeley"]),
          area("kaya", "kaya-victoria", "California Boulders", ["Canada", "Victoria"]),
        ]),
      ],
    });
    const result = await catalogue.searchRegions("California");
    const region = onlyRegion(result);
    expect(sourceIds(region.unlocatedAreas)).toEqual(["kaya-ca-corner"]);
    const all = new Set([
      ...sourceIds([region.region]),
      ...sourceIds(region.areas),
      ...sourceIds(region.unlocatedAreas),
    ]);
    expect(all.has("kaya-victoria")).toBe(false);
  });

  it("keeps an ordinary OpenBeta name hit with missing ancestry as a candidate", async () => {
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", [area("openbeta", "ob-yose", "Yosemite", [])]),
        adapter("mountain-project", [
          area("mountain-project", "mp-yose-np", "Yosemite National Park", ["California"]),
        ]),
      ],
    });
    const result = await catalogue.searchRegions("Yosemite");
    const regionIds = result.regions.map((entry) => sourceIds([entry.region]));
    expect(regionIds).toContainEqual(["ob-yose"]);
    expect(regionIds).toContainEqual(["mp-yose-np"]);
  });

  it("treats missing OpenBeta ancestry as unknown, not evidence of being elsewhere", async () => {
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [area("mountain-project", "mp-ca", "California", [])]),
        adapter("openbeta", [area("openbeta", "ob-ca-wall", "California Wall", [])]),
      ],
    });
    const result = await catalogue.searchRegions("California");
    const region = onlyRegion(result);
    expect(sourceIds(region.unlocatedAreas)).toEqual(["ob-ca-wall"]);
    expect(sourceIds(region.areas)).toEqual([]);
  });

  it("keeps conflicting observations unlocated when they collapse into one item", async () => {
    const openBetaUsa: ClimbingCatalogueAdapter = {
      adapterId: "openbeta-usa",
      providerId: "openbeta",
      search: async () => ({ candidates: [], complete: true }),
      searchAreas: async () => ({
        areas: [area("openbeta", "ob-ca-wall", "California Wall", ["USA", "California"])],
        complete: true,
      }),
    };
    const openBetaNevada: ClimbingCatalogueAdapter = {
      adapterId: "openbeta-nevada",
      providerId: "openbeta",
      search: async () => ({ candidates: [], complete: true }),
      searchAreas: async () => ({
        areas: [area("openbeta", "ob-ca-wall", "California Wall", ["USA", "Nevada"])],
        complete: true,
      }),
    };
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [area("mountain-project", "mp-ca", "California", [])]),
        openBetaUsa,
        openBetaNevada,
      ],
    });
    const result = await catalogue.searchRegions("California");
    const region = onlyRegion(result);
    // The two observations share provider+externalId, so they group into one item.
    expect(region.unlocatedAreas).toHaveLength(1);
    const [unlocated] = region.unlocatedAreas;
    if (!unlocated) throw new Error("Expected an unlocated area.");
    expect(
      unlocated.sources.map(
        (source) => `${source.attribution.providerId}:${source.area.externalId}`,
      ),
    ).toEqual(["openbeta:ob-ca-wall", "openbeta:ob-ca-wall"]);
    expect(sourceIds(region.areas)).toEqual([]);
  });
});

describe("catalogueRegionPlacement", () => {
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

    expect(
      catalogueRegionPlacement(
        must(
          areas.find((areaItem) => sourceIds([areaItem]).includes("106225181")),
          "Baja California MP",
        ),
        "California",
      ),
    ).toBe("outside");
    expect(
      catalogueRegionPlacement(
        must(
          areas.find((areaItem) => sourceIds([areaItem]).includes("107778437")),
          "Baja California OB",
        ),
        "California",
      ),
    ).toBe("outside");
    expect(
      catalogueRegionPlacement(
        must(
          areas.find((areaItem) => sourceIds([areaItem]).includes("107334816")),
          "Welsh crag",
        ),
        "California",
      ),
    ).toBe("outside");
    expect(
      catalogueRegionPlacement(
        must(
          areas.find((areaItem) =>
            sourceIds([areaItem]).includes("682891f3-fccd-553c-891f-b2eec8994a87"),
          ),
          "CA area",
        ),
        "California",
      ),
    ).toBe("inside");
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
    ).toBe("outside");
    expect(
      catalogueRegionPlacement(
        must(
          areas.find((areaItem) => sourceIds([areaItem]).includes("105733968")),
          "Yosemite Valley",
        ),
        "California",
      ),
    ).toBe("inside");
  });

  it("Climb names: Welsh-crag/Baja outside California; real CA inside; partial KAYA unlocated", async () => {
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
      climbs.find((climbItem) => climbItem.climb.url.includes("106823282")),
      "Welsh climb",
    );
    expect(catalogueRegionPlacement(welsh, "California")).toBe("outside");

    const baja = must(
      climbs.find((climbItem) =>
        climbItem.climb.url.includes("mountainproject.com/route/107778595"),
      ),
      "Baja climb",
    );
    expect(catalogueRegionPlacement(baja, "California")).toBe("outside");

    const realCa = must(
      climbs.find((climbItem) =>
        climbItem.climb.url.includes("mountainproject.com/route/105733991"),
      ),
      "CA climb",
    );
    expect(catalogueRegionPlacement(realCa, "California")).toBe("inside");

    const kayaPartial = must(
      climbs.find(
        (climbItem) =>
          climbItem.climb.providerId === "kaya" &&
          climbItem.climb.name === "Center route / California Crack",
      ),
      "KAYA partial climb",
    );
    expect(catalogueRegionPlacement(kayaPartial, "California")).toBe("unlocated");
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
            ].map(locationName),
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
            locations: ["Maryland", "Patapsco Valley State Park", "Ilchester"].map(locationName),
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
            locations: ["Yosemite Valley", "Camp 4", "Camp 4 Columbia"].map(locationName),
          },
        },
      ],
    };
    expect(catalogueRegionPlacement(kaya, "Yosemite")).toBe("inside");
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
            locations: [locationName("California"), locationName("Yosemite Valley")],
          },
        },
      ],
    };
    expect(catalogueRegionPlacement(climbPlace, "California")).toBe("inside");
  });
});

describe("searchRegions resolved and country names", () => {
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
    expect(result.regions.every((regionEntry) => regionEntry.resolved === true)).toBe(true);

    const us = must(
      result.regions.find((regionEntry) => sourceIds([regionEntry.region]).includes("mp-ga-us")),
      "US Georgia",
    );
    expect(sourceIds(us.areas)).toContain("mp-nw");
    const gaAreas = (await catalogue.searchAreas("Georgia")).areas;
    expect(
      catalogueRegionPlacement(
        must(
          gaAreas.find((areaItem) => sourceIds([areaItem]).includes("mp-nw")),
          "NW Georgia",
        ),
        "Georgia",
      ),
    ).toBe("inside");
    const strait = must(
      gaAreas.find((areaItem) => sourceIds([areaItem]).includes("mp-strait")),
      "Strait",
    );
    const jtCrag = must(
      gaAreas.find((areaItem) => sourceIds([areaItem]).includes("mp-jt-crag")),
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
      (await mx.searchAreas("New Mexico")).areas.find((areaItem) =>
        sourceIds([areaItem]).includes("nm"),
      ),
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
      (await va.searchAreas("West Virginia")).areas.find((areaItem) =>
        sourceIds([areaItem]).includes("wv"),
      ),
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
    expect(multiResult.regions.every((regionEntry) => regionEntry.resolved === false)).toBe(true);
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
      (await cn.searchAreas("China")).areas.find((areaItem) =>
        sourceIds([areaItem]).includes("tw"),
      ),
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
      (await la.searchAreas("Laos")).areas.find((areaItem) =>
        sourceIds([areaItem]).includes("la-ob"),
      ),
      "Lao PDR",
    );
    expect(catalogueRegionPlacement(laOb, "Laos")).toBe("inside");
    expect(sourceIds([laRegion.region])).toContain("la-mp");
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
      (await catalogue.searchAreas("Sudan")).areas.find((areaItem) =>
        sourceIds([areaItem]).includes("ss"),
      ),
      "South Sudan",
    );
    expect(catalogueRegionPlacement(ss, "Sudan")).toBe("outside");
  });
});
