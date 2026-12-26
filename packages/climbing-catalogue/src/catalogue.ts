import {
  areaNameSchema,
  type CatalogueAreaResult,
  type CatalogueCandidate,
  type CatalogueCoverage,
  type CatalogueMatch,
  type CatalogueProviderId,
  type CatalogueSearchResult,
  type CatalogueSeed,
  type CatalogueSourceResult,
  type ClimbingCatalogueAdapter,
  catalogueAdapterId,
  catalogueCoverage,
  coverageResult,
  nearbySchema,
} from "./contracts.ts";
import {
  candidateKey,
  catalogueAreasAreNearby,
  catalogueIdentityFacts,
  catalogueNameMatch,
  groupCatalogueAreas,
  isPlaceholder,
  type LocatedArea,
  matchCatalogueCandidates,
  nameRank,
  normalizeCatalogueName,
  normalizeClimbIdentity,
  unambiguousGroups,
} from "./matching.ts";
import {
  findCatalogueRegions,
  type ClimbingCatalogueRegion as RegionResult,
} from "./region-resolution.ts";
import { CatalogueSearchError, ClimbingCatalogueSearch, type DiscoveryResult } from "./search.ts";
import {
  ClimbingTicks,
  type ClimbTick,
  ManualTickEntryRequiredError,
  type TickProvider,
} from "./ticks.ts";

const providerLabels: Record<CatalogueProviderId, string> = {
  kaya: "KAYA",
  openbeta: "OpenBeta",
  thecrag: "theCrag",
  "mountain-project": "Mountain Project",
  "eight-a": "8a.nu",
};

export type ClimbingCatalogueAttribution = {
  sourceLabel: string;
  providerId: CatalogueProviderId;
  externalId: string;
  url: string;
};

export type ClimbingCatalogueIssue = {
  sourceLabel: string;
  adapterId?: string;
  providerId: CatalogueProviderId;
  status: "failed" | "unsupported" | "incomplete";
  message: string;
};

export type ClimbingCatalogueAreaSource = {
  area: CatalogueAreaResult["areas"][number];
  adapterId?: string;
  attribution: ClimbingCatalogueAttribution;
};

export type ClimbingCatalogueArea = {
  area: CatalogueAreaResult["areas"][number];
  attribution: ClimbingCatalogueAttribution;
  sources: readonly ClimbingCatalogueAreaSource[];
};

export type ClimbingCatalogueClimbSource = {
  adapterId?: string;
  climb: CatalogueCandidate;
  attribution: ClimbingCatalogueAttribution;
  confidence?: CatalogueMatch["confidence"];
  evidence?: readonly string[];
};

export type ClimbingCatalogueClimb = {
  climb: CatalogueCandidate;
  attribution: ClimbingCatalogueAttribution;
  sources: readonly ClimbingCatalogueClimbSource[];
  verifiedIds: Partial<Record<CatalogueProviderId, string>>;
};

export type ClimbingCatalogueAreasResult = {
  areas: ClimbingCatalogueArea[];
  coverage: CatalogueCoverage;
  /** @deprecated Use `coverage`; true only when it is `confirmed`. */
  complete: boolean;
  issues: ClimbingCatalogueIssue[];
};

export type ClimbingCatalogueRoutesResult = {
  climbs: ClimbingCatalogueClimb[];
  childAreas: ClimbingCatalogueArea[];
  coverage: CatalogueCoverage;
  /** @deprecated Use `coverage`; true only when it is `confirmed`. */
  complete: boolean;
  issues: ClimbingCatalogueIssue[];
};

export type ClimbingCatalogueClimbsResult = {
  climbs: ClimbingCatalogueClimb[];
  coverage: CatalogueCoverage;
  /** @deprecated Use `coverage`; true only when it is `confirmed`. */
  complete: boolean;
  issues: ClimbingCatalogueIssue[];
};

export type ClimbingCatalogueTickOutcome = {
  sourceLabel: string;
  providerId: CatalogueProviderId;
  status: "posted" | "failed" | "unresolved" | "missing" | "skipped";
  savedId?: string;
  message?: string;
};

export type ClimbingCatalogueTickResult = {
  complete: boolean;
  summary: {
    posted: number;
    failed: number;
    unresolved: number;
    missing: number;
    skipped: number;
  };
  outcomes: ClimbingCatalogueTickOutcome[];
  issues: ClimbingCatalogueIssue[];
};

export type ClimbingCatalogueRegion = RegionResult<ClimbingCatalogueArea>;

export type ClimbingCatalogueRegionsResult = {
  regions: ClimbingCatalogueRegion[];
  coverage: CatalogueCoverage;
  /** @deprecated Use `coverage`; true only when it is `confirmed`. */
  complete: boolean;
  issues: ClimbingCatalogueIssue[];
};

type AreaMember = ClimbingCatalogueAreaSource;
type ClimbMember = ClimbingCatalogueClimbSource;

export function attribution(providerId: CatalogueProviderId, externalId: string, url: string) {
  return { sourceLabel: providerLabels[providerId], providerId, externalId, url };
}

function errorMessage(_error: unknown): string {
  return "Provider lookup failed.";
}

function issue(
  providerId: CatalogueProviderId,
  status: ClimbingCatalogueIssue["status"],
  message: string,
  adapterId?: string,
): ClimbingCatalogueIssue {
  return {
    sourceLabel: providerLabels[providerId],
    ...(adapterId ? { adapterId } : {}),
    providerId,
    status,
    message,
  };
}

function nativeAreaKey(member: AreaMember): string {
  return `${member.attribution.providerId}:${member.area.externalId}`;
}

function locatedObservation(member: AreaMember, nativeKey: string): LocatedArea {
  return {
    area: {
      id: nativeKey,
      providerId: member.attribution.providerId,
      name: member.area.name,
      coordinates: member.area.coordinates,
    },
    parents: member.area.ancestors.map((name) => ({ name })),
    owner: "catalogue-search",
    setting: null,
    conflictingSettings: false,
    ...(member.area.regionKind ? { regionKind: member.area.regionKind } : {}),
  };
}

function conflictingObservations(left: LocatedArea, right: LocatedArea) {
  if (normalizeCatalogueName(left.area.name) !== normalizeCatalogueName(right.area.name))
    return true;
  return (
    left.area.coordinates &&
    right.area.coordinates &&
    !catalogueAreasAreNearby(left.area, right.area)
  );
}

function groupAreas(
  members: readonly AreaMember[],
  context: "search" | "nearby" | "children" = "search",
): ClimbingCatalogueArea[] {
  const unique = new Map<string, AreaMember>();
  for (const member of members) {
    const adapterQualifiedId = JSON.stringify([
      member.adapterId,
      member.attribution.providerId,
      member.area.externalId,
    ]);
    if (unique.has(adapterQualifiedId)) continue;
    unique.set(adapterQualifiedId, member);
  }
  const located = new Map<string, [LocatedArea, ...LocatedArea[]]>();
  for (const member of unique.values()) {
    if (
      !member.area.coordinates &&
      !member.area.ancestors.length &&
      !(context === "search" && member.area.regionKind === "us-state")
    )
      continue;
    const key = nativeAreaKey(member);
    const observation = locatedObservation(member, key);
    const group = located.get(key);
    if (group) group.push(observation);
    else located.set(key, [observation]);
  }
  for (const [key, group] of located) {
    if (
      group.some((left, index) =>
        group.slice(index + 1).some((right) => conflictingObservations(left, right)),
      )
    )
      located.delete(key);
  }
  const anchors = groupCatalogueAreas(located, context);
  const grouped = new Map<string, AreaMember[]>();
  for (const member of unique.values()) {
    const nativeKey = nativeAreaKey(member);
    const anchor = anchors.get(nativeKey) ?? nativeKey;
    const sourceMembers = grouped.get(anchor) ?? [];
    sourceMembers.push(member);
    grouped.set(anchor, sourceMembers);
  }
  return [...grouped.values()].map((sourceMembers) => {
    const primary = sourceMembers[0];
    if (!primary) throw new Error("Catalogue area group is empty.");
    return { area: primary.area, attribution: primary.attribution, sources: sourceMembers };
  });
}

/** Combines provider coverage; failed and unsupported lookups count as unverified. */
function combinedCoverage(coverages: readonly CatalogueCoverage[]) {
  if (coverages.includes("truncated")) return coverageResult("truncated");
  return coverageResult(
    coverages.length > 0 && coverages.every((coverage) => coverage === "confirmed")
      ? "confirmed"
      : "unverified",
  );
}

function areasCoverage(results: readonly DiscoveryResult<CatalogueAreaResult>[]) {
  return combinedCoverage(
    results.map((result) => (result.status === "ok" ? catalogueCoverage(result) : "unverified")),
  );
}

function areaIssues(
  results: readonly DiscoveryResult<CatalogueAreaResult>[],
): ClimbingCatalogueIssue[] {
  const issues: ClimbingCatalogueIssue[] = [];
  for (const result of results) {
    if (result.status === "failed")
      issues.push(issue(result.providerId, "failed", errorMessage(result.error), result.adapterId));
    else if (result.status === "unsupported")
      issues.push(
        issue(result.providerId, "unsupported", "Area discovery is unsupported.", result.adapterId),
      );
    else if (catalogueCoverage(result) === "truncated")
      issues.push(
        issue(
          result.providerId,
          "incomplete",
          "The provider returned a partial area list.",
          result.adapterId,
        ),
      );
  }
  return issues;
}

function areaMembers(results: readonly DiscoveryResult<CatalogueAreaResult>[]): AreaMember[] {
  const members: AreaMember[] = [];
  for (const result of results) {
    if (result.status !== "ok") continue;
    for (const foundArea of result.areas)
      members.push({
        area: foundArea,
        adapterId: result.adapterId,
        attribution: attribution(result.providerId, foundArea.externalId, foundArea.url),
      });
  }
  return members;
}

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

function groupClimbMembers(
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

function climbSearchMembers(sources: readonly CatalogueSourceResult[]): ClimbMember[] {
  const members: ClimbMember[] = [];
  for (const source of sources)
    for (const match of source.matches)
      members.push({
        adapterId: source.adapterId ?? source.providerId,
        climb: match.candidate,
        attribution: attribution(
          source.providerId,
          match.candidate.externalId,
          match.candidate.url,
        ),
        confidence: match.confidence,
        evidence: match.evidence,
      });
  return members;
}

function routeMembers(result: DiscoveryResult<CatalogueSearchResult>): ClimbMember[] {
  if (result.status !== "ok") return [];
  return result.candidates.map((candidate) => ({
    adapterId: result.adapterId,
    climb: candidate,
    attribution: attribution(result.providerId, candidate.externalId, candidate.url),
  }));
}

function searchIssues(
  sources: readonly CatalogueSourceResult[],
  failures: readonly CatalogueSearchError["failures"][number][],
): ClimbingCatalogueIssue[] {
  return [
    ...sources
      .filter((source) => source.searchCoverage === "truncated")
      .map((source) =>
        issue(
          source.providerId,
          "incomplete",
          "The provider returned a partial climb list.",
          source.adapterId ?? source.providerId,
        ),
      ),
    ...failures.map((failure) =>
      issue(
        failure.providerId,
        "failed",
        errorMessage(failure.error),
        failure.adapterId ?? failure.providerId,
      ),
    ),
  ];
}

function tickSummary(outcomes: readonly ClimbingCatalogueTickOutcome[]) {
  return {
    posted: outcomes.filter((outcome) => outcome.status === "posted").length,
    failed: outcomes.filter((outcome) => outcome.status === "failed").length,
    unresolved: outcomes.filter((outcome) => outcome.status === "unresolved").length,
    missing: outcomes.filter((outcome) => outcome.status === "missing").length,
    skipped: outcomes.filter((outcome) => outcome.status === "skipped").length,
  };
}

function tickResult(outcomes: ClimbingCatalogueTickOutcome[]): ClimbingCatalogueTickResult {
  const summary = tickSummary(outcomes);
  const complete = outcomes.length > 0 && outcomes.every((outcome) => outcome.status === "posted");
  const issues = outcomes
    .filter((outcome) => outcome.status !== "posted")
    .map((outcome) =>
      issue(
        outcome.providerId,
        outcome.status === "failed" ? "failed" : "incomplete",
        outcome.message ?? `Tick ${outcome.status} for ${outcome.sourceLabel}.`,
      ),
    );
  return { complete, summary, outcomes, issues };
}

/** Provider-agnostic public facade. Setup owns provider selection and transports. */
export class ClimbingCatalogue {
  readonly #adapters: readonly ClimbingCatalogueAdapter[];
  readonly #search: ClimbingCatalogueSearch;
  readonly #logbooks: readonly TickProvider[];
  readonly #ticks: ClimbingTicks;

  constructor(config: {
    adapters: readonly ClimbingCatalogueAdapter[];
    logbooks?: readonly TickProvider[];
  }) {
    const logbooks = config.logbooks ?? [];
    if (new Set(logbooks.map((logbook) => logbook.providerId)).size !== logbooks.length)
      throw new Error("Each climbing logbook provider may be configured only once.");
    this.#adapters = [...config.adapters];
    this.#search = new ClimbingCatalogueSearch(this.#adapters);
    this.#logbooks = [...logbooks];
    this.#ticks = new ClimbingTicks(this.#logbooks);
  }

  async searchAreas(name: string): Promise<ClimbingCatalogueAreasResult> {
    const results = await this.#search.searchAreas(areaNameSchema.parse(name));
    const issues = areaIssues(results);
    return {
      areas: groupAreas(areaMembers(results)),
      ...areasCoverage(results),
      issues,
    };
  }

  async searchRegions(name: string): Promise<ClimbingCatalogueRegionsResult> {
    const result = await this.searchAreas(name);
    return {
      regions: findCatalogueRegions(result.areas, name),
      ...coverageResult(result.coverage),
      issues: result.issues,
    };
  }

  async searchNearby(
    latitude: number,
    longitude: number,
    radiusMeters: number,
  ): Promise<ClimbingCatalogueAreasResult> {
    nearbySchema.parse({ latitude, longitude, radiusMeters });
    const results = await this.#search.searchNearby(latitude, longitude, radiusMeters);
    const issues = areaIssues(results);
    return {
      areas: groupAreas(areaMembers(results), "nearby"),
      ...areasCoverage(results),
      issues,
    };
  }

  async getAreaRoutes(area: ClimbingCatalogueArea): Promise<ClimbingCatalogueRoutesResult> {
    const results = await Promise.all(
      area.sources.map(async (source) => {
        const lookupId = source.adapterId ?? source.attribution.providerId;
        try {
          if (
            source.adapterId !== undefined &&
            !this.#adapters.some(
              (adapter) =>
                catalogueAdapterId(adapter) === lookupId &&
                adapter.providerId === source.attribution.providerId,
            )
          )
            throw new Error(
              `Adapter ${lookupId} is not configured for ${source.attribution.providerId}.`,
            );
          const result = await this.#search.getAreaRoutes(lookupId, source.area.externalId, {
            includeChildren: true,
            ...(source.area.childAreasCount !== undefined
              ? { expectedChildAreasCount: source.area.childAreasCount }
              : {}),
          });
          return result.providerId === null
            ? { ...result, providerId: source.attribution.providerId }
            : result;
        } catch (error) {
          return {
            adapterId: lookupId,
            providerId: source.attribution.providerId,
            status: "failed" as const,
            error,
          };
        }
      }),
    );
    const issues: ClimbingCatalogueIssue[] = [];
    const children: AreaMember[] = [];
    for (const result of results) {
      if (result.status === "failed")
        issues.push(
          issue(result.providerId, "failed", errorMessage(result.error), result.adapterId),
        );
      else if (result.status === "unsupported")
        issues.push(
          issue(result.providerId, "unsupported", "Area routes are unsupported.", result.adapterId),
        );
      else {
        if (catalogueCoverage(result) === "truncated")
          issues.push(
            issue(
              result.providerId,
              "incomplete",
              "The provider returned a partial route list.",
              result.adapterId,
            ),
          );
        if (result.childAreasFailed)
          issues.push(
            issue(
              result.providerId,
              "failed",
              "Direct child area lookup failed.",
              result.adapterId,
            ),
          );
        else if (!result.childAreas)
          issues.push(
            issue(
              result.providerId,
              "unsupported",
              "Direct child areas are unsupported.",
              result.adapterId,
            ),
          );
        else {
          if (catalogueCoverage(result.childAreas) === "truncated")
            issues.push(
              issue(
                result.providerId,
                "incomplete",
                "The provider returned a partial child-area list.",
                result.adapterId,
              ),
            );
          for (const foundArea of result.childAreas.areas)
            children.push({
              area: foundArea,
              adapterId: result.adapterId,
              attribution: attribution(result.providerId, foundArea.externalId, foundArea.url),
            });
        }
      }
    }
    return {
      climbs: groupClimbMembers(
        results.flatMap(routeMembers),
        results.flatMap((result) =>
          result.status === "ok" ? [...result.candidates, ...(result.evidence ?? [])] : [],
        ),
        new Set(
          results.flatMap((result) =>
            result.status === "failed" && result.providerId ? [result.providerId] : [],
          ),
        ),
      ),
      childAreas: groupAreas(children, "children"),
      ...combinedCoverage(
        results.flatMap((result) =>
          result.status === "ok"
            ? [
                catalogueCoverage(result),
                result.childAreas && !result.childAreasFailed
                  ? catalogueCoverage(result.childAreas)
                  : "unverified",
              ]
            : ["unverified"],
        ),
      ),
      issues,
    };
  }

  async searchClimbs(name: string): Promise<ClimbingCatalogueClimbsResult> {
    const searchName = areaNameSchema.parse(name);
    const seed: CatalogueSeed = {
      providerId: "catalogue",
      externalId: null,
      sourceUrl: null,
      name: searchName,
      kind: null,
      setting: null,
      locations: [],
    };
    let sources: CatalogueSourceResult[] = [];
    let failures: CatalogueSearchError["failures"] = [];
    const returnedCandidates: CatalogueCandidate[] = [];
    try {
      sources = await this.#search.search(seed, (candidates) =>
        returnedCandidates.push(...candidates),
      );
    } catch (error) {
      if (!(error instanceof CatalogueSearchError)) throw error;
      sources = error.sources;
      failures = error.failures;
    }
    const ranked = groupClimbMembers(
      climbSearchMembers(sources),
      returnedCandidates,
      new Set(failures.map((failure) => failure.providerId)),
    ).map((group) => ({
      group,
      rank: Math.min(
        ...group.sources.map((source) => nameRank(catalogueNameMatch(searchName, source.climb))),
      ),
    }));
    // Equal relevance retains configured source priority and provider order.
    ranked.sort((left, right) => left.rank - right.rank);
    return {
      climbs: ranked.map(({ group }) => group),
      ...combinedCoverage([
        ...sources.map((source) => source.searchCoverage ?? "unverified"),
        ...failures.map(() => "unverified" as const),
      ]),
      issues: searchIssues(sources, failures),
    };
  }

  async postTick(
    selected: ClimbingCatalogueClimb,
    tick: Omit<ClimbTick, "climbId" | "name">,
  ): Promise<ClimbingCatalogueTickResult> {
    const primary = selected.sources[0]?.climb;
    if (!primary?.name) {
      return tickResult(
        this.#logbooks.map((logbook) => ({
          sourceLabel: providerLabels[logbook.providerId],
          providerId: logbook.providerId,
          status: "unresolved",
          message: "A named native climb is required before posting a tick.",
        })),
      );
    }
    const climbIds: Partial<Record<CatalogueProviderId, string>> = {};
    for (const logbook of this.#logbooks) {
      const climbId = selected.verifiedIds[logbook.providerId];
      if (climbId) climbIds[logbook.providerId] = climbId;
    }
    const posted = await this.#ticks.postAll({ ...tick, name: primary.name }, climbIds);
    const outcomes: ClimbingCatalogueTickOutcome[] = posted.map((result) => {
      const provider = this.#logbooks.find((logbook) => logbook.providerId === result.providerId);
      if (result.status === "fulfilled")
        return {
          sourceLabel: providerLabels[result.providerId],
          providerId: result.providerId,
          status: "posted",
          savedId: result.value,
        };
      if (!climbIds[result.providerId]) {
        const references = selected.sources.flatMap((source) =>
          (source.climb.references ?? []).filter(
            (reference) => reference.providerId === result.providerId,
          ),
        );
        const status = references.length > 0 ? "missing" : "unresolved";
        return {
          sourceLabel: providerLabels[result.providerId],
          providerId: result.providerId,
          status,
          message: "No unique, conflict-free reference was available.",
        };
      }
      if (!provider?.post)
        return {
          sourceLabel: providerLabels[result.providerId],
          providerId: result.providerId,
          status: "skipped",
          message: "This configured logbook requires manual entry.",
        };
      if (result.reason instanceof ManualTickEntryRequiredError)
        return {
          sourceLabel: providerLabels[result.providerId],
          providerId: result.providerId,
          status: "skipped",
          message: "This configured logbook requires manual entry.",
        };
      return {
        sourceLabel: providerLabels[result.providerId],
        providerId: result.providerId,
        status: "failed",
        message: "Could not confirm this tick. Check the logbook before retrying.",
      };
    });
    return tickResult(outcomes);
  }
}
