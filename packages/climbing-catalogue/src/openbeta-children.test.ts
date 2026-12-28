import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { goatRockArea } from "./fixtures/openbeta.ts";
import { OpenBetaCatalogueAdapter } from "./openbeta.ts";

const areaId = "7120fcf9-ae19-5adc-ab0d-d04f749c2e91";
const childId = "0045f7bf-6b6c-5d8a-bc9a-30f9168aea37";
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function area(children?: unknown[]) {
  return {
    uuid: areaId,
    area_name: "Goat Rock",
    pathTokens: ["California", "Goat Rock"],
    ancestors: [areaId],
    totalClimbs: 201,
    metadata: { lat: 37.2282, lng: -122.1079, mp_id: null, leaf: true },
    ...(children === undefined ? {} : { children }),
  };
}

function child(id: string) {
  return {
    uuid: id,
    area_name: `Child ${id}`,
    pathTokens: ["California", "Goat Rock", `Child ${id}`],
    ancestors: [areaId, id],
    metadata: { lat: 37.2283, lng: -122.108, mp_id: null, leaf: true },
  };
}

function setup(children?: unknown[]) {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ data: { area: area(children) } }));
  return { adapter: new OpenBetaCatalogueAdapter(request), request };
}

describe("OpenBeta direct child area lookup", () => {
  it("marks only a US state directly under USA", async () => {
    server.use(
      http.post("https://api.openbeta.io", () =>
        HttpResponse.json({
          data: {
            areas: [
              {
                ...area(),
                uuid: "0045f7bf-6b6c-5d8a-bc9a-30f9168aea38",
                area_name: "California",
                pathTokens: ["USA", "California"],
              },
              {
                ...area(),
                uuid: "0045f7bf-6b6c-5d8a-bc9a-30f9168aea39",
                area_name: "California",
                pathTokens: ["Wales", "California"],
              },
              {
                ...area(),
                uuid: "0045f7bf-6b6c-5d8a-bc9a-30f9168aea40",
                area_name: "California",
                pathTokens: ["USA", "Colorado", "California"],
              },
              {
                ...area(),
                uuid: "0045f7bf-6b6c-5d8a-bc9a-30f9168aea41",
                area_name: "California",
                pathTokens: ["USA", "California", "Local Area"],
              },
              {
                ...area(),
                uuid: "0045f7bf-6b6c-5d8a-bc9a-30f9168aea42",
                area_name: "Yosemite",
                pathTokens: ["USA", "Yosemite"],
              },
              {
                ...area(),
                uuid: "0045f7bf-6b6c-5d8a-bc9a-30f9168aea43",
                area_name: "California",
                pathTokens: null,
              },
            ],
          },
        }),
      ),
    );
    const result = await new OpenBetaCatalogueAdapter(fetch).searchAreas("California");
    expect(result.areas.map((item) => item.regionKind)).toEqual([
      "us-state",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("requests and converts only direct children when includeChildren is true", async () => {
    const { adapter, request } = setup([child(childId)]);
    const result = await adapter.getAreaRoutes(areaId, { includeChildren: true });
    expect(String(request.mock.calls[0]?.[1]?.body)).toContain(
      "children { uuid area_name pathTokens ancestors metadata",
    );
    expect(result.childAreas).toEqual({
      areas: [
        {
          externalId: childId,
          name: `Child ${childId}`,
          scope: "area",
          coordinates: { latitude: 37.2283, longitude: -122.108 },
          url: `https://openbeta.io/area/${childId}`,
          ancestors: ["California", "Goat Rock"],
        },
      ],
      complete: true,
      coverage: "confirmed",
    });
  });

  it("omits the child selection and result unless requested", async () => {
    const { adapter, request } = setup([child(childId)]);
    const result = await adapter.getAreaRoutes(areaId);
    expect(String(request.mock.calls[0]?.[1]?.body)).not.toContain("children {");
    expect(result).not.toHaveProperty("childAreas");
  });

  it("reports leaf areas with empty or omitted children complete", async () => {
    for (const children of [[], undefined]) {
      const { adapter } = setup(children);
      const result = await adapter.getAreaRoutes(areaId, { includeChildren: true });
      expect(result.childAreas).toEqual({ areas: [], complete: true, coverage: "confirmed" });
    }
  });

  it("caps direct children at 200 and marks oversized results incomplete", async () => {
    for (const count of [200, 201]) {
      const children = Array.from({ length: count }, (_, index) =>
        child(`0045f7bf-6b6c-5d8a-bc9a-${String(index + 1).padStart(12, "0")}`),
      );
      const { adapter } = setup(children);
      const result = await adapter.getAreaRoutes(areaId, { includeChildren: true });
      expect(result.childAreas?.areas).toHaveLength(200);
      expect(result.childAreas).toMatchObject(
        count === 200
          ? { complete: true, coverage: "confirmed" }
          : { complete: false, coverage: "truncated" },
      );
    }
  });
});

describe("OpenBeta coverage limits", () => {
  const areas = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      child(`0045f7bf-6b6c-5d8a-bc9a-${String(index + 1).padStart(12, "0")}`),
    );
  function respond(...bodies: Record<string, unknown>[]) {
    server.use(http.post("https://api.openbeta.io", () => HttpResponse.json(bodies.shift())));
    return new OpenBetaCatalogueAdapter(fetch);
  }

  it.each([
    [25, "confirmed", "unverified"],
    [26, "truncated", "truncated"],
  ] as const)(
    "reports %i named areas as %s and nearby areas as %s",
    async (count, named, nearby) => {
      const adapter = respond(
        { data: { areas: areas(count) } },
        { data: { cragsWithin: areas(count) } },
      );
      const search = await adapter.searchAreas("Child");
      expect(search.areas).toHaveLength(25);
      expect(search.coverage).toBe(named);
      const around = await adapter.searchNearby(37.2283, -122.108, 1000);
      expect(around.areas).toHaveLength(25);
      expect(around.coverage).toBe(nearby);
    },
  );

  it("reports repeated nearby areas as truncated", async () => {
    const adapter = respond({ data: { cragsWithin: [...areas(1), ...areas(1)] } });
    expect((await adapter.searchNearby(37.2283, -122.108, 1000)).coverage).toBe("truncated");
  });

  it("reports a partial nearby response as truncated", async () => {
    const adapter = respond({
      data: { cragsWithin: areas(1) },
      errors: [{ message: "partial" }],
    });
    expect((await adapter.searchNearby(37.2283, -122.108, 1000)).coverage).toBe("truncated");
  });

  it("reports an unread non-leaf local area as unverified", async () => {
    const { climbs: _climbs, ...facts } = goatRockArea;
    const area = { ...facts, metadata: { ...facts.metadata, leaf: false } };
    const adapter = respond({ data: { cragsWithin: [area] } }, { data: { area } });
    server.use(
      http.get("https://typesense-01.openbeta.io/*", () =>
        HttpResponse.json({ found: 0, page: 1, hits: [], search_cutoff: false }),
      ),
    );
    const result = await adapter.search({
      providerId: "mountain-project",
      externalId: "105736399",
      sourceUrl: null,
      name: "Cheddar Corner",
      kind: "route",
      setting: "outdoor",
      locations: [
        {
          externalId: "105734054",
          name: "Goat Rock",
          scope: "area",
          coordinates: { latitude: 37.2282, longitude: -122.1079 },
        },
      ],
    });
    expect(result).toMatchObject({ candidates: [], complete: false, coverage: "unverified" });
  });
});
