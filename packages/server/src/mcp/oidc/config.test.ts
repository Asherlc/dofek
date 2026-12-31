import { EventEmitter } from "node:events";
import type { Database } from "dofek/db";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { errors } from "oidc-provider";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { warn, info } = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }));
interface ResourceCallbacks {
  resourceServerInfo?: (ctx: unknown, resource: string, clientId?: string) => Promise<unknown>;
  issueRefreshToken?: (
    ctx: unknown,
    client: { grantTypeAllowed(grantType: string): boolean },
    source: unknown,
  ) => boolean | Promise<boolean>;
}
const callbacks = vi.hoisted((): ResourceCallbacks => ({}));
vi.mock("oidc-provider", async (importOriginal) => {
  const original = await importOriginal<typeof import("oidc-provider")>();
  return {
    ...original,
    Provider: class extends original.Provider {
      constructor(...args: ConstructorParameters<typeof original.Provider>) {
        super(...args);
        callbacks.issueRefreshToken = args[1].issueRefreshToken;
        const callback = args[1].features?.resourceIndicators?.getResourceServerInfo;
        if (typeof callback === "function") {
          callbacks.resourceServerInfo = (ctx, resource, clientId = metadataUrl) =>
            Promise.resolve(callback(ctx, resource, { clientId }));
        }
      }
    },
  };
});
vi.mock("../../logger.ts", () => ({ logger: { warn, info } }));

import { createOidcProvider } from "./config.ts";
import { measureOidcPersistence, runOidcTiming } from "./timing.ts";

const metadataUrl = "https://client.example.test/metadata.json";
const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe("MCP OIDC token exchange diagnostics", () => {
  beforeEach(() => {
    warn.mockReset();
    info.mockReset();
  });

  it("trusts forwarded proxy headers for external OIDC URLs", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });

    expect(provider.proxy).toBe(true);
  });

  it("issues refresh tokens based on the client's grant support without offline_access", async () => {
    createOidcProvider({ execute: vi.fn() }, { cookiesKeys: ["test-key"] });
    const issue = callbacks.issueRefreshToken;
    if (!issue) throw new Error("Refresh-token issuance policy was not installed");
    const source = { scopes: new Set(["health:read"]) };
    expect(
      await issue({}, { grantTypeAllowed: (grant) => grant === "refresh_token" }, source),
    ).toBe(true);
    expect(await issue({}, { grantTypeAllowed: () => false }, source)).toBe(false);
  });

  it("issues stored opaque access tokens only for Dofek's MCP resource", async () => {
    createOidcProvider({ execute: vi.fn() }, { cookiesKeys: ["test-key"] });
    const getInfo = callbacks.resourceServerInfo;
    if (!getInfo) throw new Error("Resource configuration callback was not installed");
    const resource = "https://app.example.test/api/mcp";
    await expect(getInfo({}, resource)).resolves.toMatchObject({
      audience: resource,
      accessTokenFormat: "opaque",
      accessTokenTTL: 3600,
    });
    await expect(getInfo({}, "https://other.example.test/api/mcp")).rejects.toBeInstanceOf(
      errors.InvalidTarget,
    );
  });

  it("limits registered activity clients to the upload resource", async () => {
    createOidcProvider({ execute: vi.fn() }, { cookiesKeys: ["test-key"] });
    const getInfo = callbacks.resourceServerInfo;
    if (!getInfo) throw new Error("Resource configuration callback was not installed");
    const resource = "https://app.example.test/api/v1";
    await expect(getInfo({}, resource, "ext_runner")).resolves.toEqual({
      audience: resource,
      scope: "activity:write",
      accessTokenFormat: "opaque",
      accessTokenTTL: 3600,
    });
    await expect(getInfo({}, resource)).rejects.toBeInstanceOf(errors.InvalidTarget);
    await expect(
      getInfo({}, "https://app.example.test/api/mcp", "ext_runner"),
    ).rejects.toBeInstanceOf(errors.InvalidTarget);
  });

  it("negotiates ChatGPT's CIMD authentication choices to public PKCE", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });
    const client = new provider.Client(
      {
        client_id: "https://chatgpt.com/oauth/client.json",
        redirect_uris: ["https://chatgpt.com/connector/oauth/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "private_key_jwt",
        token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
        jwks_uri: "https://chatgpt.com/oauth/jwks.json",
      },
      undefined,
      { cimd: true },
    );

    expect(client.clientAuthMethod).toBe("none");
  });

  it("accepts Claude's public CIMD client metadata", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });
    const client = new provider.Client(
      {
        client_id: "https://claude.ai/oauth/client-metadata",
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      undefined,
      { cimd: true },
    );

    expect(client.clientAuthMethod).toBe("none");
  });

  it("logs the token endpoint rejection reason without assertion material", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });
    const assertion = ["eyJhbGciOiJSUzI1NiJ9", "eyJzdWIiOiJjaGF0Z3B0In0", "signature"].join(".");
    const error = Object.assign(new Error("invalid_client"), {
      error: "invalid_client",
      error_description:
        `Client assertion rejected: ${assertion}; code=authorization-code-fixture; ` +
        "client_secret=client-secret-fixture; " +
        "issuer=https://issuer.example/token?secret=fixture-secret;state=fixture-state; " +
        "legacy=http://legacy.example/callback?key=fixture-key",
      name: "InvalidClientAuth",
      status: 401,
    });

    provider.emit("grant.error", {}, error);

    expect(warn).toHaveBeenCalledWith("mcp.oidc.token_exchange_failed", {
      error_name: "InvalidClientAuth",
      error_description:
        "Client assertion rejected: [redacted]; code=[redacted]; " +
        "client_secret=[redacted]; " +
        "issuer=https://issuer.example/token?[redacted] " +
        "legacy=http://legacy.example/callback?[redacted]",
      http_status: 401,
      oauth_error: "invalid_client",
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(assertion);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("authorization-code-fixture");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("client-secret-fixture");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("fixture-secret");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("fixture-state");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("fixture-key");
  });

  it("records the specific client-auth rejection while redacting credentials", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });
    const assertion = ["eyJhbGciOiJSUzI1NiJ9", "eyJzdWIiOiJjaGF0Z3B0In0", "signature"].join(".");
    const error = Object.assign(new Error("invalid_client"), {
      name: "InvalidClientAuth",
      error: "invalid_client",
      error_description: "client authentication failed",
      error_detail: `signature verification failed; client_assertion=${assertion}`,
      cause: Object.assign(new Error("signature verification failed"), {
        name: "JWSSignatureVerificationFailed",
      }),
      status: 401,
    });

    provider.emit("grant.error", {}, error);

    expect(warn).toHaveBeenCalledWith("mcp.oidc.token_exchange_failed", {
      error_name: "InvalidClientAuth",
      error_description: "client authentication failed",
      error_cause: "JWSSignatureVerificationFailed",
      http_status: 401,
      oauth_error: "invalid_client",
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(assertion);
  });

  it("logs a real oidc-provider client authentication detail", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });

    provider.emit("grant.error", {}, new errors.InvalidClientAuth("client not found"));

    expect(warn.mock.calls[0]?.[1]).toMatchObject({
      error_name: "InvalidClientAuth",
      error_detail: "client not found",
    });
  });

  it("records only the presented and registered client authentication methods", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });
    const assertion = "private-assertion-material";

    provider.emit(
      "grant.error",
      {
        headers: { authorization: undefined },
        oidc: {
          client: { clientAuthMethod: "private_key_jwt" },
          params: { client_assertion: assertion, client_id: "private-client-id" },
        },
      },
      new errors.InvalidClientAuth("authentication method mismatch"),
    );

    expect(warn.mock.calls[0]?.[1]).toMatchObject({
      presented_client_auth: "client_assertion",
      registered_client_auth: "private_key_jwt",
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(assertion);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-client-id");
  });

  it("identifies a public token request without recording request parameters", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });

    provider.emit(
      "grant.error",
      {
        headers: {},
        oidc: {
          client: { clientAuthMethod: "private_key_jwt" },
          params: { client_id: "private-client-id", code: "private-authorization-code" },
        },
      },
      new errors.InvalidClientAuth("authentication method mismatch"),
    );

    expect(warn.mock.calls[0]?.[1]).toMatchObject({
      presented_client_auth: "none",
      registered_client_auth: "private_key_jwt",
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-authorization-code");
  });

  it.each([
    ["client_secret_post", { client_secret: "private-secret" }, {}, "client_secret_post"],
    [
      "client_secret_basic",
      {},
      { authorization: `Basic ${Buffer.from("fixture:fixture").toString("base64")}` },
      "client_secret_basic",
    ],
    ["other authorization header", {}, { authorization: "Digest fixture" }, "authorization_header"],
  ])("classifies %s without logging credentials", (_name, params, headers, presented) => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });

    provider.emit(
      "grant.error",
      {
        headers,
        oidc: { client: { clientAuthMethod: "private_key_jwt" }, params },
      },
      new errors.InvalidClientAuth("authentication method mismatch"),
    );

    expect(warn.mock.calls[0]?.[1]).toMatchObject({
      presented_client_auth: presented,
      registered_client_auth: "private_key_jwt",
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-secret");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("Digest fixture");
  });

  it("omits method labels for malformed or incomplete event context", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });
    const error = new errors.InvalidClientAuth("authentication method mismatch");

    provider.emit("grant.error", null, error);
    provider.emit("grant.error", { oidc: { params: {} } }, error);
    provider.emit(
      "grant.error",
      { oidc: { client: { clientAuthMethod: "private_key_jwt" } } },
      error,
    );

    expect(warn.mock.calls[0]?.[1]).not.toHaveProperty("presented_client_auth");
    expect(warn.mock.calls[1]?.[1]).toMatchObject({ presented_client_auth: "none" });
    expect(warn.mock.calls[1]?.[1]).not.toHaveProperty("registered_client_auth");
    expect(warn.mock.calls[2]?.[1]).toMatchObject({ registered_client_auth: "private_key_jwt" });
    expect(warn.mock.calls[2]?.[1]).not.toHaveProperty("presented_client_auth");
  });

  it("omits provider details containing parameter values", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });

    provider.emit("grant.error", {}, { error_detail: "client_secret=alpha,beta" });

    expect(warn.mock.calls[0]?.[1]).not.toHaveProperty("error_detail");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("alpha,beta");
  });

  it("redacts standalone assertions, URLs, and opaque keys in provider details", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });
    const assertion = ["eyJhbGciOiJSUzI1NiJ9", "eyJzdWIiOiJjaGF0Z3B0In0", "signature"].join(".");
    const opaqueKey = "abcdefghijklmnopqrstuvwx";

    provider.emit(
      "grant.error",
      {},
      {
        error_detail: `JWT ${assertion}; http://auth.example/token https://auth.example/token ${opaqueKey}`,
      },
    );

    const logged = warn.mock.calls[0]?.[1];
    expect(logged.error_detail).toBe("JWT [redacted]; [redacted URL] [redacted URL] [redacted]");
    expect(JSON.stringify(logged)).not.toContain(opaqueKey);
  });

  it("omits provider details containing quoted values instead of logging partial credentials", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });

    for (const detail of [
      'client authentication failed; client_secret="alpha,beta"',
      "client authentication failed; client_secret='alpha,beta'",
    ]) {
      warn.mockReset();
      provider.emit("grant.error", {}, { error_detail: detail });
      expect(warn.mock.calls[0]?.[1]).not.toHaveProperty("error_detail");
      expect(JSON.stringify(warn.mock.calls)).not.toContain("alpha,beta");
    }
  });

  it("bounds provider detail length without cutting short details", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });

    provider.emit("grant.error", {}, { error_detail: "safe ".repeat(33) });
    expect(warn.mock.calls[0]?.[1].error_detail).toBe(`${"safe ".repeat(32)}`);

    warn.mockReset();
    provider.emit("grant.error", {}, { error_detail: "signature verification failed" });
    expect(warn.mock.calls[0]?.[1].error_detail).toBe("signature verification failed");
  });

  it("uses safe fallbacks for malformed error fields", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });
    const errors = [
      Object.assign(new Error("fallback message"), {
        error: 401,
        error_description: null,
        message: "fallback message",
        name: new String("InvalidClientAuth"),
        status: "401",
        statusCode: 400,
      }),
      {
        error: null,
        error_description: null,
        message: { detail: "not a string" },
        name: "Invalid Name!",
        statusCode: 403,
      },
      {
        error: "invalid_grant",
        error_description: null,
        message: "!InvalidPrefix",
        name: "!InvalidPrefix",
      },
      { error_description: "no status" },
      null,
    ];

    for (const error of errors) provider.emit("grant.error", {}, error);

    expect(warn.mock.calls.map((call) => call[1])).toEqual([
      {
        error_name: "Error",
        error_description: "fallback message",
        http_status: 400,
      },
      {
        error_name: "Error",
        error_description: "Unknown OAuth error",
        http_status: 403,
      },
      {
        error_name: "Error",
        error_description: "!InvalidPrefix",
        oauth_error: "invalid_grant",
      },
      { error_name: "Error", error_description: "no status" },
      { error_name: "Error", error_description: "Unknown OAuth error" },
    ]);
    expect(warn.mock.calls[3]?.[1]).not.toHaveProperty("http_status");
  });

  it("truncates error descriptions to a bounded length", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });

    provider.emit("grant.error", {}, { error_description: "x".repeat(500) });

    expect(warn.mock.calls[0]?.[1]).toMatchObject({
      error_description: "x".repeat(300),
    });
  });
});

describe("MCP OIDC timing events", () => {
  beforeEach(() => {
    warn.mockReset();
    info.mockReset();
  });

  it.each([
    [
      "interaction.started",
      "authorize",
      "interaction_started",
      (provider: ReturnType<typeof createOidcProvider>["provider"]) =>
        provider.emit(
          "interaction.started",
          {
            oidc: { params: { code: "secret-code-value" } },
            url: "/authorize?code=secret-code-value",
          },
          { name: "login" },
        ),
    ],
    [
      "authorization.success",
      "resume",
      "authorization_success",
      (provider: ReturnType<typeof createOidcProvider>["provider"]) =>
        provider.emit("authorization.success", { url: "/authorize/secret-uid?code=secret" }, {}),
    ],
    [
      "grant.success",
      "token",
      "grant_success",
      (provider: ReturnType<typeof createOidcProvider>["provider"]) =>
        provider.emit("grant.success", { oidc: { params: { code: "secret-code-value" } } }),
    ],
  ] as const)("marks %s as %s without logging event data", (_event, route, outcome, emit) => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });
    const response = new EventEmitter();

    runOidcTiming(route, response, () => {
      emit(provider);
    });
    response.emit("finish");

    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      "mcp.oidc.timing",
      expect.objectContaining({ oidc_route: route, oidc_outcome: outcome }),
    );
    const serialized = JSON.stringify(info.mock.calls);
    expect(serialized).not.toContain("secret-code-value");
    expect(serialized).not.toContain("secret-uid");
    expect(serialized).not.toContain("secret");
  });

  it.each(["authorization_code", "refresh_token"] as const)(
    "times %s without event data",
    async (kind) => {
      const db: Pick<Database, "execute"> = { execute: vi.fn() };
      const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });
      const response = new EventEmitter();
      let now = 100;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      try {
        await runOidcTiming("token", response, async () => {
          now += 34;
          await measureOidcPersistence(async () => {
            now += 12;
          });
          provider.emit(`${kind}.consumed`, { marker: "discard" });
          await measureOidcPersistence(async () => {
            now += 7;
          });
          now += 4;
          provider.emit("grant.success", { marker: "discard" });
          now += 3;
        });
        response.emit("finish");
      } finally {
        clock.mockRestore();
      }
      expect(info.mock.calls).toEqual([
        [
          "mcp.oidc.timing",
          {
            oidc_route: "token",
            oidc_outcome: "grant_success",
            oidc_duration_ms: 60,
            oidc_persistence_ms: 19,
            oidc_grant_type: kind,
            oidc_pre_consume_non_storage_ms: 34,
            oidc_after_grant_ms: 3,
          },
        ],
      ]);
    },
  );

  it.each(["token", "authorize"] as const)("omits incomplete grant data on %s", (route) => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });
    const response = new EventEmitter();

    runOidcTiming(route, response, () => {
      provider.emit("authorization_code.consumed", { marker: "private-event-data" });
      if (route === "authorize") {
        provider.emit("grant.success", { marker: "private-success-data" });
      }
    });
    response.emit("finish");

    const timingLog = info.mock.calls.find((call) => call[0] === "mcp.oidc.timing")?.[1];
    expect(timingLog).not.toHaveProperty("oidc_grant_type");
    expect(timingLog).not.toHaveProperty("oidc_pre_consume_non_storage_ms");
    expect(timingLog).not.toHaveProperty("oidc_after_grant_ms");
    expect(JSON.stringify(info.mock.calls)).not.toContain("private-event-data");
    expect(JSON.stringify(info.mock.calls)).not.toContain("private-success-data");
  });

  it("ignores issuer events outside a timing scope", () => {
    const db: Pick<Database, "execute"> = { execute: vi.fn() };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });

    expect(() => {
      provider.emit("grant.success", {});
      provider.emit("authorization_code.consumed", {});
      provider.emit("refresh_token.consumed", {});
      provider.emit("authorization.success", {}, {});
      provider.emit("interaction.started", {}, {});
    }).not.toThrow();
    expect(info).not.toHaveBeenCalledWith("mcp.oidc.timing", expect.anything());
  });

  it("measures CIMD fetch via real provider Client.find inside authorize timing", async () => {
    const db: Pick<Database, "execute"> = {
      execute: vi.fn().mockResolvedValue([]),
    };
    const { provider } = createOidcProvider(db, { cookiesKeys: ["test-key"] });
    const response = new EventEmitter();
    const conditionalHeaderPresent: boolean[] = [];

    server.use(
      http.get(metadataUrl, ({ request }) => {
        conditionalHeaderPresent.push(
          request.headers.has("if-none-match") || request.headers.has("if-modified-since"),
        );
        return HttpResponse.json({
          client_id: metadataUrl,
          client_name: "synthetic-client",
          redirect_uris: ["https://client.example.test/callback"],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        });
      }),
    );

    const client = await runOidcTiming("authorize", response, () =>
      provider.Client.find(metadataUrl),
    );

    expect(client).toBeDefined();
    response.emit("finish");

    expect(info).toHaveBeenCalledWith(
      "mcp.oidc.timing",
      expect.objectContaining({
        oidc_route: "authorize",
        oidc_navigation: "unknown",
      }),
    );
    const timingLog = info.mock.calls.find((call) => call[0] === "mcp.oidc.timing")?.[1];
    expect(timingLog).toHaveProperty("oidc_cimd_fetch_ms");
    expect(typeof timingLog.oidc_cimd_fetch_ms).toBe("number");
    expect(timingLog).toHaveProperty("oidc_cimd_fetch_result", "full_response");
    expect(JSON.stringify(timingLog)).not.toContain(metadataUrl);

    const cachedResponse = new EventEmitter();
    await runOidcTiming("token", cachedResponse, () => provider.Client.find(metadataUrl));
    cachedResponse.emit("finish");
    const cachedTimingLog = info.mock.calls
      .filter((call) => call[0] === "mcp.oidc.timing")
      .at(-1)?.[1];
    expect(conditionalHeaderPresent).toEqual([false]);
    expect(cachedTimingLog).not.toHaveProperty("oidc_cimd_fetch_result");
    expect(cachedTimingLog).not.toHaveProperty("oidc_cimd_fetch_ms");
  });
});
