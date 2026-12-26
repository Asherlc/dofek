import { z } from "zod";
import { cataloguePlainText } from "./area-context.ts";
import type {
  CatalogueAreaResult,
  CatalogueCandidate,
  CatalogueDetails,
  CatalogueLocation,
  CatalogueSearchResult,
  CatalogueSeed,
  CatalogueTarget,
  ClimbingCatalogueAdapter,
} from "./contracts.ts";
import { areaNameSchema, coverageResult, nearbySchema } from "./contracts.ts";
import {
  CATALOGUE_LOCAL_AREA_METRES,
  catalogueAreasAreNearby,
  catalogueLocalArea,
  catalogueNameMatch,
  catalogueSearchNames,
  normalizeCatalogueName,
  referencedId,
} from "./matching.ts";
import { InterruptedSearch, interruptSearch } from "./search.ts";
import type { ClimbTick, TickProvider } from "./ticks.ts";
import { isUsStateName } from "./us-states.ts";

const API = "https://api.openbeta.io";
const SEARCH = "https://typesense-01.openbeta.io/collections/climbs/documents/search";
// Published browser search-only credential, not an account or administrative key.
// https://github.com/OpenBeta/open-tacos/blob/develop/.env
const PUBLIC_SEARCH_KEY = "bCGIB4sHsJRy06NFjZLtxKIMgr4aO0tX";
const PAGE_SIZE = 20;
const MAX_PAGES = 3;
const uuid = z.uuid();
const metadata = z.object({
  lat: z.number().finite().min(-90).max(90).nullish(),
  lng: z.number().finite().min(-180).max(180).nullish(),
  mp_id: z.union([z.string().regex(/^\d+$/), z.literal("")]).nullish(),
});
const labels = new Map([
  ["trad", ["Trad", "trad"]],
  ["sport", ["Sport", "sport"]],
  ["bouldering", ["Bouldering", "boulder"]],
  ["deepwatersolo", ["Deep water solo", "deep_water_solo"]],
  ["alpine", ["Alpine", "alpine"]],
  ["snow", ["Snow", "snow"]],
  ["ice", ["Ice", "ice"]],
  ["mixed", ["Mixed", "mixed"]],
  ["aid", ["Aid", "aid"]],
  ["tr", ["Top rope", "top_rope"]],
]);
const publishedGrades = z.record(z.string(), z.string().nullable()).nullable();
const climbFacts = z.object({
  uuid,
  name: z.string().trim().min(1),
  type: z.record(z.string(), z.boolean().nullable()),
  grades: publishedGrades,
  pitches: z
    .array(z.object({ pitchNumber: z.number().int(), grades: publishedGrades }).nullable())
    .nullish(),
  metadata,
});
const climbSchema = climbFacts.extend({
  parent: z.object({ uuid, area_name: z.string().trim().min(1), metadata }),
  pathTokens: z.array(z.string().min(1)).nullish(),
  ancestors: z.array(uuid).nullish(),
});
const areaSchema = z.object({
  uuid,
  area_name: z.string().trim().min(1),
  metadata: metadata.extend({ leaf: z.boolean().nullish() }),
  pathTokens: z.array(z.string().min(1)).nullish(),
  ancestors: z.array(uuid).nullish(),
});
const areaSummarySchema = areaSchema.extend({ totalClimbs: z.number().int().nonnegative() });
const contextAreaSchema = areaSummarySchema.extend({
  content: z
    .object({ description: z.string().nullish(), areaLocation: z.string().nullish() })
    .nullish(),
  aggregate: z
    .object({
      byGrade: z
        .array(z.object({ label: z.string().min(1), count: z.number().int().nonnegative() }))
        .nullish(),
      byDiscipline: z
        .record(z.string(), z.object({ total: z.number().int().nonnegative() }).nullable())
        .nullish(),
      byGradeBand: z.record(z.string(), z.number().int().nonnegative()).nullish(),
    })
    .nullish(),
});
const contextFields = `content { description areaLocation } aggregate { byGrade { label count } byDiscipline { trad { total } sport { total } bouldering { total } tr { total } } byGradeBand { unknown beginner intermediate advanced expert } }`;
const hydratedAreaSchema = contextAreaSchema.extend({ climbs: z.array(z.unknown()) });
const areaFields =
  "uuid area_name pathTokens ancestors totalClimbs metadata { lat lng mp_id leaf }";
const childAreaFields =
  "children { uuid area_name pathTokens ancestors metadata { lat lng mp_id leaf } }";
const climbFields = `uuid name type { trad sport bouldering deepwatersolo alpine snow ice mixed aid tr }
    grades { yds vscale french font ewbank uiaa brazilianCrux wi }
    pitches { pitchNumber grades { yds vscale french font ewbank uiaa brazilianCrux wi } }
    metadata { lat lng mp_id }`;
const nearbyQuery = `query NearbyCatalogueAreas($bbox:[Float],$zoom:Float) { cragsWithin(filter:{bbox:$bbox,zoom:$zoom}) { uuid area_name pathTokens ancestors metadata { lat lng mp_id leaf } } }`;
const searchSchema = z.object({
  found: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  search_cutoff: z.boolean(),
  hits: z.array(
    z.object({ document: z.object({ climbUUID: uuid, climbName: z.string().min(1) }) }),
  ),
});
const query = `query CatalogueClimb($uuid: ID!) {
  climb(uuid: $uuid) {
    ${climbFields} parent { uuid area_name metadata { lat lng mp_id } }
    pathTokens ancestors
  }
}`;

function coordinates(value: z.infer<typeof metadata>) {
  return value.lat == null || value.lng == null
    ? null
    : { latitude: value.lat, longitude: value.lng };
}

function areaLocation(area: z.infer<typeof areaSchema>): CatalogueLocation {
  return {
    externalId: area.uuid,
    name: area.area_name,
    scope: "area",
    coordinates: coordinates(area.metadata),
  };
}

function uniqueAreas(rows: CatalogueAreaResult["areas"]) {
  const areas = new Map<string, CatalogueAreaResult["areas"][number]>();
  for (const row of rows) if (!areas.has(row.externalId)) areas.set(row.externalId, row);
  return [...areas.values()].slice(0, 25);
}

function discoveredArea(area: z.infer<typeof areaSchema>): CatalogueAreaResult["areas"][number] {
  return {
    externalId: area.uuid,
    name: area.area_name,
    scope: "area",
    coordinates: coordinates(area.metadata),
    url: `https://openbeta.io/area/${area.uuid}`,
    ancestors: area.pathTokens?.slice(0, -1) ?? [],
    ...(isUsStateName(area.area_name) &&
    area.pathTokens?.length === 2 &&
    area.pathTokens[0] === "USA"
      ? { regionKind: "us-state" as const }
      : {}),
  };
}

function contextLocation(area: z.infer<typeof contextAreaSchema>): CatalogueLocation {
  const sections: NonNullable<CatalogueLocation["context"]>["sections"] = [];
  for (const [key, label] of [
    ["description", "Description"],
    ["areaLocation", "Location"],
  ] as const) {
    const text = cataloguePlainText(area.content?.[key]);
    if (text) sections.push({ sourceKey: `content.${key}`, label, text, inheritedFrom: null });
  }
  const statistics = [{ sourceKey: "totalClimbs", label: "Total climbs", value: area.totalClimbs }];
  for (const grade of area.aggregate?.byGrade ?? [])
    statistics.push({
      sourceKey: `aggregate.byGrade.${grade.label}`,
      label: grade.label,
      value: grade.count,
    });
  for (const [key, count] of Object.entries(area.aggregate?.byDiscipline ?? {})) {
    if (count)
      statistics.push({
        sourceKey: `aggregate.byDiscipline.${key}`,
        label: labels.get(key)?.[0] ?? key,
        value: count.total,
      });
  }
  for (const [key, value] of Object.entries(area.aggregate?.byGradeBand ?? {}))
    statistics.push({ sourceKey: `aggregate.byGradeBand.${key}`, label: key, value });
  return {
    ...areaLocation(area),
    context: {
      url: `https://openbeta.io/area/${area.uuid}`,
      type: null,
      sections,
      tags: [],
      statistics,
    },
  };
}

function matchesArea(
  seed: CatalogueSeed,
  local: CatalogueLocation,
  area: z.infer<typeof areaSchema>,
): boolean {
  if (local.externalId && seed.providerId === "openbeta") return local.externalId === area.uuid;
  if (local.externalId && seed.providerId === "mountain-project" && area.metadata.mp_id)
    return local.externalId === area.metadata.mp_id;
  return (
    normalizeCatalogueName(local.name ?? "") === normalizeCatalogueName(area.area_name) &&
    catalogueAreasAreNearby(local, areaLocation(area))
  );
}

function sourceId(seed: CatalogueSeed): string | null {
  if (seed.providerId !== "openbeta") return null;
  let id = seed.externalId;
  if (id && !uuid.safeParse(id).success)
    throw new Error("OpenBeta catalogue climb UUID is invalid. Check the recorded source climb.");
  if (seed.sourceUrl) {
    const url = URL.canParse(seed.sourceUrl) ? new URL(seed.sourceUrl) : null;
    const match = url && /^\/climb\/([^/]+)(?:\/[^/]+)?\/?$/.exec(url.pathname);
    if (
      url?.origin !== "https://openbeta.io" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !match ||
      !uuid.safeParse(match[1]).success
    )
      throw new Error("OpenBeta catalogue source URL is invalid. Use a public OpenBeta climb URL.");
    if (id && id !== match[1])
      throw new Error(
        "OpenBeta catalogue source identity conflicts with its UUID. Check the recorded source climb.",
      );
    id = match[1] ?? null;
  }
  return id;
}

function candidate(climb: z.infer<typeof climbSchema>): CatalogueCandidate {
  const tags: CatalogueCandidate["tags"] = [];
  for (const [key, value] of Object.entries(climb.type)) {
    if (value !== true) continue;
    const classification = labels.get(key);
    tags.push({
      kind: "climb_type",
      sourceKey: key,
      label: classification?.[0] ?? key,
      category: classification?.[1] ?? null,
      scope: "direct",
      inheritedFrom: null,
    });
  }
  const boulder = climb.type.bouldering === true;
  const route = tags.some((tag) => tag.sourceKey !== "bouldering" && labels.has(tag.sourceKey));
  const locations: CatalogueCandidate["locations"] = [
    {
      externalId: climb.uuid,
      name: climb.name,
      scope: "climb",
      coordinates:
        climb.metadata.lat === climb.parent.metadata.lat &&
        climb.metadata.lng === climb.parent.metadata.lng
          ? null
          : coordinates(climb.metadata),
    },
  ];
  const names = climb.pathTokens ?? [];
  const ancestors = climb.ancestors ?? [];
  if (
    ancestors.length &&
    (names.length !== ancestors.length || ancestors.at(-1) !== climb.parent.uuid)
  )
    throw new Error("OpenBeta catalogue area ancestry is invalid. Retry or contact support.");
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (!name) continue;
    const parent = i === names.length - 1;
    locations.push({
      externalId: ancestors[i] ?? (parent ? climb.parent.uuid : null),
      name,
      scope: "area",
      coordinates: parent ? coordinates(climb.parent.metadata) : null,
    });
  }
  if (!names.length)
    locations.push({
      externalId: climb.parent.uuid,
      name: climb.parent.area_name,
      scope: "area",
      coordinates: coordinates(climb.parent.metadata),
    });
  const grades = climb.grades;
  const byNumber = new Map<number, Record<string, string> | null>();
  for (const pitch of climb.pitches ?? []) {
    if (!pitch || pitch.pitchNumber <= 0) continue;
    const entries = Object.entries(pitch.grades ?? {}).filter((pair): pair is [string, string] =>
      Boolean(pair[1]?.trim()),
    );
    if (!entries.length) continue;
    // Repeated numbered observations are ambiguous. Never select a winner.
    byNumber.set(
      pitch.pitchNumber,
      byNumber.has(pitch.pitchNumber) ? null : Object.fromEntries(entries),
    );
  }
  const pitches = [...byNumber]
    .flatMap(([pitchNumber, grades]) => (grades ? [{ pitchNumber, grades }] : []))
    .sort((left, right) => left.pitchNumber - right.pitchNumber);
  return {
    providerId: "openbeta",
    ...(pitches.length ? { pitches } : {}),
    externalId: climb.uuid,
    url: `https://openbeta.io/climb/${climb.uuid}`,
    name: climb.name,
    ...(climb.metadata.mp_id
      ? {
          references: [
            { providerId: "mountain-project" as const, externalId: climb.metadata.mp_id },
          ],
        }
      : {}),
    kind: boulder === route ? null : boulder ? "boulder" : "route",
    setting: null,
    locations,
    grade:
      (boulder ? (grades?.vscale ?? grades?.font) : grades?.yds) ??
      Object.values(grades ?? {}).find((grade) => grade?.trim()) ??
      null,
    angle: null,
    tags,
  };
}

/** Public catalogue metadata only; no account, tick or durable catalogue writes. */
export class OpenBetaCatalogueAdapter implements ClimbingCatalogueAdapter {
  readonly providerId = "openbeta" as const;
  readonly #fetchFn: typeof globalThis.fetch;

  constructor(fetchFn: typeof globalThis.fetch) {
    this.#fetchFn = fetchFn;
  }

  async #request(url: string, init: RequestInit): Promise<unknown> {
    const response = await this.#fetchFn(url, { ...init, redirect: "manual" });
    if (!response.ok)
      throw new Error(
        `OpenBeta catalogue request failed (HTTP ${response.status}). Retry when public access is available.`,
      );
    if (response.url && response.url !== new URL(url).href)
      throw new Error(
        "OpenBeta catalogue response URL is invalid. Retry when public access is available.",
      );
    return response.json().then(undefined, (cause: unknown) => {
      throw new Error(
        "OpenBeta catalogue returned invalid JSON. Retry when public access is available.",
        { cause },
      );
    });
  }

  async #climb(id: string): Promise<CatalogueCandidate> {
    const response = await this.#request(API, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables: { uuid: id } }),
    });
    const envelope = z
      .object({
        errors: z.array(z.unknown()).optional(),
        data: z.object({ climb: climbSchema.nullable() }).optional(),
      })
      .safeParse(response);
    if (!envelope.success || envelope.data.errors?.length || !envelope.data.data?.climb)
      throw new Error(
        "OpenBeta catalogue climb is unavailable or invalid. Check the source URL or retry later.",
      );
    const climb = envelope.data.data.climb;
    if (climb.uuid !== id)
      throw new Error(
        "OpenBeta catalogue response identity does not match the requested climb. Check its source URL.",
      );
    return candidate(climb);
  }

  async #graph(queryText: string, variables: Record<string, unknown>): Promise<unknown> {
    return this.#request(API, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: queryText, variables }),
    });
  }

  async getDetails({ scope, id }: CatalogueTarget): Promise<CatalogueDetails> {
    uuid.parse(id);
    const url = `https://openbeta.io/${scope}/${id}`;
    if (scope === "area") {
      const area = await this.#area(id, new Map());
      return { url, name: area.area_name, sections: contextLocation(area).context?.sections };
    }
    const body = await this.#graph(
      `query Detail($uuid:ID!){climb(uuid:$uuid){
      ${climbFields} parent {uuid area_name metadata{lat lng mp_id}} fa content{description location protection}
    }}`,
      { uuid: id },
    );
    const {
      data: { climb },
    } = z
      .object({
        errors: z.array(z.unknown()).max(0).optional(),
        data: z.object({
          climb: climbSchema.extend({
            fa: z.string().nullish(),
            content: z.object({
              description: z.string().nullish(),
              location: z.string().nullish(),
              protection: z.string().nullish(),
            }),
          }),
        }),
      })
      .parse(body);
    if (climb.uuid !== id) throw new Error("Unexpected OpenBeta climb.");
    return {
      url,
      name: climb.name,
      grade: candidate(climb).grade,
      firstAscent: climb.fa,
      sections: Object.entries(climb.content).flatMap(([key, value]) => {
        const text = cataloguePlainText(value);
        return text ? [{ label: key, sourceKey: `content.${key}`, text, inheritedFrom: null }] : [];
      }),
    };
  }

  async getPhotos(target: CatalogueTarget, first: number) {
    const field = target.scope === "area" ? "area" : "climb";
    const response = await this.#graph(
      `query Photos($uuid:ID!,$first:Int!){
      ${field}(uuid:$uuid){uuid mediaPagination(input:{first:$first}){mediaConnection{edges{node{
        id mediaUrl username entityTags{targetId type}
      }}}}}
    }`,
      { uuid: uuid.parse(target.id), first: z.number().int().min(1).max(50).parse(first) },
    );
    const node = z.object({
      id: z.string(),
      mediaUrl: z.string().min(1),
      username: z.string().nullish(),
      entityTags: z
        .array(z.object({ targetId: z.string(), type: z.union([z.literal(0), z.literal(1)]) }))
        .nullish(),
    });
    const resource = z.object({
      uuid: z.literal(target.id),
      mediaPagination: z.object({
        mediaConnection: z.object({ edges: z.array(z.object({ node })) }),
      }),
    });
    const result = z
      .object({
        errors: z.array(z.unknown()).max(0).optional(),
        data: z.object({ area: resource.optional(), climb: resource.optional() }),
      })
      .parse(response).data[field];
    if (!result) throw new Error("Missing OpenBeta media.");
    return result.mediaPagination.mediaConnection.edges.slice(0, first).map(({ node: photo }) => {
      const url = z.httpUrl().parse(new URL(photo.mediaUrl, "https://media.openbeta.io").href);
      return {
        id: photo.id,
        url,
        credit: photo.username,
        targets: photo.entityTags?.map((tag) => ({
          id: tag.targetId,
          type: tag.type === 0 ? "climb" : "area",
        })),
      };
    });
  }
  async searchAreas(name: string): Promise<CatalogueAreaResult> {
    const page = z
      .object({
        data: z.object({ areas: z.array(areaSchema) }),
        errors: z.array(z.unknown()).optional(),
      })
      .parse(
        await this.#graph(
          `query CatalogueAreas($name:String!){areas(filter:{area_name:{match:$name}},limit:26){${areaFields}}}`,
          { name: areaNameSchema.parse(name) },
        ),
      );
    const areas = uniqueAreas(page.data.areas.map(discoveredArea));
    const isComplete = !page.errors?.length && page.data.areas.length === areas.length;
    return {
      areas,
      ...coverageResult(isComplete ? "confirmed" : "truncated"),
    };
  }

  async #nearby(latitude: number, longitude: number, radiusMeters: number) {
    const degrees = (radiusMeters / 6_371_000) * (180 / Math.PI);
    const longitudeDegrees = degrees / Math.cos((latitude * Math.PI) / 180);
    return z
      .object({
        errors: z.array(z.unknown()).optional(),
        data: z.object({ cragsWithin: z.array(areaSchema) }),
      })
      .safeParse(
        await this.#graph(nearbyQuery, {
          bbox: [
            Math.max(-180, longitude - longitudeDegrees),
            Math.max(-90, latitude - degrees),
            Math.min(180, longitude + longitudeDegrees),
            Math.min(90, latitude + degrees),
          ],
          zoom: 15,
        }),
      );
  }

  async searchNearby(
    latitude: number,
    longitude: number,
    radiusMeters: number,
  ): Promise<CatalogueAreaResult> {
    nearbySchema.parse({ latitude, longitude, radiusMeters });
    const result = await this.#nearby(latitude, longitude, radiusMeters);
    if (!result.success) throw new Error("Invalid OpenBeta nearby areas.");
    const areas = result.data.data.cragsWithin
      .map(discoveredArea)
      .filter((area) =>
        catalogueAreasAreNearby(area, { coordinates: { latitude, longitude } }, radiusMeters),
      );
    const unique = uniqueAreas(areas);
    // cragsWithin exposes no total, so even an empty viewport is not exhaustive.
    return {
      areas: unique,
      ...coverageResult(
        unique.length !== areas.length || result.data.errors?.length ? "truncated" : "unverified",
      ),
    };
  }

  async getAreaRoutes(
    areaId: string,
    options?: { includeChildren?: boolean },
  ): Promise<CatalogueSearchResult> {
    const area = await this.#area(uuid.parse(areaId), new Map(), options?.includeChildren === true);
    const searchArea = contextLocation(area);
    const childAreas = options?.includeChildren
      ? {
          areas: (area.children ?? []).slice(0, 200).map(discoveredArea),
          ...coverageResult(
            (area.children?.length ?? 0) > 200
              ? "truncated"
              : area.metadata.leaf === true
                ? "confirmed"
                : "unverified",
          ),
        }
      : undefined;
    if (area.metadata.leaf !== true || area.totalClimbs > 200)
      return {
        candidates: [],
        ...coverageResult(area.metadata.leaf === true ? "truncated" : "unverified"),
        searchArea,
        ...(childAreas ? { childAreas } : {}),
      };
    const { candidates, complete, evidence } = await this.#routes(area, 200);
    return {
      candidates,
      ...(evidence.length ? { evidence } : {}),
      ...coverageResult(complete ? "confirmed" : "truncated"),
      searchArea,
      ...(childAreas ? { childAreas } : {}),
    };
  }

  async #routes(area: z.infer<typeof contextAreaSchema>, remaining: number) {
    const hydrated = z
      .object({
        errors: z.array(z.unknown()).optional(),
        data: z.object({ area: hydratedAreaSchema.nullable() }),
      })
      .safeParse(
        await this.#graph(
          `query CatalogueArea($uuid:ID) { area(uuid:$uuid) { ${areaFields} ${contextFields} climbs { ${climbFields} } } }`,
          { uuid: area.uuid },
        ),
      );
    if (!hydrated.success || !hydrated.data.data.area)
      throw new Error("OpenBeta catalogue area climbs are unavailable or invalid. Retry later.");
    const full = hydrated.data.data.area;
    const retained = z.array(climbFacts).safeParse(full.climbs.slice(0, remaining));
    if (!retained.success)
      throw new Error("OpenBeta catalogue area climbs are unavailable or invalid. Retry later.");

    if (full.uuid !== area.uuid)
      throw new Error(
        "OpenBeta catalogue area identity does not match the selected local area. Retry later.",
      );
    const unique = new Map(retained.data.map((climb) => [climb.uuid, climb]));

    const complete =
      !hydrated.data.errors?.length &&
      unique.size === full.climbs.length &&
      full.climbs.length <= remaining &&
      unique.size === full.totalClimbs &&
      full.totalClimbs === area.totalClimbs &&
      full.metadata.leaf === true;
    const candidates: CatalogueCandidate[] = [],
      evidence: CatalogueCandidate[] = [];
    for (const climb of retained.data) {
      const row = candidate({
        ...climb,
        parent: full,
        pathTokens: full.pathTokens,
        ancestors: full.ancestors,
      });
      if (unique.get(climb.uuid) === climb) candidates.push(row);
      else evidence.push(row);
    }
    return { candidates, evidence, complete, full, count: retained.data.length };
  }

  async #local(
    seed: CatalogueSeed,
    local: CatalogueLocation & { coordinates: NonNullable<CatalogueLocation["coordinates"]> },
    cache: Map<string, z.infer<typeof contextAreaSchema>>,
  ): Promise<CatalogueSearchResult> {
    const discovered = await this.#nearby(
      local.coordinates.latitude,
      local.coordinates.longitude,
      CATALOGUE_LOCAL_AREA_METRES,
    );
    if (!discovered.success || discovered.data.errors?.length)
      throw new Error(
        "OpenBeta catalogue local-area discovery is invalid. Retry when public access is available.",
      );
    const areas = [
      ...new Map(
        discovered.data.data.cragsWithin
          .filter((area) => matchesArea(seed, local, area))
          .map((area) => [area.uuid, area]),
      ).values(),
    ];
    const candidates = new Map<string, CatalogueCandidate>();
    const evidence: CatalogueCandidate[] = [];
    let hydratedClimbs = 0;
    let truncated = areas.length > 3;
    let unverified = areas.length === 0;
    let searchArea: CatalogueLocation = local;
    try {
      for (const selected of areas.slice(0, 3)) {
        if (hydratedClimbs >= 200) {
          truncated = true;
          break;
        }
        const summary = z
          .object({
            errors: z.array(z.unknown()).optional(),
            data: z.object({ area: contextAreaSchema.nullable() }),
          })
          .safeParse(
            await this.#graph(
              `query CatalogueArea($uuid:ID) { area(uuid:$uuid) { ${areaFields} ${contextFields} } }`,
              { uuid: selected.uuid },
            ),
          );
        if (!summary.success || summary.data.errors?.length || !summary.data.data.area)
          throw new Error(
            "OpenBeta catalogue area metadata is unavailable or invalid. Retry later.",
          );
        const area = summary.data.data.area;
        cache.set(area.uuid, area);
        if (area.uuid !== selected.uuid || !matchesArea(seed, local, area))
          throw new Error(
            "OpenBeta catalogue area identity does not match the selected local area. Retry later.",
          );
        if (areas.length === 1) searchArea = areaLocation(area);
        if (area.metadata.leaf !== true) {
          unverified = true;
          continue;
        }
        if (area.totalClimbs > 200 - hydratedClimbs) {
          truncated = true;
          continue;
        }
        const result = await this.#routes(area, 200 - hydratedClimbs);
        if (!matchesArea(seed, local, result.full))
          throw new Error(
            "OpenBeta catalogue area identity does not match the selected local area. Retry later.",
          );
        hydratedClimbs += result.count;
        if (!result.complete) truncated = true;
        evidence.push(...result.evidence);
        for (const route of result.candidates) {
          const previous = candidates.get(route.externalId);
          if (previous) {
            evidence.push(previous);
            truncated = true;
          }
          candidates.set(route.externalId, route);
        }
      }
    } catch (error) {
      interruptSearch(error, [...candidates.values()], evidence);
    }
    return {
      candidates: [...candidates.values()],
      ...(evidence.length ? { evidence } : {}),
      ...coverageResult(truncated ? "truncated" : unverified ? "unverified" : "confirmed"),
      searchArea,
    };
  }

  async #context(
    result: CatalogueSearchResult,
    cache: Map<string, z.infer<typeof contextAreaSchema>>,
  ): Promise<CatalogueSearchResult> {
    try {
      for (const candidate of result.candidates) {
        const local = candidate.locations.filter((location) => location.scope === "area").at(-1);
        if (!local?.externalId) continue;
        const area = await this.#area(local.externalId, cache);
        const names = area.pathTokens ?? [];
        const ancestors = area.ancestors ?? [];
        if (
          ancestors.length &&
          (ancestors.length !== names.length || ancestors.at(-1) !== area.uuid)
        )
          throw new Error("OpenBeta catalogue area ancestry is invalid. Retry or contact support.");
        const parentId = ancestors.at(-2);
        const parent =
          parentId && parentId !== area.uuid ? await this.#area(parentId, cache) : null;
        if (ancestors.length) {
          const climbLocations = candidate.locations.filter(
            (location) => location.scope === "climb",
          );
          candidate.locations = [
            ...climbLocations,
            ...ancestors.map((id, index): CatalogueLocation => {
              if (id === area.uuid) return contextLocation(area);
              if (parent && id === parent.uuid) return contextLocation(parent);
              return {
                externalId: id,
                name: names[index] ?? null,
                scope: "area",
                coordinates: null,
              };
            }),
          ];
        } else {
          const index = candidate.locations.indexOf(local);
          candidate.locations[index] = contextLocation(area);
        }
      }
    } catch (error) {
      throw new InterruptedSearch(error, { ...result, ...coverageResult("truncated") });
    }
    return result;
  }

  async #area(
    id: string,
    cache: Map<string, z.infer<typeof contextAreaSchema>>,
    includeChildren = false,
  ): Promise<z.infer<typeof contextAreaSchema> & { children?: z.infer<typeof areaSchema>[] }> {
    const cached = cache.get(id);
    if (cached && !includeChildren) return cached;
    const responseAreaSchema = contextAreaSchema.extend({
      children: z.array(areaSchema).optional(),
    });
    const result = z
      .object({
        errors: z.array(z.unknown()).optional(),
        data: z.object({ area: responseAreaSchema.nullable() }).optional(),
      })
      .safeParse(
        await this.#graph(
          `query CatalogueParentContext($uuid:ID!) { area(uuid:$uuid) { ${areaFields} ${contextFields} ${includeChildren ? childAreaFields : ""} } }`,
          { uuid: id },
        ),
      );
    if (
      !result.success ||
      result.data.errors?.length ||
      !result.data.data?.area ||
      result.data.data.area.uuid !== id
    )
      throw new Error(
        "OpenBeta catalogue parent area is unavailable or invalid. Check the source area or retry later.",
      );
    cache.set(id, result.data.data.area);
    return result.data.data.area;
  }

  async search(seed: CatalogueSeed): Promise<CatalogueSearchResult> {
    const cache = new Map<string, z.infer<typeof contextAreaSchema>>();
    const native = sourceId(seed);
    const id = native ?? uuid.safeParse(referencedId(seed, this.providerId)).data;
    if (id)
      return this.#context(
        {
          candidates: [await this.#climb(id)],
          ...(native && !seed.externalId ? { resolvedSourceId: native } : {}),
          ...coverageResult("unverified"),
        },
        cache,
      );
    const local = catalogueLocalArea(seed.locations);
    const areaResult = local?.coordinates
      ? await this.#local(seed, { ...local, coordinates: local.coordinates }, cache)
      : null;
    if (areaResult?.complete) return this.#context(areaResult, cache);
    const candidates = new Map(
      areaResult?.candidates.map((candidate) => [candidate.externalId, candidate]),
    );
    const ids = new Set<string>();
    const pending = catalogueSearchNames(seed).map((name) => ({
      name,
      page: 1,
      seen: new Set<string>(),
    }));
    if (!pending.length && !areaResult) return { candidates: [], ...coverageResult("unverified") };
    const mpId =
      seed.providerId === "mountain-project"
        ? seed.externalId
        : referencedId(seed, "mountain-project");
    const unmatched = new Set<string>();
    let partial = false;
    let failure: unknown;
    try {
      for (let request = 0; request < MAX_PAGES && pending.length; request++) {
        const current = pending.shift();
        if (!current) break;
        const url = new URL(SEARCH);
        url.search = new URLSearchParams({
          q: current.name,
          query_by: "climbName",
          per_page: String(PAGE_SIZE),
          page: String(current.page),
        }).toString();
        const response = searchSchema.safeParse(
          await this.#request(url.href, {
            method: "GET",
            headers: { "X-TYPESENSE-API-KEY": PUBLIC_SEARCH_KEY },
          }),
        );
        if (!response.success)
          throw new Error(
            "OpenBeta catalogue search response is invalid. Retry when public access is available.",
          );
        const result = response.data;
        if (result.page !== current.page) {
          partial = true;
          continue;
        }
        let repeated = false;
        for (const hit of result.hits) {
          if (current.seen.has(hit.document.climbUUID)) repeated = true;
          current.seen.add(hit.document.climbUUID);
          if (
            [seed.name, ...(seed.aliases ?? [])].some(
              (name) => catalogueNameMatch(name, { name: hit.document.climbName }) !== null,
            )
          )
            ids.add(hit.document.climbUUID);
          else if (mpId) unmatched.add(hit.document.climbUUID);
        }
        if (result.search_cutoff || repeated) partial = true;
        else if (current.seen.size >= result.found) continue;
        else if (result.hits.length < PAGE_SIZE) partial = true;
        else {
          current.page++;
          pending.push(current);
        }
      }
    } catch (error) {
      if (!ids.size && !candidates.size) throw error;
      failure = error;
    }
    try {
      // Check a small, exhausted shortlist only when a provider ID can prove a rename.
      if (
        mpId &&
        !ids.size &&
        !candidates.size &&
        unmatched.size <= 3 &&
        !partial &&
        !pending.length &&
        !failure
      ) {
        for (const id of unmatched) {
          const row = await this.#climb(id);
          if (
            row.references?.some(
              (ref) => ref.providerId === "mountain-project" && ref.externalId === mpId,
            )
          )
            candidates.set(id, row);
        }
      }
      for (const id of ids) {
        if (!candidates.has(id)) candidates.set(id, await this.#climb(id));
      }
    } catch (error) {
      interruptSearch(error, [...candidates.values()], areaResult?.evidence);
    }
    if (failure) interruptSearch(failure, [...candidates.values()], areaResult?.evidence);
    return this.#context(
      {
        candidates: [...candidates.values()],
        ...(areaResult?.evidence ? { evidence: areaResult.evidence } : {}),
        ...coverageResult(
          partial || pending.length > 0 || areaResult?.coverage === "truncated"
            ? "truncated"
            : areaResult === null
              ? "confirmed"
              : "unverified",
        ),
      },
      cache,
    );
  }
}

const tickSchema = z.object({
  climbId: z.uuid(),
  name: z.string().trim().min(1),
  date: z.iso.date(),
  discipline: z.enum(["lead", "top-rope", "boulder"]),
  outcome: z.enum(["Attempt", "Flash", "Onsight", "Redpoint", "Repeat"]),
  grade: z.string().optional(),
  notes: z.string().optional(),
});

const receiptSchema = z.object({
  errors: z.array(z.unknown()).length(0).optional(),
  data: z.object({ addTick: z.object({ _id: z.string().trim().min(1) }) }),
});

type TickAccount = { userId: string; request: typeof globalThis.fetch };

export class OpenBetaTicks implements TickProvider {
  readonly providerId = "openbeta";

  readonly #account?: TickAccount;
  constructor(account?: TickAccount) {
    this.#account = account;
  }

  routeUrl(externalId: string) {
    return z.uuid().safeParse(externalId).success
      ? `https://openbeta.io/climb/${externalId}`
      : null;
  }

  async post(tick: ClimbTick): Promise<string> {
    if (!this.#account) throw new Error("Connect an OpenBeta account before posting.");
    const { discipline, outcome, date, ...climb } = tickSchema.parse(tick);
    const style = { lead: "Lead", "top-rope": "TR", boulder: "Boulder" }[discipline];
    const send =
      (style === "TR" && outcome !== "Attempt") ||
      (style === "Boulder" && (outcome === "Redpoint" || outcome === "Onsight"));
    const input = {
      ...climb,
      userId: z.uuid().parse(this.#account.userId),
      source: "OB",
      dateClimbed: `${date}T12:00:00.000Z`,
      style,
      attemptType: send ? "Send" : outcome,
    };
    const response = await this.#account.request(API, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: "mutation LogClimb($input: Tick!) { addTick(input: $input) { _id } }",
        variables: { input },
      }),
    });
    if (!response.ok) throw new Error(`OpenBeta tick request failed (HTTP ${response.status}).`);
    const result = receiptSchema.safeParse(await response.json());
    if (!result.success) throw new Error("OpenBeta did not confirm this tick.");
    return result.data.data.addTick._id;
  }
}
