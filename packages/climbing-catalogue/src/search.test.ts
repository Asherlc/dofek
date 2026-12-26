import { describe, expect, it, vi } from "vitest";
import type { CatalogueSeed, ClimbingCatalogueAdapter } from "./contracts.ts";
import { kayaClimb } from "./fixtures/kaya.ts";
import {
  area,
  climb,
  kayaBishopSearchRows,
  kayaParentChildren,
  kayaShortAreaPages,
  locationOrders,
  mountainProjectCragmontArea,
  mountainProjectParentArea,
  native,
  nativeSource,
  openBetaParentArea,
  readCrag,
  seed,
} from "./fixtures/test-helpers.ts";
import { KayaCatalogueAdapter } from "./kaya.ts";
import { MountainProjectCatalogueAdapter } from "./mountain-project.ts";
import { OpenBetaCatalogueAdapter } from "./openbeta.ts";
import { ClimbingCatalogueSearch } from "./search.ts";
import { TheCragCatalogueAdapter } from "./thecrag.ts";

describe("ClimbingCatalogueSearch", () => {
  it("reports skipped queries as unverified without interpreting KAYA slugs", async () => {
    const request = vi.fn<typeof fetch>();
    const result = await new ClimbingCatalogueSearch([
      new KayaCatalogueAdapter(request, async () => null),
      new MountainProjectCatalogueAdapter(request),
      new OpenBetaCatalogueAdapter(request),
    ]).search({
      ...seed,
      providerId: "kaya",
      externalId: null,
      sourceUrl: "https://kaya-app.kayaclimb.com/climb/name-123",
      name: null,
      locations: [],
    });
    expect(request).not.toHaveBeenCalled();
    expect(result.map((row) => row.searchCoverage)).toEqual([
      "unverified",
      "unverified",
      "unverified",
    ]);
  });
  it("checks competing references across adapter boundaries", async () => {
    const adapters: ClimbingCatalogueAdapter[] = ["web", "api"].map((adapterId, index) => ({
      providerId: "thecrag",
      adapterId,
      search: async () => ({
        candidates: [
          climb("thecrag", String(11 + index), "Test", {
            references: [{ providerId: "kaya", externalId: "25" }],
          }),
        ],
        complete: true,
      }),
    }));
    const results = await new ClimbingCatalogueSearch(adapters).search({
      ...seed,
      providerId: "kaya",
      externalId: "25",
    });
    expect(results.map((result) => result.matches[0]?.confidence)).toEqual([
      "possible",
      "possible",
    ]);
  });
  it("retains the other native adapter's primary name in foreign discovery", async () => {
    const queries: CatalogueSeed[] = [];
    const adapters: ClimbingCatalogueAdapter[] = ["First", "Second"].map((name) => ({
      providerId: "thecrag",
      adapterId: name,
      search: async () => ({ candidates: [climb("thecrag", "42", name)], complete: true }),
    }));
    await new ClimbingCatalogueSearch([
      ...adapters,
      {
        providerId: "openbeta",
        search: async (input) => {
          queries.push(input);
          return { candidates: [], complete: true };
        },
      },
    ]).search({ ...seed, providerId: "thecrag", externalId: "42", name: "Recorded" });
    expect([queries[0]?.name, ...(queries[0]?.aliases ?? [])]).toEqual(
      expect.arrayContaining(["First", "Second", "Recorded"]),
    );
  });
  it("loads direct Mountain Project child areas from its existing area response", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json(mountainProjectParentArea));
    const result = await new ClimbingCatalogueSearch([
      new MountainProjectCatalogueAdapter(request),
    ]).getAreaRoutes("mountain-project", "42", { includeChildren: true });
    expect(result).toMatchObject({
      status: "ok",
      childAreas: {
        complete: true,
        areas: [{ externalId: "43", name: "Child", ancestors: ["California", "Parent"] }],
      },
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it("appends the selected Mountain Project area and rejects duplicate child completeness", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json(mountainProjectCragmontArea));
    const result = await new ClimbingCatalogueSearch([
      new MountainProjectCatalogueAdapter(request),
    ]).getAreaRoutes("mountain-project", "105733893", { includeChildren: true });
    expect(result).toMatchObject({
      status: "ok",
      childAreas: {
        complete: false,
        areas: [
          {
            externalId: "105734057",
            ancestors: [
              "California",
              "San Francisco Bay Area",
              "East Bay Area",
              "Berkeley",
              "Cragmont Park",
            ],
          },
        ],
      },
    });
    if (result.status === "ok")
      expect(result.searchArea?.context?.url).toBe(
        "https://www.mountainproject.com/area/105733893",
      );
  });

  it("loads OpenBeta child areas in the initial area query, including non-leaf areas", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(openBetaParentArea));
    const result = await new ClimbingCatalogueSearch([
      new OpenBetaCatalogueAdapter(request),
    ]).getAreaRoutes("openbeta", "00000000-0000-4000-8000-000000000020", { includeChildren: true });
    expect(result).toMatchObject({
      status: "ok",
      candidates: [],
      childAreas: {
        complete: false,
        areas: [{ externalId: "00000000-0000-4000-8000-000000000021", name: "Child" }],
      },
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it("loads Kaya child areas in the same public GraphQL request", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(kayaParentChildren));
    const result = await new ClimbingCatalogueSearch([
      new KayaCatalogueAdapter(request, async () => null),
    ]).getAreaRoutes("kaya", "20", { includeChildren: true });
    expect(result).toMatchObject({
      status: "ok",
      childAreas: {
        complete: false,
        areas: [{ externalId: "21", name: "Child", ancestors: ["Parent"] }],
      },
    });
    expect(request).toHaveBeenCalledOnce();
    expect(String(request.mock.calls[0]?.[1]?.body)).toContain("webLocationsForLocation");
  });

  it("loads theCrag child areas only when requested", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          data: { id: "42", type: "area", name: "Parent", ancestors: [{ id: "7", name: "World" }] },
        }),
      )
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(
        Response.json({ data: [{ id: "43", name: "Child", type: "area" }], query: { id: "42" } }),
      );
    const result = await new ClimbingCatalogueSearch([
      new TheCragCatalogueAdapter({ request, environment: "production" }),
    ]).getAreaRoutes("thecrag", "42", { includeChildren: true });
    expect(result).toMatchObject({
      status: "ok",
      childAreas: {
        complete: false,
        areas: [{ externalId: "43", name: "Child", ancestors: ["World", "Parent"] }],
      },
    });
    expect(request).toHaveBeenCalledTimes(3);
  });
  it("forwards child-area options and validates and deduplicates all child results", async () => {
    const child = {
      externalId: "21",
      name: "Child",
      scope: "area" as const,
      coordinates: null,
      url: "https://openbeta.io/area/21",
      ancestors: ["Parent"],
    };
    const manyChildren = Array.from({ length: 201 }, (_, index) => ({
      ...child,
      externalId: String(index + 21),
    }));
    manyChildren.push(child);
    const adapter = {
      providerId: "openbeta" as const,
      search: async () => ({ candidates: [], complete: false }),
      getAreaRoutes: async (_id: string, options?: { includeChildren?: boolean }) => ({
        candidates: [],
        complete: false,
        searchArea: { externalId: "20", name: "Parent", scope: "area" as const, coordinates: null },
        ...(options?.includeChildren
          ? { childAreas: { areas: manyChildren, complete: true } }
          : {}),
      }),
    };
    const catalogue = new ClimbingCatalogueSearch([adapter]);
    const result = await catalogue.getAreaRoutes("openbeta", "20", { includeChildren: true });
    expect(result).toMatchObject({
      status: "ok",
      childAreas: { areas: manyChildren.slice(0, 201), complete: false, coverage: "truncated" },
    });
    expect(await catalogue.getAreaRoutes("openbeta", "20")).toMatchObject({ status: "ok" });
  });

  it("fails child results with an invalid origin or self-link", async () => {
    const makeAdapter = (childUrl: string, childId = "20") => ({
      providerId: "openbeta" as const,
      search: async () => ({ candidates: [], complete: false }),
      getAreaRoutes: async () => ({
        candidates: [],
        complete: false,
        searchArea: { externalId: "20", name: "Parent", scope: "area" as const, coordinates: null },
        childAreas: {
          areas: [
            {
              externalId: childId,
              name: "Child",
              scope: "area" as const,
              coordinates: null,
              url: childUrl,
              ancestors: ["Parent"],
            },
          ],
          complete: false,
        },
      }),
    });
    expect(
      await new ClimbingCatalogueSearch([
        makeAdapter("https://example.com/area/21", "21"),
      ]).getAreaRoutes("openbeta", "20", { includeChildren: true }),
    ).toMatchObject({ status: "failed" });
    expect(
      await new ClimbingCatalogueSearch([makeAdapter("https://openbeta.io/area/20")]).getAreaRoutes(
        "openbeta",
        "20",
        { includeChildren: true },
      ),
    ).toMatchObject({ status: "failed" });
  });

  it("preserves theCrag routes when a child response identifies a different parent", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ data: { id: "42", type: "area", name: "Parent", ancestors: [] } }),
      )
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ data: [], query: { id: "99" } }));
    const result = await new ClimbingCatalogueSearch([
      new TheCragCatalogueAdapter({ request, environment: "production" }),
    ]).getAreaRoutes("thecrag", "42", { includeChildren: true });
    expect(result).toMatchObject({ status: "ok", childAreasFailed: true });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("returns canonical theCrag area URLs from sandpit child responses", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ data: { id: "42", type: "area", name: "Parent", ancestors: [] } }),
      )
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(
        Response.json({ data: [{ id: "43", name: "Child", type: "area" }], query: { id: "42" } }),
      );
    const result = await new ClimbingCatalogueSearch([
      new TheCragCatalogueAdapter({ request, environment: "sandpit" }),
    ]).getAreaRoutes("thecrag", "42", { includeChildren: true });
    expect(result).toMatchObject({
      status: "ok",
      childAreas: {
        areas: [{ url: "https://www.thecrag.com/en/climbing/world/area/43" }],
      },
    });
  });
  it.each(kayaShortAreaPages)(
    "sets completeness correctly for a short Kaya area page: $label",
    async ({ rows, complete, coverage }) => {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ data: { webSearchForLocation: rows } }));
      const result = await new ClimbingCatalogueSearch([
        new KayaCatalogueAdapter(request, async () => null),
      ]).searchAreas("Area");
      expect(result[0]).toMatchObject({ status: "ok", providerId: "kaya", complete, coverage });
      if (result[0]?.status === "ok") expect(result[0].areas).toHaveLength(1);
    },
  );

  it("discovers public Kaya areas, retaining distinct IDs and marking duplicate or omitted rows incomplete", async () => {
    const rows = kayaBishopSearchRows;
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ data: { webSearchForLocation: rows } }));
    const getAccessToken = vi.fn(async () => null);
    const catalogue = new ClimbingCatalogueSearch([
      new KayaCatalogueAdapter(request, getAccessToken),
    ]);
    const result = await catalogue.searchAreas("Bishop");
    expect(result[0]).toMatchObject({ status: "ok", providerId: "kaya", coverage: "truncated" });
    if (result[0]?.status === "ok") {
      expect(result[0].areas).toHaveLength(25);
      expect(new Set(result[0].areas.map((area) => area.externalId)).size).toBe(25);
      expect(result[0].areas[0]).toMatchObject({
        externalId: "1712",
        coordinates: { latitude: 37.36, longitude: -118.4 },
      });
    }
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body)).variables).toEqual({
      name: "Bishop",
      offset: 0,
      count: 25,
    });
    expect(getAccessToken).toHaveBeenCalledOnce();
  });

  it("omits unsupported Kaya location types and reports an incomplete result", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        data: {
          webSearchForLocation: [
            {
              id: "9",
              name: "Wall",
              slug: "wall",
              latitude: null,
              longitude: null,
              location_type: { id: "7", name: "Wallarea" },
              parent_location: null,
            },
          ],
        },
      }),
    );
    const result = await new ClimbingCatalogueSearch([
      new KayaCatalogueAdapter(request, async () => null),
    ]).searchAreas("Wall");
    expect(result[0]).toMatchObject({
      providerId: "kaya",
      status: "ok",
      complete: false,
      coverage: "unverified",
      areas: [],
    });
  });

  it("reports malformed Kaya area IDs as failed discovery", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        data: {
          webSearchForLocation: [
            {
              id: "bishop",
              name: "Bishop",
              slug: "bishop",
              latitude: null,
              longitude: null,
              location_type: { id: "2", name: "Destination" },
              parent_location: null,
            },
          ],
        },
      }),
    );
    const result = await new ClimbingCatalogueSearch([
      new KayaCatalogueAdapter(request, async () => null),
    ]).searchAreas("Bishop");
    expect(result[0]).toMatchObject({ providerId: "kaya", status: "failed" });
  });

  it("retrieves only direct Kaya area climbs and forwards the resolved token", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        data: {
          webClimbsForLocation: [
            kayaClimb,
            kayaClimb,
            { ...kayaClimb, id: "999", subarea: { id: "14865", name: "Happy Boulders" } },
          ],
        },
      }),
    );
    const result = await new ClimbingCatalogueSearch([
      new KayaCatalogueAdapter(request, async () => "simulated-token"),
    ]).getAreaRoutes("kaya", "46806");
    expect(result).toMatchObject({
      providerId: "kaya",
      status: "ok",
      candidates: [{ externalId: "1062267" }],
      complete: false,
    });
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]?.[1]?.headers).toMatchObject({
      authorization: "Bearer simulated-token",
    });
  });

  it("echoes an empty Kaya area without inventing metadata", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ data: { webClimbsForLocation: [] } }));
    const result = await new ClimbingCatalogueSearch([
      new KayaCatalogueAdapter(request, async () => null),
    ]).getAreaRoutes("kaya", "14865");
    expect(result).toMatchObject({
      providerId: "kaya",
      status: "ok",
      candidates: [],
      complete: false,
      searchArea: { externalId: "14865", name: null, coordinates: null, scope: "area" },
    });
  });

  it("returns failed discovery for malformed Kaya area route data", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ data: { webClimbsForLocation: [{}] } }));
    const result = await new ClimbingCatalogueSearch([
      new KayaCatalogueAdapter(request, async () => null),
    ]).getAreaRoutes("kaya", "14865");
    expect(result).toMatchObject({ providerId: "kaya", status: "failed" });
    expect(request).toHaveBeenCalledOnce();
  });

  it("keeps Kaya area metadata found on descendants while excluding their routes", async () => {
    const descendant = {
      ...kayaClimb,
      subarea: {
        id: "14865",
        slug: "happy-boulders",
        name: "Happy Boulders",
        latitude: "37.41",
        longitude: "-118.45",
        location_type: { id: "4", name: "Subarea" },
        parent_location: null,
        description: "Area metadata",
      },
    };
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ data: { webClimbsForLocation: [descendant] } }));
    const result = await new ClimbingCatalogueSearch([
      new KayaCatalogueAdapter(request, async () => null),
    ]).getAreaRoutes("kaya", "46806");
    expect(result).toMatchObject({
      status: "ok",
      candidates: [],
      searchArea: { externalId: "46806", name: "Cragmont Park", scope: "area" },
    });
  });

  it("does not include Kaya indoor gym or board climbs from a requested destination", async () => {
    const indoor = {
      ...kayaClimb,
      area: null,
      subarea: null,
      gym: {
        id: "44",
        name: "Training Gym",
        slug: "training-gym",
        latitude: null,
        longitude: null,
        location_type: null,
        parent_location: null,
      },
      board: { id: "45", name: "Training Board" },
    };
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ data: { webClimbsForLocation: [indoor] } }));
    const result = await new ClimbingCatalogueSearch([
      new KayaCatalogueAdapter(request, async () => null),
    ]).getAreaRoutes("kaya", "1720");
    expect(result).toMatchObject({
      status: "ok",
      candidates: [],
      searchArea: { externalId: "1720", name: null, coordinates: null, scope: "area" },
    });
  });

  it("hydrates the matching native ID first, reuses that lookup, and preserves local coverage", async () => {
    const events: string[] = [];
    const queries: CatalogueSeed[] = [];
    const searchArea: CatalogueSeed["locations"][number] = {
      externalId: "crag",
      name: "Local crag",
      scope: "area",
      coordinates: null,
    };
    const search = new ClimbingCatalogueSearch([
      {
        providerId: "openbeta",
        search: async (query) => {
          events.push("openbeta");
          queries.push(query);
          return { candidates: [], complete: false, searchArea };
        },
      },
      {
        providerId: "kaya",
        search: async () => {
          events.push("kaya");
          return {
            candidates: [
              native,
              {
                ...native,
                externalId: "999",
                url: "https://kaya-app.kayaclimb.com/climb/999",
                name: "Unrelated route",
              },
            ],
            complete: true,
          };
        },
      },
    ]);
    const result = await search.search({ ...seed, kind: null, setting: null });
    expect(events).toEqual(["kaya", "openbeta"]);
    expect(queries[0]).toMatchObject({ name: "Current name", kind: "route", setting: "outdoor" });
    expect(result[0]).toMatchObject({ providerId: "openbeta", searchComplete: false, searchArea });
  });

  it("keeps absent name, alias, and reference evidence empty for an unnamed native climb", async () => {
    const queries: CatalogueSeed[] = [];
    const search = new ClimbingCatalogueSearch([
      {
        providerId: "kaya",
        search: async () => ({
          candidates: [{ ...native, name: null, aliases: undefined, references: undefined }],
          complete: true,
        }),
      },
      {
        providerId: "openbeta",
        search: async (query) => {
          queries.push(query);
          return { candidates: [], complete: false };
        },
      },
    ]);
    await search.search({ ...seed, name: null });
    expect(queries[0]).toMatchObject({ name: null, aliases: [], references: [] });
  });

  it.each(["none", "climb", "area"] as const)(
    "retains recorded area context unless native ancestry provides an area: %s",
    async (scope) => {
      const recordedLocations: CatalogueSeed["locations"] = [
        {
          externalId: "recorded-area",
          name: "Recorded crag",
          scope: "area",
          coordinates: { latitude: 37, longitude: -122 },
        },
      ];
      const nativeLocations: CatalogueSeed["locations"] =
        scope === "none"
          ? []
          : [
              {
                externalId: "native-location",
                name: "Current location",
                scope,
                coordinates: { latitude: 38, longitude: -122 },
              },
            ];
      const queries: CatalogueSeed[] = [];
      const recordedArgs: (CatalogueSeed["locations"] | undefined)[] = [];
      const input = { ...seed, locations: recordedLocations };
      const search = new ClimbingCatalogueSearch([
        {
          providerId: "kaya",
          search: async () => ({
            candidates: [{ ...native, locations: nativeLocations }],
            complete: true,
          }),
        },
        {
          providerId: "openbeta",
          search: async (query, recorded?: CatalogueSeed["locations"]) => {
            queries.push(query);
            recordedArgs.push(recorded);
            return { candidates: [], complete: false };
          },
        },
      ]);
      const result = await search.search(input);
      expect(queries[0]?.locations).toEqual(scope === "area" ? nativeLocations : recordedLocations);
      expect(recordedArgs).toEqual([recordedLocations]);
      expect(input.locations).toEqual(recordedLocations);
      expect(result[0]?.matches[0]?.candidate.locations).toEqual(nativeLocations);
    },
  );

  it("enriches discovery from the native source without app IDs or mutating the input", async () => {
    const queries: CatalogueSeed[] = [];
    const original = structuredClone(seed);
    const adapters: ClimbingCatalogueAdapter[] = [
      { providerId: "kaya", search: async () => ({ candidates: [native], complete: true }) },
      {
        providerId: "mountain-project",
        search: async (query) => {
          queries.push(query);
          return {
            candidates: [
              {
                ...native,
                providerId: "mountain-project",
                externalId: "456",
                url: "https://www.mountainproject.com/route/456",
              },
            ],
            complete: false,
          };
        },
      },
    ];
    const result = await new ClimbingCatalogueSearch(adapters).search(seed);
    expect(seed).toEqual(original);
    expect(queries).toEqual([
      {
        ...seed,
        name: "Current name",
        aliases: ["Recorded name", "Alias"],
        references: native.references,
      },
    ]);
    expect(result[0]?.matches[0]).toMatchObject({ confidence: "source", candidate: native });
    expect(result[1]).toMatchObject({
      searchComplete: false,
      matches: [
        {
          confidence: "reference",
          evidence: expect.arrayContaining(["Explicit provider reference links these climbs."]),
        },
      ],
    });
  });

  it("rejects invalid seed coordinates before requesting provider data", async () => {
    let requests = 0;
    const search = new ClimbingCatalogueSearch([
      {
        providerId: "kaya",
        search: async () => {
          requests++;
          return { candidates: [], complete: true };
        },
      },
    ]);
    await expect(
      search.search({
        ...seed,
        locations: [
          {
            externalId: null,
            name: "Area",
            scope: "area",
            coordinates: { latitude: 91, longitude: 0 },
          },
        ],
      }),
    ).rejects.toThrow();
    expect(requests).toBe(0);
  });

  it("retains original adapter failures for the caller", async () => {
    const failure = new Error("Provider unavailable");
    const search = new ClimbingCatalogueSearch([
      {
        providerId: "kaya",
        search: async () => {
          throw failure;
        },
      },
    ]);
    await expect(search.search(seed)).rejects.toMatchObject({ errors: [failure], sources: [] });
  });

  it("keeps each provider display message on one line while retaining its diagnostic error", async () => {
    const failure = new Error("Upstream rejected\n  climb details.\nRetry later.");
    const search = new ClimbingCatalogueSearch([
      {
        providerId: "openbeta",
        search: async () => {
          throw failure;
        },
      },
    ]);
    await expect(search.search(seed)).rejects.toMatchObject({
      message: "openbeta: Upstream rejected climb details. Retry later.",
      errors: [failure],
    });
  });

  it("preserves successful native results when discovery sources fail", async () => {
    const failure = new Error("OpenBeta API service unavailable (502). Try again later.");
    const secondFailure = new Error("theCrag rejected the request (302). Try again later.");
    const search = new ClimbingCatalogueSearch([
      { providerId: "kaya", search: async () => ({ candidates: [native], complete: true }) },
      {
        providerId: "openbeta",
        search: async () => {
          throw failure;
        },
      },
      {
        providerId: "thecrag",
        search: async () => {
          throw secondFailure;
        },
      },
    ]);
    await expect(search.search(seed)).rejects.toMatchObject({
      errors: [failure, secondFailure],
      sources: [{ providerId: "kaya", matches: [{ confidence: "source", candidate: native }] }],
      message: expect.stringContaining("openbeta"),
    });
  });

  it("continues discovery from the original seed after a single failed native lookup", async () => {
    let nativeRequests = 0;
    const discoverySeeds: CatalogueSeed[] = [];
    const failure = new Error("Kaya rejected climb details. Try again later.");
    const search = new ClimbingCatalogueSearch([
      {
        providerId: "kaya",
        search: async () => {
          nativeRequests++;
          throw failure;
        },
      },
      {
        providerId: "openbeta",
        search: async (input) => {
          discoverySeeds.push(input);
          return { candidates: [], complete: false };
        },
      },
    ]);
    await expect(search.search(seed)).rejects.toMatchObject({
      errors: [failure],
      sources: [{ providerId: "openbeta", matches: [], searchComplete: false }],
    });
    expect(nativeRequests).toBe(1);
    expect(discoverySeeds).toEqual([seed]);
  });

  it("rejects a candidate attributed to a different adapter", async () => {
    const search = new ClimbingCatalogueSearch([
      {
        providerId: "openbeta",
        search: async () => ({ candidates: [native], complete: true }),
      },
    ]);
    await expect(search.search(seed)).rejects.toThrow(
      "Unexpected provider in openbeta catalogue response.",
    );
  });
});

describe("area discovery", () => {
  const search = async () => ({ complete: true, candidates: [] });
  it("keeps partial successes, provider failures and unsupported operations distinct", async () => {
    const catalogue = new ClimbingCatalogueSearch([
      { providerId: "openbeta", search, searchAreas: async () => ({ areas: [], complete: false }) },
      {
        providerId: "mountain-project",
        search,
        searchAreas: async () => {
          throw new Error("offline");
        },
      },
      { providerId: "kaya", search },
    ]);
    expect(await catalogue.searchAreas("Rock")).toEqual([
      {
        adapterId: "openbeta",
        providerId: "openbeta",
        status: "ok",
        areas: [],
        complete: false,
        coverage: "unverified",
      },
      {
        adapterId: "mountain-project",
        providerId: "mountain-project",
        status: "failed",
        error: expect.any(Error),
      },
      { adapterId: "kaya", providerId: "kaya", status: "unsupported" },
    ]);
    expect(await catalogue.searchNearby(0, 0, 100)).toMatchObject([
      { status: "unsupported" },
      { status: "unsupported" },
      { status: "unsupported" },
    ]);
    expect(await catalogue.getAreaRoutes("thecrag", "42")).toEqual({
      adapterId: "thecrag",
      providerId: "thecrag",
      status: "unsupported",
    });
  });
  it("checks the requested provider and native area before returning routes", async () => {
    const catalogue = new ClimbingCatalogueSearch([
      {
        providerId: "openbeta",
        search,
        getAreaRoutes: async () => {
          throw Error("wrong provider");
        },
      },
      {
        providerId: "kaya",
        search,
        getAreaRoutes: async () => ({
          candidates: [native],
          complete: true,
          searchArea: { scope: "area", name: "Rock", externalId: "42", coordinates: null },
        }),
      },
    ]);
    expect(await catalogue.getAreaRoutes("kaya", "42")).toMatchObject({
      status: "ok",
      providerId: "kaya",
      candidates: [native],
    });
    expect(await catalogue.getAreaRoutes("kaya", "43")).toMatchObject({ status: "failed" });
  });
  it("rejects invalid input before dispatch", async () => {
    const catalogue = new ClimbingCatalogueSearch([]);
    await expect(catalogue.searchNearby(-91, 0, 100)).rejects.toThrow();
    await expect(catalogue.searchNearby(0, 0, 0)).rejects.toThrow();
    await expect(catalogue.searchAreas("  ")).rejects.toThrow();
  });
});

describe("adapter identity", () => {
  const theCragArea = area("thecrag", "42", "Test Area", ["World"]);
  const search = async () => ({ complete: true, candidates: [] });
  it("reserves provider IDs and rejects an ambiguous provider default", () => {
    const web = { adapterId: "thecrag-web", providerId: "thecrag" as const, search };
    expect(
      () =>
        new ClimbingCatalogueSearch([web, { providerId: "kaya", adapterId: "thecrag", search }]),
    ).toThrow(/provider ID/);
    expect(() => new ClimbingCatalogueSearch([web, { providerId: "thecrag", search }])).toThrow(
      /provider ID/,
    );
  });
  it("reports an unknown adapter without guessing its provider", async () => {
    expect(await new ClimbingCatalogueSearch([]).getAreaRoutes("custom-x", "42")).toMatchObject({
      adapterId: "custom-x",
      providerId: null,
      status: "failed",
      error: expect.any(Error),
    });
  });

  it("registers both theCrag adapters and still rejects duplicate adapter IDs", () => {
    const web = { adapterId: "thecrag-web", providerId: "thecrag" as const, search };
    const api = { adapterId: "thecrag-api", providerId: "thecrag" as const, search };
    expect(() => new ClimbingCatalogueSearch([web, api])).not.toThrow();
    expect(() => new ClimbingCatalogueSearch([web, { ...web }])).toThrow(
      "Each climbing catalogue adapter may be configured only once.",
    );
    expect(
      () =>
        new ClimbingCatalogueSearch([
          { providerId: "kaya", search },
          { providerId: "kaya", search },
        ]),
    ).toThrow("Each climbing catalogue adapter may be configured only once.");
    expect(
      () => new ClimbingCatalogueSearch([{ adapterId: "", providerId: "thecrag", search }]),
    ).toThrow("Climbing catalogue adapter IDs must be non-empty.");
  });

  it("keeps area lookup results and failures distinguishable by adapter", async () => {
    const catalogue = new ClimbingCatalogueSearch([
      {
        adapterId: "thecrag-web",
        providerId: "thecrag",
        search,
        searchAreas: async () => ({ areas: [theCragArea], complete: false }),
      },
      {
        adapterId: "thecrag-api",
        providerId: "thecrag",
        search,
        searchAreas: async () => {
          throw new Error("application key rejected");
        },
      },
    ]);
    expect(await catalogue.searchAreas("Test Area")).toEqual([
      {
        adapterId: "thecrag-web",
        providerId: "thecrag",
        status: "ok",
        areas: [theCragArea],
        complete: false,
        coverage: "unverified",
      },
      {
        adapterId: "thecrag-api",
        providerId: "thecrag",
        status: "failed",
        error: expect.any(Error),
      },
    ]);
  });

  it("keeps climb lookup results and failures distinguishable by adapter", async () => {
    const webClimb = climb("thecrag", "42", "Web Route");
    const catalogue = new ClimbingCatalogueSearch([
      {
        adapterId: "thecrag-web",
        providerId: "thecrag",
        search: async () => ({ candidates: [webClimb], complete: false }),
      },
      {
        adapterId: "thecrag-api",
        providerId: "thecrag",
        search: async () => {
          throw new Error("facet search failed");
        },
      },
    ]);
    await expect(
      catalogue.search({
        ...seed,
        providerId: "catalogue",
        externalId: null,
        name: "Web Route",
      }),
    ).rejects.toMatchObject({
      sources: [
        {
          adapterId: "thecrag-web",
          providerId: "thecrag",
          matches: [{ candidate: webClimb }],
        },
      ],
      failures: [{ adapterId: "thecrag-api", providerId: "thecrag", error: expect.any(Error) }],
    });
  });

  it("queries both theCrag adapters natively and dispatches area routes by adapter", async () => {
    const nativeSeeds: string[] = [];
    const catalogue = new ClimbingCatalogueSearch([
      nativeSource("web", "99", nativeSeeds),
      nativeSource("api", "100", nativeSeeds),
    ]);
    const sources = await catalogue.search({
      ...seed,
      providerId: "thecrag",
      externalId: "42",
      sourceUrl: "https://www.thecrag.com/route/42",
    });
    expect(nativeSeeds).toEqual(["web:42", "api:42"]);
    expect(sources.map((source) => source.adapterId)).toEqual(["thecrag-web", "thecrag-api"]);
    expect(sources.every((source) => source.providerId === "thecrag")).toBe(true);
    expect(await catalogue.getAreaRoutes("thecrag-web", "42")).toMatchObject({
      adapterId: "thecrag-web",
      providerId: "thecrag",
      status: "ok",
      candidates: [{ externalId: "99", providerId: "thecrag" }],
    });
    expect(await catalogue.getAreaRoutes("thecrag-api", "42")).toMatchObject({
      adapterId: "thecrag-api",
      providerId: "thecrag",
      status: "ok",
      candidates: [{ externalId: "100", providerId: "thecrag" }],
    });
    await expect(catalogue.getAreaRoutes("thecrag", "42")).rejects.toThrow(
      "Multiple climbing catalogue adapters match thecrag.",
    );
  });

  it.each([
    { latitude: 37.01, confidence: "possible" },
    { latitude: 37.0008, confidence: "possible" },
    { latitude: 37, confidence: "corroborated" },
  ])(
    "checks native climb locations in both orders at $latitude",
    async ({ latitude, confidence }) => {
      for (const adapters of locationOrders(latitude)) {
        const result = await new ClimbingCatalogueSearch(adapters).search({
          ...seed,
          providerId: "thecrag",
          externalId: "42",
        });
        expect(result[2]?.matches[0]?.confidence).toBe(confidence);
        if (confidence === "possible")
          expect(result[2]?.matches[0]?.evidence).toContainEqual(
            expect.stringContaining("areas conflict"),
          );
      }
    },
  );

  it("retains competing native references in both orders", async () => {
    for (const adapters of locationOrders(37, ["100", "101"])) {
      const result = await new ClimbingCatalogueSearch(adapters).search({
        ...seed,
        providerId: "thecrag",
        externalId: "42",
      });
      expect(result[2]?.matches[0]?.confidence).toBe("possible");
    }
  });
  it("keeps single-provider area route calls working", async () => {
    const catalogue = new ClimbingCatalogueSearch([readCrag("thecrag-web")]);
    expect(await catalogue.getAreaRoutes("thecrag", "42")).toMatchObject({
      adapterId: "thecrag-web",
      providerId: "thecrag",
      status: "ok",
      candidates: [{ externalId: "99" }],
    });
  });
});

it("keeps foreign identity disputed when the native record contradicts the log", async () => {
  const locations = [
    {
      name: "Wall",
      externalId: null,
      scope: "area" as const,
      coordinates: { latitude: 37, longitude: -122 },
    },
  ];
  const catalogue = new ClimbingCatalogueSearch([
    {
      providerId: "kaya",
      search: async () => ({
        candidates: [climb("kaya", "25", "Sunshine", { kind: "boulder", locations })],
        complete: true,
      }),
    },
    {
      providerId: "mountain-project",
      search: async () => ({
        candidates: [climb("mountain-project", "101", "Sunshine", { locations })],
        complete: true,
      }),
    },
  ]);
  const results = await catalogue.search({
    providerId: "kaya",
    externalId: "25",
    name: "Sunshine",
    sourceUrl: null,
    kind: "route",
    setting: "outdoor",
    locations,
  });
  expect(results.map((r) => r.matches.map((m) => m.confidence))).toEqual([
    ["source"],
    ["possible"],
  ]);
  expect(results[1]?.matches[0]?.evidence?.join(" ")).toMatch(/conflict/i);
});
