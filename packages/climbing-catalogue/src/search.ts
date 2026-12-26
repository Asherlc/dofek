import {
  areaNameSchema,
  type CatalogueAreaResult,
  type CatalogueCandidate,
  type CatalogueProviderId,
  type CatalogueSearchResult,
  type CatalogueSeed,
  type CatalogueSourceResult,
  type ClimbingCatalogueAdapter,
  catalogueCoverage,
  catalogueProviderSchema,
  catalogueSearchResultSchema,
  catalogueSeedSchema,
  coverageResult,
  nearbySchema,
  validateAreaResult,
} from "./contracts.ts";
import { catalogueLocalArea, matchCatalogueCandidates } from "./matching.ts";
import {
  type AdapterIdentity,
  adapterIdentity,
  resolveAdapter,
  validateAdapters,
} from "./search-adapters.ts";

type CatalogueLookupFailure = {
  adapterId?: string;
  providerId: CatalogueProviderId;
  error: unknown;
};

/** Failed sources stay observable while callers retain the sources that succeeded. */
export class CatalogueSearchError extends AggregateError {
  readonly sources: CatalogueSourceResult[];
  readonly failures: CatalogueLookupFailure[];

  constructor(failures: CatalogueLookupFailure[], sources: CatalogueSourceResult[]) {
    super(
      failures.map(({ error }) => error),
      failures
        .map(
          ({ adapterId, providerId, error }) =>
            `${adapterId ?? providerId}: ${error instanceof Error ? error.message.replace(/\s+/g, " ").trim() : "Catalogue lookup failed. Try refreshing again."}`,
        )
        .join("\n"),
    );
    this.name = "CatalogueSearchError";
    this.sources = sources;
    this.failures = failures;
  }
}

/** Adapters still reject on failure, carrying only previously validated rows. */
export class InterruptedSearch extends Error {
  readonly partial: CatalogueSearchResult;
  constructor(cause: unknown, partial: CatalogueSearchResult) {
    super(cause instanceof Error ? cause.message : "Catalogue lookup interrupted.", { cause });
    this.partial = partial;
  }
}

export function interruptSearch(
  error: unknown,
  candidates: CatalogueCandidate[],
  evidence?: CatalogueCandidate[],
): never {
  if (!candidates.length && !evidence?.length) throw error;
  throw new InterruptedSearch(error, {
    candidates,
    ...(evidence?.length ? { evidence } : {}),
    ...coverageResult("truncated"),
  });
}

async function search(
  adapter: ClimbingCatalogueAdapter,
  seed: CatalogueSeed,
  recordedLocations: CatalogueSeed["locations"] = seed.locations,
): Promise<CatalogueSearchResult & { failure?: CatalogueLookupFailure }> {
  try {
    return checkedRoutes(adapter, await adapter.search(seed, recordedLocations));
  } catch (error) {
    if (!(error instanceof InterruptedSearch)) throw error;
    return {
      ...checkedRoutes(adapter, error.partial),
      failure: { ...adapterIdentity(adapter), error: error.cause },
    };
  }
}

function checkedRoutes(adapter: ClimbingCatalogueAdapter, result: CatalogueSearchResult) {
  const found = catalogueSearchResultSchema.parse(result);
  if (
    [...found.candidates, ...(found.evidence ?? [])].some(
      (candidate) => candidate.providerId !== adapter.providerId,
    )
  )
    throw new Error(`Unexpected provider in ${adapter.providerId} catalogue response.`);
  return { ...found, coverage: catalogueCoverage(found) };
}

export type DiscoveryResult<Result> = {
  adapterId: string;
  providerId: CatalogueProviderId;
} & (
  | ({ status: "ok" } & Result)
  | { status: "unsupported" }
  | { status: "failed"; error: unknown }
);

async function discover<Result>(
  identity: AdapterIdentity,
  lookup: () => Promise<Result> | undefined,
): Promise<DiscoveryResult<Result>> {
  try {
    const pending = lookup();
    if (!pending) return { ...identity, status: "unsupported" };
    return { ...(await pending), ...identity, status: "ok" };
  } catch (error) {
    return { ...identity, status: "failed", error };
  }
}

/** Native-first cross-provider discovery; never mutates or persists the recorded seed. */
export class ClimbingCatalogueSearch {
  readonly #adapters: readonly ClimbingCatalogueAdapter[];
  constructor(adapters: readonly ClimbingCatalogueAdapter[]) {
    validateAdapters(adapters);
    this.#adapters = [...adapters];
  }
  #areas(lookup: (adapter: ClimbingCatalogueAdapter) => Promise<CatalogueAreaResult> | undefined) {
    return Promise.all(
      this.#adapters.map((adapter) =>
        discover(adapterIdentity(adapter), () =>
          lookup(adapter)?.then((result) => validateAreaResult(adapter.providerId, result)),
        ),
      ),
    );
  }

  async searchAreas(name: string): Promise<DiscoveryResult<CatalogueAreaResult>[]> {
    const query = areaNameSchema.parse(name);
    return this.#areas((adapter) => adapter.searchAreas?.(query));
  }

  async searchNearby(
    latitude: number,
    longitude: number,
    radiusMeters: number,
  ): Promise<DiscoveryResult<CatalogueAreaResult>[]> {
    nearbySchema.parse({ latitude, longitude, radiusMeters });
    return this.#areas((adapter) => adapter.searchNearby?.(latitude, longitude, radiusMeters));
  }

  async getAreaRoutes(
    adapterOrProviderId: string,
    areaId: string,
    options?: { includeChildren?: boolean; expectedChildAreasCount?: number },
  ): Promise<
    | DiscoveryResult<CatalogueSearchResult>
    | { adapterId: string; providerId: null; status: "failed"; error: Error }
  > {
    const adapter = resolveAdapter(this.#adapters, adapterOrProviderId);
    if (!adapter) {
      const provider = catalogueProviderSchema.safeParse(adapterOrProviderId);
      if (provider.success)
        return { adapterId: adapterOrProviderId, providerId: provider.data, status: "unsupported" };
      return {
        adapterId: adapterOrProviderId,
        providerId: null,
        status: "failed",
        error: new Error(`Unconfigured catalogue adapter: ${adapterOrProviderId}`),
      };
    }
    return discover(adapterIdentity(adapter), () =>
      adapter.getAreaRoutes?.(areaId, options).then((result) => {
        const checked = checkedRoutes(adapter, result);
        if (checked.searchArea?.scope !== "area" || checked.searchArea.externalId !== areaId)
          throw new Error("Catalogue response does not identify the requested area.");
        if (!options?.includeChildren) {
          const {
            childAreas: _childAreas,
            childAreasFailed: _childAreasFailed,
            ...withoutChildren
          } = checked;
          return withoutChildren;
        }
        if (!checked.childAreas) return checked;
        const childAreas = validateAreaResult(adapter.providerId, checked.childAreas);
        if (childAreas.areas.some((area) => area.externalId === areaId))
          throw new Error("Catalogue child area cannot identify its own parent.");
        const unique = [
          ...new Map(childAreas.areas.map((area) => [area.externalId, area])).values(),
        ];
        return {
          ...checked,
          childAreas: {
            areas: unique,
            ...coverageResult(
              unique.length === childAreas.areas.length ? childAreas.coverage : "truncated",
            ),
          },
        };
      }),
    );
  }

  async search(
    input: CatalogueSeed,
    observeCandidates?: (candidates: readonly CatalogueCandidate[]) => void,
  ): Promise<CatalogueSourceResult[]> {
    const recorded = catalogueSeedSchema.parse(input);
    const nativeAdapters =
      recorded.externalId || recorded.sourceUrl
        ? this.#adapters.filter((adapter) => adapter.providerId === recorded.providerId)
        : [];
    const nativeOutcomes = await Promise.allSettled(
      nativeAdapters.map((adapter) => search(adapter, recorded)),
    );
    const resolved = new Set(
      nativeOutcomes.flatMap((outcome) =>
        outcome.status === "fulfilled" &&
        outcome.value.resolvedSourceId &&
        outcome.value.candidates.some((row) => row.externalId === outcome.value.resolvedSourceId)
          ? [outcome.value.resolvedSourceId]
          : [],
      ),
    );
    const seed =
      recorded.sourceUrl && !recorded.externalId && resolved.size === 1
        ? { ...recorded, externalId: [...resolved][0] ?? null }
        : recorded;
    // Preserve every native observation, including conflicts across adapters.
    const observations = nativeOutcomes.flatMap((outcome) =>
      outcome.status === "fulfilled"
        ? [...outcome.value.candidates, ...(outcome.value.evidence ?? [])].filter(
            (candidate) => candidate.externalId === seed.externalId,
          )
        : [],
    );
    const native =
      [...observations]
        .reverse()
        .find((candidate) => catalogueLocalArea(candidate.locations)?.coordinates) ??
      observations.at(-1);
    const otherLocations = observations
      .filter((candidate) => candidate !== native)
      .map((candidate) => candidate.locations);
    // Enrichment is local to this lookup; recorded facts remain unchanged.
    const nativeConflict = (["kind", "setting"] as const).some(
      (field) =>
        new Set(
          [seed[field], ...observations.map((row) => row[field])].filter((value) => value !== null),
        ).size > 1,
    );
    const discoverySeed: CatalogueSeed = native
      ? {
          ...seed,
          name: native.name,
          aliases: [
            ...new Set([
              ...(seed.name ? [seed.name] : []),
              ...(seed.aliases ?? []),
              ...observations.flatMap((row) =>
                row.name && row.name !== native.name ? [row.name] : [],
              ),
              ...observations.flatMap((observation) => observation.aliases ?? []),
            ]),
          ],
          references: [
            ...new Map(
              [
                ...(seed.references ?? []),
                ...observations.flatMap((observation) => observation.references ?? []),
              ].map((reference) => [`${reference.providerId}:${reference.externalId}`, reference]),
            ).values(),
          ],
          kind: seed.kind ?? native.kind,
          setting: seed.setting ?? native.setting,
          locations: native.locations.some((location) => location.scope === "area")
            ? native.locations
            : seed.locations,
        }
      : seed;
    const outcomes = await Promise.allSettled(
      this.#adapters.map(async (adapter) => {
        const nativeIndex = nativeAdapters.indexOf(adapter);
        const nativeOutcome = nativeIndex >= 0 ? nativeOutcomes[nativeIndex] : undefined;
        if (nativeOutcome?.status === "rejected") throw nativeOutcome.reason;
        return nativeOutcome?.status === "fulfilled"
          ? nativeOutcome.value
          : search(adapter, discoverySeed, seed.locations);
      }),
    );
    const sources: CatalogueSourceResult[] = [];
    const failures: CatalogueLookupFailure[] = [];
    // Compare each adapter against its peers without copying peer hits into its results.
    const evidence = outcomes.flatMap((outcome) =>
      outcome.status === "fulfilled"
        ? [...outcome.value.candidates, ...(outcome.value.evidence ?? [])]
        : [],
    );
    observeCandidates?.(evidence);
    for (const [index, adapter] of this.#adapters.entries()) {
      const outcome = outcomes[index];
      if (outcome?.status === "fulfilled") {
        const found = outcome.value;
        if (found.failure) failures.push(found.failure);
        sources.push({
          ...adapterIdentity(adapter),
          searchComplete: found.complete,
          searchCoverage: found.coverage,
          ...(found.searchArea ? { searchArea: found.searchArea } : {}),
          matches: matchCatalogueCandidates(
            discoverySeed,
            { ...found, evidence: evidence.filter((row) => row.providerId === adapter.providerId) },
            seed.locations,
            otherLocations,
            nativeConflict,
          ),
        });
      } else if (outcome?.status === "rejected") {
        failures.push({ ...adapterIdentity(adapter), error: outcome.reason });
      }
    }
    if (failures.length) throw new CatalogueSearchError(failures, sources);
    return sources;
  }
}
