import { describe, expect, it } from "vitest";
import type { ClimbingCatalogueArea, ClimbingCatalogueAreaSource } from "./catalogue.ts";
import type { CatalogueAreaResult, CatalogueProviderId } from "./contracts.ts";
import { area as fixtureArea } from "./fixtures/test-helpers.ts";
import { addNestedChildPaths } from "./nested-child-paths.ts";

// cspell:words calanques
const point = { latitude: 37.89, longitude: -122.26 };

function source(
  providerId: CatalogueProviderId,
  externalId: string,
  name: string,
  ancestors: string[],
  coordinates: CatalogueAreaResult["areas"][number]["coordinates"] = point,
  childAreasCount?: number,
): ClimbingCatalogueAreaSource {
  const area = {
    ...fixtureArea(providerId, externalId, name, ancestors, coordinates),
    ...(childAreasCount === undefined ? {} : { childAreasCount }),
  };
  return {
    area,
    attribution: { providerId, externalId, url: area.url, sourceLabel: providerId },
  };
}

function grouped(...sources: ClimbingCatalogueAreaSource[]): ClimbingCatalogueArea {
  const primary = sources[0];
  if (!primary) throw new Error("Expected at least one area source.");
  return { area: primary.area, attribution: primary.attribution, sources };
}

function child(
  providerId: CatalogueProviderId,
  id: string,
  name: string,
  ancestors: string[],
  coordinates: CatalogueAreaResult["areas"][number]["coordinates"] = point,
  childAreasCount?: number,
) {
  return grouped(source(providerId, id, name, ancestors, coordinates, childAreasCount));
}

function hit(id: string, name: string, ancestors: string[], coordinates = point) {
  return fixtureArea("mountain-project", id, name, ancestors, coordinates);
}

describe("addNestedChildPaths", () => {
  it.each(["truncated", "unverified"] as const)(
    "uses only exact hits from a %s batch",
    async (coverage) => {
      const park = child("mountain-project", "park", "Granite Ridge Park", ["Town"], null, 4);
      const ridge = child("openbeta", "ridge", "Granite Ridge", ["Town"]);
      const hill = child("kaya", "hill", "Quartz Hill", ["Town"]);
      const leaf = child("eight-a", "leaf", "Long Traverse", ["Town"]);
      const result = await addNestedChildPaths([park, ridge, hill, leaf], async () => ({
        areas: [
          hit("park", "Granite Ridge Park", ["Town"]),
          hit("boulders", "Quartz Hill Boulders", ["Town", "Granite Ridge Park"]),
          hit("traverse", "Long Traverse", ["Town", "Granite Ridge Park"]),
        ],
        complete: false,
        coverage,
      }));
      expect(result).toEqual([park, ridge, hill, { ...leaf, nestedPath: ["Granite Ridge Park"] }]);
    },
  );

  it("scopes only batches with a pinned sibling candidate and a shared safe public parent", async () => {
    const queryFor = async (
      parent: string,
      locality: string,
      name = "Granite Ridge",
      pinned = true,
    ) => {
      const rows = [
        child("mountain-project", "park", "Granite Ridge Park", [parent], null, 3),
        child("openbeta", "ridge", name, ["USA", locality], pinned ? point : null),
        child("kaya", "hill", "Quartz Hill", ["USA", locality]),
        child("thecrag", "private", "Private Wall", ["Private Town"]),
      ];
      const queries: string[] = [];
      await addNestedChildPaths(rows, async (query) => {
        queries.push(query);
        return { areas: [], complete: true };
      });
      return queries;
    };
    const plain = '"granite ridge" | "quartz hill"';
    expect(await queryFor("Glen / Valley", "GLEN VALLEY")).toEqual([`(${plain}) +"glen valley"`]);
    expect(await queryFor("Glen Valley", "Other Valley")).toEqual([plain]);
    expect(await queryFor("Main Wall", "Main Wall")).toEqual([plain]);
    expect(await queryFor("x".repeat(61), "x".repeat(61))).toEqual([plain]);
    expect(await queryFor("Colorado", "Colorado", "Granite Ridge", false)).toEqual([plain]);
    expect(await queryFor("Glen Valley", "Glen Valley", "Slate Ridge")).toEqual([
      '"quartz hill" | "slate ridge"',
    ]);
  });

  it("leaves a mixed-parent batch unscoped even when one sibling agrees", async () => {
    const park = child("mountain-project", "park", "Granite Ridge Park", ["Town"], null, 4);
    const ridge = child("openbeta", "ridge", "Granite Ridge", ["Town"]);
    const queries: string[] = [];
    for (const other of [
      child("kaya", "hill", "Quartz Hill", ["Other Town"]),
      child("mountain-project", "hill", "Quartz Hill", ["Other Town"], null, 2),
    ]) {
      await addNestedChildPaths([park, ridge, other], async (query) => {
        queries.push(query);
        return { areas: [], complete: true };
      });
    }
    expect(queries).toEqual(['"granite ridge" | "quartz hill"', '"granite ridge"']);
  });

  it("rejects a sibling alias with a shared guide or conflicting higher ancestry", async () => {
    const path = ["Colorado", "Town"];
    const park = source("mountain-project", "park", "Granite Ridge Park", path, null, 4);
    const ridge = child("openbeta", "ridge", "Granite Ridge", path);
    const sameGuide = source("openbeta", "other", "Granite Ridge Park", path);
    const discover = async (sibling: ClimbingCatalogueArea, ancestors: string[]) =>
      addNestedChildPaths([sibling, ridge], async () => ({
        areas: [hit("park", "Granite Ridge Park", ancestors)],
        complete: true,
      }));
    const shared = grouped(park, sameGuide);
    expect(await discover(shared, path)).toEqual([shared, ridge]);
    const listed = grouped(park);
    expect(await discover(listed, ["Utah", "Town"])).toEqual([listed, ridge]);
    expect(await discover(listed, path)).toEqual([
      { ...listed, sources: [park, ...ridge.sources] },
    ]);
  });

  it("requires all unpinned sources to agree on country and region", async () => {
    const parent = child("mountain-project", "range", "Front Range", ["Colorado"], null, 3);
    const first = source("eight-a", "peak", "Granite Peak", ["USA", "Colorado"], null);
    const queries: string[] = [];
    for (const path of [
      ["Canada", "Colorado"],
      ["USA", "Utah"],
      ["USA", "Colorado", "Town"],
    ]) {
      const leaf = grouped(first, source("kaya", "other", "Granite Peak", path, null));
      const rows = await addNestedChildPaths([parent, leaf], async (query) => {
        queries.push(query);
        return {
          areas: [hit("peak", "Granite Peak", ["Colorado", "Front Range"])],
          complete: true,
        };
      });
      expect(rows).toEqual([parent, leaf]);
    }
    expect(queries).toEqual([]);
  });

  it("combines a pinned sibling alias only with a unique listed guide ID", async () => {
    const park = child("mountain-project", "park", "Granite Ridge Park", ["Town"], null, 4);
    const leaf = child("openbeta", "ridge", "Granite Ridge", ["World", "Town"]);
    const near = hit("park", "Granite Ridge Park", ["Town"]);
    const discover = (...areas: CatalogueAreaResult["areas"]) =>
      addNestedChildPaths([leaf, park], async () => ({ areas, complete: true }));
    const combined = await discover(near);
    expect(combined.map((row) => row.sources.map((member) => member.area.externalId))).toEqual([
      ["park", "ridge"],
    ]);
    expect(await discover({ ...near, externalId: "another" })).toEqual([leaf, park]);
    expect(
      await discover({ ...near, coordinates: { latitude: 37.9, longitude: -122.26 } }),
    ).toEqual([leaf, park]);
    expect(await discover(near, { ...near, externalId: "another" })).toEqual([leaf, park]);
    expect(await discover({ ...near, ancestors: ["Another Town"] })).toEqual([leaf, park]);
    expect(
      await discover(near, hit("ridge", "Granite Ridge", ["Town", "Granite Ridge Park"])),
    ).toEqual([{ ...leaf, nestedPath: ["Granite Ridge Park"] }, park]);
  });

  it("keeps a named rock inside its park and a distinct guide alias at its own pin", async () => {
    const parent = child("mountain-project", "park", "Mortar Rock Park", ["Berkeley"], null, 3);
    const rock = child("openbeta", "rock", "Mortar Rock", ["Berkeley"]);
    const ridge = child("mountain-project", "peak", "Grizzly Peak Boulders", ["Berkeley"], null, 7);
    const alias = child("kaya", "alias", "Grizzly Peak", ["Berkeley"]);
    const result = await addNestedChildPaths([parent, rock, ridge, alias], async () => ({
      areas: [
        hit("park", "Mortar Rock Park", ["Berkeley"]),
        hit("stone", "Mortar Rock", ["Berkeley", "Mortar Rock Park"]),
        hit("peak", "Grizzly Peak Boulders", ["Berkeley"]),
      ],
      complete: true,
    }));
    expect(result).toEqual([
      parent,
      { ...rock, nestedPath: ["Mortar Rock Park"] },
      { ...ridge, sources: [...ridge.sources, ...alias.sources] },
    ]);
  });

  it("requires rooted regional evidence for a shortened park name without a pin", async () => {
    const parent = child("mountain-project", "range", "Front Range", ["Colorado"], null, 4);
    const park = child("eight-a", "park", "Granite Gardens", ["USA", "Colorado"], null);
    const result = await addNestedChildPaths([parent, park], async () => ({
      areas: [hit("garden", "Granite Gardens State Park", ["Colorado", "Front Range"])],
      complete: true,
    }));
    expect(result[1]?.nestedPath).toEqual(["Front Range"]);
  });

  it("places unpinned children only under a unique path in the same rooted region", async () => {
    const parent = child("mountain-project", "parent", "Front Range", ["Colorado"], null, 4);
    const leaf = child(
      "eight-a",
      "leaf",
      "Granite Gardens",
      ["United States of America", "Colorado"],
      null,
    );
    const foreign = child("kaya", "other", "Blue Cliffs", ["Canada", "Colorado"], null);
    const disputed = child("kaya", "twin", "Twin Lakes", ["United States", "Colorado"], null);
    const result = await addNestedChildPaths([parent, leaf, foreign, disputed], async () => ({
      areas: [
        hit("other-state", "Granite Gardens", ["Utah", "Front Range"]),
        hit("gardens", "Granite Gardens", ["Colorado", "Front Range", "Boulder"]),
        hit("cliffs", "Blue Cliffs", ["Colorado", "Front Range"]),
        hit("twin-one", "Twin Lakes", ["Colorado", "Front Range"]),
        hit("twin-two", "Twin Lakes", ["Colorado", "Other Range"]),
      ],
      complete: false,
      coverage: "truncated",
    }));
    expect(result.map((row) => row.nestedPath)).toEqual([
      undefined,
      ["Front Range", "Boulder"],
      undefined,
      undefined,
    ]);
  });

  it("uses the same hierarchy rules for unpinned children outside the US", async () => {
    const parent = child(
      "mountain-project",
      "parent",
      "West Coast",
      ["International", "Europe", "France", "Brittany"],
      null,
      3,
    );
    const leaf = child("kaya", "leaf", "Mt Blanc", ["France", "Brittany"], null);
    const result = await addNestedChildPaths([parent, leaf], async () => ({
      areas: [
        hit("peak", "Mount Blanc", ["International", "Europe", "France", "Brittany", "West Coast"]),
      ],
      complete: true,
    }));
    expect(result[1]?.nestedPath).toEqual(["West Coast"]);
  });

  it("adds exact nearby paths across regions and accepts a truncated positive", async () => {
    const parent = child(
      "mountain-project",
      "bay",
      "San Francisco Bay Area",
      ["California"],
      point,
      5,
    );
    const berkeley = child("openbeta", "berkeley", "Berkeley", ["USA", "California"]);
    const queries: string[] = [];
    const result = await addNestedChildPaths([parent, berkeley], async (query) => {
      queries.push(query);
      return {
        areas: [
          hit("mp-berkeley", "Berkeley", ["California", "San Francisco Bay Area", "East Bay Area"]),
        ],
        complete: false,
        coverage: "truncated",
      };
    });
    expect(queries).toEqual(['"berkeley"']);
    expect(result[1]?.nestedPath).toEqual(["San Francisco Bay Area", "East Bay Area"]);
  });

  it("keeps a one-segment path for Camp Dick under Lyons, Colorado", async () => {
    const parent = child("mountain-project", "lyons", "Lyons", ["Colorado"], point, 4);
    const campDick = child("openbeta", "camp-dick", "Camp Dick", ["USA", "Colorado"]);
    const result = await addNestedChildPaths([parent, campDick], async () => ({
      areas: [hit("mp-camp-dick", "Camp Dick", ["Colorado", "Lyons"])],
      complete: true,
    }));
    expect(result[1]?.nestedPath).toEqual(["Lyons"]);
  });

  it("uses actual parent ancestry outside the US", async () => {
    const parent = child(
      "mountain-project",
      "provence",
      "Provence",
      ["Europe", "France"],
      point,
      4,
    );
    const calanques = child("eight-a", "calanques", "Calanques", ["Europe", "France"]);
    const result = await addNestedChildPaths([parent, calanques], async () => ({
      areas: [hit("mp-calanques", "Calanques", ["Europe", "France", "Provence", "Les Calanques"])],
      complete: true,
    }));
    expect(result[1]?.nestedPath).toEqual(["Provence", "Les Calanques"]);
  });

  it("requires one actual listed parent path", async () => {
    const firstParent = child("mountain-project", "parent-one", "Parent", ["Region"], point, 5);
    const secondParent = child("mountain-project", "parent-two", "Parent", ["Region"], point, 5);
    const leaf = child("openbeta", "leaf", "Leaf Crag", ["World", "Region"]);
    const hitResult = async () => ({
      areas: [hit("mp-leaf", "Leaf Crag", ["Region", "Parent", "Subarea"])],
      complete: true,
    });
    expect((await addNestedChildPaths([firstParent, leaf], hitResult))[1]?.nestedPath).toEqual([
      "Parent",
      "Subarea",
    ]);
    expect(
      (await addNestedChildPaths([firstParent, secondParent, leaf], hitResult))[2]?.nestedPath,
    ).toBeUndefined();
    const unrelated = child("mountain-project", "other", "Other Parent", ["Region"], point, 5);
    expect(
      (await addNestedChildPaths([unrelated, leaf], hitResult))[1]?.nestedPath,
    ).toBeUndefined();
    expect(
      (
        await addNestedChildPaths([firstParent, leaf], async () => ({
          areas: [hit("wrong-prefix", "Leaf Crag", ["Region", "Other Parent", "Subarea"])],
          complete: true,
        }))
      )[1]?.nestedPath,
    ).toBeUndefined();
    for (const ancestors of [
      ["Region", "Parent", "Parent"],
      ["Region", "Parent", "Leaf Crag"],
    ])
      expect(
        (
          await addNestedChildPaths([firstParent, leaf], async () => ({
            areas: [hit("invalid-path", "Leaf Crag", ancestors)],
            complete: true,
          }))
        )[1]?.nestedPath,
      ).toBeUndefined();
  });

  it("skips batches without a positive Mountain Project parent", async () => {
    const leaf = child("openbeta", "leaf", "Distinct Crag", ["World", "Region"]);
    const noCount = child("mountain-project", "parent", "Parent", ["Region"], point, 0);
    const otherProvider = child("openbeta", "other-parent", "Parent", ["Region"], point, 5);
    let calls = 0;
    const search = async () => {
      calls++;
      return { areas: [], complete: true };
    };
    await addNestedChildPaths([noCount, leaf], search);
    await addNestedChildPaths([otherProvider, leaf], search);
    expect(calls).toBe(0);
  });

  it("batches only distinct, safe, located child names", async () => {
    const at = (latitude: number) => ({ latitude, longitude: -122.26 });
    const parent = child("mountain-project", "parent", "Parent", ["Region"], point, 5);
    const mixedMountainProject = grouped(
      source("openbeta", "mixed-mp", "Mixed MP", ["World", "Region"], at(37.895)),
      source("mountain-project", "mixed-mp", "Mixed MP", ["Region"], at(37.895)),
    );
    const mixedCrag = grouped(
      source("openbeta", "mixed-crag", "Mixed Crag", ["World", "Region"], at(37.896)),
      source("thecrag", "mixed-crag", "Mixed Crag", ["World", "Region"], at(37.896)),
    );
    const rows = [
      child("openbeta", "safe", "Safe / Crag", ["World", "Region"], at(37.89)),
      child("eight-a", "another", "Another Crag", ["World", "Region"], at(37.891)),
      child("kaya", "sixty", "x".repeat(60), ["World", "Region"], at(37.892)),
      child("kaya", "generic", "Area", ["World", "Region"], at(37.893)),
      child("openbeta", "no-pin", "Missing Coordinates", ["World", "Region"], null),
      child("openbeta", "sixty-one", "y".repeat(61), ["World", "Region"], at(37.894)),
      mixedMountainProject,
      child("thecrag", "private", "Private Crag", ["World", "Region"], at(37.8955)),
      mixedCrag,
      child("openbeta", "duplicate-one", "Duplicate Name", ["World", "Region"], at(37.897)),
      child("openbeta", "duplicate-two", "Duplicate Name", ["World", "Region"], at(37.898)),
    ];
    const queries: string[] = [];
    await addNestedChildPaths([parent, ...rows], async (query) => {
      queries.push(query);
      return { areas: [], complete: true };
    });
    expect(queries).toEqual([`"${"x".repeat(60)}" | "another crag" | "safe crag"`]);
  });

  it("filters by locality before rejecting multiple nearby hit IDs", async () => {
    const parent = child("mountain-project", "parent", "Parent", ["Region"], point, 5);
    const leaf = child("openbeta", "leaf", "Leaf Crag", ["World", "Region"]);
    const discover = (hits: ReturnType<typeof hit>[]) =>
      addNestedChildPaths([parent, leaf], async () => ({ areas: hits, complete: true }));
    expect(
      (
        await discover([
          hit("one", "Leaf Crag", ["Region", "Parent", "Subarea"]),
          hit("two", "Leaf Crag", ["Region", "Parent", "Subarea"]),
        ])
      )[1]?.nestedPath,
    ).toBeUndefined();
    expect(
      (
        await discover([
          hit("near", "Leaf Crag", ["Region", "Parent", "Subarea"]),
          hit("far", "Leaf Crag", ["Region", "Parent", "Subarea"], {
            latitude: 40,
            longitude: -122,
          }),
        ])
      )[1]?.nestedPath,
    ).toEqual(["Parent", "Subarea"]);
    expect(
      (
        await discover([
          hit("far", "Leaf Crag", ["Region", "Parent", "Subarea"], {
            latitude: 40,
            longitude: -122,
          }),
        ])
      )[1]?.nestedPath,
    ).toBeUndefined();
  });

  it("rejects same-ID conflicting ancestry in either order and accepts repeated identical hits", async () => {
    const parent = child("mountain-project", "parent", "Parent", ["Region"], point, 5);
    const leaf = child("openbeta", "leaf", "Leaf Crag", ["World", "Region"]);
    const first = hit("same-id", "Leaf Crag", ["Region", "Parent", "First Path"]);
    const second = hit("same-id", "Leaf Crag", ["Region", "Parent", "Other Path"]);
    const discover = (hits: ReturnType<typeof hit>[], complete = true) =>
      addNestedChildPaths([parent, leaf], async () => ({
        areas: hits,
        complete,
        ...(complete ? {} : { coverage: "truncated" as const }),
      }));
    expect((await discover([first, second]))[1]?.nestedPath).toBeUndefined();
    expect((await discover([second, first]))[1]?.nestedPath).toBeUndefined();
    const distantSameId = hit("same-id", "Leaf Crag", second.ancestors, {
      latitude: 40,
      longitude: -122,
    });
    expect((await discover([first, distantSameId]))[1]?.nestedPath).toEqual([
      "Parent",
      "First Path",
    ]);
    expect((await discover([first, first], false))[1]?.nestedPath).toEqual([
      "Parent",
      "First Path",
    ]);
  });

  it("rejects duplicate listed names and conflicting grouped pins", async () => {
    const parent = child("mountain-project", "parent", "Parent", ["Region"], point, 5);
    const duplicateLeaves = [
      child("openbeta", "one", "Leaf Crag", ["World", "Region"]),
      child("openbeta", "two", "Leaf Crag", ["World", "Region"]),
    ];
    let calls = 0;
    expect(
      (
        await addNestedChildPaths([parent, ...duplicateLeaves], async () => {
          calls++;
          return { areas: [hit("hit", "Leaf Crag", ["Region", "Parent"])], complete: true };
        })
      )
        .slice(1)
        .every((area) => !area.nestedPath),
    ).toBe(true);
    expect(calls).toBe(0);

    const conflicting = grouped(
      source("openbeta", "shared", "Leaf Crag", ["World", "Region"], point),
      source("openbeta", "shared", "Leaf Crag", ["World", "Region"], {
        latitude: 37.94,
        longitude: -122.26,
      }),
    );
    const result = await addNestedChildPaths([parent, conflicting], async () => ({
      areas: [hit("near-one-pin", "Leaf Crag", ["Region", "Parent"])],
      complete: true,
    }));
    expect(result[1]?.nestedPath).toBeUndefined();
  });

  it("skips private and repeated-placeholder pins and isolates failed batches", async () => {
    const parent = child("mountain-project", "parent", "Parent", ["Region"], point, 5);
    const privateArea = grouped(
      source("openbeta", "public", "Public Crag", ["World", "Region"]),
      source("thecrag", "private", "Public Crag", ["World", "Region"]),
    );
    let calls = 0;
    await addNestedChildPaths([parent, privateArea], async () => {
      calls++;
      return { areas: [], complete: true };
    });
    expect(calls).toBe(0);

    const placeholders = ["One Crag", "Two Crag", "Three Crag"].map((name, index) =>
      child("openbeta", `placeholder-${index}`, name, ["World", "Region"]),
    );
    const generic = child("openbeta", "generic", "Area", ["World", "Region"], {
      latitude: 37.9,
      longitude: -122.26,
    });
    await addNestedChildPaths([parent, ...placeholders], async () => {
      calls++;
      return { areas: [], complete: true };
    });
    expect(calls).toBe(0);
    await addNestedChildPaths([parent, generic], async () => {
      calls++;
      return { areas: [], complete: true };
    });
    expect(calls).toBe(0);

    const valid = child("openbeta", "leaf", "Leaf Crag", ["World", "Region"]);
    const result = await addNestedChildPaths([parent, valid], async () => {
      throw new Error("failed ancestry batch");
    });
    expect(result[1]?.nestedPath).toBeUndefined();
  });

  it("queries the same batches and finds the same paths after a cache reorders children", async () => {
    const parent = child("mountain-project", "parent", "Front Range", ["Colorado"], null, 5);
    const names = [
      "Zircon",
      "Aspen",
      ...Array.from({ length: 12 }, (_, index) => `Blue Ridge ${index}`),
    ];
    const leaves = names.map((name) => child("eight-a", name, name, ["USA", "Colorado"], null));
    async function discover(rows: ClimbingCatalogueArea[]) {
      const queries: string[] = [];
      const result = await addNestedChildPaths([parent, ...rows], async (query) => {
        queries.push(query);
        const areas = query.includes('"zircon"')
          ? [hit("peak", "Zircon", ["Colorado", "Front Range"])]
          : [];
        return { areas, complete: false, coverage: "truncated" };
      });
      expect(result.find((row) => row.area.name === "Zircon")?.nestedPath).toEqual(["Front Range"]);
      return queries;
    }
    const queries = await discover(leaves);
    expect(await discover(leaves.toReversed())).toEqual(queries);
    expect(queries).toHaveLength(2);
    expect(queries[0]).toMatch(/^"aspen" \| "zircon" \| "blue ridge 0"/u);
  });

  it("caps discovery at three parallel batches of twelve safe names", async () => {
    const parent = child("mountain-project", "parent", "Parent", ["Region"], point, 5);
    const leaves = Array.from({ length: 40 }, (_, index) =>
      child(
        "openbeta",
        `leaf-${index}`,
        index === 0 ? "Distinct Crag / 00" : `Distinct Crag ${String(index).padStart(2, "0")}`,
        ["World", "Region"],
        {
          latitude: 37.89 + index / 100_000,
          longitude: -122.26,
        },
      ),
    );
    const queries: string[] = [];
    const result = await addNestedChildPaths([parent, ...leaves], async (query) => {
      queries.push(query);
      if (query.includes('"distinct crag 00"')) throw new Error("first batch failed");
      return {
        areas: [hit("mp-leaf-12", "Distinct Crag 12", ["Region", "Parent", "Intermediate"])],
        complete: true,
      };
    });
    expect(queries).toEqual(
      Array.from({ length: 3 }, (_, batch) =>
        Array.from(
          { length: 12 },
          (_, offset) => `"distinct crag ${String(batch * 12 + offset).padStart(2, "0")}"`,
        ).join(" | "),
      ),
    );
    expect(result.find((area) => area.area.externalId === "leaf-12")?.nestedPath).toEqual([
      "Parent",
      "Intermediate",
    ]);
  });
});
