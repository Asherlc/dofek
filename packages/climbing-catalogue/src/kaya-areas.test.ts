import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { kayaClimb } from "./fixtures/kaya.ts";
import { KayaCatalogueAdapter } from "./kaya.ts";

const endpoint = "https://kaya-beta.kayaclimb.com/graphql";
const server = setupServer();
function californiaSitemap(onRequest?: () => void) {
  return http.get("https://kayaclimb.com/s3_sitemap/destination_sitemap_master_0.xml", () => {
    onRequest?.();
    return HttpResponse.text(
      "<urlset><url><loc>https://kaya-app.kayaclimb.com/location/California-1015733</loc></url></urlset>",
    );
  });
}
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

function adapter() {
  return new KayaCatalogueAdapter(fetch, async () => "test-token");
}

describe("Kaya catalogue areas", () => {
  it("recovers California from the public sitemap when exact search has no destination", async () => {
    let sitemapRequests = 0;
    let detailVariables: unknown;
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z
          .object({ query: z.string(), variables: z.unknown() })
          .parse(await request.json());
        if (body.query.includes("webSearchForLocation"))
          return HttpResponse.json({
            data: {
              webSearchForLocation: [
                area("6504", {
                  slug: "California-1015734",
                  name: "California",
                  location_type: { id: "3", name: "Area" },
                  parent_location: { id: "239", name: "United States", slug: "United-States-239" },
                }),
                area("6505", {
                  slug: "California-1015735",
                  name: "California",
                  location_type: { id: "2", name: "Destination" },
                  parent_location: null,
                }),
              ],
            },
          });
        detailVariables = body.variables;
        return HttpResponse.json({
          data: {
            webLocation: area("6503", {
              slug: "California-1015733",
              name: "California",
              location_type: { id: "2", name: "Destination" },
              parent_location: { id: "239", name: "United States", slug: "United-States-239" },
            }),
          },
        });
      }),
      http.get("https://kayaclimb.com/s3_sitemap/destination_sitemap_master_0.xml", () => {
        sitemapRequests += 1;
        return HttpResponse.text(`<urlset>
          <url><loc>  https://kaya-app.kayaclimb.com/location/California-1015733  </loc></url>
          <url><loc>https://kaya-app.kayaclimb.com/location/Texas-44</loc></url>
          <url><loc>https://other.kayaclimb.com/location/California-33</loc></url>
          <url><loc>https://kaya-app.kayaclimb.com/location/subdir/California-22</loc></url>
          <url><loc>https://kaya-app.kayaclimb.com/location/California-55/trailing</loc></url>
        </urlset>`);
      }),
    );
    const result = await adapter().searchAreas("California");
    expect(sitemapRequests).toBe(1);
    expect(detailVariables).toEqual({ slug: "California-1015733" });
    expect(result.areas).toMatchObject([
      {
        externalId: "6503",
        name: "California",
        ancestors: ["United States"],
        regionKind: "us-state",
      },
      { externalId: "6504", name: "California" },
      { externalId: "6505", name: "California" },
    ]);
    expect(result.areas.slice(1).map((item) => item.regionKind)).toEqual([undefined, undefined]);
    expect(result.coverage).toBe("unverified");
  });

  it("matches lowercase state names with multiple words against canonical hyphenated sitemap slugs", async () => {
    let detailVariables: unknown;
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z
          .object({ query: z.string(), variables: z.unknown() })
          .parse(await request.json());
        if (body.query.includes("webSearchForLocation"))
          return HttpResponse.json({ data: { webSearchForLocation: [] } });
        detailVariables = body.variables;
        return HttpResponse.json({
          data: {
            webLocation: area("9001", {
              slug: "New-York-4455",
              name: "New York",
              location_type: { id: "2", name: "Destination" },
              parent_location: { id: "239", name: "United States", slug: "United-States-239" },
            }),
          },
        });
      }),
      http.get("https://kayaclimb.com/s3_sitemap/destination_sitemap_master_0.xml", () =>
        HttpResponse.text(
          "<urlset><url><loc>https://kaya-app.kayaclimb.com/location/New-York-4455</loc></url></urlset>",
        ),
      ),
    );
    const result = await adapter().searchAreas("new york");
    expect(detailVariables).toEqual({ slug: "New-York-4455" });
    expect(result.areas).toMatchObject([
      { externalId: "9001", name: "New York", regionKind: "us-state" },
    ]);
  });

  it("does not inspect the sitemap for non-states or fetch duplicate sitemap slugs", async () => {
    let sitemapRequests = 0;
    let detailRequests = 0;
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z.object({ query: z.string() }).parse(await request.json());
        if (body.query.includes("webSearchForLocation"))
          return HttpResponse.json({ data: { webSearchForLocation: [] } });
        detailRequests += 1;
        return HttpResponse.json({ data: { webLocation: null } });
      }),
      http.get("https://kayaclimb.com/s3_sitemap/destination_sitemap_master_0.xml", () => {
        sitemapRequests += 1;
        return HttpResponse.text(
          "<urlset><url><loc>https://kaya-app.kayaclimb.com/location/California-1015733</loc></url><url><loc>https://kaya-app.kayaclimb.com/location/California-999</loc></url></urlset>",
        );
      }),
    );
    await adapter().searchAreas("Yosemite");
    const ambiguous = await adapter().searchAreas("California");
    expect(sitemapRequests).toBe(1);
    expect(detailRequests).toBe(0);
    expect(ambiguous.complete).toBe(false);
  });

  it("rejects a state detail whose direct parent is not the United States", async () => {
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z.object({ query: z.string() }).parse(await request.json());
        return body.query.includes("webSearchForLocation")
          ? HttpResponse.json({ data: { webSearchForLocation: [] } })
          : HttpResponse.json({
              data: {
                webLocation: area("6503", {
                  slug: "California-1015733",
                  name: "California",
                  location_type: { id: "2", name: "Destination" },
                  parent_location: { id: "239", name: "Canada", slug: "Canada-239" },
                }),
              },
            });
      }),
      californiaSitemap(),
    );
    await expect(adapter().searchAreas("California")).resolves.toMatchObject({
      areas: [],
      complete: false,
    });
  });

  it("does not treat a state with a US grandparent as a verified root", async () => {
    let sitemapRequests = 0;
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z.object({ query: z.string() }).parse(await request.json());
        if (body.query.includes("webSearchForLocation"))
          return HttpResponse.json({
            data: {
              webSearchForLocation: [
                area("6503", {
                  name: "California",
                  slug: "California-1015733",
                  location_type: { id: "2", name: "Destination" },
                  parent_location: {
                    id: "239",
                    name: "United States",
                    slug: "United-States-239",
                    parent_location: { id: "1", name: "North America", slug: "North-America-1" },
                  },
                }),
              ],
            },
          });
        return HttpResponse.json({ data: { webLocation: null } });
      }),
      californiaSitemap(() => {
        sitemapRequests += 1;
      }),
    );
    const result = await adapter().searchAreas("California");
    expect(sitemapRequests).toBe(1);
    expect(result.complete).toBe(false);
  });

  it("surfaces sitemap and state-detail provider failures", async () => {
    server.use(
      http.post(endpoint, () => HttpResponse.json({ data: { webSearchForLocation: [] } })),
      http.get(
        "https://kayaclimb.com/s3_sitemap/destination_sitemap_master_0.xml",
        () => new HttpResponse("unavailable", { status: 503 }),
      ),
    );
    await expect(adapter().searchAreas("California")).rejects.toThrow(/sitemap request failed/);

    server.use(
      californiaSitemap(),
      http.post(endpoint, async ({ request }) => {
        const body = z.object({ query: z.string() }).parse(await request.json());
        return body.query.includes("webSearchForLocation")
          ? HttpResponse.json({ data: { webSearchForLocation: [] } })
          : HttpResponse.json({ data: { webLocation: null }, errors: [{ message: "upstream" }] });
      }),
    );
    await expect(adapter().searchAreas("California")).rejects.toThrow();
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z.object({ query: z.string() }).parse(await request.json());
        return body.query.includes("webSearchForLocation")
          ? HttpResponse.json({ data: { webSearchForLocation: [] } })
          : HttpResponse.json({ data: { webLocation: null } });
      }),
    );
    await expect(adapter().searchAreas("California")).resolves.toMatchObject({
      areas: [],
      complete: false,
    });
  });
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
    expect(result.coverage).toBe("unverified");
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
    expect(result.coverage).toBe("truncated");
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

  it.each([undefined, { includeChildren: true }] as const)(
    "returns Camp 4 Columbia climbs when Kaya rejects counts above 25 (%j)",
    async (options) => {
      const midnightLightning = {
        ...kayaClimb,
        id: "1062269",
        slug: "Midnight-Lightning",
        name: "Midnight Lightning",
        climb_type: { name: "Bouldering" },
        grade: { name: "V8" },
        destination: { id: "1721", name: "Yosemite" },
        area: { id: "39994", name: "Camp 4 Columbia" },
        subarea: null,
      };
      let authorization: string | null = null;
      let requestedCount: unknown;
      server.use(
        http.post(endpoint, async ({ request }) => {
          authorization = request.headers.get("authorization");
          const body = await request.json();
          requestedCount =
            typeof body === "object" &&
            body !== null &&
            "variables" in body &&
            typeof body.variables === "object" &&
            body.variables !== null &&
            "count" in body.variables
              ? body.variables.count
              : undefined;
          if (requestedCount !== 25)
            return HttpResponse.json({
              errors: [{ message: "Count Limit Exceeded" }],
              data: { webClimbsForLocation: null },
            });
          return HttpResponse.json({
            data: {
              webClimbsForLocation: [midnightLightning],
              ...(options?.includeChildren
                ? {
                    webLocationsForLocation: [
                      area("40001", {
                        name: "Columbia Boulder",
                        parent_location: { id: "39994", name: "Camp 4 Columbia" },
                      }),
                    ],
                  }
                : {}),
            },
          });
        }),
      );
      const result = await adapter().getAreaRoutes("39994", options);
      expect(authorization).toBe("Bearer test-token");
      expect(requestedCount).toBe(25);
      expect(result.coverage).toBe("unverified");
      expect(result.candidates.map((candidate) => candidate.name)).toEqual(["Midnight Lightning"]);
      if (options?.includeChildren) {
        expect(result.childAreas?.coverage).toBe("unverified");
        expect(result.childAreas?.areas.map((child) => child.externalId)).toEqual(["40001"]);
      } else expect(result.childAreas).toBeUndefined();
    },
  );

  it("paginates all raw area rows, including filtered pages, and deduplicates climbs", async () => {
    const offsets: number[] = [];
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z
          .object({ query: z.string(), variables: z.object({ offset: z.number() }) })
          .parse(await request.json());
        offsets.push(body.variables.offset);
        const start = body.variables.offset;
        const rows = Array.from({ length: start < 125 ? 25 : 7 }, (_, index) => {
          const rowIndex = start + index;
          return {
            ...kayaClimb,
            id: String(rowIndex === 50 ? 1 : rowIndex + 1),
            area: {
              id: rowIndex >= 25 && rowIndex < 50 ? "999" : "100",
              name: "Parent",
            },
            subarea: null,
          };
        });
        return HttpResponse.json({ data: { webClimbsForLocation: rows } });
      }),
    );
    const result = await adapter().getAreaRoutes("100");
    expect(offsets).toEqual([0, 25, 50, 75, 100, 125]);
    expect(result.candidates).toHaveLength(106);
    expect(new Set(result.candidates.map(({ externalId }) => externalId)).size).toBe(106);
    expect(result.candidates.at(-1)?.externalId).toBe("132");
    expect(result.coverage).toBe("truncated");
  });

  it("returns collected routes when a later page reports Kaya unavailable", async () => {
    const offsets: number[] = [];
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z
          .object({ variables: z.object({ offset: z.number() }) })
          .parse(await request.json());
        offsets.push(body.variables.offset);
        if (body.variables.offset === 100)
          return HttpResponse.json({
            data: { webClimbsForLocation: null },
            errors: [
              { message: "Error. Try again later.", extensions: { code: "INTERNAL_SERVER_ERROR" } },
            ],
          });
        return HttpResponse.json({
          data: {
            webClimbsForLocation: Array.from({ length: 25 }, (_, index) => ({
              ...kayaClimb,
              id: String(body.variables.offset + index + 1),
              area: { id: "100", name: "Parent" },
              subarea: null,
            })),
          },
        });
      }),
    );
    const result = await adapter().getAreaRoutes("100");
    expect(offsets).toEqual([0, 25, 50, 75, 100, 100]);
    expect(result.candidates).toHaveLength(100);
    expect(result.candidates.at(-1)?.externalId).toBe("100");
    expect(result.coverage).toBe("truncated");
  });

  it.each(["AbortError", "TimeoutError"] as const)(
    "retains earlier routes when a later response body rejects with %s",
    async (name) => {
      const offsets: number[] = [];
      const controller = new AbortController();
      let requestCount = 0;
      let bodyRejection: Promise<unknown> | undefined;
      const request: typeof fetch = async (input, init) => {
        requestCount += 1;
        if (requestCount !== 2) return fetch(input, init);
        const response = await fetch(input, { ...init, signal: controller.signal });
        controller.abort(new DOMException("body interrupted", name));
        bodyRejection = response
          .clone()
          .json()
          .then(
            () => new Error("Expected the response body to be interrupted."),
            (error: unknown) => error,
          );
        return response;
      };
      server.use(
        http.post(endpoint, async ({ request }) => {
          const body = z
            .object({ variables: z.object({ offset: z.number() }) })
            .parse(await request.json());
          offsets.push(body.variables.offset);
          return HttpResponse.json({
            data: {
              webClimbsForLocation: Array.from({ length: 25 }, (_, index) => ({
                ...kayaClimb,
                id: String(index + 1),
                area: { id: "100", name: "Parent" },
                subarea: null,
              })),
            },
          });
        }),
      );
      const result = await new KayaCatalogueAdapter(
        request,
        async () => "test-token",
      ).getAreaRoutes("100");
      await expect(bodyRejection).resolves.toMatchObject({ name });
      expect(offsets).toEqual([0, 25]);
      expect(result.candidates).toHaveLength(25);
      expect(result.coverage).toBe("truncated");
    },
  );

  it("still throws for a genuinely malformed JSON response body", async () => {
    server.use(
      http.post(
        endpoint,
        () => new HttpResponse("{ malformed", { headers: { "content-type": "application/json" } }),
      ),
    );
    await expect(adapter().getAreaRoutes("100")).rejects.toThrow(
      "Kaya catalogue returned malformed JSON; retry later.",
    );
  });

  it("keeps initial children and stops child paging after climb paging is interrupted", async () => {
    const offsets: number[] = [];
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z
          .object({ variables: z.object({ offset: z.number() }) })
          .parse(await request.json());
        offsets.push(body.variables.offset);
        if (body.variables.offset > 0)
          return HttpResponse.json({
            data: { webClimbsForLocation: null },
            errors: [
              { message: "Error. Try again later.", extensions: { code: "INTERNAL_SERVER_ERROR" } },
            ],
          });
        return HttpResponse.json({
          data: {
            webClimbsForLocation: Array.from({ length: 25 }, (_, index) => ({
              ...kayaClimb,
              id: String(index + 1),
              area: { id: "100", name: "Parent" },
              subarea: null,
            })),
            webLocationsForLocation: Array.from({ length: 25 }, (_, index) =>
              area(String(index + 1), { parent_location: { id: "100", name: "Parent" } }),
            ),
          },
        });
      }),
    );
    const result = await adapter().getAreaRoutes("100", { includeChildren: true });
    expect(offsets).toEqual([0, 25, 25]);
    expect(result.childAreas?.areas).toHaveLength(25);
    expect(result.childAreas?.coverage).toBe("truncated");
  });

  it("paginates Red Rock climbs and children together until children finish", async () => {
    const calls: { offset: number; query: string }[] = [];
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z
          .object({ query: z.string(), variables: z.object({ offset: z.number() }) })
          .parse(await request.json());
        const offset = body.variables.offset;
        calls.push({ offset, query: body.query });
        if (offset === 50)
          return HttpResponse.json({
            data: { webClimbsForLocation: null },
            errors: [
              { message: "Error. Try again later.", extensions: { code: "INTERNAL_SERVER_ERROR" } },
            ],
          });
        return HttpResponse.json({
          data: {
            ...(body.query.includes("webClimbsForLocation")
              ? {
                  webClimbsForLocation: Array.from({ length: 25 }, (_, index) => ({
                    ...kayaClimb,
                    id: String(offset + index + 1),
                    area: { id: "2417", name: "Red Rock" },
                    subarea: null,
                  })),
                }
              : {}),
            ...(body.query.includes("webLocationsForLocation")
              ? {
                  webLocationsForLocation: Array.from(
                    { length: offset === 0 ? 25 : 10 },
                    (_, index) =>
                      area(String(offset + index + 1), {
                        name:
                          offset === 25 && index === 9
                            ? "Windy Canyon"
                            : `Child ${offset + index + 1}`,
                        parent_location: { id: "2417", name: "Red Rock" },
                      }),
                  ),
                }
              : {}),
          },
        });
      }),
    );
    const result = await adapter().getAreaRoutes("2417", { includeChildren: true });
    expect(calls.map(({ offset }) => offset)).toEqual([0, 25, 50, 50]);
    expect(calls[0]?.query).toContain("webLocationsForLocation");
    expect(calls[1]?.query).toContain("webLocationsForLocation");
    expect(calls[2]?.query).not.toContain("webLocationsForLocation");
    expect(result.candidates).toHaveLength(50);
    expect(result.childAreas?.areas).toHaveLength(35);
    expect(result.childAreas?.areas.at(-1)?.name).toBe("Windy Canyon");
    expect(result.childAreas?.coverage).toBe("unverified");
  });

  it("stops child paging when a full page repeats only filtered raw child IDs", async () => {
    const offsets: number[] = [];
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z
          .object({ query: z.string(), variables: z.object({ offset: z.number() }) })
          .parse(await request.json());
        offsets.push(body.variables.offset);
        return HttpResponse.json({
          data: {
            ...(body.query.includes("webClimbsForLocation") ? { webClimbsForLocation: [] } : {}),
            webLocationsForLocation: Array.from({ length: 25 }, () =>
              area("999", { parent_location: { id: "other", name: "Other" } }),
            ),
          },
        });
      }),
    );
    const result = await adapter().getAreaRoutes("100", { includeChildren: true });
    expect(offsets).toEqual([0, 25]);
    expect(result.childAreas).toEqual({ areas: [], complete: false, coverage: "truncated" });
    expect(result.coverage).toBe("unverified");
  });

  it("stops when a full page adds no new climb IDs", async () => {
    const offsets: number[] = [];
    const rows = Array.from({ length: 25 }, (_, index) => ({
      ...kayaClimb,
      id: String(index + 1),
      area: { id: "100", name: "Parent" },
      subarea: null,
    }));
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z
          .object({ variables: z.object({ offset: z.number() }) })
          .parse(await request.json());
        offsets.push(body.variables.offset);
        return HttpResponse.json({ data: { webClimbsForLocation: rows } });
      }),
    );
    const result = await adapter().getAreaRoutes("100");
    expect(offsets).toEqual([0, 25]);
    expect(result.candidates).toHaveLength(25);
    expect(result.coverage).toBe("truncated");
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
    expect(body).toMatchObject({ variables: { location_id: "100", offset: 0, count: 25 } });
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

  it("paginates direct children independently of climb pages", async () => {
    const calls: { offset: number; query: string }[] = [];
    server.use(
      http.post(endpoint, async ({ request }) => {
        const body = z
          .object({ query: z.string(), variables: z.object({ offset: z.number() }) })
          .parse(await request.json());
        calls.push({ offset: body.variables.offset, query: body.query });
        return HttpResponse.json({
          data: {
            ...(body.query.includes("webClimbsForLocation") ? { webClimbsForLocation: [] } : {}),
            ...(body.query.includes("webLocationsForLocation")
              ? {
                  webLocationsForLocation: Array.from(
                    { length: body.variables.offset === 0 ? 25 : 10 },
                    (_, index) => {
                      const childIndex = body.variables.offset + index;
                      return area(String(childIndex + 1), {
                        parent_location: { id: "100", name: "Parent" },
                      });
                    },
                  ),
                }
              : {}),
          },
        });
      }),
    );
    const result = await adapter().getAreaRoutes("100", { includeChildren: true });
    expect(calls.map(({ offset }) => offset)).toEqual([0, 25]);
    expect(calls[0]?.query).toContain("webClimbsForLocation");
    expect(calls[0]?.query).toContain("webLocationsForLocation");
    expect(calls[1]?.query).not.toContain("webClimbsForLocation");
    expect(result.childAreas?.areas).toHaveLength(35);
    expect(result.childAreas?.areas[24]?.externalId).toBe("25");
    expect(result.childAreas?.areas[25]?.externalId).toBe("26");
    expect(result.childAreas?.coverage).toBe("unverified");
  });

  it("still throws when the initial combined area request fails", async () => {
    server.use(http.post(endpoint, () => new HttpResponse(null, { status: 503 })));
    await expect(adapter().getAreaRoutes("100", { includeChildren: true })).rejects.toThrow(
      "Kaya catalogue request failed (HTTP 503)",
    );
  });
});

describe("KAYA public native content", () => {
  const bodies: unknown[] = [];
  afterEach(() => {
    bodies.length = 0;
  });
  function respond(body: Record<string, unknown>) {
    server.use(
      http.post(endpoint, async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(body);
      }),
    );
  }
  const base = "https://kaya-app.kayaclimb.com";
  const target = { scope: "area" as const, id: "4", url: `${base}/location/Rock` };
  const photo = "https://images.example/cover";
  const video = "https://video.example/send";
  it("checks the native slug, link, description and optional cover", async () => {
    const place = { id: "4", slug: "Rock", name: "Rock", description: "Granite", photo_url: photo };
    respond({ data: { webLocation: place } });
    const adapter = new KayaCatalogueAdapter(fetch, async () => null);
    const result = await adapter.getDetails(target);
    expect(result).toMatchObject({
      name: "Rock",
      url: target.url,
      sections: [{ text: "Granite" }],
      photos: [{ url: photo }],
    });
    expect(bodies[0]).toMatchObject({ variables: { slug: "Rock" } });
    respond({ data: { webLocation: { ...place, photo_url: null } } });
    expect((await adapter.getDetails(target)).photos).toEqual([]);
  });
  it("rejects unrelated or malformed source URLs before loading", async () => {
    respond({});
    const adapter = new KayaCatalogueAdapter(fetch, async () => null);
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
    expect(bodies).toHaveLength(0);
  });
  it("reads public climb details without a grade or description and rejects partial errors", async () => {
    const record = { webClimb: { id: "4", slug: "Rock", name: "Wall", grade: null } };
    respond({ data: record });
    const adapter = new KayaCatalogueAdapter(fetch, async () => null);
    const selection = { ...target, scope: "climb" as const, url: `${base}/climb/Rock` };
    expect(await adapter.getDetails(selection)).toMatchObject({
      url: selection.url,
      grade: undefined,
      sections: [],
    });
    expect(bodies[0]).toMatchObject({ variables: { slug: "Rock" } });
    respond({ data: record, errors: [{}] });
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
    respond({ data });
    const adapter = new KayaCatalogueAdapter(fetch, async () => null);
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
    expect(bodies[0]).toMatchObject({
      variables: { id: "4", count: 4 },
      query: expect.stringContaining("webPostsForLocation(location_id:"),
    });
    expect(await adapter.getMediaLinks(target, 1)).toEqual([{ id: "1", url: video }]);
    respond({ data, errors: [{}] });
    await expect(adapter.getPosts(target, 4)).rejects.toThrow();
  });
});
