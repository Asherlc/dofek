import enCountries from "i18n-iso-countries/langs/en.json" with { type: "json" };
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
  resolved: boolean;
};

/** The structural shape catalogueRegionPlacement accepts: an area or a climb with its sources. */
export type RegionPlace = {
  sources: readonly RegionPlaceSource[];
};

export type RegionPlaceSource =
  | {
      attribution: { providerId: string };
      area: { name: string; ancestors: readonly string[] };
    }
  | {
      attribution: { providerId: string };
      climb: { locations: readonly { name: string | null; scope: "climb" | "area" }[] };
    };

export type CatalogueRegionPlacement = "inside" | "unlocated" | "outside";

const continents = new Set([
  "africa",
  "asia",
  "europe",
  "north america",
  "south america",
  "oceania",
]);

/**
 * Country spellings differ per guide ("People's Republic of China" vs "China").
 * Map every alias to one canonical key: the normalized Intl long name, except
 * US => "usa". Aliases come from Intl.DisplayNames long and short styles plus
 * every name in i18n-iso-countries' en.json (string or string[])
 * (https://github.com/michaelwittig/node-i18n-iso-countries).
 */
function buildCountryAliases(): Map<string, string> {
  const longNames = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
  const shortNames = new Intl.DisplayNames(["en"], {
    type: "region",
    style: "short",
    fallback: "none",
  });
  const countries: Record<string, string | string[]> = enCountries.countries;
  const aliases = new Map<string, string>();
  const add = (alias: string, canonical: string) => {
    const key = normalizeCatalogueName(alias);
    if (key && !aliases.has(key)) aliases.set(key, canonical);
  };
  for (let first = 65; first <= 90; first += 1) {
    for (let second = 65; second <= 90; second += 1) {
      const code = String.fromCharCode(first) + String.fromCharCode(second);
      const longName = longNames.of(code);
      if (!longName) continue;
      const canonicalKey = code === "US" ? "usa" : normalizeCatalogueName(longName);
      add(longName, canonicalKey);
      const shortName = shortNames.of(code);
      if (shortName) add(shortName, canonicalKey);
      const jsonName = countries[code];
      if (typeof jsonName === "string") add(jsonName, canonicalKey);
      else if (Array.isArray(jsonName)) {
        for (const name of jsonName) if (typeof name === "string") add(name, canonicalKey);
      }
    }
  }
  add("United States", "usa");
  add("United States of America", "usa");
  // Both Congos list this name, so it names neither.
  aliases.delete("congo");
  return aliases;
}

const countryAliases = buildCountryAliases();

/** A canonical country key for a known country name, else null. */
function canonicalCountryKey(name: string): string | null {
  return countryAliases.get(normalizeCatalogueName(name)) ?? null;
}

/** Whether the query names a US state or a country (Georgia is both). */
function isStateOrCountryQuery(query: string): boolean {
  if (isUsStateName(query)) return true;
  return canonicalCountryKey(query) !== null;
}

function isKnownSource(source: RegionArea["sources"][number]): boolean {
  if (source.area.ancestors.length > 0) return true;
  if (source.attribution.providerId === "mountain-project") return true;
  // No ancestry: only trust the name when it is itself a country root (e.g. OB "France" []).
  // Limited to openbeta: other no-ancestor sources (e.g. theCrag) stay unlocated.
  if (source.attribution.providerId === "openbeta") {
    return canonicalCountryKey(source.area.name) !== null;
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

  // Canonicalize only path[0]: differing country spellings must not split or merge
  // deeper levels ("Georgia" the country vs "Georgia" the US state keeps its own key).
  if (path.length > 0 && path[0]) {
    const countryKey = canonicalCountryKey(path[0]);
    if (countryKey !== null) path[0] = countryKey;
  }
  return path;
}

type KnownPath = { path: string[]; rooted: boolean };

function isRootedSource(source: RegionArea["sources"][number], path: string[]): boolean {
  const provider = source.attribution.providerId;
  const first = path[0];
  if (!first) return false;
  // 8a.nu's placeholder country root is not evidence of a real place.
  if (first === "unknown") return false;
  // MP/OB/8a breadcrumbs are rooted at a country (or a US state, canonicalized to "usa").
  if (provider === "mountain-project" || provider === "openbeta" || provider === "eight-a") {
    return true;
  }
  // KAYA (and other providers) may return only a few parent levels, so a non-country
  // first segment (e.g. "Berkeley") is not evidence of a country root. Country-name
  // segments are rooted unless the name is also a US state (ambiguous with US-state paths).
  return first === "usa" || (countryAliases.has(first) && !isUsStateName(first));
}

function knownPaths(area: RegionArea): KnownPath[] {
  return area.sources.filter(isKnownSource).map((source) => {
    const path = canonicalPath(source);
    return { path, rooted: isRootedSource(source, path) };
  });
}

/** A place's sources in area shape: climb sources contribute their area-scoped location labels. */
function placeSources(place: RegionPlace): RegionArea["sources"][number][] {
  return place.sources.flatMap((source) => {
    if (!("climb" in source)) return [source];
    const labels = source.climb.locations.flatMap((location) =>
      location.scope === "area" && location.name !== null ? [location.name] : [],
    );
    const name = labels.pop();
    if (name === undefined) return [];
    return [{ attribution: source.attribution, area: { name, ancestors: labels } }];
  });
}

/** Whether the normalized query appears in the name as contiguous whole words. */
function containsWords(name: string, query: string): boolean {
  return ` ${normalizeCatalogueName(name)} `.includes(` ${query} `);
}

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
    if (path.length === 1 && path[0] && countryAliases.has(path[0])) return path;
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
  if (pathCountry !== regionCountry) {
    // A rooted path under another country whose second segment is the region country
    // (China > Hong Kong for region "Hong Kong") does not conflict; it is unlocated.
    // Not when the path is under "usa": the region name being also a US state
    // (Georgia) must keep US-state paths conflicting.
    // Deliberately also applies when an area is merged from a territory root
    // ("Hong Kong") and a sovereign-filed path ("China" > "Hong Kong"): the
    // sovereign path must not demote the merged place from inside to unlocated.
    const second = path.path[1];
    const secondCountryKey = second ? canonicalCountryKey(second) : null;
    if (
      second &&
      (second === regionCountry || secondCountryKey === regionCountry) &&
      pathCountry !== "usa" &&
      canonicalCountryKey(pathCountry) !== null
    )
      return false;
    return path.rooted && regionPath.rooted;
  }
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

/**
 * The shared placement judgement: classify paths against the region's paths.
 * placeAreas requires a strictly longer path for "inside"; the public predicate
 * also accepts a path equal to the region path.
 */
function classifyPaths(
  areaPaths: readonly KnownPath[],
  regionPaths: readonly KnownPath[],
  allowEqual: boolean,
): CatalogueRegionPlacement {
  if (regionPaths.length === 0) return "unlocated";
  const outside = isOutside(areaPaths, regionPaths);
  const insideRegion = areaPaths.some((path) =>
    regionPaths.some(
      (regionPath) =>
        startsWithPath(path.path, regionPath.path) &&
        (allowEqual
          ? path.path.length >= regionPath.path.length
          : path.path.length > regionPath.path.length),
    ),
  );
  const hasPathConflictingEveryRegionPath = areaPaths.some((path) =>
    conflictsAllRegionPaths(path, regionPaths),
  );
  if (insideRegion && !hasPathConflictingEveryRegionPath) return "inside";
  if (!outside) return "unlocated";
  return "outside";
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

/**
 * Classify a place (area or climb) relative to a region name, without provider requests.
 *
 * For a US state or country name, the region paths are ["usa", state] and/or
 * [countryKey], all rooted, and a path equal to the region path counts as inside.
 * For any other name, the place is inside when any label of any source contains the
 * name as whole words (the same rule searchRegions uses); otherwise outside when
 * every known path is rooted; otherwise unlocated.
 */
export function catalogueRegionPlacement(
  place: RegionPlace,
  regionName: string,
): CatalogueRegionPlacement {
  const query = normalizeCatalogueName(regionName);
  const sources = placeSources(place);
  const paths = knownPaths({ sources });
  if (isStateOrCountryQuery(query)) {
    const regionPaths: KnownPath[] = [];
    if (isUsStateName(query)) regionPaths.push({ path: ["usa", query], rooted: true });
    const countryKey = canonicalCountryKey(query);
    if (countryKey !== null) regionPaths.push({ path: [countryKey], rooted: true });
    return classifyPaths(paths, regionPaths, true);
  }
  // Any other name: every label counts, including ancestry too partial to be a known path.
  const inside = sources.some(({ area }) =>
    [...area.ancestors, area.name].some((label) => containsWords(label, query)),
  );
  if (inside) return "inside";
  if (paths.length === 0) return "unlocated";
  return paths.every(({ rooted }) => rooted) ? "outside" : "unlocated";
}

export function findCatalogueRegions<AreaType extends RegionArea>(
  areas: readonly AreaType[],
  name: string,
): ClimbingCatalogueRegion<AreaType>[] {
  const query = normalizeCatalogueName(name);
  // Providers file one country under different parents; those rows are one region.
  const topLevel = new Map<string, AreaType>();
  for (const area of areas) {
    const key = topLevelPath(area, query)?.join("/");
    if (!key) continue;
    const found = topLevel.get(key);
    topLevel.set(key, found ? { ...found, sources: [...found.sources, ...area.sources] } : area);
  }
  if (topLevel.size > 0)
    return [...topLevel.values()].map((region) => placeAreas(region, areas, true));
  // No state or country has this name: offer every match, best-populated first.
  const matches = areas.filter((area) => isNamed(area, query));
  const resolved = !isStateOrCountryQuery(query) && matches.length === 1;
  return matches
    .map((area) => placeAreas(area, areas, resolved))
    .sort(
      (left, right) =>
        right.areas.length - left.areas.length ||
        shortestKnownPathLength(left.region) - shortestKnownPathLength(right.region) ||
        Number(isExact(right.region, query)) - Number(isExact(left.region, query)),
    );
}
