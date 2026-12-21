import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { MountainProjectCatalogueAdapter } from "./mountain-project.ts";

const endpoint = "https://www.mountainproject.com/api/v2/areas/123";
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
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
    expect(positive.childAreas).toEqual({ areas: [], complete: false });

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
