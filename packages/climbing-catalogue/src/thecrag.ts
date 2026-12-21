import { z } from "zod";
import {
  type CatalogueCandidate,
  type CatalogueSearchResult,
  type CatalogueSeed,
  type ClimbingCatalogueAdapter,
  catalogueCandidateSchema,
} from "./contracts.ts";
import { catalogueNameMatch, catalogueSearchNames } from "./matching.ts";
import type { ClimbTick, TickProvider } from "./ticks.ts";

const identifier = z
  .union([z.string().regex(/^[1-9]\d*$/), z.number().int().positive().safe()])
  .transform(String);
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

/** Route discovery through theCrag JSON endpoints. */
export class TheCragCatalogueAdapter implements ClimbingCatalogueAdapter {
  readonly providerId = "thecrag" as const;
  protected readonly credentials: "same-origin" | "omit" = "same-origin";
  readonly #request: typeof fetch;
  readonly #origin: string;

  constructor(config: { request: typeof fetch; environment: "sandpit" | "production" }) {
    if (config.environment !== "sandpit" && config.environment !== "production")
      throw new Error("theCrag environment must be sandpit or production.");
    this.#request = config.request;
    this.#origin =
      config.environment === "sandpit" ? "https://sandpit.thecrag.com" : "https://www.thecrag.com";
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

  async #route(id: string): Promise<CatalogueCandidate> {
    const url = new URL(`/api/node/id/${encodeURIComponent(id)}`, this.#origin);
    url.searchParams.set("show", "ancestors");
    const parsed = routeDetailEnvelope.safeParse(await this.#get(url));
    if (!parsed.success || parsed.data.data.id !== id)
      throw new TheCragCatalogueError("invalid_response");
    const route = parsed.data.data;
    return catalogueCandidateSchema.parse({
      providerId: this.providerId,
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

  protected lookupUrl(name: string, origin: string): URL | null {
    const url = new URL("/api/lookup/node", origin);
    url.searchParams.set("search", name);
    url.searchParams.set("ancestor", "7546063");
    url.searchParams.set("page-size", "25");
    return url;
  }

  async search(seed: CatalogueSeed): Promise<CatalogueSearchResult> {
    const reference = seed.references?.find(({ providerId }) => providerId === this.providerId);
    const nativeId =
      seed.providerId === this.providerId
        ? (seed.externalId ?? reference?.externalId)
        : reference?.externalId;
    if (nativeId) {
      const id = identifier.safeParse(nativeId);
      if (!id.success) throw new Error("theCrag route ID must be a positive numeric ID.");
      return { candidates: [await this.#route(id.data)], complete: true };
    }

    const names = catalogueSearchNames(seed).slice(0, 3);
    const ids = new Set<string>();
    for (const name of names) {
      const lookupUrl = this.lookupUrl(name, this.#origin);
      if (!lookupUrl) continue;
      const parsed = lookupResponse.safeParse(await this.#get(lookupUrl));
      if (!parsed.success) throw new TheCragCatalogueError("invalid_response");
      for (const hit of parsed.data.data) {
        if (hit.type === "route" && catalogueNameMatch(name, hit) !== null) ids.add(hit.id);
        if (ids.size >= 5) break;
      }
      if (ids.size >= 5) break;
    }
    const candidates: CatalogueCandidate[] = [];
    for (const id of ids) candidates.push(await this.#route(id));
    return { candidates, complete: false };
  }
}

/** theCrag lookup using caller-authorized application API access. */
export class TheCragApiCatalogueAdapter extends TheCragCatalogueAdapter {
  protected override readonly credentials = "omit";

  protected override lookupUrl(name: string, origin: string): URL | null {
    if (name === "." || name === "..") return null;
    const safeName = encodeURIComponent(name);
    return new URL(
      `/api/facet/nodes/of-node-type/route/at/7546063/fuzzy-search/${safeName}/?page=1&perPage=25`,
      origin,
    );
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
