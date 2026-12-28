import { z } from "zod";
import { cataloguePlainText } from "./area-context.ts";
import {
  type CatalogueAreaContext,
  type CatalogueAreaResult,
  type CatalogueCandidate,
  type CatalogueDetails,
  type CatalogueSearchResult,
  type CatalogueSeed,
  type CatalogueTarget,
  type ClimbingCatalogueAdapter,
  catalogueCandidateSchema,
  coverageResult,
} from "./contracts.ts";
import {
  catalogueLocalArea,
  catalogueNameMatch,
  catalogueSearchNames,
  normalizeCatalogueName,
} from "./matching.ts";
import { interruptSearch } from "./search.ts";
import type { ClimbTick, TickProvider } from "./ticks.ts";
import {
  areaExternalIdParts,
  areaPath,
  areaSchema,
  areaSlugSchema,
  cragExternalIdParts,
  cragPath,
  cragSchema,
  id,
  origin,
  readVerticalLifeAreaRoutes,
  searchVerticalLifeAreas,
  searchVerticalLifeNearby,
  slug,
} from "./vertical-life-areas.ts";

const api = "https://vlcapi.vertical-life.info";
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
const detailSchema = z.object({ zlaggable: climbSchema.extend({ unifiedId: id }) });
const writeDetailSchema = z.object({
  zlaggable: climbSchema.extend({
    unifiedId: id,
    zlaggableId: id,
    gradeIndex: z.number().int().nonnegative(),
  }),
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
function attachLoadedCrag(
  enriched: CatalogueCandidate,
  crag: z.infer<typeof cragSchema>,
  parentCragPath: string,
  parent?: z.infer<typeof areaSchema>,
  parentPath?: string,
): CatalogueCandidate {
  const cragLocation = enriched.locations[parent || crag.areaName ? 2 : 1];
  if (cragLocation) {
    cragLocation.coordinates = crag.location;
    cragLocation.context = context(origin + parentCragPath, crag);
  }
  if (parent && parentPath) {
    const location = enriched.locations[1];
    if (location) location.context = context(origin + parentPath, parent);
  }
  return catalogueCandidateSchema.parse(enriched);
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

  async #hydrate(
    climbs: Map<number, Climb>,
    evidence?: CatalogueCandidate[],
  ): Promise<CatalogueCandidate[]> {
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
    try {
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
          throw new Error(
            "Vertical-Life catalogue crag identity does not match the climb's parent.",
          );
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
        candidates.push(
          attachLoadedCrag(
            candidate(
              { ...climb, areaSlug: crag.areaSlug, areaName: parent?.areaName ?? crag.areaName },
              externalId,
            ),
            crag,
            parentCragPath,
            parent,
            parentPath,
          ),
        );
      }
    } catch (error) {
      interruptSearch(error, candidates, evidence);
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
        ...(!seed.externalId ? { resolvedSourceId: String(zlaggable.unifiedId) } : {}),
        ...coverageResult("confirmed"),
      };
    }
    const names = catalogueSearchNames(seed);
    const pending = names.map((name) => ({ name, page: 0, seen: new Set<number>() }));
    if (!pending.length) return { candidates: [], ...coverageResult("unverified") };
    const recorded = catalogueLocalArea(recordedLocations)?.name;
    const recordedArea = recorded ? normalizeCatalogueName(recorded) || null : null;
    const candidates = new Map<number, Climb>();
    const evidence: CatalogueCandidate[] = [];
    let partial = false;
    try {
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
          if (current.seen.has(item.zlaggableId)) repeated = true;
          current.seen.add(item.zlaggableId);
          const previous = candidates.get(item.zlaggableId);
          if (previous && JSON.stringify(previous) !== JSON.stringify(item)) {
            repeated = true;
            evidence.push(candidate(item, item.zlaggableId));
            continue;
          }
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
    } catch (error) {
      interruptSearch(error, await this.#hydrate(candidates, evidence), evidence);
    }
    return {
      candidates: await this.#hydrate(candidates, evidence),
      ...(evidence.length ? { evidence } : {}),
      ...coverageResult(partial || pending.length > 0 ? "truncated" : "confirmed"),
    };
  }

  async getDetails(target: CatalogueTarget): Promise<CatalogueDetails> {
    if (target.scope === "climb") {
      const path = requireNativeRoutePath(target.url ?? "");
      const { zlaggable: route } = z
        .object({
          zlaggable: detailSchema.shape.zlaggable.extend({
            galleryImagesAmount: z.number().int().nonnegative().nullish(),
            averageRating: z.number().nullish(),
          }),
        })
        .parse(await this.#request(`/outdoor/v1/web${path}`));
      if (String(route.unifiedId) !== target.id) throw new Error("Unexpected Vertical-Life route.");
      return {
        name: route.zlaggableName,
        url: origin + routePath(route),
        grade: route.difficulty,
        photoCount: route.galleryImagesAmount,
        rating: route.averageRating,
      };
    }
    const area = areaExternalIdParts(target.id);
    const image = {
      image: z.httpUrl().nullish(),
      galleryImagesAmount: z.number().int().nonnegative().nullish(),
    };
    if (area) {
      const path = areaPath(area.countrySlug, area.areaSlug);
      const record = z
        .object({ area: areaSchema.extend(image) })
        .parse(await this.#request(`/collection/v1/web${path}`)).area;
      if (
        record.unifiedId !== area.id ||
        record.countrySlug !== area.countrySlug ||
        record.areaSlug !== area.areaSlug
      )
        throw new Error("Unexpected Vertical-Life area.");
      return {
        name: record.areaName,
        url: origin + path,
        sections: context(origin + path, record).sections,
        photos: record.image ? [{ url: record.image }] : [],
        photoCount: record.galleryImagesAmount,
        rating: record.averageRating,
      };
    }
    const crag = cragExternalIdParts(target.id);
    if (!crag) throw new Error("Invalid Vertical-Life crag.");
    const path = cragPath(crag.category, crag.countrySlug, crag.cragSlug);
    const record = z
      .object({ crag: cragSchema.extend(image) })
      .parse(await this.#request(`/outdoor/v1/web${path}`)).crag;
    if (
      record.unifiedId !== crag.id ||
      record.countrySlug !== crag.countrySlug ||
      record.cragSlug !== crag.cragSlug ||
      record.category !== crag.category
    )
      throw new Error("Unexpected Vertical-Life crag.");
    return {
      name: record.cragName,
      url: origin + path,
      sections: context(origin + path, record).sections,
      photos: record.image ? [{ url: record.image }] : [],
      photoCount: record.galleryImagesAmount,
      rating: record.averageRating,
    };
  }
  async searchAreas(name: string): Promise<CatalogueAreaResult> {
    return searchVerticalLifeAreas((path) => this.#request(path), name);
  }

  async searchNearby(
    latitude: number,
    longitude: number,
    radiusMeters: number,
  ): Promise<CatalogueAreaResult> {
    return searchVerticalLifeNearby(
      (path) => this.#request(path),
      latitude,
      longitude,
      radiusMeters,
    );
  }

  async getAreaRoutes(
    areaId: string,
    options?: { includeChildren?: boolean },
  ): Promise<CatalogueSearchResult> {
    const area = areaExternalIdParts(areaId);
    if (area)
      return readVerticalLifeAreaRoutes((path) => this.#request(path), areaId, area, options);
    const crag = cragExternalIdParts(areaId);
    if (crag) return this.#cragRoutes(areaId, crag);
    throw new Error("Vertical-Life area ID must be a namespaced area or crag ID.");
  }

  async #cragRoutes(
    areaId: string,
    parsed: { id: number; category: 0 | 1; countrySlug: string; cragSlug: string },
  ): Promise<CatalogueSearchResult> {
    const parentCragPath = cragPath(parsed.category, parsed.countrySlug, parsed.cragSlug);
    const { crag } = z
      .object({ crag: cragSchema })
      .parse(await this.#request(`/outdoor/v1/web${parentCragPath}`));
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
    let repeated = false;
    for (const item of items) {
      if (
        item.cragId !== crag.unifiedId ||
        item.category !== crag.category ||
        item.countrySlug !== crag.countrySlug ||
        item.cragSlug !== crag.cragSlug
      )
        continue;
      if (climbs.has(item.zlaggableId)) repeated = true;
      else climbs.set(item.zlaggableId, item);
    }
    return {
      candidates: [...climbs.entries()].map(([externalId, climb]) => {
        const areaName = crag.areaName ?? climb.areaName ?? null;
        return attachLoadedCrag(
          candidate({ ...climb, areaSlug: crag.areaSlug, areaName }, externalId),
          { ...crag, areaName },
          parentCragPath,
        );
      }),
      ...coverageResult(repeated || items.length >= 20 ? "truncated" : "unverified"),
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
