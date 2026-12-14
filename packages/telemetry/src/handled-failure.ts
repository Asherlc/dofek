type HandledFailure =
  | "offline"
  | "cancelled"
  | "invalid_credentials"
  | "connection_lost"
  | "network_timeout"
  | "network_failure"
  | "bluetooth_timeout"
  | "bluetooth_link_timeout"
  | "bluetooth_disconnected"
  | "http_5xx";

/** Typed HTTP response failure carrying a status from an actual Response. */
export class HttpResponseError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "HttpResponseError";
    this.status = status;
  }
}

/** True for HTTP statuses 500–599 inclusive. */
export function isHttpServerErrorStatus(status: number): boolean {
  return status >= 500 && status <= 599;
}

/** True when JSON body decoding failed on an already observed HTTP 5xx response. */
export function isHttpServerErrorJsonParseFailure(error: unknown, status: number): boolean {
  return error instanceof SyntaxError && isHttpServerErrorStatus(status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** tRPC populates shape when the server returned a structured error response. */
export function isStructuredTrpcError(error: Error): boolean {
  return error.name === "TRPCClientError" && "shape" in error && isRecord(error.shape);
}

const EXPO_FETCH_PREFIX = /^fetch failed:[ \t]*(?:UnexpectedException:[ \t]*)?/i;
const EXPO_FETCH_LOCATION = /^ \(at [^)\r\n]+\)$/i;

/** Interpret an Expo fetch message, including its optional native source location. */
export function classifyExpoFetchFailure(errorMessage: string): HandledFailure | null {
  const prefix = EXPO_FETCH_PREFIX.exec(errorMessage);
  if (prefix === null) return null;

  const detail = errorMessage.slice(prefix[0].length);
  const locationStart = detail.indexOf(" (");
  if (locationStart !== -1 && !EXPO_FETCH_LOCATION.test(detail.slice(locationStart))) return null;

  const message = locationStart === -1 ? detail : detail.slice(0, locationStart);
  switch (message.toLowerCase()) {
    case "canceled":
    case "cancelled":
      return "cancelled";
    case "the internet connection appears to be offline.":
      return "offline";
    case "the network connection was lost.":
      return "connection_lost";
    case "the request timed out.":
      return "network_timeout";
    case "could not connect to the server.":
    case "a server with the specified hostname could not be found.":
      return "network_failure";
    default:
      return null;
  }
}

function classifyFetchTransportFailure(error: Error): HandledFailure | null {
  if (error.name === "AbortError" || error.message.toLowerCase() === "the operation was aborted.") {
    return "cancelled";
  }
  if (error instanceof TypeError) {
    if (error.message === "Network request failed") return "network_failure";
    if (error.message === "Network request timed out") return "network_timeout";
  }
  return classifyExpoFetchFailure(error.message);
}

/** Matches the installed tRPC client `isTRPCErrorResponse` / TRPCClientError envelope. */
function isTrpcErrorEnvelope(value: unknown): boolean {
  return (
    isRecord(value) &&
    isRecord(value.error) &&
    typeof value.error.code === "number" &&
    typeof value.error.message === "string"
  );
}

function isTrpcErrorBody(value: unknown): boolean {
  if (isTrpcErrorEnvelope(value)) return true;
  return Array.isArray(value) && value.length > 0 && value.every(isTrpcErrorEnvelope);
}

/**
 * For tRPC HTTP transports: pass non-5xx and structured tRPC 5xx envelopes;
 * throw HttpResponseError for raw HTTP 5xx (HTML, generic JSON, decode failures).
 */
export async function guardTrpcHttpResponse(response: Response): Promise<Response> {
  if (!isHttpServerErrorStatus(response.status)) {
    return response;
  }

  const fallbackMessage = `The server returned HTTP ${response.status}`;
  if (!(response.headers.get("content-type")?.toLowerCase().includes("json") ?? false)) {
    throw new HttpResponseError(fallbackMessage, response.status);
  }

  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    throw new HttpResponseError(fallbackMessage, response.status);
  }

  if (isTrpcErrorBody(body)) {
    return response;
  }
  throw new HttpResponseError(fallbackMessage, response.status);
}

/** Classify handled outcomes only; unknown failures remain reportable. */
export function classifyHandledFailure(error: unknown, source?: string): HandledFailure | null {
  const visited = new Set<unknown>();
  let current = error;
  while (typeof current === "object" && current !== null && !visited.has(current)) {
    visited.add(current);
    if (current instanceof SyntaxError || (current instanceof Error && current.name === "ZodError"))
      return null;
    let kind: HandledFailure | null = null;
    if (
      "data" in current &&
      typeof current.data === "object" &&
      current.data !== null &&
      "handledFailure" in current.data &&
      current.data.handledFailure === "invalid_credentials"
    ) {
      kind ??= "invalid_credentials";
    }
    if (current instanceof Error) {
      if (isStructuredTrpcError(current)) {
        // A structured server response may contain the same text as a local fetch error.
        return current.cause === undefined ? kind : null;
      }
      const automaticWhoopConnect =
        source === "whoop-ble-init-sync" || source === "whoop-ble-foreground-sync";
      if ("code" in current) {
        if (
          current.code === "DISCONNECTED" &&
          (automaticWhoopConnect || source === "whoop-ble-manual-connect")
        ) {
          kind ??= "bluetooth_disconnected";
        }
        if (automaticWhoopConnect) {
          if (current.code === "TIMEOUT") kind ??= "bluetooth_timeout";
          if (current.code === "WHOOP_BLE_CONNECTION_TIMEOUT") kind ??= "bluetooth_link_timeout";
        }
      }
      if (current instanceof HttpResponseError) {
        if (isHttpServerErrorStatus(current.status)) kind ??= "http_5xx";
      } else {
        kind ??= classifyFetchTransportFailure(current);
      }
      if (current.cause === undefined) return kind;
      current = current.cause;
    } else {
      return kind;
    }
  }
  return null;
}
