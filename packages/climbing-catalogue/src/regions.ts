import { normalizeCatalogueName } from "./matching.ts";
import { isUsStateName } from "./us-states.ts";

/** The fields region resolution reads; keeps this module independent of catalogue.ts. */
type RegionArea = {
  sources: readonly {
    area: { name: string; ancestors: readonly string[] };
    attribution: { providerId: string };
  }[];
};

export type ClimbingCatalogueRegion<T extends RegionArea = RegionArea> = {
  region: T;
  areas: T[];
  unlocatedAreas: T[];
};

const continents = new Set([
  "africa",
  "asia",
  "europe",
  "north america",
  "south america",
  "oceania",
]);

function isKnownSource(source: RegionArea["sources"][number]): boolean {
  if (source.area.ancestors.length > 0) return true;
  return (
    source.attribution.providerId === "mountain-project" ||
    source.attribution.providerId === "openbeta"
  );
}

function canonicalPath(source: RegionArea["sources"][number]): string[] {
  let path = [...source.area.ancestors, source.area.name].map(normalizeCatalogueName);

  if (source.attribution.providerId === "mountain-project") {
    if (path[0] === "international" && path.length > 1) {
      // MP uses "International" as a synthetic root; drop it so paths start at a real place.
      path = path.slice(1);
      if (path.length > 1 && continents.has(path[0] ?? "")) path = path.slice(1);
    } else if (path[0] && isUsStateName(path[0])) {
      // MP breadcrumbs start at the US state (https://www.mountainproject.com/area/105708959).
      path = ["usa", ...path];
    }
  }

  if (path[0] === "usa" || path[0] === "united states" || path[0] === "united states of america") {
    path = ["usa", ...path.slice(1)];
  }
  return path;
}

function knownPaths(area: RegionArea): string[][] {
  return area.sources.filter(isKnownSource).map(canonicalPath);
}

function isExact(area: RegionArea, query: string): boolean {
  return area.sources.some((source) => normalizeCatalogueName(source.area.name) === query);
}

function isNamed(area: RegionArea, query: string): boolean {
  return area.sources.some((source) => {
    const name = normalizeCatalogueName(source.area.name);
    // Whole-word containment: query appears as contiguous whole words in the name.
    return ` ${name} `.includes(` ${query} `);
  });
}

function topLevelPath(area: RegionArea, query: string): string[] | null {
  if (!isExact(area, query)) return null;
  for (const path of knownPaths(area)) {
    if (path.length === 1) return path;
    const country = path[0];
    const state = path[1];
    if (path.length === 2 && country === "usa" && state && isUsStateName(state)) return path;
  }
  return null;
}

function shortestKnownPathLength(area: RegionArea): number {
  const lengths = knownPaths(area).map((path) => path.length);
  return lengths.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...lengths);
}

function startsWithPath(path: string[], prefix: string[]): boolean {
  if (prefix.length > path.length) return false;
  return prefix.every((part, index) => path[index] === part);
}

function isInside(area: RegionArea, region: RegionArea): boolean {
  const regionPaths = knownPaths(region);
  return knownPaths(area).some((path) =>
    regionPaths.some(
      (regionPath) => startsWithPath(path, regionPath) && path.length > regionPath.length,
    ),
  );
}

function pathsConflict(path: string[], regionPath: string[]): boolean {
  const pathCountry = path[0];
  const regionCountry = regionPath[0];
  if (!pathCountry || !regionCountry) return false;
  if (pathCountry !== regionCountry) return true;
  const pathState = path[1];
  const regionState = regionPath[1];
  return (
    pathCountry === "usa" &&
    !!pathState &&
    !!regionState &&
    pathState !== regionState &&
    isUsStateName(pathState) &&
    isUsStateName(regionState)
  );
}

function isOutside(area: RegionArea, region: RegionArea): boolean {
  const areaPaths = knownPaths(area);
  const regionPaths = knownPaths(region);
  if (areaPaths.length === 0 || regionPaths.length === 0) return false;
  return areaPaths.every((path) =>
    regionPaths.every((regionPath) => pathsConflict(path, regionPath)),
  );
}

function sharesSource(left: RegionArea, right: RegionArea): boolean {
  const rightSources = new Set(right.sources);
  return left.sources.some((source) => rightSources.has(source));
}

function placeAreas<T extends RegionArea>(
  region: T,
  areas: readonly T[],
): ClimbingCatalogueRegion<T> {
  const inside: T[] = [];
  const unlocatedAreas: T[] = [];
  for (const area of areas) {
    if (area === region || sharesSource(area, region)) continue;
    if (isInside(area, region)) {
      inside.push(area);
    } else if (!isOutside(area, region)) {
      unlocatedAreas.push(area);
    }
    // outside: dropped
  }
  return { region, areas: inside, unlocatedAreas };
}

export function findCatalogueRegions<T extends RegionArea>(
  areas: readonly T[],
  name: string,
): ClimbingCatalogueRegion<T>[] {
  const query = normalizeCatalogueName(name);
  // Providers file one country under different parents; those rows are one region.
  const topLevel = new Map<string, T>();
  for (const area of areas) {
    const key = topLevelPath(area, query)?.join("/");
    if (!key) continue;
    const found = topLevel.get(key);
    topLevel.set(key, found ? { ...found, sources: [...found.sources, ...area.sources] } : area);
  }
  if (topLevel.size > 0) return [...topLevel.values()].map((region) => placeAreas(region, areas));
  // No state or country has this name: offer every match, best-populated first.
  return areas
    .filter((area) => isNamed(area, query))
    .map((area) => placeAreas(area, areas))
    .sort(
      (left, right) =>
        right.areas.length - left.areas.length ||
        shortestKnownPathLength(left.region) - shortestKnownPathLength(right.region) ||
        Number(isExact(right.region, query)) - Number(isExact(left.region, query)),
    );
}
