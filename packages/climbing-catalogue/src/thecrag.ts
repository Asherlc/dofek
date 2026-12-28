import { load } from "cheerio";
import { CookieJar } from "tough-cookie";
import { z } from "zod";
import { cataloguePlainText } from "./area-context.ts";
import {
  type CatalogueAreaResult,
  type CatalogueCandidate,
  type CatalogueDetails,
  type CatalogueSearchResult,
  type CatalogueSeed,
  type CatalogueTarget,
  type ClimbingCatalogueAdapter,
  catalogueCandidateSchema,
  coverageResult,
  nearbySchema,
} from "./contracts.ts";
import {
  catalogueAreasAreNearby,
  catalogueNameMatch,
  catalogueSearchNames,
  nameRank,
  referencedId,
} from "./matching.ts";
import { interruptSearch } from "./search.ts";
import type { ClimbTick, TickProvider } from "./ticks.ts";

const identifier = z
  .union([z.string().regex(/^[1-9]\d*$/), z.number().int().positive().safe()])
  .transform(String);
const lookupPageSize = 25;
function lookupTruncated(hits: readonly { id: string }[]) {
  return hits.length >= lookupPageSize || new Set(hits.map((hit) => hit.id)).size < hits.length;
}
const lookupResponse = z.object({
  data: z.array(
    z.object({
      id: identifier,
      name: z.string().trim().min(1),
      type: z.string(),
    }),
  ),
});
const routeDetail = z.object({
  id: identifier,
  type: z.literal("route"),
  name: z.string().trim().min(1),
  grade: z.string().nullish(),
  ancestors: z.array(z.object({ id: identifier, name: z.string().trim().min(1) })),
});
const routeDetailEnvelope = z.object({ data: routeDetail });
function routeCandidate(route: z.infer<typeof routeDetail>): CatalogueCandidate {
  return catalogueCandidateSchema.parse({
    providerId: "thecrag",
    externalId: route.id,
    url: `https://www.thecrag.com/route/${route.id}`,
    name: route.name,
    kind: null,
    setting: null,
    locations: route.ancestors.map((ancestor) => ({
      externalId: ancestor.id,
      name: ancestor.name,
      scope: "area",
      coordinates: null,
    })),
    grade: route.grade ?? null,
    angle: null,
    tags: [],
  });
}
const mapNode = z.object({
  id: identifier,
  name: z.string().trim().min(1),
  center: z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]).optional(),
  children: z.array(z.unknown()).optional(),
});
const mapResponse = z.object({ data: z.object({ visible: z.array(z.unknown()) }) });
type MapAncestor = { name: string; parent: MapAncestor | null };
const childRouteSchema = z.object({
  id: identifier,
  name: z.string().trim().min(1),
  type: z.literal("route"),
  parentID: identifier,
  grade: z.string().nullish(),
});
const childRoutesSchema = z.object({ data: z.array(childRouteSchema) });
const childAreasSchema = z.object({
  data: z.array(
    z.object({ id: identifier, name: z.string().trim().min(1), type: z.literal("area") }),
  ),
  query: z.object({ id: identifier }),
});

function hasValidHeaderValueCharacters(value: string): boolean {
  // Match Node's HTTP header-value byte range: horizontal tab, visible ASCII, and Latin-1.
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code !== 0x09 && !(code >= 0x20 && code <= 0x7e) && !(code >= 0x80 && code <= 0xff))
      return false;
  }
  return true;
}

export class TheCragCatalogueError extends Error {
  readonly reason: "http" | "transport" | "invalid_response";
  readonly status: number | null;
  constructor(reason: "http" | "transport" | "invalid_response", status: number | null = null) {
    super("theCrag catalogue lookup failed.");
    this.reason = reason;
    this.status = status;
  }
}

function catalogueOrigin(environment: "sandpit" | "production") {
  if (environment !== "sandpit" && environment !== "production")
    throw new Error("theCrag environment must be sandpit or production.");
  return environment === "sandpit" ? "https://sandpit.thecrag.com" : "https://www.thecrag.com";
}

// Keep only the cookie jar and transport alive after sign-in, never the login inputs.
function sessionRequest(origin: string, request: typeof fetch): typeof fetch {
  const cookies = new CookieJar();
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== origin) throw new TheCragCatalogueError("transport");
    const api = url.pathname.startsWith("/api/");
    if (api) url.searchParams.set("cookieAuth", "1");
    const headers = new Headers(init?.headers);
    if (api || init?.method === "POST") {
      const active = cookies.getCookiesSync(url);
      if (!active.some((cookie) => cookie.key === "ApacheSessionID" && cookie.value))
        throw new TheCragCatalogueError("transport");
      headers.set("Cookie", active.map((cookie) => cookie.cookieString()).join("; "));
    }
    const response = await request(url.href, {
      ...init,
      headers,
      credentials: "omit",
      cache: "no-store",
      redirect: init?.method === "POST" ? "manual" : "error",
    });
    if (response.redirected || (response.url && new URL(response.url).origin !== origin))
      throw new TheCragCatalogueError("invalid_response");
    for (const value of response.headers.getSetCookie()) cookies.setCookieSync(value, url);
    return response;
  };
}

/** Unofficial website sign-in for authorized Node callers. Returns only a read adapter. */
export async function signInToTheCrag({
  request,
  environment,
  username,
  password,
  onDiagnostic,
}: {
  request: typeof fetch;
  environment: "sandpit" | "production";
  username: string;
  password: string;
  onDiagnostic?: (error: Error) => void;
}): Promise<TheCragCatalogueAdapter> {
  const origin = catalogueOrigin(environment);
  if (!username?.trim() || !password)
    throw new Error("theCrag username and password are required.");
  const session = sessionRequest(origin, request);
  const target = `${origin}/home`;
  const login = `${origin}/CIDS/cgi-bin/cids.cgi`;
  const query = new URLSearchParams({
    "C:HideNavigation": "1",
    "C:State": "13216",
    "D:LoginTarget": target,
  });
  let stage = "loading the login form";
  try {
    const form = await session(`${login}?${query}`);
    if (!form.ok) throw new TheCragCatalogueError("http", form.status);
    const token = load(await form.text())('input[name="D:CSRF"]').attr("value");
    if (!token?.trim()) throw new TheCragCatalogueError("invalid_response");

    stage = "submitting the login form";
    const response = await session(login, {
      method: "POST",
      body: new URLSearchParams({
        "D:Login": username,
        "D:Password": password,
        "State:Login": "Login",
        "C:ResetContinueURL": "1",
        "D:LoginTarget": target,
        "C:Portal": "Default Licensee",
        "D:CSRF": token,
      }),
    });
    // Cancellation can wait for a transport observer to finish reading a clone.
    void response.body?.cancel().catch((error: unknown) => {
      onDiagnostic?.(
        new Error("theCrag login response body cancellation failed", {
          cause: error instanceof TypeError ? "TypeError" : "unknown",
        }),
      );
    });
    const location = response.headers.get("location");
    if (response.status !== 302 || !location || new URL(location, login).href !== target)
      throw new TheCragCatalogueError("invalid_response");

    stage = "confirming the signed-in account";
    const account = await session(`${origin}/api/account/id/me`);
    if (!account.ok) throw new TheCragCatalogueError("http", account.status);
    z.object({
      data: z.union([z.object({ id: identifier }), z.object({ accountID: identifier })]),
    }).parse(await account.json());
  } catch {
    // Upstream errors and response bodies can contain credentials or private account data.
    throw new Error(`theCrag sign-in failed while ${stage}.`);
  }
  return new TheCragCatalogueAdapter({ request: session, environment });
}

/** Route discovery through theCrag JSON endpoints. */
export class TheCragCatalogueAdapter implements ClimbingCatalogueAdapter {
  readonly adapterId: string = "thecrag-web";
  readonly providerId = "thecrag" as const;
  protected readonly credentials: "same-origin" | "omit" = "same-origin";
  readonly #request: typeof fetch;
  readonly #origin: string;

  constructor(config: { request: typeof fetch; environment: "sandpit" | "production" }) {
    this.#request = config.request;
    this.#origin = catalogueOrigin(config.environment);
  }

  async #get(url: URL): Promise<unknown> {
    let response: Response;
    try {
      const request = this.#request;
      response = await request(url.href, {
        method: "GET",
        redirect: "error",
        cache: "no-store",
        credentials: this.credentials,
        headers: { Accept: "application/json" },
      });
    } catch (error) {
      if (error instanceof TheCragCatalogueError) throw error;
      const statusCode =
        typeof error === "object" && error !== null && "statusCode" in error
          ? error.statusCode
          : null;
      if (
        typeof statusCode === "number" &&
        Number.isInteger(statusCode) &&
        statusCode >= 100 &&
        statusCode <= 599
      )
        throw new TheCragCatalogueError("http", statusCode);
      throw new TheCragCatalogueError("transport");
    }
    if (!response.ok) throw new TheCragCatalogueError("http", response.status);
    if (response.redirected || (response.url && new URL(response.url).origin !== this.#origin))
      throw new TheCragCatalogueError("invalid_response");
    try {
      return await response.json();
    } catch {
      throw new TheCragCatalogueError("invalid_response");
    }
  }

  async getDetailsBatch(
    targets: readonly CatalogueTarget[],
  ): Promise<(CatalogueDetails | Error)[]> {
    const ids = [
      ...new Set(
        targets.map((target) => target.id).filter((id) => identifier.safeParse(id).success),
      ),
    ];
    if (ids.length === 0 || ids.length > 50)
      return targets.map(() => new TheCragCatalogueError("invalid_response"));
    const url = new URL(
      ids.length === 1 ? `/api/node/id/${ids[0]}` : "/api/node/ids",
      this.#origin,
    );
    if (ids.length > 1) url.searchParams.set("id", ids.join(","));
    url.searchParams.set("show", "info,topo");
    url.searchParams.set("markupType", "html");
    const creditId = z.union([z.number(), z.string()]).transform(String).nullish();
    const record = z.object({
      type: z.enum(["area", "route"]),
      name: z.string().min(1),
      grade: z.string().nullish().catch(null),
      stars: z.number().nullish().catch(null),
      numberPhotos: z.number().int().nonnegative().nullish().catch(null),
      topos: z
        .array(
          z
            .object({ id: identifier, width: z.number().int(), height: z.number().int() })
            .nullable()
            .catch(null),
        )
        .optional()
        .catch(undefined),
      beta: z
        .array(
          z
            .object({
              name: z.string(),
              markupHTML: z.string(),
              inheritedFrom: z.object({ id: identifier }).nullish(),
              publisherID: creditId,
              copyrightID: creditId,
              attribute: z
                .object({ publication: z.object({ name: z.string() }).nullish() })
                .nullish(),
            })
            .nullable()
            .catch(null),
        )
        .optional()
        .catch(undefined),
    });
    const { data: payload } = z.object({ data: z.unknown() }).parse(await this.#get(url));
    const identity = z.object({ id: identifier });
    const rows = new Map<string, unknown>();
    for (const value of ids.length === 1 ? [payload] : z.array(z.unknown()).parse(payload)) {
      const claim = identity.safeParse(value);
      if (!claim.success) continue;
      const { id } = claim.data;
      // Any second claim makes the identity ambiguous, even if its contents are invalid.
      rows.set(id, rows.has(id) ? null : value);
    }
    return targets.map(({ id, scope }) => {
      const area = scope === "area";
      const parsed = record.safeParse(rows.get(id));
      if (!parsed.success || parsed.data.type !== (area ? "area" : "route"))
        return new TheCragCatalogueError("invalid_response");
      const data = parsed.data;
      return {
        name: data.name,
        grade: data.grade,
        rating: data.stars,
        photoCount: data.numberPhotos,
        topos: data.topos?.filter((topo) => topo !== null),
        url: `https://www.thecrag.com/${area ? "en/climbing/world/area" : "route"}/${id}`,
        sections: data.beta?.flatMap((entry, index) => {
          if (!entry) return [];
          const text = cataloguePlainText(entry.markupHTML);
          return text
            ? [
                {
                  sourceKey: `beta.${index}`,
                  label: entry.name,
                  text,
                  inheritedFrom: entry.inheritedFrom?.id ?? null,
                  publisherId: entry.publisherID,
                  copyrightId: entry.copyrightID,
                  credit: entry.attribute?.publication?.name,
                },
              ]
            : [];
        }),
      };
    });
  }
  async #route(id: string): Promise<CatalogueCandidate> {
    const url = new URL(`/api/node/id/${encodeURIComponent(id)}`, this.#origin);
    url.searchParams.set("show", "ancestors");
    const parsed = routeDetailEnvelope.safeParse(await this.#get(url));
    if (!parsed.success || parsed.data.data.id !== id)
      throw new TheCragCatalogueError("invalid_response");
    return routeCandidate(parsed.data.data);
  }

  protected lookupUrl(name: string, origin: string): URL | null {
    const url = new URL("/api/lookup/node", origin);
    url.searchParams.set("search", name);
    url.searchParams.set("ancestor", "7546063");
    url.searchParams.set("page-size", String(lookupPageSize));
    return url;
  }

  protected areaLookupUrl(name: string, origin: string): URL | null {
    return this.lookupUrl(name, origin);
  }

  async searchAreas(name: string): Promise<CatalogueAreaResult> {
    const safe = name.trim();
    if (!safe) throw new TheCragCatalogueError("invalid_response");
    const areas = new Map<string, CatalogueAreaResult["areas"][number]>();
    const url = this.areaLookupUrl(safe, this.#origin);
    if (!url) return { areas: [], ...coverageResult("unverified") };
    const parsed = lookupResponse.safeParse(await this.#get(url));
    if (!parsed.success) throw new TheCragCatalogueError("invalid_response");
    for (const hit of parsed.data.data) {
      if (hit.type !== "area") continue;
      areas.set(hit.id, {
        externalId: hit.id,
        name: hit.name,
        scope: "area",
        coordinates: null,
        url: `https://www.thecrag.com/en/climbing/world/area/${hit.id}`,
        ancestors: [],
      });
    }
    return {
      areas: [...areas.values()].slice(0, 25),
      ...coverageResult(lookupTruncated(parsed.data.data) ? "truncated" : "unverified"),
    };
  }

  async searchNearby(
    latitude: number,
    longitude: number,
    radiusMeters: number,
  ): Promise<CatalogueAreaResult> {
    nearbySchema.parse({ latitude, longitude, radiusMeters });
    const lat = radiusMeters / 111_320;
    const lon = lat / Math.cos((latitude * Math.PI) / 180);
    const bounds = [
      Math.max(-180, longitude - lon),
      Math.max(-90, latitude - lat),
      Math.min(180, longitude + lon),
      Math.min(90, latitude + lat),
    ].join(",");
    const url = new URL("/api/map/bbox/heirachy", this.#origin);
    url.searchParams.set("s", bounds);
    url.searchParams.set("f", "geometry");
    const parsed = mapResponse.safeParse(await this.#get(url));
    if (!parsed.success) throw new TheCragCatalogueError("invalid_response");
    const areas = new Map<string, CatalogueAreaResult["areas"][number]>();
    const pending: { node: unknown; parent: MapAncestor | null }[] = parsed.data.data.visible.map(
      (node) => ({ node, parent: null }),
    );
    let repeated = false;
    while (pending.length > 0) {
      const current = pending.pop();
      if (!current) break;
      const node = mapNode.safeParse(current.node);
      if (!node.success) throw new TheCragCatalogueError("invalid_response");
      if (node.data.center) {
        const ancestors: string[] = [];
        let ancestor = current.parent;
        while (ancestor) {
          ancestors.push(ancestor.name);
          ancestor = ancestor.parent;
        }
        ancestors.reverse();
        const area = {
          externalId: node.data.id,
          name: node.data.name,
          scope: "area" as const,
          coordinates: { latitude: node.data.center[1], longitude: node.data.center[0] },
          url: `https://www.thecrag.com/en/climbing/world/area/${node.data.id}`,
          ancestors,
        };
        if (catalogueAreasAreNearby(area, { coordinates: { latitude, longitude } }, radiusMeters)) {
          if (areas.has(area.externalId)) repeated = true;
          areas.set(area.externalId, area);
        }
      }
      for (const child of node.data.children ?? [])
        pending.push({ node: child, parent: { name: node.data.name, parent: current.parent } });
    }
    return {
      areas: [...areas.values()].slice(0, 25),
      ...coverageResult(repeated || areas.size > 25 ? "truncated" : "unverified"),
    };
  }

  async getAreaRoutes(
    areaId: string,
    options?: { includeChildren?: boolean },
  ): Promise<CatalogueSearchResult> {
    const id = identifier.parse(areaId);
    const areaUrl = new URL(`/api/node/id/${id}`, this.#origin);
    areaUrl.searchParams.set("show", "ancestors");
    const detail = z
      .object({
        data: z.object({
          id: identifier,
          type: z.literal("area"),
          name: z.string().trim().min(1),
          ancestors: z.array(z.object({ id: identifier, name: z.string().trim().min(1) })),
        }),
      })
      .safeParse(await this.#get(areaUrl));
    if (!detail.success || detail.data.data.id !== id)
      throw new TheCragCatalogueError("invalid_response");
    const url = new URL(`/api/node/id/${id}/children/route`, this.#origin);
    const routes = childRoutesSchema.safeParse(await this.#get(url));
    if (!routes.success) throw new TheCragCatalogueError("invalid_response");
    if (routes.data.data.some((route) => route.parentID !== id))
      throw new TheCragCatalogueError("invalid_response");
    const candidates: CatalogueCandidate[] = [];
    const seen = new Set<string>();
    for (const route of routes.data.data)
      if (!seen.has(route.id)) {
        if (seen.size === 200) break;
        seen.add(route.id);
        candidates.push(
          routeCandidate({
            ...route,
            ancestors: [...detail.data.data.ancestors, { id, name: detail.data.data.name }],
          }),
        );
      }
    let childAreas: CatalogueAreaResult | undefined;
    let childAreasFailed = false;
    if (options?.includeChildren) {
      const childrenUrl = new URL(`/api/node/id/${id}/children/area`, this.#origin);
      let childResponse: unknown;
      try {
        childResponse = await this.#get(childrenUrl);
      } catch {
        childAreasFailed = true;
      }
      if (!childAreasFailed) {
        const children = childAreasSchema.safeParse(childResponse);
        if (
          !children.success ||
          children.data.query.id !== id ||
          children.data.data.some((child) => child.id === id)
        )
          childAreasFailed = true;
        else {
          const unique = new Map<string, CatalogueAreaResult["areas"][number]>();
          for (const child of children.data.data)
            if (!unique.has(child.id))
              unique.set(child.id, {
                externalId: child.id,
                name: child.name,
                scope: "area",
                coordinates: null,
                url: `https://www.thecrag.com/en/climbing/world/area/${child.id}`,
                ancestors: [
                  ...detail.data.data.ancestors.map((ancestor) => ancestor.name),
                  detail.data.data.name,
                ],
              });
          childAreas = {
            areas: [...unique.values()].slice(0, 200),
            ...coverageResult(
              unique.size > 200 || unique.size < children.data.data.length
                ? "truncated"
                : "unverified",
            ),
          };
        }
      }
    }
    return {
      candidates,
      // Fewer routes than rows means the cap was reached or rows were repeated.
      ...coverageResult(seen.size < routes.data.data.length ? "truncated" : "unverified"),
      searchArea: { externalId: id, name: detail.data.data.name, scope: "area", coordinates: null },
      ...(childAreas ? { childAreas } : {}),
      ...(childAreasFailed ? { childAreasFailed: true } : {}),
    };
  }

  async search(seed: CatalogueSeed): Promise<CatalogueSearchResult> {
    const own = seed.providerId === this.providerId;
    const source = own && seed.sourceUrl ? URL.parse(seed.sourceUrl) : null;
    const urlId =
      source?.origin === "https://www.thecrag.com" && !source.username && !source.password
        ? /^\/route\/(\d+)\/?$/u.exec(source.pathname)?.[1]
        : undefined;
    const nativeId = (own ? seed.externalId : null) ?? referencedId(seed, this.providerId) ?? urlId;
    if (own && seed.sourceUrl && (!urlId || nativeId !== urlId))
      throw new Error("theCrag catalogue source URL is invalid or disagrees with the route ID.");
    if (nativeId) {
      const id = identifier.safeParse(nativeId);
      if (!id.success) throw new Error("theCrag route ID must be a positive numeric ID.");
      return {
        candidates: [await this.#route(id.data)],
        ...(urlId && !seed.externalId ? { resolvedSourceId: urlId } : {}),
        ...coverageResult("confirmed"),
      };
    }

    const allNames = catalogueSearchNames(seed);
    const names = allNames.slice(0, 3);
    let truncated = allNames.length > names.length;
    const ids = new Map<string, number>();
    let failure: unknown;
    try {
      for (const name of names) {
        const lookupUrl = this.lookupUrl(name, this.#origin);
        if (!lookupUrl) continue;
        const parsed = lookupResponse.safeParse(await this.#get(lookupUrl));
        if (!parsed.success) throw new TheCragCatalogueError("invalid_response");
        if (lookupTruncated(parsed.data.data)) truncated = true;
        for (const hit of parsed.data.data) {
          if (hit.type !== "route") continue;
          const match = catalogueNameMatch(name, hit);
          if (match) ids.set(hit.id, Math.min(ids.get(hit.id) ?? 3, nameRank(match)));
        }
        if (ids.size >= 5) {
          truncated = true;
          break;
        }
      }
    } catch (error) {
      if (!ids.size) throw error;
      failure = error;
    }
    const candidates: CatalogueCandidate[] = [];
    try {
      for (const [id] of [...ids].sort((left, right) => left[1] - right[1]).slice(0, 5))
        candidates.push(await this.#route(id));
    } catch (error) {
      interruptSearch(error, candidates);
    }
    if (failure) interruptSearch(failure, candidates);
    return { candidates, ...coverageResult(truncated ? "truncated" : "unverified") };
  }
}

/** theCrag lookup using caller-authorized application API access. */
export class TheCragApiCatalogueAdapter extends TheCragCatalogueAdapter {
  override readonly adapterId = "thecrag-api";
  protected override readonly credentials = "omit";

  protected override lookupUrl(name: string, origin: string): URL | null {
    if (name === "." || name === "..") return null;
    const safeName = encodeURIComponent(name);
    return new URL(
      `/api/facet/nodes/of-node-type/route/at/7546063/fuzzy-search/${safeName}/?page=1&perPage=25`,
      origin,
    );
  }

  protected override areaLookupUrl(name: string, origin: string): URL | null {
    if (name === "." || name === "..") return null;
    const url = new URL(
      `/api/facet/areas/at/7546063/prefix-search/${encodeURIComponent(name)}/`,
      origin,
    );
    url.searchParams.set("page", "1");
    url.searchParams.set("perPage", String(lookupPageSize));
    return url;
  }
}

const integer = z
  .union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
  .pipe(z.number().int().nonnegative().safe());
const pageSchema = z.object({
  data: z.object({
    account: z.object({ id: identifier }),
    ascents: z.array(z.object({ epoch: integer }).catchall(z.json())),
    numberAscents: integer,
    page: integer.pipe(z.number().positive()),
    perPage: integer.pipe(z.number().positive()),
  }),
});
const ascentSummaries = z.array(
  z.object({
    id: identifier,
    epoch: integer,
    date: z.string().nullish(),
    route: z.object({ id: identifier, name: z.string().nullish(), grade: z.string().nullish() }),
  }),
);

type PageOptions = { since?: number; signal?: AbortSignal };
type LogbookOptions = {
  onDiagnostic?: (error: Error, phase: "logbook_response" | "logbook_response_cancel") => void;
  /** Return only errors already sanitized by the caller's transport. */
  transportError?: (error: unknown) => Error | null;
};

export class TheCragAccessError extends Error {
  readonly status: 400 | 401 | 403 | null;
  constructor(status: 400 | 401 | 403 | null, message: string) {
    super(message);
    this.status = status;
  }
}

/** Owner-only access. Never used as a public discovery adapter. */
export class TheCragLogbookClient {
  readonly #fetch: typeof fetch;
  readonly #key: string;
  readonly #options: LogbookOptions;

  constructor(fetchFn: typeof fetch, key: string, options: LogbookOptions = {}) {
    if (!key?.trim())
      throw new TheCragAccessError(
        null,
        "Paste your personal API key from theCrag Settings > API Keys.",
      );
    if (!hasValidHeaderValueCharacters(key)) {
      throw new TheCragAccessError(
        null,
        "Your personal API key contains invalid characters. Copy it again from theCrag Settings > API Keys.",
      );
    }
    this.#fetch = fetchFn;
    this.#key = key;
    this.#options = options;
  }

  /** Return allowlisted owner ascent details, excluding comments and notes. */
  async fetchPage(page: number, options: PageOptions = {}) {
    const data = await this.fetchPrivatePage(page, options);
    const parsed = ascentSummaries.safeParse(data.ascents);
    if (!parsed.success) throw new Error("theCrag returned invalid ascent details.");
    return { ...data, ascents: parsed.data };
  }

  /** Explicit private import, including opaque ascent fields and personal notes. */
  async fetchPrivatePage(page: number, options: PageOptions = {}) {
    const url = new URL("https://www.thecrag.com/api/logbook/ascents");
    url.searchParams.set("page", String(z.number().int().positive().parse(page)));
    if (options.since !== undefined)
      url.searchParams.set("since", String(z.number().int().nonnegative().parse(options.since)));
    options.signal?.throwIfAborted();
    let response: Response;
    try {
      response = await this.#fetch(url.href, {
        method: "GET",
        redirect: "manual",
        cache: "no-store",
        credentials: "omit",
        headers: { Accept: "application/json", "X-CData-Key": `key=${this.#key}` },
        signal: options.signal,
      });
    } catch (error) {
      options.signal?.throwIfAborted();
      throw (
        this.#options.transportError?.(error) ??
        new Error("theCrag logbook request failed. Try again later.")
      );
    }
    options.signal?.throwIfAborted();
    if (response.redirected || (response.url && new URL(response.url).origin !== url.origin))
      throw new Error("Unexpected theCrag logbook redirect.");
    const status = response.status;
    if (status === 401)
      throw new TheCragAccessError(
        status,
        "The logbook API returned 401. Check your key in theCrag Settings > API Keys and reconnect.",
      );
    if (status === 400 || status === 403) {
      // The caller's HTTP observer may still be consuming a clone. Never delay the denial.
      void response.body?.cancel().catch((error: unknown) => {
        this.#options.onDiagnostic?.(
          new Error("theCrag logbook response body cancellation failed", {
            cause: error instanceof TypeError ? "TypeError" : "unknown",
          }),
          "logbook_response_cancel",
        );
      });
      throw new TheCragAccessError(
        status,
        `theCrag denied logbook access (${status}). Check your key, supporter status and weekly token budget.`,
      );
    }
    if (status === 429)
      throw new Error(
        "theCrag limited logbook access (429). Check your weekly usage budget in theCrag Settings > API Keys and try again when access is available.",
      );
    if (status !== 200)
      throw new Error(`theCrag logbook request failed (${status}). Try again or contact support.`);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      options.signal?.throwIfAborted();
      const error = new Error(
        "theCrag returned invalid logbook JSON. Try again or contact support.",
      );
      this.#options.onDiagnostic?.(error, "logbook_response");
      throw error;
    }
    options.signal?.throwIfAborted();
    const parsed = pageSchema.safeParse(body);
    if (!parsed.success)
      throw new Error(
        "theCrag returned an invalid logbook response. Try again or contact support.",
      );
    if (parsed.data.data.page !== page)
      throw new Error("theCrag returned a different logbook page.");
    return parsed.data.data;
  }
}

const decimalId = z
  .string()
  .regex(/^[1-9]\d*$/)
  .refine((id) => Number.isSafeInteger(Number(id)));
const writeTickSchema = z.object({
  climbId: decimalId,
  name: z.string().trim().min(1),
  date: z.iso.date(),
  discipline: z.enum(["lead", "top-rope", "boulder"]),
  outcome: z.enum(["Attempt", "Redpoint", "Flash", "Onsight", "Repeat"]),
  notes: z.string().optional(),
});
const writeEcho = z.object({ account: identifier.optional(), node: identifier.optional() });
const receipt = writeEcho.extend({ ascentID: identifier.optional() });
const writeOk = z.union([receipt, z.tuple([receipt]).transform(([item]) => item)]);
const writeResponse = z.object({
  ok: writeOk.optional(),
  data: writeEcho.loose().optional(),
  errors: z.never().optional(),
  error: z.never().optional(),
});

/** Writes confirmed theCrag ticks using only the caller's authenticated transport. */
export class TheCragTicks implements TickProvider {
  readonly providerId = "thecrag";
  readonly #request: typeof fetch;
  readonly #accountId: number;
  readonly #origin: string;
  readonly #auth: "application" | "web-session";
  readonly #leadStyle: ((climbId: string) => "Trad" | "Sport" | null) | undefined;

  constructor(config: {
    request: typeof fetch;
    accountId: string;
    environment: "sandpit" | "production";
    auth?: "application" | "web-session";
    leadStyle?: (climbId: string) => "Trad" | "Sport" | null;
  }) {
    const account = decimalId.safeParse(config.accountId);
    if (!account.success) throw new Error("theCrag account ID must be a positive numeric ID.");
    if (config.environment !== "sandpit" && config.environment !== "production")
      throw new Error("theCrag environment must be sandpit or production.");
    if (config.auth !== undefined && config.auth !== "application" && config.auth !== "web-session")
      throw new Error("theCrag auth must be application or web-session.");
    this.#request = config.request;
    this.#accountId = Number(account.data);
    this.#origin =
      config.environment === "sandpit" ? "https://sandpit.thecrag.com" : "https://www.thecrag.com";
    this.#auth = config.auth ?? "application";
    this.#leadStyle = config.leadStyle;
  }

  routeUrl(externalId: string): string | null {
    const id = decimalId.safeParse(externalId);
    return id.success ? `https://www.thecrag.com/route/${id.data}` : null;
  }

  async post(input: ClimbTick): Promise<string> {
    const tick = writeTickSchema.parse(input);
    const node = Number(tick.climbId);
    const leadStyle = tick.discipline === "lead" ? this.#leadStyle?.(tick.climbId) : undefined;
    if (tick.discipline === "lead" && leadStyle !== "Trad" && leadStyle !== "Sport")
      throw new Error("theCrag lead ticks require an explicit Trad or Sport style.");
    const climbedGearStyle =
      tick.discipline === "boulder"
        ? "boulder"
        : tick.discipline === "top-rope"
          ? "top-rope"
          : leadStyle?.toLowerCase();
    const disciplineTicks = {
      Redpoint: { lead: "redpoint", "top-rope": "clean", boulder: "send" },
      Repeat: { lead: "tick", "top-rope": "clean", boulder: "repeat" },
    } as const;
    const tickValue =
      tick.outcome === "Redpoint" || tick.outcome === "Repeat"
        ? disciplineTicks[tick.outcome][tick.discipline]
        : tick.outcome.toLowerCase();
    const body = {
      data: {
        account: this.#accountId,
        node,
        version: 2,
        climbedGearStyle,
        tick: tickValue,
        date: tick.date,
        ...(tick.notes === undefined ? {} : { comment: tick.notes }),
      },
    };
    const endpoint = `${this.#origin}/api/ascent/create`;
    const send = async (path: "/validate" | "") => {
      let response: Response;
      try {
        response = await this.#request(
          `${endpoint}${path}${this.#auth === "web-session" ? "?cookieAuth=1" : ""}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
            redirect: "error",
            cache: "no-store",
          },
        );
      } catch {
        throw new Error("theCrag tick request failed.");
      }
      if (response.status !== 202) throw new Error("theCrag rejected the tick request.");
      let raw: unknown;
      try {
        raw = await response.json();
      } catch {
        throw new Error("theCrag returned an invalid tick response.");
      }
      const result = writeResponse.safeParse(raw);
      if (!result.success) throw new Error("theCrag returned an invalid tick response.");
      const { data, ok } = result.data;
      if (path === "/validate") {
        if ((this.#auth === "web-session" || !ok) && (!data?.account || !data.node))
          throw new Error("theCrag did not confirm the account and route.");
        for (const key of ["version", "date", "tick", "climbedGearStyle"] as const) {
          if ((!ok || data?.[key] !== undefined) && data?.[key] !== body.data[key])
            throw new Error("theCrag returned a mismatched tick response.");
        }
      }
      for (const echo of [data, ok]) {
        if (
          (echo?.account !== undefined && echo.account !== String(this.#accountId)) ||
          (echo?.node !== undefined && echo.node !== tick.climbId)
        )
          throw new Error("theCrag returned a mismatched tick response.");
      }
      return ok?.ascentID;
    };
    await send("/validate");
    const created = await send("");
    if (!created) throw new Error("theCrag did not confirm a saved tick ID.");
    return created;
  }
}
