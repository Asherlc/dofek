import { graphql } from "graphql";
import { describe, expect, it, vi } from "vitest";
import type { ClimbingCatalogueAdapter } from "./contracts.ts";
import { catalogueSchema, createCatalogueRoot } from "./graphql.ts";
import { KayaCatalogueAdapter } from "./kaya.ts";
import { MountainProjectCatalogueAdapter } from "./mountain-project.ts";
import { OpenBetaCatalogueAdapter } from "./openbeta.ts";
import { TheCragCatalogueAdapter } from "./thecrag.ts";
import { VerticalLifeCatalogueAdapter } from "./vertical-life.ts";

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
    }));
    const result = await query(
      {
        providerId: "openbeta",
        searchAreas,
        search: async () => ({ candidates: [], complete: true }),
      },
      '{a:searchAreas(name:"Rock"){areas{name sources{sourceLabel externalId}}} b:searchAreas(name:"Rock"){complete issues{status}}}',
    );
    expect(result.data).toEqual({
      a: { areas: [{ name: "Rock", sources: [{ sourceLabel: "OpenBeta", externalId: "7" }] }] },
      b: { complete: false, issues: [{ status: "incomplete" }] },
    });
    expect(searchAreas).toHaveBeenCalledTimes(1);
  });
  it("keeps media when a source detail fails", async () => {
    const result = await query(
      new KayaCatalogueAdapter(
        async () => Response.json({ data: { webClimbMediaLinksForClimb: [] } }),
        async () => null,
      ),
      '{climb(provider:KAYA,id:"12"){sources{url} videos{url}}}',
    );
    expect(result.data).toEqual({ climb: { sources: null, videos: [] } });
    expect(result.errors?.[0]?.path).toEqual(["climb", "sources"]);
  });
  it("returns the photo and text of a verified Vertical-Life area", async () => {
    const result = await query(
      new VerticalLifeCatalogueAdapter(async () =>
        Response.json({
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
    const result = await query(
      new KayaCatalogueAdapter(
        async () =>
          Response.json({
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
        async () => null,
      ),
      '{climb(provider:KAYA,id:"7",url:"https://kaya-app.kayaclimb.com/climb/face-7"){name description grade}}',
    );
    expect(result).toEqual({ data: { climb: { name: "Face", description: "slab", grade: "V4" } } });
  });
  it("loads a single native resource for aliases and fragments and respects field selection", async () => {
    const request = vi.fn(async () =>
      Response.json({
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
      }),
    );
    const adapter = new MountainProjectCatalogueAdapter(request);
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
    expect(request).toHaveBeenCalledTimes(1);
    await query(adapter, source);
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("keeps discovery lightweight and preserves source identity", async () => {
    const request = vi.fn(async () =>
      Response.json({
        id: 5,
        title: "Rock",
        is_leaf: true,
        sections: [],
        access_notes: [],
        route_type_counts: { total: 1 },
        children: [
          { type: "Route", id: 12, title: "Face", difficulty: "5.9", route_types: ["Sport"] },
        ],
      }),
    );
    const result = await query(
      new MountainProjectCatalogueAdapter(request),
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
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("preserves inherited and publisher credit and distinguishes photo counts from URLs", async () => {
    const request = vi.fn(async () =>
      Response.json({
        data: {
          type: "area",
          id: 7,
          name: "Rock",
          numberPhotos: 6,
          topos: [{ id: "8", width: 55, height: 42 }],
          beta: [
            { name: "Description", markupHTML: "<p>Crag</p>", copyrightID: "4", publisherID: "6" },
            {
              name: "Access Issues",
              markupHTML: "Closed",
              inheritedFrom: { id: 1, urlStub: "region" },
            },
          ],
        },
      }),
    );
    const result = await query(
      new TheCragCatalogueAdapter({ request, environment: "production" }),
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
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("info"),
      expect.objectContaining({ credentials: "same-origin", cache: "no-store" }),
    );
  });
  it("isolates media failures, rejects oversized collections before dispatch and sanitizes errors", async () => {
    const request = vi.fn(async () => {
      throw new Error("sensitive transport details");
    });
    const result = await query(
      new KayaCatalogueAdapter(request, async () => null),
      '{climb(provider:KAYA,id:"10"){id videos(first:1){url} comments(first:1000){text}}}',
    );
    expect(result.data).toEqual({ climb: { id: "10", videos: null, comments: null } });
    expect(result.errors).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain("sensitive");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("returns tagged OpenBeta media with the original target", async () => {
    const uuid = "9e9f275c-859b-5612-aa78-4fb21dad6d8f";
    const request = vi.fn(async () =>
      Response.json({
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
      }),
    );
    expect(
      await query(
        new OpenBetaCatalogueAdapter(request),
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
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("separates KAYA captions, ascent comments and links", async () => {
    const request = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      Response.json({
        data: String(init?.body).includes("webPostsForClimb")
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
    );
    const adapter = new KayaCatalogueAdapter(request, async () => null);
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
    const request = vi.fn(async () =>
      Response.json({
        data: [
          { id: 92, type: "route", name: "Second", grade: "16" },
          { id: "91", type: "route", name: "First", grade: "15" },
        ],
      }),
    );
    const result = await query(
      new TheCragCatalogueAdapter({ request, environment: "production" }),
      '{left:climb(provider:THECRAG,id:"91"){name grade} right:climb(provider:THECRAG,id:"92"){name} absent:climb(provider:THECRAG,id:"93"){name}}',
    );
    expect(result.data).toEqual({
      left: { name: "First", grade: "15" },
      right: { name: "Second" },
      absent: { name: null },
    });
    expect(result.errors?.map((error) => error.path)).toEqual([["absent", "name"]]);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("rejects mismatched native identities", async () => {
    const adapter = new VerticalLifeCatalogueAdapter(async () =>
      Response.json({
        area: { unifiedId: 8, countrySlug: "us", areaSlug: "rock", areaName: "Rock" },
      }),
    );
    const result = await query(
      adapter,
      '{area(provider:EIGHT_A,id:"area:9:us:rock"){description}}',
    );
    expect(result.errors?.[0]?.path).toEqual(["area", "description"]);
  });
});
