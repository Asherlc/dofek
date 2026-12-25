import { describe, expect, it } from "vitest";
import { ClimbingCatalogue } from "./catalogue.ts";
import type { ClimbingCatalogueAdapter } from "./contracts.ts";
import { californiaAdapters } from "./fixtures/california-region.ts";

type Area = import("./contracts.ts").CatalogueAreaResult["areas"][number];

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

type RegionEntry = {
  region: { sources: readonly { area: { externalId: string } }[] };
  areas: Array<{ sources: readonly { area: { externalId: string } }[] }>;
  unlocatedAreas: Array<{ sources: readonly { area: { externalId: string } }[] }>;
};

function sourceIds(items: { sources: readonly { area: { externalId: string } }[] }[]): string[] {
  return items.flatMap((item) => item.sources.map((source) => source.area.externalId)).sort();
}

function onlyRegion(result: { regions: RegionEntry[] }): RegionEntry {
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
        adapter("mountain-project", [
          area("mountain-project", "mp-ca", "California", []),
          area("mountain-project", "mp-ca-wall", "California Wall", ["California"]),
        ]),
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
    // The other guide's agreed path stays confirmed rather than joining the disputed entry.
    expect(sourceIds(region.areas)).toEqual(["mp-ca-wall"]);
  });

  it("offers a place two guides file under the same path once", async () => {
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("mountain-project", [
          {
            ...area("mountain-project", "mp-yv", "Yosemite Valley", [
              "California",
              "Yosemite National Park",
            ]),
            // The guides' real pins are 1.7 km apart, so proximity does not join them.
            coordinates: { latitude: 37.72349, longitude: -119.63452 },
          },
          area("mountain-project", "mp-el-cap", "El Cap Boulders", [
            "California",
            "Yosemite National Park",
            "Yosemite Valley",
          ]),
        ]),
        adapter("openbeta", [
          {
            ...area("openbeta", "ob-yv", "Yosemite Valley", [
              "USA",
              "California",
              "Yosemite National Park",
            ]),
            coordinates: { latitude: 37.72807, longitude: -119.61611 },
          },
          area("openbeta", "ob-el-cap", "El Cap Boulders", [
            "USA",
            "California",
            "Yosemite National Park",
            "Yosemite Valley",
          ]),
        ]),
      ],
    });
    const result = await catalogue.searchRegions("Yosemite");
    expect(result.regions).toHaveLength(1);
    const region = onlyRegion(result);
    expect(sourceIds([region.region])).toEqual(["mp-yv", "ob-yv"]);
    expect(region.areas).toHaveLength(1);
    expect(sourceIds(region.areas)).toEqual(["mp-el-cap", "ob-el-cap"]);
  });

  it("never merges same-named places without a full path", async () => {
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("kaya", [area("kaya", "kaya-yw", "Yosemite Wall", ["Berkeley"])]),
        adapter("thecrag", [area("thecrag", "tc-yw", "Yosemite Wall", [])]),
      ],
    });
    const result = await catalogue.searchRegions("Yosemite");
    expect(result.regions).toHaveLength(2);
    expect(result.regions.map((entry) => sourceIds([entry.region]).sort())).toEqual([
      ["kaya-yw"],
      ["tc-yw"],
    ]);
  });

  it("keeps two places from one guide apart", async () => {
    const catalogue = new ClimbingCatalogue({
      adapters: [
        adapter("openbeta", [
          area("openbeta", "ob-1", "Yosemite Slab", ["USA", "California"]),
          area("openbeta", "ob-2", "Yosemite Slab", ["USA", "California"]),
        ]),
        adapter("mountain-project", [
          area("mountain-project", "mp-1", "Yosemite Slab", ["California"]),
        ]),
        adapter("eight-a", [
          area("eight-a", "8a-1", "Yosemite Slab", ["United States of America", "California"]),
        ]),
      ],
    });
    const result = await catalogue.searchRegions("Yosemite");
    expect(result.regions).toHaveLength(3);
    const byIds = result.regions.map((entry) => sourceIds([entry.region]).sort());
    expect(byIds).toContainEqual(["8a-1", "mp-1"]);
    expect(byIds).toContainEqual(["ob-1"]);
    expect(byIds).toContainEqual(["ob-2"]);
  });

  it("merges an entry that already holds two sources from one guide", async () => {
    const openBetaA: ClimbingCatalogueAdapter = {
      adapterId: "openbeta-a",
      providerId: "openbeta",
      search: async () => ({ candidates: [], complete: true }),
      searchAreas: async () => ({
        areas: [area("openbeta", "ob-1", "Yosemite Slab", ["USA", "California"])],
        complete: true,
      }),
    };
    const openBetaB: ClimbingCatalogueAdapter = {
      adapterId: "openbeta-b",
      providerId: "openbeta",
      search: async () => ({ candidates: [], complete: true }),
      searchAreas: async () => ({
        areas: [area("openbeta", "ob-1", "Yosemite Slab", ["USA", "California"])],
        complete: true,
      }),
    };
    const catalogue = new ClimbingCatalogue({
      adapters: [
        openBetaA,
        openBetaB,
        adapter("mountain-project", [
          area("mountain-project", "mp-1", "Yosemite Slab", ["California"]),
        ]),
      ],
    });
    const result = await catalogue.searchRegions("Yosemite");
    expect(result.regions).toHaveLength(1);
    const region = onlyRegion(result);
    expect(region.region.sources).toHaveLength(3);
    expect(sourceIds([region.region])).toEqual(["mp-1", "ob-1", "ob-1"]);
  });
});
