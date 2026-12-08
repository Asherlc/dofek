import { beforeEach, describe, expect, it, vi } from "vitest";
import { reportProviderAuthDiagnostic } from "../lib/provider-diagnostics.ts";
import { RefreshTokenRevokedError } from "../providers/auth-errors.ts";
import { makeTransactionalTestDatabase } from "../providers/test-helpers.ts";
import type { OAuthConfig, TokenSet } from "./oauth.ts";
import { resolveOAuthTokens } from "./resolve-tokens.ts";

vi.mock("../lib/provider-diagnostics.ts", () => ({ reportProviderAuthDiagnostic: vi.fn() }));

vi.mock("../db/tokens.ts", () => ({
  loadTokens: vi.fn(),
  saveTokens: vi.fn(),
  deleteTokens: vi.fn(),
}));

vi.mock("./oauth.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./oauth.ts")>();
  return {
    ...original,
    refreshAccessToken: vi.fn(),
  };
});

const { deleteTokens, loadTokens, saveTokens } = await import("../db/tokens.ts");
const { refreshAccessToken } = await import("./oauth.ts");

const mockLoadTokens = vi.mocked(loadTokens);
const mockSaveTokens = vi.mocked(saveTokens);
const mockDeleteTokens = vi.mocked(deleteTokens);
const mockRefreshAccessToken = vi.mocked(refreshAccessToken);

import type { SyncDatabase } from "../db/index.ts";

const fakeDb: SyncDatabase = makeTransactionalTestDatabase({
  select: vi.fn(),
  insert: vi.fn(),
  delete: vi.fn(),
  execute: vi.fn(),
});

const fakeConfig: OAuthConfig = {
  clientId: "id",
  clientSecret: "secret",
  authorizeUrl: "https://example.com/authorize",
  tokenUrl: "https://example.com/token",
  redirectUri: "https://example.com/callback",
  scopes: ["read"],
};

function futureDate(ms = 3600_000): Date {
  return new Date(Date.now() + ms);
}

function pastDate(ms = 3600_000): Date {
  return new Date(Date.now() - ms);
}

describe("resolveOAuthTokens", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("throws when no tokens are stored", async () => {
    mockLoadTokens.mockResolvedValue(null);

    await expect(
      resolveOAuthTokens({
        db: fakeDb,
        providerId: "strava",
        providerName: "Strava",
        getOAuthConfig: () => fakeConfig,
      }),
    ).rejects.toThrow("No OAuth tokens found for Strava");
  });

  it("returns valid tokens without refreshing", async () => {
    const validTokens: TokenSet = {
      accessToken: "valid-token",
      refreshToken: "refresh-token",
      expiresAt: futureDate(),
      scopes: null,
    };
    mockLoadTokens.mockResolvedValue(validTokens);

    const result = await resolveOAuthTokens({
      db: fakeDb,
      providerId: "strava",
      providerName: "Strava",
      getOAuthConfig: () => fakeConfig,
    });

    expect(result).toBe(validTokens);
    expect(mockRefreshAccessToken).not.toHaveBeenCalled();
    expect(mockSaveTokens).not.toHaveBeenCalled();
  });

  it("refreshes a token that will expire within the requested validity window", async () => {
    mockLoadTokens.mockResolvedValue({
      accessToken: "nearly-expired-token",
      refreshToken: "current-refresh-token",
      expiresAt: futureDate(30_000),
      scopes: null,
    });
    mockRefreshAccessToken.mockResolvedValue({
      accessToken: "fresh-token",
      refreshToken: "new-refresh-token",
      expiresAt: futureDate(6 * 3600_000),
      scopes: null,
    });

    const result = await resolveOAuthTokens({
      db: fakeDb,
      providerId: "strava",
      providerName: "Strava",
      getOAuthConfig: () => fakeConfig,
      refreshBeforeExpiryMs: 3600_000,
    });

    expect(result.accessToken).toBe("fresh-token");
    expect(mockSaveTokens).toHaveBeenCalledOnce();
  });

  it("refreshes expired tokens and saves them", async () => {
    const expiredTokens: TokenSet = {
      accessToken: "old-token",
      refreshToken: "refresh-token",
      expiresAt: pastDate(),
      scopes: null,
    };
    const refreshedTokens: TokenSet = {
      accessToken: "new-token",
      refreshToken: "new-refresh",
      expiresAt: futureDate(),
      scopes: null,
    };
    mockLoadTokens.mockResolvedValue(expiredTokens);
    mockRefreshAccessToken.mockResolvedValue(refreshedTokens);
    mockSaveTokens.mockResolvedValue(undefined);

    const result = await resolveOAuthTokens({
      db: fakeDb,
      providerId: "fitbit",
      providerName: "Fitbit",
      getOAuthConfig: () => fakeConfig,
    });

    expect(reportProviderAuthDiagnostic).toHaveBeenCalledWith(
      "fitbit",
      "refresh_started",
      undefined,
      expiredTokens,
    );
    expect(reportProviderAuthDiagnostic).toHaveBeenCalledWith(
      "fitbit",
      "refresh_succeeded",
      undefined,
      expect.objectContaining({ expiresAt: refreshedTokens.expiresAt }),
    );

    const resolvedTokens = { ...refreshedTokens, providerAccountId: undefined };
    expect(result).toEqual(resolvedTokens);
    expect(mockRefreshAccessToken).toHaveBeenCalledWith(
      { ...fakeConfig, providerId: "fitbit" },
      "refresh-token",
      globalThis.fetch,
    );
    expect(mockSaveTokens).toHaveBeenCalledWith(fakeDb, "fitbit", resolvedTokens);
  });

  it("preserves the stored provider account identity when refresh omits it", async () => {
    const expiredTokens: TokenSet = {
      accessToken: "old-token",
      refreshToken: "refresh-token",
      expiresAt: pastDate(),
      providerAccountId: "account-a",
      scopes: null,
    };
    const refreshedTokens: TokenSet = {
      accessToken: "new-token",
      refreshToken: "new-refresh",
      expiresAt: futureDate(),
      scopes: null,
    };
    mockLoadTokens.mockResolvedValue(expiredTokens);
    mockRefreshAccessToken.mockResolvedValue(refreshedTokens);
    mockSaveTokens.mockResolvedValue(undefined);

    const result = await resolveOAuthTokens({
      db: fakeDb,
      providerId: "ziva",
      providerName: "Ziva",
      getOAuthConfig: () => fakeConfig,
    });

    const resolvedTokens = { ...refreshedTokens, providerAccountId: "account-a" };
    expect(result).toEqual(resolvedTokens);
    expect(mockSaveTokens).toHaveBeenCalledWith(fakeDb, "ziva", resolvedTokens);
  });

  it("force-refreshes unexpired tokens and validates rotated credentials before saving", async () => {
    const unexpiredTokens: TokenSet = {
      accessToken: "current-token",
      refreshToken: "current-refresh",
      expiresAt: futureDate(),
      providerAccountId: "account-a",
      scopes: null,
    };
    const refreshedTokens: TokenSet = {
      accessToken: "rotated-token",
      refreshToken: "rotated-refresh",
      expiresAt: futureDate(7200_000),
      scopes: null,
    };
    const validateRefreshedTokens = vi.fn();
    mockLoadTokens.mockResolvedValue(unexpiredTokens);
    mockRefreshAccessToken.mockResolvedValue(refreshedTokens);
    mockSaveTokens.mockResolvedValue(undefined);

    const result = await resolveOAuthTokens({
      db: fakeDb,
      providerId: "ziva",
      providerName: "Ziva",
      getOAuthConfig: () => fakeConfig,
      forceRefresh: true,
      validateRefreshedTokens,
    });

    const resolvedTokens = { ...refreshedTokens, providerAccountId: "account-a" };
    expect(mockRefreshAccessToken).toHaveBeenCalledWith(
      { ...fakeConfig, providerId: "ziva" },
      "current-refresh",
      globalThis.fetch,
    );
    expect(validateRefreshedTokens).toHaveBeenCalledWith(unexpiredTokens, refreshedTokens);
    expect(mockSaveTokens).toHaveBeenCalledWith(fakeDb, "ziva", resolvedTokens);
    expect(validateRefreshedTokens.mock.invocationCallOrder[0]).toBeLessThan(
      mockSaveTokens.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(result).toEqual(resolvedTokens);
  });

  it("validates refreshed tokens before persistence and does not save rejected tokens", async () => {
    const expiredTokens: TokenSet = {
      accessToken: "old-token",
      refreshToken: "refresh-token",
      expiresAt: pastDate(),
      providerAccountId: "account-a",
      scopes: null,
    };
    const refreshedTokens: TokenSet = {
      accessToken: "new-token",
      refreshToken: "new-refresh",
      expiresAt: futureDate(),
      providerAccountId: "account-b",
      scopes: null,
    };
    const validationError = new Error("Refreshed account identity changed");
    const validateRefreshedTokens = vi.fn().mockRejectedValue(validationError);
    mockLoadTokens.mockResolvedValue(expiredTokens);
    mockRefreshAccessToken.mockResolvedValue(refreshedTokens);

    await expect(
      resolveOAuthTokens({
        db: fakeDb,
        providerId: "ziva",
        providerName: "Ziva",
        getOAuthConfig: () => fakeConfig,
        validateRefreshedTokens,
      }),
    ).rejects.toBe(validationError);

    expect(validateRefreshedTokens).toHaveBeenCalledWith(expiredTokens, refreshedTokens);
    expect(mockSaveTokens).not.toHaveBeenCalled();
  });

  it("throws when oauth config is unavailable", async () => {
    mockLoadTokens.mockResolvedValue({
      accessToken: "old",
      refreshToken: "refresh",
      expiresAt: pastDate(),
      scopes: null,
    });

    await expect(
      resolveOAuthTokens({
        db: fakeDb,
        providerId: "wahoo",
        providerName: "Wahoo",
        getOAuthConfig: () => undefined,
      }),
    ).rejects.toThrow("OAuth config required to refresh Wahoo tokens");
  });

  it("deletes an expired credential without a refresh token and throws reconnect", async () => {
    mockLoadTokens.mockResolvedValue({
      accessToken: "old",
      refreshToken: null,
      expiresAt: pastDate(),
      scopes: null,
    });
    mockDeleteTokens.mockResolvedValue(undefined);

    const resolution = resolveOAuthTokens({
      db: fakeDb,
      providerId: "polar",
      providerName: "Polar",
      getOAuthConfig: () => fakeConfig,
    });

    await expect(resolution).rejects.toBeInstanceOf(RefreshTokenRevokedError);
    expect(mockDeleteTokens).toHaveBeenCalledWith(fakeDb, "polar");
    expect(mockRefreshAccessToken).not.toHaveBeenCalled();
    expect(mockSaveTokens).not.toHaveBeenCalled();
  });

  it("lets missing-refresh credential deletion failure escape", async () => {
    const deletionFailure = new Error("token database unavailable");
    mockLoadTokens.mockResolvedValue({
      accessToken: "old",
      refreshToken: null,
      expiresAt: pastDate(),
      scopes: null,
    });
    mockDeleteTokens.mockRejectedValue(deletionFailure);

    await expect(
      resolveOAuthTokens({
        db: fakeDb,
        providerId: "polar",
        providerName: "Polar",
        getOAuthConfig: () => fakeConfig,
      }),
    ).rejects.toBe(deletionFailure);
  });

  it("deletes tokens and throws on invalid_grant", async () => {
    mockLoadTokens.mockResolvedValue({
      accessToken: "old",
      refreshToken: "dead-refresh",
      expiresAt: pastDate(),
      scopes: null,
    });
    mockRefreshAccessToken.mockRejectedValue(
      new Error(
        'Token refresh failed (403): {"error":"invalid_grant","error_description":"Unknown or invalid refresh token."}',
      ),
    );
    mockDeleteTokens.mockResolvedValue(undefined);

    await expect(
      resolveOAuthTokens({
        db: fakeDb,
        providerId: "polar",
        providerName: "Polar",
        getOAuthConfig: () => fakeConfig,
      }),
    ).rejects.toThrow("Polar refresh token was revoked or expired.");

    expect(reportProviderAuthDiagnostic).toHaveBeenCalledWith(
      "polar",
      "refresh_failed",
      undefined,
      expect.objectContaining({ refreshToken: "dead-refresh" }),
    );

    expect(mockDeleteTokens).toHaveBeenCalledWith(fakeDb, "polar");
    expect(mockSaveTokens).not.toHaveBeenCalled();
  });

  it("deletes tokens and throws on 'Too many unrevoked' Wahoo error", async () => {
    mockLoadTokens.mockResolvedValue({
      accessToken: "old",
      refreshToken: "throttled-refresh",
      expiresAt: pastDate(),
      scopes: null,
    });
    // This specific error string from Wahoo should trigger deletion
    mockRefreshAccessToken.mockRejectedValue(
      new Error(
        'Token refresh failed (400): {"error":"Too many unrevoked access tokens exist for this app and user. You can only create a new token if you revoke an old one first."}',
      ),
    );
    mockDeleteTokens.mockResolvedValue(undefined);

    await expect(
      resolveOAuthTokens({
        db: fakeDb,
        providerId: "wahoo",
        providerName: "Wahoo",
        getOAuthConfig: () => fakeConfig,
      }),
    ).rejects.toThrow("Wahoo refresh token was revoked or expired.");

    expect(mockDeleteTokens).toHaveBeenCalledWith(fakeDb, "wahoo");
    expect(mockSaveTokens).not.toHaveBeenCalled();
  });

  it("deletes tokens and throws on Strava invalid refresh token error", async () => {
    mockLoadTokens.mockResolvedValue({
      accessToken: "old",
      refreshToken: "dead-refresh",
      expiresAt: pastDate(),
      scopes: null,
    });
    mockRefreshAccessToken.mockRejectedValue(
      new Error(
        'Token refresh failed (400): {"message":"Bad Request","errors":[{"resource":"RefreshToken","field":"refresh_token","code":"invalid"}]}',
      ),
    );
    mockDeleteTokens.mockResolvedValue(undefined);

    await expect(
      resolveOAuthTokens({
        db: fakeDb,
        providerId: "strava",
        providerName: "Strava",
        getOAuthConfig: () => fakeConfig,
      }),
    ).rejects.toThrow("Strava refresh token was revoked or expired.");

    expect(mockDeleteTokens).toHaveBeenCalledWith(fakeDb, "strava");
    expect(mockSaveTokens).not.toHaveBeenCalled();
  });

  it("re-throws non-revocation refresh errors", async () => {
    mockLoadTokens.mockResolvedValue({
      accessToken: "old",
      refreshToken: "refresh",
      expiresAt: pastDate(),
      scopes: null,
    });
    const networkError = new Error("fetch failed");
    mockRefreshAccessToken.mockRejectedValue(networkError);

    await expect(
      resolveOAuthTokens({
        db: fakeDb,
        providerId: "strava",
        providerName: "Strava",
        getOAuthConfig: () => fakeConfig,
      }),
    ).rejects.toThrow("fetch failed");

    expect(mockDeleteTokens).not.toHaveBeenCalled();
  });

  it("passes custom fetchFn to refreshAccessToken", async () => {
    const customFetch: typeof globalThis.fetch = vi.fn();
    mockLoadTokens.mockResolvedValue({
      accessToken: "old",
      refreshToken: "refresh",
      expiresAt: pastDate(),
      scopes: null,
    });
    mockRefreshAccessToken.mockResolvedValue({
      accessToken: "new",
      refreshToken: "new-refresh",
      expiresAt: futureDate(),
      scopes: null,
    });
    mockSaveTokens.mockResolvedValue(undefined);

    await resolveOAuthTokens({
      db: fakeDb,
      providerId: "komoot",
      providerName: "Komoot",
      getOAuthConfig: () => fakeConfig,
      fetchFn: customFetch,
    });

    expect(mockRefreshAccessToken).toHaveBeenCalledWith(
      { ...fakeConfig, providerId: "komoot" },
      "refresh",
      customFetch,
    );
  });
});
