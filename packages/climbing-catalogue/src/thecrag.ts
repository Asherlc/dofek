import { validateHeaderValue } from "node:http";
import { z } from "zod";
import type { ClimbTick, TickProvider } from "./ticks.ts";

const integer = z
  .union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
  .pipe(z.number().int().nonnegative().safe());
const identifier = z
  .union([z.string().regex(/^[1-9]\d*$/), z.number().int().positive().safe()])
  .transform(String);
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
    try {
      validateHeaderValue("X-CData-Key", `key=${key}`);
    } catch {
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
