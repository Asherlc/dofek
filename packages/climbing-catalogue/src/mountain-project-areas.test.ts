import { describe, expect, it, vi } from "vitest";
import { response, route } from "./fixtures/mountain-project.ts";
import { MountainProjectCatalogueAdapter } from "./mountain-project.ts";

describe("Mountain Project areas", () => {
  function areaHit(id: number) {
    return {
      id: `areas.${id}`,
      type: "Area",
      title: "Face",
      url: `https://www.mountainproject.com/area/${id}/face`,
      breadcrumbs: "California >  > Park",
      location: route.location,
    };
  }

  it.each([
    "https://example.org/area/12/face",
    "https://user@www.mountainproject.com/area/12/face",
    "https://:pass@www.mountainproject.com/area/12/face",
    "https://www.mountainproject.com/area/123/face",
  ])("rejects area URLs with inconsistent identity or embedded credentials: %s", async (url) => {
    const source = new MountainProjectCatalogueAdapter(async () =>
      response([{ ...areaHit(12), url }]),
    );
    await expect(source.searchAreas("Face")).rejects.toThrow(/area identity/);
  });
  it("requires a unique, exact set of area hits to establish complete discovery", async () => {
    const hits = [areaHit(12), areaHit(13)];
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(hits))
      .mockResolvedValueOnce(response([areaHit(12), areaHit(12)]))
      .mockResolvedValueOnce(
        Response.json({
          total: { value: 2, relation: "gte" },
          hits: hits.map((hit) => ({ _source: hit })),
        }),
      )
      .mockResolvedValueOnce(
        response(Array.from({ length: 26 }, (_, index) => areaHit(index + 1))),
      );
    const source = new MountainProjectCatalogueAdapter(fetchFn);
    const first = await source.searchAreas("Face");
    expect(first.complete).toBe(true);
    expect(first.areas[0]?.ancestors).toEqual(["California", "Park"]);
    expect((await source.searchAreas("Face")).complete).toBe(false);
    expect((await source.searchAreas("Face")).complete).toBe(false);
    const capped = await source.searchAreas("Face");
    expect(capped.areas).toHaveLength(25);
    expect(capped.complete).toBe(false);
  });

  const child = {
    type: "Route",
    id: 22,
    title: "Edge",
    difficulty: "5.9",
    pitches: 4,
    route_types: ["Trad"],
  };
  const leaf = {
    id: 123,
    title: "Face",
    breadcrumbs: "Park > Park",
    parent: { id: 5, name: "Park" },
    coordinates: [0, 0],
    sections: [],
    access_notes: [],
    route_type_counts: { total: 2 },
    is_leaf: true,
    children: [child, { ...child, id: 23, title: "Highball", route_types: ["Boulder"] }],
  };
  function listRoutes(overrides: Partial<typeof leaf> = {}) {
    return new MountainProjectCatalogueAdapter(async () =>
      Response.json({ ...leaf, ...overrides }),
    ).getAreaRoutes("123");
  }

  it("checks native area identity before attaching routes", async () => {
    await expect(listRoutes({ id: 124 })).rejects.toThrow(/area identity/);
  });
  it("attaches the parent ID only to a matching immediate ancestor", async () => {
    const listed = await listRoutes();
    expect(listed.complete).toBe(true);
    expect(listed.candidates[1]).toMatchObject({
      kind: "boulder",
      locations: [
        { name: "Park", externalId: null },
        { name: "Park", externalId: "5" },
        { name: "Face", externalId: "123" },
      ],
    });
    const unmatched = await listRoutes({ breadcrumbs: "USA > Valley" });
    expect(unmatched.candidates[0]?.locations[1]).toMatchObject({
      name: "Valley",
      externalId: null,
    });
  });
  it.each([
    { is_leaf: false },
    { route_type_counts: { total: 3 } },
    { children: [child, child] },
    { children: [...leaf.children, { ...child, type: "Area", id: 55 }] },
  ])(
    "does not claim complete coverage of inconsistent or nested inventories: %j",
    async (overrides) => {
      expect((await listRoutes(overrides)).complete).toBe(false);
    },
  );
  it("retains at most 200 direct routes without claiming complete coverage", async () => {
    const children = Array.from({ length: 201 }, (_, index) => ({ ...child, id: index + 1 }));
    const result = await listRoutes({ children, route_type_counts: { total: 201 } });
    expect(result.candidates).toHaveLength(200);
    expect(result.complete).toBe(false);
  });

  it("retains at most 200 direct child areas and reports truncation", async () => {
    const children = Array.from({ length: 201 }, (_, index) => ({
      type: "Area",
      id: index + 1000,
      title: `Child ${index}`,
    }));
    const result = await new MountainProjectCatalogueAdapter(async () =>
      Response.json({ ...leaf, is_leaf: false, children, child_areas_count: 201 }),
    ).getAreaRoutes("123", { includeChildren: true });
    expect(result.childAreas?.areas).toHaveLength(200);
    expect(result.childAreas?.complete).toBe(false);
  });

  it("queries one bounded Area page and keeps its position area-scoped", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response([areaHit(12)], 30));
    const result = await new MountainProjectCatalogueAdapter(fetchFn).searchAreas("Face & Wall");
    expect(result).toMatchObject({
      complete: false,
      areas: [
        {
          externalId: "12",
          scope: "area",
          name: "Face",
          coordinates: { longitude: -122.26333, latitude: 37.89205 },
        },
      ],
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain("q=Face%20%26%20Wall&from=0");
    expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body)).types).toEqual(["Area"]);
  });
  it("lists only direct routes and keeps summary grades separate from pitch counts", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        ...leaf,
        id: 12,
        breadcrumbs: "USA > Park",
        is_leaf: false,
        children: [{ type: "Area", id: 55, title: "Child" }, child],
      }),
    );
    const result = await new MountainProjectCatalogueAdapter(fetchFn).getAreaRoutes("12");
    expect(result).toMatchObject({
      complete: false,
      searchArea: { externalId: "12" },
      candidates: [
        {
          providerId: "mountain-project",
          url: "https://www.mountainproject.com/route/22",
          grade: "5.9",
          locations: [
            { name: "USA" },
            { name: "Park" },
            { scope: "area", coordinates: { latitude: 0, longitude: 0 } },
          ],
        },
      ],
    });
    expect(result.candidates[0]?.pitches).toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it.each(["../1", "12suffix", "0"])("rejects malformed area ID %s before dispatch", async (id) => {
    const fetchFn = vi.fn<typeof fetch>();
    await expect(new MountainProjectCatalogueAdapter(fetchFn).getAreaRoutes(id)).rejects.toThrow();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
