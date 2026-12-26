import {
  type CatalogueProviderId,
  type ClimbingCatalogueAdapter,
  catalogueAdapterId,
  catalogueProviderSchema,
} from "./contracts.ts";
export type AdapterIdentity = { adapterId: string; providerId: CatalogueProviderId };

export function adapterIdentity(adapter: ClimbingCatalogueAdapter): AdapterIdentity {
  return { adapterId: catalogueAdapterId(adapter), providerId: adapter.providerId };
}

export function validateAdapters(adapters: readonly ClimbingCatalogueAdapter[]) {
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
}
export function resolveAdapter(
  adapters: readonly ClimbingCatalogueAdapter[],
  lookupId: string,
): ClimbingCatalogueAdapter | undefined {
  const byId = adapters.find((adapter) => catalogueAdapterId(adapter) === lookupId);
  if (byId) return byId;
  const byProviderId = adapters.filter((adapter) => adapter.providerId === lookupId);
  if (byProviderId.length === 1) return byProviderId[0];
  if (byProviderId.length > 1)
    throw new Error(`Multiple climbing catalogue adapters match ${lookupId}.`);
  return undefined;
}
