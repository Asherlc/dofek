import {
  areaNameSchema,
  type CatalogueAreaResult,
  type CatalogueCandidate,
  type CatalogueProviderId,
  type CatalogueSearchResult,
  type CatalogueSeed,
  type CatalogueSourceResult,
  type ClimbingCatalogueAdapter,
  catalogueAdapterId,
  catalogueCoverage,
  catalogueProviderSchema,
  catalogueSearchResultSchema,
  catalogueSeedSchema,
  coverageResult,
  nearbySchema,
  validateAreaResult,
} from "./contracts.ts";
import { catalogueLocalArea, matchCatalogueCandidates } from "./matching.ts";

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

async function search(
  adapter: ClimbingCatalogueAdapter,
  seed: CatalogueSeed,
  recordedLocations: CatalogueSeed["locations"] = seed.locations,
): Promise<CatalogueSearchResult> {
  return checkedRoutes(adapter, await adapter.search(seed, recordedLocations));
}

function checkedRoutes(adapter: ClimbingCatalogueAdapter, result: CatalogueSearchResult) {
  const found = catalogueSearchResultSchema.parse(result);
  if (found.candidates.some((candidate) => candidate.providerId !== adapter.providerId))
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

type AdapterIdentity = { adapterId: string; providerId: CatalogueProviderId };

function adapterIdentity(adapter: ClimbingCatalogueAdapter): AdapterIdentity {
  return { adapterId: catalogueAdapterId(adapter), providerId: adapter.providerId };
}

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
    const adapterIds = adapters.map((adapter) => catalogueAdapterId(adapter));
    if (adapterIds.some((adapterId) => adapterId.length === 0))
      throw new Error("Climbing catalogue adapter IDs must be non-empty.");
    if (new Set(adapterIds).size !== adapters.length)
      throw new Error("Each climbing catalogue adapter may be configured only once.");
    for (const adapter of adapters) {
      const id = catalogueAdapterId(adapter);
      if (
        catalogueProviderSchema.safeParse(id).success &&
        (id !== adapter.providerId ||
          adapters.some((other) => other !== adapter && other.providerId === id))
      )
        throw new Error("A provider ID can only identify its sole adapter.");
    }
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

  #resolveAdapter(lookupId: string): ClimbingCatalogueAdapter | undefined {
    const byId = this.#adapters.find((adapter) => catalogueAdapterId(adapter) === lookupId);
    if (byId) return byId;
    const byProviderId = this.#adapters.filter((adapter) => adapter.providerId === lookupId);
    if (byProviderId.length === 1) return byProviderId[0];
    if (byProviderId.length > 1)
      throw new Error(`Multiple climbing catalogue adapters match ${lookupId}.`);
    return undefined;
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
    const adapter = this.#resolveAdapter(adapterOrProviderId);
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
    const seed = catalogueSeedSchema.parse(input);
    const nativeAdapters = seed.externalId
      ? this.#adapters.filter((adapter) => adapter.providerId === seed.providerId)
      : [];
    const nativeOutcomes = await Promise.allSettled(
      nativeAdapters.map((adapter) => search(adapter, seed)),
    );
    // Match the final row per native ID used by matchCatalogueCandidates, independently per adapter.
    const observations = nativeOutcomes.flatMap((outcome) =>
      outcome.status === "fulfilled"
        ? outcome.value.candidates
            .filter((candidate) => candidate.externalId === seed.externalId)
            .slice(-1)
        : [],
    );
    const native =
      observations.find((candidate) => catalogueLocalArea(candidate.locations)?.coordinates) ??
      observations.at(-1);
    const otherLocations = observations
      .filter((candidate) => candidate !== native)
      .map((candidate) => candidate.locations);
    // Enrichment is local to this lookup; recorded facts remain unchanged.
    const discoverySeed: CatalogueSeed = native
      ? {
          ...seed,
          name: native.name,
          aliases: [
            ...new Set([
              ...(seed.name ? [seed.name] : []),
              ...(seed.aliases ?? []),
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
        const found =
          nativeOutcome?.status === "fulfilled"
            ? nativeOutcome.value
            : await search(adapter, discoverySeed, seed.locations);
        observeCandidates?.(found.candidates);
        return {
          adapterId: catalogueAdapterId(adapter),
          providerId: adapter.providerId,
          searchComplete: found.complete,
          searchCoverage: found.coverage,
          ...(found.searchArea ? { searchArea: found.searchArea } : {}),
          matches: matchCatalogueCandidates(discoverySeed, found, seed.locations, otherLocations),
        };
      }),
    );
    const sources: CatalogueSourceResult[] = [];
    const failures: CatalogueLookupFailure[] = [];
    for (const [index, adapter] of this.#adapters.entries()) {
      const outcome = outcomes[index];
      if (outcome?.status === "fulfilled") sources.push(outcome.value);
      else if (outcome?.status === "rejected")
        failures.push({
          adapterId: catalogueAdapterId(adapter),
          providerId: adapter.providerId,
          error: outcome.reason,
        });
    }
    if (failures.length) throw new CatalogueSearchError(failures, sources);
    return sources;
  }
}
