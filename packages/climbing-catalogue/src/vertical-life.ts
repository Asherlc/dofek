import { z } from "zod";
import { cataloguePlainText } from "./area-context.ts";
import {
  areaNameSchema,
  type CatalogueAreaContext,
  type CatalogueAreaResult,
  type CatalogueCandidate,
  type CatalogueSearchResult,
  type CatalogueSeed,
  type ClimbingCatalogueAdapter,
  catalogueCandidateSchema,
  nearbySchema,
} from "./contracts.ts";
import { gpsCoordinatesSchema } from "./geometry.ts";
import {
  catalogueAreasAreNearby,
  catalogueLocalArea,
  catalogueNameMatch,
  catalogueSearchNames,
  normalizeCatalogueName,
} from "./matching.ts";
import type { ClimbTick, TickProvider } from "./ticks.ts";

const origin = "https://www.8a.nu";
const api = "https://vlcapi.vertical-life.info";
const slug = z.string().regex(/^[\p{L}\p{N}_+-]+$/u);
const areaSlugSchema = z
  .string()
  .refine((value) => value.split("/").every((part) => slug.safeParse(part).success), {
    message: "Invalid Vertical-Life area path.",
  });
const id = z.number().int().positive();
const climbSchema = z.object({
  zlaggableName: z.string().trim().min(1),
  zlaggableSlug: slug,
  countrySlug: slug,
  countryName: z.string().min(1),
  areaName: z.string().nullish(),
  areaSlug: areaSlugSchema.nullish(),
  cragName: z.string().min(1),
  cragSlug: slug,
  cragId: id,
  sectorName: z.string().min(1),
  sectorSlug: slug,
  sectorId: id,
  category: z.union([z.literal(0), z.literal(1)]),
  difficulty: z.string().nullable(),
});
const hitSchema = climbSchema.extend({ zlaggableId: id, type: z.literal(3) });
const pageSchema = z.object({ items: z.array(hitSchema) });
const areaSearchHitSchema = z.object({
  type: z.literal(0),
  areaId: id,
  areaName: z.string().trim().min(1),
  areaSlug: areaSlugSchema,
  countrySlug: slug,
  countryName: z.string().trim().min(1),
  coordinates: gpsCoordinatesSchema.nullish(),
});
const cragSearchHitSchema = z.object({
  type: z.literal(1),
  cragId: id,
  cragName: z.string().trim().min(1),
  cragSlug: slug,
  countrySlug: slug,
  countryName: z.string().trim().min(1),
  category: z.union([z.literal(0), z.literal(1)]),
  areaName: z.string().trim().min(1).nullish(),
  areaSlug: areaSlugSchema.nullish(),
  coordinates: gpsCoordinatesSchema.nullish(),
});
const areaSearchPageSchema = z.object({
  items: z.array(z.discriminatedUnion("type", [areaSearchHitSchema, cragSearchHitSchema])),
  totalAreas: z.number().int().nonnegative(),
  totalCrags: z.number().int().nonnegative(),
});
const mapPageSchema = z.object({ items: z.array(z.unknown()) });
const mapCragSchema = z.object({
  type: z.literal(0),
  unified_id: id,
  id: id,
  name: z.string().trim().min(1),
  slug: slug,
  category: z.union([z.literal(0), z.literal(1)]),
  country_slug: slug,
  country_name: z.string().trim().min(1),
  area_slug: areaSlugSchema.nullish(),
  area_name: z.string().trim().min(1).nullish(),
  latitude: z.number(),
  longitude: z.number(),
});
const childCragSchema = z.object({
  unifiedId: id,
  cragSlug: slug,
  cragName: z.string().trim().min(1),
  countrySlug: slug,
  countryName: z.string().trim().min(1),
  category: z.union([z.literal(0), z.literal(1)]),
  areaSlug: areaSlugSchema.nullish(),
  areaName: z.string().trim().min(1).nullish(),
});
const childCragPageSchema = z.object({
  items: z.array(childCragSchema),
  pagination: z.object({ hasNext: z.boolean() }),
});
const detailSchema = z.object({ zlaggable: climbSchema.extend({ unifiedId: id }) });
const writeDetailSchema = z.object({
  zlaggable: climbSchema.extend({
    unifiedId: id,
    zlaggableId: id,
    gradeIndex: z.number().int().nonnegative(),
  }),
});
const statisticsSchema = z.object({
  totalZlaggables: z.number().int().nonnegative().nullish(),
  totalAscents: z.number().int().nonnegative().nullish(),
  averageRating: z.number().nonnegative().nullish(),
});
const cragSchema = statisticsSchema.extend({
  unifiedId: id,
  cragSlug: slug,
  cragName: z.string().min(1),
  countrySlug: slug,
  areaSlug: areaSlugSchema.nullable(),
  areaName: z.string().min(1).nullable(),
  category: z.union([z.literal(0), z.literal(1)]),
  location: gpsCoordinatesSchema.nullable(),
  description: z.string().nullish(),
  access: z.string().nullish(),
  topFlags: z.array(z.object({ name: z.string().min(1), count: z.number().int().nonnegative() })),
  totalSectors: z.number().int().nonnegative().nullish(),
});
const areaSchema = statisticsSchema.extend({
  unifiedId: id,
  areaSlug: areaSlugSchema,
  areaName: z.string().min(1),
  countrySlug: slug,
  description: z.string().nullish(),
  totalRoutes: z.number().int().nonnegative().nullish(),
  totalBoulders: z.number().int().nonnegative().nullish(),
});
function context(
  url: string,
  record: z.infer<typeof cragSchema> | z.infer<typeof areaSchema>,
): CatalogueAreaContext {
  return {
    url,
    type: null,
    sections: (["description", "access"] as const).flatMap((sourceKey) => {
      const text = cataloguePlainText(
        sourceKey === "description"
          ? record.description
          : "access" in record
            ? record.access
            : null,
      );
      return text
        ? [
            {
              sourceKey,
              label: sourceKey === "description" ? "Description" : "Access",
              text,
              inheritedFrom: null,
            },
          ]
        : [];
    }),
    tags:
      "topFlags" in record
        ? record.topFlags.map(({ name, count }) => ({
            kind: "other",
            sourceKey: name,
            label: name,
            category: "Style",
            scope: "direct",
            inheritedFrom: null,
            count,
          }))
        : [],
    statistics: [
      { sourceKey: "totalZlaggables", label: "Climbs", value: record.totalZlaggables },
      { sourceKey: "totalAscents", label: "Ascents", value: record.totalAscents },
      { sourceKey: "averageRating", label: "Average rating", value: record.averageRating },
      ...("totalSectors" in record
        ? [{ sourceKey: "totalSectors", label: "Sectors", value: record.totalSectors }]
        : []),
      ...("totalRoutes" in record
        ? [{ sourceKey: "totalRoutes", label: "Routes", value: record.totalRoutes }]
        : []),
      ...("totalBoulders" in record
        ? [{ sourceKey: "totalBoulders", label: "Boulders", value: record.totalBoulders }]
        : []),
    ].flatMap(({ sourceKey, label, value }) =>
      typeof value === "number" ? [{ sourceKey, label, value }] : [],
    ),
  };
}
function areaPath(country: string, area: string): string {
  return `/areas/${encodeURIComponent(country)}/${area.split("/").map(encodeURIComponent).join("/")}`;
}
function cragPath(categoryId: 0 | 1, country: string, crag: string): string {
  const discipline = categoryId === 1 ? "bouldering" : "sportclimbing";
  return `/crags/${discipline}/${encodeURIComponent(country)}/${encodeURIComponent(crag)}`;
}
function areaExternalId(areaId: number, countrySlug: string, areaSlug: string): string {
  return `area:${areaId}:${countrySlug}:${areaSlug}`;
}
function cragExternalId(
  cragId: number,
  categoryId: 0 | 1,
  countrySlug: string,
  cragSlug: string,
): string {
  return `crag:${cragId}:${categoryId}:${countrySlug}:${cragSlug}`;
}
const canonicalId = z.string().regex(/^[1-9]\d*$/);
function areaExternalIdParts(externalId: string) {
  const parsed = z
    .tuple([z.literal("area"), canonicalId, slug, areaSlugSchema])
    .safeParse(externalId.split(":"));
  if (!parsed.success) return null;
  const [, rawId, countrySlug, areaSlug] = parsed.data;
  return { id: Number(rawId), countrySlug, areaSlug };
}
function cragExternalIdParts(externalId: string) {
  const parsed = z
    .tuple([z.literal("crag"), canonicalId, z.enum(["0", "1"]), slug, slug])
    .safeParse(externalId.split(":"));
  if (!parsed.success) return null;
  const [, rawId, categoryId, countrySlug, cragSlug] = parsed.data;
  return {
    id: Number(rawId),
    category: categoryId === "1" ? (1 as const) : (0 as const),
    countrySlug,
    cragSlug,
  };
}
function discoveredCrag(crag: {
  unifiedId: number;
  cragName: string;
  cragSlug: string;
  countrySlug: string;
  countryName: string;
  category: 0 | 1;
  areaName?: string | null;
  coordinates: CatalogueAreaResult["areas"][number]["coordinates"];
}): CatalogueAreaResult["areas"][number] {
  return {
    externalId: cragExternalId(crag.unifiedId, crag.category, crag.countrySlug, crag.cragSlug),
    name: crag.cragName,
    scope: "area",
    coordinates: crag.coordinates,
    url: origin + cragPath(crag.category, crag.countrySlug, crag.cragSlug),
    ancestors: crag.areaName ? [crag.countryName, crag.areaName] : [crag.countryName],
  };
}
function discoveredArea(
  hit: z.infer<typeof areaSearchHitSchema> | z.infer<typeof cragSearchHitSchema>,
): CatalogueAreaResult["areas"][number] {
  if (hit.type === 0)
    return {
      externalId: areaExternalId(hit.areaId, hit.countrySlug, hit.areaSlug),
      name: hit.areaName,
      scope: "area",
      coordinates: hit.coordinates ?? null,
      url: origin + areaPath(hit.countrySlug, hit.areaSlug),
      ancestors: [hit.countryName],
    };
  return discoveredCrag({
    unifiedId: hit.cragId,
    cragName: hit.cragName,
    cragSlug: hit.cragSlug,
    countrySlug: hit.countrySlug,
    countryName: hit.countryName,
    category: hit.category,
    areaName: hit.areaName,
    coordinates: hit.coordinates ?? null,
  });
}
type Climb = z.infer<typeof climbSchema>;

function routePath(climb: Climb): string {
  return `${cragPath(climb.category, climb.countrySlug, climb.cragSlug)}/sectors/${encodeURIComponent(climb.sectorSlug)}/routes/${encodeURIComponent(climb.zlaggableSlug)}`;
}
function validUrlSegment(value: string): boolean {
  try {
    return slug.safeParse(decodeURIComponent(value)).success;
  } catch (error) {
    if (error instanceof URIError) return false;
    throw error;
  }
}
function nativeRoutePath(sourceUrl: string): string | null {
  const url = URL.parse(sourceUrl);
  if (
    !url ||
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/crags\/(bouldering|sportclimbing)\/[\p{L}\p{N}_%+-]+\/[\p{L}\p{N}_%+-]+\/sectors\/[\p{L}\p{N}_%+-]+\/routes\/[\p{L}\p{N}_%+-]+$/u.test(
      url.pathname,
    ) ||
    url.pathname.split("/").some((part) => part !== "" && !validUrlSegment(part))
  )
    return null;
  return url.pathname;
}
function requireNativeRoutePath(sourceUrl: string): string {
  const pathname = nativeRoutePath(sourceUrl);
  if (!pathname) throw new Error("Vertical-Life catalogue source URL must be an 8a.nu route URL.");
  return pathname;
}
async function publicJson(
  fetchFn: typeof fetch,
  path: string,
  requestKind: "catalogue" | "detail",
): Promise<unknown> {
  const response = await fetchFn(api + path, { redirect: "error" });
  if (!response.ok)
    throw new Error(
      requestKind === "catalogue"
        ? `Vertical-Life catalogue request failed (HTTP ${response.status}); retry catalogue enrichment later.`
        : `Vertical-Life detail request failed (HTTP ${response.status}).`,
    );
  if (response.redirected || (response.url && new URL(response.url).origin !== api))
    throw new Error("Vertical-Life catalogue returned an unexpected redirect.");
  return response.json().then(undefined, (cause: unknown) => {
    throw new Error(
      requestKind === "catalogue"
        ? "Vertical-Life catalogue returned malformed JSON; retry later."
        : "Vertical-Life detail returned malformed JSON.",
      { cause },
    );
  });
}
function candidate(climb: Climb, externalId: number): CatalogueCandidate {
  const area = (externalId: string | null, name: string) => ({
    externalId,
    name,
    scope: "area" as const,
    coordinates: null,
  });
  return catalogueCandidateSchema.parse({
    providerId: "eight-a",
    externalId: String(externalId),
    url: origin + routePath(climb),
    name: climb.zlaggableName,
    kind: climb.category === 1 ? "boulder" : "route",
    setting: "outdoor",
    grade: climb.difficulty,
    angle: null,
    tags: [],
    locations: [
      area(climb.countrySlug, climb.countryName),
      ...(climb.areaName ? [area(climb.areaSlug ?? null, climb.areaName)] : []),
      area(String(climb.cragId), climb.cragName),
      ...(climb.sectorName === "Unknown Sector"
        ? []
        : [area(String(climb.sectorId), climb.sectorName)]),
    ],
  });
}

function hitMatchesSeed(names: string[], recordedArea: string | null, hit: Climb): boolean {
  // A hit supplies no aliases, and seed aliases are already in names, so a name
  // comparison here is only ever exact or approximate.
  const local = [hit.areaName, hit.cragName, hit.sectorName]
    .filter((label): label is string => label != null && label !== "Unknown Sector")
    .map((label) => normalizeCatalogueName(label));
  const localAgrees = recordedArea !== null && local.includes(recordedArea);
  if (
    recordedArea !== null &&
    !localAgrees &&
    recordedArea !== normalizeCatalogueName(hit.countryName) &&
    recordedArea !== normalizeCatalogueName(hit.countrySlug)
  )
    return false;
  return names.some((name) => {
    const match = catalogueNameMatch(name, { name: hit.zlaggableName });
    return match === "exact" || (match === "approximate" && localAgrees);
  });
}

/** Public Vertical-Life catalogue, using Dofek's existing 8a.nu provider identity. */
export class VerticalLifeCatalogueAdapter implements ClimbingCatalogueAdapter {
  readonly providerId = "eight-a";
  readonly #fetch: typeof fetch;
  constructor(fetchFn: typeof fetch) {
    this.#fetch = fetchFn;
  }

  async #request(path: string): Promise<unknown> {
    return publicJson(this.#fetch, path, "catalogue");
  }

  async #hydrate(climbs: Map<number, Climb>): Promise<CatalogueCandidate[]> {
    const reads = new Map<string, Promise<unknown>>();
    const read = (path: string) => {
      let result = reads.get(path);
      if (!result) {
        result = this.#request(path);
        reads.set(path, result);
      }
      return result;
    };
    const candidates: CatalogueCandidate[] = [];
    for (const [externalId, climb] of climbs) {
      const parentCragPath = cragPath(climb.category, climb.countrySlug, climb.cragSlug);
      const { crag } = z
        .object({ crag: cragSchema })
        .parse(await read(`/outdoor/v1/web${parentCragPath}`));
      if (
        crag.unifiedId !== climb.cragId ||
        crag.cragSlug !== climb.cragSlug ||
        crag.countrySlug !== climb.countrySlug ||
        crag.category !== climb.category ||
        (climb.areaSlug != null && crag.areaSlug != null && crag.areaSlug !== climb.areaSlug)
      )
        throw new Error("Vertical-Life catalogue crag identity does not match the climb's parent.");
      let parent: z.infer<typeof areaSchema> | undefined;
      let parentPath: string | undefined;
      if (crag.areaSlug) {
        parentPath = areaPath(crag.countrySlug, crag.areaSlug);
        const { area } = z
          .object({ area: areaSchema })
          .parse(await read(`/collection/v1/web${parentPath}`));
        if (area.countrySlug !== crag.countrySlug || area.areaSlug !== crag.areaSlug)
          throw new Error(
            "Vertical-Life catalogue area identity does not match the crag's parent.",
          );
        parent = area;
      }
      const enriched = candidate(
        { ...climb, areaSlug: crag.areaSlug, areaName: parent?.areaName ?? crag.areaName },
        externalId,
      );
      const cragLocation = enriched.locations[parent || crag.areaName ? 2 : 1];
      if (cragLocation) {
        cragLocation.coordinates = crag.location;
        cragLocation.context = context(origin + parentCragPath, crag);
      }
      if (parent && parentPath) {
        const location = enriched.locations[1];
        if (location) location.context = context(origin + parentPath, parent);
      }
      candidates.push(catalogueCandidateSchema.parse(enriched));
    }
    return candidates;
  }

  async search(
    seed: CatalogueSeed,
    recordedLocations: CatalogueSeed["locations"] = seed.locations,
  ): Promise<CatalogueSearchResult> {
    if (seed.providerId === this.providerId && seed.sourceUrl) {
      const pathname = requireNativeRoutePath(seed.sourceUrl);
      const { zlaggable } = detailSchema.parse(await this.#request(`/outdoor/v1/web${pathname}`));
      if (seed.externalId && String(zlaggable.unifiedId) !== seed.externalId)
        throw new Error("Vertical-Life catalogue detail ID does not match the recorded climb.");
      return {
        candidates: await this.#hydrate(new Map([[zlaggable.unifiedId, zlaggable]])),
        complete: true,
      };
    }
    const names = catalogueSearchNames(seed);
    const pending = names.map((name) => ({ name, page: 0, seen: new Set<number>() }));
    if (!pending.length) return { candidates: [], complete: false };
    const recorded = catalogueLocalArea(recordedLocations)?.name;
    const recordedArea = recorded ? normalizeCatalogueName(recorded) || null : null;
    const candidates = new Map<number, Climb>();
    let partial = false;
    for (let request = 0; request < 3 && pending.length; request++) {
      const current = pending.shift();
      if (!current) break;
      const params = new URLSearchParams({
        query: current.name,
        pageIndex: String(current.page),
        pageSize: "20",
        "entityTypes[]": "3",
      });
      const { items } = pageSchema.parse(
        await this.#request(`/collection/v1/web/search?${params}`),
      );
      let repeated = false;
      for (const item of items) {
        if (current.seen.has(item.zlaggableId)) {
          repeated = true;
          continue;
        }
        current.seen.add(item.zlaggableId);
        const identified =
          (seed.providerId === this.providerId && seed.externalId === String(item.zlaggableId)) ||
          seed.references?.some(
            (reference) =>
              reference.providerId === this.providerId &&
              reference.externalId === String(item.zlaggableId),
          );
        if (identified || hitMatchesSeed(names, recordedArea, item))
          candidates.set(item.zlaggableId, item);
      }
      current.page++;
      if (repeated) partial = true;
      else if (items.length >= 20) pending.push(current);
    }
    return {
      candidates: await this.#hydrate(candidates),
      complete: !partial && pending.length === 0,
    };
  }

  async searchAreas(name: string): Promise<CatalogueAreaResult> {
    const query = areaNameSchema.parse(name);
    const params = new URLSearchParams({
      query,
      pageIndex: "0",
      pageSize: "25",
    });
    params.append("entityTypes[]", "0");
    params.append("entityTypes[]", "1");
    const page = areaSearchPageSchema.parse(
      await this.#request(`/collection/v1/web/search?${params}`),
    );
    const areas = new Map<string, CatalogueAreaResult["areas"][number]>();
    for (const hit of page.items) {
      const area = discoveredArea(hit);
      if (!areas.has(area.externalId)) areas.set(area.externalId, area);
      if (areas.size === 25) break;
    }
    const unique = areas.size === page.items.length;
    return {
      areas: [...areas.values()],
      complete:
        unique && page.items.length <= 25 && areas.size === page.totalAreas + page.totalCrags,
    };
  }

  async searchNearby(
    latitude: number,
    longitude: number,
    radiusMeters: number,
  ): Promise<CatalogueAreaResult> {
    nearbySchema.parse({ latitude, longitude, radiusMeters });
    const latitudeDelta = radiusMeters / 111_320;
    const longitudeDelta = latitudeDelta / Math.cos((latitude * Math.PI) / 180);
    const params = new URLSearchParams({
      south_west_latitude: String(Math.max(-90, latitude - latitudeDelta)),
      south_west_longitude: String(Math.max(-180, longitude - longitudeDelta)),
      north_east_latitude: String(Math.min(90, latitude + latitudeDelta)),
      north_east_longitude: String(Math.min(180, longitude + longitudeDelta)),
      zoom: "14",
      page_index: "0",
      page_size: "50",
    });
    const page = mapPageSchema.parse(await this.#request(`/collection/v1/web/map/items?${params}`));
    const areas = new Map<string, CatalogueAreaResult["areas"][number]>();
    for (const item of page.items) {
      if (!item || typeof item !== "object" || !("unified_id" in item) || !("type" in item))
        continue;
      if (item.type !== 0) continue;
      const crag = mapCragSchema.parse(item);
      if (crag.unified_id !== crag.id)
        throw new Error("Vertical-Life map crag identity does not match.");
      const area = discoveredCrag({
        unifiedId: crag.unified_id,
        cragName: crag.name,
        cragSlug: crag.slug,
        countrySlug: crag.country_slug,
        countryName: crag.country_name,
        category: crag.category,
        areaName: crag.area_name,
        coordinates: gpsCoordinatesSchema.parse({
          latitude: crag.latitude,
          longitude: crag.longitude,
        }),
      });
      if (
        catalogueAreasAreNearby(area, { coordinates: { latitude, longitude } }, radiusMeters) &&
        !areas.has(area.externalId)
      )
        areas.set(area.externalId, area);
      if (areas.size === 25) break;
    }
    return { areas: [...areas.values()], complete: false };
  }

  async getAreaRoutes(
    areaId: string,
    options?: { includeChildren?: boolean },
  ): Promise<CatalogueSearchResult> {
    const area = areaExternalIdParts(areaId);
    if (area) return this.#areaRoutes(areaId, area, options);
    const crag = cragExternalIdParts(areaId);
    if (crag) return this.#cragRoutes(areaId, crag);
    throw new Error("Vertical-Life area ID must be a namespaced area or crag ID.");
  }

  async #areaRoutes(
    areaId: string,
    parsed: { id: number; countrySlug: string; areaSlug: string },
    options?: { includeChildren?: boolean },
  ): Promise<CatalogueSearchResult> {
    const { area } = z
      .object({ area: areaSchema })
      .parse(
        await this.#request(`/collection/v1/web${areaPath(parsed.countrySlug, parsed.areaSlug)}`),
      );
    if (
      area.unifiedId !== parsed.id ||
      area.countrySlug !== parsed.countrySlug ||
      area.areaSlug !== parsed.areaSlug
    )
      throw new Error("Vertical-Life catalogue area identity does not match the requested area.");
    const searchArea = {
      externalId: areaId,
      name: area.areaName,
      scope: "area" as const,
      coordinates: null,
    };
    if (!options?.includeChildren) return { candidates: [], complete: false, searchArea };
    const params = new URLSearchParams({
      pageIndex: "0",
      sortField: "totalascents",
      category: "69",
      order: "desc",
      countrySlug: parsed.countrySlug,
      areaSlug: parsed.areaSlug,
    });
    const page = childCragPageSchema.parse(await this.#request(`/outdoor/v1/web/crags?${params}`));
    const children = new Map<string, CatalogueAreaResult["areas"][number]>();
    let dropped = false;
    for (const crag of page.items) {
      if (crag.countrySlug !== parsed.countrySlug || crag.areaSlug !== parsed.areaSlug) {
        dropped = true;
        continue;
      }
      const child = discoveredCrag({
        ...crag,
        areaName: crag.areaName ?? area.areaName,
        coordinates: null,
      });
      if (children.has(child.externalId)) dropped = true;
      else children.set(child.externalId, child);
    }
    return {
      candidates: [],
      complete: false,
      searchArea,
      childAreas: {
        areas: [...children.values()],
        complete: !dropped && !page.pagination.hasNext,
      },
    };
  }

  async #cragRoutes(
    areaId: string,
    parsed: { id: number; category: 0 | 1; countrySlug: string; cragSlug: string },
  ): Promise<CatalogueSearchResult> {
    const { crag } = z
      .object({ crag: cragSchema })
      .parse(
        await this.#request(
          `/outdoor/v1/web${cragPath(parsed.category, parsed.countrySlug, parsed.cragSlug)}`,
        ),
      );
    if (
      crag.unifiedId !== parsed.id ||
      crag.category !== parsed.category ||
      crag.countrySlug !== parsed.countrySlug ||
      crag.cragSlug !== parsed.cragSlug
    )
      throw new Error("Vertical-Life catalogue crag identity does not match the requested crag.");
    const params = new URLSearchParams({
      query: crag.cragName,
      pageIndex: "0",
      pageSize: "20",
      "entityTypes[]": "3",
    });
    const { items } = pageSchema.parse(await this.#request(`/collection/v1/web/search?${params}`));
    const climbs = new Map<number, Climb>();
    for (const item of items) {
      if (
        item.cragId !== crag.unifiedId ||
        item.category !== crag.category ||
        item.countrySlug !== crag.countrySlug ||
        item.cragSlug !== crag.cragSlug
      )
        continue;
      if (!climbs.has(item.zlaggableId)) climbs.set(item.zlaggableId, item);
    }
    return {
      candidates: [...climbs.entries()].map(([externalId, climb]) => candidate(climb, externalId)),
      complete: false,
      searchArea: {
        externalId: areaId,
        name: crag.cragName,
        scope: "area",
        coordinates: crag.location,
      },
    };
  }
}

const tickSchema = z.object({
  climbId: z.string().trim().min(1),
  name: z.string().trim().min(1),
  date: z.iso.date(),
  discipline: z.enum(["lead", "top-rope", "boulder"]),
  outcome: z.enum(["Attempt", "Redpoint", "Flash", "Onsight", "Repeat"]),
  grade: z.string().optional(),
  notes: z.string().optional(),
});

const outcomeType = {
  Attempt: "go",
  Redpoint: "rp",
  Flash: "f",
  Onsight: "os",
  Repeat: "rp",
} as const;

export class VerticalLifeTicks implements TickProvider {
  readonly providerId = "eight-a";
  readonly #routeUrl: (externalId: string) => string | null;
  readonly #request: typeof fetch;

  constructor(config: { routeUrl: (externalId: string) => string | null; request: typeof fetch }) {
    this.#routeUrl = config.routeUrl;
    this.#request = config.request;
  }

  routeUrl(externalId: string): string | null {
    const resolved = this.#routeUrl(externalId);
    if (!resolved) return null;
    return nativeRoutePath(resolved) ? resolved : null;
  }

  async post(input: ClimbTick): Promise<string> {
    const tick = tickSchema.parse(input);
    const url = this.#routeUrl(tick.climbId);
    if (!url) throw new Error("Vertical-Life route URL is not configured for this climb.");
    const pathname = requireNativeRoutePath(url);
    const { zlaggable } = writeDetailSchema.parse(
      await publicJson(fetch, `/outdoor/v1/web${pathname}`, "detail"),
    );
    if (String(zlaggable.unifiedId) !== tick.climbId)
      throw new Error("Vertical-Life detail ID does not match the recorded climb.");
    if ((zlaggable.category === 1) !== (tick.discipline === "boulder"))
      throw new Error("Vertical-Life route category does not match the tick discipline.");

    const type = tick.discipline === "top-rope" ? "tr" : outcomeType[tick.outcome];
    const body = {
      zlaggable: {
        category: zlaggable.category,
        areaName: zlaggable.areaName,
        areaSlug: zlaggable.areaSlug,
        areaIsNew: false,
        countrySlug: zlaggable.countrySlug,
        cragSlug: zlaggable.cragSlug,
        cragName: zlaggable.cragName,
        cragIsNew: false,
        sectorSlug: zlaggable.sectorSlug,
        sectorName: zlaggable.sectorName,
        sectorIsNew: false,
        zlaggableId: zlaggable.zlaggableId,
        zlaggableSlug: zlaggable.zlaggableSlug,
        zlaggableName: zlaggable.zlaggableName,
        zlaggableIsNew: false,
        zlaggableIsBoltedByMe: false,
      },
      ascent: {
        ascentId: 0,
        platform: "eight_a",
        type,
        subType: tick.discipline === "top-rope" ? outcomeType[tick.outcome] : null,
        tries: type === "rp" || type === "go" ? 0 : null,
        date: `${tick.date}T12:00:00.000Z`,
        comment: tick.notes ?? "",
        isPrivateComment: Boolean(tick.notes),
        isPublicComment: false,
        repeat: tick.outcome === "Repeat",
        duplicate: false,
        traditional: false,
        rating: 0,
        recommend: false,
        typeOfClimbing: {
          athletic: false,
          cruxy: false,
          sloper: false,
          crimpy: false,
          technical: false,
          endurance: false,
        },
        steepness: { overhang: false, vertical: false, slab: false, roof: false },
        routeFeatures: {
          morpho: false,
          crack: false,
          pinches: false,
          pockets: false,
          sharpRock: false,
          polished: false,
          rainSafe: false,
          oftenWet: false,
        },
        safetyIssues: {
          badAnchor: false,
          badBolts: false,
          highFirstBolt: false,
          looseRock: false,
          badClippingPosition: false,
          reboltedByMe: false,
          anchorReplacedByMe: false,
        },
        safety: 2,
        gradeProposal: {
          isHard: false,
          isSoft: false,
          refinement: "",
          gradeIndex: zlaggable.gradeIndex,
        },
        Chipped: false,
        NoScore: false,
        firstAscent: false,
        withKneepad: false,
        project: false,
      },
    };
    const response = await this.#request(
      "https://www.8a.nu/api/unification/collection/v1/web/ascents/outdoor",
      {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) throw new Error(`Vertical-Life tick post failed (HTTP ${response.status}).`);
    const receipt = z.object({ ascentId: id }).parse(await response.json());
    return String(receipt.ascentId);
  }
}
