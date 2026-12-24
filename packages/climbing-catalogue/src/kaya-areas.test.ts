import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { kayaClimb } from "./fixtures/kaya.ts";
import { KayaCatalogueAdapter } from "./kaya.ts";

const endpoint = "https://kaya-beta.kayaclimb.com/graphql";
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function area(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    slug: `area-${id}`,
    name: `Area ${id}`,
    latitude: "37.89",
    longitude: "-122.27",
    location_type: { id: "3", name: "Area" },
    parent_location: { id: "90", name: "Berkeley", slug: "berkeley" },
    ...overrides,
  };
}

function adapter() {
  return new KayaCatalogueAdapter(fetch, async () => "test-token");
}

describe("Kaya catalogue areas", () => {
  it("sends the exact area search variables and converts native area details", async () => {
    let body: unknown;
    server.use(
      http.post(endpoint, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({
          data: {
            webSearchForLocation: [
              area("10", {
                name: " Cragmont Park ",
                slug: "Cragmont Park",
                latitude: "37.9",
                longitude: "-122.3",
              }),
              area("11", { location_type: { id: "2", name: "Destination" } }),
              area("12", { location_type: { id: "7", name: "Gym" } }),
            ],
          },
        });
      }),
    );
    const result = await adapter().searchAreas("  Cragmont Park ");
    expect(body).toMatchObject({ variables: { name: "Cragmont Park", offset: 0, count: 25 } });
    expect(result.areas).toEqual([
      {
        externalId: "10",
        name: "Cragmont Park",
        scope: "area",
        coordinates: { latitude: 37.9, longitude: -122.3 },
        url: "https://kaya-app.kayaclimb.com/location/Cragmont%20Park",
        ancestors: ["Berkeley"],
      },
      {
        externalId: "11",
        name: "Area 11",
        scope: "area",
        coordinates: { latitude: 37.89, longitude: -122.27 },
        url: "https://kaya-app.kayaclimb.com/location/area-11",
        ancestors: ["Berkeley"],
      },
    ]);
    expect(result.complete).toBe(false);
  });

  it("keeps coordinates null when either coordinate is missing", async () => {
    server.use(
      http.post(endpoint, () =>
        HttpResponse.json({
          data: {
            webSearchForLocation: [
              area("10", { latitude: null, longitude: "-122.2", parent_location: null }),
              area("11", { latitude: "37.9", longitude: null }),
            ],
          },
        }),
      ),
    );
    await expect(adapter().searchAreas("Crag")).resolves.toMatchObject({
      areas: [
        {
          externalId: "10",
          coordinates: null,
          ancestors: [],
          url: "https://kaya-app.kayaclimb.com/location/area-10",
        },
        { externalId: "11", coordinates: null },
      ],
      complete: true,
    });
  });

  it("rejects GraphQL errors even when search data is present", async () => {
    server.use(
      http.post(endpoint, () =>
        HttpResponse.json({
          data: { webSearchForLocation: [area("10")] },
          errors: [{ message: "private upstream detail" }],
        }),
      ),
    );
    await expect(adapter().searchAreas("Crag")).rejects.toThrow();
  });

  it("rejects malformed area responses", async () => {
    server.use(http.post(endpoint, () => HttpResponse.json({ errors: [{ message: "private" }] })));
    await expect(adapter().searchAreas("Crag")).rejects.toThrow();
    server.use(
      http.post(endpoint, () =>
        HttpResponse.json({ data: { webSearchForLocation: [{ id: "bad" }] } }),
      ),
    );
    await expect(adapter().searchAreas("Crag")).rejects.toThrow();
  });

  it("caps area search at 25 and marks a full page incomplete", async () => {
    server.use(
      http.post(endpoint, () =>
        HttpResponse.json({
          data: {
            webSearchForLocation: Array.from({ length: 25 }, (_, index) => area(String(index + 1))),
          },
        }),
      ),
    );
    const result = await adapter().searchAreas("Crag");
    expect(result.areas).toHaveLength(25);
    expect(result.complete).toBe(false);
  });

  it("rejects nonnumeric area IDs before making a request", async () => {
    let requests = 0;
    server.use(
      http.post(endpoint, () => {
        requests += 1;
        return HttpResponse.json({ data: { webClimbsForLocation: [] } });
      }),
    );
    for (const areaId of ["abc100", "100abc", ""]) {
      await expect(adapter().getAreaRoutes(areaId)).rejects.toThrow(
        "Kaya area ID must be numeric.",
      );
    }
    expect(requests).toBe(0);
  });

  it("requests direct children, filters unrelated parents and types, and retains direct route IDs", async () => {
    let body: unknown;
    const direct = { ...kayaClimb, area: { id: "100", name: "Parent" }, subarea: null };
    const descendant = {
      ...kayaClimb,
      id: "1062268",
      area: { id: "100", name: "Parent" },
      subarea: { id: "101", name: "Child" },
    };
    const childArea = (
      id: string,
      parentId: string,
      type = "3",
      overrides: Record<string, unknown> = {},
    ) => ({
      ...area(id, { parent_location: { id: parentId, name: "Parent" }, ...overrides }),
      location_type: { id: type, name: type === "7" ? "Gym" : "Area" },
    });
    server.use(
      http.post(endpoint, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({
          data: {
            webClimbsForLocation: [direct, descendant],
            webLocationsForLocation: [
              childArea("200", "100", "3"),
              childArea("200", "100", "3", { name: "Duplicate metadata", latitude: "38.1" }),
              childArea("203", "100", "3", { latitude: null }),
              childArea("204", "100", "3", { longitude: null }),
              childArea("201", "999"),
              childArea("202", "100", "7"),
            ],
          },
        });
      }),
    );
    const result = await adapter().getAreaRoutes("100", { includeChildren: true });
    expect(body).toMatchObject({ variables: { location_id: "100", offset: 0, count: 100 } });
    expect(body).toHaveProperty("query");
    expect(result.candidates.map((candidate) => candidate.externalId)).toEqual([kayaClimb.id]);
    expect(result.childAreas?.areas).toEqual([
      {
        externalId: "200",
        name: "Area 200",
        scope: "area",
        coordinates: { latitude: 37.89, longitude: -122.27 },
        url: "https://kaya-app.kayaclimb.com/location/area-200",
        ancestors: ["Parent"],
      },
      {
        externalId: "203",
        name: "Area 203",
        scope: "area",
        coordinates: null,
        url: "https://kaya-app.kayaclimb.com/location/area-203",
        ancestors: ["Parent"],
      },
      {
        externalId: "204",
        name: "Area 204",
        scope: "area",
        coordinates: null,
        url: "https://kaya-app.kayaclimb.com/location/area-204",
        ancestors: ["Parent"],
      },
    ]);
  });

  it("rejects GraphQL errors for routes when valid route data is present", async () => {
    server.use(
      http.post(endpoint, () =>
        HttpResponse.json({
          data: { webClimbsForLocation: [kayaClimb] },
          errors: [{ message: "private upstream detail" }],
        }),
      ),
    );
    await expect(adapter().getAreaRoutes("100")).rejects.toThrow();
  });

  it("requests and returns the bounded root-to-parent chain for areas and children", async () => {
    const ancestorChain = {
      id: "30",
      name: "Root",
      parent_location: {
        id: "20",
        name: "Middle",
        parent_location: { id: "10", name: "Top" },
      },
    };
    let areaQuery = "";
    let childQuery = "";
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = await request.json();
        if (
          typeof body !== "object" ||
          body === null ||
          !("query" in body) ||
          typeof body.query !== "string"
        )
          throw new Error("Expected GraphQL query text.");
        if (body.query.includes("webSearchForLocation")) {
          areaQuery = body.query;
          return HttpResponse.json({
            data: {
              webSearchForLocation: [
                area("30", { parent_location: ancestorChain }),
                area("41", { parent_location: null }),
              ],
            },
          });
        }
        childQuery = body.query;
        return HttpResponse.json({
          data: {
            webClimbsForLocation: [],
            webLocationsForLocation: [area("40", { parent_location: ancestorChain })],
          },
        });
      }),
    );
    const areas = await adapter().searchAreas("Area");
    const routes = await adapter().getAreaRoutes("30", { includeChildren: true });
    expect(areas.areas[0]?.ancestors).toEqual(["Top", "Middle", "Root"]);
    expect(areas.areas[1]?.ancestors).toEqual([]);
    expect(routes.childAreas?.areas[0]?.ancestors).toEqual(["Top", "Middle", "Root"]);
    expect(areaQuery).toContain("parent_location { id name parent_location");
    expect(childQuery).toContain("parent_location { id name parent_location");
  });

  it("caps direct child areas at 25 and leaves the list incomplete", async () => {
    server.use(
      http.post(endpoint, () =>
        HttpResponse.json({
          data: {
            webClimbsForLocation: [],
            webLocationsForLocation: Array.from({ length: 30 }, (_, index) => ({
              ...area(String(index + 1), { parent_location: { id: "100", name: "Parent" } }),
            })),
          },
        }),
      ),
    );
    const result = await adapter().getAreaRoutes("100", { includeChildren: true });
    expect(result.childAreas?.areas).toHaveLength(25);
    expect(result.childAreas?.complete).toBe(false);
  });
});

describe("KAYA public native content", () => {
  const base = "https://kaya-app.kayaclimb.com";
  const target = { scope: "area" as const, id: "4", url: `${base}/location/Rock` };
  const photo = "https://images.example/cover";
  const video = "https://video.example/send";
  it("checks the native slug, link, description and optional cover", async () => {
    const place = { id: "4", slug: "Rock", name: "Rock", description: "Granite", photo_url: photo };
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: { webLocation: place } }))
      .mockResolvedValueOnce(
        Response.json({ data: { webLocation: { ...place, photo_url: null } } }),
      );
    const adapter = new KayaCatalogueAdapter(request, async () => null);
    const result = await adapter.getDetails(target);
    expect(result).toMatchObject({
      name: "Rock",
      url: target.url,
      sections: [{ text: "Granite" }],
      photos: [{ url: photo }],
    });
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body)).variables).toEqual({
      slug: "Rock",
    });
    expect((await adapter.getDetails(target)).photos).toEqual([]);
  });
  it("rejects unrelated or malformed source URLs before loading", async () => {
    const request = vi.fn<typeof fetch>();
    const adapter = new KayaCatalogueAdapter(request, async () => null);
    for (const url of [
      undefined,
      "https://other.example/location/Rock",
      "https://demo@kaya-app.kayaclimb.com/location/Rock",
      "https://:demo@kaya-app.kayaclimb.com/location/Rock",
      `${base}/climb/Rock`,
      `${base}/location/`,
      `${base}/location/Rock/child`,
    ]) {
      await expect(adapter.getDetails({ ...target, url })).rejects.toThrow(
        "KAYA details need a catalogue URL.",
      );
    }
    for (const id of ["bad4", "4bad"])
      await expect(adapter.getPosts({ ...target, id }, 1)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
  it("reads public climb details without a grade or description and rejects partial errors", async () => {
    const record = { webClimb: { id: "4", slug: "Rock", name: "Wall", grade: null } };
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: record }))
      .mockResolvedValueOnce(Response.json({ data: record, errors: [{}] }));
    const adapter = new KayaCatalogueAdapter(request, async () => null);
    const selection = { ...target, scope: "climb" as const, url: `${base}/climb/Rock` };
    expect(await adapter.getDetails(selection)).toMatchObject({
      url: selection.url,
      grade: undefined,
      sections: [],
    });
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body)).variables).toEqual({
      slug: "Rock",
    });
    await expect(adapter.getDetails(selection)).rejects.toThrow();
  });
  it("bounds location posts and keeps item and ascent media, captions and text distinct", async () => {
    const items = [
      {
        id: "1",
        caption: " Top ",
        ascent: { comment: " Sent ", photo: { photo_url: photo }, video: { video_url: video } },
      },
      { id: "2", photo_url: photo, video_url: video },
      { id: "3", ascent: {} },
      { id: "4" },
      { id: "5" },
    ];
    const data = {
      webPostsForLocation: [{ id: "7", items }],
      webClimbMediaLinksForLocation: [
        { id: "1", url: video },
        { id: "2", url: photo },
      ],
    };
    const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ data }));
    const adapter = new KayaCatalogueAdapter(request, async () => null);
    expect(await adapter.getPosts(target, 4)).toEqual([
      {
        postId: "7",
        sourceUrl: null,
        caption: "Top",
        text: "Sent",
        photoUrl: photo,
        videoUrl: video,
      },
      { postId: "7", sourceUrl: null, caption: null, text: null, photoUrl: photo, videoUrl: video },
      { postId: "7", sourceUrl: null, caption: null, text: null },
      { postId: "7", sourceUrl: null, caption: null, text: null },
    ]);
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({
      variables: { id: "4", count: 4 },
      query: expect.stringContaining("webPostsForLocation(location_id:"),
    });
    expect(await adapter.getMediaLinks(target, 1)).toEqual([{ id: "1", url: video }]);
    request.mockResolvedValueOnce(Response.json({ data, errors: [{}] }));
    await expect(adapter.getPosts(target, 4)).rejects.toThrow();
  });
});
