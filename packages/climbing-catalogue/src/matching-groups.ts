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
  area: { id: string; providerId: string; name: string; coordinates: GpsCoordinates | null };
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

function areasAgree(
  firstArea: LocatedArea,
  secondArea: LocatedArea,
  context?: "search" | "nearby" | "children",
): boolean {
  if (
    firstArea.owner !== secondArea.owner ||
    firstArea.area.providerId === secondArea.area.providerId ||
    firstArea.conflictingSettings ||
    secondArea.conflictingSettings
  )
    return false;
  const firstIsIndoor = firstArea.setting === "indoor";
  if (firstIsIndoor !== (secondArea.setting === "indoor")) return false;
  return firstIsIndoor
    ? gymsAgree(firstArea, secondArea)
    : outdoorAreasAgree(firstArea, secondArea, context);
}

export function groupCatalogueAreas(
  areas: ReadonlyMap<string, LocatedArea | [LocatedArea, ...LocatedArea[]]>,
  context?: "search" | "nearby" | "children",
): Map<string, string> {
  const nodes = [...areas].map(
    ([key, value]) => [key, Array.isArray(value) ? value : ([value] as const)] as const,
  );
  const groups = new Map<string, string>();
  for (const members of unambiguousGroups(nodes, ([, left], [, right]) =>
    left.every((first) => right.every((second) => areasAgree(first, second, context))),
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
