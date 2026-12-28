import type { CatalogueCandidate } from "@dofek/climbing-catalogue/contracts";
import {
  KayaCatalogueAdapter,
  KayaCatalogueUnavailableError,
} from "@dofek/climbing-catalogue/kaya";
import { MountainProjectCatalogueAdapter } from "@dofek/climbing-catalogue/mountain-project";
import {
  ProviderRateLimitError,
  ProviderServiceUnavailableError,
} from "@dofek/provider-http/rate-limit";
import type { CatalogueSeed } from "@dofek/training/climbing-catalogue";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ClimbingCatalogueService, catalogueSeedCacheKey } from "./climbing-catalogue.ts";
import { MemoryCacheStore } from "./lib/cache.ts";
import { captureException } from "./lib/error-reporting.ts";
import { logger } from "./logger.ts";

vi.mock("./lib/error-reporting.ts", () => ({ captureException: vi.fn() }));
vi.mock("./logger.ts", () => ({ logger: { warn: vi.fn() } }));

const seed = {
  userId: "user-a",
  logEntryId: "log-a",
  providerId: "kaya",
  externalId: "kaya-climb",
  sourceUrl: null,
  name: "Cragmont Crack",
  kind: "route",
  setting: "outdoor",
  locations: [
    {
      externalId: "area",
      name: "Cragmont Park",
      scope: "area",
      coordinates: { latitude: 37.8921, longitude: -122.2637 },
    },
  ],
} satisfies CatalogueSeed;
const candidate: CatalogueCandidate = {
  providerId: "thecrag",
  externalId: "18589309",
  name: "Cragmont Crack",
  url: "https://www.thecrag.com/route/18589309",
  kind: "route",
  setting: "outdoor",
  locations: [
    {
      externalId: "park",
      name: "Cragmont Park",
      scope: "area",
      coordinates: { latitude: 37.8921, longitude: -122.2637 },
    },
  ],
  grade: "5.6",
  angle: null,
  tags: [
    {
      kind: "steepness",
      sourceKey: "Ramp",
      label: "Slab",
      category: "slab",
      scope: "inherited",
      inheritedFrom: "Cragmont Park",
    },
  ],
};

describe("ClimbingCatalogueService", () => {
  it.each([
    { ErrorType: ProviderRateLimitError, statusCode: 429 },
    { ErrorType: ProviderServiceUnavailableError, statusCode: 502 },
  ])(
    "reports safe HTTP $statusCode metadata separately from upstream content",
    async ({ ErrorType, statusCode }) => {
      const failure = new ErrorType({
        message: `OpenBeta is unavailable (${statusCode}). Retry later.`,
        providerId: "openbeta",
        statusCode,
        responseBody: "🔒private-token=secret",
        scope: "user",
        userId: "private-user",
        retryAfterSeconds: 30,
      });
      const service = new ClimbingCatalogueService(new MemoryCacheStore(), [
        {
          providerId: "openbeta",
          search: async () => {
            throw failure;
          },
        },
      ]);
      await expect(service.refresh(seed)).rejects.toMatchObject({ errors: [failure] });
      const context = {
        tags: { phase: "climbing-catalogue-refresh" },
        extra: {
          providerFailures: [
            {
              providerId: "openbeta",
              statusCode,
              scope: "user",
              retryAfterSeconds: 30,
              responseBodyBytes: 24,
            },
          ],
        },
      };
      await service.markFailed(seed, failure);
      if (statusCode === 502) {
        expect(captureException).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
          "[climbing-catalogue] Upstream service unavailable: %j",
          context.extra.providerFailures,
        );
        expect(await service.read(seed)).toMatchObject({ status: "error", error: failure.message });
      } else {
        expect(captureException).toHaveBeenCalledWith(
          expect.objectContaining({ errors: [failure] }),
          context,
        );
        expect(captureException).toHaveBeenLastCalledWith(failure, context);
      }
    },
  );
  it("reports unexpected causes separately when another provider returns HTTP 5xx", async () => {
    const outage = new ProviderServiceUnavailableError({
      providerId: "openbeta",
      statusCode: 502,
      message: "OpenBeta temporarily unavailable",
      responseBody: "gateway page",
    });
    const invalid = new Error("Kaya catalogue response is invalid");
    const service = new ClimbingCatalogueService(new MemoryCacheStore(), [
      { providerId: "openbeta", search: vi.fn().mockRejectedValue(outage) },
      { providerId: "kaya", search: vi.fn().mockRejectedValue(invalid) },
    ]);
    await expect(service.refresh(seed)).rejects.toMatchObject({ errors: [outage, invalid] });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ errors: [invalid] }),
      expect.objectContaining({ tags: { phase: "climbing-catalogue-refresh" } }),
    );
    expect(await service.read(seed)).toMatchObject({
      status: "error",
      error: expect.stringContaining("OpenBeta temporarily unavailable"),
    });
  });

  it("keeps healthy results from a failed attempt and clears the error on recovery", async () => {
    const outage = new ProviderServiceUnavailableError({
      providerId: "openbeta",
      statusCode: 502,
      message: "OpenBeta temporarily unavailable",
      responseBody: "gateway page",
    });
    const service = new ClimbingCatalogueService(new MemoryCacheStore(), [
      { providerId: "thecrag", search: async () => ({ candidates: [candidate], complete: true }) },
      {
        providerId: "kaya",
        search: vi
          .fn()
          .mockRejectedValueOnce(new KayaCatalogueUnavailableError())
          .mockResolvedValue({ candidates: [], complete: true }),
      },
      {
        providerId: "openbeta",
        search: vi
          .fn()
          .mockRejectedValueOnce(outage)
          .mockResolvedValue({ candidates: [], complete: true }),
      },
    ]);
    await expect(service.refresh(seed)).rejects.toThrow(outage.message);
    expect(await service.read(seed)).toMatchObject({
      status: "error",
      sources: [{ providerId: "thecrag", matches: [{ candidate }] }],
    });
    await expect(service.refresh(seed)).resolves.toMatchObject({ status: "ready", error: null });
    expect((await service.read(seed)).sources.map((source) => source.providerId)).toEqual([
      "thecrag",
      "kaya",
      "openbeta",
    ]);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("retains results from both attempts when different providers fail", async () => {
    const outage = new ProviderServiceUnavailableError({
      providerId: "openbeta",
      statusCode: 502,
      message: "OpenBeta temporarily unavailable",
      responseBody: "gateway page",
    });
    const openBetaCandidate = {
      ...candidate,
      providerId: "openbeta" as const,
      url: "https://openbeta.io/climb/cragmont-crack",
    };
    const service = new ClimbingCatalogueService(new MemoryCacheStore(), [
      {
        providerId: "kaya",
        search: vi
          .fn()
          .mockRejectedValueOnce(new KayaCatalogueUnavailableError())
          .mockResolvedValueOnce({ candidates: [], complete: true }),
      },
      {
        providerId: "openbeta",
        search: vi
          .fn()
          .mockResolvedValueOnce({ candidates: [openBetaCandidate], complete: true })
          .mockRejectedValueOnce(outage),
      },
    ]);
    await expect(service.refresh(seed)).rejects.toThrow(
      "Kaya catalogue is temporarily unavailable",
    );
    const first = await service.read(seed);
    expect(first.sources).toMatchObject([
      { providerId: "openbeta", matches: [{ candidate: openBetaCandidate }] },
    ]);
    await expect(service.refresh(seed)).rejects.toThrow(outage.message);
    expect(await service.read(seed)).toMatchObject({
      status: "error",
      sources: [...first.sources, { providerId: "kaya", matches: [] }],
    });
    expect(captureException).not.toHaveBeenCalled();
  });
  it("retains unnamed native source information without inventing discovery names", async () => {
    const { KayaCatalogueAdapter } = await import("@dofek/climbing-catalogue/kaya");
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        data: {
          climb: {
            id: "2142564",
            slug: "Pacific-Pipe-2142564",
            name: null,
            climb_type: { name: "Routes" },
            grade: { name: "5.11c" },
            gym: { id: "pipe", name: "Pacific Pipe" },
            board: null,
            destination: null,
            area: null,
            subarea: null,
            angle: null,
            lead: true,
            is_trad: false,
            tags: [],
          },
        },
      }),
    );
    const service = new ClimbingCatalogueService(new MemoryCacheStore(), [
      new KayaCatalogueAdapter(fetchFn, async () => "token"),
      new MountainProjectCatalogueAdapter(fetchFn),
    ]);
    const unnamed = { ...seed, externalId: "2142564", name: null, setting: "indoor" as const };
    const result = await service.refresh(unnamed);
    expect(result).toMatchObject({
      status: "ready",
      sources: [
        {
          providerId: "kaya",
          matches: [
            {
              confidence: "source",
              candidate: { name: null, externalId: "2142564", grade: "5.11c" },
            },
          ],
        },
        { providerId: "mountain-project", matches: [] },
      ],
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(await service.read(unnamed)).toEqual(result);
  });
  it("keeps local alias competitors possible after a native rename", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const name = new URL(String(input)).searchParams.get("q");
      const id = name === "New Official Name" ? "1" : "2";
      return Response.json({
        total: { value: 1, relation: "eq" },
        hits: [
          {
            _source: {
              id: `routes.${id}`,
              type: "Route",
              title: name,
              url: `https://www.mountainproject.com/route/${id}/climb`,
              breadcrumbs: "Cragmont Park",
              location: [-122.2637, 37.8921],
              tags: ["Trad"],
            },
          },
        ],
      });
    });
    const service = new ClimbingCatalogueService(new MemoryCacheStore(), [
      {
        providerId: "thecrag",
        search: async () => ({
          candidates: [{ ...candidate, name: "New Official Name" }],
          complete: true,
        }),
      },
      new MountainProjectCatalogueAdapter(fetchFn),
    ]);
    const result = await service.refresh({
      ...seed,
      providerId: "thecrag",
      externalId: candidate.externalId,
      locations: candidate.locations,
    });
    expect(result.sources[1]?.searchComplete).toBe(true);
    expect(
      result.sources[1]?.matches.map((match) => [match.candidate.name, match.confidence]),
    ).toEqual([
      ["New Official Name", "possible"],
      ["Cragmont Crack", "possible"],
    ]);
    expect(
      result.sources[1]?.matches.every((match) =>
        match.evidence?.some((reason) => reason.includes("Another plausible")),
      ),
    ).toBe(true);
  });
  it.each([
    { reference: false, candidateGeography: true },
    { reference: true, candidateGeography: true },
    { reference: true, candidateGeography: false },
  ])(
    "preserves logged/native geography conflicts while using native context for discovery: %j",
    async ({ reference, candidateGeography }) => {
      const nativeLocations = [
        {
          externalId: "chew-tooth",
          name: "Chew Tooth",
          scope: "area" as const,
          coordinates: { latitude: 37.24, longitude: -122.096 },
        },
      ];
      const native = {
        ...candidate,
        name: "Current Name",
        locations: nativeLocations,
        ...(reference
          ? { references: [{ providerId: "openbeta" as const, externalId: "linked" }] }
          : {}),
      };
      const linked = {
        ...candidate,
        name: "Current Name",
        providerId: "openbeta" as const,
        externalId: "linked",
        url: "https://openbeta.io/climb/linked",
        locations: candidateGeography ? nativeLocations : [],
      };
      const service = new ClimbingCatalogueService(new MemoryCacheStore(), [
        { providerId: "thecrag", search: async () => ({ candidates: [native], complete: true }) },
        {
          providerId: "openbeta",
          search: async (discovery) => {
            expect(discovery.locations).toEqual(nativeLocations);
            return { candidates: [linked], complete: true };
          },
        },
      ]);
      const result = await service.refresh({
        ...seed,
        providerId: "thecrag",
        externalId: candidate.externalId,
      });
      expect(result.sources[0]?.matches[0]).toMatchObject({
        confidence: "source",
        evidence: expect.arrayContaining([
          expect.stringMatching(/conflict.*Cragmont Park.*Chew Tooth/i),
        ]),
      });
      expect(result.sources[1]?.matches[0]).toMatchObject({
        confidence: "possible",
        evidence: expect.arrayContaining([
          expect.stringMatching(/conflict.*Cragmont Park.*Chew Tooth/i),
        ]),
      });
    },
  );
  it.each(["no area", "no area coordinates"])(
    "supplements missing logged geography from native context: %s",
    async (missing) => {
      const linked = {
        ...candidate,
        providerId: "openbeta" as const,
        externalId: "linked",
        url: "https://openbeta.io/climb/linked",
      };
      const service = new ClimbingCatalogueService(new MemoryCacheStore(), [
        {
          providerId: "thecrag",
          search: async () => ({ candidates: [candidate], complete: true }),
        },
        { providerId: "openbeta", search: async () => ({ candidates: [linked], complete: true }) },
      ]);
      const result = await service.refresh({
        ...seed,
        providerId: "thecrag",
        externalId: candidate.externalId,
        locations:
          missing === "no area"
            ? []
            : seed.locations.map((location) => ({ ...location, coordinates: null })),
      });
      expect(result.sources[0]?.matches[0]?.confidence).toBe("source");
      expect(result.sources[1]?.matches[0]).toMatchObject({
        confidence: "corroborated",
        evidence: expect.arrayContaining([expect.stringMatching(/Cragmont Park/)]),
      });
    },
  );
  it("uses the same final native observation for discovery and returned source context", async () => {
    const observed: (string | null)[] = [];
    const service = new ClimbingCatalogueService(new MemoryCacheStore(), [
      {
        providerId: "thecrag",
        search: async () => ({
          candidates: [candidate, { ...candidate, name: "Current Name" }],
          complete: true,
        }),
      },
      {
        providerId: "openbeta",
        search: async (enriched) => {
          observed.push(enriched.name);
          return { candidates: [], complete: true };
        },
      },
    ]);
    const result = await service.refresh({
      ...seed,
      providerId: "thecrag",
      externalId: candidate.externalId,
    });
    expect(observed).toEqual(["Current Name"]);
    expect(result.sources[0]?.matches[0]?.candidate.name).toBe("Current Name");
  });
  it("discovers native source context first and keeps enrichment out of the cache fingerprint", async () => {
    const cache = new MemoryCacheStore();
    const original = {
      ...seed,
      providerId: "thecrag",
      externalId: candidate.externalId,
      locations: candidate.locations,
    };
    const linked = {
      ...candidate,
      providerId: "openbeta" as const,
      externalId: "linked",
      url: "https://openbeta.io/climb/linked",
      name: "Corner Route",
    };
    const native = {
      ...candidate,
      name: "Current Name",
      aliases: [seed.name],
      references: [{ providerId: "openbeta" as const, externalId: "linked" }],
    };
    const discovery = vi.fn(async (enriched: CatalogueSeed) => {
      expect(enriched).toMatchObject({
        name: "Current Name",
        references: native.references,
        aliases: expect.arrayContaining([seed.name]),
      });
      return { candidates: [linked], complete: true, searchArea: candidate.locations[0] };
    });
    const service = new ClimbingCatalogueService(cache, [
      { providerId: "openbeta", search: discovery },
      { providerId: "thecrag", search: async () => ({ candidates: [native], complete: true }) },
    ]);
    const result = await service.refresh(original);
    expect(result.sources[0]).toMatchObject({
      searchArea: candidate.locations[0],
      matches: [{ confidence: "reference", evidence: expect.any(Array) }],
    });
    expect(result.sources[1]?.matches[0]?.confidence).toBe("source");
    expect(await service.read(original)).toEqual(result);
    expect((await service.read({ ...original, name: "Current Name" })).status).toBe("missing");
    expect(original.name).toBe("Cragmont Crack");
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-27T12:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());
  const setup = (results = [candidate], complete = true) => {
    const search = vi.fn().mockResolvedValue({ candidates: results, complete });
    const cache = new MemoryCacheStore();
    const service = new ClimbingCatalogueService(cache, [{ providerId: "thecrag", search }]);
    return { service, search, cache };
  };

  it("keeps compatible catalogue results readable across web and worker releases", () => {
    expect(catalogueSeedCacheKey(seed)).toContain(":climbing.catalogueContext:v8:");
  });
  it("keeps both same-provider adapter sources when a later refresh fails", async () => {
    const cache = new MemoryCacheStore();
    const webCandidate = { ...candidate, externalId: "web-route", name: "Web Route" };
    const apiCandidate = { ...candidate, externalId: "api-route", name: "API Route" };
    const service = new ClimbingCatalogueService(cache, [
      {
        adapterId: "thecrag-web",
        providerId: "thecrag",
        search: async () => ({ candidates: [webCandidate], complete: true }),
      },
      {
        adapterId: "thecrag-api",
        providerId: "thecrag",
        search: async () => ({ candidates: [apiCandidate], complete: true }),
      },
      {
        providerId: "openbeta",
        search: async () => {
          throw new Error("OpenBeta API service unavailable (502). Try again later.");
        },
      },
    ]);
    await expect(service.refresh(seed)).rejects.toBeInstanceOf(AggregateError);
    expect((await service.read(seed)).sources.map((source) => source.adapterId)).toEqual([
      "thecrag-web",
      "thecrag-api",
    ]);
  });
  it("reads a missing cache without making an upstream request", async () => {
    const { service, search } = setup();
    expect(await service.read(seed)).toEqual({
      status: "missing",
      fetchedAt: null,
      expiresAt: null,
      error: null,
      sources: [],
    });
    expect(search).not.toHaveBeenCalled();
  });

  it("caches fresh partial sources with error status for one day and reports the original failure", async () => {
    const cache = new MemoryCacheStore();
    const failure = new Error("OpenBeta API service unavailable (502). Try again later.");
    const service = new ClimbingCatalogueService(cache, [
      { providerId: "thecrag", search: async () => ({ candidates: [candidate], complete: true }) },
      {
        providerId: "openbeta",
        search: async () => {
          throw failure;
        },
      },
    ]);
    await expect(service.refresh(seed)).rejects.toBeInstanceOf(AggregateError);
    const retained = await service.read(seed);
    expect(retained).toMatchObject({
      status: "error",
      fetchedAt: "2026-10-27T12:00:00.000Z",
      expiresAt: "2026-10-28T12:00:00.000Z",
      error: expect.stringContaining("502"),
      sources: [{ providerId: "thecrag", matches: [{ candidate }] }],
    });
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ errors: [failure] }), {
      tags: { phase: "climbing-catalogue-refresh" },
    });
    vi.advanceTimersByTime(86400000);
    expect((await service.read(seed)).status).toBe("missing");
  });
  it("reports a rejected refresh request without leaving the cache pending", async () => {
    const { service } = setup();
    await service.markFailed(seed, new Error("Catalogue refresh could not be queued."));
    expect((await service.read(seed)).status).toBe("error");
    expect((await service.read(seed)).error).toBe("Catalogue refresh could not be queued.");
  });
  it("discards an obsolete source fingerprint after an in-flight refresh", async () => {
    const { service } = setup();
    await service.refresh(seed);
    await service.invalidate(seed);
    expect((await service.read(seed)).status).toBe("missing");
  });
  it("corroborates a unique complete name/kind/location match and preserves all source facts", async () => {
    const { service } = setup();
    const result = await service.refresh(seed);
    expect(result.sources[0]?.matches).toEqual([
      { confidence: "corroborated", candidate, evidence: expect.any(Array) },
    ]);
    expect(result.expiresAt).toBe("2026-11-03T12:00:00.000Z");
    expect(await service.read(seed)).toEqual(result);
  });
  it("retains the exact recorded source identity when its catalogue name changes", async () => {
    const renamed = { ...candidate, name: "Renamed Crack" };
    const { service } = setup([renamed]);
    const result = await service.refresh({
      ...seed,
      providerId: "thecrag",
      externalId: candidate.externalId,
    });
    expect(result.sources[0]?.matches).toEqual([
      { confidence: "source", candidate: renamed, evidence: expect.any(Array) },
    ]);
  });
  it.each([false, true])(
    "does not establish identity from incomplete results or conflicting locations: complete=%s",
    async (complete) => {
      const distant = {
        ...candidate,
        locations: [
          {
            externalId: "other",
            name: "Cragmont Park",
            scope: "area" as const,
            coordinates: { latitude: 10, longitude: 10 },
          },
        ],
      };
      const { service } = setup([complete ? distant : candidate], complete);
      expect((await service.refresh(seed)).sources[0]?.matches[0]?.confidence).toBe("possible");
    },
  );
  it("keeps duplicate candidates and indoor resets as possible matches", async () => {
    const { service } = setup([candidate, { ...candidate, externalId: "duplicate" }]);
    expect(
      (await service.refresh(seed)).sources[0]?.matches.map((match) => match.confidence),
    ).toEqual(["possible", "possible"]);
    const indoor = setup([{ ...candidate, setting: "indoor" }]);
    expect(
      (await indoor.service.refresh({ ...seed, setting: "indoor" })).sources[0]?.matches[0]
        ?.confidence,
    ).toBe("possible");
  });
  it("isolates users and invalidates changed matching input", async () => {
    const { service } = setup();
    await service.refresh(seed);
    expect((await service.read({ ...seed, userId: "user-b" })).status).toBe("missing");
    expect((await service.read({ ...seed, name: "Another climb" })).status).toBe("missing");
  });
  it("expires positives after seven days and verified negatives after one day", async () => {
    const { service } = setup();
    await service.refresh(seed);
    vi.advanceTimersByTime(7 * 86400000);
    expect((await service.read(seed)).status).toBe("missing");
    const negative = setup([]);
    expect((await negative.service.refresh(seed)).expiresAt).toBe("2026-11-04T12:00:00.000Z");
    vi.advanceTimersByTime(86400000);
    expect((await negative.service.read(seed)).status).toBe("missing");
  });
  it("replaces tags on successful refresh and retains unexpired context after failure", async () => {
    const { service, search } = setup();
    await service.refresh(seed);
    search.mockResolvedValueOnce({ candidates: [{ ...candidate, tags: [] }], complete: true });
    expect((await service.refresh(seed)).sources[0]?.matches[0]?.candidate.tags).toEqual([]);
    search.mockRejectedValueOnce(new Error("Provider request failed (403). Try again later."));
    await expect(service.refresh(seed)).rejects.toThrow("403");
    const retained = await service.read(seed);
    expect(retained.status).toBe("error");
    expect(retained.error).toContain("403");
    expect(retained.sources[0]?.matches[0]?.candidate.tags).toEqual([]);
  });

  it("matches names and locations ignoring case and surrounding or repeated whitespace", async () => {
    const { service } = setup([
      {
        ...candidate,
        name: "CRAGMONT\t  CRACK",
        locations: candidate.locations.map((location) => ({
          ...location,
          name: "  CRAGMONT\t  PARK  ",
        })),
      },
    ]);
    expect((await service.refresh(seed)).sources[0]?.matches[0]?.confidence).toBe("corroborated");
  });

  it.each([
    ["Another Route", "Cragmont Crack"],
    ["Masse", "Maße"],
  ])("does not match distinct catalogue names %s and %s", async (name, recordedName) => {
    const { service } = setup([{ ...candidate, name }]);
    expect((await service.refresh({ ...seed, name: recordedName })).sources[0]?.matches).toEqual(
      [],
    );
  });

  it.each([
    { seedSetting: "indoor", candidateSetting: "outdoor", confidence: "possible" },
    { seedSetting: "outdoor", candidateSetting: "indoor", confidence: "possible" },
    { seedSetting: null, candidateSetting: "outdoor", confidence: "corroborated" },
    { seedSetting: "outdoor", candidateSetting: null, confidence: "corroborated" },
  ] as const)(
    "distinguishes unknown from incompatible setting $seedSetting against $candidateSetting",
    async ({ seedSetting, candidateSetting, confidence }) => {
      const { service } = setup([{ ...candidate, setting: candidateSetting }]);
      expect(
        (await service.refresh({ ...seed, setting: seedSetting })).sources[0]?.matches[0]
          ?.confidence,
      ).toBe(confidence);
    },
  );

  it.each([
    { recordedKind: "route", catalogueKind: "boulder" },
    { recordedKind: "route", catalogueKind: null },
    { recordedKind: null, catalogueKind: null },
    { recordedKind: null, catalogueKind: "route" },
  ] as const)(
    "requires known matching kinds: $recordedKind against $catalogueKind",
    async ({ recordedKind, catalogueKind }) => {
      const { service } = setup([{ ...candidate, kind: catalogueKind }]);
      expect(
        (await service.refresh({ ...seed, kind: recordedKind })).sources[0]?.matches[0]?.confidence,
      ).toBe("possible");
    },
  );

  it.each([
    { name: "different area", location: { name: "Another Park" } },
    { name: "different scope", location: { scope: "climb" } },
    { name: "missing coordinates", location: { coordinates: null } },
  ] as const)("requires location evidence with $name", async ({ location }) => {
    const { service } = setup([
      {
        ...candidate,
        locations: candidate.locations.map((original) => ({ ...original, ...location })),
      },
    ]);
    expect((await service.refresh(seed)).sources[0]?.matches[0]?.confidence).toBe("possible");
  });

  it("does not corroborate when the recorded location has no coordinates", async () => {
    const { service } = setup();
    const result = await service.refresh({
      ...seed,
      locations: seed.locations.map((location) => ({ ...location, coordinates: null })),
    });
    expect(result.sources[0]?.matches[0]?.confidence).toBe("possible");
  });

  it("uses any corroborating area in either ancestry without requiring every ancestor to match", async () => {
    const unrelated = {
      externalId: "unrelated",
      name: "World",
      scope: "area" as const,
      coordinates: null,
    };
    const { service } = setup([{ ...candidate, locations: [unrelated, ...candidate.locations] }]);
    const result = await service.refresh({ ...seed, locations: [unrelated, ...seed.locations] });
    expect(result.sources[0]?.matches[0]?.confidence).toBe("corroborated");
  });

  it.each(["recorded", "catalogue"])("does not corroborate missing %s locations", async (side) => {
    const { service } = setup([
      { ...candidate, locations: side === "catalogue" ? [] : candidate.locations },
    ]);
    const result = await service.refresh({
      ...seed,
      locations: side === "recorded" ? [] : seed.locations,
    });
    expect(result.sources[0]?.matches[0]?.confidence).toBe("possible");
  });

  it.each([
    { latitude: 0.000899, longitude: 0, confidence: "corroborated" },
    { latitude: -0.000899, longitude: 0, confidence: "corroborated" },
    { latitude: 0, longitude: 0.000899, confidence: "corroborated" },
    { latitude: 0, longitude: -0.000899, confidence: "corroborated" },
    { latitude: 0.0009, longitude: 0, confidence: "possible" },
    { latitude: -0.0009, longitude: 0, confidence: "possible" },
    { latitude: 0, longitude: 0.0009, confidence: "possible" },
    { latitude: 0, longitude: -0.0009, confidence: "possible" },
  ])(
    "checks each coordinate boundary: $latitude, $longitude",
    async ({ latitude, longitude, confidence }) => {
      const { service } = setup([
        {
          ...candidate,
          locations: candidate.locations.map((location) => ({
            ...location,
            coordinates: { latitude, longitude },
          })),
        },
      ]);
      const result = await service.refresh({
        ...seed,
        locations: seed.locations.map((location) => ({
          ...location,
          coordinates: { latitude: 0, longitude: 0 },
        })),
      });
      expect(result.sources[0]?.matches[0]?.confidence).toBe(confidence);
    },
  );

  it.each([
    { providerId: "thecrag", externalId: "another-id", confidence: "possible" },
    { providerId: "kaya", externalId: candidate.externalId, confidence: "corroborated" },
  ])(
    "does not treat a partial source identity as recorded: $providerId/$externalId",
    async ({ providerId, externalId, confidence }) => {
      const identity = { providerId, externalId };
      const { service } = setup();
      const result = await service.refresh({ ...seed, ...identity });
      expect(result.sources[0]?.matches[0]?.confidence).toBe(confidence);
      const renamed = setup([{ ...candidate, name: "An unrelated name" }]);
      const renamedMatches = (await renamed.service.refresh({ ...seed, ...identity })).sources[0]
        ?.matches;
      expect(renamedMatches).toEqual([]);
    },
  );

  it("deduplicates repeated source IDs without turning them into ambiguous matches", async () => {
    const { service } = setup([candidate, { ...candidate, grade: "5.7" }]);
    expect((await service.refresh(seed)).sources[0]?.matches).toEqual([
      {
        confidence: "corroborated",
        candidate: { ...candidate, grade: "5.7" },
        evidence: expect.any(Array),
      },
    ]);
  });

  it("rejects mixed-provider adapter results and reports the failure", async () => {
    const { service, search } = setup();
    search.mockResolvedValue({
      candidates: [
        candidate,
        { ...candidate, providerId: "kaya", url: "https://kaya-app.kayaclimb.com/climb/123" },
      ],
      complete: true,
    });
    await expect(service.refresh(seed)).rejects.toThrow(
      "Unexpected provider in thecrag catalogue response.",
    );
    expect(await service.read(seed)).toMatchObject({ status: "error", sources: [] });
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { phase: "climbing-catalogue-refresh" },
    });
  });

  it("retains a positive result for seven days even when another provider has no matches", async () => {
    const service = new ClimbingCatalogueService(new MemoryCacheStore(), [
      { providerId: "thecrag", search: async () => ({ candidates: [candidate], complete: false }) },
      { providerId: "kaya", search: async () => ({ candidates: [], complete: true }) },
    ]);
    const result = await service.refresh(seed);
    expect(result.expiresAt).toBe("2026-11-03T12:00:00.000Z");
    expect(result.sources.map((source) => source.searchComplete)).toEqual([false, true]);
    vi.advanceTimersByTime(86400000);
    expect(await service.read(seed)).toEqual(result);
  });

  it("rejects an expired payload even if the cache backend still returns it", async () => {
    const { service, cache } = setup();
    const cached = await service.refresh(seed);
    vi.spyOn(cache, "get").mockResolvedValue(cached);
    vi.setSystemTime(new Date("2026-11-03T11:59:59.999Z"));
    expect(await service.read(seed)).toEqual(cached);
    vi.advanceTimersByTime(1);
    expect(await service.read(seed)).toEqual({
      status: "missing",
      fetchedAt: null,
      expiresAt: null,
      error: null,
      sources: [],
    });
    expect(await service.readMany([catalogueSeedCacheKey(seed)])).toEqual([
      {
        status: "missing",
        fetchedAt: null,
        expiresAt: null,
        error: null,
        sources: [],
      },
    ]);
  });

  it("reads ready and missing catalogue contexts together", async () => {
    const { service } = setup();
    const ready = await service.refresh(seed);
    const missingSeed = { ...seed, externalId: "missing-source" };

    await expect(
      service.readMany([catalogueSeedCacheKey(seed), catalogueSeedCacheKey(missingSeed)]),
    ).resolves.toEqual([
      ready,
      {
        status: "missing",
        fetchedAt: null,
        expiresAt: null,
        error: null,
        sources: [],
      },
    ]);
  });

  it("shares disposable source context across repeated logs while isolating source facts and users", async () => {
    const { service } = setup();
    const context = await service.refresh(seed);
    expect(await service.read({ ...seed, logEntryId: "another-log" })).toEqual(context);
    expect((await service.read({ ...seed, userId: "other-user" })).status).toBe("missing");
    expect((await service.read({ ...seed, externalId: "other-climb" })).status).toBe("missing");
  });

  it("invalidates only the requested fingerprint", async () => {
    const { service } = setup();
    const otherSeed = { ...seed, externalId: "different-source-climb" };
    const otherResult = await service.refresh(otherSeed);
    await service.refresh(seed);
    await service.invalidate(seed);
    expect((await service.read(seed)).status).toBe("missing");
    expect(await service.read(otherSeed)).toEqual(otherResult);
  });

  it("expires initial errors after one day and renews repeated errors without inventing a fetch time", async () => {
    const { service, cache } = setup();
    const set = vi.spyOn(cache, "set");
    await service.markFailed(seed, "upstream unavailable");
    expect(await service.read(seed)).toEqual({
      status: "error",
      fetchedAt: null,
      expiresAt: "2026-10-28T12:00:00.000Z",
      sources: [],
      error: "Catalogue lookup failed. Try refreshing again.",
    });
    expect(set).toHaveBeenLastCalledWith(expect.any(String), expect.any(Object), 86400000);
    vi.advanceTimersByTime(3600000);
    await service.markFailed(seed, new Error("Retry later."));
    expect((await service.read(seed)).expiresAt).toBe("2026-10-28T13:00:00.000Z");
    vi.advanceTimersByTime(86400000);
    expect((await service.read(seed)).status).toBe("missing");
  });

  it("keeps the original successful expiry and remaining TTL when a later refresh fails", async () => {
    const { service, cache, search } = setup();
    const successful = await service.refresh(seed);
    const set = vi.spyOn(cache, "set");
    vi.advanceTimersByTime(2 * 86400000);
    const error = new Error("theCrag is unavailable. Retry later.");
    search.mockRejectedValue(error);
    await expect(service.refresh(seed)).rejects.toMatchObject({ errors: [error] });
    const retained = { ...successful, status: "error", error: `thecrag: ${error.message}` };
    expect(await service.read(seed)).toEqual(retained);
    expect(set).toHaveBeenLastCalledWith(expect.any(String), retained, 5 * 86400000);
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ errors: [error] }), {
      tags: { phase: "climbing-catalogue-refresh" },
    });
    vi.advanceTimersByTime(5 * 86400000);
    expect((await service.read(seed)).status).toBe("missing");
  });
});

describe("Kaya native diagnostics in catalogue reports", () => {
  const server = setupServer();
  beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());

  const nativeMessage =
    "Kaya authenticated catalogue lookup returned invalid or rejected climb details; sync or reconnect Kaya and retry.";
  const aggregateMessage = `kaya: ${nativeMessage}`;
  const nativeClimb = {
    id: "1062267",
    slug: "Cragmont-Crack",
    name: "Cragmont Crack",
    climb_type: { name: "Routes" },
    grade: { name: "5.6" },
    gym: null,
    board: null,
    destination: null,
    area: null,
    subarea: null,
    angle: null,
    lead: true,
    is_trad: false,
    tags: [],
  };

  it.each([
    {
      label: "errors-only GraphQL with redaction",
      body: {
        errors: [
          { message: "private diagnostic", path: ["climb"], extensions: { code: "FORBIDDEN" } },
          { message: "secret detail", extensions: { code: "SURPRISE_CODE" } },
        ],
      },
      expected: { operation: "CatalogueClimb", kind: "graphql", codes: ["FORBIDDEN", "UNKNOWN"] },
    },
    {
      label: "malformed internal marker",
      body: { data: null, errors: [{ extensions: { code: "INTERNAL_SERVER_ERROR" } }] },
      expected: { operation: "CatalogueClimb", kind: "graphql", codes: ["INTERNAL_SERVER_ERROR"] },
    },
    {
      label: "malformed climb fields",
      body: {
        data: {
          climb: {
            ...nativeClimb,
            id: 42,
            slug: 42,
            name: 42,
            climb_type: 42,
            grade: 42,
            angle: "steep",
          },
        },
      },
      expected: {
        operation: "CatalogueClimb",
        kind: "validation",
        paths: [
          "data.climb.id",
          "data.climb.slug",
          "data.climb.name",
          "data.climb.climb_type",
          "data.climb.grade",
        ],
      },
    },
  ])("projects safe native metadata for $label", async ({ body, expected }) => {
    server.use(http.post("https://kaya-beta.kayaclimb.com/graphql", () => HttpResponse.json(body)));
    const retriedSeed = { ...seed, externalId: "1062267" };
    const service = new ClimbingCatalogueService(new MemoryCacheStore(), [
      new KayaCatalogueAdapter(fetch, async () => "token"),
    ]);
    await expect(service.refresh(retriedSeed)).rejects.toThrow(AggregateError);
    const reported = vi.mocked(captureException).mock.lastCall?.[0];
    expect(reported).toBeInstanceOf(AggregateError);
    expect(reported).toMatchObject({
      message: aggregateMessage,
      errors: [{ name: "KayaNativeResponseError", message: nativeMessage }],
    });
    expect(reported).not.toHaveProperty("cause");
    expect(reported).not.toHaveProperty("errors.0.cause");
    expect(captureException).toHaveBeenCalledExactlyOnceWith(reported, {
      tags: { phase: "climbing-catalogue-refresh" },
      extra: { kayaDiagnostic: expected },
    });
    expect(await service.read(retriedSeed)).toMatchObject({
      status: "error",
      error: aggregateMessage,
    });
  });
});
