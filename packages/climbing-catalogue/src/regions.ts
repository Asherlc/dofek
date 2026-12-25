import { normalizeCatalogueName } from "./matching.ts";
import { isUsStateName } from "./us-states.ts";

/** The fields region resolution reads; keeps this module independent of catalogue.ts. */
type RegionArea = {
  sources: readonly {
    area: { name: string; ancestors: readonly string[] };
    attribution: { providerId: string };
  }[];
};

export type ClimbingCatalogueRegion<AreaType extends RegionArea = RegionArea> = {
  region: AreaType;
  areas: AreaType[];
  unlocatedAreas: AreaType[];
};

const continents = new Set([
  "africa",
  "asia",
  "europe",
  "north america",
  "south america",
  "oceania",
]);

const countryNames = new Set<string>(["usa", "united states of america"]);
const displayNames = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
for (let first = 65; first <= 90; first += 1) {
  for (let second = 65; second <= 90; second += 1) {
    const code = String.fromCharCode(first) + String.fromCharCode(second);
    const name = displayNames.of(code);
    if (name) countryNames.add(normalizeCatalogueName(name));
  }
}

function isKnownSource(source: RegionArea["sources"][number]): boolean {
  if (source.area.ancestors.length > 0) return true;
  if (source.attribution.providerId === "mountain-project") return true;
  // No ancestry: only trust the name when it is itself a country root (e.g. OB "France" []).
  // Limited to openbeta: other no-ancestor sources (e.g. theCrag) stay unlocated.
  if (source.attribution.providerId === "openbeta") {
    return countryNames.has(normalizeCatalogueName(source.area.name));
  }
  return false;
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

type KnownPath = { path: string[]; rooted: boolean };

function isRootedSource(source: RegionArea["sources"][number], path: string[]): boolean {
  const provider = source.attribution.providerId;
  // MP/OB/8a breadcrumbs are rooted at a country (or a US state, canonicalized to "usa").
  if (provider === "mountain-project" || provider === "openbeta" || provider === "eight-a") {
    return true;
  }
  const first = path[0];
  if (!first) return false;
  // KAYA (and other providers) may return only a few parent levels, so a non-country
  // first segment (e.g. "Berkeley") is not evidence of a country root. Country-name
  // segments are rooted unless the name is also a US state (ambiguous with US-state paths).
  return first === "usa" || (countryNames.has(first) && !isUsStateName(first));
}

function knownPaths(area: RegionArea): KnownPath[] {
  return area.sources.filter(isKnownSource).map((source) => {
    const path = canonicalPath(source);
    return { path, rooted: isRootedSource(source, path) };
  });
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
  for (const { path } of knownPaths(area)) {
    if (path.length === 1 && path[0] && countryNames.has(path[0])) return path;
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

function startsWithPath(path: string[], prefix: string[]): boolean {
  if (prefix.length > path.length) return false;
  return prefix.every((part, index) => path[index] === part);
}

function pathsConflict(path: KnownPath, regionPath: KnownPath): boolean {
  const pathCountry = path.path[0];
  const regionCountry = regionPath.path[0];
  if (!pathCountry || !regionCountry) return false;
  if (pathCountry !== regionCountry) return path.rooted && regionPath.rooted;
  const pathState = path.path[1];
  const regionState = regionPath.path[1];
  return (
    pathCountry === "usa" &&
    !!pathState &&
    !!regionState &&
    pathState !== regionState &&
    isUsStateName(pathState) &&
    isUsStateName(regionState)
  );
}

function sharesSource(left: RegionArea, right: RegionArea): boolean {
  const rightSources = new Set(right.sources);
  return left.sources.some((source) => rightSources.has(source));
}

function conflictsAllRegionPaths(path: KnownPath, regionPaths: readonly KnownPath[]): boolean {
  return (
    regionPaths.length > 0 && regionPaths.every((regionPath) => pathsConflict(path, regionPath))
  );
}

function isOutside(areaPaths: readonly KnownPath[], regionPaths: readonly KnownPath[]): boolean {
  return (
    areaPaths.length > 0 &&
    regionPaths.length > 0 &&
    areaPaths.every((path) => conflictsAllRegionPaths(path, regionPaths))
  );
}

function placeAreas<AreaType extends RegionArea>(
  region: AreaType,
  areas: readonly AreaType[],
): ClimbingCatalogueRegion<AreaType> {
  const regionPaths = knownPaths(region);
  const inside: AreaType[] = [];
  const unlocatedAreas: AreaType[] = [];
  for (const area of areas) {
    if (area === region || sharesSource(area, region)) continue;
    const areaPaths = knownPaths(area);
    const outside = isOutside(areaPaths, regionPaths);
    const insideRegion = areaPaths.some((path) =>
      regionPaths.some(
        (regionPath) =>
          startsWithPath(path.path, regionPath.path) && path.path.length > regionPath.path.length,
      ),
    );
    const hasPathConflictingEveryRegionPath = areaPaths.some((path) =>
      conflictsAllRegionPaths(path, regionPaths),
    );
    if (insideRegion && !hasPathConflictingEveryRegionPath) {
      inside.push(area);
    } else if (!outside) {
      unlocatedAreas.push(area);
    }
    // outside: dropped
  }
  return { region, areas: inside, unlocatedAreas };
}

/** Guides file one place under the same full path. A guide with two places there keeps them apart. */
function mergeSamePlaces<AreaType extends RegionArea>(areas: readonly AreaType[]): AreaType[] {
  const entries = areas.map((area) => {
    const paths = knownPaths(area).filter((path) => path.rooted);
    const distinct = new Set(paths.map(({ path }) => path.join("/")));
    // Sources that disagree about where an entry is give no path to merge it by.
    const [key] = distinct.size === 1 ? distinct : [];
    const providers = new Set(area.sources.map((source) => source.attribution.providerId));
    return { area, claims: key ? [...providers].map((provider) => `${provider} ${key}`) : [], key };
  });
  const claimed = new Set<string>();
  const repeated = new Set<string>();
  for (const claim of entries.flatMap((entry) => entry.claims))
    (claimed.has(claim) ? repeated : claimed).add(claim);
  const places = new Map<string | AreaType, AreaType>();
  for (const { area, claims, key } of entries) {
    const slot = !key || claims.some((claim) => repeated.has(claim)) ? area : key;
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
    return [...topLevel.values()].map((region) => placeAreas(region, mergedAreas));
  // No state or country has this name: offer every match, best-populated first.
  return mergedAreas
    .filter((area) => isNamed(area, query))
    .map((area) => placeAreas(area, mergedAreas))
    .sort(
      (left, right) =>
        right.areas.length - left.areas.length ||
        shortestKnownPathLength(left.region) - shortestKnownPathLength(right.region) ||
        Number(isExact(right.region, query)) - Number(isExact(left.region, query)),
    );
}
