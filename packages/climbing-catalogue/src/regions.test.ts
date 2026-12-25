// cspell:words Baja Llanberis Dreamin Patapsco Ilchester
import { describe, expect, it } from "vitest";
import { ClimbingCatalogue } from "./catalogue.ts";
import { californiaAdapters } from "./fixtures/california-region.ts";
import { areaById, must, onlyRegion, sourceIds } from "./fixtures/region-helpers.ts";
import { catalogueRegionPlacement } from "./regions.ts";

function locationName(name: string): { name: string; scope: "area" | "climb" } {
  return { name, scope: "area" };
}

function climbCandidate(
  providerId: "mountain-project" | "kaya",
  externalId: string,
  url: string,
  name: string,
  locationNames: string[],
  extra?: { grade?: string | null; kind?: "route" | "boulder" },
) {
  return {
    providerId,
    externalId,
    url,
    name,
    kind: extra?.kind ?? "route",
    setting: "outdoor" as const,
    grade: extra?.grade ?? null,
    angle: null,
    tags: [],
    locations: locationNames.map((location) => ({
      ...locationName(location),
      externalId: null,
      coordinates: null,
    })),
  };
}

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

    expect(catalogueRegionPlacement(areaById(areas, "106225181"), "California")).toBe("outside");
    expect(catalogueRegionPlacement(areaById(areas, "107778437"), "California")).toBe("outside");
    expect(catalogueRegionPlacement(areaById(areas, "107334816"), "California")).toBe("outside");
    expect(
      catalogueRegionPlacement(
        areaById(areas, "682891f3-fccd-553c-891f-b2eec8994a87"),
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
    expect(catalogueRegionPlacement(areaById(areas, "105733968"), "California")).toBe("inside");
  });

  it("Climb names: Welsh-crag/Baja outside California; real CA inside; partial KAYA unlocated", async () => {
    const catalogue = new ClimbingCatalogue({
      adapters: [
        {
          providerId: "mountain-project",
          search: async () => ({
            complete: true,
            candidates: [
              climbCandidate(
                "mountain-project",
                "106823282",
                "https://www.mountainproject.com/route/106823282/california",
                "California",
                [
                  "United Kingdom",
                  "Wales",
                  "South Wales",
                  "Llanberis Slate Quarries",
                  "California",
                ],
                { grade: "HVS 5a" },
              ),
              climbCandidate(
                "mountain-project",
                "107778595",
                "https://www.mountainproject.com/route/107778595/california-baja",
                "California",
                ["International", "North America", "Mexico", "Baja California"],
              ),
              climbCandidate(
                "mountain-project",
                "105733991",
                "https://www.mountainproject.com/route/105733991/california-dreamin",
                "California Dreamin",
                ["California", "Yosemite Valley", "El Capitan"],
                { grade: "5.10b" },
              ),
            ],
          }),
          searchAreas: async () => ({ areas: [], complete: true }),
        },
        {
          providerId: "kaya",
          search: async () => ({
            complete: true,
            candidates: [
              climbCandidate(
                "kaya",
                "kaya-ca-crack",
                "https://kaya-app.kayaclimb.com/climb/kaya-ca-crack",
                "Center route / California Crack",
                ["Yosemite Valley", "Camp 4"],
                { kind: "boulder", grade: "V0" },
              ),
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

  it('merged Hong Kong territory root and sovereign-filed path is "inside" "Hong Kong"', () => {
    const merged = {
      sources: [
        {
          attribution: { providerId: "openbeta" },
          area: { name: "Some Crag", ancestors: ["Hong Kong"] },
        },
        {
          attribution: { providerId: "mountain-project" },
          area: { name: "Some Crag", ancestors: ["International", "Asia", "China", "Hong Kong"] },
        },
      ],
    };
    expect(catalogueRegionPlacement(merged, "Hong Kong")).toBe("inside");
  });

  it("does not put a territory filed under the USA outside its own region", () => {
    const filedUnderUsa = {
      attribution: { providerId: "openbeta" },
      area: { name: "Some Crag", ancestors: ["USA", "Puerto Rico"] },
    };
    const territoryRoot = {
      attribution: { providerId: "mountain-project" },
      area: { name: "Some Crag", ancestors: ["International", "North America", "Puerto Rico"] },
    };
    expect(catalogueRegionPlacement({ sources: [filedUnderUsa] }, "Puerto Rico")).toBe("unlocated");
    expect(
      catalogueRegionPlacement({ sources: [filedUnderUsa, territoryRoot] }, "Puerto Rico"),
    ).toBe("inside");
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

  it("does not place a Mountain Project climb that only has its leaf breadcrumb", () => {
    const leafOnly = (label: string) => ({
      sources: [
        {
          attribution: { providerId: "mountain-project" },
          climb: { locations: [locationName(label)] },
        },
      ],
    });
    // Climbs cached from 0.1.12 kept the leaf alone: here a Welsh crag and a Yosemite wall.
    expect(catalogueRegionPlacement(leafOnly("California"), "California")).toBe("unlocated");
    expect(catalogueRegionPlacement(leafOnly("Northeast Face"), "California")).toBe("unlocated");
    expect(catalogueRegionPlacement(leafOnly("Yosemite Valley"), "Yosemite")).toBe("inside");
  });

  it("does not read an OpenBeta climb's lone parent name as a country", () => {
    // OpenBeta climbs without path tokens carry only their parent's name, which may be a crag.
    const climb = {
      sources: [
        {
          attribution: { providerId: "openbeta" },
          climb: { locations: [locationName("France")] },
        },
      ],
    };
    expect(catalogueRegionPlacement(climb, "France")).toBe("unlocated");
    expect(catalogueRegionPlacement(climb, "Germany")).toBe("unlocated");
  });

  /** A crag called "Wall" under the given ancestors. */
  const filed = (providerId: string, ...ancestors: string[]) => ({
    attribution: { providerId },
    area: { name: "Wall", ancestors },
  });

  it.each([
    [[filed("mountain-project", "Wyoming")], "outside"],
    [[filed("mountain-project", "Wyoming"), filed("kaya", "United States")], "outside"],
    [[filed("mountain-project", "Wyoming", "Lander"), filed("kaya", "Lander")], "outside"],
    [[filed("mountain-project", "Wyoming"), filed("openbeta", "USA", "California")], "unlocated"],
    [[filed("kaya", "United States")], "unlocated"],
  ])("places %j as %s for California", (sources, placement) => {
    expect(catalogueRegionPlacement({ sources }, "California")).toBe(placement);
  });

  it("applies the same rule to a merged climb", () => {
    const climbed = (providerId: string, ...labels: string[]) => ({
      attribution: { providerId },
      climb: { locations: labels.map(locationName) },
    });
    const sources = [
      climbed("mountain-project", "Wyoming", "Lander", "Wall"),
      climbed("kaya", "United States", "Wall"),
    ];
    expect(catalogueRegionPlacement({ sources }, "California")).toBe("outside");
  });

  it("does not let a vague country move a sovereign-filed territory outside", () => {
    const sources = [
      filed("mountain-project", "International", "Asia", "China", "Hong Kong"),
      filed("kaya", "China"),
    ];
    expect(catalogueRegionPlacement({ sources }, "Hong Kong")).toBe("unlocated");
  });
});
