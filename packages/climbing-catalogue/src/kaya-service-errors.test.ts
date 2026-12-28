import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CatalogueSeed } from "./contracts.ts";
import { kayaClimb as climb } from "./fixtures/kaya.ts";
import { KayaCatalogueAdapter } from "./kaya.ts";

const seed: CatalogueSeed = {
  providerId: "manual",
  externalId: null,
  sourceUrl: null,
  name: "Cragmont Crack",
  kind: "route",
  setting: "outdoor",
  locations: [],
};
const nativeSeed: CatalogueSeed = { ...seed, providerId: "kaya", externalId: climb.id };

describe("Kaya catalogue GraphQL service errors", () => {
  const server = setupServer();
  beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());

  it.each([
    { codes: ["INTERNAL_SERVER_ERROR"], errorName: "KayaCatalogueUnavailableError" },
    { codes: ["INTERNAL_SERVER_ERROR", "FORBIDDEN"], errorName: "Error" },
    { codes: ["GRAPHQL_VALIDATION_FAILED"], errorName: "Error" },
  ])("classifies HTTP 200 with GraphQL errors $codes", async ({ codes, errorName }) => {
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", () =>
        HttpResponse.json({
          data: null,
          errors: codes.map((code) => ({
            message: "private provider diagnostic",
            path: ["webSearchForClimb"],
            extensions: { code },
          })),
        }),
      ),
    );
    await expect(
      new KayaCatalogueAdapter(fetch, async () => null).search(seed),
    ).rejects.toMatchObject({
      name: errorName,
      message: expect.not.stringContaining("private provider diagnostic"),
    });
  });

  it("classifies a native lookup internal error without asking the user to reconnect", async () => {
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", () =>
        HttpResponse.json({
          data: null,
          errors: [{ message: "Try again later", extensions: { code: "INTERNAL_SERVER_ERROR" } }],
        }),
      ),
    );
    await expect(
      new KayaCatalogueAdapter(fetch, async () => "token").search(nativeSeed),
    ).rejects.toMatchObject({
      name: "KayaCatalogueUnavailableError",
      message: expect.not.stringContaining("reconnect"),
    });
  });

  it("treats a GraphQL error without a message as an invalid response", async () => {
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", () =>
        HttpResponse.json({
          data: null,
          errors: [{ extensions: { code: "INTERNAL_SERVER_ERROR" } }],
        }),
      ),
    );
    await expect(
      new KayaCatalogueAdapter(fetch, async () => null).search(seed),
    ).rejects.toMatchObject({
      name: "Error",
      message: expect.stringContaining("invalid or rejected search response"),
    });
  });

  const gql = (data: unknown, ...codes: string[]) => ({
    data,
    errors: codes.map((code) => ({ message: "private", extensions: { code } })),
  });
  const bad = (fields: object) => ({ data: { climb: { ...climb, ...fields } } });
  const paths5 = ["id", "slug", "name", "climb_type", "grade"].map((k) => `data.climb.${k}`);
  const lookup = (body: unknown) => {
    server.use(http.post("https://kaya-beta.kayaclimb.com/graphql", () => Response.json(body)));
    return new KayaCatalogueAdapter(fetch, async () => "token").search(nativeSeed);
  };
  it.each([
    [
      gql(null, "UNAUTHENTICATED", "FORBIDDEN", "PRIVATE"),
      { kind: "graphql", codes: ["FORBIDDEN", "UNAUTHENTICATED", "UNKNOWN"] },
    ],
    [
      gql({ climb: { ...climb, lead: null, is_trad: null } }, "FORBIDDEN"),
      { kind: "graphql", codes: ["FORBIDDEN"] },
    ],
    [{}, { kind: "validation", paths: ["data"] }],
    [null, { kind: "validation", paths: [] }],
    [gql(null), { kind: "validation", paths: ["data"] }],
    [
      bad({ id: 1, slug: 2, name: 3, climb_type: 4, grade: 5, gym: 6 }),
      { kind: "validation", paths: paths5 },
    ],
  ])("diagnoses native response %#", async (body, diagnostic) => {
    await expect(lookup(body)).rejects.toMatchObject({
      name: "KayaNativeResponseError",
      message: expect.stringContaining("sync or reconnect Kaya"),
      diagnostic: { operation: "CatalogueClimb", ...diagnostic },
    });
  });

  /** Answers successive requests in order, repeating the last answer, and records their bodies. */
  const answers = (...responses: (() => Response)[]) => {
    const bodies: unknown[] = [];
    server.use(
      http.post("https://kaya-beta.kayaclimb.com/graphql", async ({ request }) => {
        bodies.push(await request.json());
        const next = responses[Math.min(bodies.length, responses.length) - 1];
        return next ? next() : HttpResponse.error();
      }),
    );
    return bodies;
  };
  const unavailable = () => HttpResponse.json(gql(null, "INTERNAL_SERVER_ERROR"));
  const nativeSearch = (request: typeof fetch = fetch) =>
    new KayaCatalogueAdapter(request, async () => "token").search(nativeSeed);

  it("retries once on internal server errors and returns the retried result", async () => {
    const requests = answers(unavailable, () =>
      HttpResponse.json({ data: { climb: { ...climb, lead: true, is_trad: false } } }),
    );
    await expect(nativeSearch()).resolves.toMatchObject({
      complete: true,
      candidates: [{ externalId: climb.id, name: climb.name }],
    });
    expect(requests).toHaveLength(2);
  });

  it("surfaces internal server errors after exactly one retry", async () => {
    const requests = answers(unavailable);
    await expect(nativeSearch()).rejects.toMatchObject({ name: "KayaCatalogueUnavailableError" });
    expect(requests).toHaveLength(2);
  });

  it("does not retry mixed-code GraphQL errors", async () => {
    const requests = answers(() =>
      HttpResponse.json(gql(null, "INTERNAL_SERVER_ERROR", "FORBIDDEN")),
    );
    await expect(nativeSearch()).rejects.toMatchObject({ name: "KayaNativeResponseError" });
    expect(requests).toHaveLength(1);
  });

  it("does not retry a failed request", async () => {
    const requests = answers(() => HttpResponse.error());
    await expect(nativeSearch()).rejects.toThrow(TypeError);
    expect(requests).toHaveLength(1);
  });

  it("retries getAreaRoutes once with the same request body", async () => {
    const child = {
      id: "200",
      slug: "child-200",
      name: "Child 200",
      latitude: "37.89",
      longitude: "-122.27",
      location_type: { id: "3", name: "Area" },
      parent_location: { id: "100", name: "Parent", slug: "parent-100" },
    };
    const requests = answers(unavailable, () =>
      HttpResponse.json({
        data: { webClimbsForLocation: [], webLocationsForLocation: [child] },
      }),
    );
    const result = await new KayaCatalogueAdapter(fetch, async () => "token").getAreaRoutes("100", {
      includeChildren: true,
    });
    expect(result.childAreas?.areas).toMatchObject([{ externalId: "200", name: "Child 200" }]);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual(requests[1]);
  });

  const failedRetries = [
    ["an HTTP error", () => new HttpResponse("unavailable", { status: 503 })],
    ["a network failure", () => HttpResponse.error()],
    ["a different GraphQL error", () => HttpResponse.json(gql(null, "FORBIDDEN"))],
    ["a response without data", () => HttpResponse.json({ data: null })],
    ["data together with errors", () => HttpResponse.json(gql({ climb }, "FORBIDDEN"))],
  ] as const;

  it.each(failedRetries)("keeps the first error when the retry hits %s", async (_, failure) => {
    const requests = answers(unavailable, failure);
    await expect(nativeSearch()).rejects.toMatchObject({ name: "KayaCatalogueUnavailableError" });
    expect(requests).toHaveLength(2);
  });

  it.each(failedRetries)("keeps collected pages when the retry hits %s", async (_, failure) => {
    const page = Array.from({ length: 25 }, (_, index) => ({
      ...climb,
      id: String(index + 1),
      area: { id: "100", name: "Parent" },
      subarea: null,
    }));
    const requests = answers(
      () => HttpResponse.json({ data: { webClimbsForLocation: page } }),
      unavailable,
      failure,
    );
    const result = await new KayaCatalogueAdapter(fetch, async () => "token").getAreaRoutes("100");
    expect(result.candidates).toHaveLength(25);
    expect(result.coverage).toBe("truncated");
    expect(requests).toHaveLength(3);
  });

  it("aborts a retry when the caller signal is aborted after the first response", async () => {
    const controller = new AbortController();
    const requests = answers(unavailable);
    // Binds the caller's signal as real callers do, aborting once the first answer has arrived.
    const request: typeof fetch = async (input, init) => {
      const response = await fetch(input, { ...init, signal: controller.signal });
      const body = await response.json();
      controller.abort();
      return Response.json(body);
    };
    await expect(nativeSearch(request)).rejects.toMatchObject({ name: "AbortError" });
    expect(requests).toHaveLength(1);
  });
});
