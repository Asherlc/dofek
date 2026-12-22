import { load } from "cheerio";
import { z } from "zod";
import { type CatalogueProviderId, catalogueProviderSchema } from "./contracts.ts";

export interface ClimbTick {
  climbId: string;
  name: string;
  date: string;
  discipline: "lead" | "top-rope" | "boulder";
  outcome: "Attempt" | "Redpoint" | "Flash" | "Onsight" | "Repeat";
  grade?: string;
  notes?: string;
}

export interface TickProvider {
  readonly providerId: CatalogueProviderId;
  routeUrl(externalId: string): string | null;
  post?(tick: ClimbTick): Promise<string>;
}

export class ManualTickEntryRequiredError extends Error {
  constructor() {
    super("This provider requires manual entry.");
    this.name = "ManualTickEntryRequiredError";
  }
}

type TickPostResult =
  | { providerId: CatalogueProviderId; status: "fulfilled"; value: string }
  | { providerId: CatalogueProviderId; status: "rejected"; reason: unknown };

export class MountainProjectTicks implements TickProvider {
  readonly providerId = "mountain-project";
  readonly #request: typeof fetch | undefined;

  constructor(config?: { request: typeof fetch }) {
    this.#request = config?.request;
  }

  routeUrl(externalId: string) {
    return typeof externalId === "string" && /^[0-9]{1,16}$/.test(externalId)
      ? `https://www.mountainproject.com/route/${externalId}`
      : null;
  }

  async post(input: ClimbTick): Promise<string> {
    const request = this.#request;
    if (!request) throw new ManualTickEntryRequiredError();
    const tick = mountainProjectTickSchema.parse(input);
    const publicResponse = await fetch(
      `https://www.mountainproject.com/api/v2/routes/${tick.climbId}`,
      { redirect: "error", cache: "no-store" },
    );
    if (!publicResponse.ok)
      throw new Error(`Mountain Project route lookup failed (HTTP ${publicResponse.status}).`);
    const route = mountainProjectRouteSchema.parse(await publicResponse.json());
    if (String(route.id) !== tick.climbId)
      throw new Error("Mountain Project route ID does not match the requested climb.");
    const canonicalUrl = canonicalMountainProjectUrl(route.url, tick.climbId);

    const routePage = await request(canonicalUrl, { redirect: "error", cache: "no-store" });
    if (!routePage.ok)
      throw new Error(`Mountain Project route page failed (HTTP ${routePage.status}).`);
    const previousIds = readMountainProjectTickIds(await routePage.text());

    const formResponse = await request(
      `https://www.mountainproject.com/ajax/edit-tick/${tick.climbId}/0`,
      {
        headers: { "X-Requested-With": "XMLHttpRequest" },
        redirect: "error",
        cache: "no-store",
      },
    );
    if (!formResponse.ok)
      throw new Error(`Mountain Project tick form failed (HTTP ${formResponse.status}).`);
    const form = readMountainProjectTickForm(await formResponse.text(), tick);

    const body = new URLSearchParams({
      style: form.style,
      date: tick.date,
      pitches: form.pitches,
      comments: tick.notes ?? "",
      _token: form.token,
      id: "",
      routeId: tick.climbId,
    });
    if (form.leadstyle) body.set("leadstyle", form.leadstyle);
    const writeResponse = await request("https://www.mountainproject.com/ajax/edit-tick-done", {
      method: "POST",
      headers: {
        "X-Requested-With": "XMLHttpRequest",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
      redirect: "error",
      cache: "no-store",
    });
    if (!writeResponse.ok)
      throw new Error(`Mountain Project tick post failed (HTTP ${writeResponse.status}).`);
    return confirmedMountainProjectTickId(await writeResponse.text(), previousIds, tick.date);
  }
}

const mountainProjectTickSchema = z.object({
  climbId: z.string().regex(/^[1-9]\d{0,15}$/),
  name: z.string().trim().min(1),
  date: z.iso.date(),
  discipline: z.enum(["lead", "top-rope", "boulder"]),
  outcome: z.enum(["Attempt", "Redpoint", "Flash", "Onsight", "Repeat"]),
  grade: z.string().optional(),
  notes: z.string().max(2000).optional(),
});

const mountainProjectRouteSchema = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  url: z.url(),
});

function canonicalMountainProjectUrl(value: string, routeId: string): string {
  const url = URL.parse(value);
  if (!url) throw new Error("Mountain Project returned a noncanonical route URL.");
  const match = url.pathname.match(/^\/route\/([1-9]\d*)\/([^/]+)$/);
  const slug = match?.[2];
  let decodedSlug = "";
  try {
    decodedSlug = slug ? decodeURIComponent(slug) : "";
  } catch (cause) {
    if (!(cause instanceof URIError)) throw cause;
  }
  if (
    url.origin !== "https://www.mountainproject.com" ||
    url.href !== value ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    match?.[1] !== routeId ||
    !decodedSlug ||
    decodedSlug.includes("/") ||
    decodedSlug.includes("\\")
  )
    throw new Error("Mountain Project returned a noncanonical route URL.");
  return url.href;
}

function readMountainProjectTickIds(html: string): Map<string, string> {
  const $ = load(html);
  const containers = $("#your-ticks");
  if (containers.length !== 1) throw new Error("Mountain Project logbook list is unavailable.");
  return mountainProjectTickRows($, "#your-ticks");
}

function mountainProjectTickRows(
  $: ReturnType<typeof load>,
  selector: string,
): Map<string, string> {
  const ids = new Map<string, string>();
  $(selector)
    .find("li")
    .each((_, element) => {
      const row = $(element);
      const match = row.attr("id")?.match(/^tick-([1-9]\d*)$/);
      const tickId = match?.[1];
      const editImages = row.find("img.edit-tick");
      const editId = editImages.attr("data-id");
      if (!tickId || editImages.length !== 1 || editId !== tickId || ids.has(tickId))
        throw new Error("Mountain Project returned a malformed logbook entry.");
      ids.set(tickId, row.text().trim());
    });
  return ids;
}

function readMountainProjectTickForm(
  html: string,
  tick: ClimbTick,
): { token: string; pitches: string; style: string; leadstyle?: string } {
  const $ = load(html);
  const forms = $("form#edit-tick-form");
  if (forms.length !== 1 || forms.attr("method")?.toLowerCase() !== "post")
    throw new Error("Mountain Project returned an invalid tick form.");
  const form = forms.first();
  const tokenInputs = form.find('input[type="hidden"][name="_token"]');
  const inputValue = (name: string) => {
    const inputs = form.find(`input[name="${name}"]`);
    return inputs.length === 1 ? inputs.val() : undefined;
  };
  const token = tokenInputs.length === 1 ? tokenInputs.val() : undefined;
  const editId = inputValue("id");
  const formRouteId = inputValue("routeId");
  const pitches = inputValue("pitches");
  if (
    typeof token !== "string" ||
    !token.trim() ||
    editId !== "" ||
    formRouteId !== tick.climbId ||
    typeof pitches !== "string" ||
    !/^[1-9]\d*$/.test(pitches)
  )
    throw new Error("Mountain Project tick form does not match the requested route.");

  if (tick.discipline === "top-rope" && tick.outcome === "Attempt")
    throw new Error("Mountain Project does not support top-rope attempts.");

  const boulderStyle =
    tick.outcome === "Attempt" || tick.outcome === "Flash" ? tick.outcome : "Send";
  const style = { lead: "Lead", "top-rope": "TR", boulder: boulderStyle }[tick.discipline];
  const leadstyle =
    tick.discipline === "lead" && tick.outcome !== "Repeat"
      ? tick.outcome === "Attempt"
        ? "Fell/Hung"
        : tick.outcome
      : undefined;
  const offered = (name: string, value: string) =>
    form
      .find(`input[type="radio"][name="${name}"]`)
      .toArray()
      .some((input) => $(input).attr("value") === value);
  if (!offered("style", style) || (leadstyle && !offered("leadstyle", leadstyle)))
    throw new Error("Mountain Project form does not offer the requested style.");
  return { token, pitches, style, leadstyle };
}

function confirmedMountainProjectTickId(
  html: string,
  previousIds: Map<string, string>,
  date: string,
): string {
  const $ = load(`<div id="your-ticks">${html}</div>`);
  const nextIds = mountainProjectTickRows($, "#your-ticks");
  if ([...previousIds.keys()].some((id) => !nextIds.has(id)))
    throw new Error("Mountain Project tick receipt replaced an existing logbook entry.");
  const addedIds = [...nextIds.keys()].filter((id) => !previousIds.has(id));
  if (addedIds.length !== 1)
    throw new Error("Mountain Project did not confirm exactly one saved tick; check the logbook.");
  const newId = addedIds[0];
  const text = newId ? nextIds.get(newId) : undefined;
  if (!newId || !text || !mountainProjectDatePrefix(date).some((prefix) => text.startsWith(prefix)))
    throw new Error(
      "Mountain Project tick receipt did not confirm the requested date; check the logbook.",
    );
  return newId;
}

function mountainProjectDatePrefix(date: string): string[] {
  const parsed = new Date(`${date}T12:00:00.000Z`);
  const month = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" }).format(
    parsed,
  );
  const day = parsed.getUTCDate();
  const year = parsed.getUTCFullYear();
  return [`${month} ${day}, ${year}`, `${month} ${String(day).padStart(2, "0")}, ${year}`];
}

export class ClimbingTicks {
  readonly #providers: readonly TickProvider[];
  constructor(providers: readonly TickProvider[]) {
    this.#providers = [...providers];
  }

  routeUrl(providerId: CatalogueProviderId, externalId: string): string | null {
    return (
      this.#providers
        .find((provider) => provider.providerId === providerId)
        ?.routeUrl(externalId) ?? null
    );
  }

  async post(providerId: CatalogueProviderId, tick: ClimbTick): Promise<string> {
    const provider = this.#providers.find((item) => item.providerId === providerId);
    if (!provider) throw new Error("Tick provider is not configured.");
    if (!provider.post) throw new ManualTickEntryRequiredError();
    return provider.post(tick);
  }

  async postAll(
    tick: Omit<ClimbTick, "climbId">,
    climbIds: Partial<Record<CatalogueProviderId, string>>,
  ): Promise<TickPostResult[]> {
    const providerIds = [
      ...new Set([
        ...this.#providers.map((provider) => provider.providerId),
        ...catalogueProviderSchema.options.filter((providerId) =>
          Object.hasOwn(climbIds, providerId),
        ),
      ]),
    ];

    return Promise.all(
      providerIds.map(async (providerId): Promise<TickPostResult> => {
        try {
          const climbId = Object.hasOwn(climbIds, providerId) ? climbIds[providerId] : undefined;
          if (!climbId?.trim()) throw new Error("A provider-specific climb ID is required.");
          const value = await this.post(providerId, { ...tick, climbId });
          if (!value.trim()) throw new Error("Tick provider returned no saved tick ID.");
          return { providerId, status: "fulfilled", value };
        } catch (reason) {
          return { providerId, status: "rejected", reason };
        }
      }),
    );
  }
}
