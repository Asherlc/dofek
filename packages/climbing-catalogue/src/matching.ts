import Fuse from "fuse.js";
import type {
  CatalogueCandidate,
  CatalogueLocation,
  CatalogueMatch,
  CatalogueSearchResult,
  CatalogueSeed,
} from "./contracts.ts";
import {
  CATALOGUE_LOCAL_AREA_METRES,
  type ClimbIdentityDescription,
  catalogueAreasAreNearby,
  climbIdentityKey,
  groupCatalogueAreas,
  groupClimbs,
  type LocatedArea,
  normalizeCatalogueName,
  normalizeClimbIdentity,
  unambiguousGroups,
} from "./matching-groups.ts";

type NameMatch = "exact" | "alias" | "approximate";
type Geography = "compatible" | "conflict" | "unknown";
type AttributedMatch = CatalogueMatch & {
  evidence: string[];
};

export function referencedId(seed: CatalogueSeed, providerId: string) {
  const ids = new Set(
    seed.references?.filter((ref) => ref.providerId === providerId).map((ref) => ref.externalId),
  );
  return ids.size === 1 ? [...ids][0] : undefined;
}

/** Distinct upstream queries: preserve meaningful words and punctuation. */
export function catalogueSearchNames(seed: CatalogueSeed): string[] {
  const names = new Map<string, string>();
  for (const value of [seed.name, ...(seed.aliases ?? [])]) {
    const name = value?.trim().replace(/\s+/gu, " ");
    if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  return [...names.values()];
}

/** Fuzzy results are discovery suggestions, never identity evidence. */
export function catalogueNameMatch(
  name: string | null,
  candidate: { name: string | null; aliases?: string[] },
): NameMatch | null {
  const needle = name ? normalizeCatalogueName(name) : "";
  if (!needle) return null;
  const names = [candidate.name, ...(candidate.aliases ?? [])].map((value) =>
    value ? normalizeCatalogueName(value) : "",
  );
  if (needle === names[0]) return "exact";
  if (names.slice(1).includes(needle)) return "alias";
  if (/^v?\d+ (plus|minus)$/u.test(needle)) return null;
  const fold = (value: string) =>
    value
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .replace(/^(the|an|a) /u, "");
  const query = fold(needle);
  const alternatives = names.map(fold);
  if (alternatives.includes(query)) return "approximate";
  if (query.length <= 2 || /^(the|an)$/u.test(query))
    return alternatives.some((value) => value.split(" ").includes(query)) ? "approximate" : null;
  const suggestions = new Fuse(alternatives, { threshold: 0.25, ignoreLocation: true }).search(
    query,
  );
  return suggestions.length ? "approximate" : null;
}

export function nameRank(match: NameMatch | null) {
  return match === "exact" ? 0 : match === "alias" ? 1 : match === "approximate" ? 2 : 3;
}

export function isPlaceholder(name: string | null) {
  return /^(?:unknown|un?named|project|route|boulder|problem)(?: \d+)?$|^(?:v\d+|5 \d+[a-d]?)(?: plus| minus)?$/u.test(
    normalizeCatalogueName(name ?? ""),
  );
}

/** Provider ancestry is root to leaf; route points never substitute for area evidence. */
export function catalogueLocalArea(locations: CatalogueLocation[]): CatalogueLocation | null {
  return locations.filter((location) => location.scope === "area").at(-1) ?? null;
}

function sameAreaName(left: CatalogueLocation, right: CatalogueLocation): boolean {
  const name = normalizeCatalogueName(left.name ?? "");
  return name.length > 0 && name === normalizeCatalogueName(right.name ?? "");
}

function geography(
  left: CatalogueLocation[],
  right: CatalogueLocation[],
  sameProvider: boolean,
): Geography {
  const localLeft = catalogueLocalArea(left);
  const localRight = catalogueLocalArea(right);
  if (!localLeft || !localRight) return "unknown";
  // A shared broad ancestor cannot erase conflicting nearest-area observations.
  if (!localLeft.coordinates || !localRight.coordinates) return "unknown";
  if (!catalogueAreasAreNearby(localLeft, localRight)) return "conflict";
  const areasAlign = (leftArea: CatalogueLocation, rightArea: CatalogueLocation) =>
    sameProvider && leftArea.externalId && rightArea.externalId
      ? leftArea.externalId === rightArea.externalId
      : sameAreaName(leftArea, rightArea);
  if (areasAlign(localLeft, localRight)) return "compatible";
  // One source can include an extra local level. Align the other's nearest area,
  // rather than accepting an arbitrary shared country/park ancestor.
  const aligned = (locations: CatalogueLocation[], nearest: CatalogueLocation) =>
    locations.some(
      (location) =>
        location.scope === "area" &&
        areasAlign(location, nearest) &&
        catalogueAreasAreNearby(location, nearest),
    );
  return aligned(left, localRight) || aligned(right, localLeft) ? "compatible" : "conflict";
}

function nameEvidence(seed: CatalogueSeed, candidate: CatalogueCandidate): NameMatch | null {
  const primary = catalogueNameMatch(seed.name, candidate);
  if (primary === "exact" || primary === "alias") return primary;
  let approximate = primary;
  for (const alias of seed.aliases ?? []) {
    const match = catalogueNameMatch(alias, candidate);
    if (match === "exact" || match === "alias") return "alias";
    if (match === "approximate") approximate = match;
  }
  return approximate;
}

function referenceEvidence(seed: CatalogueSeed, candidate: CatalogueCandidate) {
  const recorded = [
    ...(seed.externalId ? [{ providerId: seed.providerId, externalId: seed.externalId }] : []),
    ...(seed.references ?? []),
  ];
  const found = [candidate, ...(candidate.references ?? [])];
  let linked = false;
  const conflicts = new Set<string>();
  for (const reference of recorded) {
    for (const other of found) {
      if (reference.providerId !== other.providerId) continue;
      if (reference.externalId === other.externalId) linked = true;
      else
        conflicts.add(
          `Conflicting provider IDs for ${reference.providerId}: ${reference.externalId} / ${other.externalId}.`,
        );
    }
  }
  return { linked, conflicts: [...conflicts] };
}

export const candidateKey = (row: Pick<CatalogueCandidate, "providerId" | "externalId">) =>
  `${row.providerId}:${row.externalId}`;

// Tags and grade updates are descriptive, not competing identity observations.
export const catalogueIdentityFacts = (row: CatalogueCandidate) =>
  JSON.stringify([
    normalizeCatalogueName(row.name ?? ""),
    row.kind,
    row.setting,
    row.locations.map(({ scope, externalId, name, coordinates }) => [
      scope,
      externalId,
      name,
      coordinates,
    ]),
    row.references?.map(candidateKey).sort() ?? [],
  ]);

/** Compare current discovery and original logged geography independently; never rewrite source facts. */
export function matchCatalogueCandidates(
  seed: CatalogueSeed,
  found: CatalogueSearchResult,
  recordedLocations: CatalogueLocation[],
  otherNativeLocations: CatalogueLocation[][] = [],
  nativeConflict = false,
): AttributedMatch[] {
  const areaConflict = (left: CatalogueLocation[], right: CatalogueLocation[]) =>
    `Nearest local areas conflict: ${catalogueLocalArea(left)?.name} / ${catalogueLocalArea(right)?.name}.`;
  const sources = [recordedLocations, seed.locations, ...otherNativeLocations];
  const sourceConflicts: string[] = nativeConflict
    ? ["Native climb observations conflict in kind or setting."]
    : [];
  for (const [index, left] of sources.entries()) {
    for (const right of sources.slice(index + 1)) {
      if (geography(left, right, true) === "conflict")
        sourceConflicts.push(areaConflict(left, right));
    }
  }
  // Choose one display row per identity, keeping contradictory observations as a veto.
  const grouped = new Map<string, CatalogueCandidate[]>();
  for (const row of found.candidates) {
    const id = candidateKey(row);
    const group = grouped.get(id);
    if (group) group.push(row);
    else grouped.set(id, [row]);
  }
  const duplicates = new Set<string>();
  const identities = new Map<string, string>();
  const claims = new Map<string, Set<string>>();
  for (const row of new Set([...found.candidates, ...(found.evidence ?? [])])) {
    const id = candidateKey(row);
    const facts = catalogueIdentityFacts(row);
    if (identities.has(id) && identities.get(id) !== facts) duplicates.add(id);
    identities.set(id, facts);
    if (referenceEvidence(seed, row).linked) {
      const ids = claims.get(row.providerId) ?? new Set<string>();
      ids.add(row.externalId);
      claims.set(row.providerId, ids);
    }
  }
  const candidates = [...grouped.entries()].flatMap(([id, rows]) => {
    const disputed = duplicates.has(id);
    const displayed = disputed
      ? rows.sort(
          (left, right) =>
            nameRank(nameEvidence(seed, left)) - nameRank(nameEvidence(seed, right)) ||
            catalogueIdentityFacts(left).localeCompare(catalogueIdentityFacts(right)),
        )[0]
      : rows.at(-1);
    if (!displayed) return [];
    return [displayed];
  });
  const assessed = candidates
    .map((candidate) => {
      const native =
        candidate.providerId === seed.providerId && candidate.externalId === seed.externalId;
      const references = referenceEvidence(seed, candidate);
      const reference = !native && references.linked;
      const name = nameEvidence(seed, candidate);
      const sameProvider = seed.providerId === candidate.providerId;
      const currentPlace = geography(seed.locations, candidate.locations, sameProvider);
      const recordedPlace = geography(recordedLocations, candidate.locations, sameProvider);
      const place = currentPlace === "unknown" ? recordedPlace : currentPlace;
      const supportingLocations =
        currentPlace === "compatible" ? seed.locations : recordedLocations;
      const conflicts = [...references.conflicts, ...sourceConflicts];
      if (duplicates.has(candidateKey(candidate)))
        conflicts.push("Conflicting duplicate observations for this provider ID.");
      if (reference && (claims.get(candidate.providerId)?.size ?? 0) > 1)
        conflicts.push("Conflicting candidates claim the same provider reference.");
      for (const locations of otherNativeLocations) {
        if (geography(locations, candidate.locations, sameProvider) === "conflict")
          conflicts.push(areaConflict(locations, candidate.locations));
      }
      if (seed.kind && candidate.kind && seed.kind !== candidate.kind)
        conflicts.push("Known route/boulder kinds conflict.");
      if (seed.setting && candidate.setting && seed.setting !== candidate.setting)
        conflicts.push("Known indoor/outdoor settings conflict.");
      if (currentPlace === "conflict")
        conflicts.push(areaConflict(seed.locations, candidate.locations));
      if (recordedPlace === "conflict")
        conflicts.push(areaConflict(recordedLocations, candidate.locations));
      return {
        candidate,
        native,
        reference,
        name,
        place,
        supportingLocations,
        conflicts: [...new Set(conflicts)],
      };
    })
    .filter((match) => match.native || match.reference || match.name !== null);
  const plausible = assessed.filter((match) => match.conflicts.length === 0);
  assessed.sort(
    (left, right) =>
      nameRank(left.name) - nameRank(right.name) ||
      Number(left.conflicts.length > 0) - Number(right.conflicts.length > 0),
  );
  const matches = assessed.map<AttributedMatch>(
    ({ candidate, native, reference, name, place, supportingLocations, conflicts }) => {
      if (native)
        return {
          candidate,
          confidence: "source",
          evidence: ["Recorded source provider and ID match.", ...conflicts],
        };
      const evidence: string[] = [];
      if (reference) evidence.push("Explicit provider reference links these climbs.");
      if (name === "exact") evidence.push("Normalized climb names match.");
      if (name === "alias") evidence.push("A source-declared alias matches.");
      if (name === "approximate")
        evidence.push("Approximate name only; route qualifiers remain distinct.");
      evidence.push(...conflicts);
      if (place === "compatible")
        evidence.push(
          `Local areas align within 100 m: ${catalogueLocalArea(supportingLocations)?.name} / ${catalogueLocalArea(candidate.locations)?.name}.`,
        );
      if (place === "unknown") evidence.push("Independent local-area geography is unavailable.");
      if (reference && conflicts.length === 0)
        return { candidate, confidence: "reference", evidence };
      const outdoor = seed.setting === "outdoor" || candidate.setting === "outdoor";
      const kind = seed.kind !== null && seed.kind === candidate.kind;
      const sameProvider = seed.providerId === candidate.providerId;
      const complete =
        found.complete &&
        (!found.searchArea ||
          (found.searchArea.scope === "area" &&
            (geography(seed.locations, [found.searchArea], sameProvider) === "compatible" ||
              geography(recordedLocations, [found.searchArea], sameProvider) === "compatible")));
      if (!kind) evidence.push("Known matching route/boulder kinds are required.");
      if (!outdoor) evidence.push("Outdoor geography cannot verify indoor gym or set identity.");
      if (!complete) evidence.push("Discovery is incomplete for the matched local area.");
      if (plausible.length > 1)
        evidence.push("Another plausible local or unlocated candidate remains.");
      const generic = isPlaceholder(seed.name) || isPlaceholder(candidate.name);
      if (generic) evidence.push("Generic names require an explicit provider reference.");
      const corroborated =
        !generic &&
        (name === "exact" || name === "alias") &&
        kind &&
        outdoor &&
        conflicts.length === 0 &&
        place === "compatible" &&
        complete &&
        plausible.length === 1;
      return { candidate, confidence: corroborated ? "corroborated" : "possible", evidence };
    },
  );
  const order = { source: 0, reference: 1, corroborated: 2, possible: 3 };
  return matches.sort((left, right) => order[left.confidence] - order[right.confidence]);
}

export {
  CATALOGUE_LOCAL_AREA_METRES,
  type ClimbIdentityDescription,
  catalogueAreasAreNearby,
  climbIdentityKey,
  groupCatalogueAreas,
  groupClimbs,
  type LocatedArea,
  normalizeCatalogueName,
  normalizeClimbIdentity,
  unambiguousGroups,
};
