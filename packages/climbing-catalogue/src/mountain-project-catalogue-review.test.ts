import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ClimbingCatalogue } from "./catalogue.ts";
import { MountainProjectCatalogueAdapter } from "./mountain-project.ts";
import { ClimbingCatalogueSearch } from "./search.ts";

const endpoint = "https://www.mountainproject.com/api/v2/areas/123";
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const area = {
  id: 123,
  title: "Face",
  breadcrumbs: "Park > Park",
  parent: { id: 5, name: "Park" },
  coordinates: [0, 0],
  sections: [],
  access_notes: [],
  route_type_counts: { total: 0 },
  is_leaf: true,
  children: [],
};

describe("Mountain Project catalogue area details", () => {
  it("marks a named state root only when breadcrumbs are explicitly empty", async () => {
    server.use(
      http.post("https://www.mountainproject.com/api/v2/search", () =>
        HttpResponse.json({
          total: { value: 1, relation: "eq" },
          hits: [
            {
              _source: {
                id: "areas.105708959",
                type: "Area",
                title: "California",
                url: "https://www.mountainproject.com/area/105708959/california",
                breadcrumbs: "",
                location: [-119.5, 37.2],
              },
            },
          ],
        }),
      ),
    );
    const result = await new MountainProjectCatalogueAdapter(fetch).searchAreas("California");
    expect(result.areas[0]?.regionKind).toBe("us-state");
  });

  it("does not mark non-states or state namesakes without empty root breadcrumbs", async () => {
    server.use(
      http.post("https://www.mountainproject.com/api/v2/search", () =>
        HttpResponse.json({
          total: { value: 3, relation: "eq" },
          hits: [
            {
              _source: {
                id: "areas.1",
                type: "Area",
                title: "Yosemite",
                url: "https://www.mountainproject.com/area/1/yosemite",
                breadcrumbs: "",
                location: [-119.5, 37.2],
              },
            },
            {
              _source: {
                id: "areas.2",
                type: "Area",
                title: "California",
                url: "https://www.mountainproject.com/area/2/california",
                breadcrumbs: "United States > California",
                location: [-119.5, 37.2],
              },
            },
            {
              _source: {
                id: "areas.3",
                type: "Area",
                title: "New York",
                url: "https://www.mountainproject.com/area/3/new-york",
                location: [-74, 40.7],
              },
            },
          ],
        }),
      ),
    );
    const result = await new MountainProjectCatalogueAdapter(fetch).searchAreas("states");
    expect(result.areas.map((item) => item.regionKind)).toEqual([undefined, undefined, undefined]);
  });

  it("treats the empty root sentinel as no parent and retains child ancestry", async () => {
    server.use(
      http.get("https://www.mountainproject.com/api/v2/areas/105708959", () =>
        HttpResponse.json({
          ...area,
          id: 105708959,
          title: "California",
          breadcrumbs: "",
          parent: { id: 0, name: "" },
          children: [{ type: "Area", id: 105708960, title: "Yosemite" }],
        }),
      ),
    );
    const result = await new MountainProjectCatalogueAdapter(fetch).getAreaRoutes("105708959", {
      includeChildren: true,
    });
    expect(result.childAreas?.areas).toMatchObject([
      { externalId: "105708960", name: "Yosemite", ancestors: ["California"] },
    ]);
  });

  it("rejects a root sentinel with a nonempty parent name", async () => {
    server.use(
      http.get("https://www.mountainproject.com/api/v2/areas/105708959", () =>
        HttpResponse.json({ ...area, id: 105708959, parent: { id: 0, name: "United States" } }),
      ),
    );
    await expect(
      new MountainProjectCatalogueAdapter(fetch).getAreaRoutes("105708959"),
    ).rejects.toThrow();
  });

  it("uses child_areas_count when present even on a leaf", async () => {
    server.use(
      http.get(endpoint, () =>
        HttpResponse.json({
          ...area,
          children: [
            { type: "Area", id: 55, title: "Child" },
            { type: "Area", id: 55, title: "Duplicate child metadata" },
          ],
          child_areas_count: 2,
        }),
      ),
    );
    const result = await new MountainProjectCatalogueAdapter(fetch).getAreaRoutes("123", {
      includeChildren: true,
    });
    expect(result.childAreas).toMatchObject({
      areas: [{ externalId: "55" }],
      complete: false,
    });
    server.use(
      http.get(endpoint, () =>
        HttpResponse.json({
          ...area,
          children: [{ type: "Area", id: 56, title: "Leaf child" }],
        }),
      ),
    );
    const leafFallback = await new MountainProjectCatalogueAdapter(fetch).getAreaRoutes("123", {
      includeChildren: true,
    });
    expect(leafFallback.childAreas?.complete).toBe(true);
  });

  it("keeps an empty leaf incomplete when its reported child count is positive", async () => {
    server.use(
      http.get(endpoint, () => HttpResponse.json({ ...area, children: [], child_areas_count: 1 })),
    );
    const positive = await new MountainProjectCatalogueAdapter(fetch).getAreaRoutes("123", {
      includeChildren: true,
    });
    expect(positive.childAreas).toEqual({ areas: [], complete: false, coverage: "truncated" });

    server.use(
      http.get(endpoint, () => HttpResponse.json({ ...area, children: [], child_areas_count: 0 })),
    );
    const zero = await new MountainProjectCatalogueAdapter(fetch).getAreaRoutes("123", {
      includeChildren: true,
    });
    expect(zero.childAreas?.complete).toBe(true);

    server.use(http.get(endpoint, () => HttpResponse.json({ ...area, children: [] })));
    const omitted = await new MountainProjectCatalogueAdapter(fetch).getAreaRoutes("123", {
      includeChildren: true,
    });
    expect(omitted.childAreas?.complete).toBe(true);
  });

  it("includes the selected area after a same-named parent breadcrumb in child ancestry", async () => {
    server.use(
      http.get(endpoint, () =>
        HttpResponse.json({
          ...area,
          title: "Park",
          breadcrumbs: "USA > Park",
          route_type_counts: { total: 1 },
          children: [
            { type: "Area", id: 55, title: "Child" },
            { type: "Area", id: 55, title: "Duplicate child metadata" },
            { type: "Route", id: 77, title: "Route", difficulty: "5.9", route_types: ["Trad"] },
          ],
        }),
      ),
    );
    const result = await new MountainProjectCatalogueAdapter(fetch).getAreaRoutes("123", {
      includeChildren: true,
    });
    expect(result.childAreas?.areas[0]?.ancestors).toEqual(["USA", "Park", "Park"]);
  });
});

const californiaId = "105708959";
const yosemiteId = "105833381";
const valleyId = "105833388";
const yosemiteChildren = [
  { type: "Area" as const, id: 105833388, title: "Yosemite Valley", child_areas_count: 4 },
  { type: "Area" as const, id: 2, title: "High Country", child_areas_count: 3 },
  { type: "Area" as const, id: 3, title: "North Canyon", child_areas_count: 1 },
  { type: "Area" as const, id: 4, title: "South Grove", child_areas_count: 1 },
  { type: "Area" as const, id: 5, title: "West Falls", child_areas_count: 0 },
  { type: "Area" as const, id: 6, title: "East Ridge", child_areas_count: 1 },
  { type: "Area" as const, id: 7, title: "Bridalveil", child_areas_count: 1 },
];
function mountainProjectArea(id: number, title: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    title,
    breadcrumbs: "California",
    parent: { id: 105708959, name: "California" },
    coordinates: [-119.5, 37.7],
    sections: [],
    access_notes: [],
    route_type_counts: { total: 0 },
    is_leaf: false,
    children: [],
    ...extra,
  };
}
function yosemiteHandlers(overrides: Record<string, Record<string, unknown>> = {}) {
  const bodies: Record<string, Record<string, unknown>> = {
    [californiaId]: mountainProjectArea(105708959, "California", {
      parent: null,
      breadcrumbs: "",
      child_areas_count: 1,
      children: [
        {
          type: "Area",
          id: 105833381,
          title: "Yosemite National Park",
          child_areas_count: 7,
        },
      ],
    }),
    [yosemiteId]: mountainProjectArea(105833381, "Yosemite National Park", {
      children: yosemiteChildren,
    }),
    [valleyId]: mountainProjectArea(105833388, "Yosemite Valley", {
      breadcrumbs: "California > Yosemite National Park",
      parent: { id: 105833381, name: "Yosemite National Park" },
      children: [
        { type: "Area", id: 11, title: "Camp 4" },
        { type: "Area", id: 12, title: "El Capitan" },
        { type: "Area", id: 13, title: "Half Dome" },
        { type: "Area", id: 14, title: "Sentinel" },
      ],
    }),
    ...overrides,
  };
  return Object.entries(bodies).map(([id, body]) =>
    http.get(`https://www.mountainproject.com/api/v2/areas/${id}`, () => HttpResponse.json(body)),
  );
}

describe("Mountain Project parent listing child counts", () => {
  it("preserves a parent listing count and uses it when the child detail omits its own", async () => {
    server.use(...yosemiteHandlers());
    const adapter = new MountainProjectCatalogueAdapter(fetch);
    const california = await adapter.getAreaRoutes(californiaId, { includeChildren: true });
    expect(california.childAreas).toMatchObject({
      complete: true,
      areas: [{ externalId: yosemiteId, childAreasCount: 7 }],
    });
    const omitted = await adapter.getAreaRoutes(yosemiteId, { includeChildren: true });
    expect(omitted.childAreas?.complete).toBe(false);
    expect(omitted.childAreas?.areas).toHaveLength(7);
    expect(omitted.childAreas?.areas[0]).toMatchObject({
      externalId: valleyId,
      childAreasCount: 4,
    });
    const carried = await adapter.getAreaRoutes(yosemiteId, {
      includeChildren: true,
      expectedChildAreasCount: california.childAreas?.areas[0]?.childAreasCount,
    });
    expect(carried.complete).toBe(false);
    expect(carried.childAreas?.complete).toBe(true);
    const valley = await adapter.getAreaRoutes(valleyId, {
      includeChildren: true,
      expectedChildAreasCount: carried.childAreas?.areas[0]?.childAreasCount,
    });
    expect(valley.childAreas).toMatchObject({ complete: true });
    expect(valley.childAreas?.areas).toHaveLength(4);
  });

  it("lets catalogue and search callers reuse the same parent listing count", async () => {
    server.use(...yosemiteHandlers());
    const adapter = new MountainProjectCatalogueAdapter(fetch);
    const search = new ClimbingCatalogueSearch([adapter]);
    const listed = await search.getAreaRoutes("mountain-project", californiaId, {
      includeChildren: true,
    });
    expect(listed).toMatchObject({
      status: "ok",
      childAreas: { areas: [{ externalId: yosemiteId, childAreasCount: 7 }] },
    });
    if (listed.status !== "ok") throw new Error("Expected listed California children.");
    const searched = await search.getAreaRoutes("mountain-project", yosemiteId, {
      includeChildren: true,
      expectedChildAreasCount: listed.childAreas?.areas[0]?.childAreasCount,
    });
    expect(searched).toMatchObject({ status: "ok", childAreas: { complete: true } });

    const catalogue = new ClimbingCatalogue({ adapters: [adapter] });
    const california = {
      externalId: californiaId,
      name: "California",
      scope: "area" as const,
      coordinates: null,
      url: `https://www.mountainproject.com/area/${californiaId}`,
      ancestors: [],
    };
    const attribution = {
      sourceLabel: "Mountain Project",
      providerId: "mountain-project" as const,
      externalId: californiaId,
      url: california.url,
    };
    const children = await catalogue.getAreaRoutes({
      area: california,
      attribution,
      sources: [{ area: california, attribution }],
    });
    expect(children.childAreas[0]?.sources[0]?.area).toMatchObject({
      externalId: yosemiteId,
      childAreasCount: 7,
    });
    const yosemite = children.childAreas[0];
    if (!yosemite) throw new Error("Expected Yosemite child area.");
    const followed = await catalogue.getAreaRoutes(yosemite);
    expect(followed.childAreas).toHaveLength(7);
    // Non-leaf route totals include descendants, so nothing shows the direct list is partial.
    expect(followed).toMatchObject({ complete: false, coverage: "unverified", issues: [] });
    const valleyArea = followed.childAreas[0];
    if (!valleyArea) throw new Error("Expected Yosemite Valley child area.");
    const valley = await catalogue.getAreaRoutes(valleyArea);
    expect(valley.childAreas).toHaveLength(4);
    expect(valley).toMatchObject({ complete: false, coverage: "unverified", issues: [] });
  });

  it("reports unknown child lists as unverified and contradicted, repeated or capped ones as truncated", async () => {
    server.use(...yosemiteHandlers());
    const adapter = new MountainProjectCatalogueAdapter(fetch);
    expect(
      (await adapter.getAreaRoutes(yosemiteId, { includeChildren: true })).childAreas?.coverage,
    ).toBe("unverified");
    expect(
      (
        await adapter.getAreaRoutes(yosemiteId, {
          includeChildren: true,
          expectedChildAreasCount: 6,
        })
      ).childAreas?.coverage,
    ).toBe("truncated");

    server.use(
      ...yosemiteHandlers({
        [yosemiteId]: mountainProjectArea(105833381, "Yosemite National Park", {
          child_areas_count: 6,
          children: yosemiteChildren,
        }),
      }),
    );
    expect(
      (
        await adapter.getAreaRoutes(yosemiteId, {
          includeChildren: true,
          expectedChildAreasCount: 7,
        })
      ).childAreas?.coverage,
    ).toBe("truncated");

    server.use(
      ...yosemiteHandlers({
        [yosemiteId]: mountainProjectArea(105833381, "Yosemite National Park", {
          children: [...yosemiteChildren, yosemiteChildren[0]],
        }),
      }),
    );
    expect(
      (
        await adapter.getAreaRoutes(yosemiteId, {
          includeChildren: true,
          expectedChildAreasCount: 7,
        })
      ).childAreas?.coverage,
    ).toBe("truncated");

    const truncated = Array.from({ length: 201 }, (_, index) => ({
      type: "Area" as const,
      id: index + 1000,
      title: `Child ${index}`,
    }));
    server.use(
      ...yosemiteHandlers({
        [yosemiteId]: mountainProjectArea(105833381, "Yosemite National Park", {
          children: truncated,
        }),
      }),
    );
    const capped = await adapter.getAreaRoutes(yosemiteId, {
      includeChildren: true,
      expectedChildAreasCount: 201,
    });
    expect(capped.childAreas?.areas).toHaveLength(200);
    expect(capped.childAreas).toMatchObject({ complete: false, coverage: "truncated" });
  });

  it.each([
    [200, 200, "unverified"],
    [200, 199, "truncated"],
    [201, 201, "truncated"],
  ] as const)(
    "reports %i direct non-leaf routes with a total of %i as %s",
    async (count, total, coverage) => {
      server.use(
        ...yosemiteHandlers({
          [yosemiteId]: mountainProjectArea(105833381, "Yosemite National Park", {
            route_type_counts: { total },
            children: Array.from({ length: count }, (_, index) => ({
              type: "Route",
              id: index + 1000,
              title: `Route ${index}`,
              route_types: ["Trad"],
            })),
          }),
        }),
      );
      const result = await new MountainProjectCatalogueAdapter(fetch).getAreaRoutes(yosemiteId);
      expect(result.candidates).toHaveLength(200);
      expect(result).toMatchObject({ complete: false, coverage });
    },
  );

  it("preserves a listed zero count and does not reuse another area's evidence", async () => {
    server.use(
      ...yosemiteHandlers({
        [californiaId]: mountainProjectArea(105708959, "California", {
          parent: null,
          breadcrumbs: "",
          child_areas_count: 1,
          children: [
            { type: "Area", id: 105833381, title: "Yosemite National Park", child_areas_count: 0 },
          ],
        }),
        [yosemiteId]: mountainProjectArea(105833381, "Yosemite National Park", {
          is_leaf: false,
          children: [],
        }),
      }),
    );
    const adapter = new MountainProjectCatalogueAdapter(fetch);
    const california = await adapter.getAreaRoutes(californiaId, { includeChildren: true });
    expect(california.childAreas?.areas[0]?.childAreasCount).toBe(0);
    expect(
      (
        await adapter.getAreaRoutes(yosemiteId, {
          includeChildren: true,
          expectedChildAreasCount: 0,
        })
      ).childAreas,
    ).toEqual({ areas: [], complete: true, coverage: "confirmed" });
    expect(
      (await adapter.getAreaRoutes(valleyId, { includeChildren: true })).childAreas?.complete,
    ).toBe(false);
  });

  it("omits a child count when duplicate parent rows disagree", async () => {
    server.use(
      ...yosemiteHandlers({
        [californiaId]: mountainProjectArea(105708959, "California", {
          parent: null,
          breadcrumbs: "",
          child_areas_count: 1,
          children: [
            { type: "Area", id: 105833381, title: "Yosemite National Park", child_areas_count: 2 },
            { type: "Area", id: 105833381, title: "Yosemite National Park", child_areas_count: 0 },
          ],
        }),
        [yosemiteId]: mountainProjectArea(105833381, "Yosemite National Park", {
          is_leaf: false,
          children: [],
        }),
      }),
    );
    const adapter = new MountainProjectCatalogueAdapter(fetch);
    const california = await adapter.getAreaRoutes(californiaId, { includeChildren: true });
    expect(california.childAreas?.complete).toBe(false);
    expect(california.childAreas?.areas).toHaveLength(1);
    expect(california.childAreas?.areas[0]?.childAreasCount).toBeUndefined();
    expect(
      (
        await adapter.getAreaRoutes(yosemiteId, {
          includeChildren: true,
          expectedChildAreasCount: california.childAreas?.areas[0]?.childAreasCount,
        })
      ).childAreas,
    ).toEqual({ areas: [], complete: false, coverage: "unverified" });
  });
});

describe("Mountain Project rich content", () => {
  const record = {
    id: 123,
    title: "Wall",
    sections: [],
    access_notes: [{ title: "Closure", html: "Spring" }],
    rating: 4,
  };
  it.each(["area", "climb"] as const)(
    "checks the %s endpoint and produces the matching source link",
    async (scope) => {
      const resource = scope === "area" ? "area" : "route";
      server.use(
        http.get(`https://www.mountainproject.com/api/v2/${resource}s/123`, () =>
          HttpResponse.json(record),
        ),
      );
      const adapter = new MountainProjectCatalogueAdapter();
      const result = await adapter.getDetails({ scope, id: "123" });
      expect(result).toMatchObject({
        name: "Wall",
        url: `https://www.mountainproject.com/${resource}/123`,
        photos: [],
        rating: 4,
        sections: [{ label: "Closure", text: "Spring" }],
      });
    },
  );
  it("rejects invalid and mismatched IDs", async () => {
    const requests: string[] = [];
    server.use(
      http.get("https://www.mountainproject.com/api/v2/*", ({ request }) => {
        requests.push(request.url);
        return HttpResponse.json(record);
      }),
    );
    const adapter = new MountainProjectCatalogueAdapter();
    for (const id of ["x123", "123/", "0"])
      await expect(adapter.getDetails({ scope: "area", id })).rejects.toThrow(
        "Invalid Mountain Project ID",
      );
    expect(requests).toHaveLength(0);
    await expect(adapter.getDetails({ scope: "climb", id: "1" })).rejects.toThrow("identity");
  });
});
