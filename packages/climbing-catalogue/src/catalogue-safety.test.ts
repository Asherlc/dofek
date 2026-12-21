import { describe, expect, it, vi } from "vitest";
import { ClimbingCatalogue } from "./catalogue.ts";
import type { CatalogueCandidate, ClimbingCatalogueAdapter } from "./contracts.ts";
import { MountainProjectTicks } from "./ticks.ts";

const openBetaId = "00000000-0000-4000-8000-000000000021";
const mountainProjectId = "11";
const hosts = {
  openbeta: "https://openbeta.io",
  "mountain-project": "https://www.mountainproject.com",
} as const;

function candidate(
  providerId: "openbeta" | "mountain-project",
  externalId: string,
  references?: CatalogueCandidate["references"],
  overrides: Partial<CatalogueCandidate> = {},
): CatalogueCandidate {
  return {
    providerId,
    externalId,
    url: `${hosts[providerId]}/route/${externalId}`,
    name: "Test Route",
    kind: "route",
    setting: "outdoor",
    grade: "5.10a",
    angle: null,
    tags: [],
    locations: [],
    ...(references ? { references } : {}),
    ...overrides,
  };
}

function source(providerId: "openbeta" | "mountain-project", results: CatalogueCandidate[]) {
  const adapter: ClimbingCatalogueAdapter = {
    providerId,
    search: async () => ({ candidates: results, complete: true }),
  };
  return adapter;
}

const tick = { date: "2026-12-20", discipline: "lead" as const, outcome: "Attempt" as const };

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected a catalogue climb.");
  return value;
}

describe("catalogue tick reference safety", () => {
  it.each(["openbeta", "mountain-project"] as const)(
    "blocks an absent explicit target when reverse evidence conflicts (%s adapter first)",
    async (firstProvider) => {
      const primary = candidate("openbeta", openBetaId, [
        { providerId: "mountain-project", externalId: mountainProjectId },
      ]);
      const reverse = candidate("mountain-project", "17", [
        { providerId: "openbeta", externalId: openBetaId },
      ]);
      const post = vi.fn(async () => "saved");
      const providers = {
        openbeta: source("openbeta", [primary]),
        "mountain-project": source("mountain-project", [reverse]),
      };
      const catalogue = new ClimbingCatalogue({
        adapters:
          firstProvider === "openbeta"
            ? [providers.openbeta, providers["mountain-project"]]
            : [providers["mountain-project"], providers.openbeta],
        logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
      });
      const result = await catalogue.searchClimbs(primary.name);
      const selected = result.climbs.find((item) => item.climb.providerId === "openbeta");
      await catalogue.postTick(required(selected), tick);
      expect(post).not.toHaveBeenCalled();
    },
  );

  it("blocks an explicitly referenced target returned but hidden by name and kind matching", async () => {
    const primary = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: mountainProjectId },
    ]);
    const conflictingTarget = candidate("mountain-project", mountainProjectId, undefined, {
      name: "Heliotrope Chimney",
      kind: "boulder",
    });
    const post = vi.fn(async () => "saved");
    const catalogue = new ClimbingCatalogue({
      adapters: [source("openbeta", [primary]), source("mountain-project", [conflictingTarget])],
      logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
    });
    const result = await catalogue.searchClimbs(primary.name);
    expect(result.climbs).toHaveLength(1);
    expect(result.climbs[0]?.sources.map((item) => item.climb.externalId)).toEqual([openBetaId]);
    expect(result.climbs[0]?.verifiedIds["mountain-project"]).toBeUndefined();
    await catalogue.postTick(required(result.climbs[0]), tick);
    expect(post).not.toHaveBeenCalled();
  });

  it("blocks a returned reference target when another returned provider ID points back", async () => {
    const primary = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: mountainProjectId },
    ]);
    const target = candidate("mountain-project", mountainProjectId);
    const reverse = candidate(
      "mountain-project",
      "17",
      [{ providerId: "openbeta", externalId: openBetaId }],
      { name: "Heliotrope Chimney" },
    );
    const post = vi.fn(async () => "saved");
    const catalogue = new ClimbingCatalogue({
      adapters: [source("openbeta", [primary]), source("mountain-project", [target, reverse])],
      logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
    });
    const result = await catalogue.searchClimbs(primary.name);
    const selected = result.climbs.find((item) => item.climb.providerId === "openbeta");
    expect(required(selected).verifiedIds["mountain-project"]).toBeUndefined();
    await catalogue.postTick(required(selected), tick);
    expect(post).not.toHaveBeenCalled();
  });

  it("blocks a returned target claimed by a filtered second climb", async () => {
    const primary = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: mountainProjectId },
    ]);
    const otherOpenBeta = candidate(
      "openbeta",
      "00000000-0000-4000-8000-000000000022",
      [{ providerId: "mountain-project", externalId: mountainProjectId }],
      { name: "Heliotrope Chimney" },
    );
    const target = candidate("mountain-project", mountainProjectId);
    const post = vi.fn(async () => "saved");
    const catalogue = new ClimbingCatalogue({
      adapters: [
        source("openbeta", [primary, otherOpenBeta]),
        source("mountain-project", [target]),
      ],
      logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
    });
    const result = await catalogue.searchClimbs(primary.name);
    const selected = result.climbs.find((item) => item.climb.providerId === "openbeta");
    expect(required(selected).verifiedIds["mountain-project"]).toBeUndefined();
    await catalogue.postTick(required(selected), tick);
    expect(post).not.toHaveBeenCalled();
  });

  it("blocks duplicate native rows that declare different returned destinations", async () => {
    const primary = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: mountainProjectId },
    ]);
    const duplicate = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: "12" },
    ]);
    const target = candidate("mountain-project", mountainProjectId);
    const otherTarget = candidate("mountain-project", "12");
    const post = vi.fn(async () => "saved");
    const catalogue = new ClimbingCatalogue({
      adapters: [
        source("openbeta", [primary, duplicate]),
        source("mountain-project", [target, otherTarget]),
      ],
      logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
    });
    const result = await catalogue.searchClimbs(primary.name);
    const selected = result.climbs.find((item) => item.climb.providerId === "openbeta");
    expect(required(selected).verifiedIds["mountain-project"]).toBeUndefined();
    await catalogue.postTick(required(selected), tick);
    expect(post).not.toHaveBeenCalled();
  });

  it("keeps a unique absent reference eligible and marks no-session Mountain Project manual", async () => {
    const primary = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: mountainProjectId },
    ]);
    const catalogue = new ClimbingCatalogue({
      adapters: [source("openbeta", [primary])],
      logbooks: [new MountainProjectTicks()],
    });
    const result = await catalogue.searchClimbs(primary.name);
    const selected = required(result.climbs[0]);
    expect(selected.verifiedIds["mountain-project"]).toBe(mountainProjectId);
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    try {
      await expect(catalogue.postTick(selected, tick)).resolves.toMatchObject({
        complete: false,
        outcomes: [{ providerId: "mountain-project", status: "skipped" }],
      });
      expect(request).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("posts once to a unique absent explicit destination", async () => {
    const primary = candidate("openbeta", openBetaId, [
      { providerId: "mountain-project", externalId: mountainProjectId },
    ]);
    const post = vi.fn(async () => "saved");
    const catalogue = new ClimbingCatalogue({
      adapters: [source("openbeta", [primary])],
      logbooks: [{ providerId: "mountain-project", routeUrl: () => null, post }],
    });
    const result = await catalogue.searchClimbs(primary.name);
    await expect(catalogue.postTick(required(result.climbs[0]), tick)).resolves.toMatchObject({
      complete: true,
      outcomes: [{ status: "posted", savedId: "saved" }],
    });
    expect(post).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith({
      climbId: mountainProjectId,
      name: primary.name,
      ...tick,
    });
  });
});
