import { normalizeCatalogueName } from "./matching.ts";
import {
  canonicalCountryKey,
  classifyPaths,
  containsWords,
  isStateOrCountryQuery,
  type KnownPath,
  knownPaths,
  type Placement,
  type RegionArea,
} from "./region-paths.ts";
import { isUsStateName } from "./us-states.ts";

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

export type CatalogueRegionPlacement = Placement;

/**
 * A lone area label need not be a root: Mountain Project climbs cached from 0.1.12 and earlier kept
 * the leaf breadcrumb, and OpenBeta climbs without path tokens carry only their parent's name.
 */
function isLeafOnlyClimb(source: RegionPlaceSource): boolean {
  return (
    "climb" in source &&
    ["mountain-project", "openbeta"].includes(source.attribution.providerId) &&
    source.climb.locations.filter((location) => location.scope === "area").length === 1
  );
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
  // A lone leaf still names the place, but says nothing about where it is.
  const withAncestry = place.sources.filter((source) => !isLeafOnlyClimb(source));
  const paths = knownPaths({ sources: placeSources({ sources: withAncestry }) });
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
