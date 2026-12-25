import { z } from "zod";
import {
  areaNameSchema,
  type CatalogueAreaResult,
  type CatalogueSearchResult,
  coverageResult,
  nearbySchema,
} from "./contracts.ts";
import { gpsCoordinatesSchema } from "./geometry.ts";
import { catalogueAreasAreNearby } from "./matching.ts";
import { isUsStateName } from "./us-states.ts";

export const origin = "https://www.8a.nu";
export const slug = z.string().regex(/^[\p{L}\p{N}_+-]+$/u);
export const areaSlugSchema = z
  .string()
  .refine((value) => value.split("/").every((part) => slug.safeParse(part).success), {
    message: "Invalid Vertical-Life area path.",
  });
export const id = z.number().int().positive();
const earthRadiusMetres = 6_371_000;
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
const mapPageSize = 50;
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
const statisticsSchema = z.object({
  totalZlaggables: z.number().int().nonnegative().nullish(),
  totalAscents: z.number().int().nonnegative().nullish(),
  averageRating: z.number().nonnegative().nullish(),
});
export const cragSchema = statisticsSchema.extend({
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
export const areaSchema = statisticsSchema.extend({
  unifiedId: id,
  areaSlug: areaSlugSchema,
  areaName: z.string().min(1),
  countrySlug: slug,
  description: z.string().nullish(),
  totalRoutes: z.number().int().nonnegative().nullish(),
  totalBoulders: z.number().int().nonnegative().nullish(),
});

export function areaPath(country: string, area: string): string {
  return `/areas/${encodeURIComponent(country)}/${area.split("/").map(encodeURIComponent).join("/")}`;
}
export function cragPath(categoryId: 0 | 1, country: string, crag: string): string {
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
export function areaExternalIdParts(externalId: string) {
  const parsed = z
    .tuple([z.literal("area"), canonicalId, slug, areaSlugSchema])
    .safeParse(externalId.split(":"));
  if (!parsed.success) return null;
  const [, rawId, countrySlug, areaSlug] = parsed.data;
  return { id: Number(rawId), countrySlug, areaSlug };
}
export function cragExternalIdParts(externalId: string) {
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
      ...(isUsStateName(hit.areaName) &&
      hit.countryName === "United States of America" &&
      !hit.areaSlug.includes("/")
        ? { regionKind: "us-state" as const }
        : {}),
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

type MapBox = { south: number; west: number; north: number; east: number };
type CatalogueRequest = (path: string) => Promise<unknown>;

function nearbyMapBoxes(latitude: number, longitude: number, radiusMeters: number): MapBox[] {
  const angular = radiusMeters / earthRadiusMetres;
  const latitudeDelta = (angular * 180) / Math.PI;
  const south = Math.max(-90, latitude - latitudeDelta);
  const north = Math.min(90, latitude + latitudeDelta);
  const longitudeRatio = Math.sin(angular) / Math.cos((latitude * Math.PI) / 180);
  if (
    south <= -90 ||
    north >= 90 ||
    !Number.isFinite(longitudeRatio) ||
    Math.abs(longitudeRatio) >= 1
  )
    return [{ south, west: -180, north, east: 180 }];
  const longitudeDelta = (Math.asin(longitudeRatio) * 180) / Math.PI;
  const west = longitude - longitudeDelta;
  const east = longitude + longitudeDelta;
  if (west < -180)
    return [
      { south, west: west + 360, north, east: 180 },
      { south, west: -180, north, east },
    ];
  if (east > 180)
    return [
      { south, west, north, east: 180 },
      { south, west: -180, north, east: east - 360 },
    ];
  return [{ south, west, north, east }];
}

function mapItemsPath(box: MapBox): string {
  const params = new URLSearchParams({
    south_west_latitude: String(box.south),
    south_west_longitude: String(box.west),
    north_east_latitude: String(box.north),
    north_east_longitude: String(box.east),
    zoom: "14",
    page_index: "0",
    page_size: String(mapPageSize),
  });
  return `/collection/v1/web/map/items?${params}`;
}

export async function searchVerticalLifeAreas(
  request: CatalogueRequest,
  name: string,
): Promise<CatalogueAreaResult> {
  const query = areaNameSchema.parse(name);
  const params = new URLSearchParams({
    query,
    pageIndex: "0",
    pageSize: "25",
  });
  params.append("entityTypes[]", "0");
  params.append("entityTypes[]", "1");
  const page = areaSearchPageSchema.parse(await request(`/collection/v1/web/search?${params}`));
  const areas = new Map<string, CatalogueAreaResult["areas"][number]>();
  for (const hit of page.items) {
    const area = discoveredArea(hit);
    if (!areas.has(area.externalId)) areas.set(area.externalId, area);
    if (areas.size === 25) break;
  }
  const unique = areas.size === page.items.length;
  const complete =
    unique && page.items.length <= 25 && areas.size === page.totalAreas + page.totalCrags;
  return {
    areas: [...areas.values()],
    ...coverageResult(complete ? "confirmed" : "truncated"),
  };
}

export async function searchVerticalLifeNearby(
  request: CatalogueRequest,
  latitude: number,
  longitude: number,
  radiusMeters: number,
): Promise<CatalogueAreaResult> {
  nearbySchema.parse({ latitude, longitude, radiusMeters });
  const areas = new Map<string, CatalogueAreaResult["areas"][number]>();
  let fullPage = false;
  for (const box of nearbyMapBoxes(latitude, longitude, radiusMeters)) {
    const page = mapPageSchema.parse(await request(mapItemsPath(box)));
    if (page.items.length >= mapPageSize) fullPage = true;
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
      if (areas.size === 25) {
        return { areas: [...areas.values()], ...coverageResult("truncated") };
      }
    }
  }
  return {
    areas: [...areas.values()],
    ...coverageResult(fullPage ? "truncated" : "unverified"),
  };
}

export async function readVerticalLifeAreaRoutes(
  request: CatalogueRequest,
  areaId: string,
  parsed: { id: number; countrySlug: string; areaSlug: string },
  options?: { includeChildren?: boolean },
): Promise<CatalogueSearchResult> {
  const { area } = z
    .object({ area: areaSchema })
    .parse(await request(`/collection/v1/web${areaPath(parsed.countrySlug, parsed.areaSlug)}`));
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
  if (!options?.includeChildren)
    return { candidates: [], ...coverageResult("unverified"), searchArea };
  const params = new URLSearchParams({
    pageIndex: "0",
    sortField: "totalascents",
    category: "69",
    order: "desc",
    countrySlug: parsed.countrySlug,
    areaSlug: parsed.areaSlug,
  });
  const page = childCragPageSchema.parse(await request(`/outdoor/v1/web/crags?${params}`));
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
    ...coverageResult("unverified"),
    searchArea,
    childAreas: {
      areas: [...children.values()],
      ...coverageResult(dropped || page.pagination.hasNext ? "truncated" : "confirmed"),
    },
  };
}
