import { EventEmitter } from "node:events";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyOidcTimingPath,
  markOidcTimingOutcome,
  measureOidcPersistence,
  oidcTimingFetch,
  runOidcTiming,
} from "./timing.ts";

const { info } = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock("../../logger.ts", () => ({ logger: { info, warn: vi.fn(), error: vi.fn() } }));

let now = 0;

function timingLogs(): Array<Record<string, unknown>> {
  return info.mock.calls.filter((call) => call[0] === "mcp.oidc.timing").map((call) => call[1]);
}

beforeEach(() => {
  now = 0;
  info.mockClear();
  vi.spyOn(performance, "now").mockImplementation(() => now);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("classifyOidcTimingPath", () => {
  it("classifies only the fixed authorization, resume, and token paths", () => {
    expect(
      ["/authorize", "/authorize/", "/authorize/interaction-uid-123", "/token", "/token/"].map(
        classifyOidcTimingPath,
      ),
    ).toEqual([
      { route: "authorize", path: "/authorize" },
      { route: "authorize", path: "/authorize" },
      { route: "resume", path: "/authorize/:uid" },
      { route: "token", path: "/token" },
      { route: "token", path: "/token" },
    ]);
    for (const pathname of [
      "/revoke",
      "/userinfo",
      "/jwks",
      "/device",
      "/authorized",
      "/authorize-extra",
      "/token-extra",
      "/token/extra",
      "/authorize/a/b",
      "/.well-known/openid-configuration",
      "/",
    ]) {
      expect(classifyOidcTimingPath(pathname)).toBeNull();
    }
  });
});

describe("runOidcTiming", () => {
  it("logs exact safe fields on finish, counting persistence once per window", async () => {
    const response = new EventEmitter();
    const result = runOidcTiming("token", response, async () => {
      await measureOidcPersistence(async () => {
        await measureOidcPersistence(async () => {
          now += 30;
        });
        now += 10;
      });
      await measureOidcPersistence(async () => {
        now += 15;
      });
      markOidcTimingOutcome("grant_success");
      now += 5;
      return "done";
    });
    await expect(result).resolves.toBe("done");
    response.emit("finish");
    expect(timingLogs()).toEqual([
      {
        oidc_route: "token",
        oidc_outcome: "grant_success",
        oidc_duration_ms: 60,
        oidc_persistence_ms: 55,
      },
    ]);
  });

  it("logs ongoing persistence when finish fires during persistence", async () => {
    const response = new EventEmitter();
    const result = runOidcTiming("token", response, async () => {
      now += 5;
      await measureOidcPersistence(async () => {
        now += 10;
        response.emit("finish");
        now += 20;
      });
    });
    await result;
    response.emit("finish");
    expect(timingLogs()).toEqual([
      {
        oidc_route: "token",
        oidc_outcome: "other",
        oidc_duration_ms: 15,
        oidc_persistence_ms: 10,
      },
    ]);
  });

  it("defaults to other and still logs when the callback fails", async () => {
    const response = new EventEmitter();
    const result = runOidcTiming("authorize", response, async () => {
      await measureOidcPersistence(async () => {
        now += 25;
        throw new Error("synthetic persistence failure");
      });
    });
    const assertion = expect(result).rejects.toThrow("synthetic persistence failure");
    await assertion;
    response.emit("finish");

    expect(timingLogs()).toEqual([
      {
        oidc_route: "authorize",
        oidc_outcome: "other",
        oidc_navigation: "unknown",
        oidc_duration_ms: 25,
        oidc_persistence_ms: 25,
      },
    ]);
  });

  it("keeps overlapping callbacks and out-of-order persistence windows attributed to their own request", async () => {
    const startAInner = Promise.withResolvers<void>();
    const gateAOuter = Promise.withResolvers<void>();
    const gateAInner = Promise.withResolvers<void>();
    const gateB = Promise.withResolvers<void>();
    const enteredAOuter = Promise.withResolvers<void>();
    const enteredAInner = Promise.withResolvers<void>();
    const enteredB = Promise.withResolvers<void>();
    const finishedAInner = Promise.withResolvers<void>();
    const responseA = new EventEmitter();
    const responseB = new EventEmitter();
    const runA = runOidcTiming("authorize", responseA, async () => {
      const outer = measureOidcPersistence(async () => {
        enteredAOuter.resolve();
        await gateAOuter.promise;
      });
      await startAInner.promise;
      const inner = measureOidcPersistence(async () => {
        enteredAInner.resolve();
        await gateAInner.promise;
        finishedAInner.resolve();
      });
      await Promise.all([outer, inner]);
      markOidcTimingOutcome("interaction_started");
    });
    await enteredAOuter.promise;

    now = 10;
    startAInner.resolve();
    await enteredAInner.promise;

    const runB = runOidcTiming("token", responseB, async () => {
      await measureOidcPersistence(async () => {
        enteredB.resolve();
        await gateB.promise;
      });
      markOidcTimingOutcome("grant_success");
    });
    await enteredB.promise;

    now = 30;
    gateB.resolve();
    await runB;
    responseB.emit("finish");

    now = 40;
    gateAInner.resolve();
    await finishedAInner.promise;
    now = 60;
    gateAOuter.resolve();
    await runA;
    responseA.emit("finish");

    expect(timingLogs()).toEqual([
      {
        oidc_route: "token",
        oidc_outcome: "grant_success",
        oidc_duration_ms: 20,
        oidc_persistence_ms: 20,
      },
      {
        oidc_route: "authorize",
        oidc_outcome: "interaction_started",
        oidc_navigation: "unknown",
        oidc_duration_ms: 60,
        oidc_persistence_ms: 60,
      },
    ]);
  });

  it("ignores marks and runs unmeasured work outside a scope", async () => {
    expect(() => markOidcTimingOutcome("grant_success")).not.toThrow();
    await expect(measureOidcPersistence(async () => 7)).resolves.toBe(7);
    expect(timingLogs()).toEqual([]);
  });
});

describe("oidcTimingFetch", () => {
  const metadataUrl = "https://client.example.test/metadata.json";
  const server = setupServer();

  beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());

  it.each([
    { label: "authorize", route: "authorize" },
    { label: "token", route: "token" },
  ] as const)("records the CIMD fetch on $label", async ({ route }) => {
    const observed: Array<{ method: string; accept: string | null }> = [];
    server.use(
      http.get(metadataUrl, ({ request }) => {
        observed.push({
          method: request.method,
          accept: request.headers.get("accept"),
        });
        now += 40;
        return HttpResponse.json({ client_name: "synthetic-client" });
      }),
    );
    const response = new EventEmitter();

    const result = await runOidcTiming(route, response, async () => {
      now += 15;
      return oidcTimingFetch(metadataUrl, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "manual",
      });
    });
    now += 5;

    expect(result.status).toBe(200);
    expect(observed).toEqual([{ method: "GET", accept: "application/json" }]);
    response.emit("finish");
    const log = timingLogs()[0];
    expect(log).toEqual({
      oidc_route: route,
      oidc_outcome: "other",
      oidc_duration_ms: 60,
      oidc_persistence_ms: 0,
      oidc_cimd_fetch_ms: 40,
      oidc_cimd_fetch_result: "full_response",
      ...(route === "authorize" ? { oidc_navigation: "unknown" } : {}),
    });
    const serialized = JSON.stringify(timingLogs());
    expect(serialized).not.toContain(metadataUrl);
    expect(serialized).not.toContain("synthetic-client");
  });

  it("preserves a failed CIMD fetch and still records the observed duration", async () => {
    server.use(http.get(metadataUrl, () => HttpResponse.error()));
    const response = new EventEmitter();

    const failure = await runOidcTiming("authorize", response, () =>
      oidcTimingFetch(metadataUrl, { method: "GET", redirect: "manual" }),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(Error);
    response.emit("finish");
    expect(timingLogs()[0]).toMatchObject({
      oidc_route: "authorize",
      oidc_navigation: "unknown",
      oidc_cimd_fetch_ms: 0,
      oidc_cimd_fetch_result: "failed",
    });
  });

  it.each([
    { status: 304, result: "not_modified" },
    { status: 404, result: "other_response" },
  ] as const)("classifies HTTP $status as $result", async ({ status, result }) => {
    server.use(http.get(metadataUrl, () => new HttpResponse(null, { status })));
    const response = new EventEmitter();

    const fetchResponse = await runOidcTiming("authorize", response, () =>
      oidcTimingFetch(metadataUrl, { method: "GET", redirect: "manual" }),
    );
    expect(fetchResponse.status).toBe(status);
    response.emit("finish");

    expect(timingLogs()[0]).toMatchObject({ oidc_cimd_fetch_result: result });
  });

  it("classifies repeated measured completions as multiple and leaves excluded fetches unmeasured", async () => {
    let calls = 0;
    server.use(
      http.get(metadataUrl, () => {
        now += calls === 0 ? 12 : calls === 1 ? 27 : 100;
        calls += 1;
        return HttpResponse.json({ ok: true });
      }),
    );
    const response = new EventEmitter();

    await runOidcTiming("authorize", response, async () => {
      await oidcTimingFetch(metadataUrl, { method: "GET", redirect: "manual" });
      await oidcTimingFetch(metadataUrl, { method: "GET", redirect: "manual" });
      await oidcTimingFetch(metadataUrl, { method: "GET" });
    });
    response.emit("finish");

    expect(timingLogs()[0]).toMatchObject({
      oidc_cimd_fetch_result: "multiple",
      oidc_cimd_fetch_ms: 27,
    });
  });

  it.each([
    {
      label: "a GET without a manual redirect",
      route: "authorize",
      post: false,
      init: { method: "GET" },
    },
    {
      label: "a manual-redirect POST",
      route: "authorize",
      post: true,
      init: { method: "POST", redirect: "manual" },
    },
    {
      label: "a manual-redirect fetch without an explicit GET method",
      route: "authorize",
      post: false,
      init: { redirect: "manual" },
    },
    {
      label: "a CIMD fetch on resume",
      route: "resume",
      post: false,
      init: { method: "GET", redirect: "manual" },
    },
  ] as const)("does not measure $label", async ({ route, post, init }) => {
    server.use((post ? http.post : http.get)(metadataUrl, () => HttpResponse.json({ ok: true })));
    const response = new EventEmitter();

    await runOidcTiming(route, response, () => oidcTimingFetch(metadataUrl, init));

    response.emit("finish");
    expect(timingLogs()[0]).not.toHaveProperty("oidc_cimd_fetch_ms");
  });

  it("leaves fetch unchanged outside a timing scope", async () => {
    server.use(http.get(metadataUrl, () => HttpResponse.json({ ok: true })));

    const result = await oidcTimingFetch(metadataUrl, {
      method: "GET",
      redirect: "manual",
    });

    expect(result.status).toBe(200);
    expect(timingLogs()).toEqual([]);
  });
});
