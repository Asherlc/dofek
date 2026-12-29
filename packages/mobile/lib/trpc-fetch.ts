import { guardTrpcHttpResponse } from "@dofek/telemetry/handled-failure";
import { captureException, captureTelemetrySessionGuard, logger } from "./telemetry";

const BODY_PREVIEW_LIMIT = 240;

function getResponseContentType(response: Response): string | null {
  return response.headers.get("content-type")?.toLowerCase() ?? null;
}

function isJsonResponse(response: Response): boolean {
  const contentType = getResponseContentType(response);
  return contentType?.includes("json") ?? false;
}

function buildContentTypeLabel(response: Response): string {
  const contentType = getResponseContentType(response);
  return contentType ? `content-type ${contentType}` : "content-type absent";
}

const TRPC_PATH_PREFIX = "/api/trpc/";
const TRPC_PROCEDURE_PATH =
  /^(?:https?:\/\/(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:.]+\])(?::\d+)?)?\/api\/trpc\/([^/?#]+)(?:[?#]|$)/;
const TRPC_PROCEDURE_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

type ReadTrpcResponse = <Value>(
  phase: "request" | "response_body",
  read: () => Promise<Value>,
) => Promise<Value>;

function getRawUrl(input: Parameters<typeof fetch>[0]): string {
  return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}

function getTrpcPath(
  input: Parameters<typeof fetch>[0],
  isTelemetrySessionCurrent: () => boolean,
): string {
  const rawUrl = getRawUrl(input);

  try {
    const url = new URL(rawUrl, "https://dofek.local");
    const pathIndex = url.pathname.indexOf(TRPC_PATH_PREFIX);
    return pathIndex >= 0 ? url.pathname.slice(pathIndex + TRPC_PATH_PREFIX.length) : url.pathname;
  } catch (error: unknown) {
    captureException(error, {
      source: "trpc-request-url-parse",
      ...(isTelemetrySessionCurrent() ? {} : { retiredLifetime: true }),
    });
    return rawUrl;
  }
}

function getSafeTrpcProcedures(input: Parameters<typeof fetch>[0]): string | undefined {
  const procedures = TRPC_PROCEDURE_PATH.exec(getRawUrl(input))?.[1];
  if (
    procedures !== undefined &&
    procedures.length <= 1024 &&
    procedures.split(",").every((procedure) => TRPC_PROCEDURE_PATTERN.test(procedure))
  ) {
    return procedures;
  }
  return undefined;
}

function buildStatusLabel(response: Response): string {
  return response.statusText
    ? `${response.status} ${response.statusText}`
    : String(response.status);
}

async function readBodyPreview(
  response: Response,
  isTelemetrySessionCurrent: () => boolean,
): Promise<string> {
  try {
    return (await response.clone().text()).slice(0, BODY_PREVIEW_LIMIT);
  } catch (error: unknown) {
    captureException(error, {
      source: "trpc-response-body-preview",
      ...(isTelemetrySessionCurrent() ? {} : { retiredLifetime: true }),
    });
    return "body preview unavailable";
  }
}

async function parseJsonBody(
  response: Response,
  input: Parameters<typeof fetch>[0],
  isTelemetrySessionCurrent: () => boolean,
  readTrpcResponse: ReadTrpcResponse,
): Promise<unknown> {
  const bodyText = await readTrpcResponse("response_body", () => response.text());
  if (bodyText.trim().length === 0) {
    throw new Error(
      `The server returned an empty response for ${getTrpcPath(input, isTelemetrySessionCurrent)}: ${buildStatusLabel(response)}, ${buildContentTypeLabel(response)}`,
    );
  }

  try {
    return JSON.parse(bodyText);
  } catch (error) {
    const diagnosticError = new Error(
      `The server returned an invalid response for ${getTrpcPath(input, isTelemetrySessionCurrent)}: ${buildStatusLabel(response)}, ${buildContentTypeLabel(response)}`,
      { cause: error },
    );
    captureException(diagnosticError, isTelemetrySessionCurrent() ? {} : { retiredLifetime: true });
    throw diagnosticError;
  }
}

function withJsonBodyDiagnostics(
  response: Response,
  input: Parameters<typeof fetch>[0],
  isTelemetrySessionCurrent: () => boolean,
  readTrpcResponse: ReadTrpcResponse,
): Response {
  response.json = () => parseJsonBody(response, input, isTelemetrySessionCurrent, readTrpcResponse);
  return response;
}

export function createTrpcFetch(fetchImpl: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const batchId = new Headers(init?.headers).get("x-dofek-upload-id");
    const isTelemetrySessionCurrent = captureTelemetrySessionGuard();
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const startedAt = Date.now();
    const readTrpcResponse: ReadTrpcResponse = async (phase, read) => {
      try {
        return await read();
      } catch (error) {
        if (!signal?.aborted && isTelemetrySessionCurrent()) {
          try {
            const trpcProcedures = getSafeTrpcProcedures(input);
            logger.warn("trpc", "trpc_request_failed", {
              ...(trpcProcedures ? { trpcProcedures } : {}),
              phase,
              elapsedMs: Date.now() - startedAt,
            });
          } catch {
            // A diagnostic failure must preserve the caller's transport error.
            throw error;
          }
        }
        throw error;
      }
    };
    const response = await readTrpcResponse("request", () => fetchImpl(input, init));
    if (batchId && isTelemetrySessionCurrent()) {
      logger.info("whoop-ble", "upload_http_response", {
        event: "upload_http_response",
        batchId,
        httpStatus: response.status,
        elapsedMs: Date.now() - startedAt,
      });
    }
    await guardTrpcHttpResponse(response);
    if (isJsonResponse(response)) {
      return withJsonBodyDiagnostics(response, input, isTelemetrySessionCurrent, readTrpcResponse);
    }

    const bodyPreview = await readBodyPreview(response, isTelemetrySessionCurrent);
    throw new Error(
      `Non-JSON tRPC response from ${getTrpcPath(input, isTelemetrySessionCurrent)}: ${buildStatusLabel(response)}, ${buildContentTypeLabel(response)}, ${bodyPreview}`,
    );
  };
}
