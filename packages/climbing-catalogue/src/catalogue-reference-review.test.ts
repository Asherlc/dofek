import { describe, expect, it, vi } from "vitest";
import { ClimbingCatalogue } from "./catalogue.ts";
import type {
  CatalogueCandidate,
  CatalogueProviderId,
  ClimbingCatalogueAdapter,
} from "./contracts.ts";
import type { ClimbTick } from "./ticks.ts";

const hosts: Record<CatalogueProviderId, string> = {
  kaya: "https://kaya-app.kayaclimb.com",
  "mountain-project": "https://www.mountainproject.com",
  thecrag: "https://www.thecrag.com",
  openbeta: "https://openbeta.io",
  "eight-a": "https://www.8a.nu",
};

function candidate(
  providerId: CatalogueProviderId,
  externalId: string,
  overrides: Partial<CatalogueCandidate> = {},
): CatalogueCandidate {
  return {
    providerId,
    externalId,
    url: `${hosts[providerId]}/route/${externalId}`,
    name: "Route",
    kind: "route",
    setting: "outdoor",
    locations: [],
    grade: "5.10a",
    angle: null,
    tags: [],
    ...overrides,
  };
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected test result item.");
  return value;
}

async function followArea(
  routes: readonly { providerId: CatalogueProviderId; candidates: CatalogueCandidate[] }[],
) {
  const adapters = routes.map(
    ({ providerId, candidates }): ClimbingCatalogueAdapter => ({
      providerId,
      search: async () => ({ candidates: [], complete: true }),
      searchAreas: async () => ({
        areas: [
          {
            externalId: providerId === "openbeta" ? "area-ob" : "area-mp",
            name: "Shared Wall",
            scope: "area",
            coordinates: { latitude: 37, longitude: -122 },
            url: `${hosts[providerId]}/area/1`,
            ancestors: ["Park"],
          },
        ],
        complete: true,
      }),
      getAreaRoutes: async (areaId) => ({
        candidates,
        complete: true,
        searchArea: { externalId: areaId, name: "Shared Wall", scope: "area", coordinates: null },
        childAreas: { areas: [], complete: true },
      }),
    }),
  );
  const post = vi.fn(async (_tick: ClimbTick) => "saved");
  const catalogue = new ClimbingCatalogue({
    adapters,
    logbooks: [
      {
        providerId: "mountain-project",
        routeUrl: (externalId) => `https://www.mountainproject.com/route/${externalId}`,
        post,
      },
    ],
  });
  const areas = await catalogue.searchAreas("Shared Wall");
  const routesResult = await catalogue.getAreaRoutes(required(areas.areas[0]));
  const selected = required(
    routesResult.climbs.find((item) =>
      item.sources.some((source) => source.climb.providerId === "openbeta"),
    ),
  );
  expect(selected.climb).toMatchObject({ providerId: "openbeta", externalId: "A" });
  const tick = await catalogue.postTick(selected, {
    date: "2026-12-21",
    discipline: "lead",
    outcome: "Redpoint",
  });
  return { post, tick };
}

describe("catalogue reference observations", () => {
  it.each([
    ["route then boulder", ["route", "boulder"]],
    ["boulder then route", ["boulder", "route"]],
  ] as const)("blocks a conflicting duplicate native target with %s", async (_order, kinds) => {
    const mountainProjectRows = kinds.map((kind) => candidate("mountain-project", "11", { kind }));
    const openBeta = candidate("openbeta", "A", {
      references: [{ providerId: "mountain-project", externalId: "11" }],
    });
    const { post, tick } = await followArea([
      { providerId: "openbeta", candidates: [openBeta] },
      { providerId: "mountain-project", candidates: mountainProjectRows },
    ]);
    expect(post).not.toHaveBeenCalled();
    expect(tick.outcomes).toMatchObject([{ providerId: "mountain-project", status: "missing" }]);
  });

  it("allows one write for identical repeated source rows and links to an absent target", async () => {
    const openBeta = candidate("openbeta", "A", {
      references: [
        { providerId: "mountain-project", externalId: "11" },
        { providerId: "mountain-project", externalId: "11" },
      ],
    });
    const { post, tick } = await followArea([
      { providerId: "mountain-project", candidates: [] },
      { providerId: "openbeta", candidates: [openBeta, { ...openBeta }] },
    ]);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[0].climbId).toBe("11");
    expect(tick.complete).toBe(true);
  });

  it("allows one write when identical duplicate route IDs are returned", async () => {
    const mountainProject = candidate("mountain-project", "11");
    const openBeta = candidate("openbeta", "A", {
      references: [
        { providerId: "mountain-project", externalId: "11" },
        { providerId: "mountain-project", externalId: "11" },
      ],
    });
    const { post, tick } = await followArea([
      { providerId: "openbeta", candidates: [openBeta, { ...openBeta }] },
      { providerId: "mountain-project", candidates: [mountainProject, { ...mountainProject }] },
    ]);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[0].climbId).toBe("11");
    expect(tick.complete).toBe(true);
  });

  it("blocks duplicate source rows that declare different IDs for one provider", async () => {
    const first = candidate("openbeta", "A", {
      references: [{ providerId: "mountain-project", externalId: "11" }],
    });
    const second = candidate("openbeta", "A", {
      references: [{ providerId: "mountain-project", externalId: "12" }],
    });
    const { post, tick } = await followArea([
      { providerId: "mountain-project", candidates: [] },
      { providerId: "openbeta", candidates: [first, second] },
    ]);
    expect(post).not.toHaveBeenCalled();
    expect(tick.outcomes).toMatchObject([{ providerId: "mountain-project", status: "missing" }]);
  });
});
