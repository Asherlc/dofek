import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ClimbingCatalogue } from "./catalogue.ts";
import type { CatalogueSeed } from "./contracts.ts";
import { ClimbingCatalogueSearch } from "./search.ts";
import { TheCragApiCatalogueAdapter, TheCragCatalogueAdapter } from "./thecrag.ts";

const seed: CatalogueSeed = {
  providerId: "eight-a",
  externalId: null,
  sourceUrl: null,
  name: "Test Route",
  kind: "route",
  setting: "outdoor",
  locations: [],
};
const detail = {
  data: {
    id: "42",
    type: "route",
    name: "Test Route",
    grade: "6a",
    flags: { IsSport: 1 },
    ancestors: [
      { id: 7, name: "Test Crag" },
      { id: 8, name: "Test Wall" },
    ],
  },
};

describe("TheCragCatalogueAdapter", () => {
  it("resolves the canonical native route URL and rejects conflicting IDs", async () => {
    const request = vi.fn(() => Response.json(detail));
    server.use(http.get(`${api}/node/id/42`, request));
    const adapter = new TheCragCatalogueAdapter({ request: fetch, environment: "production" });
    const input = {
      ...seed,
      providerId: "thecrag",
      sourceUrl: "https://www.thecrag.com/route/42",
      name: null,
    };
    const [result] = await new ClimbingCatalogueSearch([adapter]).search(input);
    expect(result?.matches[0]?.confidence).toBe("source");
    await expect(adapter.search({ ...input, externalId: "43" })).rejects.toThrow();
    expect(request).toHaveBeenCalledOnce();
  });
  it.each(["route/42/extra", "world/route/42", "area/42", "route/abc"])(
    "rejects a noncanonical native path %s before fetching",
    async (path) => {
      const request = vi.fn(() => Response.json(detail));
      server.use(http.get(`${api}/*`, request));
      const adapter = new TheCragCatalogueAdapter({ request: fetch, environment: "production" });
      await expect(
        adapter.search({
          ...seed,
          providerId: "thecrag",
          externalId: "42",
          sourceUrl: `https://www.thecrag.com/${path}`,
        }),
      ).rejects.toThrow(/invalid or disagrees/);
      expect(request).not.toHaveBeenCalled();
    },
  );
  it("resolves only a missing native ID from the provider's own URL", async () => {
    server.use(http.get(`${api}/node/id/42`, () => Response.json(detail)));
    const adapter = new TheCragCatalogueAdapter({ request: fetch, environment: "production" });
    const sourceUrl = "https://www.thecrag.com/route/42/";
    const native = await adapter.search({
      ...seed,
      providerId: "thecrag",
      externalId: "42",
      sourceUrl,
    });
    expect(native.candidates[0]?.externalId).toBe("42");
    expect(native).not.toHaveProperty("resolvedSourceId");
    const foreign = await adapter.search({ ...seed, sourceUrl, name: null });
    expect(foreign.candidates).toEqual([]);
    expect(foreign).not.toHaveProperty("resolvedSourceId");
  });
  it("retains only relevant hits when the next alias lookup fails", async () => {
    server.use(
      http.get(`${api}/lookup/node`, ({ request }) =>
        new URL(request.url).searchParams.get("search") === seed.name
          ? Response.json({
              data: [
                { id: 99, name: "Unrelated", type: "route" },
                { id: 42, name: seed.name, type: "route" },
              ],
            })
          : new Response(null, { status: 503 }),
      ),
      http.get(`${api}/node/id/42`, () => Response.json(detail)),
      http.get(`${api}/node/id/99`, () =>
        Response.json({ data: { ...detail.data, id: 99, name: "Unrelated" } }),
      ),
    );
    const adapter = new TheCragCatalogueAdapter({ request: fetch, environment: "production" });
    await expect(adapter.search({ ...seed, aliases: ["Old name"] })).rejects.toMatchObject({
      partial: { coverage: "truncated", complete: false, candidates: [{ externalId: "42" }] },
    });
  });
  it("prioritizes an exact hit before spending the five detail reads", async () => {
    const request = vi.fn((url: URL) => {
      if (url.pathname === "/api/lookup/node")
        return Response.json({
          data: [1, 2, 3, 4, 5, 42].map((id) => ({
            id,
            type: "route",
            name: id === 42 ? "Test Route" : "Test Route Left",
          })),
        });
      const id = url.pathname.split("/").at(-1);
      return Response.json({ data: { ...detail.data, id } });
    });
    server.use(http.get(`${api}/*`, ({ request: incoming }) => request(new URL(incoming.url))));
    const result = await new TheCragCatalogueAdapter({
      request: fetch,
      environment: "production",
    }).search(seed);
    expect(result.candidates[0]?.externalId).toBe("42");
    expect(request).toHaveBeenCalledTimes(6);
  });
  it("keeps theCrag provider identity while exposing distinct adapter IDs", () => {
    const request = vi.fn<typeof fetch>();
    const web = new TheCragCatalogueAdapter({ request, environment: "production" });
    const api = new TheCragApiCatalogueAdapter({ request, environment: "production" });
    expect(web).toMatchObject({ adapterId: "thecrag-web", providerId: "thecrag" });
    expect(api).toMatchObject({ adapterId: "thecrag-api", providerId: "thecrag" });
  });
  it("exposes bounded browser area prefix search and nearby lookup", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ data: { visible: [] } }));
    const adapter = new TheCragCatalogueAdapter({ request, environment: "production" });
    await expect(adapter.searchAreas("Test")).resolves.toMatchObject({
      areas: [],
      complete: false,
      coverage: "unverified",
    });
    await expect(adapter.searchNearby(37, -122, 1000)).resolves.toMatchObject({
      areas: [],
      complete: false,
      coverage: "unverified",
    });
  });
  it("returns only direct child routes after confirming the area ID", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          data: {
            id: "42",
            type: "area",
            name: "Test Area",
            ancestors: [{ id: "7", name: "Test Crag" }],
          },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: [
            { id: "99", type: "route", name: "Direct", parentID: "42" },
            { id: "99", type: "route", name: "Direct", parentID: "42" },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: {
            ...detail.data,
            id: "99",
            name: "Direct",
            ancestors: [
              { id: "7", name: "Test Crag" },
              { id: "42", name: "Test Area" },
            ],
          },
        }),
      );
    const result = await new TheCragCatalogueAdapter({
      request,
      environment: "production",
    }).getAreaRoutes("42");
    expect(result.candidates.map((route) => route.externalId)).toEqual(["99"]);
    expect(result.candidates[0]?.locations.map((area) => area.name)).toEqual([
      "Test Crag",
      "Test Area",
    ]);
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("rejects a child route response containing an unrelated parent", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ data: { id: "42", type: "area", name: "Test Area", ancestors: [] } }),
      )
      .mockResolvedValueOnce(
        Response.json({ data: [{ id: "99", type: "route", name: "Other", parentID: "43" }] }),
      );
    await expect(
      new TheCragCatalogueAdapter({ request, environment: "production" }).getAreaRoutes("42"),
    ).rejects.toMatchObject({ reason: "invalid_response" });
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each(["network", "malformed"] as const)(
    "preserves validated routes when the optional child-area request has a %s failure",
    async (failure) => {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json({ data: { id: "42", type: "area", name: "Test Area", ancestors: [] } }),
        )
        .mockResolvedValueOnce(
          Response.json({ data: [{ id: "99", type: "route", name: "Direct", parentID: "42" }] }),
        );
      if (failure === "network") request.mockRejectedValueOnce(new Error("private failure"));
      else request.mockResolvedValueOnce(Response.json({ data: [{ id: null }] }));
      const result = await new TheCragCatalogueAdapter({
        request,
        environment: "production",
      }).getAreaRoutes("42", { includeChildren: true });
      expect(result.candidates.map((route) => route.externalId)).toEqual(["99"]);
      expect(result).toMatchObject({ childAreasFailed: true });
    },
  );
  it("returns validated route results with a failed child-area issue at the facade", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ data: { id: "42", type: "area", name: "Test Area", ancestors: [] } }),
      )
      .mockResolvedValueOnce(
        Response.json({ data: [{ id: "99", type: "route", name: "Direct", parentID: "42" }] }),
      )
      .mockRejectedValueOnce(new Error("private child failure"));
    const adapter = new TheCragCatalogueAdapter({ request, environment: "production" });
    const source = {
      area: {
        externalId: "42",
        name: "Test Area",
        scope: "area" as const,
        coordinates: null,
        url: "https://www.thecrag.com/en/climbing/world/area/42",
        ancestors: [],
      },
      attribution: {
        sourceLabel: "theCrag",
        providerId: "thecrag" as const,
        externalId: "42",
        url: "https://www.thecrag.com/en/climbing/world/area/42",
      },
    };
    const result = await new ClimbingCatalogue({ adapters: [adapter] }).getAreaRoutes({
      ...source,
      sources: [source],
    });
    expect(result).toMatchObject({
      complete: false,
      climbs: [{ climb: { externalId: "99" } }],
      issues: [
        {
          providerId: "thecrag",
          status: "failed",
          message: "Direct child area lookup failed.",
        },
      ],
    });
  });
  it("rejects a self-linked optional child area at the facade and keeps routes", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ data: { id: "42", type: "area", name: "Test Area", ancestors: [] } }),
      )
      .mockResolvedValueOnce(
        Response.json({ data: [{ id: "99", type: "route", name: "Direct", parentID: "42" }] }),
      )
      .mockResolvedValueOnce(
        Response.json({
          query: { id: "42" },
          data: [{ id: "42", name: "Test Area", type: "area" }],
        }),
      );
    const adapter = new TheCragCatalogueAdapter({ request, environment: "production" });
    const source = {
      area: {
        externalId: "42",
        name: "Test Area",
        scope: "area" as const,
        coordinates: null,
        url: "https://www.thecrag.com/en/climbing/world/area/42",
        ancestors: [],
      },
      attribution: {
        sourceLabel: "theCrag",
        providerId: "thecrag" as const,
        externalId: "42",
        url: "https://www.thecrag.com/en/climbing/world/area/42",
      },
    };
    const result = await new ClimbingCatalogue({ adapters: [adapter] }).getAreaRoutes({
      ...source,
      sources: [source],
    });
    expect(result).toMatchObject({
      complete: false,
      climbs: [{ climb: { externalId: "99" } }],
      childAreas: [],
      issues: [
        {
          providerId: "thecrag",
          status: "failed",
          message: "Direct child area lookup failed.",
        },
      ],
    });
  });
  it("uses the browser node lookup for area search and keeps it incomplete", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        data: [
          { id: 11, name: "Area A", type: "area" },
          { id: 12, name: "Route A", type: "route" },
        ],
      }),
    );
    const result = await new TheCragCatalogueAdapter({
      request,
      environment: "production",
    }).searchAreas("Area");
    expect(result.areas.map((a) => a.externalId)).toEqual(["11"]);
    expect(result.complete).toBe(false);
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("/api/lookup/node?search=Area&ancestor=7546063&page-size=25"),
      expect.anything(),
    );
  });
  it("walks nested map areas, preserves ancestry and filters by radius", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        data: {
          visible: [
            {
              id: 1,
              name: "World",
              children: [
                {
                  id: 2,
                  name: "Near parent",
                  center: [-122, 37],
                  children: [
                    { id: 3, name: "Near child", center: [-122.001, 37] },
                    { id: 4, name: "Far child", center: [-123, 37] },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );
    const result = await new TheCragCatalogueAdapter({
      request,
      environment: "production",
    }).searchNearby(37, -122, 500);
    expect(result.areas.map((area) => area.externalId).sort()).toEqual(["2", "3"]);
    expect(result.areas.find((area) => area.externalId === "3")?.ancestors).toEqual([
      "World",
      "Near parent",
    ]);
    expect(result.complete).toBe(false);
    const nearbyUrl = new URL(String(request.mock.calls[0]?.[0]));
    expect(nearbyUrl.pathname).toBe("/api/map/bbox/heirachy");
    expect(nearbyUrl.searchParams.get("f")).toBe("geometry");
    const bounds = nearbyUrl.searchParams.get("s")?.split(",").map(Number);
    expect(bounds).toHaveLength(4);
    expect(bounds?.[0]).toBeCloseTo(-122.0056, 3);
    expect(bounds?.[1]).toBeCloseTo(36.9955, 3);
    expect(bounds?.[2]).toBeCloseTo(-121.9944, 3);
    expect(bounds?.[3]).toBeCloseTo(37.0045, 3);
  });
  it("rejects malformed map nodes and caps deduplicated nearby areas", async () => {
    const malformed = new TheCragCatalogueAdapter({
      request: async () =>
        Response.json({ data: { visible: [{ id: 1, name: "Broken", children: [null] }] } }),
      environment: "production",
    });
    await expect(malformed.searchNearby(37, -122, 1000)).rejects.toMatchObject({
      reason: "invalid_response",
    });

    const visible = Array.from({ length: 30 }, (_, index) => ({
      id: index < 2 ? 2 : index + 1,
      name: `Area ${index}`,
      center: [-122, 37],
    }));
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: { visible } }));
    const result = await new TheCragCatalogueAdapter({
      request,
      environment: "production",
    }).searchNearby(37, -122, 1000);
    expect(result.areas).toHaveLength(25);
    expect(result.coverage).toBe("truncated");
    expect(new Set(result.areas.map((item) => item.externalId)).size).toBe(25);
    expect(result.areas[0]?.ancestors).toEqual([]);
  });
  it("uses the documented app prefix endpoint without fallback for dot segments", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [] }));
    const adapter = new TheCragApiCatalogueAdapter({ request, environment: "production" });
    await adapter.searchAreas("Area");
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("/api/facet/areas/at/7546063/prefix-search/Area/?page=1&perPage=25"),
      expect.anything(),
    );
    expect(await adapter.searchAreas("..")).toEqual({
      areas: [],
      complete: false,
      coverage: "unverified",
    });
    expect(request).toHaveBeenCalledOnce();
  });
  it("caps area prefix results at 25 and deduplicates IDs", async () => {
    const data = Array.from({ length: 30 }, (_, index) => ({
      id: 300 + index,
      name: `Area ${index}`,
      type: "area",
    }));
    data.push({ id: 300, name: "Duplicate", type: "area" });
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data }));
    const result = await new TheCragApiCatalogueAdapter({
      request,
      environment: "production",
    }).searchAreas("Area");
    expect(result.areas).toHaveLength(25);
    expect(new Set(result.areas.map((area) => area.externalId)).size).toBe(25);
  });
  it("loads a native route ID directly and preserves root-to-leaf ancestry", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(detail));
    const adapter = new TheCragCatalogueAdapter({ request, environment: "production" });
    const result = await adapter.search({ ...seed, providerId: "thecrag", externalId: "42" });
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith(
      "https://www.thecrag.com/api/node/id/42?show=ancestors",
      expect.objectContaining({ method: "GET", redirect: "error", credentials: "same-origin" }),
    );
    expect(result).toMatchObject({
      complete: true,
      candidates: [{ externalId: "42", grade: "6a" }],
    });
    expect(result.candidates[0]?.locations.map((location) => location.name)).toEqual([
      "Test Crag",
      "Test Wall",
    ]);
  });

  it("looks up route candidates by name and aliases using the world ancestor", async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/lookup/node")
        return Response.json({
          data: [
            { id: 41, name: "Test Route", type: "area", qualifier: "ignored" },
            { id: 42, name: "Test Route", type: "route", qualifier: "ignored" },
          ],
        });
      return Response.json(detail);
    });
    const adapter = new TheCragCatalogueAdapter({ request, environment: "sandpit" });
    const result = await adapter.search({ ...seed, aliases: ["Alias Route", "Test Route"] });
    const lookup = new URL(String(request.mock.calls[0]?.[0]));
    expect(lookup.origin).toBe("https://sandpit.thecrag.com");
    expect(lookup.searchParams.get("ancestor")).toBe("7546063");
    expect(lookup.searchParams.get("page-size")).toBe("25");
    expect(request.mock.calls.every(([, init]) => init?.credentials === "same-origin")).toBe(true);
    expect(request.mock.calls.every(([, init]) => init?.redirect === "error")).toBe(true);
    expect(request.mock.contexts.every((receiver) => receiver === undefined)).toBe(true);
    expect(result.candidates.map(({ externalId }) => externalId)).toEqual(["42"]);
    expect(result.complete).toBe(false);
  });

  it("rejects a mismatched detail ID and malformed responses with clean errors", async () => {
    const adapter = new TheCragCatalogueAdapter({
      request: async () => Response.json({ data: { ...detail.data, id: "99" } }),
      environment: "production",
    });
    await expect(
      adapter.search({ ...seed, providerId: "thecrag", externalId: "42" }),
    ).rejects.toThrow("theCrag catalogue lookup failed.");
  });

  it.each([
    ["cross-origin", false, "https://example.test/api/node/id/42?show=ancestors"],
    ["redirected", true, "https://www.thecrag.com/api/node/id/42?show=ancestors"],
  ] as const)("rejects %s responses before parsing", async (_label, redirected, responseUrl) => {
    const json = vi.fn(async () => detail);
    const response = new Response(JSON.stringify(detail));
    vi.spyOn(response, "json").mockImplementation(json);
    vi.spyOn(response, "redirected", "get").mockReturnValue(redirected);
    vi.spyOn(response, "url", "get").mockReturnValue(responseUrl);
    const adapter = new TheCragCatalogueAdapter({
      request: async () => response,
      environment: "production",
    });
    await expect(
      adapter.search({ ...seed, providerId: "thecrag", externalId: "42" }),
    ).rejects.toMatchObject({ reason: "invalid_response" });
    expect(json).not.toHaveBeenCalled();
    expect(response.bodyUsed).toBe(false);
  });

  it("sanitizes HTTP 403 and invalid JSON errors", async () => {
    const forbidden = new TheCragCatalogueAdapter({
      request: async () => new Response("private response", { status: 403 }),
      environment: "production",
    });
    await expect(
      forbidden.search({ ...seed, providerId: "thecrag", externalId: "42" }),
    ).rejects.toMatchObject({
      reason: "http",
      status: 403,
      message: "theCrag catalogue lookup failed.",
    });

    const malformedJson = new TheCragCatalogueAdapter({
      request: async () => new Response("not json"),
      environment: "production",
    });
    await expect(
      malformedJson.search({ ...seed, providerId: "thecrag", externalId: "42" }),
    ).rejects.toMatchObject({ reason: "invalid_response" });
  });

  it.each([
    new TypeError("private transport details"),
    { statusCode: "429" },
    Object.assign(new Error("out of range"), { statusCode: 99 }),
  ])("sanitizes non-HTTP transport failures", async (error) => {
    const adapter = new TheCragCatalogueAdapter({
      request: async () => {
        throw error;
      },
      environment: "production",
    });
    await expect(
      adapter.search({ ...seed, providerId: "thecrag", externalId: "42" }),
    ).rejects.toMatchObject({
      reason: "transport",
      status: null,
      message: "theCrag catalogue lookup failed.",
    });
  });

  it("uses theCrag reference ID instead of an unrelated seed provider ID", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(detail));
    const adapter = new TheCragCatalogueAdapter({ request, environment: "production" });
    const result = await adapter.search({
      ...seed,
      providerId: "eight-a",
      externalId: "999",
      references: [
        { providerId: "eight-a", externalId: "888" },
        { providerId: "thecrag", externalId: "42" },
      ],
    });
    expect(request).toHaveBeenCalledOnce();
    expect(String(request.mock.calls[0]?.[0])).toContain("/api/node/id/42?");
    expect(result.candidates.map(({ externalId }) => externalId)).toEqual(["42"]);
  });

  it("does not let an unrelated first lookup suppress a later alias match and limits lookup requests", async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/lookup/node")
        return Response.json({
          data: [{ id: "42", name: "Other Name", type: "route", qualifier: null }],
        });
      return Response.json(detail);
    });
    const adapter = new TheCragCatalogueAdapter({ request, environment: "production" });
    const result = await adapter.search({
      ...seed,
      name: "Unrelated",
      aliases: ["Other Name", "Another", "Fourth", "Fifth"],
    });
    expect(
      request.mock.calls.filter(([url]) => String(url).includes("/api/lookup/node")),
    ).toHaveLength(3);
    expect(result.candidates.map(({ externalId }) => externalId)).toEqual(["42"]);
  });

  it("loads at most five unique details and stops before another alias lookup", async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/lookup/node")
        return Response.json({
          data: Array.from({ length: 7 }, (_, index) => ({
            id: String(index + 40),
            name: seed.name,
            type: "route",
          })),
        });
      const id = url.pathname.split("/").at(-1);
      return Response.json({ data: { ...detail.data, id } });
    });
    const adapter = new TheCragCatalogueAdapter({ request, environment: "production" });
    const result = await adapter.search({ ...seed, aliases: ["Second Alias", "Third Alias"] });
    expect(result.candidates).toHaveLength(5);
    expect(result.coverage).toBe("truncated");
    expect(request).toHaveBeenCalledTimes(6);
    expect(
      request.mock.calls.filter(([input]) => String(input).includes("/api/lookup/node")),
    ).toHaveLength(1);
  });

  it("uses the official fuzzy route endpoint, safely encodes names, and shares detail lookup", async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.includes("fuzzy-search"))
        return Response.json({ data: [{ id: "42", name: "A/B Route", type: "route" }] });
      return Response.json(detail);
    });
    const adapter = new TheCragApiCatalogueAdapter({ request, environment: "sandpit" });
    const result = await adapter.search({ ...seed, name: "A/B Route" });
    const lookup = String(request.mock.calls[0]?.[0]);
    expect(lookup.startsWith("https://sandpit.thecrag.com/")).toBe(true);
    expect(lookup).toContain(
      "/api/facet/nodes/of-node-type/route/at/7546063/fuzzy-search/A%2FB%20Route/",
    );
    expect(lookup).toContain("page=1&perPage=25");
    expect(String(request.mock.calls[1]?.[0])).toBe(
      "https://sandpit.thecrag.com/api/node/id/42?show=ancestors",
    );
    expect(request.mock.calls.map(([, init]) => init?.credentials)).toEqual(["omit", "omit"]);
    expect(request.mock.calls.every(([, init]) => init?.redirect === "error")).toBe(true);
    expect(result.candidates.map(({ externalId }) => externalId)).toEqual(["42"]);
  });

  it("rejects malformed lookup shapes with a sanitized error", async () => {
    const adapter = new TheCragApiCatalogueAdapter({
      request: async () => Response.json({ data: { id: "42", name: "Test Route" } }),
      environment: "production",
    });
    await expect(adapter.search(seed)).rejects.toMatchObject({
      reason: "invalid_response",
      message: "theCrag catalogue lookup failed.",
    });
  });

  it.each([".", ".."])("skips official lookup for path segment %s", async (name) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [] }));
    const adapter = new TheCragApiCatalogueAdapter({ request, environment: "production" });
    const result = await adapter.search({ ...seed, name });
    expect(request).not.toHaveBeenCalled();
    expect(result).toEqual({ candidates: [], complete: false, coverage: "unverified" });
  });

  it("uses native IDs directly in API mode and sanitizes request failures", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockRejectedValue({ statusCode: 503, responseBody: "private" });
    const adapter = new TheCragApiCatalogueAdapter({ request, environment: "production" });
    await expect(
      adapter.search({ ...seed, providerId: "thecrag", externalId: "42" }),
    ).rejects.toMatchObject({
      reason: "http",
      status: 503,
      message: "theCrag catalogue lookup failed.",
    });
    expect(request).toHaveBeenCalledOnce();
    expect(String(request.mock.calls[0]?.[0])).toBe(
      "https://www.thecrag.com/api/node/id/42?show=ancestors",
    );
    expect(request.mock.calls[0]?.[1]).toMatchObject({ credentials: "omit", redirect: "error" });
  });
});

const api = "https://www.thecrag.com/api";
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const coverageSeed: CatalogueSeed = {
  providerId: "openbeta",
  externalId: null,
  sourceUrl: null,
  name: "One",
  kind: null,
  setting: null,
  locations: [],
};

function coverageAdapter() {
  return new TheCragCatalogueAdapter({ request: fetch, environment: "production" });
}

describe("theCrag coverage", () => {
  it.each([
    { label: "200 unique rows", count: 200, repeated: 0, coverage: "unverified" },
    { label: "201 unique rows", count: 201, repeated: 0, coverage: "truncated" },
    { label: "a repeated row", count: 2, repeated: 1, coverage: "truncated" },
  ])("reports $label as $coverage", async ({ count, repeated, coverage }) => {
    const unique = Array.from({ length: count }, (_, index) => ({
      id: String(index + 100),
      name: `Row ${index}`,
      parentID: "42",
    }));
    const rows = [...unique, ...unique.slice(0, repeated)];
    server.use(
      http.get(`${api}/node/id/42`, () =>
        HttpResponse.json({ data: { id: "42", type: "area", name: "Test Area", ancestors: [] } }),
      ),
      http.get(`${api}/node/id/42/children/route`, () =>
        HttpResponse.json({ data: rows.map((row) => ({ ...row, type: "route" })) }),
      ),
      http.get(`${api}/node/id/42/children/area`, () =>
        HttpResponse.json({
          query: { id: "42" },
          data: rows.map((row) => ({ ...row, type: "area" })),
        }),
      ),
    );
    const result = await coverageAdapter().getAreaRoutes("42", { includeChildren: true });
    expect(result.candidates).toHaveLength(Math.min(count, 200));
    expect(result.childAreas?.areas).toHaveLength(Math.min(count, 200));
    expect(result).toMatchObject({ complete: false, coverage, childAreas: { coverage } });
  });

  it("reports a full lookup page as truncated for areas and routes", async () => {
    server.use(
      http.get(`${api}/lookup/node`, () =>
        HttpResponse.json({
          data: Array.from({ length: 25 }, (_, index) => ({
            id: index + 1,
            name: `Area ${index}`,
            type: "area",
          })),
        }),
      ),
    );
    expect((await coverageAdapter().searchAreas("Area")).coverage).toBe("truncated");
    expect(await coverageAdapter().search(coverageSeed)).toMatchObject({
      candidates: [],
      coverage: "truncated",
    });
  });

  it("reports repeated lookup and map rows as truncated", async () => {
    let hits = ["1", "2"];
    server.use(
      http.get(`${api}/lookup/node`, () =>
        HttpResponse.json({
          data: hits.map((id) => ({ id, name: "Area", type: "area" })),
        }),
      ),
      http.get(`${api}/map/bbox/heirachy`, () =>
        HttpResponse.json({
          data: { visible: hits.map((id) => ({ id, name: "Area", center: [-122, 37] })) },
        }),
      ),
    );
    const coverages = async () => [
      (await coverageAdapter().searchAreas("Area")).coverage,
      (await coverageAdapter().searchNearby(37, -122, 500)).coverage,
      (await coverageAdapter().search(coverageSeed)).coverage,
    ];
    expect(await coverages()).toEqual(["unverified", "unverified", "unverified"]);
    hits = ["1", "1"];
    expect(await coverages()).toEqual(["truncated", "truncated", "truncated"]);
  });

  it("reports names beyond the three-lookup budget as truncated", async () => {
    const searched: (string | null)[] = [];
    server.use(
      http.get(`${api}/lookup/node`, ({ request }) => {
        searched.push(new URL(request.url).searchParams.get("search"));
        return HttpResponse.json({ data: [] });
      }),
    );
    const within = await coverageAdapter().search({ ...coverageSeed, aliases: ["Two", "Three"] });
    expect(within.coverage).toBe("unverified");
    const beyond = await coverageAdapter().search({
      ...coverageSeed,
      aliases: ["Two", "Three", "Four"],
    });
    expect(beyond.coverage).toBe("truncated");
    expect(searched).toHaveLength(6);
  });
});
