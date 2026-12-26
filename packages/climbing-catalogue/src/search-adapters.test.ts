import { describe, expect, it } from "vitest";
import {
  area,
  climb,
  locationOrders,
  nativeSource,
  readCrag,
  seed,
} from "./fixtures/test-helpers.ts";
import { ClimbingCatalogueSearch } from "./search.ts";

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
