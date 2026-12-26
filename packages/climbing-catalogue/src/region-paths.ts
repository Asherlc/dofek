import enCountries from "i18n-iso-countries/langs/en.json" with { type: "json" };
import type { GpsCoordinates } from "./geometry.ts";
import { normalizeCatalogueName } from "./matching.ts";
import { isUsStateName } from "./us-states.ts";

export type Placement = "inside" | "unlocated" | "outside";

/** The fields region resolution reads; keeps this module independent of catalogue.ts. */
export type RegionArea = {
  sources: readonly {
    area: {
      name: string;
      ancestors: readonly string[];
      coordinates?: GpsCoordinates | null;
      childAreasCount?: number;
    };
    attribution: { providerId: string };
  }[];
};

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
export function canonicalCountryKey(name: string): string | null {
  return countryAliases.get(normalizeCatalogueName(name)) ?? null;
}

/** Whether the query names a US state or a country (Georgia is both). */
export function isStateOrCountryQuery(query: string): boolean {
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

export type KnownPath = { path: string[]; rooted: boolean };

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

export function knownPaths(area: RegionArea): KnownPath[] {
  return area.sources.filter(isKnownSource).map((source) => {
    const path = canonicalPath(source);
    return { path, rooted: isRootedSource(source, path) };
  });
}

/** Whether the normalized query appears in the name as contiguous whole words. */
export function containsWords(name: string, query: string): boolean {
  return ` ${normalizeCatalogueName(name)} `.includes(` ${query} `);
}

function startsWithPath(path: string[], prefix: string[]): boolean {
  if (prefix.length > path.length) return false;
  return prefix.every((part, index) => path[index] === part);
}

/**
 * A territory filed under its sovereign (China > Hong Kong for region "Hong Kong"). Never a US state
 * under "usa": Georgia the country must keep conflicting with the state.
 */
function isFiledUnderSovereign(path: KnownPath, regionPath: KnownPath): boolean {
  const [pathCountry, second] = path.path;
  const regionCountry = regionPath.path[0];
  if (!pathCountry || !second || !regionCountry) return false;
  if (pathCountry === "usa" && isUsStateName(second)) return false;
  if (canonicalCountryKey(pathCountry) === null) return false;
  return second === regionCountry || canonicalCountryKey(second) === regionCountry;
}

function pathsConflict(path: KnownPath, regionPath: KnownPath): boolean {
  const pathCountry = path.path[0];
  const regionCountry = regionPath.path[0];
  if (!pathCountry || !regionCountry) return false;
  if (pathCountry !== regionCountry) {
    // A sovereign filing does not conflict; alone it is unlocated. An area merged from a territory
    // root and a sovereign filing therefore stays inside.
    if (isFiledUnderSovereign(path, regionPath)) return false;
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

function conflictsAllRegionPaths(path: KnownPath, regionPaths: readonly KnownPath[]): boolean {
  return (
    regionPaths.length > 0 && regionPaths.every((regionPath) => pathsConflict(path, regionPath))
  );
}

/**
 * The shared placement judgement: classify paths against the region's paths. One path that
 * places it elsewhere makes it outside, however vague the others are, unless another puts it
 * at or under the region. placeAreas requires a strictly longer path for "inside"; the public
 * predicate also accepts a path equal to the region path.
 */
export function classifyPaths(
  areaPaths: readonly KnownPath[],
  regionPaths: readonly KnownPath[],
  allowEqual: boolean,
): Placement {
  if (regionPaths.length === 0) return "unlocated";
  const contradicted = areaPaths.some((path) => conflictsAllRegionPaths(path, regionPaths));
  const inside = areaPaths.some((path) =>
    regionPaths.some(
      (regionPath) =>
        startsWithPath(path.path, regionPath.path) &&
        (allowEqual || path.path.length > regionPath.path.length),
    ),
  );
  if (inside && !contradicted) return "inside";
  if (!contradicted) return "unlocated";
  const supported = areaPaths.some((path) =>
    regionPaths.some(
      (regionPath) =>
        startsWithPath(path.path, regionPath.path) || isFiledUnderSovereign(path, regionPath),
    ),
  );
  return supported ? "unlocated" : "outside";
}
