/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpTokensPanel } from "./McpTokensPanel.tsx";

type MockMcpToken = {
  id: string;
  name: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
};

type MockConnectedApp = {
  oauthClientId: string;
  oauthResource: string;
  name: string;
  scopes: string[];
  connectedAt: string;
  lastUsedAt: string | null;
  isActive: boolean;
};

const listTokensQuery: {
  data: MockMcpToken[];
  error: Error | null;
  isLoading: boolean;
  refetch: ReturnType<typeof vi.fn>;
} = {
  data: [],
  error: null,
  isLoading: false,
  refetch: vi.fn(),
};
const connectedAppsQuery: {
  data: { items: MockConnectedApp[]; nextCursor: string | null };
  error: Error | null;
  isLoading: boolean;
} = {
  data: { items: [], nextCursor: null },
  error: null,
  isLoading: false,
};
const listConnectedAppsUseQuery = vi.hoisted(() => vi.fn());
const createTokenMutateAsync = vi.fn();
const revokeTokenMutateAsync = vi.fn();
const revokeConnectedAppMutateAsync = vi.fn();
const updateConnectedAppScopesMutateAsync = vi.fn();
const updateScopesMutateAsync = vi.fn();
const invalidateMcp = vi.fn();
let createTokenMutationPending = false;
let revokeTokenMutationPending = false;

vi.mock("../lib/telemetry.ts", () => ({
  captureException: vi.fn(),
}));

vi.mock("../lib/trpc.ts", () => ({
  trpc: {
    useUtils: () => ({
      mcp: {
        listTokens: {
          invalidate: invalidateMcp,
        },
        listPersonalTokens: {
          invalidate: invalidateMcp,
        },
        listConnectedApps: {
          invalidate: invalidateMcp,
        },
      },
    }),
    mcp: {
      listTokens: { useQuery: () => listTokensQuery },
      listPersonalTokens: { useQuery: () => listTokensQuery },
      listConnectedApps: { useQuery: listConnectedAppsUseQuery },
      createToken: {
        useMutation: () => ({
          mutateAsync: createTokenMutateAsync,
          error: null,
          isPending: createTokenMutationPending,
        }),
      },
      revokeToken: {
        useMutation: () => ({
          mutateAsync: revokeTokenMutateAsync,
          error: null,
          isPending: revokeTokenMutationPending,
        }),
      },
      revokeConnectedApp: {
        useMutation: () => ({
          mutateAsync: revokeConnectedAppMutateAsync,
          error: null,
          isPending: revokeTokenMutationPending,
        }),
      },
      updateConnectedAppScopes: {
        useMutation: () => ({
          mutateAsync: updateConnectedAppScopesMutateAsync,
          error: null,
          isPending: false,
        }),
      },
      updateScopes: {
        useMutation: () => ({
          mutateAsync: updateScopesMutateAsync,
          error: null,
          isPending: false,
        }),
      },
    },
  },
}));

describe("McpTokensPanel", () => {
  beforeEach(() => {
    listTokensQuery.data = [];
    listTokensQuery.error = null;
    listTokensQuery.isLoading = false;
    listTokensQuery.refetch.mockReset();
    connectedAppsQuery.data = { items: [], nextCursor: null };
    connectedAppsQuery.error = null;
    connectedAppsQuery.isLoading = false;
    listConnectedAppsUseQuery
      .mockReset()
      .mockImplementation((_input: { cursor?: string }) => connectedAppsQuery);
    createTokenMutateAsync.mockReset();
    revokeTokenMutateAsync.mockReset();
    revokeConnectedAppMutateAsync.mockReset();
    updateConnectedAppScopesMutateAsync.mockReset();
    updateScopesMutateAsync.mockReset();
    invalidateMcp.mockReset();
    createTokenMutationPending = false;
    revokeTokenMutationPending = false;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows an empty state when no MCP tokens exist", () => {
    render(<McpTokensPanel />);

    expect(screen.getByText("No personal tokens yet.")).toBeTruthy();
  });

  it("explains that a blank expiry keeps a personal token from expiring", () => {
    render(<McpTokensPanel />);

    expect(screen.getByText("Leave blank for no expiration.")).toBeTruthy();
  });

  it("shows query loading and error states", () => {
    listTokensQuery.isLoading = true;
    const { rerender } = render(<McpTokensPanel />);

    expect(screen.getByText("Loading MCP tokens...")).toBeTruthy();

    listTokensQuery.isLoading = false;
    listTokensQuery.error = new Error("MCP token service is unavailable");
    rerender(<McpTokensPanel />);

    expect(screen.getByText("MCP token service is unavailable")).toBeTruthy();
  });

  it("renders without a browser window", () => {
    vi.stubGlobal("window", undefined);

    const html = renderToString(<McpTokensPanel />);

    expect(html).not.toContain("Connect an AI client");
    expect(html).not.toContain("Connect with a manual token");
  });

  it("keeps remote client setup and manual tokens off insecure origins", () => {
    vi.stubGlobal("window", {
      location: { origin: "http://dofek.example", protocol: "http:" },
    });

    render(<McpTokensPanel />);

    expect(screen.queryByText("Connect an AI client")).toBeNull();
    expect(screen.queryByText("Connect with a manual token")).toBeNull();
  });

  it("shows manual token configuration for an HTTPS origin", async () => {
    vi.stubGlobal("window", {
      location: { origin: "https://dofek.example", protocol: "https:" },
    });

    render(<McpTokensPanel />);

    expect(await screen.findByText("Connect an AI client")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Connect Claude" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy for ChatGPT" })).toBeTruthy();
    expect(await screen.findByText("Connect with a manual token")).toBeTruthy();
    expect(screen.getByText(/"url": "https:\/\/dofek\.example\/api\/mcp"/)).toBeTruthy();
  });

  it("creates a token and shows the raw value once", async () => {
    createTokenMutateAsync.mockResolvedValueOnce({
      token: "dofek_mcp_created",
      metadata: {
        id: "token-id",
        name: "Codex",
        scopes: ["health:read"],
        createdAt: "2026-05-20T12:00:00Z",
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
      },
    });

    render(<McpTokensPanel />);

    fireEvent.change(screen.getByLabelText("Token name"), { target: { value: "Codex" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Token" }));

    await waitFor(() => {
      expect(createTokenMutateAsync).toHaveBeenCalledWith({
        name: "Codex",
        scopes: [
          "health:read",
          "activity:read",
          "nutrition:read",
          "nutrition:write",
          "providers:read",
          "sync:write",
        ],
        expiresAt: null,
      });
    });
    expect(await screen.findByDisplayValue("dofek_mcp_created")).toBeTruthy();
    expect(screen.getByText("Save this token now. It will not be shown again.")).toBeTruthy();
    expect(invalidateMcp).toHaveBeenCalled();
  });

  it("allows an explicitly opted-in upload-only token", async () => {
    createTokenMutateAsync.mockResolvedValueOnce({ token: "dofek_mcp_upload" });
    render(<McpTokensPanel />);
    expect(screen.getByLabelText("Upload FIT activities")).toHaveProperty("checked", false);
    for (const label of [
      "Modify food records",
      "Nutrition summaries",
      "Health summaries",
      "Activity history",
      "Provider status",
      "Start sync jobs",
    ])
      fireEvent.click(screen.getByLabelText(label));
    fireEvent.click(screen.getByLabelText("Upload FIT activities"));
    fireEvent.click(screen.getByRole("button", { name: "Create Token" }));
    await waitFor(() =>
      expect(createTokenMutateAsync).toHaveBeenCalledWith({
        name: "Codex",
        scopes: ["activity:write"],
        expiresAt: null,
      }),
    );
  });

  it("selects nutrition write access by default", () => {
    render(<McpTokensPanel />);

    expect(screen.getByLabelText("Modify food records")).toHaveProperty("checked", true);
  });

  it("keeps nutrition read access selected when nutrition write access is selected", () => {
    render(<McpTokensPanel />);

    fireEvent.click(screen.getByLabelText("Modify food records"));
    fireEvent.click(screen.getByLabelText("Nutrition summaries"));
    fireEvent.click(screen.getByLabelText("Modify food records"));

    expect(screen.getByLabelText("Nutrition summaries")).toHaveProperty("checked", true);
    expect(screen.getByLabelText("Modify food records")).toHaveProperty("checked", true);

    fireEvent.click(screen.getByLabelText("Nutrition summaries"));

    expect(screen.getByLabelText("Nutrition summaries")).toHaveProperty("checked", true);
  });

  it("lets users deselect nutrition write access from the default permissions", async () => {
    createTokenMutateAsync.mockResolvedValueOnce({
      token: "dofek_mcp_food_writer",
      metadata: {},
    });
    render(<McpTokensPanel />);

    fireEvent.click(screen.getByLabelText("Modify food records"));
    fireEvent.click(screen.getByRole("button", { name: "Create Token" }));

    await waitFor(() => {
      expect(createTokenMutateAsync).toHaveBeenCalledWith({
        name: "Codex",
        scopes: ["health:read", "activity:read", "nutrition:read", "providers:read", "sync:write"],
        expiresAt: null,
      });
    });
  });

  it("requires at least one scope before creating a token", () => {
    render(<McpTokensPanel />);

    for (const label of [
      "Modify food records",
      "Health summaries",
      "Activity history",
      "Nutrition summaries",
      "Provider status",
      "Start sync jobs",
    ]) {
      fireEvent.click(screen.getByLabelText(label));
    }

    expect(screen.getByRole("button", { name: "Create Token" }).getAttribute("disabled")).not.toBe(
      null,
    );

    fireEvent.click(screen.getByLabelText("Health summaries"));

    expect(screen.getByRole("button", { name: "Create Token" }).getAttribute("disabled")).toBe(
      null,
    );
  });

  it("shows the create-token error returned by the server", async () => {
    createTokenMutateAsync.mockRejectedValueOnce(new Error("Token name is already in use"));

    render(<McpTokensPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Create Token" }));

    expect(await screen.findByText("Token name is already in use")).toBeTruthy();
  });

  it("uses a generic create-token error for unexpected failures", async () => {
    createTokenMutateAsync.mockRejectedValueOnce("unexpected failure");

    render(<McpTokensPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Create Token" }));

    expect(await screen.findByText("Failed to create MCP token.")).toBeTruthy();
  });

  it("creates an expiring token", async () => {
    createTokenMutateAsync.mockResolvedValueOnce({
      token: "dofek_mcp_expiring",
      metadata: {},
    });

    render(<McpTokensPanel />);

    fireEvent.change(screen.getByLabelText("Expires"), { target: { value: "2026-06-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Token" }));

    await waitFor(() => {
      expect(createTokenMutateAsync).toHaveBeenCalledWith({
        name: "Codex",
        scopes: [
          "health:read",
          "activity:read",
          "nutrition:read",
          "nutrition:write",
          "providers:read",
          "sync:write",
        ],
        expiresAt: "2026-06-01T23:59:59.999Z",
      });
    });
  });

  it("copies a newly-created token", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    createTokenMutateAsync.mockResolvedValueOnce({
      token: "dofek_mcp_copyable",
      metadata: {},
    });

    render(<McpTokensPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Create Token" }));
    await screen.findByDisplayValue("dofek_mcp_copyable");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("dofek_mcp_copyable");
    });
    expect(screen.getByText("Copied")).toBeTruthy();
  });

  it("explains how to copy a token when clipboard access fails", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error("Clipboard unavailable")) },
    });
    createTokenMutateAsync.mockResolvedValueOnce({
      token: "dofek_mcp_not_copyable",
      metadata: {},
    });

    render(<McpTokensPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Create Token" }));
    await screen.findByDisplayValue("dofek_mcp_not_copyable");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    expect(
      await screen.findByText("Copy failed. Select the token and copy it manually."),
    ).toBeTruthy();
  });

  it.each(["health:read", "activity:write"])("revokes an active token with %s", async (scope) => {
    listTokensQuery.data = [
      {
        id: "00000000-0000-0000-0000-000000000001",
        name: "Codex",
        scopes: [scope],
        createdAt: "2026-05-20T12:00:00Z",
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
      },
    ];
    revokeTokenMutateAsync.mockResolvedValueOnce({
      id: "00000000-0000-0000-0000-000000000001",
      name: "Codex",
      scopes: [scope],
      createdAt: "2026-05-20T12:00:00Z",
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: "2026-05-20T12:30:00Z",
    });

    render(<McpTokensPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Revoke Codex" }));

    await waitFor(() => {
      expect(revokeTokenMutateAsync).toHaveBeenCalledWith({
        tokenId: "00000000-0000-0000-0000-000000000001",
      });
    });
    expect(invalidateMcp).toHaveBeenCalled();
  });

  it("shows a revoke error returned by the server", async () => {
    listTokensQuery.data = [
      {
        id: "00000000-0000-0000-0000-000000000001",
        name: "Codex",
        scopes: ["health:read"],
        createdAt: "2026-05-20T12:00:00Z",
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
      },
    ];
    revokeTokenMutateAsync.mockRejectedValueOnce(new Error("Token has already been revoked"));

    render(<McpTokensPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Revoke Codex" }));

    expect(await screen.findByText("Token has already been revoked")).toBeTruthy();
  });

  it("edits scopes for an active token", async () => {
    listTokensQuery.data = [
      {
        id: "00000000-0000-0000-0000-000000000001",
        name: "Codex",
        scopes: ["health:read"],
        createdAt: "2026-05-20T12:00:00Z",
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
      },
    ];
    updateScopesMutateAsync.mockResolvedValueOnce({
      id: "00000000-0000-0000-0000-000000000001",
      name: "Codex",
      scopes: ["health:read", "activity:read"],
      createdAt: "2026-05-20T12:00:00Z",
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
    });

    render(<McpTokensPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Edit scopes for Codex" }));
    const activityScopes = screen.getAllByLabelText("Activity history");
    const editableActivityScope = activityScopes[activityScopes.length - 1];
    if (!editableActivityScope) throw new Error("Expected editable activity scope");
    fireEvent.click(editableActivityScope);
    fireEvent.click(screen.getByRole("button", { name: "Save scopes for Codex" }));

    await waitFor(() => {
      expect(updateScopesMutateAsync).toHaveBeenCalledWith({
        tokenId: "00000000-0000-0000-0000-000000000001",
        scopes: ["health:read", "activity:read"],
      });
    });
    expect(invalidateMcp).toHaveBeenCalled();
  });

  it("shows revoked tokens without active-token actions", () => {
    listTokensQuery.data = [
      {
        id: "00000000-0000-0000-0000-000000000001",
        name: "Retired Codex",
        scopes: ["health:read"],
        createdAt: "2026-05-20T12:00:00Z",
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: "2026-05-21T12:00:00Z",
      },
    ];

    render(<McpTokensPanel />);

    expect(screen.getByText("Revoked")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Rotate Retired Codex" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Revoke Retired Codex" })).toBeNull();
  });

  it("preserves the nutrition read dependency when editing legacy scopes", async () => {
    listTokensQuery.data = [
      {
        id: "00000000-0000-0000-0000-000000000001",
        name: "Legacy Food Writer",
        scopes: ["nutrition:write"],
        createdAt: "2026-05-20T12:00:00Z",
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
      },
    ];
    updateScopesMutateAsync.mockResolvedValueOnce({
      id: "00000000-0000-0000-0000-000000000001",
      name: "Legacy Food Writer",
      scopes: ["nutrition:read", "nutrition:write"],
      createdAt: "2026-05-20T12:00:00Z",
      lastUsedAt: null,
      expiresAt: null,
      revokedAt: null,
    });

    render(<McpTokensPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Edit scopes for Legacy Food Writer" }));
    fireEvent.click(screen.getByRole("button", { name: "Save scopes for Legacy Food Writer" }));

    await waitFor(() => {
      expect(updateScopesMutateAsync).toHaveBeenCalledWith({
        tokenId: "00000000-0000-0000-0000-000000000001",
        scopes: ["nutrition:read", "nutrition:write"],
      });
    });
  });

  it("shows expired tokens without active-token actions", () => {
    listTokensQuery.data = [
      {
        id: "00000000-0000-0000-0000-000000000001",
        name: "Expired Codex",
        scopes: ["health:read"],
        createdAt: "2026-05-20T12:00:00Z",
        lastUsedAt: null,
        expiresAt: "2020-01-01T00:00:00Z",
        revokedAt: null,
      },
    ];

    render(<McpTokensPanel />);

    expect(screen.getByText("Expired")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit scopes for Expired Codex" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Rotate Expired Codex" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Revoke Expired Codex" })).toBeNull();
  });

  it("separates OAuth connections from personal tokens", () => {
    listTokensQuery.data = [
      {
        id: "00000000-0000-0000-0000-000000000002",
        name: "Personal Codex",
        scopes: ["health:read"],
        createdAt: "2026-05-20T12:00:00Z",
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
      },
    ];
    connectedAppsQuery.data = {
      items: [
        {
          name: "Run logger",
          scopes: ["activity:write"],
          connectedAt: "2026-05-20T12:00:00Z",
          lastUsedAt: null,
          oauthClientId: "ext_app",
          oauthResource: "https://dofek.example/api/v1",
          isActive: true,
        },
        {
          name: "Claude OAuth",
          scopes: ["health:read"],
          connectedAt: "2026-05-20T12:00:00Z",
          lastUsedAt: "2026-05-20T12:00:00Z",
          oauthClientId: "https://claude.ai/oauth/client-metadata.json",
          oauthResource: "https://dofek.example/api/mcp",
          isActive: true,
        },
      ],
      nextCursor: null,
    };

    render(<McpTokensPanel />);

    expect(screen.getByRole("heading", { name: "Connected apps" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Personal tokens" })).toBeTruthy();
    expect(screen.queryByText(/Access expires/)).toBeNull();
    expect(screen.getByRole("button", { name: "Disconnect Claude OAuth" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect Run logger" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit scopes for Run logger" })).toBeNull();
    expect(screen.getByText("Upload activities")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit scopes for Claude OAuth" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Rotate Claude OAuth" })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit scopes for Personal Codex" })).toBeTruthy();
  });

  it("edits scopes for an active OAuth connected app", async () => {
    connectedAppsQuery.data = {
      items: [
        {
          name: "Claude OAuth",
          scopes: ["health:read"],
          connectedAt: "2026-05-20T12:00:00Z",
          lastUsedAt: null,
          oauthClientId: "https://claude.ai/oauth/client-metadata.json",
          oauthResource: "https://dofek.example/api/mcp",
          isActive: true,
        },
      ],
      nextCursor: null,
    };
    updateConnectedAppScopesMutateAsync.mockResolvedValueOnce({ success: true });

    render(<McpTokensPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Edit scopes for Claude OAuth" }));
    const activityScopes = screen.getAllByLabelText("Activity history");
    const editableActivityScope = activityScopes[0];
    if (!editableActivityScope) throw new Error("Expected editable activity scope");
    fireEvent.click(editableActivityScope);
    fireEvent.click(screen.getByRole("button", { name: "Save scopes for Claude OAuth" }));

    await waitFor(() => {
      expect(updateConnectedAppScopesMutateAsync).toHaveBeenCalledWith({
        oauthClientId: "https://claude.ai/oauth/client-metadata.json",
        oauthResource: "https://dofek.example/api/mcp",
        scopes: ["health:read", "activity:read"],
      });
    });
    expect(invalidateMcp).toHaveBeenCalled();
  });

  it("revokes OAuth access for the selected connected app", async () => {
    connectedAppsQuery.data = {
      items: [
        {
          name: "Claude OAuth",
          scopes: ["health:read"],
          connectedAt: "2026-05-20T12:00:00Z",
          lastUsedAt: null,
          oauthClientId: "https://claude.ai/oauth/client-metadata.json",
          oauthResource: "https://dofek.example/api/mcp",
          isActive: true,
        },
      ],
      nextCursor: null,
    };
    revokeConnectedAppMutateAsync.mockResolvedValueOnce({ success: true });

    render(<McpTokensPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Disconnect Claude OAuth" }));

    await waitFor(() => {
      expect(revokeConnectedAppMutateAsync).toHaveBeenCalledWith({
        oauthClientId: "https://claude.ai/oauth/client-metadata.json",
        oauthResource: "https://dofek.example/api/mcp",
      });
    });
  });

  it("paginates connected apps with next and previous controls", () => {
    const firstPageTokens = Array.from({ length: 20 }, (_, index) => ({
      name: `OAuth app ${index}`,
      scopes: ["health:read"],
      connectedAt: "2026-05-20T12:00:00Z",
      lastUsedAt: null,
      oauthClientId: `oauth-client-${index}`,
      oauthResource: "https://dofek.example/api/mcp",
      isActive: true,
    }));
    const secondPageTokens = [
      {
        name: "OAuth app last",
        scopes: ["health:read"],
        connectedAt: "2026-05-19T12:00:00Z",
        lastUsedAt: null,
        oauthClientId: "oauth-client-last",
        oauthResource: "https://dofek.example/api/mcp",
        isActive: true,
      },
    ];
    listConnectedAppsUseQuery.mockImplementation(({ cursor }) => ({
      data: cursor
        ? { items: secondPageTokens, nextCursor: null }
        : { items: firstPageTokens, nextCursor: "oauth-client-19" },
      error: null,
      isLoading: false,
    }));

    render(<McpTokensPanel />);

    expect(screen.getByRole("button", { name: "Next connected apps page" })).toBeTruthy();
    expect(screen.getByText("OAuth app 0")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next connected apps page" }));

    expect(screen.getByText("OAuth app last")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Previous connected apps page" })).toBeTruthy();
    expect(listConnectedAppsUseQuery).toHaveBeenLastCalledWith({ cursor: "oauth-client-19" });

    fireEvent.click(screen.getByRole("button", { name: "Previous connected apps page" }));
    expect(screen.getByText("OAuth app 0")).toBeTruthy();
    expect(listConnectedAppsUseQuery).toHaveBeenLastCalledWith({ cursor: undefined });
  });

  it("rotates an active token with the same settings", async () => {
    listTokensQuery.data = [
      {
        id: "00000000-0000-0000-0000-000000000001",
        name: "Codex",
        scopes: ["health:read", "providers:read"],
        createdAt: "2026-05-20T12:00:00Z",
        lastUsedAt: null,
        expiresAt: "2027-06-01T00:00:00Z",
        revokedAt: null,
      },
    ];
    createTokenMutateAsync.mockResolvedValueOnce({
      token: "dofek_mcp_rotated",
      metadata: {
        id: "00000000-0000-0000-0000-000000000002",
        name: "Codex",
        scopes: ["health:read", "providers:read"],
        createdAt: "2026-05-21T12:00:00Z",
        lastUsedAt: null,
        expiresAt: "2027-06-01T00:00:00Z",
        revokedAt: null,
      },
    });
    revokeTokenMutateAsync.mockResolvedValueOnce({
      id: "00000000-0000-0000-0000-000000000001",
      name: "Codex",
      scopes: ["health:read", "providers:read"],
      createdAt: "2026-05-20T12:00:00Z",
      lastUsedAt: null,
      expiresAt: "2027-06-01T00:00:00Z",
      revokedAt: "2026-05-21T12:01:00Z",
    });

    render(<McpTokensPanel />);

    fireEvent.click(screen.getByLabelText("Modify food records"));
    fireEvent.click(screen.getByRole("button", { name: "Rotate Codex" }));

    await waitFor(() => {
      expect(createTokenMutateAsync).toHaveBeenCalledWith({
        name: "Codex",
        scopes: ["health:read", "providers:read"],
        expiresAt: "2027-06-01T00:00:00.000Z",
      });
      expect(revokeTokenMutateAsync).toHaveBeenCalledWith({
        tokenId: "00000000-0000-0000-0000-000000000001",
      });
    });
    expect(await screen.findByDisplayValue("dofek_mcp_rotated")).toBeTruthy();
    expect(invalidateMcp).toHaveBeenCalled();
  });

  it("reports partial rotation failure and refreshes tokens", async () => {
    listTokensQuery.data = [
      {
        id: "00000000-0000-0000-0000-000000000001",
        name: "Codex",
        scopes: ["health:read", "providers:read"],
        createdAt: "2026-05-20T12:00:00Z",
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
      },
    ];
    createTokenMutateAsync.mockResolvedValueOnce({
      token: "dofek_mcp_created_before_revoke_failed",
      metadata: {
        id: "00000000-0000-0000-0000-000000000002",
        name: "Codex",
        scopes: ["health:read", "providers:read"],
        createdAt: "2026-05-21T12:00:00Z",
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
      },
    });
    revokeTokenMutateAsync.mockRejectedValueOnce(new Error("Revoke failed"));

    render(<McpTokensPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Rotate Codex" }));

    await waitFor(() => {
      expect(revokeTokenMutateAsync).toHaveBeenCalledWith({
        tokenId: "00000000-0000-0000-0000-000000000001",
      });
    });
    expect(await screen.findByDisplayValue("dofek_mcp_created_before_revoke_failed")).toBeTruthy();
    expect(
      screen.getByText(
        "New token created, but failed to revoke the old token. Revoke the old token manually.",
      ),
    ).toBeTruthy();
    expect(invalidateMcp).toHaveBeenCalled();
  });

  it("reports a rotation error when a replacement token cannot be created", async () => {
    listTokensQuery.data = [
      {
        id: "00000000-0000-0000-0000-000000000001",
        name: "Codex",
        scopes: ["health:read"],
        createdAt: "2026-05-20T12:00:00Z",
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
      },
    ];
    createTokenMutateAsync.mockRejectedValueOnce(new Error("Token limit reached"));

    render(<McpTokensPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Rotate Codex" }));

    expect(await screen.findByText("Token limit reached")).toBeTruthy();
    expect(revokeTokenMutateAsync).not.toHaveBeenCalled();
    expect(invalidateMcp).toHaveBeenCalled();
  });

  it("disables revoke while token creation is pending", () => {
    createTokenMutationPending = true;
    listTokensQuery.data = [
      {
        id: "00000000-0000-0000-0000-000000000001",
        name: "Codex",
        scopes: ["health:read"],
        createdAt: "2026-05-20T12:00:00Z",
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
      },
    ];

    render(<McpTokensPanel />);

    expect(screen.getByRole("button", { name: "Revoke Codex" }).getAttribute("disabled")).not.toBe(
      null,
    );
  });
});
