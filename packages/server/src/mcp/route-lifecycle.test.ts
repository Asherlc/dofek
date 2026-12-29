import { type Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { registerAuthorizedTool } from "./authorized-tool.ts";
import { createMcpRouter } from "./route.ts";

let transportErrorHandler: ((error: Error) => void) | undefined;
let transportSend: ((message: unknown, options?: unknown) => Promise<void>) | undefined;

const routeMocks = vi.hoisted(() => {
  const mocks = {
    captureException: vi.fn(),
    createDofekMcpServer: vi.fn(),
    getAccessWindowForUser: vi.fn(),
    handleRequest: vi.fn(),
    loggerError: vi.fn(),
    loggerInfo: vi.fn(),
    loggerWarn: vi.fn(),
    serverClose: vi.fn(),
    serverConnect: vi.fn(),
    transportClose: vi.fn(),
    transportConstructor: vi.fn(),
    verifyMcpAccessToken: vi.fn(),
  };
  return mocks;
});

const sentinelArgument = "sentinel-timing-argument";
const sentinelResult = "sentinel-timing-result";
const fullAccessWindow = { kind: "full", paid: true, reason: "paid_grant" } as const;
const personalTokenPrincipal = {
  kind: "personal_token",
  expiresAt: null,
  scopes: ["health:read"],
  tokenId: "token-id",
  userId: "user-id",
} as const;
const toolsCallParams = {
  name: "get_daily_health_summary",
  arguments: { secret: sentinelArgument },
};
const toolsCallBody = { jsonrpc: "2.0", id: 1, method: "tools/call", params: toolsCallParams };

interface MinimalResponse {
  status(code: number): {
    end(body?: string): void;
  };
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === "object" && value !== null;
}

function isMinimalResponse(value: unknown): value is MinimalResponse {
  return isRecord(value) && typeof value.status === "function";
}

function sendResponse(response: unknown, code: number, body?: string): void {
  if (!isMinimalResponse(response)) {
    throw new Error("Expected Express response");
  }
  response.status(code).end(body);
}

function destroyResponse(response: unknown): void {
  if (
    typeof response !== "object" ||
    response === null ||
    !("destroy" in response) ||
    typeof response.destroy !== "function"
  ) {
    throw new Error("Expected a destroyable HTTP response");
  }
  response.destroy();
}

vi.mock("@sentry/node", () => ({
  captureException: routeMocks.captureException,
}));

vi.mock("../logger.ts", () => ({
  logger: {
    error: routeMocks.loggerError,
    info: routeMocks.loggerInfo,
    warn: routeMocks.loggerWarn,
  },
}));

vi.mock("../billing/access-window-repository.ts", () => ({
  getAccessWindowForUser: routeMocks.getAccessWindowForUser,
}));

vi.mock("./access-token-verifier.ts", () => ({
  verifyMcpAccessToken: routeMocks.verifyMcpAccessToken,
}));

vi.mock("./tools.ts", () => ({
  createDofekMcpServer: routeMocks.createDofekMcpServer,
}));

vi.mock("@modelcontextprotocol/node", () => ({
  NodeStreamableHTTPServerTransport: class MockStreamableHttpServerTransport {
    constructor(options: unknown) {
      routeMocks.transportConstructor(options);
    }

    close(): Promise<void> {
      return routeMocks.transportClose();
    }

    handleRequest(request: unknown, response: unknown, body: unknown): Promise<void> {
      return routeMocks.handleRequest(request, response, body);
    }

    get send(): (message: unknown, options?: unknown) => Promise<void> {
      return () => Promise.resolve();
    }

    set send(handler: (message: unknown, options?: unknown) => Promise<void>) {
      transportSend = handler;
    }

    set onerror(handler: (error: Error) => void) {
      transportErrorHandler = handler;
    }
  },
}));

function getPort(server: Server): number {
  const address = server.address();
  if (address !== null && typeof address === "object") {
    return (address satisfies AddressInfo).port;
  }
  throw new Error("Server address is not an object");
}

async function request(
  body: unknown,
  authorization: string | null = "Bearer good-token",
): Promise<{ status: number; text: string }> {
  const app = express();
  app.use(
    "/api/mcp",
    createMcpRouter({
      provider: { AccessToken: { find: vi.fn() } },
      db: { execute: vi.fn(), select: vi.fn(), transaction: vi.fn() },
    }),
  );
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      fetch(`http://localhost:${getPort(server)}/api/mcp`, {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          ...(authorization !== null ? { Authorization: authorization } : {}),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      })
        .then(async (response) => {
          resolve({ status: response.status, text: await response.text() });
          server.close();
        })
        .catch((error: unknown) => {
          server.close();
          reject(error);
        });
    });
  });
}

function completedRequestPayload(outcome: string): Record<string, unknown> | undefined {
  const call = routeMocks.loggerInfo.mock.calls.find(
    ([event, payload]) =>
      event === "mcp.request" && isRecord(payload) && payload.outcome === outcome,
  );
  const payload = call?.[1];
  return isRecord(payload) ? payload : undefined;
}

function useMockClock(): { advance(ms: number): void } {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  return {
    advance(ms: number) {
      now += ms;
    },
  };
}

async function connectTimedToolClient(
  callback: (args: { secret: string }) => Promise<{ content: { text: string; type: "text" }[] }>,
): Promise<{ client: Client; server: McpServer }> {
  const server = new McpServer({ name: "timing-test", version: "1" });
  const client = new Client({ name: "timing-client", version: "1" });
  registerAuthorizedTool(
    server,
    ["health:read"],
    "get_daily_health_summary",
    { inputSchema: z.object({ secret: z.string() }) },
    callback,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  vi.spyOn(server, "connect").mockResolvedValue(undefined);
  vi.spyOn(server, "close").mockResolvedValue(undefined);
  routeMocks.createDofekMcpServer.mockReturnValue(server);
  return { client, server };
}

describe("createMcpRouter lifecycle handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    transportErrorHandler = undefined;
    transportSend = undefined;
    routeMocks.verifyMcpAccessToken.mockResolvedValue(personalTokenPrincipal);
    routeMocks.getAccessWindowForUser.mockResolvedValue(fullAccessWindow);
    routeMocks.serverConnect.mockResolvedValue(undefined);
    routeMocks.serverClose.mockResolvedValue(undefined);
    routeMocks.transportClose.mockResolvedValue(undefined);
    routeMocks.createDofekMcpServer.mockReturnValue({
      close: routeMocks.serverClose,
      connect: routeMocks.serverConnect,
    });
    routeMocks.handleRequest.mockImplementation((_request: unknown, response: unknown) => {
      sendResponse(response, 204);
      return Promise.resolve();
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise((resolve) => setImmediate(resolve));
  });

  it("creates stateless transports and closes transport resources after successful requests", async () => {
    const response = await request({ jsonrpc: "2.0", id: 1, method: "initialize" });
    await vi.waitFor(() => {
      expect(routeMocks.transportClose).toHaveBeenCalledTimes(1);
      expect(routeMocks.serverClose).toHaveBeenCalledTimes(1);
    });

    expect(response.status).toBe(204);
    expect(routeMocks.transportConstructor).toHaveBeenCalledWith({ sessionIdGenerator: undefined });
    expect(Object.keys(routeMocks.transportConstructor.mock.calls[0]?.[0] ?? {})).toEqual([
      "sessionIdGenerator",
    ]);
    expect(routeMocks.serverConnect).toHaveBeenCalledTimes(1);
    expect(routeMocks.handleRequest).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
    });
    expect(routeMocks.loggerInfo).not.toHaveBeenCalledWith("mcp.mutation", expect.anything());
    expect(routeMocks.loggerInfo).toHaveBeenCalledWith(
      "mcp.authentication",
      expect.objectContaining({
        auth_outcome: "accepted",
        client_kind: "personal_token",
        mcp_method: "initialize",
        scope_set: "health:read",
      }),
    );
    expect(routeMocks.loggerInfo).toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({
        http_status: 204,
        mcp_method: "initialize",
        outcome: "completed",
        duration_ms: expect.any(Number),
      }),
    );
    expect(routeMocks.loggerInfo).not.toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({ outcome: "aborted" }),
    );
    const payload = completedRequestPayload("completed");
    expect(payload).toBeDefined();
    expect(payload).not.toHaveProperty("pre_tool_ms");
    expect(payload).not.toHaveProperty("tool_ms");
    expect(payload).not.toHaveProperty("post_tool_ms");
    expect(
      routeMocks.loggerInfo.mock.calls.some(
        ([event, payload]) =>
          event === "mcp.request" && isRecord(payload) && payload.duration_ms > 1_000,
      ),
    ).toBe(false);
  });

  it("records shared setup and protocol durations for initialize without retaining request data", async () => {
    const clock = useMockClock();
    routeMocks.verifyMcpAccessToken.mockImplementationOnce(async () => {
      clock.advance(11);
      return personalTokenPrincipal;
    });
    routeMocks.getAccessWindowForUser.mockImplementationOnce(async () => {
      clock.advance(23);
      return fullAccessWindow;
    });
    routeMocks.createDofekMcpServer.mockImplementationOnce(() => {
      clock.advance(31);
      return { close: routeMocks.serverClose, connect: routeMocks.serverConnect };
    });
    routeMocks.transportConstructor.mockImplementationOnce(() => clock.advance(47));
    routeMocks.serverConnect.mockImplementationOnce(async () => clock.advance(59));
    routeMocks.handleRequest.mockImplementationOnce(
      async (_request: unknown, response: unknown) => {
        clock.advance(71);
        sendResponse(response, 204);
      },
    );

    await request({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { secret: sentinelArgument },
    });
    const payload = completedRequestPayload("completed");

    expect(payload).toEqual(
      expect.objectContaining({
        duration_ms: 242,
        verify_ms: 11,
        access_window_ms: 23,
        server_create_ms: 31,
        transport_connect_ms: 106,
        protocol_ms: 71,
      }),
    );
    expect(JSON.stringify(routeMocks.loggerInfo.mock.calls)).not.toContain(sentinelArgument);
  });

  it("records a bounded diagnostic when the bearer header is absent", async () => {
    const response = await request({ jsonrpc: "2.0", id: 1, method: "initialize" }, null);

    expect(response.status).toBe(401);
    expect(routeMocks.loggerInfo).toHaveBeenCalledWith(
      "mcp.authentication",
      expect.objectContaining({ auth_outcome: "missing_bearer", http_status: 401 }),
    );
  });

  it("records a bounded diagnostic when token validation rejects the request", async () => {
    const clock = useMockClock();
    routeMocks.verifyMcpAccessToken.mockImplementationOnce(async () => {
      clock.advance(17);
      return null;
    });
    const response = await request({ jsonrpc: "2.0", id: 1, method: "initialize" });

    expect(response.status).toBe(401);
    expect(routeMocks.loggerInfo).toHaveBeenCalledWith(
      "mcp.authentication",
      expect.objectContaining({
        auth_outcome: "invalid_token",
        http_status: 401,
        mcp_method: "initialize",
      }),
    );
    expect(routeMocks.loggerInfo).toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({ http_status: 401, outcome: "http_rejected" }),
    );
    const payload = completedRequestPayload("http_rejected");
    expect(payload).toEqual(expect.objectContaining({ verify_ms: 17 }));
    expect(payload).not.toHaveProperty("access_window_ms");
    expect(payload).not.toHaveProperty("server_create_ms");
    expect(payload).not.toHaveProperty("transport_connect_ms");
    expect(payload).not.toHaveProperty("protocol_ms");
  });

  it("records a privacy-safe completion lifecycle for food mutations", async () => {
    const requestId = "33333333-3333-4333-8333-333333333333";
    const response = await request({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "create_food_entry",
        arguments: { request_id: requestId },
      },
    });

    expect(response.status).toBe(204);
    expect(routeMocks.loggerInfo).toHaveBeenCalledWith("mcp.mutation", {
      phase: "started",
      request_id_hash: "f6222a1106eefe4f6b25302a9d963cfaba14bedfefacc2c311967e41c61cffe4",
      tool_name: "create_food_entry",
    });
    expect(routeMocks.loggerInfo).toHaveBeenCalledWith("mcp.mutation", {
      http_status: 204,
      phase: "completed",
      request_id_hash: "f6222a1106eefe4f6b25302a9d963cfaba14bedfefacc2c311967e41c61cffe4",
      tool_name: "create_food_entry",
    });
    expect(JSON.stringify(routeMocks.loggerInfo.mock.calls)).not.toContain(requestId);
  });

  it("classifies a completed HTTP 400 as a transport or protocol rejection", async () => {
    routeMocks.handleRequest.mockImplementation((_request: unknown, response: unknown) => {
      sendResponse(response, 400, "rejected");
      return Promise.resolve();
    });

    const response = await request(toolsCallBody);

    expect(response).toEqual({ status: 400, text: "rejected" });
    expect(routeMocks.loggerInfo).toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({
        http_status: 400,
        mcp_method: "tools/call",
        outcome: "transport_or_protocol_rejected",
        tool_name: "get_daily_health_summary",
      }),
    );
    const payload = completedRequestPayload("transport_or_protocol_rejected");
    expect(payload).toBeDefined();
    expect(payload).not.toHaveProperty("pre_tool_ms");
    expect(payload).not.toHaveProperty("tool_ms");
    expect(payload).not.toHaveProperty("post_tool_ms");
    expect(JSON.stringify(routeMocks.loggerInfo.mock.calls)).not.toContain(sentinelArgument);
  });

  it("classifies a completed HTTP 401 as an HTTP rejection", async () => {
    routeMocks.handleRequest.mockImplementation((_request: unknown, response: unknown) => {
      sendResponse(response, 401, "rejected");
      return Promise.resolve();
    });

    const response = await request({ jsonrpc: "2.0", id: 1, method: "initialize" });

    expect(response).toEqual({ status: 401, text: "rejected" });
    expect(routeMocks.loggerInfo).toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({ http_status: 401, outcome: "http_rejected" }),
    );
  });

  it("classifies non-400 HTTP failures and preserves sorted OAuth scope telemetry", async () => {
    routeMocks.verifyMcpAccessToken.mockResolvedValueOnce({
      kind: "oauth",
      expiresAt: null,
      clientId: "oauth-client",
      scopes: ["nutrition:write", "nutrition:read"],
      userId: "user-id",
    });
    routeMocks.handleRequest.mockImplementation((_request: unknown, response: unknown) => {
      sendResponse(response, 500, "failed");
      return Promise.resolve();
    });

    const response = await request({ jsonrpc: "2.0", id: 1, method: "initialize" });

    expect(response.status).toBe(500);
    expect(routeMocks.loggerInfo).toHaveBeenCalledWith(
      "mcp.authentication",
      expect.objectContaining({
        client_kind: "oauth",
        scope_set: "nutrition:read,nutrition:write",
      }),
    );
    expect(routeMocks.loggerInfo).toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({ http_status: 500, outcome: "http_rejected" }),
    );
  });

  it("correlates OAuth clients independently of their token IDs", async () => {
    routeMocks.verifyMcpAccessToken.mockResolvedValueOnce({
      kind: "oauth",
      expiresAt: null,
      clientId: "oauth-client-a",
      scopes: ["health:read"],
      userId: "user-id",
    });
    await request({ jsonrpc: "2.0", id: 1, method: "initialize" });

    routeMocks.verifyMcpAccessToken.mockResolvedValueOnce({
      kind: "oauth",
      expiresAt: null,
      clientId: "oauth-client-b",
      scopes: ["health:read"],
      userId: "user-id",
    });
    await request({ jsonrpc: "2.0", id: 2, method: "initialize" });

    const clientCorrelations = routeMocks.loggerInfo.mock.calls
      .filter(([event]) => event === "mcp.authentication")
      .map(([, payload]) => (isRecord(payload) ? payload.client_id_hash : undefined))
      .filter((value): value is string => typeof value === "string");
    expect(new Set(clientCorrelations).size).toBe(2);
  });

  it("records an aborted request without a food mutation", async () => {
    routeMocks.handleRequest.mockImplementation((_request: unknown, response: unknown) => {
      destroyResponse(response);
      return Promise.resolve();
    });

    await expect(request({ jsonrpc: "2.0", id: 1, method: "initialize" })).rejects.toThrow();

    expect(routeMocks.loggerInfo).toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({ http_status: 200, mcp_method: "initialize", outcome: "aborted" }),
    );
    expect(
      routeMocks.loggerInfo.mock.calls.some(
        ([event, payload]) =>
          event === "mcp.request" && isRecord(payload) && payload.duration_ms > 1_000,
      ),
    ).toBe(false);
  });

  it("records SDK transport errors without retaining their text", async () => {
    const secret = "client supplied transport detail";
    routeMocks.handleRequest.mockImplementation((_request: unknown, response: unknown) => {
      transportErrorHandler?.(new Error(`Unsupported Media Type: ${secret}`));
      sendResponse(response, 204);
      return Promise.resolve();
    });

    await request({ jsonrpc: "2.0", id: 1, method: "initialize" });

    expect(routeMocks.loggerInfo).toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({
        error_category: "unsupported_media_type",
        outcome: "transport_error",
      }),
    );
    expect(JSON.stringify(routeMocks.loggerInfo.mock.calls)).not.toContain(secret);
  });

  it("records a valid tools/list transport result", async () => {
    routeMocks.handleRequest.mockImplementation((_request: unknown, response: unknown) => {
      void transportSend?.({
        jsonrpc: "2.0",
        result: {
          tools: [
            { inputSchema: {}, name: "create_food_entry" },
            { inputSchema: {}, name: "search_food_entries" },
          ],
        },
      });
      sendResponse(response, 200);
      return Promise.resolve();
    });

    const response = await request({ jsonrpc: "2.0", id: 1, method: "tools/list" });

    expect(response.status).toBe(200);
    expect(routeMocks.loggerInfo).toHaveBeenCalledWith(
      "mcp.tools_list",
      expect.objectContaining({
        expected_food_tools_present: true,
        has_next_page: false,
        jsonrpc_outcome: "result",
        tool_schema_valid: true,
        tools_count: 2,
      }),
    );
  });

  it("does not classify initialize responses as tools/list results", async () => {
    routeMocks.handleRequest.mockImplementation((_request: unknown, response: unknown) => {
      void transportSend?.({
        jsonrpc: "2.0",
        result: { tools: [] },
      });
      sendResponse(response, 200);
      return Promise.resolve();
    });

    const response = await request({ jsonrpc: "2.0", id: 1, method: "initialize" });

    expect(response.status).toBe(200);
    expect(routeMocks.loggerInfo).not.toHaveBeenCalledWith("mcp.tools_list", expect.anything());
  });

  it("records an aborted lifecycle when a food-mutation client disconnects", async () => {
    const requestId = "33333333-3333-4333-8333-333333333333";
    routeMocks.handleRequest.mockImplementation((_request: unknown, response: unknown) => {
      destroyResponse(response);
      return Promise.resolve();
    });

    await expect(
      request({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create_food_entry",
          arguments: { request_id: requestId },
        },
      }),
    ).rejects.toThrow();

    expect(routeMocks.loggerInfo).toHaveBeenCalledWith("mcp.mutation", {
      http_status: 200,
      phase: "aborted",
      request_id_hash: "f6222a1106eefe4f6b25302a9d963cfaba14bedfefacc2c311967e41c61cffe4",
      tool_name: "create_food_entry",
    });
    expect(routeMocks.loggerInfo).not.toHaveBeenCalledWith(
      "mcp.mutation",
      expect.objectContaining({ phase: "completed" }),
    );
    expect(routeMocks.loggerInfo).toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({ mcp_method: "tools/call", outcome: "aborted" }),
    );
    await vi.waitFor(() => {
      expect(routeMocks.transportClose).toHaveBeenCalledTimes(1);
      expect(routeMocks.serverClose).toHaveBeenCalledTimes(1);
    });
  });

  it("reports cleanup failures after the response closes", async () => {
    const transportError = new Error("transport close failed");
    const serverError = new Error("server close failed");
    routeMocks.transportClose.mockRejectedValueOnce(transportError);
    routeMocks.serverClose.mockRejectedValueOnce(serverError);

    const response = await request({ jsonrpc: "2.0", id: 1, method: "initialize" });
    await vi.waitFor(() => {
      expect(routeMocks.captureException).toHaveBeenCalledWith(
        new Error("MCP transport cleanup failed"),
      );
      expect(routeMocks.captureException).toHaveBeenCalledWith(
        new Error("MCP server cleanup failed"),
      );
    });

    expect(response.status).toBe(204);
    expect(routeMocks.loggerWarn).toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({ cleanup_target: "transport", outcome: "cleanup_failed" }),
    );
    expect(routeMocks.loggerWarn).toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({ cleanup_target: "server", outcome: "cleanup_failed" }),
    );
  });

  it("returns a JSON-RPC server error when MCP handling fails before headers are sent", async () => {
    const connectError = new Error("connect failed");
    routeMocks.serverConnect.mockRejectedValueOnce(connectError);

    const response = await request({ jsonrpc: "2.0", id: 1, method: "initialize" });

    expect(response.status).toBe(500);
    expect(JSON.parse(response.text)).toEqual({
      error: { code: -32603, message: "MCP request failed." },
      id: null,
      jsonrpc: "2.0",
    });
    expect(routeMocks.captureException).toHaveBeenCalledWith(
      new Error("MCP request failed: transport_error"),
    );
  });

  it("does not write a JSON-RPC error after headers have already been sent", async () => {
    const secret = "private request content";
    const lateError = new Error(secret);
    routeMocks.handleRequest.mockImplementation((_request: unknown, response: unknown) => {
      sendResponse(response, 202, "accepted");
      throw lateError;
    });

    const response = await request({ jsonrpc: "2.0", id: 1, method: "initialize" });

    expect(response).toEqual({ status: 202, text: "accepted" });
    expect(routeMocks.captureException).toHaveBeenCalledWith(
      new Error("MCP request failed: transport_error"),
    );
    expect(routeMocks.loggerError).toHaveBeenCalledWith(
      "mcp.request",
      expect.objectContaining({ error_category: "transport_error", outcome: "exception" }),
    );
    expect(JSON.stringify(routeMocks.loggerError.mock.calls)).not.toContain(secret);
  });

  it("records pre-tool, tool, and late post-tool timing for a completed tools/call without retaining secrets", async () => {
    const clock = useMockClock();
    let callResult: { content: unknown } | undefined;
    const { client, server } = await connectTimedToolClient(async ({ secret }) => {
      expect(secret).toBe(sentinelArgument);
      clock.advance(15);
      await Promise.resolve();
      clock.advance(15);
      return { content: [{ type: "text" as const, text: sentinelResult }] };
    });
    routeMocks.handleRequest.mockImplementation(async (_request: unknown, response: unknown) => {
      clock.advance(10);
      callResult = await client.callTool(toolsCallParams);
      if (response instanceof ServerResponse) {
        response.writeHead(200, { "Content-Type": "text/plain" });
        response.write("ok");
      }
      setImmediate(() => {
        clock.advance(40);
        sendResponse(response, 200);
      });
    });
    try {
      const response = await request(toolsCallBody);
      await vi.waitFor(() => {
        expect(completedRequestPayload("completed")).toBeDefined();
      });

      expect(response).toEqual({ status: 200, text: "ok" });
      expect(callResult?.content).toEqual([{ type: "text", text: sentinelResult }]);
      expect(completedRequestPayload("completed")).toEqual(
        expect.objectContaining({
          duration_ms: 80,
          verify_ms: 0,
          access_window_ms: 0,
          server_create_ms: 0,
          transport_connect_ms: 0,
          http_status: 200,
          mcp_method: "tools/call",
          outcome: "completed",
          post_tool_ms: 40,
          pre_tool_ms: 10,
          tool_ms: 30,
          tool_name: "get_daily_health_summary",
        }),
      );
      expect(completedRequestPayload("completed")).not.toHaveProperty("protocol_ms");
      const logged = JSON.stringify(routeMocks.loggerInfo.mock.calls);
      expect(logged).not.toContain(sentinelArgument);
      expect(logged).not.toContain(sentinelResult);
    } finally {
      vi.restoreAllMocks();
      await client.close();
      await server.close();
    }
  });

  it("records elapsed tool time without post-tool time when aborted inside the callback", async () => {
    const clock = useMockClock();
    const callbackEntered = Promise.withResolvers<void>();
    const releaseCallback = Promise.withResolvers<void>();
    let pendingCall: Promise<{ content: unknown }> | undefined;
    const { client, server } = await connectTimedToolClient(async () => {
      clock.advance(20);
      callbackEntered.resolve();
      await releaseCallback.promise;
      clock.advance(1_000);
      return { content: [{ type: "text" as const, text: sentinelResult }] };
    });
    routeMocks.handleRequest.mockImplementation(async (_request: unknown, response: unknown) => {
      clock.advance(10);
      pendingCall = client.callTool(toolsCallParams);
      await callbackEntered.promise;
      destroyResponse(response);
    });
    try {
      await expect(request(toolsCallBody)).rejects.toThrow();
      await vi.waitFor(() => {
        expect(completedRequestPayload("aborted")).toBeDefined();
      });

      const payload = completedRequestPayload("aborted");
      expect(payload).toEqual(
        expect.objectContaining({
          duration_ms: 30,
          mcp_method: "tools/call",
          outcome: "aborted",
          pre_tool_ms: 10,
          tool_ms: 20,
          tool_name: "get_daily_health_summary",
        }),
      );
      expect(payload).not.toHaveProperty("post_tool_ms");
      expect(JSON.stringify(routeMocks.loggerInfo.mock.calls)).not.toContain(sentinelArgument);

      if (!pendingCall) {
        throw new Error("Expected the tool call to have started");
      }
      releaseCallback.resolve();
      await expect(pendingCall).resolves.toMatchObject({
        content: [{ type: "text", text: sentinelResult }],
      });
    } finally {
      releaseCallback.resolve();
      vi.restoreAllMocks();
      await client.close();
      await server.close();
    }
  });
});
