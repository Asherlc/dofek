import { afterEach, describe, expect, it, vi } from "vitest";
import { isRecordedUpstreamHttpServerError } from "../lib/upstream-http-metrics.ts";
import {
  buildAuthorizationUrl,
  exchangeCodeForTokens,
  generateCodeChallenge,
  generateCodeVerifier,
  getOAuthRedirectUri,
  type OAuthConfig,
  refreshAccessToken,
  revokeToken,
  type TokenSet,
} from "./oauth.ts";

const upstreamCounter = vi.hoisted(() => vi.fn());
vi.mock("@opentelemetry/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@opentelemetry/api")>()),
  metrics: { getMeter: () => ({ createCounter: () => ({ add: upstreamCounter }) }) },
}));

const config: OAuthConfig = {
  clientId: "test-client-id",
  clientSecret: "test-client-secret",
  authorizeUrl: "https://api.example.com/oauth/authorize",
  tokenUrl: "https://api.example.com/oauth/token",
  redirectUri: "http://localhost:9876/callback",
  scopes: ["user_read", "workouts_read"],
};

describe("OAuth", () => {
  it("counts a token endpoint 503 without replacing or hiding a failed body read", async () => {
    upstreamCounter.mockClear();
    const bodyFailure = new TypeError("response body truncated");
    const body = new ReadableStream({ start: (controller) => controller.error(bodyFailure) });
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status: 503 }));
    await expect(
      exchangeCodeForTokens({ ...config, providerId: "example" }, "code", fetchFn),
    ).rejects.toBe(bodyFailure);
    expect(upstreamCounter).toHaveBeenCalledExactlyOnceWith(1, {
      service: "example",
      operation: "exchange-token",
      status_code: 503,
    });
    expect(isRecordedUpstreamHttpServerError(bodyFailure)).toBe(false);
  });

  it.each([
    ["exchange", (fetchFn: typeof fetch) => exchangeCodeForTokens(config, "code", fetchFn)],
    ["refresh", (fetchFn: typeof fetch) => refreshAccessToken(config, "refresh", fetchFn)],
    [
      "revoke",
      (fetchFn: typeof fetch) =>
        revokeToken(
          { ...config, revokeUrl: "https://api.example.com/oauth/revoke" },
          "token",
          fetchFn,
        ),
    ],
  ])("treats a confirmed upstream HTTP 5xx during token %s as a metric", async (_name, request) => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("unavailable", { status: 503 }));
    const error = await request(fetchFn).catch((failure: unknown) => failure);
    expect(isRecordedUpstreamHttpServerError(error)).toBe(true);
  });

  describe("getOAuthRedirectUri", () => {
    const originalRedirectUri = process.env.OAUTH_REDIRECT_URI;

    afterEach(() => {
      process.env.OAUTH_REDIRECT_URI = originalRedirectUri;
    });

    it("uses host for dynamic redirect when provided, ignoring env", () => {
      process.env.OAUTH_REDIRECT_URI = "https://custom.example.com/callback";

      expect(getOAuthRedirectUri("localhost:3000")).toBe("http://localhost:3000/callback");
    });

    it("uses OAUTH_REDIRECT_URI when set and no host provided", () => {
      process.env.OAUTH_REDIRECT_URI = "https://env.example.com/callback";

      expect(getOAuthRedirectUri()).toBe("https://env.example.com/callback");
    });

    it("uses http for private 172.16/12 hosts", () => {
      delete process.env.OAUTH_REDIRECT_URI;
      delete process.env.OAUTH_REDIRECT_URI;

      expect(getOAuthRedirectUri("172.16.5.4:3000")).toBe("http://172.16.5.4:3000/callback");
    });

    it("uses https for public 172.x hosts", () => {
      delete process.env.OAUTH_REDIRECT_URI;
      delete process.env.OAUTH_REDIRECT_URI;

      expect(getOAuthRedirectUri("172.67.12.45")).toBe("https://172.67.12.45/callback");
    });
  });

  describe("buildAuthorizationUrl", () => {
    it("builds a correct authorization URL with all parameters", () => {
      const url = buildAuthorizationUrl(config);
      const parsed = new URL(url);

      expect(parsed.origin + parsed.pathname).toBe("https://api.example.com/oauth/authorize");
      expect(parsed.searchParams.get("client_id")).toBe("test-client-id");
      expect(parsed.searchParams.get("redirect_uri")).toBe("http://localhost:9876/callback");
      expect(parsed.searchParams.get("response_type")).toBe("code");
      expect(parsed.searchParams.get("scope")).toBe("user_read workouts_read");
      expect(parsed.searchParams.has("resource")).toBe(false);
    });

    it("includes the resource indicator when configured", () => {
      const url = buildAuthorizationUrl({
        ...config,
        resource: "https://connect.ziva.fit/mcp",
      });

      expect(new URL(url).searchParams.get("resource")).toBe("https://connect.ziva.fit/mcp");
    });

    it("omits scope when the configured scope list is empty", () => {
      const url = buildAuthorizationUrl({ ...config, scopes: [] });

      expect(new URL(url).searchParams.has("scope")).toBe(false);
    });
  });

  describe("exchangeCodeForTokens", () => {
    it("exchanges an authorization code for tokens", async () => {
      const _mockResponse: TokenSet = {
        accessToken: "access-123",
        refreshToken: "refresh-456",
        expiresAt: new Date("2025-01-01T02:00:00Z"),
        scopes: "user_read workouts_read",
      };

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            access_token: "access-123",
            refresh_token: "refresh-456",
            expires_in: 7200,
            scope: "user_read workouts_read",
          }),
      });

      const result = await exchangeCodeForTokens(config, "auth-code-789", mockFetch);

      expect(mockFetch).toHaveBeenCalledOnce();
      const call = mockFetch.mock.calls[0];
      const [url, options] = call ?? [];
      expect(url).toBe("https://api.example.com/oauth/token");
      expect(options?.method).toBe("POST");

      const body = new URLSearchParams(options?.body);
      expect(body.get("grant_type")).toBe("authorization_code");
      expect(body.get("code")).toBe("auth-code-789");
      expect(body.get("client_id")).toBe("test-client-id");
      expect(body.get("client_secret")).toBe("test-client-secret");
      expect(body.get("redirect_uri")).toBe("http://localhost:9876/callback");
      expect(body.has("resource")).toBe(false);

      expect(result.accessToken).toBe("access-123");
      expect(result.refreshToken).toBe("refresh-456");
      expect(result.scopes).toBe("user_read workouts_read");
    });

    it("sends the resource indicator when exchanging an authorization code", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ access_token: "access", refresh_token: "refresh" }),
      });

      await exchangeCodeForTokens(
        { ...config, resource: "https://connect.ziva.fit/mcp" },
        "auth-code",
        mockFetch,
      );

      const body = new URLSearchParams(mockFetch.mock.calls[0]?.[1]?.body);
      expect(body.get("resource")).toBe("https://connect.ziva.fit/mcp");
    });

    it("throws on failed token exchange", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        text: () => Promise.resolve("Invalid code"),
      });

      await expect(exchangeCodeForTokens(config, "bad-code", mockFetch)).rejects.toThrow(
        "Token exchange failed (401)",
      );
    });
  });

  describe("refreshAccessToken", () => {
    it("retains the refresh token when the server does not rotate it", async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        Response.json({
          access_token: "new-access-token",
          token_type: "Bearer",
          expires_in: 3600,
        }),
      );

      const result = await refreshAccessToken(config, "existing-refresh-token", mockFetch);

      expect(result.accessToken).toBe("new-access-token");
      expect(result.refreshToken).toBe("existing-refresh-token");
    });

    it("refreshes an expired access token", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            access_token: "new-access-123",
            refresh_token: "new-refresh-456",
            expires_in: 7200,
            scope: "user_read workouts_read",
          }),
      });

      const result = await refreshAccessToken(config, "old-refresh-token", mockFetch);

      const refreshCall = mockFetch.mock.calls[0];
      const [url, options] = refreshCall ?? [];
      expect(url).toBe("https://api.example.com/oauth/token");

      const body = new URLSearchParams(options?.body);
      expect(body.get("grant_type")).toBe("refresh_token");
      expect(body.get("refresh_token")).toBe("old-refresh-token");
      expect(body.has("resource")).toBe(false);

      expect(result.accessToken).toBe("new-access-123");
      expect(result.refreshToken).toBe("new-refresh-456");
    });

    it("sends the resource indicator when refreshing an access token", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ access_token: "access", refresh_token: "refresh" }),
      });

      await refreshAccessToken(
        { ...config, resource: "https://connect.ziva.fit/mcp" },
        "old-refresh-token",
        mockFetch,
      );

      const body = new URLSearchParams(mockFetch.mock.calls[0]?.[1]?.body);
      expect(body.get("resource")).toBe("https://connect.ziva.fit/mcp");
    });

    it("throws on failed refresh", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        text: () => Promise.resolve("Token revoked"),
      });

      await expect(refreshAccessToken(config, "revoked-token", mockFetch)).rejects.toThrow(
        "Token refresh failed (401)",
      );
    });
  });

  describe("PKCE", () => {
    it("generates a code verifier of correct length", () => {
      const verifier = generateCodeVerifier();
      // 32 bytes base64url = 43 chars
      expect(verifier.length).toBe(43);
      expect(verifier).toMatch(/^[A-Za-z0-9_-]+$/);
    });

    it("generates unique verifiers", () => {
      const v1 = generateCodeVerifier();
      const v2 = generateCodeVerifier();
      expect(v1).not.toBe(v2);
    });

    it("generates a valid S256 code challenge from verifier", () => {
      const verifier = generateCodeVerifier();
      const challenge = generateCodeChallenge(verifier);
      // SHA-256 base64url = 43 chars
      expect(challenge.length).toBe(43);
      expect(challenge).toMatch(/^[A-Za-z0-9_-]+$/);
    });

    it("same verifier always produces same challenge", () => {
      const verifier = "test-verifier-value-1234567890abcdefghijk";
      const c1 = generateCodeChallenge(verifier);
      const c2 = generateCodeChallenge(verifier);
      expect(c1).toBe(c2);
    });

    it("includes PKCE params in authorization URL", () => {
      const url = buildAuthorizationUrl(config, { codeChallenge: "test-challenge-abc" });
      const parsed = new URL(url);

      expect(parsed.searchParams.get("code_challenge")).toBe("test-challenge-abc");
      expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
    });

    it("includes audience in authorization URL when configured", () => {
      const pkceConfig: OAuthConfig = {
        ...config,
        audience: "https://api.example.com/",
        usePkce: true,
      };
      const url = buildAuthorizationUrl(pkceConfig);
      const parsed = new URL(url);

      expect(parsed.searchParams.get("audience")).toBe("https://api.example.com/");
    });

    it("uses custom scope separator", () => {
      const stravaConfig: OAuthConfig = {
        ...config,
        scopeSeparator: ",",
      };
      const url = buildAuthorizationUrl(stravaConfig);
      const parsed = new URL(url);
      expect(parsed.searchParams.get("scope")).toBe("user_read,workouts_read");
    });

    it("uses Basic auth when tokenAuthMethod is basic", async () => {
      const basicConfig: OAuthConfig = {
        ...config,
        tokenAuthMethod: "basic",
      };

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            access_token: "basic-access",
            refresh_token: "basic-refresh",
          }),
      });

      await exchangeCodeForTokens(basicConfig, "code", mockFetch);

      const [, options] = mockFetch.mock.calls[0] ?? [];
      // Should have Authorization header
      expect(options?.headers?.Authorization).toMatch(/^Basic /);
      // Should NOT have client_id/client_secret in body
      const body = new URLSearchParams(options?.body);
      expect(body.get("client_id")).toBeNull();
      expect(body.get("client_secret")).toBeNull();
    });

    it("uses Basic auth for refresh when tokenAuthMethod is basic", async () => {
      const basicConfig: OAuthConfig = {
        ...config,
        tokenAuthMethod: "basic",
      };

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            access_token: "basic-access",
            refresh_token: "basic-refresh",
          }),
      });

      await refreshAccessToken(basicConfig, "refresh-tok", mockFetch);

      const [, options] = mockFetch.mock.calls[0] ?? [];
      expect(options?.headers?.Authorization).toMatch(/^Basic /);
    });

    it("defaults expires_in to 1 year when not in response", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            access_token: "access",
            refresh_token: "refresh",
            // No expires_in — e.g. RWGPS tokens don't expire
          }),
      });

      const result = await exchangeCodeForTokens(config, "code", mockFetch);
      const oneYearSeconds = 365 * 24 * 60 * 60;
      const expectedMin = Date.now() + (oneYearSeconds - 100) * 1000;
      const expectedMax = Date.now() + (oneYearSeconds + 100) * 1000;
      expect(result.expiresAt.getTime()).toBeGreaterThan(expectedMin);
      expect(result.expiresAt.getTime()).toBeLessThan(expectedMax);
      expect(result.scopes).toBeNull(); // No scope in response
    });

    it("does not include audience when not configured", () => {
      const url = buildAuthorizationUrl(config);
      const parsed = new URL(url);
      expect(parsed.searchParams.has("audience")).toBe(false);
    });

    it("does not include code_challenge when no pkce param", () => {
      const url = buildAuthorizationUrl(config);
      const parsed = new URL(url);
      expect(parsed.searchParams.has("code_challenge")).toBe(false);
      expect(parsed.searchParams.has("code_challenge_method")).toBe(false);
    });

    it("uses space as default scope separator", () => {
      const url = buildAuthorizationUrl(config);
      const parsed = new URL(url);
      expect(parsed.searchParams.get("scope")).toBe("user_read workouts_read");
    });

    it("includes client_id in body when not using basic auth", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ access_token: "a", refresh_token: "r", expires_in: 3600 }),
      });

      await exchangeCodeForTokens(config, "code", mockFetch);
      const body = new URLSearchParams(mockFetch.mock.calls[0]?.[1]?.body);
      expect(body.get("client_id")).toBe("test-client-id");
      expect(body.get("client_secret")).toBe("test-client-secret");
    });

    it("omits client_secret from body when not provided", async () => {
      const noSecretConfig: OAuthConfig = { ...config, clientSecret: undefined };
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ access_token: "a", refresh_token: "r" }),
      });

      await exchangeCodeForTokens(noSecretConfig, "code", mockFetch);
      const body = new URLSearchParams(mockFetch.mock.calls[0]?.[1]?.body);
      expect(body.get("client_id")).toBe("test-client-id");
      expect(body.has("client_secret")).toBe(false);
    });

    it("Basic auth header has correct base64 encoding", async () => {
      const basicConfig: OAuthConfig = { ...config, tokenAuthMethod: "basic" };
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ access_token: "a", refresh_token: "r" }),
      });

      await exchangeCodeForTokens(basicConfig, "code", mockFetch);
      const headers = mockFetch.mock.calls[0]?.[1]?.headers;
      const expected = `Basic ${btoa("test-client-id:test-client-secret")}`;
      expect(headers?.Authorization).toBe(expected);
    });

    it("Basic auth without clientSecret omits Authorization header", async () => {
      const basicNoSecret: OAuthConfig = {
        ...config,
        tokenAuthMethod: "basic",
        clientSecret: undefined,
      };
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ access_token: "a", refresh_token: "r" }),
      });

      await exchangeCodeForTokens(basicNoSecret, "code", mockFetch);
      const headers = mockFetch.mock.calls[0]?.[1]?.headers;
      expect(headers?.Authorization).toBeUndefined();
    });

    it("refreshAccessToken sends correct grant_type and refresh_token", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ access_token: "a", refresh_token: "r", expires_in: 3600 }),
      });

      await refreshAccessToken(config, "my-refresh-tok", mockFetch);
      const body = new URLSearchParams(mockFetch.mock.calls[0]?.[1]?.body);
      expect(body.get("grant_type")).toBe("refresh_token");
      expect(body.get("refresh_token")).toBe("my-refresh-tok");
      expect(body.get("client_id")).toBe("test-client-id");
      expect(body.get("client_secret")).toBe("test-client-secret");
    });

    it("refreshAccessToken with basic auth omits client_id from body", async () => {
      const basicConfig: OAuthConfig = { ...config, tokenAuthMethod: "basic" };
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ access_token: "a", refresh_token: "r" }),
      });

      await refreshAccessToken(basicConfig, "tok", mockFetch);
      const body = new URLSearchParams(mockFetch.mock.calls[0]?.[1]?.body);
      expect(body.has("client_id")).toBe(false);
      expect(body.has("client_secret")).toBe(false);
    });

    it("Content-Type header is always application/x-www-form-urlencoded", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ access_token: "a", refresh_token: "r" }),
      });

      await exchangeCodeForTokens(config, "code", mockFetch);
      expect(mockFetch.mock.calls[0]?.[1]?.headers?.["Content-Type"]).toBe(
        "application/x-www-form-urlencoded",
      );
    });

    it("returns null refreshToken when provider omits refresh_token", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            access_token: "polar-access",
            expires_in: 999999,
            scope: "accesslink.read_all",
          }),
      });

      const result = await exchangeCodeForTokens(config, "code", mockFetch);
      expect(result.accessToken).toBe("polar-access");
      expect(result.refreshToken).toBeNull();
    });

    it("sends code_verifier instead of client_secret in token exchange", async () => {
      const pkceConfig: OAuthConfig = {
        ...config,
        clientSecret: undefined,
        usePkce: true,
      };

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            access_token: "pkce-access",
            refresh_token: "pkce-refresh",
            expires_in: 172800,
            scope: "openid offline_access",
          }),
      });

      await exchangeCodeForTokens(pkceConfig, "auth-code", mockFetch, {
        codeVerifier: "my-verifier",
      });

      const pkceCall = mockFetch.mock.calls[0] ?? [];
      const [, options] = pkceCall;
      const body = new URLSearchParams(options?.body);
      expect(body.get("code_verifier")).toBe("my-verifier");
      expect(body.get("client_secret")).toBeNull();
    });
  });

  describe("revokeToken", () => {
    it("sends token to revocation endpoint with client credentials in body", async () => {
      const revokeConfig: OAuthConfig = {
        ...config,
        revokeUrl: "https://api.example.com/oauth/revoke",
      };
      const mockFetch = vi.fn().mockResolvedValue({ ok: true });

      await revokeToken(revokeConfig, "old-access-token", mockFetch);

      expect(mockFetch).toHaveBeenCalledOnce();
      const [url, options] = mockFetch.mock.calls[0] ?? [];
      expect(url).toBe("https://api.example.com/oauth/revoke");
      expect(options?.method).toBe("POST");

      const body = new URLSearchParams(options?.body);
      expect(body.get("token")).toBe("old-access-token");
      expect(body.get("client_id")).toBe("test-client-id");
      expect(body.get("client_secret")).toBe("test-client-secret");
    });

    it("uses Basic auth when tokenAuthMethod is basic", async () => {
      const revokeConfig: OAuthConfig = {
        ...config,
        revokeUrl: "https://api.example.com/oauth/revoke",
        tokenAuthMethod: "basic",
      };
      const mockFetch = vi.fn().mockResolvedValue({ ok: true });

      await revokeToken(revokeConfig, "old-token", mockFetch);

      const [, options] = mockFetch.mock.calls[0] ?? [];
      expect(options?.headers?.Authorization).toMatch(/^Basic /);
      const body = new URLSearchParams(options?.body);
      expect(body.has("client_id")).toBe(false);
    });

    it("throws on failed revocation", async () => {
      const revokeConfig: OAuthConfig = {
        ...config,
        revokeUrl: "https://api.example.com/oauth/revoke",
      };
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        text: () => Promise.resolve("Service unavailable"),
      });

      await expect(revokeToken(revokeConfig, "old-token", mockFetch)).rejects.toThrow(
        "Token revocation failed (503): Service unavailable",
      );
    });

    it("throws on network error", async () => {
      const revokeConfig: OAuthConfig = {
        ...config,
        revokeUrl: "https://api.example.com/oauth/revoke",
      };
      const mockFetch = vi.fn().mockRejectedValue(new Error("Network error"));

      await expect(revokeToken(revokeConfig, "old-token", mockFetch)).rejects.toThrow(
        "Network error",
      );
    });

    it("is a no-op when revokeUrl is not set", async () => {
      const mockFetch = vi.fn();

      await expect(revokeToken(config, "old-token", mockFetch)).resolves.toBeUndefined();
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
});
