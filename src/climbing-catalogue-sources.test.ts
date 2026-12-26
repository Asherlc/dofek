import { ClimbingCatalogueSearch, InterruptedSearch } from "@dofek/climbing-catalogue";
import { TheCragCatalogueAdapter, TheCragCatalogueError } from "@dofek/climbing-catalogue/thecrag";
import type { CatalogueSeed } from "@dofek/training/climbing-catalogue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClimbingCatalogueAdapters } from "./climbing-catalogue-sources.ts";

const mocks = vi.hoisted(() => ({
  tokens: vi.fn(),
  rateLimit: vi.fn(),
  metricAdd: vi.fn(),
  captureException: vi.fn(),
  tracingWith: vi.fn((_context: unknown, operation: () => unknown) => operation()),
}));
vi.mock("@opentelemetry/api", () => ({
  metrics: { getMeter: () => ({ createCounter: () => ({ add: mocks.metricAdd }) }) },
  context: { active: () => "active", with: mocks.tracingWith },
}));
vi.mock("@opentelemetry/core", () => ({ suppressTracing: vi.fn(() => "suppressed") }));
vi.mock("./lib/error-reporting.ts", () => ({ captureException: mocks.captureException }));
vi.mock("./db/tokens.ts", () => ({ loadTokens: mocks.tokens }));
vi.mock("./lib/provider-rate-limit-fetch.ts", () => ({
  createProviderRateLimitFetch: mocks.rateLimit,
}));
const seed: CatalogueSeed = {
  userId: "owner",
  logEntryId: "entry",
  providerId: "mountain-project",
  externalId: "105734660",
  sourceUrl: null,
  name: "Cragmont Crack",
  kind: "route",
  setting: "outdoor",
  locations: [],
};
const source = {
  id: "1062267",
  slug: "cragmont",
  name: seed.name,
  climb_type: { name: "Routes" },
  grade: { name: "5.6" },
  gym: null,
  board: null,
  destination: null,
  area: null,
  subarea: null,
  angle: null,
};
describe("catalogue source composition", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("THECRAG_CATALOGUE", undefined);
    mocks.rateLimit.mockImplementation((_id: string, fetchFn: typeof fetch) => fetchFn);
    mocks.tokens.mockResolvedValue({ accessToken: "owner-token" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  it("defaults to one browser theCrag adapter without an application key", () => {
    expect(
      createClimbingCatalogueAdapters("owner", Object.create(null)).map(
        (adapter) => adapter.providerId,
      ),
    ).toEqual(["kaya", "mountain-project", "openbeta", "eight-a", "thecrag"]);
    expect(mocks.rateLimit.mock.calls).toEqual(
      ["kaya", "mountain-project", "openbeta", "eight-a", "thecrag-catalogue"].map((providerId) => [
        providerId,
        globalThis.fetch,
        { userId: "owner" },
      ]),
    );
  });
  it("uses API mode only when the worker application setting is configured", () => {
    vi.stubEnv(
      "THECRAG_CATALOGUE",
      JSON.stringify({ environment: "production", applicationKey: "key" }),
    );
    const adapters = createClimbingCatalogueAdapters("owner", Object.create(null));
    expect(adapters.map(({ providerId }) => providerId)).toEqual([
      "kaya",
      "mountain-project",
      "openbeta",
      "eight-a",
      "thecrag",
    ]);
    const request = mocks.rateLimit.mock.calls.find(
      ([provider]) => provider === "thecrag-catalogue",
    );
    expect(request?.[0]).toBe("thecrag-catalogue");
    expect(request?.[2]).toEqual({ userId: "owner" });
    vi.unstubAllEnvs();
  });
  it.each([
    [undefined, "browser", false],
    ["browser", "browser", false],
    ['{"environment":"production","applicationKey":"key"}', "api", true],
  ] as const)(
    "uses one same-name lookup and correct credentials (%s)",
    async (setting, mode, hasKey) => {
      if (setting !== undefined) vi.stubEnv("THECRAG_CATALOGUE", setting);
      const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
        const url = new URL(String(input));
        return url.pathname.includes("fuzzy-search") || url.pathname === "/api/lookup/node"
          ? Response.json({ data: [{ id: "42", name: seed.name, type: "route" }] })
          : Response.json({ data: { id: "42", type: "route", name: seed.name, ancestors: [] } });
      });
      vi.stubGlobal("fetch", fetchFn);
      mocks.rateLimit.mockImplementation((_id: string, inner: typeof fetch) => inner);
      const adapter = createClimbingCatalogueAdapters("owner", Object.create(null)).find(
        ({ providerId }) => providerId === "thecrag",
      );
      expect(mocks.rateLimit).toHaveBeenCalledWith("thecrag-catalogue", fetchFn, {
        userId: "owner",
      });
      const result = await adapter?.search(seed);
      expect(result?.candidates.map(({ externalId }) => externalId)).toEqual(["42"]);
      expect(fetchFn.mock.calls).toHaveLength(2);
      expect(String(fetchFn.mock.calls[0]?.[0])).toContain(
        mode === "browser" ? "/api/lookup/node?" : "/fuzzy-search/",
      );
      expect(
        fetchFn.mock.calls.every(
          ([, init]) => init?.credentials === (mode === "api" ? "omit" : "same-origin"),
        ),
      ).toBe(true);
      for (const [, init] of fetchFn.mock.calls)
        expect(new Headers(init?.headers).get("X-CData-Key")).toBe(hasKey ? "key=key" : null);
    },
  );
  it("fails invalid theCrag config with a fixed sanitized error", () => {
    vi.stubEnv("THECRAG_CATALOGUE", '{"environment":"wrong","applicationKey":"private"}');
    expect(() => createClimbingCatalogueAdapters("owner", Object.create(null))).toThrow(
      "Invalid THECRAG_CATALOGUE configuration.",
    );
    vi.unstubAllEnvs();
  });
  it("rejects sandpit in the worker setting", () => {
    vi.stubEnv("THECRAG_CATALOGUE", '{"environment":"sandpit","applicationKey":"private"}');
    expect(() => createClimbingCatalogueAdapters("owner", Object.create(null))).toThrow(
      "Invalid THECRAG_CATALOGUE configuration.",
    );
    vi.unstubAllEnvs();
  });
  it("omits theCrag when explicitly disabled", () => {
    vi.stubEnv("THECRAG_CATALOGUE", "disabled");
    expect(
      createClimbingCatalogueAdapters("owner", Object.create(null)).map(
        ({ providerId }) => providerId,
      ),
    ).toEqual(["kaya", "mountain-project", "openbeta", "eight-a"]);
  });
  it("isolates theCrag failures while retaining other provider adapters", async () => {
    vi.stubEnv("THECRAG_CATALOGUE", "browser");
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockRejectedValue(new TypeError("private transport details")),
    );
    const adapters = createClimbingCatalogueAdapters("owner", Object.create(null));
    const theCrag = adapters.find(({ providerId }) => providerId === "thecrag");
    expect(theCrag).toBeDefined();
    await expect(theCrag?.search(seed)).rejects.toThrow("theCrag catalogue lookup failed.");
    expect(mocks.metricAdd).toHaveBeenCalledWith(1, {
      provider: "thecrag",
      mode: "browser",
      reason: "transport",
    });
    expect(mocks.tracingWith).toHaveBeenCalledWith("suppressed", expect.any(Function));
    const successful = {
      providerId: "openbeta" as const,
      search: async () => ({ candidates: [], complete: true }),
    };
    if (!theCrag) throw new Error("Expected theCrag adapter");
    const { userId: _userId, logEntryId: _logEntryId, ...searchSeed } = seed;
    await expect(
      new ClimbingCatalogueSearch([successful, theCrag]).search(searchSeed),
    ).rejects.toMatchObject({
      sources: [{ providerId: "openbeta", searchComplete: true }],
      failures: [
        {
          providerId: "thecrag",
          error: expect.objectContaining({ message: "theCrag catalogue lookup failed." }),
        },
      ],
    });
    expect(
      adapters
        .filter(({ providerId }) => providerId !== "thecrag")
        .map(({ providerId }) => providerId),
    ).toEqual(["kaya", "mountain-project", "openbeta", "eight-a"]);
    vi.unstubAllEnvs();
  });
  it("keeps a partial theCrag response and reports a sanitized cause", async () => {
    vi.stubEnv("THECRAG_CATALOGUE", "browser");
    const search = vi.spyOn(TheCragCatalogueAdapter.prototype, "search").mockRejectedValue(
      new InterruptedSearch(new TheCragCatalogueError("http", 503), {
        candidates: [],
        complete: false,
        coverage: "truncated",
      }),
    );
    const adapter = createClimbingCatalogueAdapters("owner", Object.create(null)).find(
      (row) => row.providerId === "thecrag",
    );
    await expect(adapter?.search(seed)).rejects.toMatchObject({
      partial: { coverage: "truncated" },
      cause: expect.objectContaining({ message: "theCrag catalogue lookup failed." }),
    });
    expect(mocks.metricAdd).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ reason: "http", status: 503 }),
    );
    search.mockRestore();
  });
  it("records a sanitized status for rate-limit transport failures and captures unexpected failures", async () => {
    vi.stubEnv(
      "THECRAG_CATALOGUE",
      JSON.stringify({ environment: "production", applicationKey: "secret" }),
    );
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockRejectedValue({ statusCode: 429, responseBody: "private response body" }),
    );
    mocks.rateLimit.mockImplementation((_provider: string, fetchFn: typeof fetch) => fetchFn);
    const adapter = createClimbingCatalogueAdapters("owner", Object.create(null)).find(
      ({ providerId }) => providerId === "thecrag",
    );
    await expect(adapter?.search(seed)).rejects.toThrow("theCrag catalogue lookup failed.");
    expect(mocks.metricAdd).toHaveBeenCalledWith(1, {
      provider: "thecrag",
      mode: "api",
      reason: "http",
      status: 429,
    });
    const search = vi
      .spyOn(TheCragCatalogueAdapter.prototype, "search")
      .mockRejectedValue(new Error("private exception"));
    const unexpected = createClimbingCatalogueAdapters("owner", Object.create(null)).find(
      ({ providerId }) => providerId === "thecrag",
    );
    await expect(unexpected?.search(seed)).rejects.toThrow("theCrag catalogue lookup failed.");
    expect(mocks.metricAdd).toHaveBeenLastCalledWith(1, {
      provider: "thecrag",
      mode: "api",
      reason: "unexpected",
    });
    expect(mocks.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Unexpected theCrag catalogue failure." }),
    );
    expect(mocks.captureException).toHaveBeenCalledOnce();
    expect(JSON.stringify(mocks.captureException.mock.calls)).not.toContain("private exception");
    search.mockRestore();
    vi.unstubAllEnvs();
  });
  it("tags browser-mode HTTP failures separately", async () => {
    vi.stubEnv("THECRAG_CATALOGUE", "browser");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValue({ statusCode: 503 }));
    mocks.rateLimit.mockImplementation((_provider: string, fetchFn: typeof fetch) => fetchFn);
    const adapter = createClimbingCatalogueAdapters("owner", Object.create(null)).find(
      ({ providerId }) => providerId === "thecrag",
    );
    await expect(adapter?.search(seed)).rejects.toThrow("theCrag catalogue lookup failed.");
    expect(mocks.metricAdd).toHaveBeenCalledWith(1, {
      provider: "thecrag",
      mode: "browser",
      reason: "http",
      status: 503,
    });
    vi.unstubAllEnvs();
  });
  it.each([
    [99, {}],
    [100, { status: 100 }],
    [429.5, {}],
    [599, { status: 599 }],
    [600, {}],
  ])("records only valid HTTP status labels from typed errors (%s)", async (status, label) => {
    vi.stubEnv("THECRAG_CATALOGUE", "browser");
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockRejectedValue(new TheCragCatalogueError("http", status)),
    );
    mocks.rateLimit.mockImplementation((_provider: string, fetchFn: typeof fetch) => fetchFn);
    const adapter = createClimbingCatalogueAdapters("owner", Object.create(null)).find(
      ({ providerId }) => providerId === "thecrag",
    );
    await expect(adapter?.search(seed)).rejects.toThrow("theCrag catalogue lookup failed.");
    expect(mocks.metricAdd).toHaveBeenCalledTimes(1);
    expect(mocks.metricAdd).toHaveBeenCalledWith(1, {
      provider: "thecrag",
      mode: "browser",
      reason: "http",
      ...label,
    });
    expect(mocks.captureException).not.toHaveBeenCalled();
  });
  it("uses public KAYA catalogue metadata when the owner has no KAYA connection", async () => {
    mocks.tokens.mockResolvedValue(null);
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ data: { webSearchForClimb: [source] } }));
    vi.stubGlobal("fetch", fetchFn);
    const adapter = createClimbingCatalogueAdapters("owner", Object.create(null))[0];
    if (!adapter) throw new Error("Expected KAYA adapter");
    const result = await adapter.search(seed);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.name).toBe(seed.name);
    expect(mocks.tokens).toHaveBeenCalledWith(expect.anything(), "kaya", "owner");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it("uses the current owner's KAYA connection for live Sport classification of a cross-provider match", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: { webSearchForClimb: [source] } }))
      .mockResolvedValueOnce(
        Response.json({ data: { climb: { ...source, lead: true, is_trad: false, tags: [] } } }),
      );
    vi.stubGlobal("fetch", fetchFn);
    const adapter = createClimbingCatalogueAdapters("owner", Object.create(null)).find(
      (adapter) => adapter.providerId === "kaya",
    );
    if (!adapter) throw new Error("Expected KAYA adapter");
    const result = await adapter.search(seed);
    expect(result.candidates[0]?.tags).toContainEqual(
      expect.objectContaining({ kind: "climb_type", label: "Sport" }),
    );
    expect(mocks.tokens).toHaveBeenCalledWith(expect.anything(), "kaya", "owner");
    expect(fetchFn.mock.calls[1]?.[1]?.headers).toMatchObject({
      authorization: "Bearer owner-token",
    });
  });
});
