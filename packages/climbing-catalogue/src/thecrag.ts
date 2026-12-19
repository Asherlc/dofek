import { validateHeaderValue } from "node:http";
import { z } from "zod";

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
