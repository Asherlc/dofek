import { describe, expect, it } from "vitest";
import type { CatalogueCandidate, CatalogueSeed } from "./contracts.ts";
import { ClimbingCatalogueSearch } from "./search.ts";

const seed: CatalogueSeed = {
  providerId: "thecrag",
  externalId: "42",
  sourceUrl: "https://www.thecrag.com/route/42",
  name: "Recorded name",
  kind: "route",
  setting: "outdoor",
  locations: [],
};

describe("adapter identity", () => {
  const theCragArea = {
    externalId: "42",
    name: "Test Area",
    scope: "area" as const,
    coordinates: null,
    url: "https://www.thecrag.com/en/climbing/world/area/42",
    ancestors: ["World"],
  };
  const theCragClimb = (externalId: string, name: string): CatalogueCandidate => ({
    providerId: "thecrag",
    externalId,
    url: `https://www.thecrag.com/route/${externalId}`,
    name,
    kind: "route",
    setting: "outdoor",
    locations: [],
    grade: "6a",
    angle: null,
    tags: [],
  });
  const search = async () => ({ complete: true, candidates: [] });

  it("registers both theCrag adapters and still rejects duplicate adapter IDs", () => {
    const web = {
      adapterId: "thecrag-web",
      providerId: "thecrag" as const,
      search,
    };
    const api = {
      adapterId: "thecrag-api",
      providerId: "thecrag" as const,
      search,
    };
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
    const webClimb = theCragClimb("42", "Web Route");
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
    const web = {
      adapterId: "thecrag-web",
      providerId: "thecrag" as const,
      search: async (input: CatalogueSeed) => {
        nativeSeeds.push(`web:${input.externalId}`);
        return { candidates: [theCragClimb("42", "Native Route")], complete: true };
      },
      getAreaRoutes: async (areaId: string) => ({
        candidates: [theCragClimb("99", "Web Child")],
        complete: false,
        searchArea: {
          externalId: areaId,
          name: "Test Area",
          scope: "area" as const,
          coordinates: null,
        },
      }),
    };
    const api = {
      adapterId: "thecrag-api",
      providerId: "thecrag" as const,
      search: async (input: CatalogueSeed) => {
        nativeSeeds.push(`api:${input.externalId}`);
        return { candidates: [theCragClimb("42", "Native Route")], complete: true };
      },
      getAreaRoutes: async (areaId: string) => ({
        candidates: [theCragClimb("100", "API Child")],
        complete: false,
        searchArea: {
          externalId: areaId,
          name: "Test Area",
          scope: "area" as const,
          coordinates: null,
        },
      }),
    };
    const catalogue = new ClimbingCatalogueSearch([web, api]);
    const sources = await catalogue.search(seed);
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

  it("keeps single-provider area route calls working", async () => {
    const catalogue = new ClimbingCatalogueSearch([
      {
        adapterId: "thecrag-web",
        providerId: "thecrag",
        search,
        getAreaRoutes: async (areaId) => ({
          candidates: [theCragClimb("99", "Web Child")],
          complete: false,
          searchArea: {
            externalId: areaId,
            name: "Test Area",
            scope: "area",
            coordinates: null,
          },
        }),
      },
    ]);
    expect(await catalogue.getAreaRoutes("thecrag", "42")).toMatchObject({
      adapterId: "thecrag-web",
      providerId: "thecrag",
      status: "ok",
      candidates: [{ externalId: "99" }],
    });
  });
});
