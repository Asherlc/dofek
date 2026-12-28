import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/server";
import type { Database } from "dofek/db";
import { captureException } from "dofek/lib/error-reporting";
import express, { Router } from "express";
import { rateLimit as createRateLimiter } from "express-rate-limit";
import type { Provider } from "oidc-provider";
import { getAccessWindowForUser } from "../billing/access-window-repository.ts";
import { requestTimezoneSchema } from "../lib/request-timezone.ts";
import { logger } from "../logger.ts";
import type { ActivitySensorStore } from "../repositories/activity-repository.ts";
import { verifyMcpAccessToken } from "./access-token-verifier.ts";
import { foodMutationTelemetryFromRequest, logFoodMutation } from "./mutation-telemetry.ts";
import { getMcpResourceUrl } from "./oauth-config.ts";
import type { McpAuthRateLimitOptions } from "./oauth-route.ts";
import {
  mcpClientCorrelationId,
  mcpRequestTelemetry,
  mcpRuntimeTelemetry,
  mcpToolsListResponseTelemetry,
  mcpToolTiming,
  mcpTransportErrorCategory,
} from "./request-telemetry.ts";
import { createDofekMcpServer } from "./tools.ts";

export interface CreateMcpRouterOptions {
  provider: Pick<Provider, "AccessToken">;
  db: Pick<Database, "execute" | "select" | "transaction">;
  rateLimit?: McpAuthRateLimitOptions;
  sensorStore?: ActivitySensorStore;
}

function bearerTokenFromHeader(value: string | undefined): string | null {
  if (!value?.startsWith("Bearer ")) {
    return null;
  }
  const token = value.slice("Bearer ".length);
  return token.length > 0 ? token : null;
}

function sendUnauthorized(response: express.Response): void {
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(getMcpResourceUrl());
  response.set(
    "WWW-Authenticate",
    `Bearer realm="dofek", resource_metadata="${resourceMetadataUrl}"`,
  );
  response.status(401).json({
    jsonrpc: "2.0",
    error: { code: -32001, message: "MCP bearer token is required." },
    id: null,
  });
}

function requireBearerTokenHeader(
  request: express.Request,
  response: express.Response,
  next: express.NextFunction,
): void {
  const token = bearerTokenFromHeader(request.headers.authorization);
  if (!token) {
    logger.info("mcp.authentication", {
      auth_outcome: "missing_bearer",
      http_status: 401,
      ...mcpRuntimeTelemetry(),
      protocol_version: getSingleHeaderValue(request.headers["mcp-protocol-version"])
        ? "provided"
        : "missing",
    });
    sendUnauthorized(response);
    return;
  }
  response.locals.mcpBearerToken = token;
  next();
}

function getSingleHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function createMcpRouter(options: CreateMcpRouterOptions): Router {
  const router = Router();
  const mcpRateLimit = createRateLimiter({
    limit: 300,
    windowMs: 15 * 60 * 1000,
    ...options.rateLimit,
    skip: options.rateLimit === false ? () => true : options.rateLimit?.skip,
  });
  router.use(mcpRateLimit);

  router.post("/", requireBearerTokenHeader, express.json(), async (request, response) => {
    const requestTelemetry = mcpRequestTelemetry(
      request.body,
      getSingleHeaderValue(request.headers["mcp-protocol-version"]),
    );
    const runtimeTelemetry = mcpRuntimeTelemetry();
    const startedAt = performance.now();
    let responseFinished = false;
    let responseClosed = false;
    let resourcesClosed = false;
    const setupDurations: {
      verify_ms?: number;
      access_window_ms?: number;
      server_create_ms?: number;
      transport_connect_ms?: number;
    } = {};
    let protocolStartedAt: number | undefined;
    let transport: NodeStreamableHTTPServerTransport | undefined;
    let server: ReturnType<typeof createDofekMcpServer> | undefined;
    const closeResources = () => {
      if (resourcesClosed || !transport || !server) return;
      resourcesClosed = true;
      transport.close().catch((error: unknown) => {
        captureException(new Error("MCP transport cleanup failed"));
        logger.warn("mcp.request", {
          ...requestTelemetry,
          cleanup_target: "transport",
          error_category: mcpTransportErrorCategory(error),
          outcome: "cleanup_failed",
        });
      });
      server.close().catch((error: unknown) => {
        captureException(new Error("MCP server cleanup failed"));
        logger.warn("mcp.request", {
          ...requestTelemetry,
          cleanup_target: "server",
          error_category: mcpTransportErrorCategory(error),
          outcome: "cleanup_failed",
        });
      });
    };
    const logTerminalRequest = (outcome: string, httpStatus: number) => {
      const endedAt = performance.now();
      logger.info("mcp.request", {
        ...requestTelemetry,
        ...runtimeTelemetry,
        duration_ms: Math.round(endedAt - startedAt),
        ...setupDurations,
        ...(protocolStartedAt === undefined
          ? {}
          : { protocol_ms: Math.round(endedAt - protocolStartedAt) }),
        ...(requestTelemetry.mcp_method === "tools/call"
          ? mcpToolTiming(server, startedAt, endedAt)
          : {}),
        http_status: httpStatus,
        outcome,
      });
    };
    response.on("finish", () => {
      responseFinished = true;
      const httpStatus = response.statusCode;
      const outcome =
        httpStatus === 400
          ? "transport_or_protocol_rejected"
          : httpStatus >= 401
            ? "http_rejected"
            : "completed";
      logTerminalRequest(outcome, httpStatus);
    });
    response.on("close", () => {
      responseClosed = true;
      if (!responseFinished) {
        logTerminalRequest("aborted", response.statusCode);
      }
      closeResources();
    });
    const telemetry = foodMutationTelemetryFromRequest(request.body);
    if (telemetry) {
      logFoodMutation(telemetry, "started");
      let responseFinished = false;
      response.on("finish", () => {
        responseFinished = true;
        logFoodMutation(telemetry, "completed", { httpStatus: response.statusCode });
      });
      response.on("close", () => {
        if (!responseFinished)
          logFoodMutation(telemetry, "aborted", { httpStatus: response.statusCode });
      });
    }
    const token = response.locals.mcpBearerToken;
    if (typeof token !== "string") {
      sendUnauthorized(response);
      return;
    }

    const verifyStartedAt = performance.now();
    const verifiedPrincipal = await verifyMcpAccessToken(token, {
      db: options.db,
      provider: options.provider,
      resourceUrl: getMcpResourceUrl().href,
    });
    setupDurations.verify_ms = Math.round(performance.now() - verifyStartedAt);
    if (!verifiedPrincipal) {
      logger.info("mcp.authentication", {
        auth_outcome: "invalid_token",
        http_status: 401,
        ...requestTelemetry,
        ...runtimeTelemetry,
      });
      sendUnauthorized(response);
      return;
    }

    const clientId =
      verifiedPrincipal.kind === "oauth"
        ? `oauth:${verifiedPrincipal.clientId}`
        : `token:${verifiedPrincipal.tokenId}`;
    logger.info("mcp.authentication", {
      auth_outcome: "accepted",
      client_kind: verifiedPrincipal.kind,
      client_id_hash: mcpClientCorrelationId(
        verifiedPrincipal.kind === "oauth" ? verifiedPrincipal.clientId : verifiedPrincipal.tokenId,
      ),
      scope_set: [...verifiedPrincipal.scopes].sort().join(","),
      ...requestTelemetry,
      ...runtimeTelemetry,
    });

    const timezoneResult = requestTimezoneSchema.safeParse(
      getSingleHeaderValue(request.headers["x-timezone"]),
    );
    if (!timezoneResult.success) {
      response.status(400).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32602, message: "Invalid x-timezone header" },
      });
      return;
    }
    const timezone = timezoneResult.data;
    const accessWindowStartedAt = performance.now();
    const accessWindow = await getAccessWindowForUser(
      options.db,
      verifiedPrincipal.userId,
      timezone,
    );
    setupDurations.access_window_ms = Math.round(performance.now() - accessWindowStartedAt);
    const serverCreateStartedAt = performance.now();
    const mcpServer = createDofekMcpServer({
      db: options.db,
      userId: verifiedPrincipal.userId,
      clientId,
      scopes: verifiedPrincipal.scopes,
      timezone,
      accessWindow,
      sensorStore: options.sensorStore,
    });
    setupDurations.server_create_ms = Math.round(performance.now() - serverCreateStartedAt);
    server = mcpServer;
    const transportConnectStartedAt = performance.now();
    const mcpTransport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    if (requestTelemetry.mcp_method === "tools/list") {
      const send = mcpTransport.send.bind(mcpTransport);
      mcpTransport.send = async (message, sendOptions) => {
        logger.info("mcp.tools_list", {
          ...requestTelemetry,
          ...runtimeTelemetry,
          ...mcpToolsListResponseTelemetry(message),
        });
        return send(message, sendOptions);
      };
    }
    mcpTransport.onerror = (error: Error) => {
      logger.info("mcp.request", {
        ...requestTelemetry,
        ...runtimeTelemetry,
        error_category: mcpTransportErrorCategory(error),
        outcome: "transport_error",
      });
    };
    transport = mcpTransport;
    if (responseClosed) {
      closeResources();
      return;
    }

    try {
      await mcpServer.connect(mcpTransport);
      setupDurations.transport_connect_ms = Math.round(
        performance.now() - transportConnectStartedAt,
      );
      if (responseClosed) return;
      if (requestTelemetry.mcp_method !== "tools/call") {
        protocolStartedAt = performance.now();
      }
      await mcpTransport.handleRequest(request, response, request.body);
    } catch (error: unknown) {
      const errorCategory = mcpTransportErrorCategory(error);
      captureException(new Error(`MCP request failed: ${errorCategory}`));
      logger.error("mcp.request", {
        ...requestTelemetry,
        ...runtimeTelemetry,
        error_category: errorCategory,
        outcome: "exception",
      });
      if (!response.headersSent) {
        response.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "MCP request failed." },
          id: null,
        });
      }
    }
  });

  router.get("/", (_request, response) => {
    response.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null,
    });
  });

  router.delete("/", (_request, response) => {
    response.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null,
    });
  });

  router.use(
    (
      error: unknown,
      request: express.Request,
      _response: express.Response,
      next: express.NextFunction,
    ) => {
      if (error instanceof SyntaxError) {
        logger.info("mcp.request", {
          ...mcpRequestTelemetry(
            undefined,
            getSingleHeaderValue(request.headers["mcp-protocol-version"]),
          ),
          ...mcpRuntimeTelemetry(),
          http_status: 400,
          outcome: "malformed_json",
        });
      }
      next(error);
    },
  );

  return router;
}
