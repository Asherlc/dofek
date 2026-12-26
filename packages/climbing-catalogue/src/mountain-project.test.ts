import { describe, expect, it, vi } from "vitest";
import type { CatalogueSeed } from "./contracts.ts";
import { MountainProjectCatalogueAdapter } from "./mountain-project.ts";
import { ClimbingCatalogueSearch } from "./search.ts";

const seed: CatalogueSeed = {
  providerId: "manual",
  externalId: null,
  sourceUrl: null,
  name: "Cragmont Crack",
  kind: "route",
  setting: "outdoor",
  locations: [],
};
const route = {
  id: "routes.105734660",
  type: "Route",
  title: "Cragmont Crack",
  url: "https://www.mountainproject.com/route/105734660/cragmont-crack",
  breadcrumbs: "California > Northeast Face",
  difficulty: { string: "5.6" },
  location: [-122.26333, 37.89205],
  tags: ["Trad", "TR"],
};
const response = (rows: unknown[], total = rows.length) =>
  Response.json({
    total: { value: total, relation: "eq" },
    hits: rows.map((row) => ({ _source: row })),
  });
function adapter(fetchFn: typeof fetch) {
  return new MountainProjectCatalogueAdapter(async (input, init) => {
    const match = /\/areas\/(\d+)/.exec(String(input));
    if (match)
      return Response.json({
        id: Number(match[1]),
        title: "Northeast Face",
        coordinates: [-122, 37],
        sections: [],
        access_notes: [],
        route_type_counts: {},
      });
    return fetchFn(input, init);
  });
}
describe("MountainProjectCatalogueAdapter", () => {
  it("retains a validated page and reports an interrupted next page", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response([route], 2))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(
      new ClimbingCatalogueSearch([adapter(request)]).search(seed),
    ).rejects.toMatchObject({
      sources: [
        {
          searchCoverage: "truncated",
          matches: [{ candidate: { name: route.title }, confidence: "possible" }],
        },
      ],
      failures: [{ providerId: "mountain-project" }],
    });
  });
  it("resolves a native URL before matching without a recorded ID or name", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: 105734660,
        title: route.title,
        url: route.url,
        types: ["Trad"],
        parent: { id: 42, name: "Wall" },
      }),
    );
    const results = await new ClimbingCatalogueSearch([adapter(request)]).search({
      ...seed,
      providerId: "mountain-project",
      sourceUrl: route.url,
      name: null,
    });
    expect(results[0]?.matches[0]?.confidence).toBe("source");
  });
  it("does not claim complete coverage when a fourth name remains after three empty queries", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input) =>
        response(
          new URL(String(input)).searchParams.get("q") === "Left start"
            ? [{ ...route, title: "Left start" }]
            : [],
        ),
      );
    expect(
      await adapter(fetchFn).search({
        ...seed,
        aliases: ["Up", "Down", "Left start"],
      }),
    ).toEqual({ candidates: [], complete: false, coverage: "truncated" });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });
  it.each([false, true])(
    "discovers historical names with request-sensitive results (overlap=%s)",
    async (overlap) => {
      const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
        const name = new URL(String(input)).searchParams.get("q");
        return response(name === "Up" || overlap ? [{ ...route, title: "Up" }] : []);
      });
      const result = await adapter(fetchFn).search({
        ...seed,
        aliases: ["", "  CRAGMONT   crack ", "Up", " up "],
      });
      expect(result.candidates.map((candidate) => candidate.name)).toEqual(["Up"]);
      expect(result.complete).toBe(true);
      expect(
        fetchFn.mock.calls.map(([input]) => new URL(String(input)).searchParams.get("q")),
      ).toEqual(["Cragmont Crack", "Up"]);
    },
  );
  it("shares three pages across aliases before paginating and reports uncovered names", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      return response(url.searchParams.get("q") === seed.name ? [route] : [], 100);
    });
    const result = await adapter(fetchFn).search({
      ...seed,
      aliases: ["Up", "Down", "Left start"],
    });
    expect(result.complete).toBe(false);
    expect(
      fetchFn.mock.calls.map(([input]) => new URL(String(input)).searchParams.get("q")),
    ).toEqual(["Cragmont Crack", "Up", "Down"]);
  });
  it("resumes each query at its own offset after giving aliases an initial page", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      return response(
        url.searchParams.get("q") === seed.name && url.searchParams.get("from") === "0"
          ? [route]
          : [],
        url.searchParams.get("q") === seed.name && url.searchParams.get("from") === "0" ? 2 : 0,
      );
    });
    expect((await adapter(fetchFn).search({ ...seed, aliases: ["Up"] })).complete).toBe(true);
    expect(
      fetchFn.mock.calls.map(([input]) => {
        const url = new URL(String(input));
        return [url.searchParams.get("q"), url.searchParams.get("from")];
      }),
    ).toEqual([
      ["Cragmont Crack", "0"],
      ["Up", "0"],
      ["Cragmont Crack", "1"],
    ]);
  });
  it("follows an explicit reference when an MP source lacks a native ID", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: 105736399,
        title: "Cheddar Corner",
        parent: { id: 105734054, name: "Goat Rock" },
        url: "https://www.mountainproject.com/route/105736399/cheddar-corner",
        types: ["TR"],
      }),
    );
    const result = await adapter(fetchFn).search({
      ...seed,
      providerId: "mountain-project",
      references: [{ providerId: "mountain-project", externalId: "105736399" }],
    });
    expect(result.candidates[0]?.externalId).toBe("105736399");
  });
  it("follows OpenBeta's explicit MP reference independently of route name", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: 105736399,
        title: "Cheddar Corner",
        parent: { id: 105734054, name: "Goat Rock", coordinates: [-122.1079, 37.2282] },
        url: "https://www.mountainproject.com/route/105736399/cheddar-corner",
        difficulty: "5.8",
        types: ["TR"],
      }),
    );
    const result = await adapter(fetchFn).search({
      ...seed,
      providerId: "openbeta",
      externalId: "f3a2b199-c2d3-59b8-8f12-dd7ce734e88b",
      name: "Corner Route",
      references: [{ providerId: "mountain-project", externalId: "105736399" }],
    });
    expect(result.candidates[0]).toMatchObject({ externalId: "105736399", name: "Cheddar Corner" });
    expect(String(fetchFn.mock.calls[0]?.[0])).toBe(
      "https://www.mountainproject.com/api/v2/routes/105736399",
    );
  });
  it.each(["Great Roof, The", "The Great Roofs", "The Great Roof extension"])(
    "retains name-related result %s without removing qualifiers",
    async (title) => {
      const result = await adapter(
        vi.fn<typeof fetch>().mockResolvedValue(response([{ ...route, title }])),
      ).search({ ...seed, name: "The Great Roof" });
      expect(result.candidates[0]?.name).toBe(title);
    },
  );
  it("uses the seed's source-declared aliases for discovery", async () => {
    const result = await adapter(
      vi
        .fn<typeof fetch>()
        .mockImplementation(async (input) =>
          response(
            new URL(String(input)).searchParams.get("q") === "Up"
              ? [{ ...route, title: "Up" }]
              : [],
          ),
        ),
    ).search({ ...seed, aliases: ["Up"] });
    expect(result.candidates[0]?.name).toBe("Up");
  });
  it("reads exact name matches with explicit protection tags and area coordinates", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      response([
        route,
        {
          ...route,
          id: "routes.2",
          title: "Other",
          url: "https://www.mountainproject.com/route/2/other",
        },
      ]),
    );
    const result = await adapter(fetchFn).search(seed);
    expect(result).toMatchObject({
      complete: true,
      candidates: [
        {
          providerId: "mountain-project",
          externalId: "105734660",
          name: seed.name,
          grade: "5.6",
          kind: "route",
          angle: null,
          tags: [
            { kind: "climb_type", label: "Trad" },
            { kind: "climb_type", label: "TR" },
          ],
          locations: [
            { name: "California", scope: "area", coordinates: null },
            {
              name: "Northeast Face",
              scope: "area",
              coordinates: { latitude: 37.89205, longitude: -122.26333 },
            },
          ],
        },
      ],
    });
    expect(result.candidates).toHaveLength(1);
    expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({ method: "POST", redirect: "error" });
  });
  it("paginates using observed hit counts", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response([route], 2))
      .mockResolvedValueOnce(
        response(
          [{ ...route, id: "routes.2", url: "https://www.mountainproject.com/route/2/a" }],
          2,
        ),
      );
    expect((await adapter(fetchFn).search(seed)).candidates).toHaveLength(2);
    expect(String(fetchFn.mock.calls[1]?.[0])).toContain("from=1");
  });
  it("stops repeated pages and caps distinct pages as incomplete", async () => {
    const repeated = vi.fn<typeof fetch>().mockImplementation(async () => response([route], 1000));
    expect((await adapter(repeated).search(seed)).complete).toBe(false);
    expect(repeated).toHaveBeenCalledTimes(2);
    let id = 0;
    const unique = vi.fn<typeof fetch>().mockImplementation(async () =>
      response(
        [
          {
            ...route,
            id: `routes.${++id}`,
            url: `https://www.mountainproject.com/route/${id}/a`,
          },
        ],
        1000,
      ),
    );
    expect((await adapter(unique).search(seed)).complete).toBe(false);
    expect(unique).toHaveBeenCalledTimes(3);
  });
  it("retains a conflicting repeated ID hit instead of keeping only the first row", async () => {
    const boulder = { ...route, tags: ["Boulder"], title: "Sunshine Left" };
    const exact = { ...route, title: "Sunshine" };
    for (const rows of [
      [boulder, exact],
      [exact, boulder],
    ]) {
      const result = await adapter(vi.fn<typeof fetch>().mockResolvedValue(response(rows))).search({
        ...seed,
        name: "Sunshine",
      });
      expect(result.coverage).toBe("truncated");
      expect(
        result.candidates
          .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""))
          .map((candidate) => [candidate.name, candidate.kind]),
      ).toEqual([
        ["Sunshine", "route"],
        ["Sunshine Left", "boulder"],
      ]);
    }
  });
  it("retains conflicting ID rows discovered on separate alias pages", async () => {
    const first = { ...route, title: "Cragmont Crack" };
    const second = { ...route, title: "Up", tags: ["Boulder"] };
    const result = await adapter(
      vi
        .fn<typeof fetch>()
        .mockImplementation(async (input) =>
          response(new URL(String(input)).searchParams.get("q") === "Up" ? [second] : [first]),
        ),
    ).search({ ...seed, aliases: ["Up"] });
    expect(result.coverage).toBe("truncated");
    expect(result.candidates.map((candidate) => [candidate.name, candidate.kind])).toEqual([
      ["Cragmont Crack", "route"],
      ["Up", "boulder"],
    ]);
  });
  it("keeps name-filtered raw hits as evidence for later verification", async () => {
    const result = await adapter(
      vi.fn<typeof fetch>().mockResolvedValue(response([{ ...route, title: "Old Route" }])),
    ).search(seed);
    expect(result.candidates).toEqual([]);
    expect(result.coverage).toBe("confirmed");
    expect(result.evidence?.map((candidate) => [candidate.externalId, candidate.name])).toEqual([
      ["105734660", "Old Route"],
    ]);
  });
  it("reads original-source route details without searching and scopes parent coordinates", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: 105734660,
        title: "Renamed",
        parent: { id: 5, name: "Northeast Face", coordinates: [-122, 37] },
        url: route.url,
        difficulty: "5.6",
        types: ["Trad", "TR"],
      }),
    );
    const result = await adapter(fetchFn).search({
      ...seed,
      providerId: "mountain-project",
      externalId: "105734660",
      sourceUrl: route.url,
    });
    expect(String(fetchFn.mock.calls[0]?.[0])).toBe(
      "https://www.mountainproject.com/api/v2/routes/105734660",
    );
    expect(result.candidates[0]).toMatchObject({
      name: "Renamed",
      locations: [
        {
          externalId: "5",
          name: "Northeast Face",
          scope: "area",
          coordinates: { longitude: -122, latitude: 37 },
        },
      ],
    });
  });
  it.each([
    Response.json({}),
    new Response("blocked", { status: 403 }),
    response([{ ...route, url: "https://evil.example/route/105734660" }]),
  ])("fails loudly on malformed, blocked, or foreign catalogue responses", async (value) => {
    await expect(
      adapter(vi.fn<typeof fetch>().mockResolvedValue(value)).search(seed),
    ).rejects.toThrow(/Mountain Project/);
  });
  it.each([
    { externalId: "../1", sourceUrl: null },
    { externalId: "1", sourceUrl: "https://evil.example/route/1" },
  ])("validates original source before outbound requests", async (source) => {
    const fetchFn = vi.fn<typeof fetch>();
    await expect(
      adapter(fetchFn).search({
        ...seed,
        providerId: "mountain-project",
        ...source,
      }),
    ).rejects.toThrow(/Mountain Project/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("reports malformed JSON with source context", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response("not json"));
    await expect(adapter(fetchFn).search(seed)).rejects.toThrow(/Mountain Project/);
  });
  it("rejects an unexpected response origin", async () => {
    const value = Response.json({});
    Object.defineProperty(value, "url", { value: "https://evil.example" });
    await expect(
      adapter(vi.fn<typeof fetch>().mockResolvedValue(value)).search(seed),
    ).rejects.toThrow(/unexpected redirect/);
  });

  it("rejects details whose URL identifies a different route", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: 105734660,
        title: "Cragmont Crack",
        parent: { id: 5, name: "Northeast Face", coordinates: [-122, 37] },
        url: "https://www.mountainproject.com/route/999/other",
        difficulty: "5.6",
        types: ["Trad"],
      }),
    );
    await expect(
      adapter(fetchFn).search({
        ...seed,
        providerId: "mountain-project",
        externalId: "105734660",
      }),
    ).rejects.toThrow(/identity/);
  });

  it("retains every literal public type without converting it to a technique", async () => {
    const types = ["Trad", "Sport", "TR", "Mixed", "Aid", "Alpine"];
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response([{ ...route, tags: types }]));
    const result = await adapter(fetchFn).search(seed);
    expect(result.candidates[0]?.tags).toEqual(
      types.map((label) => ({
        kind: "climb_type",
        sourceKey: "type",
        label,
        category: null,
        scope: "direct",
        inheritedFrom: null,
      })),
    );
  });

  it("sends the bounded public route search contract with encoded query text", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      expect(String(input)).toBe(
        "https://www.mountainproject.com/api/v2/search?q=Crack%20%26%20Corner&from=0",
      );
      expect(init).toMatchObject({
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
      });
      expect(JSON.parse(String(init?.body))).toEqual({ types: ["Route"], filter: [], sort: [] });
      return response([]);
    });
    expect(
      await adapter(fetchFn).search({
        ...seed,
        name: "Crack & Corner",
      }),
    ).toEqual({ candidates: [], complete: true, coverage: "confirmed" });
  });
  it("normalizes Unicode compatibility, surrounding whitespace, case, and repeated whitespace", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(response([{ ...route, title: "  ＣＲＡＧＭＯＮＴ\t  Crack  " }]));
    expect((await adapter(fetchFn).search(seed)).candidates).toHaveLength(1);
  });
  it("retains distinct Unicode spellings as literal approximate suggestions", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(response([{ ...route, title: "Straße Crack" }]));
    expect(
      (
        await adapter(fetchFn).search({
          ...seed,
          name: "STRASSE CRACK",
        })
      ).candidates[0]?.name,
    ).toBe("Straße Crack");
  });
  it.each([null, undefined])(
    "renders a boulder without an optional grade or point (%s)",
    async (optional) => {
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
        response([
          {
            ...route,
            tags: ["Boulder"],
            difficulty: optional,
            location: optional,
            breadcrumbs: "Country > Region > Wall",
          },
        ]),
      );
      expect((await adapter(fetchFn).search(seed)).candidates[0]).toMatchObject({
        kind: "boulder",
        grade: null,
        locations: [
          { name: "Country", scope: "area", coordinates: null },
          { name: "Region", scope: "area", coordinates: null },
          { name: "Wall", scope: "area", coordinates: null },
        ],
      });
    },
  );
  it("omits a search location when source ancestry is unavailable", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(response([{ ...route, breadcrumbs: "" }]));
    expect((await adapter(fetchFn).search(seed)).candidates[0]?.locations).toEqual([]);
  });
  it.each([
    "/prefix/route/105734660/x",
    "/route/105734660/x/extra",
    "/route/105734660x",
    "/route/no-id",
    "/route/105734660//",
  ])("rejects an invalid source path %s before requesting", async (path) => {
    const fetchFn = vi.fn<typeof fetch>();
    await expect(
      adapter(fetchFn).search({
        ...seed,
        providerId: "mountain-project",
        externalId: "105734660",
        sourceUrl: `https://www.mountainproject.com${path}`,
      }),
    ).rejects.toThrow(
      "Mountain Project catalogue source URL must be a Mountain Project route URL.",
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it.each([
    "https://user@www.mountainproject.com/route/105734660",
    "https://:password@www.mountainproject.com/route/105734660",
  ])("rejects credentials embedded in source URLs", async (sourceUrl) => {
    const fetchFn = vi.fn<typeof fetch>();
    await expect(
      adapter(fetchFn).search({
        ...seed,
        providerId: "mountain-project",
        externalId: "105734660",
        sourceUrl,
      }),
    ).rejects.toThrow(/source URL/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it.each(["105734660x", "x105734660", "", "105734660/other"])(
    "rejects malformed own-source ID %s before requesting",
    async (externalId) => {
      const fetchFn = vi.fn<typeof fetch>();
      await expect(
        adapter(fetchFn).search({
          ...seed,
          providerId: "mountain-project",
          externalId,
        }),
      ).rejects.toThrow(/numeric/);
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );
  it("rejects mismatched source URL and ID before any remote work", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    await expect(
      adapter(fetchFn).search({
        ...seed,
        providerId: "mountain-project",
        externalId: "99",
        sourceUrl: route.url,
      }),
    ).rejects.toThrow(/disagree/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it("searches when its own source lacks a native climb ID", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response([route]));
    expect(
      (
        await adapter(fetchFn).search({
          ...seed,
          providerId: "mountain-project",
        })
      ).candidates,
    ).toHaveLength(1);
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain("/search?");
  });
  it("searches foreign source names without interpreting their IDs or URLs as MP identities", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response([route]));
    expect(
      (
        await adapter(fetchFn).search({
          ...seed,
          providerId: "thecrag",
          externalId: "foreign-climb",
          sourceUrl: "https://www.thecrag.com/route/55",
        })
      ).candidates,
    ).toHaveLength(1);
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain("/search?");
  });
  it.each([null, undefined])(
    "returns complete original-source boulder details with optional fields %s",
    async (optional) => {
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          id: 105734660,
          title: "New boulder name",
          parent: { id: 5, name: "Wall", coordinates: optional },
          url: "https://www.mountainproject.com/route/105734660",
          difficulty: optional,
          types: ["Boulder"],
        }),
      );
      const result = await adapter(fetchFn).search({
        ...seed,
        providerId: "mountain-project",
        externalId: "105734660",
        sourceUrl: "https://www.mountainproject.com/route/105734660",
      });
      expect(result).toMatchObject({
        complete: true,
        candidates: [
          {
            providerId: "mountain-project",
            externalId: "105734660",
            url: "https://www.mountainproject.com/route/105734660",
            name: "New boulder name",
            kind: "boulder",
            setting: "outdoor",
            grade: null,
            angle: null,
            tags: [
              {
                kind: "climb_type",
                sourceKey: "type",
                label: "Boulder",
                category: null,
                scope: "direct",
                inheritedFrom: null,
              },
            ],
            locations: [
              {
                externalId: "5",
                name: "Northeast Face",
                scope: "area",
                coordinates: { latitude: 37, longitude: -122 },
              },
            ],
          },
        ],
      });
    },
  );
  it.each([
    { id: 42 },
    { id: "105734660" },
    { parent: null },
    { difficulty: 5 },
    { types: "Trad" },
  ])("rejects malformed or mismatched native details", async (change) => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: 105734660,
        title: route.title,
        parent: { id: 5, name: "Wall" },
        url: route.url,
        difficulty: "5.6",
        types: ["Trad"],
        ...change,
      }),
    );
    await expect(
      adapter(fetchFn).search({
        ...seed,
        providerId: "mountain-project",
        externalId: "105734660",
      }),
    ).rejects.toThrow(/invalid route details/);
  });
  it("rejects inconsistent search-hit source identity", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(response([{ ...route, id: "routes.42" }]));
    await expect(adapter(fetchFn).search(seed)).rejects.toThrow(/inconsistent route identity/);
  });
  it("reports HTTP rejection even when the body is valid search JSON", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ total: { value: 0, relation: "eq" }, hits: [] }), {
        status: 403,
      }),
    );
    await expect(adapter(fetchFn).search(seed)).rejects.toThrow(/HTTP 403/);
  });
  it("retains the original malformed-JSON cause for diagnostics", async () => {
    const cause = new SyntaxError("Unexpected JSON token");
    const value = Response.json({});
    vi.spyOn(value, "json").mockRejectedValue(cause);
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(value);
    await expect(adapter(fetchFn).search(seed)).rejects.toMatchObject({
      message: "Mountain Project catalogue returned malformed JSON; retry later.",
      cause,
    });
  });
  it("accepts same-origin response URLs while rejecting redirected responses", async () => {
    const allowed = response([route]);
    Object.defineProperty(allowed, "url", {
      value: "https://www.mountainproject.com/api/v2/search",
    });
    expect(
      (await adapter(vi.fn<typeof fetch>().mockResolvedValue(allowed)).search(seed)).candidates,
    ).toHaveLength(1);
    const redirected = response([route]);
    Object.defineProperty(redirected, "redirected", { value: true });
    await expect(
      adapter(vi.fn<typeof fetch>().mockResolvedValue(redirected)).search(seed),
    ).rejects.toThrow(/unexpected redirect/);
  });
  it.each([
    { value: 1, relation: "eq" },
    { value: 0, relation: "gte" },
    { value: 1, relation: "gte" },
  ])("keeps truncated empty search pages incomplete: %j", async (total) => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json({ total, hits: [] }));
    expect(await adapter(fetchFn).search(seed)).toEqual({
      candidates: [],
      complete: false,
      coverage: "truncated",
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it("does not treat lower-bound totals as a complete search", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ total: { value: 1, relation: "gte" }, hits: [{ _source: route }] }),
      )
      .mockResolvedValueOnce(Response.json({ total: { value: 1, relation: "gte" }, hits: [] }));
    const result = await adapter(fetchFn).search(seed);
    expect(result.complete).toBe(false);
    expect(result.candidates).toHaveLength(1);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

it("hydrates trusted parent area prose and counts without turning them into route facts", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
    if (String(input).includes("/areas/"))
      return Response.json({
        id: 5,
        title: "Northeast Face",
        url: "https://www.mountainproject.com/area/5/northeast-face",
        parent: null,
        coordinates: [-122, 37],
        sections: [{ title: "Description", html: "<p>Sandstone <b>slab</b>.</p>" }],
        access_notes: [{ title: "Access", html: "<p>Stay on trails.</p>" }],
        route_type_counts: { total: 7, trad: 4 },
      });
    return Response.json({
      id: 105734660,
      title: route.title,
      url: route.url,
      parent: { id: 5, name: "Northeast Face" },
      types: ["Trad"],
    });
  });
  const result = await new MountainProjectCatalogueAdapter(fetchFn).search({
    ...seed,
    providerId: "mountain-project",
    externalId: "105734660",
  });
  expect(result.candidates[0]?.locations[0]).toMatchObject({
    externalId: "5",
    coordinates: { latitude: 37, longitude: -122 },
    context: {
      sections: [
        {
          sourceKey: "sections.0",
          label: "Description",
          text: "Sandstone slab.",
          inheritedFrom: null,
        },
        {
          sourceKey: "access_notes.0",
          label: "Access",
          text: "Stay on trails.",
          inheritedFrom: null,
        },
      ],
      statistics: [
        { sourceKey: "route_type_counts.total", label: "Total", value: 7 },
        { sourceKey: "route_type_counts.trad", label: "trad", value: 4 },
      ],
    },
  });
  expect(result.candidates[0]?.tags).toEqual([
    {
      kind: "climb_type",
      sourceKey: "type",
      label: "Trad",
      category: null,
      scope: "direct",
      inheritedFrom: null,
    },
  ]);
});

it("retains labelled ancestry and hydrates the immediate broader area", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
    if (String(input).includes("/routes/"))
      return Response.json({
        id: 105734660,
        title: route.title,
        url: route.url,
        parent: { id: 5, name: "Face" },
        types: ["Trad"],
      });
    const id = String(input).endsWith("/5") ? 5 : 6;
    return Response.json({
      id,
      title: id === 5 ? "Face" : "Park",
      parent: id === 5 ? { id: 6, name: "Park" } : null,
      breadcrumbs: id === 5 ? "California > Berkeley > Park" : "California > Berkeley",
      coordinates: id === 5 ? [-122, 37] : [-123, 38],
      sections: [{ title: "Description", html: `<p>Area ${id}</p>` }],
      access_notes: [],
      route_type_counts: {},
    });
  });
  const result = await new MountainProjectCatalogueAdapter(fetchFn).search({
    ...seed,
    providerId: "mountain-project",
    externalId: "105734660",
  });
  expect(result.candidates[0]?.locations.map((location) => location.name)).toEqual([
    "California",
    "Berkeley",
    "Park",
    "Face",
  ]);
  expect(result.candidates[0]?.locations.at(-2)?.context?.sections[0]?.text).toBe("Area 6");
  expect(fetchFn).toHaveBeenCalledTimes(3);
});

it.each([null, { id: 6, title: "Other", sections: [], access_notes: [], route_type_counts: {} }])(
  "rejects unavailable or mismatched trusted parent areas",
  async (area) => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) =>
      Response.json(
        String(input).includes("/areas/")
          ? area
          : {
              id: 105734660,
              title: route.title,
              url: route.url,
              parent: { id: 5, name: "Face" },
              types: ["Trad"],
            },
      ),
    );
    await expect(
      new MountainProjectCatalogueAdapter(fetchFn).search({
        ...seed,
        providerId: "mountain-project",
        externalId: "105734660",
      }),
    ).rejects.toThrow(/area details.*invalid/);
  },
);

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
