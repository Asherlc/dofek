import { describe, expect, it, vi } from "vitest";
import { goatRockArea } from "./fixtures/openbeta.ts";
import {
  areaId,
  client,
  climb,
  id,
  lookup,
  page,
  seed,
  testAdapter,
} from "./fixtures/openbeta-helpers.ts";
import { OpenBetaCatalogueAdapter } from "./openbeta.ts";
import { ClimbingCatalogueSearch } from "./search.ts";

function unrelatedHits(offset = 0) {
  return Array.from({ length: 20 }, (_, index) => ({
    document: {
      climbUUID: `6cc9b5d5-02d5-555a-948b-${String(offset + index).padStart(12, "0")}`,
      climbName: "Unrelated summit",
    },
  }));
}
describe("OpenBetaCatalogueAdapter", () => {
  it("retains validated details and reports a failed later lookup", async () => {
    const hits = [
      { document: { climbUUID: id, climbName: seed.name } },
      { document: { climbUUID: areaId, climbName: seed.name } },
    ];
    const request = client([
      page(2, 1, hits),
      { data: { climb: climb() } },
      { data: { climb: climb() } },
    ]);
    await expect(
      new ClimbingCatalogueSearch([testAdapter(request)]).search(seed),
    ).rejects.toMatchObject({
      sources: [
        {
          searchCoverage: "truncated",
          matches: [{ candidate: { externalId: id }, confidence: "possible" }],
        },
      ],
      failures: [{ providerId: "openbeta" }],
    });
  });
  it("finishes reading earlier hits when a later alias page fails", async () => {
    const request = client([page(), { invalid: true }, { data: { climb: climb() } }]);
    await expect(
      new ClimbingCatalogueSearch([testAdapter(request)]).search({
        ...seed,
        aliases: ["Old name"],
      }),
    ).rejects.toMatchObject({
      sources: [{ searchCoverage: "truncated", matches: [{ candidate: { externalId: id } }] }],
      failures: [
        {
          providerId: "openbeta",
          error: expect.objectContaining({
            message: expect.stringContaining("search response is invalid"),
          }),
        },
      ],
    });
    expect(request).toHaveBeenCalledTimes(3);
  });
  it.each([3, 4])("bounds rename probes to a shortlist of three with %i hits", async (count) => {
    const hits = unrelatedHits().slice(0, count);
    const request = client([
      page(count, 1, hits),
      ...hits.map(({ document }, index) => ({
        data: {
          climb: climb({
            uuid: document.climbUUID,
            metadata: { mp_id: index === 2 ? "42" : "43" },
          }),
        },
      })),
    ]);
    const result = await testAdapter(request).search({
      ...seed,
      references: [{ providerId: "mountain-project", externalId: "42" }],
    });
    expect(request).toHaveBeenCalledTimes(count === 3 ? 4 : 1);
    expect(result.candidates.map((row) => row.externalId)).toEqual(
      count === 3 ? [hits[2]?.document.climbUUID] : [],
    );
  });
  it("keeps only proven MP renames from a short list of unrelated names", async () => {
    const hits = [
      { document: { climbUUID: areaId, climbName: "Another" } },
      { document: { climbUUID: id, climbName: "New" } },
    ];
    const request = client([
      page(2, 1, hits),
      { data: { climb: climb({ uuid: areaId }) } },
      { data: { climb: climb({ metadata: { mp_id: "42" } }) } },
    ]);
    const result = await testAdapter(request).search({
      ...seed,
      providerId: "mountain-project",
      externalId: "42",
    });
    expect(result.candidates.map((row) => row.externalId)).toEqual([id]);
    expect(request).toHaveBeenCalledTimes(3);
  });
  it("keeps URL-only identity after a failed parent read", async () => {
    const request = client([{ data: { climb: climb() } }, { data: { area: null } }]);
    const search = new ClimbingCatalogueSearch([new OpenBetaCatalogueAdapter(request)]);
    await expect(
      search.search({
        ...seed,
        name: null,
        providerId: "openbeta",
        sourceUrl: `https://openbeta.io/climb/${id}`,
      }),
    ).rejects.toMatchObject({
      sources: [
        {
          searchCoverage: "truncated",
          matches: [{ confidence: "source", candidate: { externalId: id } }],
        },
      ],
      failures: [{ providerId: "openbeta" }],
    });
  });
  it("preserves the verified climb when parent context fails", async () => {
    const request = client([page(), { data: { climb: climb() } }, { data: { area: null } }]);
    await expect(
      new ClimbingCatalogueSearch([new OpenBetaCatalogueAdapter(request)]).search(seed),
    ).rejects.toMatchObject({
      sources: [{ searchCoverage: "truncated", matches: [{ candidate: { externalId: id } }] }],
      failures: [{ providerId: "openbeta" }],
    });
  });
  it("counts distinct areas before applying the limit for name and nearby queries", async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      ...goatRockArea,
      uuid: `6cc9b5d5-02d5-555a-948b-${String(i).padStart(12, "0")}`,
    }));
    const repeated = [rows[0], ...rows];
    const adapter = testAdapter(
      client([
        { data: { areas: repeated } },
        { data: { cragsWithin: repeated } },
        { data: { areas: repeated.slice(0, 2) } },
      ]),
    );
    const named = await adapter.searchAreas("Goat Rock");
    const nearby = await adapter.searchNearby(37.2282, -122.1079, 1000);
    for (const result of [named, nearby]) {
      expect(result.coverage).toBe("truncated");
      expect(result.areas.map((area) => area.externalId)).toEqual(rows.map((row) => row.uuid));
    }
    const short = await adapter.searchAreas("Goat Rock");
    expect(short.coverage).toBe("truncated");
    expect(short.areas).toHaveLength(1);
  });
  it("uses verified URL identity and foreign UUID references without a name", async () => {
    for (const own of [true, false]) {
      const fetchFn = client([{ data: { climb: climb() } }]);
      const results = await new ClimbingCatalogueSearch([testAdapter(fetchFn)]).search({
        ...seed,
        name: null,
        ...(own
          ? { providerId: "openbeta", sourceUrl: `https://openbeta.io/climb/${id}` }
          : { references: [{ providerId: "openbeta", externalId: id }] }),
      });
      expect(results[0]?.matches[0]?.confidence).toBe(own ? "source" : "reference");
      expect(fetchFn).toHaveBeenCalledOnce();
    }
  });
  it.each(["42", "43"])("checks a lone renamed hit against MP %s", async (mpId) => {
    const fetchFn = client([page(), { data: { climb: climb({ metadata: { mp_id: mpId } }) } }]);
    const results = await new ClimbingCatalogueSearch([testAdapter(fetchFn)]).search({
      ...seed,
      name: "Old Route",
      providerId: "mountain-project",
      externalId: "42",
    });
    expect(results[0]?.matches.map((row) => row.confidence)).toEqual(
      mpId === "42" ? ["reference"] : [],
    );
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
  it("does not claim complete coverage when a fourth name remains after three empty queries", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input) =>
        Response.json(
          new URL(String(input)).searchParams.get("q") === "Left start" ? page() : page(0, 1, []),
        ),
      );
    expect(
      await testAdapter(fetchFn).search({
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
        const url = new URL(String(input));
        if (url.hostname === "api.openbeta.io")
          return Response.json({ data: { climb: climb({ name: "Up" }) } });
        const hits =
          url.searchParams.get("q") === "Up" || overlap
            ? [{ document: { climbUUID: id, climbName: "Up" } }]
            : [];
        return Response.json(page(hits.length, 1, hits));
      });
      const result = await testAdapter(fetchFn).search({
        ...seed,
        aliases: ["", "  CRAGMONT   crack ", "Up", " up "],
      });
      expect(result.candidates.map((candidate) => candidate.name)).toEqual(["Up"]);
      expect(result.complete).toBe(true);
      expect(
        fetchFn.mock.calls.map(([input]) => new URL(String(input)).searchParams.get("q")),
      ).toEqual(["Cragmont Crack", "Up", null]);
    },
  );
  it("shares three pages across aliases before paginating and reports uncovered names", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      return Response.json(page(url.searchParams.get("q") === seed.name ? 100 : 0, 1, []));
    });
    const result = await testAdapter(fetchFn).search({
      ...seed,
      aliases: ["Up", "Down", "Left start"],
    });
    expect(result.complete).toBe(false);
    expect(
      fetchFn.mock.calls.map(([input]) => new URL(String(input)).searchParams.get("q")),
    ).toEqual(["Cragmont Crack", "Up", "Down"]);
  });
  it("marks missing and repeated per-query results incomplete", async () => {
    for (const repeated of [false, true]) {
      const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
        const url = new URL(String(input));
        if (url.hostname === "api.openbeta.io") return Response.json({ data: { climb: climb() } });
        return Response.json(
          page(21, Number(url.searchParams.get("page")), repeated ? unrelatedHits() : []),
        );
      });
      expect((await testAdapter(fetchFn).search(seed)).complete).toBe(false);
      expect(fetchFn).toHaveBeenCalledTimes(repeated ? 2 : 1);
    }
  });
  it("resumes each alias at its own page while deduplicating overlapping global IDs", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "api.openbeta.io") return Response.json({ data: { climb: climb() } });
      const current = Number(url.searchParams.get("page"));
      return Response.json(
        url.searchParams.get("q") === seed.name
          ? page(
              21,
              current,
              current === 1
                ? unrelatedHits()
                : [{ document: { climbUUID: id, climbName: seed.name } }],
            )
          : page(),
      );
    });
    const result = await testAdapter(fetchFn).search({ ...seed, aliases: ["Up"] });
    expect(result.complete).toBe(true);
    expect(result.candidates).toHaveLength(1);
    expect(
      fetchFn.mock.calls.map(([input]) => {
        const url = new URL(String(input));
        return [url.searchParams.get("q"), url.searchParams.get("page")];
      }),
    ).toEqual([
      ["Cragmont Crack", "1"],
      ["Up", "1"],
      ["Cragmont Crack", "2"],
      [null, null],
    ]);
  });
  it.each(["  CRAGMONT  CRACK  ", "Ｃｒａｇｍｏｎｔ Crack", "Cragmont\t\nCrack"])(
    "finds the only exact normalized name %s",
    async (name) => {
      const fetchFn = client([
        page(1, 1, [{ document: { climbUUID: id, climbName: name } }]),
        { data: { climb: climb() } },
      ]);
      expect((await testAdapter(fetchFn).search(seed)).candidates).toHaveLength(1);
      expect(fetchFn).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["Other climb", "Cragmont"])("does not fetch approximate name hit %s", async (name) => {
    const fetchFn = client([page(1, 1, [{ document: { climbUUID: id, climbName: name } }])]);
    expect(await testAdapter(fetchFn).search(seed)).toEqual({
      candidates: [],
      complete: true,
      coverage: "confirmed",
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("does not merge distinct Unicode names through uppercase expansion", async () => {
    const fetchFn = client([page(1, 1, [{ document: { climbUUID: id, climbName: "STRASSE" } }])]);
    expect(await testAdapter(fetchFn).search({ ...seed, name: "Straße" })).toEqual({
      candidates: [],
      complete: true,
      coverage: "confirmed",
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([{ lat: null, lng: 12 }, { lat: 12, lng: null }, {}, { lat: null, lng: null }])(
    "keeps incomplete coordinate pairs unknown: %o",
    async (metadata) => {
      const result = await lookup({
        metadata,
        parent: { uuid: areaId, area_name: "Northeast Face", metadata },
      });
      expect(result.candidates[0]?.locations.map((location) => location.coordinates)).toEqual([
        null,
        null,
      ]);
    },
  );

  it("ignores another provider's UUID or URL when searching OpenBeta", async () => {
    const fetchFn = client([page(0, 1, [])]);
    expect(
      await testAdapter(fetchFn).search({
        ...seed,
        externalId: "other-provider-id",
        sourceUrl: "https://other.example/route/123",
      }),
    ).toEqual({ candidates: [], complete: true, coverage: "confirmed" });
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain("typesense-01.openbeta.io");
  });

  it.each([
    "invalid URL",
    `https://openbeta.io/prefix/climb/${id}`,
    `https://openbeta.io/climb/${id}/slug/extra`,
    "https://openbeta.io/climb/not-a-uuid",
    `https://name@openbeta.io/climb/${id}`,
    `https://:password@openbeta.io/climb/${id}`,
    `https://openbeta.io/climb/${id}?query=1`,
    `https://openbeta.io/climb/${id}#fragment`,
  ])("rejects invalid public climb URL %s without requesting it", async (sourceUrl) => {
    const fetchFn = client([]);
    await expect(
      testAdapter(fetchFn).search({ ...seed, providerId: "openbeta", sourceUrl }),
    ).rejects.toThrow(/source URL/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([`https://openbeta.io/climb/${id}`, `https://openbeta.io/climb/${id}/`])(
    "accepts source URLs without a name slug: %s",
    async (sourceUrl) => {
      const fetchFn = client([{ data: { climb: climb() } }]);
      expect(
        (
          await testAdapter(fetchFn).search({
            ...seed,
            providerId: "openbeta",
            externalId: id,
            sourceUrl,
          })
        ).candidates[0]?.externalId,
      ).toBe(id);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects conflicts between owned UUID and source URL before requesting either", async () => {
    const fetchFn = client([]);
    await expect(
      testAdapter(fetchFn).search({
        ...seed,
        providerId: "openbeta",
        externalId: id,
        sourceUrl: `https://openbeta.io/climb/${areaId}`,
      }),
    ).rejects.toThrow(/identity conflicts/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("retains future source flags without assigning a known climb kind", async () => {
    const result = await lookup({ type: { newDiscipline: true, trad: false } });
    expect(result.candidates[0]?.kind).toBeNull();
    expect(result.candidates[0]?.tags).toEqual([
      {
        kind: "climb_type",
        sourceKey: "newDiscipline",
        label: "newDiscipline",
        category: null,
        scope: "direct",
        inheritedFrom: null,
      },
    ]);
  });

  it("leaves mixed boulder/route classifications unknown while keeping both source tags", async () => {
    const result = await lookup({ type: { bouldering: true, sport: true } });
    expect(result.candidates[0]?.kind).toBeNull();
    expect(result.candidates[0]?.tags.map((tag) => tag.sourceKey)).toEqual(["bouldering", "sport"]);
  });

  it.each([
    { pathTokens: undefined, ancestors: undefined },
    { pathTokens: null, ancestors: null },
    { pathTokens: [], ancestors: [] },
  ])(
    "falls back to the explicitly supplied parent when ancestry is unavailable: %o",
    async (path) => {
      const result = await lookup(path);
      expect(result.candidates[0]?.locations.slice(1)).toMatchObject([
        {
          externalId: areaId,
          name: "Northeast Face",
          scope: "area",
          coordinates: { latitude: 37.89, longitude: -122.26 },
        },
      ]);
    },
  );

  it("preserves full area hierarchy and scopes coordinates to the nearest parent", async () => {
    const result = await lookup({ pathTokens: ["USA", "Northeast Face"], ancestors: [id, areaId] });
    expect(result.candidates[0]?.locations.slice(1)).toMatchObject([
      { externalId: id, name: "USA", scope: "area", coordinates: null },
      {
        externalId: areaId,
        name: "Northeast Face",
        scope: "area",
        coordinates: { latitude: 37.89, longitude: -122.26 },
      },
    ]);
  });

  it("does not invent IDs for ancestors when only their names are supplied", async () => {
    const result = await lookup({ pathTokens: ["USA", "Northeast Face"], ancestors: null });
    expect(result.candidates[0]?.locations.slice(1)).toMatchObject([
      { externalId: null, name: "USA", scope: "area", coordinates: null },
      {
        externalId: areaId,
        name: "Northeast Face",
        scope: "area",
        coordinates: { latitude: 37.89, longitude: -122.26 },
      },
    ]);
  });

  it.each([
    { pathTokens: ["USA", "Northeast Face"], ancestors: [areaId] },
    { pathTokens: ["Northeast Face"], ancestors: [id] },
  ])("rejects inconsistent ancestry: %o", async (path) => {
    await expect(lookup(path)).rejects.toThrow(/ancestry/);
  });

  it.each([
    [{ yds: "5.10", vscale: "V3", font: "6A" }, "V3"],
    [{ vscale: null, font: "6A" }, "6A"],
    [null, null],
  ])("uses source boulder grades without requiring route grades: %o", async (grades, expected) => {
    expect((await lookup({ type: { bouldering: true }, grades })).candidates[0]?.grade).toBe(
      expected,
    );
  });

  it.each([
    [{ french: "4c", yds: "5.6" }, "5.6"],
    [{ yds: null, font: " ", french: "4c" }, "4c"],
    [{ yds: null }, null],
    [null, null],
  ])("uses available source route grades or leaves them unknown: %o", async (grades, expected) => {
    expect((await lookup({ grades })).candidates[0]?.grade).toBe(expected);
  });

  it("rejects transport responses from a different URL", async () => {
    const response = Response.json({ data: { climb: climb() } });
    Object.defineProperty(response, "url", { value: "https://other.example/" });
    await expect(
      testAdapter(vi.fn<typeof fetch>().mockResolvedValue(response)).search({
        ...seed,
        providerId: "openbeta",
        externalId: id,
      }),
    ).rejects.toThrow(/response URL/);
  });

  it("preserves provider context and the cause for invalid JSON", async () => {
    const parseError = new SyntaxError("invalid upstream payload");
    const response = new Response("not JSON");
    vi.spyOn(response, "json").mockRejectedValue(parseError);
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response);
    await expect(testAdapter(fetchFn).search(seed)).rejects.toMatchObject({
      message: "OpenBeta catalogue returned invalid JSON. Retry when public access is available.",
      cause: parseError,
    });
  });

  it.each([
    {},
    { errors: [] },
    { errors: [{ message: "upstream error" }], data: { climb: climb() } },
  ])("rejects missing data or GraphQL errors even alongside a climb: %o", async (response) => {
    await expect(
      testAdapter(client([response])).search({
        ...seed,
        providerId: "openbeta",
        externalId: id,
      }),
    ).rejects.toThrow(/unavailable or invalid/);
  });

  it("sends explicit anonymous search and JSON query request metadata", async () => {
    const fetchFn = client([page(), { data: { climb: climb() } }]);
    await testAdapter(fetchFn).search(seed);
    const searchUrl = new URL(String(fetchFn.mock.calls[0]?.[0]));
    expect(Object.fromEntries(searchUrl.searchParams)).toEqual({
      q: seed.name,
      query_by: "climbName",
      per_page: "20",
      page: "1",
    });
    expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({
      method: "GET",
      redirect: "manual",
      headers: { "X-TYPESENSE-API-KEY": expect.stringMatching(/\S+/) },
    });
    expect(fetchFn.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/json" },
    });
  });

  it("marks repeated page responses incomplete before reading their hits", async () => {
    const fetchFn = client([page(100, 1, unrelatedHits()), page(100, 1)]);
    expect(await testAdapter(fetchFn).search(seed)).toEqual({
      candidates: [],
      complete: false,
      coverage: "truncated",
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("stops at an exact full-page result-count boundary", async () => {
    const fetchFn = client([page(20, 1, unrelatedHits())]);
    expect(await testAdapter(fetchFn).search(seed)).toEqual({
      candidates: [],
      complete: true,
      coverage: "confirmed",
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it("accepts native fetch URL normalization without allowing a different response origin", async () => {
    const response = Response.json({ data: { climb: climb() } });
    Object.defineProperty(response, "url", { value: "https://api.openbeta.io/" });
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response);
    expect(
      (
        await testAdapter(fetchFn).search({
          ...seed,
          providerId: "openbeta",
          externalId: id,
        })
      ).candidates[0]?.externalId,
    ).toBe(id);
  });
  it("searches published names then fetches authoritative details and all true type flags", async () => {
    const fetchFn = client([page(), { data: { climb: climb() } }]);
    const result = await testAdapter(fetchFn).search(seed);
    expect(result.complete).toBe(true);
    expect(result.candidates[0]).toMatchObject({
      externalId: id,
      url: `https://openbeta.io/climb/${id}`,
      kind: "route",
      setting: null,
      grade: "5.6",
      angle: null,
    });
    expect(result.candidates[0]?.tags).toEqual([
      {
        kind: "climb_type",
        sourceKey: "trad",
        label: "Trad",
        category: "trad",
        scope: "direct",
        inheritedFrom: null,
      },
      {
        kind: "climb_type",
        sourceKey: "tr",
        label: "Top rope",
        category: "top_rope",
        scope: "direct",
        inheritedFrom: null,
      },
    ]);
    expect(result.candidates[0]?.locations).toMatchObject([
      {
        externalId: id,
        name: "Cragmont Crack",
        scope: "climb",
        coordinates: { latitude: 0, longitude: 0 },
      },
      {
        externalId: areaId,
        name: "Northeast Face",
        scope: "area",
        coordinates: { latitude: 37.89, longitude: -122.26 },
      },
    ]);
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain(
      "https://typesense-01.openbeta.io/collections/climbs/documents/search?",
    );
    expect(fetchFn.mock.calls[1]?.[0]).toBe("https://api.openbeta.io");
    expect(fetchFn.mock.calls[1]?.[1]).toMatchObject({ method: "POST", redirect: "manual" });
  });

  it("uses owned UUID independent of name changes without a tick", async () => {
    const fetchFn = client([
      { data: { climb: climb({ name: "Renamed", type: { bouldering: true } }) } },
    ]);
    const result = await testAdapter(fetchFn).search({
      ...seed,
      providerId: "openbeta",
      externalId: id,
    });
    expect(result.candidates[0]).toMatchObject({ name: "Renamed", kind: "boulder" });
    expect(result.complete).toBe(false);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body)).variables).toEqual({ uuid: id });
  });

  it("accepts verified same-provider source URLs", async () => {
    const result = await testAdapter(client([{ data: { climb: climb() } }])).search({
      ...seed,
      providerId: "openbeta",
      sourceUrl: `https://openbeta.io/climb/${id}/cragmont-crack`,
    });
    expect(result.candidates[0]?.externalId).toBe(id);
  });

  it("preserves every source type and does not convert false into another type", async () => {
    const type = {
      trad: false,
      sport: true,
      bouldering: null,
      deepwatersolo: true,
      alpine: true,
      snow: true,
      ice: true,
      mixed: true,
      aid: true,
      tr: true,
    };
    const result = await testAdapter(client([{ data: { climb: climb({ type }) } }])).search({
      ...seed,
      providerId: "openbeta",
      externalId: id,
    });
    expect(result.candidates[0]?.tags.map((tag) => tag.sourceKey)).toEqual([
      "sport",
      "deepwatersolo",
      "alpine",
      "snow",
      "ice",
      "mixed",
      "aid",
      "tr",
    ]);
  });

  it("keeps kind unknown when all type flags are false", async () => {
    const result = await testAdapter(
      client([{ data: { climb: climb({ type: { trad: false, bouldering: false } }) } }]),
    ).search({ ...seed, providerId: "openbeta", externalId: id });
    expect(result.candidates[0]?.kind).toBeNull();
    expect(result.candidates[0]?.tags).toEqual([]);
  });

  it("follows full pages and retains the normalized name on the final page", async () => {
    const fetchFn = client([
      page(21, 1, unrelatedHits()),
      page(21, 2, [{ document: { climbUUID: id, climbName: " CRAGMONT  CRACK " } }]),
      { data: { climb: climb() } },
    ]);
    const result = await testAdapter(fetchFn).search(seed);
    expect(result.candidates).toHaveLength(1);
    expect(result.complete).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("marks capped and cutoff search results incomplete", async () => {
    const fetchFn = client([
      page(100, 1, unrelatedHits()),
      page(100, 2, unrelatedHits(20)),
      page(100, 3, unrelatedHits(40)),
    ]);
    expect((await testAdapter(fetchFn).search(seed)).complete).toBe(false);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    const cutoff = client([{ ...page(0, 1, []), search_cutoff: true }]);
    expect((await testAdapter(cutoff).search(seed)).complete).toBe(false);
  });

  it.each([`https://evil.example/climb/${id}`, `https://openbeta.io@evil.example/climb/${id}`])(
    "rejects foreign source URLs",
    async (sourceUrl) => {
      const fetchFn = client([]);
      await expect(
        testAdapter(fetchFn).search({
          ...seed,
          providerId: "openbeta",
          sourceUrl,
        }),
      ).rejects.toThrow(/source URL/i);
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );

  it("rejects invalid UUIDs and mismatched response identities", async () => {
    const fetchFn = client([]);
    await expect(
      testAdapter(fetchFn).search({
        ...seed,
        providerId: "openbeta",
        externalId: "invalid",
      }),
    ).rejects.toThrow(/UUID/i);
    expect(fetchFn).not.toHaveBeenCalled();
    await expect(
      testAdapter(client([{ data: { climb: climb({ uuid: areaId }) } }])).search({
        ...seed,
        providerId: "openbeta",
        externalId: id,
      }),
    ).rejects.toThrow(/identity/i);
  });

  it.each([
    { errors: [{ message: "upstream broke" }] },
    { data: { climb: null } },
    { data: { climb: { uuid: id } } },
  ])("rejects errors and malformed or missing details", async (response) => {
    await expect(
      testAdapter(client([response])).search({
        ...seed,
        providerId: "openbeta",
        externalId: id,
      }),
    ).rejects.toThrow(/OpenBeta.*(?:unavailable|invalid|failed|missing)/i);
  });

  it("rejects malformed search responses and HTTP redirects", async () => {
    await expect(testAdapter(client([{}])).search(seed)).rejects.toThrow(/search/i);
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 302 }));
    await expect(testAdapter(fetchFn).search(seed)).rejects.toThrow(/302/);
  });
});
