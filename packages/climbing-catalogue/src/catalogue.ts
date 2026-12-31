import { groupClimbMembers } from "./catalogue-references.ts";
import {
  areaNameSchema,
  type CatalogueAreaResult,
  type CatalogueCandidate,
  type CatalogueCoverage,
  type CatalogueProviderId,
  type CatalogueSearchResult,
  type CatalogueSeed,
  type CatalogueSourceResult,
  type ClimbingCatalogueAdapter,
  type ClimbingCatalogueArea,
  type ClimbingCatalogueAreaSource,
  type ClimbingCatalogueAttribution,
  type ClimbingCatalogueClimb,
  type ClimbingCatalogueClimbSource,
  catalogueAdapterId,
  catalogueCoverage,
  coverageResult,
  nearbySchema,
} from "./contracts.ts";
import {
  catalogueAreasAreNearby,
  catalogueNameMatch,
  groupCatalogueAreas,
  type LocatedArea,
  nameRank,
  normalizeCatalogueName,
} from "./matching.ts";
import { addNestedChildPaths } from "./nested-child-paths.ts";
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

export type {
  ClimbingCatalogueArea,
  ClimbingCatalogueAreaSource,
  ClimbingCatalogueAttribution,
  ClimbingCatalogueClimb,
  ClimbingCatalogueClimbSource,
} from "./contracts.ts";

export type ClimbingCatalogueIssue = {
  sourceLabel: string;
  adapterId?: string;
  providerId: CatalogueProviderId;
  status: "failed" | "unsupported" | "incomplete";
  message: string;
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

function locatedObservation(
  member: AreaMember,
  nativeKey: string,
  children?: readonly string[],
): LocatedArea {
  return {
    area: {
      id: nativeKey,
      providerId: member.attribution.providerId,
      name: member.area.name,
      coordinates: member.area.coordinates,
      parentExternalId: member.area.parentExternalId,
      childAreasCount: member.area.childAreasCount,
    },
    childNames: children && new Set(children.map(normalizeCatalogueName).filter(Boolean)),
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
  childNames?: ReadonlyMap<string, readonly string[]>,
  listingParents?: ReadonlyMap<string, string | null>,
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
    const parent = listingParents?.get(key);
    if (parent === null) continue;
    const observation = locatedObservation(member, key, childNames?.get(key));
    observation.area.parentExternalId ??= parent;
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

  async getAreaRoutes(
    area: ClimbingCatalogueArea,
    options?: {
      includeChildPaths?: boolean;
      /** Optional caller-owned batch lookup, keyed by providerId:externalId. */
      childAreaNamesById?: (
        children: readonly ClimbingCatalogueAttribution[],
      ) => Promise<ReadonlyMap<string, readonly string[]>>;
    },
  ): Promise<ClimbingCatalogueRoutesResult> {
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
            : { ...result, listingParentId: source.area.externalId };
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
    const listingParents = new Map<string, string | null>();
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
          for (const foundArea of result.childAreas.areas) {
            const member = {
              area: foundArea,
              adapterId: result.adapterId,
              attribution: attribution(result.providerId, foundArea.externalId, foundArea.url),
            };
            children.push(member);
            // Search verified the requested parent. A contradiction from any
            // adapter rules out the entire native key, regardless of order.
            const key = nativeAreaKey(member);
            const parent = result.listingParentId;
            const previous = listingParents.get(key);
            const agrees =
              (previous === undefined || previous === parent) &&
              (foundArea.parentExternalId ?? parent) === parent;
            listingParents.set(key, agrees ? parent : null);
          }
        }
      }
    }
    const childNames = children.length
      ? await options?.childAreaNamesById?.(children.map((child) => child.attribution))
      : undefined;
    const childAreas = groupAreas(children, "children", childNames, listingParents);
    const mountainProjectAdapter = options?.includeChildPaths
      ? this.#adapters.find(
          (adapter) => adapter.providerId === "mountain-project" && adapter.searchAreas,
        )
      : undefined;
    const enrichedChildAreas = mountainProjectAdapter?.searchAreas
      ? await addNestedChildPaths(
          childAreas,
          mountainProjectAdapter.searchAreas.bind(mountainProjectAdapter),
          (child) => listingParents.get(nativeAreaKey(child)) !== null,
        )
      : childAreas;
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
      childAreas: enrichedChildAreas,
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
