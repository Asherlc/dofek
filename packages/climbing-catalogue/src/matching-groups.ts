import type { CatalogueLocation } from "./contracts.ts";
import type { GpsCoordinates } from "./geometry.ts";
export type ClimbIdentityDescription = {
  providerId: string;
  name: string | null;
  grade: string | null;
  kind: string | null;
  areaPath: readonly string[];
  coordinates: GpsCoordinates | null;
  extra?: readonly unknown[];
};

export type LocatedArea = {
  area: {
    id: string;
    providerId: string;
    name: string;
    coordinates: GpsCoordinates | null;
    childAreasCount?: number;
    parentExternalId?: string;
  };
  childNames?: ReadonlySet<string>;
  parents: readonly { name: string }[];
  owner: string;
  setting: "indoor" | "outdoor" | null;
  conflictingSettings: boolean;
  regionKind?: "us-state";
};

export function normalizeClimbIdentity(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLocaleLowerCase();
}

export function climbIdentityKey(description: ClimbIdentityDescription): string | null {
  if (!description.name?.trim() || !description.grade?.trim() || !description.areaPath.length)
    return null;
  const areaNames = description.areaPath.map(normalizeClimbIdentity);
  if (areaNames.some((name) => !name)) return null;
  return JSON.stringify([
    description.kind,
    normalizeClimbIdentity(description.grade),
    normalizeClimbIdentity(description.name),
    areaNames,
    description.extra ?? null,
  ]);
}

export function groupClimbs<T>(
  items: readonly T[],
  describe: (item: T) => ClimbIdentityDescription | ClimbIdentityDescription[],
): T[][] {
  const occurrences = new Map<
    string,
    { items: T[]; providers: Set<string>; coordinates: GpsCoordinates[] }[]
  >();
  const groups: T[][] = [];
  for (const item of items) {
    const description = describe(item);
    const observations = Array.isArray(description) ? description : [description];
    const first = observations[0];
    const key = first && climbIdentityKey(first);
    const pins = observations.flatMap(({ coordinates }) => (coordinates ? [coordinates] : []));
    const nearby = (left: GpsCoordinates, right: GpsCoordinates) =>
      catalogueAreasAreNearby({ coordinates: left }, { coordinates: right });
    if (
      !first ||
      !key ||
      observations.some((other) => climbIdentityKey(other) !== key) ||
      pins.some((pin, index) => pins.slice(index + 1).some((other) => !nearby(pin, other)))
    ) {
      groups.push([item]);
      continue;
    }
    const buckets = occurrences.get(key) ?? [];
    const bucket = buckets.find(
      (candidate) =>
        !candidate.providers.has(first.providerId) &&
        pins.every((pin) => candidate.coordinates.every((other) => nearby(pin, other))),
    );
    if (bucket) {
      bucket.items.push(item);
      bucket.providers.add(first.providerId);
      bucket.coordinates.push(...pins);
    } else {
      const created = {
        items: [item],
        providers: new Set([first.providerId]),
        coordinates: pins,
      };
      buckets.push(created);
      occurrences.set(key, buckets);
      groups.push(created.items);
    }
  }
  return groups;
}

const facilityWords = new Set([
  "the",
  "and",
  "climbing",
  "climb",
  "boulder",
  "bouldering",
  "gym",
  "gymnasium",
  "rock",
  "fitness",
  "center",
  "centre",
  "club",
]);

function gymNamesAgree(firstName: string, secondName: string): boolean {
  const tokens = (name: string) =>
    new Set(
      normalizeCatalogueName(name)
        .split(" ")
        .filter((word) => word && !facilityWords.has(word)),
    );
  const leftTokens = tokens(firstName);
  const rightTokens = tokens(secondName);
  const shared = [...leftTokens].filter((word) => rightTokens.has(word)).length;
  return (
    shared > 0 &&
    ((shared === leftTokens.size && shared === rightTokens.size) ||
      (shared >= 2 && shared === Math.min(leftTokens.size, rightTokens.size)))
  );
}

function gymsAgree(firstArea: LocatedArea, secondArea: LocatedArea): boolean {
  if (
    firstArea.parents.length !== secondArea.parents.length ||
    firstArea.parents.some((parent, index) => {
      const otherParent = secondArea.parents[index];
      return !otherParent || !gymNamesAgree(parent.name, otherParent.name);
    })
  )
    return false;
  return (
    gymNamesAgree(firstArea.area.name, secondArea.area.name) &&
    catalogueAreasAreNearby(firstArea.area, secondArea.area, 200)
  );
}

function outdoorAreasAgree(
  firstArea: LocatedArea,
  secondArea: LocatedArea,
  context?: "search" | "nearby" | "children",
): boolean {
  const firstName = normalizeCatalogueName(firstArea.area.name);
  if (!firstName || firstName !== normalizeCatalogueName(secondArea.area.name)) return false;
  if (context === "search" && (firstArea.regionKind || secondArea.regionKind))
    return firstArea.regionKind === "us-state" && secondArea.regionKind === "us-state";
  const nearby = catalogueAreasAreNearby(firstArea.area, secondArea.area);
  if (firstArea.area.coordinates && secondArea.area.coordinates && !nearby) return false;
  const firstParents = firstArea.parents.map((parent) => normalizeCatalogueName(parent.name));
  const secondParents = secondArea.parents.map((parent) => normalizeCatalogueName(parent.name));
  if (
    firstParents.length === secondParents.length &&
    firstParents.every((name, index) => name !== "" && name === secondParents[index])
  )
    return true;
  const parent = firstParents.at(-1);
  if (
    (context === "children" || ((context === "search" || context === "nearby") && nearby)) &&
    parent &&
    parent === secondParents.at(-1)
  )
    return true;
  const sharedDepth = Math.min(firstParents.length, secondParents.length);
  if (sharedDepth < 2 && !(sharedDepth === 1 && nearby)) return false;
  const localParents = (parents: string[]) =>
    parents
      .slice(-sharedDepth)
      .map((name, index) => (index === sharedDepth - 1 ? name.replace(/ park$/u, "") : name));
  const otherParents = localParents(secondParents);
  return localParents(firstParents).every(
    (name, index) => name !== "" && name === otherParents[index],
  );
}

// Only compare alternate labels among direct children. Keep every directional word.
function regionalName(name: string): string {
  return normalizeCatalogueName(name)
    .replace(/^(north|south|east|west)ern (.+)$/u, "$2 $1")
    .replace(/ (north|south|east|west)side$/u, " $1");
}

function broadName(label: string): string {
  return label
    .replace(/^(?:les?|la|the) (?=\p{L}{5})/u, "")
    .replace(/^(\p{L}{5,})s (d[eu] |of )/u, "$1 $2");
}

type DirectionAxes = { ns: -1 | 0 | 1; ew: -1 | 0 | 1; ul: -1 | 0 | 1 };

function directionAxes(value: string): DirectionAxes {
  const tokens = value.split(" ");
  let ns: DirectionAxes["ns"] = 0;
  let ew: DirectionAxes["ew"] = 0;
  let ul: DirectionAxes["ul"] = 0;
  for (const word of tokens) {
    const token = word.replace(
      /^(north|south|east|west|northeast|northwest|southeast|southwest)ern$/u,
      "$1",
    );
    if (token === "north" || token === "northeast" || token === "northwest") ns ||= 1;
    if (token === "south" || token === "southeast" || token === "southwest") ns ||= -1;
    if (token === "east" || token === "northeast" || token === "southeast") ew ||= 1;
    if (token === "west" || token === "northwest" || token === "southwest") ew ||= -1;
    if (token === "upper") ul ||= 1;
    if (token === "lower") ul ||= -1;
  }
  return { ns, ew, ul };
}

function contradictoryDirections(left: DirectionAxes, right: DirectionAxes): boolean {
  return (
    (left.ns !== 0 && right.ns !== 0 && left.ns !== right.ns) ||
    (left.ew !== 0 && right.ew !== 0 && left.ew !== right.ew) ||
    (left.ul !== 0 && right.ul !== 0 && left.ul !== right.ul)
  );
}

const genericNameTokens = new Set([
  "area",
  "bloc",
  "block",
  "boulder",
  "central",
  "corridor",
  "crag",
  "east",
  "face",
  "gully",
  "lower",
  "main",
  "middle",
  "north",
  "northeast",
  "northwest",
  "problem",
  "route",
  "sector",
  "slab",
  "south",
  "southeast",
  "southwest",
  "the",
  "unknown",
  "unnamed",
  "unnumbered",
  "numbered",
  "upper",
  "wall",
  "west",
]);

export function isGenericRegionalLabel(name: string): boolean {
  const tokens = name.split(" ").filter(Boolean);
  if (tokens.length === 0) return true;
  return !tokens.some(
    (token) => !genericNameTokens.has(token) && !/^\d+$/u.test(token) && !/^[a-z]$/u.test(token),
  );
}

function isGenericChildNameEvidence(name: string): boolean {
  const tokens = name.split(" ").filter((token) => token !== "the");
  if (tokens.length === 0) return true;
  if (tokens.length > 1 && ["area", "boulder", "sector", "wall"].includes(tokens[0] ?? ""))
    return true;
  return isGenericRegionalLabel(tokens.join(" "));
}

function sharedChildren(left?: ReadonlySet<string>, right?: ReadonlySet<string>): number {
  if (!left || !right || Math.min(left.size, right.size) < 4) return 0;
  let common = 0;
  for (const name of left) {
    if (!name.includes(" ") || !right.has(name) || isGenericChildNameEvidence(name)) continue;
    common++;
  }
  return common >= 4 && common * 2 >= Math.min(left.size, right.size) ? common : 0;
}

// A guide can give all of a country's areas one default point. Also gather
// sibling names to recognize an already selected parent under two labels.
function childMatches(items: readonly LocatedArea[]) {
  const pins = new Map<string, Set<string>>();
  const siblings = new Map<string, Set<string>>();
  const facts = new Map(
    items.map((item) => {
      const { providerId, coordinates: point, name } = item.area;
      const parent = regionalName(item.parents.at(-1)?.name ?? "");
      const key = JSON.stringify([item.owner, providerId, parent]);
      const names = siblings.get(key) ?? new Set<string>();
      names.add(normalizeCatalogueName(name));
      siblings.set(key, names);
      const pin = JSON.stringify([key, point]);
      const atPoint = pins.get(pin) ?? new Set<string>();
      atPoint.add(normalizeCatalogueName(name));
      pins.set(pin, atPoint);
      const [base, suffix, more] = name.split(/,\s*/u);
      const label = regionalName(
        base && suffix && regionalName(suffix) === parent && more === undefined ? base : name,
      );
      return [
        item,
        {
          parent,
          names,
          atPoint,
          label,
          labelDirections: directionAxes(label),
          parentDirections: directionAxes(parent),
          genericLabel: isGenericRegionalLabel(label),
        },
      ] as const;
    }),
  );
  return (left: LocatedArea, right: LocatedArea) => {
    const first = facts.get(left);
    const second = facts.get(right);
    if (!first?.parent || !second?.parent || !first.label || !second.label) return false;
    if (first.genericLabel || second.genericLabel) return false;
    if (contradictoryDirections(first.labelDirections, second.labelDirections)) return false;

    const broad = Math.max(left.area.childAreasCount ?? 0, right.area.childAreasCount ?? 0) >= 2;
    const broadNameMatch = broad && broadName(first.label) === broadName(second.label);
    const overlap = sharedChildren(left.childNames, right.childNames);
    const hasOverlap = overlap > 0;
    if (first.label !== second.label && !hasOverlap && !broadNameMatch) return false;

    if (first.parent !== second.parent) {
      const parentDirectionConflict = contradictoryDirections(
        first.parentDirections,
        second.parentDirections,
      );
      const parentAlias = !parentDirectionConflict && sharedChildren(first.names, second.names) > 0;
      if (!parentAlias) return false;
    }

    if (
      !left.area.coordinates ||
      !right.area.coordinates ||
      catalogueAreasAreNearby(left.area, right.area)
    )
      return true;
    if (!hasOverlap && /(?:^| )(?:wall|boulder|crag|sector)(?: |$)/u.test(first.label))
      return false;
    if (first.atPoint.size >= 3 || second.atPoint.size >= 3) return true;
    const strongBroadMatch =
      broad &&
      overlap >= 8 &&
      overlap * 4 >= 3 * Math.max(left.childNames?.size ?? 0, right.childNames?.size ?? 0) &&
      normalizeCatalogueName(left.area.name) === normalizeCatalogueName(right.area.name) &&
      normalizeCatalogueName(left.parents.at(-1)?.name ?? "") ===
        normalizeCatalogueName(right.parents.at(-1)?.name ?? "");
    // Large areas have representative points, unlike individual walls.
    return (
      (broad || hasOverlap) &&
      catalogueAreasAreNearby(
        left.area,
        right.area,
        strongBroadMatch ? 150_000 : hasOverlap ? 50_000 : 25_000,
      )
    );
  };
}

// A guide may split climbs at one place across several IDs. A shared default
// pin or two different ancestor paths cannot establish that they are one place.
function displayPins(items: readonly LocatedArea[]) {
  const labels = new Map<string, Set<string>>();
  const pins = new Map<LocatedArea, { labels: Set<string>; key: string }>();
  for (const item of items) {
    const { coordinates, name, providerId, parentExternalId } = item.area;
    if (!coordinates) continue;
    const pin = JSON.stringify([
      item.owner,
      providerId,
      coordinates.latitude,
      coordinates.longitude,
    ]);
    const label = normalizeCatalogueName(name);
    const names = labels.get(pin) ?? new Set<string>();
    names.add(label);
    labels.set(pin, names);
    if (
      !parentExternalId ||
      !label ||
      item.setting === "indoor" ||
      item.regionKind ||
      isGenericRegionalLabel(label)
    )
      continue;
    const parents = item.parents.map((parent) => normalizeCatalogueName(parent.name));
    if (parents.length && parents.every(Boolean))
      pins.set(item, { labels: names, key: JSON.stringify([pin, parentExternalId, parents]) });
  }
  return (left: LocatedArea, right: LocatedArea) => {
    const pin = pins.get(left);
    return pin?.labels.size === 1 && pin.key === pins.get(right)?.key;
  };
}

function areasAgree(
  children: ReturnType<typeof childMatches> | undefined,
  sameListing: ReturnType<typeof displayPins> | undefined,
  firstArea: LocatedArea,
  secondArea: LocatedArea,
  context?: "search" | "nearby" | "children",
): boolean {
  if (
    firstArea.owner !== secondArea.owner ||
    firstArea.conflictingSettings ||
    secondArea.conflictingSettings
  )
    return false;
  if (firstArea.area.providerId === secondArea.area.providerId)
    return sameListing?.(firstArea, secondArea) ?? false;
  const firstIsIndoor = firstArea.setting === "indoor";
  if (firstIsIndoor !== (secondArea.setting === "indoor")) return false;
  return firstIsIndoor
    ? gymsAgree(firstArea, secondArea)
    : outdoorAreasAgree(firstArea, secondArea, context) ||
        Boolean(children?.(firstArea, secondArea));
}

export function groupCatalogueAreas(
  areas: ReadonlyMap<string, LocatedArea | [LocatedArea, ...LocatedArea[]]>,
  context?: "search" | "nearby" | "children",
): Map<string, string> {
  const nodes = [...areas].map(
    ([key, value]) => [key, Array.isArray(value) ? value : ([value] as const)] as const,
  );
  const items = nodes.flatMap(([, observations]) => observations);
  const children = context === "children" ? childMatches(items) : undefined;
  const sameListing =
    context === "children" || context === "search" ? displayPins(items) : undefined;
  const groups = new Map<string, string>();
  for (const members of unambiguousGroups(nodes, ([, left], [, right]) =>
    left.every((first) =>
      right.every((second) => areasAgree(children, sameListing, first, second, context)),
    ),
  )) {
    const anchorId = members.map(([, node]) => node[0].area.id).sort()[0];
    if (anchorId) for (const [key] of members) groups.set(key, anchorId);
  }
  return groups;
}

// Merge a connected component only if every pair agrees. A chain of
// overlapping pins or two alternatives from one provider is ambiguous.
export function unambiguousGroups<T>(
  nodes: readonly T[],
  agree: (left: T, right: T) => boolean,
): T[][] {
  const neighbors = new Map(nodes.map((node) => [node, new Set<T>()]));
  nodes.forEach((left, index) => {
    for (const right of nodes.slice(index + 1)) {
      if (!agree(left, right)) continue;
      neighbors.get(left)?.add(right);
      neighbors.get(right)?.add(left);
    }
  });
  const groups: T[][] = [];
  const visited = new Set<T>();
  for (const node of nodes) {
    if (visited.has(node)) continue;
    const component = new Set([node]);
    for (const current of component) {
      visited.add(current);
      for (const next of neighbors.get(current) ?? []) component.add(next);
    }
    const members = nodes.filter((member) => component.has(member));
    if (members.every((member) => neighbors.get(member)?.size === members.length - 1))
      groups.push(members);
    else for (const member of members) groups.push([member]);
  }
  return groups;
}

/** Normalize presentation, retaining directional, start, extension and pitch words. */
export function normalizeCatalogueName(value: string): string {
  const article = value.normalize("NFKC").replace(/^(.*),\s*(the|a|an)\s*$/isu, "$2 $1");
  return article
    .toLowerCase()
    .replace(/['’‘ʼ]/gu, "")
    .replace(/(\d)\+(?=\s|$)/gu, "$1 plus")
    .replace(/(\d)-(?=\s|$)/gu, "$1 minus")
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");
}

export const CATALOGUE_LOCAL_AREA_METRES = 100;

export function catalogueAreasAreNearby(
  left: Pick<CatalogueLocation, "coordinates">,
  right: Pick<CatalogueLocation, "coordinates">,
  maximumMetres = CATALOGUE_LOCAL_AREA_METRES,
): boolean {
  if (!left.coordinates || !right.coordinates) return false;
  const radians = Math.PI / 180;
  const origin = left.coordinates;
  const destination = right.coordinates;
  const haversine =
    Math.sin(((destination.latitude - origin.latitude) * radians) / 2) ** 2 +
    Math.cos(origin.latitude * radians) *
      Math.cos(destination.latitude * radians) *
      Math.sin(((destination.longitude - origin.longitude) * radians) / 2) ** 2;
  const metres = 2 * 6_371_000 * Math.asin(Math.sqrt(Math.min(1, haversine)));
  return metres <= maximumMetres;
}
