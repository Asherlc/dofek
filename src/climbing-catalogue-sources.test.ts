import { ClimbingCatalogueSearch } from "@dofek/climbing-catalogue";
import { TheCragCatalogueAdapter } from "@dofek/climbing-catalogue/thecrag";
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
    mocks.rateLimit.mockImplementation((_id: string, fetchFn: typeof fetch) => fetchFn);
    mocks.tokens.mockResolvedValue({ accessToken: "owner-token" });
  });
  afterEach(() => vi.unstubAllGlobals());
  it("includes every climbing catalogue provider", () => {
    expect(
      createClimbingCatalogueAdapters("owner", Object.create(null)).map(
        (adapter) => adapter.providerId,
      ),
    ).toEqual(["kaya", "mountain-project", "openbeta", "eight-a"]);
    expect(mocks.rateLimit.mock.calls).toEqual(
      ["kaya", "mountain-project", "openbeta", "eight-a"].map((providerId) => [
        providerId,
        globalThis.fetch,
        { userId: "owner" },
      ]),
    );
  });
  it("adds theCrag only when the worker application setting is configured", () => {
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
    const request = mocks.rateLimit.mock.calls.find(([provider]) => provider === "thecrag");
    expect(request?.[0]).toBe("thecrag");
    expect(request?.[2]).toEqual({ userId: "owner" });
    vi.unstubAllEnvs();
  });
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
  it("isolates theCrag failures while retaining other provider adapters", async () => {
    vi.stubEnv(
      "THECRAG_CATALOGUE",
      JSON.stringify({ environment: "production", applicationKey: "secret" }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockRejectedValue(new TypeError("private transport details")),
    );
    const adapters = createClimbingCatalogueAdapters("owner", Object.create(null));
    const theCrag = adapters.find(({ providerId }) => providerId === "thecrag");
    expect(theCrag).toBeDefined();
    const result = await theCrag?.search(seed);
    expect(result).toEqual({ candidates: [], complete: false });
    expect(mocks.metricAdd).toHaveBeenCalledWith(1, { provider: "thecrag", reason: "transport" });
    expect(mocks.tracingWith).toHaveBeenCalledWith("suppressed", expect.any(Function));
    const successful = {
      providerId: "openbeta" as const,
      search: async () => ({ candidates: [], complete: true }),
    };
    if (!theCrag) throw new Error("Expected theCrag adapter");
    const { userId: _userId, logEntryId: _logEntryId, ...searchSeed } = seed;
    const combined = await new ClimbingCatalogueSearch([successful, theCrag]).search(searchSeed);
    expect(combined.map(({ providerId, searchComplete }) => [providerId, searchComplete])).toEqual([
      ["openbeta", true],
      ["thecrag", false],
    ]);
    expect(
      adapters
        .filter(({ providerId }) => providerId !== "thecrag")
        .map(({ providerId }) => providerId),
    ).toEqual(["kaya", "mountain-project", "openbeta", "eight-a"]);
    vi.unstubAllEnvs();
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
    await adapter?.search(seed);
    expect(mocks.metricAdd).toHaveBeenCalledWith(1, {
      provider: "thecrag",
      reason: "http",
      status: 429,
    });
    const search = vi
      .spyOn(TheCragCatalogueAdapter.prototype, "search")
      .mockRejectedValue(new Error("private exception"));
    const unexpected = createClimbingCatalogueAdapters("owner", Object.create(null)).find(
      ({ providerId }) => providerId === "thecrag",
    );
    await unexpected?.search(seed);
    expect(mocks.metricAdd).toHaveBeenLastCalledWith(1, {
      provider: "thecrag",
      reason: "unexpected",
    });
    expect(mocks.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Unexpected theCrag catalogue failure." }),
    );
    expect(JSON.stringify(mocks.captureException.mock.calls)).not.toContain("private exception");
    search.mockRestore();
    vi.unstubAllEnvs();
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
