import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hashMcpToken } from "../mcp/token-repository.ts";
import { mcpRouter } from "./mcp.ts";
import { createTestCallerFactory } from "./test-helpers.ts";

const createCaller = createTestCallerFactory(mcpRouter);
const mockExecute = vi.fn();

function createContext(userId: string | null) {
  return {
    db: { execute: mockExecute },
    userId,
    timezone: "UTC",
  };
}

describe("mcpRouter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecute.mockResolvedValue([]);
  });

  it("rejects unauthenticated token creation", async () => {
    const caller = createCaller(createContext(null));

    await expect(
      caller.createToken({
        name: "Codex",
        scopes: ["health:read"],
        expiresAt: null,
      }),
    ).rejects.toThrow(TRPCError);
  });

  it("creates a personal token with only the FIT upload permission", async () => {
    mockExecute.mockResolvedValueOnce([
      {
        id: "token-id",
        name: "FIT upload",
        scopes: ["activity:write"],
        created_at: "2026-05-20T12:00:00.000Z",
        last_used_at: null,
        expires_at: null,
        revoked_at: null,
      },
    ]);
    const caller = createCaller(createContext("user-id"));
    const result = await caller.createToken({
      name: "FIT upload",
      scopes: ["activity:write"],
      expiresAt: null,
    });
    expect(result.token).toMatch(/^dofek_mcp_/);
    expect(result.metadata.scopes).toEqual(["activity:write"]);
  });

  it("rejects FIT upload permission for OAuth connected apps", async () => {
    const caller = createCaller(createContext("user-id"));
    await expect(
      caller.updateConnectedAppScopes({
        oauthClientId: "oauth-client",
        oauthResource: "https://dofek.fit/api/mcp",
        scopes: ["activity:write"],
      }),
    ).rejects.toThrow(TRPCError);
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it("creates a token and returns the raw token once", async () => {
    mockExecute.mockResolvedValueOnce([
      {
        id: "token-id",
        name: "Codex",
        scopes: ["health:read"],
        created_at: "2026-05-20T12:00:00.000Z",
        last_used_at: null,
        expires_at: null,
        revoked_at: null,
      },
    ]);
    const caller = createCaller(createContext("user-id"));

    const result = await caller.createToken({
      name: "Codex",
      scopes: ["health:read"],
      expiresAt: null,
    });

    expect(result.token).toMatch(/^dofek_mcp_/);
    expect(result.metadata).toEqual({
      id: "token-id",
      name: "Codex",
      scopes: ["health:read"],
      createdAt: "2026-05-20T12:00:00.000Z",
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
    });
    const queryPayload = JSON.stringify(mockExecute.mock.calls[0]?.[0]);
    expect(queryPayload).toContain("user-id");
    expect(queryPayload).toContain("Codex");
    expect(queryPayload).toContain("health:read");
  });

  it("creates a token with explicitly requested nutrition write access", async () => {
    mockExecute.mockResolvedValueOnce([
      {
        id: "token-id",
        name: "Food writer",
        scopes: ["nutrition:read", "nutrition:write"],
        created_at: "2026-05-20T12:00:00.000Z",
        last_used_at: null,
        expires_at: null,
        revoked_at: null,
      },
    ]);
    const caller = createCaller(createContext("user-id"));

    const result = await caller.createToken({
      name: "Food writer",
      scopes: ["nutrition:read", "nutrition:write"],
      expiresAt: null,
    });

    expect(result.metadata.scopes).toEqual(["nutrition:read", "nutrition:write"]);
    expect(JSON.stringify(mockExecute.mock.calls[0]?.[0])).toContain("nutrition:write");
  });

  it("creates expiring tokens with the requested expiration timestamp", async () => {
    mockExecute.mockResolvedValueOnce([
      {
        id: "token-id",
        name: "Codex",
        scopes: ["health:read"],
        created_at: "2026-05-20T12:00:00.000Z",
        last_used_at: null,
        expires_at: "2026-06-01T00:00:00.000Z",
        revoked_at: null,
      },
    ]);
    const caller = createCaller(createContext("user-id"));

    const result = await caller.createToken({
      name: "Codex",
      scopes: ["health:read"],
      expiresAt: "2026-06-01T00:00:00.000Z",
    });

    const queryPayload = JSON.stringify(mockExecute.mock.calls[0]?.[0]);
    expect(queryPayload).toContain("2026-06-01T00:00:00.000Z");
    expect(result.metadata.expiresAt).toBe("2026-06-01T00:00:00.000Z");
  });

  it("lists token metadata without raw tokens or hashes", async () => {
    mockExecute.mockResolvedValueOnce([
      {
        id: "token-id",
        name: "Codex",
        scopes: ["health:read", "activity:read"],
        created_at: "2026-05-20T12:00:00.000Z",
        last_used_at: "2026-05-20T12:30:00.000Z",
        expires_at: null,
        revoked_at: null,
      },
    ]);
    const caller = createCaller(createContext("user-id"));

    const result = await caller.listPersonalTokens();

    expect(result).toEqual([
      {
        id: "token-id",
        name: "Codex",
        scopes: ["health:read", "activity:read"],
        createdAt: "2026-05-20T12:00:00.000Z",
        lastUsedAt: "2026-05-20T12:30:00.000Z",
        expiresAt: null,
        revokedAt: null,
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("dofek_mcp_");
    expect(JSON.stringify(result)).not.toContain(hashMcpToken("dofek_mcp_example"));
  });

  it("lists personal tokens separately from connected apps", async () => {
    mockExecute.mockResolvedValueOnce([
      {
        id: "personal-token-id",
        name: "Codex",
        scopes: ["health:read"],
        created_at: "2026-05-20T12:00:00.000Z",
        last_used_at: null,
        expires_at: null,
        revoked_at: null,
        oauth_client_id: null,
      },
    ]);
    const caller = createCaller(createContext("user-id"));

    const result = await caller.listPersonalTokens();

    expect(result).toEqual([
      {
        id: "personal-token-id",
        name: "Codex",
        scopes: ["health:read"],
        createdAt: "2026-05-20T12:00:00.000Z",
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
      },
    ]);
    expect(mockExecute).toHaveBeenCalledTimes(1);
  });

  it("returns connected apps with a next cursor", async () => {
    mockExecute.mockResolvedValueOnce(
      Array.from({ length: 21 }, (_, index) => ({
        oauth_client_id: `oauth-client-${index}`,
        oauth_resource: "https://dofek.example/api/mcp",
        name: `OAuth app ${index}`,
        scopes: ["health:read"],
        connected_at: "2026-05-20T12:00:00.000Z",
        last_used_at: null,
        is_active: true,
      })),
    );
    const caller = createCaller(createContext("user-id"));

    const result = await caller.listConnectedApps({});

    expect(result.items).toHaveLength(20);
    expect(result.nextCursor).toBe(
      Buffer.from(
        JSON.stringify({
          oauthClientId: "oauth-client-19",
          oauthResource: "https://dofek.example/api/mcp",
        }),
      ).toString("base64url"),
    );
  });

  it("revokes a whole connected app by client and resource", async () => {
    mockExecute.mockResolvedValueOnce([{ found: true }]);
    const caller = createCaller(createContext("user-id"));

    await expect(
      caller.revokeConnectedApp({
        oauthClientId: "claude-client",
        oauthResource: "https://dofek.example/api/mcp",
      }),
    ).resolves.toEqual({ success: true });
  });

  it("updates scopes for a whole connected app by client and resource", async () => {
    mockExecute.mockResolvedValueOnce([{ found: true }]);
    const caller = createCaller(createContext("user-id"));

    await expect(
      caller.updateConnectedAppScopes({
        oauthClientId: "claude-client",
        oauthResource: "https://dofek.example/api/mcp",
        scopes: ["health:read", "activity:read"],
      }),
    ).resolves.toEqual({ success: true });
  });

  it("rejects updating scopes for a connected app that does not exist", async () => {
    mockExecute.mockResolvedValueOnce([{ found: false }]);
    const caller = createCaller(createContext("user-id"));

    await expect(
      caller.updateConnectedAppScopes({
        oauthClientId: "missing-client",
        oauthResource: "https://dofek.example/api/mcp",
        scopes: ["health:read"],
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Connected app not found.",
    });
  });

  it("rejects revoking a connected app that does not exist", async () => {
    mockExecute.mockResolvedValueOnce([{ found: false }]);
    const caller = createCaller(createContext("user-id"));

    await expect(
      caller.revokeConnectedApp({
        oauthClientId: "missing-client",
        oauthResource: "https://dofek.example/api/mcp",
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Connected app not found.",
    });
  });

  it.each(["health:read", "activity:write"])(
    "revokes a user-owned token with %s",
    async (scope) => {
      mockExecute.mockResolvedValueOnce([
        {
          id: "token-id",
          name: "Codex",
          scopes: [scope],
          created_at: "2026-05-20T12:00:00.000Z",
          last_used_at: null,
          expires_at: null,
          revoked_at: "2026-05-20T13:00:00.000Z",
        },
      ]);
      const caller = createCaller(createContext("user-id"));

      const result = await caller.revokeToken({ tokenId: "00000000-0000-0000-0000-000000000001" });

      expect(result?.revokedAt).toBe("2026-05-20T13:00:00.000Z");
    },
  );

  it("rejects revoking a token that does not belong to the user", async () => {
    const caller = createCaller(createContext("user-id"));

    await expect(
      caller.revokeToken({ tokenId: "00000000-0000-0000-0000-000000000001" }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "MCP token not found.",
    });
  });

  it("updates scopes for a user-owned token", async () => {
    mockExecute.mockResolvedValueOnce([
      {
        id: "token-id",
        name: "Codex",
        scopes: ["health:read", "activity:read"],
        created_at: "2026-05-20T12:00:00.000Z",
        last_used_at: null,
        expires_at: null,
        revoked_at: null,
      },
    ]);
    const caller = createCaller(createContext("user-id"));

    const result = await caller.updateScopes({
      tokenId: "00000000-0000-0000-0000-000000000001",
      scopes: ["health:read", "activity:read"],
    });

    expect(result.scopes).toEqual(["health:read", "activity:read"]);
  });

  it("rejects updating a token that does not belong to the user", async () => {
    const caller = createCaller(createContext("user-id"));

    await expect(
      caller.updateScopes({
        tokenId: "00000000-0000-0000-0000-000000000001",
        scopes: ["health:read"],
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "MCP token not found.",
    });
  });
});
