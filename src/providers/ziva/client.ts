import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import {
  ProviderRateLimitError,
  ProviderRequestTimeoutError,
  ProviderServiceUnavailableError,
} from "@dofek/provider-http/rate-limit";
import {
  type CallToolResult,
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { captureException } from "../../lib/error-reporting.ts";
import { createProviderRateLimitFetch } from "../../lib/provider-rate-limit-fetch.ts";
import { preserveUpstreamHttpFailure } from "../../lib/upstream-http-metrics.ts";
import { parseZivaMealPayload, type ZivaMealPayload } from "./schemas.ts";

/** Binds the in-flight meal-call AbortSignal to transport fetch (SDK ignores call options.signal). */
const activeMealCallSignal = new AsyncLocalStorage<AbortSignal>();

const ZIVA_MCP_ENDPOINT = new URL("https://connect.ziva.fit/mcp");
const ZIVA_MEAL_TOOL = "get_meals_for_date";
const MCP_OPERATION_TIMEOUT_MS = 30_000;
const MAX_TOOL_LIST_PAGES = 20;

/**
 * JSON-RPC `-32001` request timeout code retained from the v1 SDK's
 * `ErrorCode.RequestTimeout`. The v2 SDK no longer defines this wire code and
 * surfaces its own timeouts as `SdkErrorCode.RequestTimeout`; this constant
 * preserves classification of a server-emitted `-32001` error response.
 */
const REQUEST_TIMEOUT_PROTOCOL_CODE = -32_001;

export class ZivaMcpAuthenticationError extends Error {
  constructor() {
    super("Ziva authorization failed. Reconnect Ziva and try again.");
    this.name = "ZivaMcpAuthenticationError";
  }
}

export class ZivaMcpToolError extends Error {
  constructor(message = "Ziva could not complete the diary read.") {
    super(message);
    this.name = "ZivaMcpToolError";
  }
}

export class ZivaMcpMalformedResponseError extends Error {
  constructor() {
    super("Ziva returned an invalid diary response.");
    this.name = "ZivaMcpMalformedResponseError";
  }
}

export class ZivaMcpInvalidDateError extends Error {
  constructor() {
    super("Ziva diary date must be a valid YYYY-MM-DD calendar date.");
    this.name = "ZivaMcpInvalidDateError";
  }
}

export class ZivaMcpTimeoutError extends ProviderRequestTimeoutError {
  constructor() {
    super({ providerId: "ziva", timeoutMs: MCP_OPERATION_TIMEOUT_MS });
    this.message = `Ziva diary request timed out after ${MCP_OPERATION_TIMEOUT_MS}ms.`;
    this.name = "ZivaMcpTimeoutError";
  }
}

export class ZivaMcpTransportError extends Error {
  constructor() {
    super("Ziva MCP communication failed.");
    this.name = "ZivaMcpTransportError";
  }
}

export interface ConnectZivaMcpClientOptions {
  accessToken: string;
  fetchFn?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

export interface ZivaMcpRequestOptions {
  signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaAllowsString(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.type === "string") return true;
  if (Array.isArray(value.type) && value.type.includes("string")) return true;
  return [value.anyOf, value.oneOf].some(
    (variants) => Array.isArray(variants) && variants.some(schemaAllowsString),
  );
}

function isCompatibleMealTool(tool: {
  name: string;
  inputSchema: { properties?: Record<string, unknown>; required?: string[] };
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    openWorldHint?: boolean;
  };
}): boolean {
  const properties = tool.inputSchema.properties;
  const required = tool.inputSchema.required ?? [];
  return (
    tool.name === ZIVA_MEAL_TOOL &&
    schemaAllowsString(properties?.start_date) &&
    schemaAllowsString(properties?.end_date) &&
    (required.length === 0 || (required.length === 1 && required[0] === "start_date")) &&
    tool.annotations?.readOnlyHint === true &&
    tool.annotations.destructiveHint === false &&
    tool.annotations.openWorldHint === false
  );
}

function callerCancellation(signal: AbortSignal | undefined): unknown {
  if (!signal?.aborted) return undefined;
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

function isZodValidationError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "ZodError" || error.name === "$ZodError") &&
    isRecord(error) &&
    Array.isArray(error.issues)
  );
}

function isCallToolResult(value: unknown): value is CallToolResult {
  return isRecord(value) && Array.isArray(value.content);
}

function sanitizedProviderHttpError(
  error: ProviderRateLimitError | ProviderRequestTimeoutError | ProviderServiceUnavailableError,
): ProviderRateLimitError | ProviderRequestTimeoutError | ProviderServiceUnavailableError {
  if (error instanceof ProviderRateLimitError) {
    return new ProviderRateLimitError({
      message: "Ziva rate limit exceeded.",
      providerId: error.providerId,
      statusCode: error.statusCode,
      responseBody: "",
      scope: error.scope,
      userId: error.userId,
      retryAfterSeconds: error.retryAfterSeconds,
    });
  }
  if (error instanceof ProviderServiceUnavailableError) {
    return preserveUpstreamHttpFailure(
      error,
      new ProviderServiceUnavailableError({
        message: "Ziva service is temporarily unavailable.",
        providerId: error.providerId,
        statusCode: error.statusCode,
        responseBody: "",
        scope: error.scope,
        userId: error.userId,
        retryAfterSeconds: error.retryAfterSeconds,
      }),
    );
  }
  return new ProviderRequestTimeoutError({
    providerId: error.providerId,
    scope: error.scope,
    timeoutMs: error.timeoutMs,
    userId: error.userId,
  });
}

type MalformedResponseReason =
  | "encoding_mismatch"
  | "json"
  | "mcp_result"
  | "missing_payload"
  | "multiple_text_payloads"
  | "schema";

function malformedResponse(reason: MalformedResponseReason): ZivaMcpMalformedResponseError {
  const sanitizedError = new ZivaMcpMalformedResponseError();
  captureException(sanitizedError, {
    tags: { provider: "ziva", mcpPhase: "parse_payload" },
    extra: { reason },
  });
  return sanitizedError;
}

function throwClassifiedRequestError(
  error: unknown,
  signal: AbortSignal | undefined,
  phase: "connect" | "list_tools" | "call_tool",
): never {
  const cancellation = callerCancellation(signal);
  if (cancellation !== undefined) throw cancellation;

  if (error instanceof ZivaMcpTimeoutError) throw error;
  if (
    error instanceof ProviderRateLimitError ||
    error instanceof ProviderRequestTimeoutError ||
    error instanceof ProviderServiceUnavailableError
  ) {
    throw sanitizedProviderHttpError(error);
  }
  if (
    error instanceof ZivaMcpAuthenticationError ||
    error instanceof ZivaMcpMalformedResponseError ||
    error instanceof ZivaMcpToolError ||
    error instanceof ZivaMcpTransportError
  ) {
    throw error;
  }
  if (error instanceof SdkHttpError) {
    if (error.data.status === 401) {
      throw new ZivaMcpAuthenticationError();
    }
    const sanitizedError = new ZivaMcpTransportError();
    captureException(sanitizedError, {
      tags: { provider: "ziva", mcpPhase: phase },
      extra: { statusCode: error.data.status },
    });
    throw sanitizedError;
  }
  if (error instanceof ProtocolError) {
    if (error.code === REQUEST_TIMEOUT_PROTOCOL_CODE) {
      throw new ZivaMcpTimeoutError();
    }
    const sanitizedError = new ZivaMcpTransportError();
    captureException(sanitizedError, {
      tags: { provider: "ziva", mcpPhase: phase },
      extra: { mcpErrorCode: error.code },
    });
    throw sanitizedError;
  }
  if (error instanceof SdkError) {
    if (error.code === SdkErrorCode.RequestTimeout) {
      throw new ZivaMcpTimeoutError();
    }
    if (error.code === SdkErrorCode.ListPaginationExceeded) {
      throw new ZivaMcpToolError("Ziva returned too many tool-list pages.");
    }
    if (phase === "call_tool" && error.code === SdkErrorCode.InvalidResult) {
      throw malformedResponse("schema");
    }
    const sanitizedError = new ZivaMcpTransportError();
    captureException(sanitizedError, {
      tags: { provider: "ziva", mcpPhase: phase },
      extra: { mcpErrorCode: error.code },
    });
    throw sanitizedError;
  }
  if (isZodValidationError(error)) {
    throw malformedResponse("schema");
  }

  const sanitizedError = new ZivaMcpTransportError();
  captureException(sanitizedError, {
    tags: { provider: "ziva", mcpPhase: phase },
    extra: { errorName: error instanceof Error ? error.name : typeof error },
  });
  throw sanitizedError;
}

function parsePayload(value: unknown, expectedDate: string): ZivaMealPayload {
  try {
    return parseZivaMealPayload(value, { expectedDate });
  } catch {
    throw malformedResponse("schema");
  }
}

function parseTextPayload(text: string, expectedDate: string): ZivaMealPayload {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw malformedResponse("json");
  }
  return parsePayload(value, expectedDate);
}

function validateRequestedDate(date: string): void {
  try {
    parseZivaMealPayload({ meals: [] }, { expectedDate: date });
  } catch {
    throw new ZivaMcpInvalidDateError();
  }
}

interface ConnectLifecycle {
  readonly aborted: Promise<never>;
  readonly signal: AbortSignal;
  dispose(): void;
}

function createConnectLifecycle(callerSignal: AbortSignal | undefined): ConnectLifecycle {
  const controller = new AbortController();
  let removeAbortRejection: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const rejectWithReason = () => {
      reject(
        controller.signal.reason ?? new DOMException("The connection was aborted", "AbortError"),
      );
    };
    controller.signal.addEventListener("abort", rejectWithReason, { once: true });
    removeAbortRejection = () => controller.signal.removeEventListener("abort", rejectWithReason);
  });
  const timeout = setTimeout(
    () => controller.abort(new ZivaMcpTimeoutError()),
    MCP_OPERATION_TIMEOUT_MS,
  );
  const abortFromCaller = () =>
    controller.abort(
      callerSignal?.reason ?? new DOMException("The operation was aborted", "AbortError"),
    );

  if (callerSignal?.aborted) {
    abortFromCaller();
  } else {
    callerSignal?.addEventListener("abort", abortFromCaller);
  }

  return {
    aborted,
    signal: controller.signal,
    dispose() {
      clearTimeout(timeout);
      callerSignal?.removeEventListener("abort", abortFromCaller);
      removeAbortRejection();
    },
  };
}

export class ZivaMcpClient {
  readonly #client: Client;

  constructor(client: Client) {
    this.#client = client;
  }

  static async connect(options: ConnectZivaMcpClientOptions): Promise<ZivaMcpClient> {
    if (options.accessToken.trim().length === 0) {
      throw new ZivaMcpAuthenticationError();
    }

    const lifecycle = createConnectLifecycle(options.signal);
    const rateLimitFetch = createProviderRateLimitFetch("ziva", options.fetchFn);
    const sdkClient = new Client(
      { name: "dofek-ziva", version: "0.1.0" },
      { capabilities: {}, listMaxPages: MAX_TOOL_LIST_PAGES },
    );
    const client = new ZivaMcpClient(sdkClient);
    const fetchWithConnectAbort: typeof globalThis.fetch = (input, init) => {
      const signals: AbortSignal[] = [lifecycle.signal];
      if (init?.signal != null) signals.push(init.signal);
      const mealCallSignal = activeMealCallSignal.getStore();
      if (mealCallSignal) signals.push(mealCallSignal);
      return rateLimitFetch(input, {
        ...init,
        signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
      });
    };
    const transport = new StreamableHTTPClientTransport(ZIVA_MCP_ENDPOINT, {
      fetch: fetchWithConnectAbort,
      requestInit: {
        headers: { Authorization: `Bearer ${options.accessToken}` },
      },
    });

    try {
      const connect = (async () => {
        await sdkClient.connect(transport, {
          timeout: MCP_OPERATION_TIMEOUT_MS,
          signal: lifecycle.signal,
        });
        await client.#verifyMealTool(lifecycle.signal);
      })();
      await Promise.race([connect, lifecycle.aborted]);
      return client;
    } catch (error) {
      try {
        await sdkClient.close();
      } catch (closeError) {
        captureException(new ZivaMcpTransportError(), {
          tags: { provider: "ziva", mcpPhase: "close_after_connect_failure" },
          extra: {
            errorName: closeError instanceof Error ? closeError.name : typeof closeError,
          },
        });
      }
      throwClassifiedRequestError(error, options.signal, "connect");
    } finally {
      lifecycle.dispose();
    }
  }

  async #verifyMealTool(signal: AbortSignal | undefined): Promise<void> {
    // The v2 SDK's `listTools` walks pagination itself (bounded by the client's
    // `listMaxPages`, raising `SdkErrorCode.ListPaginationExceeded` on runaway
    // cursors), so Dofek only issues a single call and validates the result.
    let tools: Awaited<ReturnType<Client["listTools"]>>["tools"];
    try {
      const page = await this.#client.listTools(undefined, {
        timeout: MCP_OPERATION_TIMEOUT_MS,
        signal,
      });
      tools = page.tools;
    } catch (error) {
      throwClassifiedRequestError(error, signal, "list_tools");
    }

    const mealTools = tools.filter((tool) => tool.name === ZIVA_MEAL_TOOL);
    const mealTool = mealTools[0];
    if (mealTools.length !== 1 || !mealTool || !isCompatibleMealTool(mealTool)) {
      throw new ZivaMcpToolError("Ziva's read-only meal tool is unavailable or incompatible.");
    }
  }

  async getMealsForDate(
    date: string,
    options: ZivaMcpRequestOptions = {},
  ): Promise<ZivaMealPayload> {
    validateRequestedDate(date);
    const callSignal = options.signal;
    const readMeals = async (): Promise<ZivaMealPayload> => {
      let result: unknown;
      try {
        result = await this.#client.callTool(
          { name: ZIVA_MEAL_TOOL, arguments: { start_date: date } },
          { timeout: MCP_OPERATION_TIMEOUT_MS, signal: callSignal },
        );
      } catch (error) {
        throwClassifiedRequestError(error, callSignal, "call_tool");
      }

      if (!isCallToolResult(result)) {
        throw malformedResponse("mcp_result");
      }
      if (result.isError === true) {
        throw new ZivaMcpToolError();
      }

      const textBlocks = result.content.filter(
        (content): content is Extract<CallToolResult["content"][number], { type: "text" }> =>
          content.type === "text",
      );
      if (textBlocks.length > 1) {
        throw malformedResponse("multiple_text_payloads");
      }

      const structuredPayload =
        result.structuredContent === undefined
          ? undefined
          : parsePayload(result.structuredContent, date);
      const textPayload =
        textBlocks[0] === undefined ? undefined : parseTextPayload(textBlocks[0].text, date);

      if (structuredPayload && textPayload) {
        if (!isDeepStrictEqual(structuredPayload, textPayload)) {
          throw malformedResponse("encoding_mismatch");
        }
        return structuredPayload;
      }
      if (structuredPayload) return structuredPayload;
      if (textPayload) return textPayload;
      throw malformedResponse("missing_payload");
    };

    return callSignal ? activeMealCallSignal.run(callSignal, readMeals) : readMeals();
  }

  async close(): Promise<void> {
    await this.#client.close();
  }
}
