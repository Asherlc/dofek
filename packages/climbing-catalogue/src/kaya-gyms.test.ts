// cspell:words touchstonepacificpipe pacificedgesantacruz
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { KayaCatalogueAdapter } from "./kaya.ts";
import { gymAreaId, gymClimbName } from "./kaya-gyms.ts";

const endpoint = "https://kaya-beta.kayaclimb.com/graphql";
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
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

function gymRow(id: string, name: string, slug: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name,
    slug,
    latitude: "37.81535500",
    longitude: "-122.28925760",
    city: "Oakland",
    region: "California",
    country: "United States",
    ...overrides,
  };
}

function adapter() {
  return new KayaCatalogueAdapter(fetch, async () => null);
}

function captureRequest(
  handler: (body: { query: string; variables?: unknown }) => Record<string, unknown>,
) {
  return http.post(endpoint, async ({ request }) => {
    const body = z
      .object({ query: z.string(), variables: z.unknown() })
      .parse(await request.json());
    return HttpResponse.json(handler(body));
  });
}

it("rejects invalid gymAreaId formats", () => {
  expect(gymAreaId("other:gym:413")).toBeUndefined();
  expect(gymAreaId("gym:413abc")).toBeUndefined();
});

it("formats gymClimbName correctly", () => {
  expect(gymClimbName({ id: "9001", grade: null, color: null })).toBe("#9001");
  expect(gymClimbName({ id: "9001", grade: { name: "v4" }, color: null })).toBe("v4 #9001");
  expect(gymClimbName({ id: "9001", grade: { name: "   " }, color: { name: "Black" } })).toBe(
    "Black #9001",
  );
  expect(gymClimbName({ id: "9001", grade: null, color: { name: "   " } })).toBe("#9001");
});

describe("Kaya gym search", () => {
  it("combines the location search with the gym search and keeps only matching gyms", async () => {
    let query = "";
    let variables: unknown;
    server.use(
      captureRequest((body) => {
        query = body.query;
        variables = body.variables;
        return {
          data: {
            webSearchForLocation: [],
            webSearchForGym: [
              gymRow("413", "Touchstone Pacific Pipe", "touchstonepacificpipe"),
              gymRow("598", "Pacific Edge Santa Cruz", "pacificedgesantacruz"),
            ],
          },
        };
      }),
    );
    const result = await adapter().searchAreas("Pacific Pipe");
    expect(query).toContain("webSearchForGym");
    expect(query).toContain("webSearchForLocation");
    expect(variables).toEqual({ name: "Pacific Pipe", offset: 0, count: 25 });
    expect(result.areas).toMatchObject([
      {
        externalId: "gym:413",
        name: "Touchstone Pacific Pipe",
        scope: "area",
        coordinates: { latitude: 37.815355, longitude: -122.2892576 },
        url: "https://kaya-app.kayaclimb.com/gym/touchstonepacificpipe",
        ancestors: ["United States", "California", "Oakland"],
      },
    ]);
    expect(result.areas.some((item) => item.externalId === "gym:598")).toBe(false);
  });

  it("keeps a location area and its namespaced gym together while deduping identical gym rows", async () => {
    server.use(
      captureRequest(() => ({
        data: {
          webSearchForLocation: [area("413")],
          webSearchForGym: [
            gymRow("413", "Touchstone Pacific Pipe", "touchstonepacificpipe"),
            gymRow("413", "Touchstone Pacific Pipe", "touchstonepacificpipe"),
          ],
        },
      })),
    );
    const result = await adapter().searchAreas("Pacific Pipe");
    expect(result.areas.map((area) => area.externalId)).toEqual(["413", "gym:413"]);
    expect(result.coverage).toBe("truncated");
  });

  it("keeps a matching gym when the outdoor rows fill the page", async () => {
    const locations = Array.from({ length: 25 }, (_, index) => area(String(index + 1)));
    server.use(
      captureRequest(() => ({
        data: {
          webSearchForLocation: locations,
          webSearchForGym: [gymRow("413", "Touchstone Pacific Pipe", "touchstonepacificpipe")],
        },
      })),
    );
    const result = await adapter().searchAreas("Pacific Pipe");
    expect(result.areas).toHaveLength(26);
    expect(result.areas.at(-1)).toMatchObject({
      externalId: "gym:413",
      name: "Touchstone Pacific Pipe",
    });
    expect(result.coverage).toBe("truncated");
  });

  it("rejects a gym row that is not a valid gym record", async () => {
    server.use(
      captureRequest(() => ({
        data: {
          webSearchForLocation: [],
          webSearchForGym: [{ id: "not-a-number", name: "Bad", slug: "bad" }],
        },
      })),
    );
    await expect(adapter().searchAreas("Pacific Pipe")).rejects.toThrow();
  });
});

describe("Kaya gym routes", () => {
  function gymClimb(overrides: Record<string, unknown> = {}) {
    return {
      id: "2214827",
      slug: "Touchstone-Pacific-Pipe-v-19428880",
      name: null,
      climb_type: { name: "Bouldering" },
      grade: { name: "v4" },
      gym: { id: "413", slug: "touchstonepacificpipe", name: "Touchstone Pacific Pipe" },
      board: null,
      destination: null,
      area: null,
      subarea: null,
      angle: null,
      color: { name: "Black" },
      lead: false,
      ...overrides,
    };
  }

  it("reads gym climbs through webClimbsForGym and filters foreign gyms and boards", async () => {
    let query = "";
    let variables: unknown;
    server.use(
      captureRequest((body) => {
        query = body.query;
        variables = body.variables;
        return {
          data: {
            webClimbsForGym: [
              gymClimb(),
              {
                ...gymClimb(),
                id: "5",
                slug: "Named-Climb",
                name: "Named Climb",
                grade: { name: "5.10a" },
                color: null,
                climb_type: { name: "Routes" },
                lead: true,
              },
              gymClimb({
                id: "6",
                slug: "Foreign",
                gym: { id: "999", slug: "other", name: "Other" },
              }),
              gymClimb({ id: "7", slug: "Boarded", board: { id: "1", name: "Board" } }),
            ],
          },
        };
      }),
    );
    const result = await adapter().getAreaRoutes("gym:413", { includeChildren: true });
    expect(query).toContain("webClimbsForGym");
    expect(variables).toEqual({ gym_id: "413", offset: 0, count: 25 });
    expect(result.searchArea).toMatchObject({ externalId: "gym:413", scope: "area" });
    expect(result.candidates.map((candidate) => candidate.externalId)).toEqual(["2214827", "5"]);
    expect(result.candidates[0]).toMatchObject({
      name: "Black v4 #2214827",
      kind: "boulder",
      grade: "v4",
      setting: "indoor",
      externalId: "2214827",
    });
    expect(result.candidates[1]).toMatchObject({
      name: "Named Climb",
      kind: "route",
      grade: "5.10a",
    });
    expect(result.childAreas).toMatchObject({ areas: [], coverage: "confirmed" });
  });

  it("paginates gym climbs through the last allowed offset and marks a full final page truncated", async () => {
    const offsets: number[] = [];
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z
          .object({ query: z.string(), variables: z.object({ offset: z.number() }) })
          .parse(await request.json());
        offsets.push(body.variables.offset);
        if (!body.query.includes("webClimbsForGym")) {
          return HttpResponse.json({ data: { webClimbsForLocation: [] } });
        }
        if (body.variables.offset > 150)
          return HttpResponse.json({
            errors: [{ message: "Offset Limit Exceeded" }],
            data: { webClimbsForGym: null },
          });
        return HttpResponse.json({
          data: {
            webClimbsForGym: Array.from({ length: 25 }, (_, index) =>
              gymClimb({ id: String(body.variables.offset + index + 1) }),
            ),
          },
        });
      }),
    );
    const result = await adapter().getAreaRoutes("gym:413");
    expect(offsets).toEqual([0, 25, 50, 75, 100, 125, 150]);
    expect(result.candidates).toHaveLength(175);
    expect(result.coverage).toBe("truncated");
  });

  it("stops gym climb pagination on a short final page without truncated", async () => {
    const offsets: number[] = [];
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z
          .object({ query: z.string(), variables: z.object({ offset: z.number() }) })
          .parse(await request.json());
        offsets.push(body.variables.offset);
        if (!body.query.includes("webClimbsForGym")) {
          return HttpResponse.json({ data: { webSearchForLocation: [], webSearchForGym: [] } });
        }
        const rows = Array.from({ length: body.variables.offset === 0 ? 25 : 3 }, (_, index) =>
          gymClimb({ id: String(body.variables.offset + index + 1) }),
        );
        return HttpResponse.json({ data: { webClimbsForGym: rows } });
      }),
    );
    const result = await adapter().getAreaRoutes("gym:413");
    expect(offsets).toEqual([0, 25]);
    expect(result.candidates).toHaveLength(28);
    expect(result.coverage).toBe("unverified");
  });
});

describe("Kaya gym getDetails", () => {
  it("retrieves gym area details via webGym query", async () => {
    let query = "";
    let variables: unknown;
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z
          .object({ query: z.string(), variables: z.unknown() })
          .parse(await request.json());
        query = body.query;
        variables = body.variables;
        return HttpResponse.json({
          data: {
            webLocation: gymRow("413", "Touchstone Pacific Pipe", "touchstonepacificpipe", {
              photo_url: "https://images.example/cover",
            }),
          },
        });
      }),
    );
    const result = await new KayaCatalogueAdapter(fetch, async () => null).getDetails({
      scope: "area",
      id: "gym:413",
      url: "https://kaya-app.kayaclimb.com/gym/touchstonepacificpipe",
    });
    expect(query).toContain("webGym");
    expect(variables).toEqual({ slug: "touchstonepacificpipe" });
    expect(result.name).toBe("Touchstone Pacific Pipe");
    expect(result.photos).toEqual([{ url: "https://images.example/cover" }]);
    expect(result.sections).toContainEqual(
      expect.objectContaining({ sourceKey: "city", text: "Oakland" }),
    );
  });

  it("handles non-gym targets normally", async () => {
    let query = "";
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z
          .object({ query: z.string(), variables: z.unknown() })
          .parse(await request.json());
        query = body.query;
        return HttpResponse.json({
          data: { webLocation: { id: "4", name: "Rock", slug: "Rock" } },
        });
      }),
    );
    const result = await new KayaCatalogueAdapter(fetch, async () => null).getDetails({
      scope: "area",
      id: "4",
      url: "https://kaya-app.kayaclimb.com/location/Rock",
    });
    expect(query).toContain("webLocation");
    expect(result.name).toBe("Rock");
  });
});

describe("Kaya gym #community", () => {
  it("retrieves posts for gym area target", async () => {
    let query = "";
    let variables: unknown;
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z
          .object({ query: z.string(), variables: z.unknown() })
          .parse(await request.json());
        query = body.query;
        variables = body.variables;
        return HttpResponse.json({
          data: {
            webPostsForGym: [
              { id: "1", items: [{ id: "1", climb: { slug: "touchstonepacificpipe" } }] },
            ],
          },
        });
      }),
    );
    const result = await new KayaCatalogueAdapter(fetch, async () => null).getPosts(
      {
        scope: "area",
        id: "gym:413",
        url: "https://kaya-app.kayaclimb.com/gym/touchstonepacificpipe",
      },
      1,
    );
    expect(query).toContain("webPostsForGym");
    expect(query).toContain("gym_id:$id");
    expect(variables).toEqual({ id: "413", count: 1 });
    expect(result[0]?.postId).toBe("1");
  });

  it("retrieves media links for gym area target", async () => {
    let query = "";
    let variables: unknown;
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z
          .object({ query: z.string(), variables: z.unknown() })
          .parse(await request.json());
        query = body.query;
        variables = body.variables;
        return HttpResponse.json({
          data: {
            webClimbMediaLinksForGym: [
              {
                id: "1",
                url: "https://video.example/send",
                thumbnail_url: "https://thumb.example/1",
              },
              {
                id: "2",
                url: "https://image.example/cover",
                thumbnail_url: "https://thumb.example/2",
              },
            ],
          },
        });
      }),
    );
    const result = await new KayaCatalogueAdapter(fetch, async () => null).getMediaLinks(
      {
        scope: "area",
        id: "gym:413",
        url: "https://kaya-app.kayaclimb.com/gym/touchstonepacificpipe",
      },
      1,
    );
    expect(query).toContain("webClimbMediaLinksForGym");
    expect(query).toContain("gym_id:$id");
    expect(variables).toEqual({ id: "413", count: 1 });
    expect(result).toEqual([
      { id: "1", url: "https://video.example/send", thumbnailUrl: "https://thumb.example/1" },
    ]);
  });
});
