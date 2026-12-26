import type { GpsCoordinates } from "./geometry.ts";
import { catalogueAreasAreNearby, normalizeCatalogueName } from "./matching.ts";
import {
  canonicalCountryKey,
  classifyPaths,
  containsWords,
  isStateOrCountryQuery,
  knownPaths,
  type RegionArea,
} from "./region-paths.ts";
import { isUsStateName } from "./us-states.ts";

export type ClimbingCatalogueRegion<AreaType extends RegionArea = RegionArea> = {
  region: AreaType;
  areas: AreaType[];
  unlocatedAreas: AreaType[];
  resolved: boolean;
};

function isExact(area: RegionArea, query: string): boolean {
  const queryCountry = canonicalCountryKey(query);
  return area.sources.some(
    ({ area: { name } }) =>
      normalizeCatalogueName(name) === query ||
      (queryCountry !== null && canonicalCountryKey(name) === queryCountry),
  );
}

function isNamed(area: RegionArea, query: string): boolean {
  return area.sources.some((source) => containsWords(source.area.name, query));
}

function topLevelPath(area: RegionArea, query: string): string[] | null {
  if (!isExact(area, query)) return null;
  for (const { path } of knownPaths(area)) {
    if (path.length === 1 && path[0] && canonicalCountryKey(path[0]) !== null) return path;
    const country = path[0];
    const state = path[1];
    if (path.length === 2 && country === "usa" && state && isUsStateName(state)) return path;
  }
  return null;
}

function shortestKnownPathLength(area: RegionArea): number {
  const lengths = knownPaths(area).map(({ path }) => path.length);
  return lengths.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...lengths);
}

function sharesSource(left: RegionArea, right: RegionArea): boolean {
  const rightSources = new Set(right.sources);
  return left.sources.some((source) => rightSources.has(source));
}

function placeAreas<AreaType extends RegionArea>(
  region: AreaType,
  areas: readonly AreaType[],
  resolved: boolean,
): ClimbingCatalogueRegion<AreaType> {
  const regionPaths = knownPaths(region);
  const inside: AreaType[] = [];
  const unlocatedAreas: AreaType[] = [];
  for (const area of areas) {
    if (area === region || sharesSource(area, region)) continue;
    const placement = classifyPaths(knownPaths(area), regionPaths, false);
    if (placement === "inside") inside.push(area);
    else if (placement === "unlocated") unlocatedAreas.push(area);
    // outside: dropped
  }
  return { region, areas: inside, unlocatedAreas, resolved };
}

/** Guides file one place under the same full path. A guide with two places there keeps them apart. */
function mergeSamePlaces<AreaType extends RegionArea>(areas: readonly AreaType[]): AreaType[] {
  const entries = areas.map((area) => {
    const paths = knownPaths(area).filter((path) => path.rooted);
    const distinct = new Set(paths.map(({ path }) => path.join("/")));
    // Sources that disagree about where an entry is give no path to merge it by.
    const [key] = distinct.size === 1 ? distinct : [];
    const providers = new Set(area.sources.map((source) => source.attribution.providerId));
    return {
      area,
      depth: paths[0]?.path.length ?? 0,
      claims: key ? [...providers].map((provider) => `${provider} ${key}`) : [],
      key,
    };
  });
  const claimed = new Set<string>();
  const repeated = new Set<string>();
  for (const claim of entries.flatMap((entry) => entry.claims))
    (claimed.has(claim) ? repeated : claimed).add(claim);
  // A missing pin cannot bridge two incompatible observations. Require local
  // agreement at leaf crags or below only a state/country. A deeper regional
  // path can have different representative points (e.g. Yosemite Valley).
  const pins = new Map<
    string,
    {
      coordinates: GpsCoordinates;
      leaf: boolean;
    }[]
  >();
  const disputed = new Set<string>();
  for (const { area, key, depth } of entries) {
    if (!key) continue;
    const seen = pins.get(key) ?? [];
    for (const { area: source } of area.sources) {
      if (!source.coordinates) continue;
      const pin = { coordinates: source.coordinates, leaf: source.childAreasCount === 0 };
      if (
        seen.some(
          (other) =>
            !catalogueAreasAreNearby(
              pin,
              other,
              pin.leaf || other.leaf || depth <= 3 ? undefined : 2000,
            ),
        )
      )
        disputed.add(key);
      seen.push(pin);
    }
    pins.set(key, seen);
  }
  const places = new Map<string | AreaType, AreaType>();
  for (const { area, claims, key } of entries) {
    const slot =
      !key || disputed.has(key) || claims.some((claim) => repeated.has(claim)) ? area : key;
    const found = places.get(slot);
    places.set(slot, found ? { ...found, sources: [...found.sources, ...area.sources] } : area);
  }
  return [...places.values()];
}

export function findCatalogueRegions<AreaType extends RegionArea>(
  areas: readonly AreaType[],
  name: string,
): ClimbingCatalogueRegion<AreaType>[] {
  const query = normalizeCatalogueName(name);
  const mergedAreas = mergeSamePlaces(areas);
  // Providers file one country under different parents; those rows are one region.
  const topLevel = new Map<string, AreaType>();
  for (const area of mergedAreas) {
    const key = topLevelPath(area, query)?.join("/");
    if (!key) continue;
    const found = topLevel.get(key);
    topLevel.set(key, found ? { ...found, sources: [...found.sources, ...area.sources] } : area);
  }
  if (topLevel.size > 0)
    return [...topLevel.values()].map((region) => placeAreas(region, mergedAreas, true));
  // No state or country has this name: offer every match, best-populated first.
  const matches = mergedAreas.filter((area) => isNamed(area, query));
  const resolved = !isStateOrCountryQuery(query) && matches.length === 1;
  return matches
    .map((area) => placeAreas(area, mergedAreas, resolved))
    .sort(
      (left, right) =>
        right.areas.length - left.areas.length ||
        shortestKnownPathLength(left.region) - shortestKnownPathLength(right.region) ||
        Number(isExact(right.region, query)) - Number(isExact(left.region, query)),
    );
}
