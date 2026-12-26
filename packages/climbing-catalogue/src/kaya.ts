import { load } from "cheerio";
import { z } from "zod";
import { cataloguePlainText } from "./area-context.ts";
import type { CatalogueAreaContext, CatalogueAreaResult, CatalogueLocation } from "./contracts.ts";
import {
  areaNameSchema,
  type CatalogueCandidate,
  type CatalogueDetails,
  type CatalogueSearchResult,
  type CatalogueSeed,
  type CatalogueTarget,
  type ClimbingCatalogueAdapter,
  catalogueCandidateSchema,
  coverageResult,
} from "./contracts.ts";
import { decodeKayaClimbingTags } from "./kaya-tags.ts";
import { kayaGraphqlEndpoint as endpoint, postKayaTick } from "./kaya-ticks.ts";
import {
  catalogueNameMatch,
  catalogueSearchNames,
  normalizeCatalogueName,
  referencedId,
} from "./matching.ts";
import { interruptSearch } from "./search.ts";
import type { ClimbTick, TickProvider } from "./ticks.ts";
import { isUsStateName } from "./us-states.ts";

/** Posts Kaya ticks using the authenticated request supplied by the caller. */
export class KayaTicks implements TickProvider {
  readonly providerId = "kaya";
  readonly #request: typeof fetch;
  readonly #utcOffset: string;

  constructor(config: { request: typeof fetch; utcOffset?: string }) {
    this.#request = config.request;
    this.#utcOffset = config.utcOffset ?? "+00:00";
    if (!/^[+-](?:0\d|1\d|2[0-3]):[0-5]\d$/.test(this.#utcOffset))
      throw new Error("Kaya UTC offset must use ±HH:MM format.");
  }

  routeUrl(_externalId: string): string | null {
    return null;
  }

  post(input: ClimbTick): Promise<string> {
    return postKayaTick(input, this.#request, this.#utcOffset);
  }
}

const origin = "https://kaya-app.kayaclimb.com";
const named = z.object({ id: z.string().min(1), name: z.string().min(1) });
const coordinate = z.union([
  z.number().finite(),
  z
    .string()
    .regex(/^-?\d+(?:\.\d+)?$/)
    .transform(Number),
]);
const locationTextFields = [
  ["description", "Description"],
  ["description_bouldering", "Bouldering description"],
  ["description_routes", "Routes description"],
  ["description_short_bouldering", "Bouldering summary"],
  ["description_short_routes", "Routes summary"],
  ["access_description_bouldering", "Bouldering access"],
  ["access_description_routes", "Routes access"],
  ["access_issues_description_bouldering", "Bouldering access issues"],
  ["access_issues_description_routes", "Routes access issues"],
  ["closed_date", "Closed date"],
  ["address", "Address"],
  ["city", "City"],
  ["postal_code", "Postal code"],
  ["region", "Region"],
  ["country", "Country"],
  ["website", "Website"],
] as const;
const locationFlagFields = [
  ["is_closed", "Closed"],
  ["is_access_sensitive", "Access sensitive"],
  ["is_official", "Official"],
] as const;
const parentLocation = named.extend({ slug: z.string().min(1).nullish() });
const parentLocationAtDepth2 = parentLocation.extend({ parent_location: parentLocation.nullish() });
const parentLocationAtDepth3 = parentLocation.extend({
  parent_location: parentLocationAtDepth2.nullish(),
});
type ParentLocation = { name: string; parent_location?: ParentLocation | null };
function parentNames(parent: ParentLocation | null | undefined): string[] {
  const names: string[] = [];
  for (let current = parent; current; current = current.parent_location ?? undefined)
    names.push(current.name);
  return names.reverse();
}
const location = named.extend({
  slug: z.string().min(1).nullish(),
  location_type: named.nullish(),
  parent_location: parentLocationAtDepth3.nullish(),
  description: z.string().nullish(),
  description_bouldering: z.string().nullish(),
  description_routes: z.string().nullish(),
  description_short_bouldering: z.string().nullish(),
  description_short_routes: z.string().nullish(),
  access_description_bouldering: z.string().nullish(),
  access_description_routes: z.string().nullish(),
  access_issues_description_bouldering: z.string().nullish(),
  access_issues_description_routes: z.string().nullish(),
  closed_date: z.string().nullish(),
  address: z.string().nullish(),
  city: z.string().nullish(),
  postal_code: z.string().nullish(),
  region: z.string().nullish(),
  country: z.string().nullish(),
  website: z.string().nullish(),
  is_closed: z.boolean().nullish(),
  is_access_sensitive: z.boolean().nullish(),
  is_official: z.boolean().nullish(),
  latitude: coordinate.pipe(z.number().min(-90).max(90)).nullish(),
  longitude: coordinate.pipe(z.number().min(-180).max(180)).nullish(),
});
const climbSchema = z.object({
  id: z.string().regex(/^\d+$/),
  slug: z.string().min(1),
  name: z
    .string()
    .trim()
    .transform((name) => name || null)
    .nullable(),
  climb_type: z.object({ name: z.string() }).nullable(),
  grade: z.object({ name: z.string() }).nullable(),
  gym: location.nullable(),
  board: location.nullable(),
  destination: location.nullable(),
  area: location.nullable(),
  subarea: location.nullable(),
  angle: z.number().finite().nullable(),
});
const searchSchema = z.object({
  data: z.object({ webSearchForClimb: z.array(climbSchema) }),
  errors: z.array(z.unknown()).optional(),
});
const areaSchema = location.extend({
  id: z.string().regex(/^\d+$/),
  name: z.string().trim().min(1),
  slug: z.string().min(1),
  location_type: named,
});
const areasSchema = z.object({
  data: z.object({ webSearchForLocation: z.array(areaSchema) }),
  errors: z.array(z.unknown()).optional(),
});
const climbsForLocationSchema = z.object({
  data: z.object({
    webClimbsForLocation: z.array(climbSchema),
  }),
  errors: z.array(z.unknown()).optional(),
});
const climbsAndChildrenForLocationSchema = z.object({
  data: z.object({
    webClimbsForLocation: z.array(climbSchema),
    webLocationsForLocation: z.array(areaSchema),
  }),
  errors: z.array(z.unknown()).optional(),
});
const locationChildrenSchema = z.object({
  data: z.object({ webLocationsForLocation: z.array(areaSchema) }),
  errors: z.array(z.unknown()).optional(),
});
const parentLocationSelection = `parent_location { id name parent_location { id name parent_location { id name } } }`;
const locationChildSelection = `id name slug latitude longitude location_type { id name } ${parentLocationSelection}`;
const kayaPageSize = 25;
const locationQuery = `query CatalogueLocations($name:String!,$offset:Int!,$count:Int!) { webSearchForLocation(name:$name,offset:$offset,count:$count) { id name slug latitude longitude location_type { id name } ${parentLocationSelection} } }`;
const stateLocationQuery = `query CatalogueStateLocation($slug:String!){webLocation(slug:$slug){${locationChildSelection}}}`;
const sitemapUrl = "https://kayaclimb.com/s3_sitemap/destination_sitemap_master_0.xml";
// Native Location rejects the public WebLocation short-description fields.
const nativeLocationFields = `id slug name latitude longitude description description_bouldering description_routes access_description_bouldering access_description_routes access_issues_description_bouldering access_issues_description_routes location_type { id name } parent_location { id slug name } is_access_sensitive is_closed closed_date`;
const nativeClimbFields = `id slug name climb_type { name } grade { name } gym { id slug name latitude longitude address city postal_code region country website is_official } board { id name } destination { ${nativeLocationFields} } area { ${nativeLocationFields} } subarea { ${nativeLocationFields} } angle`;
const publicLocationFields = `id slug name latitude longitude description description_bouldering description_routes description_short_bouldering description_short_routes access_description_bouldering access_description_routes access_issues_description_bouldering access_issues_description_routes location_type { id name } parent_location { id slug name } is_access_sensitive is_closed closed_date`;
const publicClimbFields = `id slug name climb_type { name } grade { name } gym { id slug name latitude longitude address city postal_code region country website is_official } board { id name } destination { ${publicLocationFields} } area { ${publicLocationFields} } subarea { ${publicLocationFields} } angle`;
const query = `query CatalogueClimbs($name:String!,$offset:Int!,$count:Int!) { webSearchForClimb(name:$name,offset:$offset,count:$count) { ${publicClimbFields} } }`;
const locationClimbsQuery = `query CatalogueLocationClimbs($location_id:ID!,$offset:Int!,$count:Int!) { webClimbsForLocation(location_id:$location_id,offset:$offset,count:$count) { ${publicClimbFields} } }`;
const locationClimbsWithChildrenQuery = `query CatalogueLocationClimbs($location_id:ID!,$offset:Int!,$count:Int!) { webClimbsForLocation(location_id:$location_id,offset:$offset,count:$count) { ${publicClimbFields} } webLocationsForLocation(location_id:$location_id,offset:$offset,count:$count) { ${locationChildSelection} } }`;
const locationChildrenQuery = `query CatalogueLocationChildren($location_id:ID!,$offset:Int!,$count:Int!) { webLocationsForLocation(location_id:$location_id,offset:$offset,count:$count) { ${locationChildSelection} } }`;
const nativeSchema = z.object({
  data: z.object({
    climb: climbSchema.extend({
      lead: z.boolean().nullable(),
      is_trad: z.boolean().nullable(),
      tags: z.array(
        z.object({
          id: z.union([z.string().min(1), z.number().int()]),
          name: z.string().refine((name) => name.trim().length > 0),
          tag_type_id: z.union([z.string().min(1), z.number().int()]),
        }),
      ),
    }),
  }),
  errors: z.array(z.unknown()).optional(),
});

type ClassifiedClimb = z.infer<typeof climbSchema> & {
  lead?: boolean | null;
  is_trad?: boolean | null;
  tags?: z.infer<typeof nativeSchema>["data"]["climb"]["tags"];
};

function climbTypeTags(climb: ClassifiedClimb): CatalogueCandidate["tags"] {
  const tags: CatalogueCandidate["tags"] = [];
  if (climb.climb_type?.name.trim())
    tags.push({
      kind: "climb_type",
      sourceKey: "climb_type.name",
      label: climb.climb_type.name,
      category: null,
      scope: "direct",
      inheritedFrom: null,
    });
  const protection =
    climb.is_trad === true
      ? "Trad"
      : climb.lead === true && climb.is_trad === false
        ? "Sport"
        : null;
  if (protection)
    tags.push({
      kind: "climb_type",
      sourceKey: "is_trad",
      label: protection,
      category: null,
      scope: "direct",
      inheritedFrom: null,
    });
  return tags;
}

function catalogueLocation(place: z.infer<typeof location>, gym: boolean): CatalogueLocation {
  const sections: CatalogueAreaContext["sections"] = [];
  for (const [sourceKey, label] of locationTextFields) {
    const text = cataloguePlainText(place[sourceKey]);
    if (text) sections.push({ sourceKey, label, text, inheritedFrom: null });
  }
  for (const [sourceKey, label] of locationFlagFields) {
    const flag = place[sourceKey];
    if (flag != null) sections.push({ sourceKey, label, text: String(flag), inheritedFrom: null });
  }
  return {
    externalId: place.id,
    name: place.name,
    scope: "area",
    coordinates:
      place.latitude != null && place.longitude != null
        ? { latitude: place.latitude, longitude: place.longitude }
        : null,
    ...(place.slug
      ? {
          context: {
            url: `${origin}/${gym ? "gym" : "location"}/${encodeURIComponent(place.slug)}`,
            type: gym ? "Gym" : (place.location_type?.name ?? null),
            sections,
            tags: [],
            statistics: [],
          },
        }
      : {}),
  };
}

function climbLocations(climb: ClassifiedClimb): CatalogueLocation[] {
  const places = [climb.gym, climb.board, climb.destination, climb.area, climb.subarea];
  const explicitIds = new Set(places.flatMap((place) => (place ? [place.id] : [])));
  const result: CatalogueLocation[] = [];
  const seen = new Set<string>();
  for (const place of places) {
    if (!place) continue;
    const parent = place.parent_location;
    if (parent && !explicitIds.has(parent.id) && !seen.has(parent.id)) {
      result.push(catalogueLocation(parent, false));
      seen.add(parent.id);
    }
    if (!seen.has(place.id)) {
      result.push(catalogueLocation(place, place === climb.gym));
      seen.add(place.id);
    }
  }
  return result;
}

function candidate(climb: ClassifiedClimb): CatalogueCandidate {
  const setting = climb.gym || climb.board ? "indoor" : climb.destination ? "outdoor" : null;
  const category =
    setting === "outdoor" && !climb.board
      ? new Map([
          [-20, "slab"],
          [0, "vertical"],
          [20, "overhang"],
          [50, "roof"],
        ]).get(climb.angle ?? Number.NaN)
      : undefined;
  return catalogueCandidateSchema.parse({
    providerId: "kaya",
    externalId: climb.id,
    url: `${origin}/climb/${encodeURIComponent(climb.slug)}`,
    name: climb.name,
    kind:
      climb.climb_type?.name === "Bouldering"
        ? "boulder"
        : climb.climb_type?.name === "Routes"
          ? "route"
          : null,
    setting,
    grade: climb.grade?.name ?? null,
    angle: category || climb.angle === null ? null : { value: climb.angle, unit: null },
    tags: [
      ...climbTypeTags(climb),
      ...decodeKayaClimbingTags(climb).map((tag) => ({
        kind: tag.categoryKey === "3" ? "hold" : "other",
        sourceKey: tag.sourceKey,
        label: tag.label,
        category: tag.categoryLabel ?? tag.categoryKey,
        scope: "direct",
        inheritedFrom: null,
      })),
      ...(category
        ? [
            {
              kind: "steepness",
              sourceKey: "angle",
              label: category,
              category,
              scope: "direct",
              inheritedFrom: null,
            },
          ]
        : []),
    ],
    locations: climbLocations(climb),
  });
}

/** Kaya can return a server-side failure in an HTTP 200 GraphQL response. */
export class KayaCatalogueUnavailableError extends Error {
  constructor() {
    super("Kaya catalogue is temporarily unavailable. Try again later.");
    this.name = "KayaCatalogueUnavailableError";
  }
}

function isInterruptedKayaPage(error: unknown): boolean {
  return (
    error instanceof KayaCatalogueUnavailableError ||
    (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))
  );
}

type KayaNativeDiagnostic =
  | { operation: "CatalogueClimb"; kind: "graphql"; codes: string[] }
  | { operation: "CatalogueClimb"; kind: "validation"; paths: string[] };

/** Retains only a closed-code or declared-path diagnostic, never upstream content. */
export class KayaNativeResponseError extends Error {
  readonly diagnostic: KayaNativeDiagnostic;
  constructor(message: string, diagnostic: KayaNativeDiagnostic) {
    super(message);
    this.name = "KayaNativeResponseError";
    this.diagnostic = diagnostic;
  }
}

/** The shape Kaya intermittently answers whole requests with; #request retries once before surfacing it. */
const kayaInternalServiceErrorSchema = z.object({
  errors: z
    .array(
      z.object({
        message: z.string(),
        extensions: z.object({ code: z.literal("INTERNAL_SERVER_ERROR") }),
      }),
    )
    .nonempty(),
});

/** Whether an answer has what every caller needs: data and no errors. */
function isUsableKayaAnswer(answer: unknown): boolean {
  return z
    .object({
      data: z.record(z.string(), z.unknown()),
      errors: z.array(z.unknown()).max(0).optional(),
    })
    .safeParse(answer).success;
}

function throwKayaResponseError(
  body: unknown,
  message: string,
  issues?: z.ZodError["issues"],
): never {
  if (kayaInternalServiceErrorSchema.safeParse(body).success)
    throw new KayaCatalogueUnavailableError();
  if (issues !== undefined) {
    const errors = z.object({ errors: z.array(z.unknown()).nonempty() }).safeParse(body);
    if (errors.success) {
      const allowed = new Set(["UNAUTHENTICATED", "FORBIDDEN", "INTERNAL_SERVER_ERROR"]);
      const codeSchema = z.object({ extensions: z.object({ code: z.string() }) });
      const codes = new Set<string>();
      for (const error of errors.data.errors) {
        const parsed = codeSchema.safeParse(error);
        const code = parsed.success ? parsed.data.extensions.code : null;
        codes.add(code !== null && allowed.has(code) ? code : "UNKNOWN");
      }
      throw new KayaNativeResponseError(message, {
        operation: "CatalogueClimb",
        kind: "graphql",
        codes: [...codes].sort(),
      });
    }
    const paths = new Set<string>();
    for (const issue of issues) {
      if (paths.size >= 5) break;
      if (issue.path.length > 0) paths.add(issue.path.join("."));
    }
    throw new KayaNativeResponseError(message, {
      operation: "CatalogueClimb",
      kind: "validation",
      paths: [...paths],
    });
  }
  throw new Error(message);
}

export class KayaCatalogueAdapter implements ClimbingCatalogueAdapter {
  readonly providerId = "kaya";
  readonly #fetchFn: typeof fetch;
  readonly #getAccessToken: () => Promise<string | null>;
  constructor(fetchFn: typeof fetch, getAccessToken: () => Promise<string | null>) {
    this.#fetchFn = fetchFn;
    this.#getAccessToken = getAccessToken;
  }

  async #request(
    queryText: string,
    variables: Record<string, unknown>,
    token: string | null = null,
  ): Promise<unknown> {
    const body = await this.#requestOnce(queryText, variables, token);
    if (!kayaInternalServiceErrorSchema.safeParse(body).success) return body;
    // Kaya intermittently answers with INTERNAL_SERVER_ERROR; retry once. The retry goes through the
    // caller-supplied fetch so their rate limiter and abort signal still apply. If it fails or
    // answers with something no caller accepts, the first answer stands, so pagination keeps the
    // pages it already has.
    return this.#requestOnce(queryText, variables, token).then(
      (retried) => (isUsableKayaAnswer(retried) ? retried : body),
      (error: unknown) => {
        if (isInterruptedKayaPage(error)) throw error;
        return body;
      },
    );
  }

  async #requestOnce(
    queryText: string,
    variables: Record<string, unknown>,
    token: string | null = null,
  ): Promise<unknown> {
    const response = await this.#fetchFn(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        origin,
        referer: `${origin}/`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ query: queryText, variables }),
    });
    if (!response.ok)
      throw new Error(
        `Kaya catalogue request failed (HTTP ${response.status}); ${token ? "sync or reconnect Kaya and retry catalogue enrichment." : "retry catalogue enrichment later."}`,
      );
    if (
      response.redirected ||
      (response.url && new URL(response.url).origin !== new URL(endpoint).origin)
    )
      throw new Error("Kaya catalogue returned an unexpected redirect.");
    return response.json().then(undefined, (cause: unknown) => {
      if (isInterruptedKayaPage(cause)) throw cause;
      throw new Error("Kaya catalogue returned malformed JSON; retry later.", { cause });
    });
  }

  async #native(
    id: string,
    token: string,
    publicClimb?: ClassifiedClimb,
  ): Promise<CatalogueCandidate> {
    const body = await this.#request(
      `query CatalogueClimb { climb(id:"${id}") { ${nativeClimbFields} lead is_trad tags { id name tag_type_id } } }`,
      {},
      token,
    );
    const result = nativeSchema.safeParse(body);
    if (!result.success || result.data.errors?.length)
      throwKayaResponseError(
        body,
        "Kaya authenticated catalogue lookup returned invalid or rejected climb details; sync or reconnect Kaya and retry.",
        result.success ? [] : result.error.issues,
      );
    if (result.data.data.climb.id !== id)
      throw new Error(
        "Kaya authenticated catalogue lookup returned a different climb ID; retry later.",
      );
    const nativeClimb = result.data.data.climb;
    if (publicClimb) {
      for (const key of ["gym", "board", "destination", "area", "subarea"] as const) {
        const nativePlace = nativeClimb[key];
        const publicPlace = publicClimb[key];
        if (nativePlace && publicPlace?.id === nativePlace.id)
          nativeClimb[key] = { ...publicPlace, ...nativePlace };
      }
    }
    return candidate(nativeClimb);
  }

  async search(seed: CatalogueSeed): Promise<CatalogueSearchResult> {
    if (seed.providerId === this.providerId) {
      if (seed.externalId !== null && !/^\d+$/.test(seed.externalId))
        throw new Error("Kaya catalogue source ID must be numeric.");
      if (seed.sourceUrl) {
        const source = URL.parse(seed.sourceUrl);
        if (
          !source ||
          source.origin !== origin ||
          source.username ||
          source.password ||
          !/^\/climb\/[^/]+$/.test(source.pathname)
        )
          throw new Error("Kaya catalogue source URL must be a Kaya climb URL.");
      }
    }
    const token = await this.#getAccessToken();
    const id =
      (seed.providerId === this.providerId ? seed.externalId : null) ??
      referencedId(seed, this.providerId);
    if (token && id && /^\d+$/u.test(id))
      return {
        candidates: [await this.#native(id, token)],
        ...coverageResult("confirmed"),
      };
    const candidates: CatalogueCandidate[] = [];
    const evidence: CatalogueCandidate[] = [];
    const seen = new Map<string, string>();
    const pending = catalogueSearchNames(seed).map((name) => ({
      name,
      offset: 0,
      seen: new Set<string>(),
    }));
    if (!pending.length) return { candidates: [], ...coverageResult("unverified") };
    let partial = false;
    try {
      for (let page = 0; page < 3 && pending.length; page++) {
        const current = pending.shift();
        if (!current) break;
        const body = await this.#request(query, {
          name: current.name,
          offset: current.offset,
          count: 20,
        });
        const parsed = searchSchema.safeParse(body);
        if (!parsed.success || parsed.data.errors?.length)
          throwKayaResponseError(
            body,
            "Kaya catalogue returned an invalid or rejected search response; retry later.",
          );
        const rows = parsed.data.data.webSearchForClimb;
        let repeated = false;
        for (const climb of rows) {
          if (current.seen.has(climb.id)) repeated = true;
          current.seen.add(climb.id);
          const observation = JSON.stringify(climb);
          if (seen.get(climb.id) === observation) continue;
          if (seen.has(climb.id)) repeated = true;
          seen.set(climb.id, observation);
          if (
            [seed.name, ...(seed.aliases ?? [])].some(
              (name) => catalogueNameMatch(name, climb) !== null,
            ) ||
            (seed.providerId === this.providerId && seed.externalId === climb.id)
          ) {
            if (token && candidates.some((row) => row.externalId === climb.id))
              evidence.push(candidate(climb));
            else
              candidates.push(
                token ? await this.#native(climb.id, token, climb) : candidate(climb),
              );
          } else evidence.push(candidate(climb));
        }
        current.offset += 20;
        if (repeated) partial = true;
        else if (rows.length >= 20) pending.push(current);
      }
    } catch (error) {
      interruptSearch(error, candidates, evidence);
    }
    return {
      candidates,
      ...(evidence.length ? { evidence } : {}),
      ...coverageResult(partial || pending.length ? "truncated" : "confirmed"),
    };
  }

  async getDetails(target: CatalogueTarget): Promise<CatalogueDetails> {
    const source = URL.parse(target.url ?? "");
    const area = target.scope === "area";
    const prefix = area ? "/location/" : "/climb/";
    const segment = source?.pathname.slice(prefix.length);
    if (
      !source ||
      source.origin !== origin ||
      source.username ||
      source.password ||
      !source.pathname.startsWith(prefix) ||
      !segment ||
      segment.includes("/")
    )
      throw new Error("KAYA details need a catalogue URL.");
    const slug = decodeURIComponent(segment);
    const url = origin + prefix + encodeURIComponent(slug);
    const errors = z.array(z.unknown()).max(0).optional();
    if (area) {
      const result = await this.#request(
        `query LocationDetail($slug:String!){webLocation(slug:$slug){${publicLocationFields} photo_url}}`,
        { slug },
      );
      const place = z
        .object({
          errors,
          data: z.object({
            webLocation: location.extend({
              id: z.literal(target.id),
              slug: z.literal(slug),
              photo_url: z.httpUrl().nullish(),
            }),
          }),
        })
        .parse(result).data.webLocation;
      return {
        url,
        name: place.name,
        sections: catalogueLocation(place, false).context?.sections,
        photos: place.photo_url ? [{ url: place.photo_url }] : [],
      };
    }
    const result = await this.#request(
      "query ClimbDetail($slug:String!){webClimb(slug:$slug){id slug name grade{name} description rating}}",
      { slug },
    );
    const climb = z
      .object({
        errors,
        data: z.object({
          webClimb: z.object({
            id: z.literal(target.id),
            slug: z.literal(slug),
            name: z.string(),
            grade: climbSchema.shape.grade,
            description: z.string().nullish(),
            rating: z.number().nullish(),
          }),
        }),
      })
      .parse(result).data.webClimb;
    const text = cataloguePlainText(climb.description);
    return {
      url,
      name: climb.name,
      grade: climb.grade?.name,
      rating: climb.rating,
      sections: text
        ? [{ text, label: "Description", sourceKey: "description", inheritedFrom: null }]
        : [],
    };
  }

  async #community(
    target: CatalogueTarget,
    first: number,
    kind: "Posts" | "ClimbMediaLinks",
    fields: string,
  ) {
    const area = target.scope === "area";
    const field = `web${kind}For${area ? "Location" : "Climb"}`;
    const result = await this.#request(
      `query Community($id:ID!,$count:Int!){
      ${field}(${area ? "location_id" : "climb_id"}:$id,count:$count,offset:0){${fields}}
    }`,
      {
        id: z.string().regex(/^\d+$/).parse(target.id),
        count: z.number().int().min(1).max(50).parse(first),
      },
    );
    return z
      .object({
        errors: z.array(z.unknown()).max(0).optional(),
        data: z.record(z.string(), z.unknown()),
      })
      .parse(result).data[field];
  }

  async getMediaLinks(target: CatalogueTarget, first: number) {
    const rows = await this.#community(target, first, "ClimbMediaLinks", "id url thumbnail_url");
    return z
      .array(z.object({ id: z.string(), url: z.httpUrl(), thumbnail_url: z.httpUrl().nullish() }))
      .parse(rows)
      .slice(0, first)
      .map((link) => ({ id: link.id, url: link.url, thumbnailUrl: link.thumbnail_url }));
  }

  async getPosts(target: CatalogueTarget, first: number) {
    const rows = await this.#community(
      target,
      first,
      "Posts",
      "id items{id climb{slug} caption photo_url video_url ascent{comment photo{photo_url} video{video_url}}}",
    );
    const item = z.object({
      id: z.string(),
      climb: z.object({ slug: z.string() }).nullish(),
      caption: z.string().nullish(),
      photo_url: z.httpUrl().nullish(),
      video_url: z.httpUrl().nullish(),
      ascent: z
        .object({
          comment: z.string().nullish(),
          photo: z.object({ photo_url: z.httpUrl() }).nullish(),
          video: z.object({ video_url: z.httpUrl() }).nullish(),
        })
        .nullish(),
    });
    return z
      .array(z.object({ id: z.string(), items: z.array(item) }))
      .parse(rows)
      .flatMap((post) =>
        post.items.map((entry) => ({
          postId: post.id,
          sourceUrl: entry.climb?.slug
            ? `${origin}/post/${encodeURIComponent(entry.climb.slug)}/${encodeURIComponent(post.id)}/${encodeURIComponent(entry.id)}`
            : null,
          text: entry.ascent?.comment?.trim() || null,
          caption: entry.caption?.trim() || null,
          photoUrl: entry.photo_url ?? entry.ascent?.photo?.photo_url,
          videoUrl: entry.video_url ?? entry.ascent?.video?.video_url,
        })),
      )
      .slice(0, first);
  }
  async searchAreas(input: string): Promise<CatalogueAreaResult> {
    const name = areaNameSchema.parse(input);
    const token = await this.#getAccessToken();
    const body = await this.#request(
      locationQuery,
      { name, offset: 0, count: kayaPageSize },
      token,
    );
    const parsed = areasSchema.safeParse(body);
    if (!parsed.success || parsed.data.errors?.length)
      throwKayaResponseError(body, "Kaya returned an invalid area search response; retry later.");
    const rows = parsed.data.data.webSearchForLocation;
    let verifiedState: z.infer<typeof areaSchema> | null = null;
    const normalizedName = normalizeCatalogueName(name);
    const isDirectUsState = (item: z.infer<typeof areaSchema>) =>
      item.location_type.id === "2" &&
      isUsStateName(item.name) &&
      item.parent_location?.name === "United States" &&
      !item.parent_location.parent_location;
    const isMatchingUsState = (item: z.infer<typeof areaSchema>) =>
      isDirectUsState(item) && normalizeCatalogueName(item.name) === normalizedName;
    const stateRecoveryNeeded = isUsStateName(name) && !rows.some(isMatchingUsState);
    if (stateRecoveryNeeded) {
      const sitemapResponse = await this.#fetchFn(sitemapUrl, { redirect: "error" });
      if (!sitemapResponse.ok || sitemapResponse.redirected)
        throw new Error(
          `Kaya destination sitemap request failed (HTTP ${sitemapResponse.status}).`,
        );
      const $ = load(await sitemapResponse.text(), { xml: true });
      const slugs = $("loc")
        .toArray()
        .flatMap((node) => {
          const locationUrl = $(node).text().trim();
          const locationPrefix = `${origin}/location/`;
          if (!locationUrl.startsWith(locationPrefix)) return [];
          const match = /^(([a-z-]+)-\d+)$/iu.exec(locationUrl.slice(locationPrefix.length));
          const slug = match?.[1];
          const stateName = match?.[2]?.replaceAll("-", " ");
          return slug && stateName && normalizeCatalogueName(stateName) === normalizedName
            ? [slug]
            : [];
        });
      const uniqueSlugs = [...new Set(slugs)];
      if (uniqueSlugs.length === 1) {
        const slug = uniqueSlugs[0];
        if (!slug) throw new Error("Kaya state destination slug was missing.");
        const detail = await this.#request(stateLocationQuery, { slug });
        const detailSchema = z.object({
          data: z.object({ webLocation: areaSchema.nullable() }),
          errors: z.array(z.unknown()).optional(),
        });
        const parsedDetail = detailSchema.safeParse(detail);
        if (!parsedDetail.success || parsedDetail.data.errors?.length)
          throwKayaResponseError(detail, "Kaya returned an invalid state destination response.");
        const found = parsedDetail.data.data.webLocation;
        if (found && found.slug === slug && isMatchingUsState(found)) verifiedState = found;
      }
    }
    const searchRows = verifiedState ? [verifiedState, ...rows] : rows;
    const areas = new Map<string, CatalogueAreaResult["areas"][number]>();
    for (const item of searchRows) {
      if (!["2", "3", "4"].includes(item.location_type.id)) continue;
      if (areas.has(item.id)) continue;
      const coordinates =
        item.latitude != null && item.longitude != null
          ? { latitude: item.latitude, longitude: item.longitude }
          : null;
      areas.set(item.id, {
        externalId: item.id,
        name: item.name,
        scope: "area" as const,
        coordinates,
        url: `${origin}/location/${encodeURIComponent(item.slug)}`,
        ancestors: parentNames(item.parent_location),
        ...(isDirectUsState(item) ? { regionKind: "us-state" as const } : {}),
      });
      if (areas.size === kayaPageSize) break;
    }
    return {
      areas: [...areas.values()],
      ...coverageResult(
        rows.length >= kayaPageSize || new Set(rows.map((row) => row.id)).size < rows.length
          ? "truncated"
          : !stateRecoveryNeeded && areas.size === rows.length
            ? "confirmed"
            : "unverified",
      ),
    };
  }

  async getAreaRoutes(
    areaId: string,
    options?: { includeChildren?: boolean },
  ): Promise<CatalogueSearchResult> {
    if (!/^\d+$/.test(areaId)) throw new Error("Kaya area ID must be numeric.");
    const token = await this.#getAccessToken();
    const matching = new Map<string, ClassifiedClimb>();
    const children = new Map<string, CatalogueAreaResult["areas"][number]>();
    const seenClimbs = new Set<string>();
    const seenChildIds = new Set<string>();
    let sourceArea: CatalogueLocation | undefined;
    let offset = 0;
    let climbsActive = true;
    let childrenActive = options?.includeChildren === true;
    let climbsTruncated = false;
    let childrenTruncated = false;
    while (climbsActive || childrenActive) {
      let climbRows: z.infer<typeof climbSchema>[] = [];
      let childRows: z.infer<typeof areaSchema>[] = [];
      try {
        const queryText =
          climbsActive && childrenActive
            ? locationClimbsWithChildrenQuery
            : climbsActive
              ? locationClimbsQuery
              : locationChildrenQuery;
        const body = await this.#request(
          queryText,
          { location_id: areaId, offset, count: kayaPageSize },
          token,
        );
        if (climbsActive && childrenActive) {
          const parsed = climbsAndChildrenForLocationSchema.safeParse(body);
          if (!parsed.success || parsed.data.errors?.length)
            throwKayaResponseError(body, "Kaya returned invalid area routes; retry later.");
          climbRows = parsed.data.data.webClimbsForLocation;
          childRows = parsed.data.data.webLocationsForLocation;
        } else if (climbsActive) {
          const parsed = climbsForLocationSchema.safeParse(body);
          if (!parsed.success || parsed.data.errors?.length)
            throwKayaResponseError(body, "Kaya returned invalid area routes; retry later.");
          climbRows = parsed.data.data.webClimbsForLocation;
        } else {
          const parsed = locationChildrenSchema.safeParse(body);
          if (!parsed.success || parsed.data.errors?.length)
            throwKayaResponseError(body, "Kaya returned invalid area children; retry later.");
          childRows = parsed.data.data.webLocationsForLocation;
        }
      } catch (error) {
        if (offset === 0 || !isInterruptedKayaPage(error)) throw error;
        climbsTruncated ||= climbsActive;
        childrenTruncated ||= childrenActive;
        break;
      }
      if (climbsActive) {
        let added = 0;
        for (const climb of climbRows) {
          if (seenClimbs.has(climb.id)) continue;
          seenClimbs.add(climb.id);
          added += 1;
          if (climb.gym || climb.board) continue;
          for (const place of [climb.destination, climb.area, climb.subarea])
            if (place?.id === areaId && place.name) sourceArea ??= catalogueLocation(place, false);
          const deepest = climb.subarea?.id ?? climb.area?.id ?? climb.destination?.id;
          if (deepest === areaId) matching.set(climb.id, climb);
        }
        // Repeated rows shift offset pages, so other rows may have been skipped.
        if (added < climbRows.length) climbsTruncated = true;
        if (climbRows.length < kayaPageSize || added === 0) climbsActive = false;
      }
      if (childrenActive) {
        let added = 0;
        for (const item of childRows) {
          if (seenChildIds.has(item.id)) continue;
          seenChildIds.add(item.id);
          added += 1;
          if (
            item.parent_location?.id !== areaId ||
            !["2", "3", "4"].includes(item.location_type.id)
          )
            continue;
          children.set(item.id, {
            externalId: item.id,
            name: item.name,
            scope: "area",
            coordinates:
              item.latitude != null && item.longitude != null
                ? { latitude: item.latitude, longitude: item.longitude }
                : null,
            url: `${origin}/location/${encodeURIComponent(item.slug)}`,
            ancestors: parentNames(item.parent_location),
          });
        }
        if (added < childRows.length) childrenTruncated = true;
        if (childRows.length < kayaPageSize || added === 0) childrenActive = false;
      }
      if (!climbsActive && !childrenActive) break;
      offset += climbsActive ? climbRows.length : childRows.length;
    }
    const candidates = [...matching.values()].map(candidate);
    return {
      candidates,
      // KAYA exposes no public totals, so finishing every page still proves nothing.
      ...coverageResult(climbsTruncated ? "truncated" : "unverified"),
      ...(options?.includeChildren
        ? {
            childAreas: {
              areas: [...children.values()],
              ...coverageResult(childrenTruncated ? "truncated" : "unverified"),
            },
          }
        : {}),
      searchArea: sourceArea ?? {
        externalId: areaId,
        name: null,
        scope: "area",
        coordinates: null,
      },
    };
  }
}
