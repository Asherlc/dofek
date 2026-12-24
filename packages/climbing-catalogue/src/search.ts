import {
  areaNameSchema,
  type CatalogueAreaResult,
  type CatalogueCandidate,
  type CatalogueProviderId,
  type CatalogueSearchResult,
  type CatalogueSeed,
  type CatalogueSourceResult,
  type ClimbingCatalogueAdapter,
  catalogueSearchResultSchema,
  catalogueSeedSchema,
  nearbySchema,
  validateAreaResult,
} from "./contracts.ts";
import { matchCatalogueCandidates } from "./matching.ts";

/** Failed sources stay observable while callers retain the sources that succeeded. */
export class CatalogueSearchError extends AggregateError {
  readonly sources: CatalogueSourceResult[];
  readonly failures: { providerId: CatalogueProviderId; error: unknown }[];

  constructor(
    failures: { providerId: CatalogueProviderId; error: unknown }[],
    sources: CatalogueSourceResult[],
  ) {
    super(
      failures.map(({ error }) => error),
      failures
        .map(
          ({ providerId, error }) =>
            `${providerId}: ${error instanceof Error ? error.message.replace(/\s+/g, " ").trim() : "Catalogue lookup failed. Try refreshing again."}`,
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
  return found;
}

export type DiscoveryResult<Result> = { providerId: CatalogueProviderId } & (
  | ({ status: "ok" } & Result)
  | { status: "unsupported" }
  | { status: "failed"; error: unknown }
);

async function discover<Result>(
  providerId: CatalogueProviderId,
  lookup: () => Promise<Result> | undefined,
): Promise<DiscoveryResult<Result>> {
  try {
    const pending = lookup();
    if (!pending) return { providerId, status: "unsupported" };
    return { ...(await pending), providerId, status: "ok" };
  } catch (error) {
    return { providerId, status: "failed", error };
  }
}

/** Native-first cross-provider discovery; never mutates or persists the recorded seed. */
export class ClimbingCatalogueSearch {
  readonly #adapters: readonly ClimbingCatalogueAdapter[];
  constructor(adapters: readonly ClimbingCatalogueAdapter[]) {
    if (new Set(adapters.map((adapter) => adapter.providerId)).size !== adapters.length)
      throw new Error("Each climbing catalogue provider may be configured only once.");
    this.#adapters = [...adapters];
  }
  #areas(lookup: (adapter: ClimbingCatalogueAdapter) => Promise<CatalogueAreaResult> | undefined) {
    return Promise.all(
      this.#adapters.map((adapter) =>
        discover(adapter.providerId, () =>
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
    providerId: CatalogueProviderId,
    areaId: string,
    options?: { includeChildren?: boolean; expectedChildAreasCount?: number },
  ): Promise<DiscoveryResult<CatalogueSearchResult>> {
    const adapter = this.#adapters.find((source) => source.providerId === providerId);
    return discover(providerId, () =>
      adapter?.getAreaRoutes?.(areaId, options).then((result) => {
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
            areas: unique.slice(0, 200),
            complete:
              childAreas.complete &&
              childAreas.areas.length <= 200 &&
              unique.length === childAreas.areas.length,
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
    const nativeAdapter = seed.externalId
      ? this.#adapters.find((adapter) => adapter.providerId === seed.providerId)
      : undefined;
    const [nativeOutcome] = await Promise.allSettled(
      nativeAdapter ? [search(nativeAdapter, seed)] : [],
    );
    const nativeFound = nativeOutcome?.status === "fulfilled" ? nativeOutcome.value : undefined;
    const native = nativeFound?.candidates
      .filter((candidate) => candidate.externalId === seed.externalId)
      .at(-1);
    // Enrichment is local to this lookup; recorded facts remain unchanged.
    const discoverySeed: CatalogueSeed = native
      ? {
          ...seed,
          name: native.name,
          aliases: [
            ...new Set([
              ...(seed.name ? [seed.name] : []),
              ...(seed.aliases ?? []),
              ...(native.aliases ?? []),
            ]),
          ],
          references: [
            ...new Map(
              [...(seed.references ?? []), ...(native.references ?? [])].map((reference) => [
                `${reference.providerId}:${reference.externalId}`,
                reference,
              ]),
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
        if (adapter === nativeAdapter && nativeOutcome?.status === "rejected")
          throw nativeOutcome.reason;
        const found =
          adapter === nativeAdapter && nativeFound
            ? nativeFound
            : await search(adapter, discoverySeed, seed.locations);
        observeCandidates?.(found.candidates);
        return {
          providerId: adapter.providerId,
          searchComplete: found.complete,
          ...(found.searchArea ? { searchArea: found.searchArea } : {}),
          matches: matchCatalogueCandidates(discoverySeed, found, seed.locations),
        };
      }),
    );
    const sources: CatalogueSourceResult[] = [];
    const failures: { providerId: CatalogueProviderId; error: unknown }[] = [];
    for (const [index, adapter] of this.#adapters.entries()) {
      const outcome = outcomes[index];
      if (outcome?.status === "fulfilled") sources.push(outcome.value);
      else if (outcome?.status === "rejected")
        failures.push({ providerId: adapter.providerId, error: outcome.reason });
    }
    if (failures.length) throw new CatalogueSearchError(failures, sources);
    return sources;
  }
}
