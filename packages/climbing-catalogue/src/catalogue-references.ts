import type {
  ClimbingCatalogueClimb,
  ClimbingCatalogueClimbSource as ClimbMember,
} from "./catalogue.ts";
import type { CatalogueCandidate, CatalogueProviderId, CatalogueSeed } from "./contracts.ts";
import {
  candidateKey,
  catalogueAreasAreNearby,
  catalogueIdentityFacts,
  isPlaceholder,
  matchCatalogueCandidates,
  normalizeCatalogueName,
  normalizeClimbIdentity,
  unambiguousGroups,
} from "./matching.ts";

function displayPair(left: CatalogueCandidate, right: CatalogueCandidate) {
  if (
    left.providerId === right.providerId ||
    !left.kind ||
    left.kind !== right.kind ||
    left.setting === "indoor" ||
    right.setting === "indoor" ||
    !(left.setting || right.setting) ||
    directlyReferences(left, right)
  )
    return false;
  const name = normalizeCatalogueName(left.name ?? "");
  if (!name || isPlaceholder(left.name) || name !== normalizeCatalogueName(right.name ?? ""))
    return false;
  if (
    left.grade &&
    right.grade &&
    normalizeClimbIdentity(left.grade) !== normalizeClimbIdentity(right.grade)
  )
    return false;
  const ids = new Map<string, string>();
  for (const row of [left, right, ...(left.references ?? []), ...(right.references ?? [])]) {
    if (ids.has(row.providerId) && ids.get(row.providerId) !== row.externalId) return false;
    ids.set(row.providerId, row.externalId);
  }
  const path = (candidate: CatalogueCandidate) =>
    candidate.locations.filter((location) => location.scope === "area");
  const first = path(left),
    second = path(right);
  const leftArea = first.at(-1),
    rightArea = second.at(-1);
  if (!leftArea || !rightArea || !catalogueAreasAreNearby(leftArea, rightArea)) return false;
  const sameAt = (index: number) => {
    const label = normalizeCatalogueName(first.at(index)?.name ?? "");
    return label !== "" && label === normalizeCatalogueName(second.at(index)?.name ?? "");
  };
  return sameAt(-1) && (first.length === 1 || second.length === 1 || sameAt(-2));
}

function climbSeed(candidate: CatalogueCandidate): CatalogueSeed {
  return {
    providerId: candidate.providerId,
    externalId: candidate.externalId,
    sourceUrl: candidate.url,
    name: candidate.name,
    kind: candidate.kind,
    setting: candidate.setting,
    locations: candidate.locations,
    ...(candidate.references ? { references: candidate.references } : {}),
    ...(candidate.aliases ? { aliases: candidate.aliases } : {}),
  };
}

function directlyReferences(left: CatalogueCandidate, right: CatalogueCandidate): boolean {
  return (
    left.references?.some(
      (reference) =>
        reference.providerId === right.providerId && reference.externalId === right.externalId,
    ) === true ||
    right.references?.some(
      (reference) =>
        reference.providerId === left.providerId && reference.externalId === left.externalId,
    ) === true
  );
}

function verifiedReference(left: CatalogueCandidate, right: CatalogueCandidate): boolean {
  if (!directlyReferences(left, right)) return false;
  const match = matchCatalogueCandidates(
    climbSeed(left),
    { candidates: [right], complete: false },
    left.locations,
  ).find((candidateMatch) => candidateKey(candidateMatch.candidate) === candidateKey(right));
  return match?.confidence === "reference";
}

function referenceIsUncontested(
  source: CatalogueCandidate,
  targetProviderId: CatalogueProviderId,
  targetId: string,
  evidence: readonly CatalogueCandidate[],
): boolean {
  const sourceKey = candidateKey(source);
  const observations = evidence.filter((candidate) => candidateKey(candidate) === sourceKey);
  const facts = catalogueIdentityFacts(source);
  if (observations.some((row) => catalogueIdentityFacts(row) !== facts)) return false;
  const sourceReferences = observations
    .flatMap((candidate) => candidate.references ?? [])
    .filter((reference) => reference.providerId === targetProviderId);
  const targetIds = new Set(sourceReferences.map((reference) => reference.externalId));
  if (targetIds.size !== 1 || !targetIds.has(targetId)) return false;
  const claimants = new Set(
    evidence
      .filter((candidate) =>
        candidate.references?.some(
          (reference) =>
            reference.providerId === targetProviderId && reference.externalId === targetId,
        ),
      )
      .map(candidateKey),
  );
  return (
    claimants.size === 1 &&
    claimants.has(sourceKey) &&
    !evidence.some(
      (candidate) =>
        candidate.providerId === targetProviderId &&
        candidate.externalId !== targetId &&
        candidate.references?.some(
          (reference) =>
            reference.providerId === source.providerId &&
            reference.externalId === source.externalId,
        ),
    )
  );
}

function referenceEdges(
  members: readonly ClimbMember[],
  evidence: readonly CatalogueCandidate[] = members.map((member) => member.climb),
) {
  const linked = new Set<ClimbMember>();
  const edges = new Set<string>();
  for (let leftIndex = 0; leftIndex < members.length; leftIndex++) {
    const leftMember = members[leftIndex];
    if (!leftMember) continue;
    for (const rightMember of members.slice(leftIndex + 1)) {
      const left = leftMember.climb;
      const right = rightMember.climb;
      if (left.providerId === right.providerId || !directlyReferences(left, right)) continue;
      const leftObservations = evidence.filter(
        (candidate) => candidateKey(candidate) === candidateKey(left),
      );
      const rightObservations = evidence.filter(
        (candidate) => candidateKey(candidate) === candidateKey(right),
      );
      if (
        leftObservations.length === 0 ||
        rightObservations.length === 0 ||
        !leftObservations.every((leftObservation) =>
          rightObservations.every((rightObservation) =>
            verifiedReference(leftObservation, rightObservation),
          ),
        )
      )
        continue;
      const leftClaimsRight = leftObservations.some((candidate) =>
        candidate.references?.some((reference) => reference.providerId === right.providerId),
      );
      const rightClaimsLeft = rightObservations.some((candidate) =>
        candidate.references?.some((reference) => reference.providerId === left.providerId),
      );
      if (
        (leftClaimsRight &&
          !referenceIsUncontested(left, right.providerId, right.externalId, evidence)) ||
        (rightClaimsLeft &&
          !referenceIsUncontested(right, left.providerId, left.externalId, evidence))
      )
        continue;
      linked.add(leftMember).add(rightMember);
      edges.add([candidateKey(left), candidateKey(right)].sort().join("|"));
    }
  }
  return { edges, linked };
}

export function groupClimbMembers(
  members: readonly ClimbMember[],
  evidence: readonly CatalogueCandidate[] = members.map((member) => member.climb),
  failedProviders: ReadonlySet<CatalogueProviderId> = new Set(),
): ClimbingCatalogueClimb[] {
  const byNativeId = new Map<string, [ClimbMember, ...ClimbMember[]]>();
  for (const member of members) {
    const key = candidateKey(member.climb);
    const group = byNativeId.get(key);
    if (!group) byNativeId.set(key, [member]);
    else if (!group.some((other) => other.adapterId === member.adapterId)) group.push(member);
  }
  const unique = [...byNativeId.values()].map(([first]) => first);
  const allEvidence = [...evidence];
  const { edges, linked } = referenceEdges(unique, allEvidence);
  const edgeKey = (left: ClimbMember, right: ClimbMember) =>
    [candidateKey(left.climb), candidateKey(right.climb)].sort().join("|");
  // A rejected reference component must not rejoin through weaker display evidence.
  const groups = unambiguousGroups(
    unique.filter((member) => linked.has(member)),
    (left, right) => edges.has(edgeKey(left, right)),
  );
  const displayable = unique.filter((member) => !linked.has(member));
  const observations = new Map<string, CatalogueCandidate[]>();
  for (const row of allEvidence) {
    const key = candidateKey(row);
    const rows = observations.get(key);
    if (rows) rows.push(row);
    else observations.set(key, [row]);
  }
  groups.push(
    ...unambiguousGroups(displayable, (left, right) => {
      const leftRows = observations.get(candidateKey(left.climb));
      const rightRows = observations.get(candidateKey(right.climb));
      return (
        !!leftRows?.length &&
        !!rightRows?.length &&
        leftRows.every((first) => rightRows.every((second) => displayPair(first, second)))
      );
    }),
  );
  groups.sort((left, right) => {
    const leftFirst = left[0];
    const rightFirst = right[0];
    return (
      (leftFirst ? unique.indexOf(leftFirst) : 0) - (rightFirst ? unique.indexOf(rightFirst) : 0)
    );
  });
  return groups.map((sourceMembers) => {
    const primary = sourceMembers[0];
    if (!primary) throw new Error("Catalogue climb group is empty.");
    const verifiedIds: Partial<Record<CatalogueProviderId, string>> = {
      [primary.climb.providerId]: primary.climb.externalId,
    };
    // Interrupted providers may supply display rows but cannot verify a cross-provider write.
    if (!failedProviders.has(primary.climb.providerId)) {
      for (const member of sourceMembers.slice(1))
        if (!failedProviders.has(member.climb.providerId) && edges.has(edgeKey(primary, member)))
          verifiedIds[member.climb.providerId] = member.climb.externalId;
      for (const reference of primary.climb.references ?? []) {
        const targetReturned = observations.has(`${reference.providerId}:${reference.externalId}`);
        if (
          !targetReturned &&
          !failedProviders.has(reference.providerId) &&
          referenceIsUncontested(
            primary.climb,
            reference.providerId,
            reference.externalId,
            allEvidence,
          ) &&
          !verifiedIds[reference.providerId]
        )
          verifiedIds[reference.providerId] = reference.externalId;
      }
    }
    return {
      climb: primary.climb,
      attribution: primary.attribution,
      sources: sourceMembers.flatMap((member) => byNativeId.get(candidateKey(member.climb)) ?? []),
      verifiedIds,
    };
  });
}
