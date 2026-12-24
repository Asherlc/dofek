import { describe, expect, it } from "vitest";
import { ClimbingCatalogue } from "./catalogue.ts";
import type {
  CatalogueAreaResult,
  CatalogueCandidate,
  ClimbingCatalogueAdapter,
} from "./contracts.ts";

const theCragArea: CatalogueAreaResult["areas"][number] = {
  externalId: "42",
  name: "Test Area",
  scope: "area",
  coordinates: null,
  url: "https://www.thecrag.com/area/42",
  ancestors: ["World"],
};

const climb = (externalId: string, name: string): CatalogueCandidate => ({
  providerId: "thecrag",
  externalId,
  url: `https://www.thecrag.com/route/${externalId}`,
  name,
  kind: "route",
  setting: "outdoor",
  locations: [],
  grade: "5.10a",
  angle: null,
  tags: [],
});

function adapter(methods: Partial<ClimbingCatalogueAdapter> = {}): ClimbingCatalogueAdapter {
  return {
    providerId: "thecrag",
    search: async () => ({ candidates: [], complete: false }),
    ...methods,
  };
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected test result item.");
  return value;
}

describe("ClimbingCatalogue adapter identity", () => {
  it("registers both theCrag adapters and keeps lookup issues distinguishable", async () => {
    const webClimb = climb("99", "Web Route");
    const apiClimb = climb("100", "API Route");
    const web = {
      adapterId: "thecrag-web",
      ...adapter({
        searchAreas: async () => ({ areas: [theCragArea], complete: false }),
        search: async () => ({ candidates: [webClimb], complete: false }),
        getAreaRoutes: async (id) => ({
          candidates: [webClimb],
          complete: false,
          searchArea: { externalId: id, name: theCragArea.name, scope: "area", coordinates: null },
          childAreas: { areas: [], complete: false },
        }),
      }),
    };
    const api = {
      adapterId: "thecrag-api",
      ...adapter({
        searchAreas: async () => {
          throw new Error("application key rejected");
        },
        search: async () => ({ candidates: [apiClimb], complete: false }),
        getAreaRoutes: async () => {
          throw new Error("facet routes failed");
        },
      }),
    };
    const catalogue = new ClimbingCatalogue({ adapters: [web, api] });
    const areas = await catalogue.searchAreas("Test Area");
    expect(areas.areas).toHaveLength(1);
    expect(areas.areas[0]?.attribution).toMatchObject({
      sourceLabel: "theCrag",
      providerId: "thecrag",
      externalId: "42",
    });
    expect(areas.areas[0]?.sources.map((source) => source.adapterId)).toEqual(["thecrag-web"]);
    expect(areas.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          adapterId: "thecrag-web",
          providerId: "thecrag",
          status: "incomplete",
        }),
        expect.objectContaining({
          adapterId: "thecrag-api",
          providerId: "thecrag",
          status: "failed",
        }),
      ]),
    );

    const climbs = await catalogue.searchClimbs("Route");
    expect(climbs.climbs.map((item) => item.climb.externalId).sort()).toEqual(["100", "99"]);
    expect(climbs.climbs.every((item) => item.attribution.providerId === "thecrag")).toBe(true);
    expect(climbs.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ adapterId: "thecrag-web", status: "incomplete" }),
        expect.objectContaining({ adapterId: "thecrag-api", status: "incomplete" }),
      ]),
    );

    const routes = await catalogue.getAreaRoutes(required(areas.areas[0]));
    expect(routes.climbs.map((item) => item.climb.externalId)).toEqual(["99"]);
    expect(routes.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ adapterId: "thecrag-web", status: "incomplete" }),
      ]),
    );
  });

  it("queries both theCrag adapters when a grouped area retains both sources", async () => {
    const calls: string[] = [];
    const catalogue = new ClimbingCatalogue({
      adapters: [
        {
          adapterId: "thecrag-web",
          ...adapter({
            searchAreas: async () => ({ areas: [theCragArea], complete: true }),
            getAreaRoutes: async (id) => {
              calls.push(`web:${id}`);
              return {
                candidates: [climb("99", "Shared Route")],
                complete: true,
                searchArea: {
                  externalId: id,
                  name: theCragArea.name,
                  scope: "area",
                  coordinates: null,
                },
                childAreas: { areas: [], complete: true },
              };
            },
          }),
        },
        {
          adapterId: "thecrag-api",
          ...adapter({
            searchAreas: async () => ({ areas: [theCragArea], complete: true }),
            getAreaRoutes: async (id) => {
              calls.push(`api:${id}`);
              throw new Error("facet routes failed");
            },
          }),
        },
      ],
    });
    const areas = await catalogue.searchAreas("Test Area");
    expect(areas.areas).toHaveLength(1);
    expect(areas.areas[0]?.sources.map((source) => source.adapterId)).toEqual([
      "thecrag-web",
      "thecrag-api",
    ]);
    const routes = await catalogue.getAreaRoutes(required(areas.areas[0]));
    expect(calls).toEqual(["web:42", "api:42"]);
    expect(routes.climbs).toHaveLength(1);
    expect(routes.climbs[0]?.climb.providerId).toBe("thecrag");
    expect(routes.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ adapterId: "thecrag-api", status: "failed" }),
      ]),
    );
  });
});
