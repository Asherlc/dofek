import { graphql } from "graphql";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ClimbingCatalogueAdapter } from "./contracts.ts";
import { catalogueSchema, createCatalogueRoot } from "./graphql.ts";
import { KayaCatalogueAdapter } from "./kaya.ts";
import { MountainProjectCatalogueAdapter } from "./mountain-project.ts";
import { OpenBetaCatalogueAdapter } from "./openbeta.ts";
import { TheCragCatalogueAdapter } from "./thecrag.ts";
import { VerticalLifeCatalogueAdapter } from "./vertical-life.ts";

const server = setupServer();
const kaya = "https://kaya-beta.kayaclimb.com/graphql";
const openBeta = "https://api.openbeta.io";
const verticalArea = "https://vlcapi.vertical-life.info/collection/v1/web/areas/us/rock";
const requests: Request[] = [];
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  server.resetHandlers();
  requests.length = 0;
});
afterAll(() => server.close());

function query(adapter: ClimbingCatalogueAdapter, source: string) {
  return graphql({ schema: catalogueSchema, rootValue: createCatalogueRoot([adapter]), source });
}
describe("catalogue GraphQL", () => {
  it("shares discovery between aliases and preserves partial source metadata", async () => {
    const searchAreas = vi.fn(async () => ({
      areas: [
        {
          scope: "area" as const,
          externalId: "7",
          name: "Rock",
          ancestors: [],
          coordinates: null,
          url: "https://openbeta.io/area/7",
        },
      ],
      complete: false,
      coverage: "truncated" as const,
    }));
    const result = await query(
      {
        providerId: "openbeta",
        searchAreas,
        search: async () => ({ candidates: [], complete: true }),
      },
      '{a:searchAreas(name:"Rock"){areas{name sources{sourceLabel externalId}}} b:searchAreas(name:"Rock"){complete coverage issues{status}}}',
    );
    expect(result.data).toEqual({
      a: { areas: [{ name: "Rock", sources: [{ sourceLabel: "OpenBeta", externalId: "7" }] }] },
      b: { complete: false, coverage: "truncated", issues: [{ status: "incomplete" }] },
    });
    expect(searchAreas).toHaveBeenCalledTimes(1);
  });
  it("keeps media when a source detail fails", async () => {
    server.use(
      http.post(kaya, () => HttpResponse.json({ data: { webClimbMediaLinksForClimb: [] } })),
    );
    const result = await query(
      new KayaCatalogueAdapter(fetch, async () => null),
      '{climb(provider:KAYA,id:"12"){sources{url} videos{url}}}',
    );
    expect(result.data).toEqual({ climb: { sources: null, videos: [] } });
    expect(result.errors?.[0]?.path).toEqual(["climb", "sources"]);
  });
  it("returns the photo and text of a verified Vertical-Life area", async () => {
    server.use(
      http.get(verticalArea, () =>
        HttpResponse.json({
          area: {
            unifiedId: 8,
            areaSlug: "rock",
            countrySlug: "us",
            areaName: "Rock",
            description: "<b>Wall</b>",
            image: "https://images.example/wall",
          },
        }),
      ),
    );
    const result = await query(
      new VerticalLifeCatalogueAdapter(fetch),
      '{area(provider:EIGHT_A,id:"area:8:us:rock"){name description photos{url}}}',
    );
    expect(result).toEqual({
      data: {
        area: {
          name: "Rock",
          description: "Wall",
          photos: [{ url: "https://images.example/wall" }],
        },
      },
    });
  });
  it("retains KAYA climb identity and grade from the selected source URL", async () => {
    server.use(
      http.post(kaya, () =>
        HttpResponse.json({
          data: {
            webClimb: {
              id: "7",
              slug: "face-7",
              name: "Face",
              description: "slab",
              grade: { name: "V4" },
            },
          },
        }),
      ),
    );
    const result = await query(
      new KayaCatalogueAdapter(fetch, async () => null),
      '{climb(provider:KAYA,id:"7",url:"https://kaya-app.kayaclimb.com/climb/face-7"){name description grade}}',
    );
    expect(result).toEqual({ data: { climb: { name: "Face", description: "slab", grade: "V4" } } });
  });
  it("loads a single native resource for aliases and fragments and respects field selection", async () => {
    server.use(
      http.get("https://www.mountainproject.com/api/v2/routes/12", ({ request }) => {
        requests.push(request);
        return HttpResponse.json({
          id: 12,
          title: "Face",
          difficulty: "5.9",
          thumbnail: "https://images.example/face",
          first_ascent: "1965",
          sections: [
            { title: "Description", html: "<b>Slab</b><script>bad</script>" },
            { title: "Protection", html: "Bolts" },
          ],
          access_notes: [],
        });
      }),
    );
    const adapter = new MountainProjectCatalogueAdapter();
    const source = `query { climb(provider:MOUNTAIN_PROJECT,id:"12"){name grade ...beta photos(first:1){url} comments{text}} other:climb(provider:MOUNTAIN_PROJECT,id:"12"){firstAscent}}
    fragment beta on Climb { description protection }`;
    expect(await query(adapter, source)).toEqual({
      data: {
        climb: {
          name: "Face",
          grade: "5.9",
          description: "Slab",
          protection: "Bolts",
          photos: [{ url: "https://images.example/face" }],
          comments: null,
        },
        other: { firstAscent: "1965" },
      },
    });
    expect(requests).toHaveLength(1);
    await query(adapter, source);
    expect(requests).toHaveLength(2);
  });
  it("keeps discovery lightweight and preserves source identity", async () => {
    server.use(
      http.get("https://www.mountainproject.com/api/v2/areas/5", ({ request }) => {
        requests.push(request);
        return HttpResponse.json({
          id: 5,
          title: "Rock",
          is_leaf: true,
          sections: [],
          access_notes: [],
          route_type_counts: { total: 1 },
          children: [
            { type: "Route", id: 12, title: "Face", difficulty: "5.9", route_types: ["Sport"] },
          ],
        });
      }),
    );
    const result = await query(
      new MountainProjectCatalogueAdapter(),
      '{area(provider:MOUNTAIN_PROJECT,id:"5"){climbs(first:1){id name grade url description @skip(if:true)}}}',
    );
    expect(result).toEqual({
      data: {
        area: {
          climbs: [
            {
              id: "12",
              name: "Face",
              grade: "5.9",
              url: "https://www.mountainproject.com/route/12",
            },
          ],
        },
      },
    });
    expect(requests).toHaveLength(1);
  });
  it("preserves inherited and publisher credit and distinguishes photo counts from URLs", async () => {
    server.use(
      http.get("https://www.thecrag.com/api/node/id/7", ({ request }) => {
        requests.push(request);
        return HttpResponse.json({
          data: {
            type: "area",
            id: 7,
            name: "Rock",
            numberPhotos: 6,
            topos: [{ id: "8", width: 55, height: 42 }],
            beta: [
              {
                name: "Description",
                markupHTML: "<p>Crag</p>",
                copyrightID: "4",
                publisherID: "6",
              },
              {
                name: "Access Issues",
                markupHTML: "Closed",
                inheritedFrom: { id: 1, urlStub: "region" },
              },
            ],
          },
        });
      }),
    );
    const result = await query(
      new TheCragCatalogueAdapter({ request: fetch, environment: "production" }),
      '{area(provider:THECRAG,id:"7"){description access photoCount photos{url} topos{id width} sections{publisherId copyrightId inheritedFrom}}}',
    );
    expect(result).toEqual({
      data: {
        area: {
          description: "Crag",
          access: "Closed",
          photoCount: 6,
          photos: null,
          topos: [{ id: "8", width: 55 }],
          sections: [
            { publisherId: "6", copyrightId: "4", inheritedFrom: null },
            { publisherId: null, copyrightId: null, inheritedFrom: "1" },
          ],
        },
      },
    });
    expect(requests[0]?.url).toContain("info");
    expect(requests[0]?.headers.get("cache-control")).toContain("no-cache");
    expect(requests[0]?.headers.has("cookie")).toBe(false);
  });
  it("isolates media failures, rejects oversized collections before dispatch and sanitizes errors", async () => {
    server.use(
      http.post(kaya, ({ request }) => {
        requests.push(request);
        return new HttpResponse("sensitive transport details", { status: 503 });
      }),
    );
    const result = await query(
      new KayaCatalogueAdapter(fetch, async () => null),
      '{climb(provider:KAYA,id:"10"){id videos(first:1){url} comments(first:1000){text}}}',
    );
    expect(result.data).toEqual({ climb: { id: "10", videos: null, comments: null } });
    expect(result.errors).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain("sensitive");
    expect(requests).toHaveLength(1);
  });
  it("returns tagged OpenBeta media with the original target", async () => {
    const uuid = "9e9f275c-859b-5612-aa78-4fb21dad6d8f";
    server.use(
      http.post(openBeta, ({ request }) => {
        requests.push(request);
        return HttpResponse.json({
          data: {
            area: {
              uuid,
              mediaPagination: {
                mediaConnection: {
                  edges: [
                    {
                      node: {
                        id: "a",
                        mediaUrl: "/a.jpg",
                        entityTags: [{ targetId: "child", type: 0 }],
                      },
                    },
                  ],
                },
              },
            },
          },
        });
      }),
    );
    expect(
      await query(
        new OpenBetaCatalogueAdapter(fetch),
        `{area(provider:OPENBETA,id:"${uuid}"){photos(first:1){id url targets{id type}}}}`,
      ),
    ).toEqual({
      data: {
        area: {
          photos: [
            {
              id: "a",
              url: "https://media.openbeta.io/a.jpg",
              targets: [{ id: "child", type: "climb" }],
            },
          ],
        },
      },
    });
    expect(requests).toHaveLength(1);
  });
  it("separates KAYA captions, ascent comments and links", async () => {
    server.use(
      http.post(kaya, async ({ request }) =>
        HttpResponse.json({
          data: (await request.text()).includes("webPostsForClimb")
            ? {
                webPostsForClimb: [
                  {
                    id: "3",
                    items: [
                      {
                        id: "2",
                        climb: { slug: "face" },
                        caption: "Caption",
                        ascent: { comment: "Beta" },
                      },
                    ],
                  },
                ],
              }
            : {
                webClimbMediaLinksForClimb: [
                  { id: "5", url: "https://video.example/link", thumbnail_url: null },
                ],
              },
        }),
      ),
    );
    const adapter = new KayaCatalogueAdapter(fetch, async () => null);
    expect(
      await query(
        adapter,
        '{climb(provider:KAYA,id:"4"){comments(first:1){text caption postId sourceUrl} videos(first:1){url}}}',
      ),
    ).toEqual({
      data: {
        climb: {
          comments: [
            {
              text: "Beta",
              caption: "Caption",
              postId: "3",
              sourceUrl: "https://kaya-app.kayaclimb.com/post/face/3/2",
            },
          ],
          videos: [{ url: "https://video.example/link" }],
        },
      },
    });
  });
  it("batches concurrent theCrag reads and matches out-of-order rows by native ID", async () => {
    server.use(
      http.get("https://www.thecrag.com/api/node/ids", ({ request }) => {
        requests.push(request);
        return HttpResponse.json({
          data: [
            { id: 92, type: "route", name: "Second", grade: "16" },
            { id: "91", type: "route", name: "First", grade: "15" },
          ],
        });
      }),
    );
    const result = await query(
      new TheCragCatalogueAdapter({ request: fetch, environment: "production" }),
      '{left:climb(provider:THECRAG,id:"91"){name grade} right:climb(provider:THECRAG,id:"92"){name} absent:climb(provider:THECRAG,id:"93"){name}}',
    );
    expect(result.data).toEqual({
      left: { name: "First", grade: "15" },
      right: { name: "Second" },
      absent: { name: null },
    });
    expect(result.errors?.map((error) => error.path)).toEqual([["absent", "name"]]);
    expect(requests).toHaveLength(1);
  });
  it("rejects mismatched native identities", async () => {
    server.use(
      http.get(verticalArea, () =>
        HttpResponse.json({
          area: { unifiedId: 8, countrySlug: "us", areaSlug: "rock", areaName: "Rock" },
        }),
      ),
    );
    const adapter = new VerticalLifeCatalogueAdapter(fetch);
    const result = await query(
      adapter,
      '{area(provider:EIGHT_A,id:"area:9:us:rock"){description}}',
    );
    expect(result.errors?.[0]?.path).toEqual(["area", "description"]);
  });
});

describe("provider field isolation", () => {
  it("isolates invalid inputs, corrupt rows and duplicates in one theCrag batch", async () => {
    server.use(
      http.get("https://www.thecrag.com/api/node/ids", ({ request }) => {
        requests.push(request);
        return HttpResponse.json({
          data: [
            {
              type: "route",
              id: "91",
              name: "Face",
              grade: "16",
              stars: 3,
              beta: [
                {
                  name: "Description",
                  markupHTML: "Slab",
                  attribute: { publication: { name: "Guide" } },
                },
                { name: "Blank", markupHTML: "<br>" },
              ],
            },
            { type: "route", id: "92", name: 42 },
            { type: "area", id: 93, name: "Other" },
            { type: "route", id: 94, name: "One" },
            { type: "route", id: 94, name: "Two" },
            { type: "route", id: 95, name: "Face" },
            { id: "95" },
            null,
          ],
        });
      }),
    );
    const result = await query(
      new TheCragCatalogueAdapter({ request: fetch, environment: "production" }),
      `{
      good:climb(provider:THECRAG,id:"91"){url name grade rating sections{credit text inheritedFrom}}
      bad:climb(provider:THECRAG,id:"bad"){name}
      corrupt:climb(provider:THECRAG,id:"92"){name}
      wrong:climb(provider:THECRAG,id:"93"){name}
      duplicate:climb(provider:THECRAG,id:"94"){name}
      ambiguous:climb(provider:THECRAG,id:"95"){name}
    }`,
    );
    expect(result.data?.good).toEqual({
      url: "https://www.thecrag.com/route/91",
      name: "Face",
      grade: "16",
      rating: 3,
      sections: [{ credit: "Guide", text: "Slab", inheritedFrom: null }],
    });
    expect(result.errors?.map((error) => error.path?.[0]).sort()).toEqual([
      "ambiguous",
      "bad",
      "corrupt",
      "duplicate",
      "wrong",
    ]);
    expect(requests.map((request) => request.url)).toEqual([
      "https://www.thecrag.com/api/node/ids?id=91%2C92%2C93%2C94%2C95&show=info%2Ctopo&markupType=html",
    ]);
  });
  it("keeps valid theCrag metadata and drops malformed entries with their text", async () => {
    server.use(
      http.get("https://www.thecrag.com/api/node/id/7", () =>
        HttpResponse.json({
          data: {
            id: 7,
            type: "route",
            name: "Face",
            grade: 42,
            stars: "bad",
            numberPhotos: -1,
            topos: [{ id: "8", width: 10, height: 20 }, { id: 9 }],
            beta: [
              { name: "Description", markupHTML: "Dropped", publisherID: {} },
              { name: "Description", markupHTML: "Slab", publisherID: 12 },
            ],
          },
        }),
      ),
    );
    const result = await query(
      new TheCragCatalogueAdapter({ request: fetch, environment: "production" }),
      '{climb(provider:THECRAG,id:"7"){name grade rating photoCount topos{id} sections{sourceKey text publisherId}}}',
    );
    expect(result).toEqual({
      data: {
        climb: {
          name: "Face",
          grade: null,
          rating: null,
          photoCount: null,
          topos: [{ id: "8" }],
          sections: [{ sourceKey: "beta.1", text: "Slab", publisherId: "12" }],
        },
      },
    });
  });
  it("keeps OpenBeta area and climb directions in access and their labeled sections", async () => {
    const uuid = "9e9f275c-859b-5612-aa78-4fb21dad6d8f";
    const parent = { uuid, area_name: "Wall", metadata: {} };
    server.use(
      http.post(openBeta, ({ request }) => {
        requests.push(request);
        return HttpResponse.json({
          data: {
            area: {
              ...parent,
              totalClimbs: 1,
              content: { description: "Rock", areaLocation: "Trail" },
            },
            climb: {
              uuid,
              name: "Face",
              fa: "1960",
              metadata: {},
              grades: { yds: "5.9" },
              type: { sport: true },
              parent,
              content: { description: "Slab", location: "Base", protection: "Bolts" },
            },
          },
        });
      }),
    );
    expect(
      await query(
        new OpenBetaCatalogueAdapter(fetch),
        `{
      area(provider:OPENBETA,id:"${uuid}"){name access description url}
      climb(provider:OPENBETA,id:"${uuid}"){name url grade access description protection firstAscent sections{sourceKey text}}
    }`,
      ),
    ).toEqual({
      data: {
        area: {
          name: "Wall",
          access: "Trail",
          description: "Rock",
          url: `https://openbeta.io/area/${uuid}`,
        },
        climb: {
          name: "Face",
          url: `https://openbeta.io/climb/${uuid}`,
          grade: "5.9",
          description: "Slab",
          access: "Base",
          protection: "Bolts",
          firstAscent: "1960",
          sections: [
            { sourceKey: "content.description", text: "Slab" },
            { sourceKey: "content.location", text: "Base" },
            { sourceKey: "content.protection", text: "Bolts" },
          ],
        },
      },
    });
  });
});

describe("catalogue query bounds and completion", () => {
  const area = {
    scope: "area" as const,
    name: "Wall",
    externalId: "1",
    url: "https://www.mountainproject.com/area/1",
    ancestors: [],
    coordinates: null,
  };
  const candidates = ["2", "3"].map((externalId) => ({
    providerId: "mountain-project" as const,
    externalId,
    name: "Face",
    kind: "route" as const,
    setting: "outdoor" as const,
    locations: [],
    grade: "5.9",
    angle: null,
    tags: [],
    url: `https://www.mountainproject.com/route/${externalId}`,
  }));
  const adapter: ClimbingCatalogueAdapter = {
    providerId: "mountain-project",
    search: async () => ({ candidates, complete: true }),
    searchNearby: async () => ({ areas: [area], complete: true }),
    getAreaRoutes: async () => ({
      searchArea: { name: "Wall", externalId: "1", coordinates: null, scope: "area" },
      candidates,
      complete: true,
    }),
  };
  it("ranks the strongest name across providers before applying first", async () => {
    const other: ClimbingCatalogueAdapter = {
      providerId: "kaya",
      search: async () => ({
        candidates: candidates.map((row) => ({
          ...row,
          providerId: "kaya",
          url: "https://kaya-app.kayaclimb.com/climb/face",
          name: "Face Left",
        })),
        complete: true,
      }),
    };
    for (const adapters of [
      [other, adapter],
      [adapter, other],
    ]) {
      const result = await graphql({
        schema: catalogueSchema,
        rootValue: createCatalogueRoot(adapters),
        source: '{searchClimbs(name:"Face",first:1){climbs{name}}}',
      });
      expect(result).toEqual({ data: { searchClimbs: { climbs: [{ name: "Face" }] } } });
    }
  });
  it.each(["web", "api"])(
    "expands the primary %s area through the same adapter",
    async (primary) => {
      const source = (adapterId: string): ClimbingCatalogueAdapter => ({
        ...adapter,
        adapterId,
        searchAreas: async () => ({ areas: [area], complete: true }),
        getAreaRoutes: async () => ({
          searchArea: {
            externalId: area.externalId,
            name: area.name,
            scope: "area",
            coordinates: null,
          },
          candidates: candidates.map((row) => ({ ...row, name: adapterId })),
          complete: true,
        }),
      });
      const alternate = primary === "web" ? "api" : "web";
      const result = await graphql({
        schema: catalogueSchema,
        rootValue: createCatalogueRoot([source(primary), source(alternate)]),
        source: '{searchAreas(name:"Wall"){areas{climbs(first:1){name}}}}',
      });
      expect(result).toEqual({
        data: { searchAreas: { areas: [{ climbs: [{ name: primary }] }] } },
      });
    },
  );
  it("reuses the resolved adapter for explicit and discovered area routes", async () => {
    const getAreaRoutes = vi.fn(adapter.getAreaRoutes);
    const result = await graphql({
      schema: catalogueSchema,
      rootValue: createCatalogueRoot([
        {
          ...adapter,
          adapterId: "web",
          getAreaRoutes,
          searchAreas: async () => ({ areas: [area], complete: true }),
        },
        { ...adapter, adapterId: "api" },
      ]),
      source:
        '{area(provider:MOUNTAIN_PROJECT,id:"1",url:"https://www.mountainproject.com/area/1"){climbs(first:1){id}} searchAreas(name:"Wall"){areas{climbs(first:1){id}}}}',
    });
    const expected = { climbs: [{ id: "2" }] };
    expect(result).toEqual({ data: { area: expected, searchAreas: { areas: [expected] } } });
    expect(getAreaRoutes).toHaveBeenCalledOnce();
  });
  it("keeps the selected adapters for the entire operation", async () => {
    const adapters = [
      { ...adapter, getDetails: async () => ({ name: "Original", url: area.url }) },
    ];
    const rootValue = createCatalogueRoot(adapters);
    adapters[0] = { ...adapter, getDetails: async () => ({ name: "Replacement", url: area.url }) };
    expect(
      await graphql({
        schema: catalogueSchema,
        rootValue,
        source: '{area(provider:MOUNTAIN_PROJECT,id:"1"){name}}',
      }),
    ).toEqual({ data: { area: { name: "Original" } } });
  });
  it("preserves provider sources and distinct limits for repeated searches", async () => {
    const search = vi.fn(adapter.search);
    const searchNearby = vi.fn(async () => ({ areas: [area], complete: true }));
    const result = await query(
      { ...adapter, search, searchNearby },
      `{
      nearby:searchNearby(latitude:37,longitude:-120,radiusMeters:500,first:1){complete coverage areas{name url id provider}}
      all:searchClimbs(name:"Face",first:50){complete climbs{id sources{externalId}}}
      limited:searchClimbs(name:"Face",first:1){complete coverage climbs{name provider}}
    }`,
    );
    expect(result).toEqual({
      data: {
        nearby: {
          complete: true,
          coverage: "confirmed",
          areas: [{ name: "Wall", url: area.url, id: "1", provider: "MOUNTAIN_PROJECT" }],
        },
        all: {
          complete: true,
          climbs: candidates.map(({ externalId }) => ({
            id: externalId,
            sources: [{ externalId }],
          })),
        },
        limited: {
          complete: false,
          coverage: "truncated",
          climbs: [{ name: "Face", provider: "MOUNTAIN_PROJECT" }],
        },
      },
    });
    expect(searchNearby).toHaveBeenCalledWith(37, -120, 500);
    expect(search).toHaveBeenCalledTimes(1);
  });
  it("shares the underlying route list and distinguishes unknown, limited and complete lists", async () => {
    const getAreaRoutes = vi.fn(async () => ({
      searchArea: { name: "Wall", externalId: "1", coordinates: null, scope: "area" as const },
      candidates,
      complete: true,
    }));
    const source =
      '{area(provider:MOUNTAIN_PROJECT,id:"1"){climbs(first:1){id sources{externalId}} all:climbsComplete(first:2) limited:climbsComplete(first:1) allCoverage:climbsCoverage(first:2) limitedCoverage:climbsCoverage(first:1)}}';
    expect(await query({ ...adapter, getAreaRoutes }, source)).toEqual({
      data: {
        area: {
          climbs: [{ id: "2", sources: [{ externalId: "2" }] }],
          all: true,
          limited: false,
          allCoverage: "confirmed",
          limitedCoverage: "truncated",
        },
      },
    });
    expect(getAreaRoutes).toHaveBeenCalledTimes(1);
    expect(await query({ ...adapter, getAreaRoutes: undefined }, source)).toEqual({
      data: {
        area: { climbs: null, all: null, limited: null, allCoverage: null, limitedCoverage: null },
      },
    });
    const cause = Object.assign(new Error("offline"), {
      extensions: { diagnostic: "unpublished" },
    });
    const failure = await query(
      {
        ...adapter,
        getAreaRoutes: async () => {
          throw cause;
        },
      },
      source,
    );
    expect(failure.errors?.[0]?.message).toBe("Area route lookup failed.");
    expect(failure.errors?.[0]?.cause).toMatchObject({ cause });
    expect(JSON.stringify(failure)).not.toContain("unpublished");
  });
  it("returns unavailable fields and rejects invalid limits independently", async () => {
    const result = await query(
      adapter,
      `{
      good:climb(provider:MOUNTAIN_PROJECT,id:"2"){id url name grade sections{text} rating firstAscent photoCount topos{id} photos{url} sources{url}}
      unknown:area(provider:KAYA,id:"12"){id}
      invalid:searchClimbs(name:"Face",first:0){complete}
      oversized:searchAreas(name:"Wall",first:51){complete}
    }`,
    );
    expect(result.data?.good).toEqual({
      id: "2",
      url: null,
      name: null,
      grade: null,
      sections: null,
      rating: null,
      firstAscent: null,
      photoCount: null,
      topos: null,
      photos: null,
      sources: [],
    });
    expect(result.errors?.map((error) => error.message).sort()).toEqual([
      "Catalogue provider is not configured.",
      "first must be between 1 and 50.",
      "first must be between 1 and 50.",
    ]);
  });
  it("shares post photos with comments and preserves provider errors", async () => {
    const getPosts = vi.fn(async () => [
      { postId: "1", text: "Text" },
      { postId: "2", photoUrl: "https://images.example/send" },
    ]);
    const result = await query(
      {
        ...adapter,
        getPosts,
        getDetails: async () => {
          throw new Error("private");
        },
      },
      '{climb(provider:MOUNTAIN_PROJECT,id:"2"){photos{url} comments{postId} name}}',
    );
    expect(result.data).toEqual({
      climb: {
        photos: [{ url: "https://images.example/send" }],
        comments: [{ postId: "1" }, { postId: "2" }],
        name: null,
      },
    });
    expect(result.errors?.[0]?.extensions.code).toBe("PROVIDER_FAILED");
    expect(result.errors?.[0]?.cause).toMatchObject({ cause: new Error("private") });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(getPosts).toHaveBeenCalledTimes(1);
    server.use(
      http.get("https://www.mountainproject.com/api/v2/areas/1", () => HttpResponse.json({})),
    );
    const malformed = await query(
      new MountainProjectCatalogueAdapter(),
      '{area(provider:MOUNTAIN_PROJECT,id:"1"){name}}',
    );
    expect(malformed.errors?.[0]?.extensions.code).toBe("INVALID_PROVIDER_DATA");
  });
});

it("limits OpenBeta photos, preserves target areas and rejects errors or missing media", async () => {
  const uuid = "9e9f275c-859b-5612-aa78-4fb21dad6d8f";
  const node = { id: "1", mediaUrl: "/photo", username: "credit" };
  const edges = [
    { node },
    { node: { ...node, id: "2", entityTags: [{ targetId: uuid, type: 1 }] } },
    { node },
  ];
  const data = { climb: { uuid, mediaPagination: { mediaConnection: { edges } } } };
  const bodies: unknown[] = [];
  const responses = [{ data }, { data: {} }, { data, errors: [{}] }];
  server.use(
    http.post(openBeta, async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json(responses.shift());
    }),
  );
  const adapter = new OpenBetaCatalogueAdapter(fetch);
  const source = `{climb(provider:OPENBETA,id:"${uuid}"){photos(first:2){id url credit targets{id type}}}}`;
  expect(await query(adapter, source)).toEqual({
    data: {
      climb: {
        photos: [
          { id: "1", url: "https://media.openbeta.io/photo", credit: "credit", targets: null },
          {
            id: "2",
            url: "https://media.openbeta.io/photo",
            credit: "credit",
            targets: [{ id: uuid, type: "area" }],
          },
        ],
      },
    },
  });
  expect(bodies[0]).toMatchObject({
    query: expect.stringContaining("climb(uuid:"),
    variables: { uuid, first: 2 },
  });
  expect((await query(adapter, source)).errors?.[0]?.extensions.code).toBe("PROVIDER_FAILED");
  expect((await query(adapter, source)).errors?.[0]?.extensions.code).toBe("INVALID_PROVIDER_DATA");
});
it("keeps unverified caller URLs out of attribution when details are unavailable", async () => {
  const result = await query(
    { providerId: "kaya", search: async () => ({ candidates: [], complete: false }) },
    '{climb(provider:KAYA,id:"1",url:"https://other.example/unverified"){url sources{url}}}',
  );
  expect(result).toEqual({ data: { climb: { url: null, sources: [] } } });
});

it("does not dispatch an all-invalid theCrag batch", async () => {
  server.use(
    http.get("https://www.thecrag.com/api/node/*", ({ request }) => {
      requests.push(request);
      return HttpResponse.json({});
    }),
  );
  const result = await query(
    new TheCragCatalogueAdapter({ request: fetch, environment: "production" }),
    '{area(provider:THECRAG,id:"bad"){name} climb(provider:THECRAG,id:"0"){name}}',
  );
  expect(result.errors?.map((error) => error.path?.[0]).sort()).toEqual(["area", "climb"]);
  expect(requests).toHaveLength(0);
});
