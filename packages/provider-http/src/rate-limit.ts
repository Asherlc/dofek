import type { AdaptiveRateLimitStore } from "./rate-limit-types.ts";
import {
  type ProviderHttpErrorScope,
  ProviderRateLimitError,
  type ProviderRateLimitScope,
  ProviderRequestTimeoutError,
  ProviderServiceUnavailableError,
} from "./rate-limit-types.ts";

export type {
  AdaptiveRateLimitStore,
  ProviderHttpErrorScope,
  ProviderRateLimitErrorOptions,
  ProviderRateLimitScope,
  ProviderRequestTimeoutErrorOptions,
  ProviderServiceUnavailableErrorOptions,
} from "./rate-limit-types.ts";
export { ProviderRateLimitError, ProviderRequestTimeoutError, ProviderServiceUnavailableError };

export interface FetchRateLimitHandlingOptions {
  onResponse?: (
    response: Response,
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    requestStartedAtMs: number,
  ) => void | Promise<void>;
  createRateLimitError: (response: Response, responseBody: string) => Error;
  createServiceUnavailableError?: (response: Response, responseBody: string) => Error;
  onServiceUnavailable?: (
    error: Error,
    response: Response,
    bodyReadFailed?: true,
  ) => void | Promise<void>;
  additionalServiceUnavailableStatusCodes?: readonly number[];
}

export interface RateLimitAwareFetchOptions {
  prepareRequest?: (
    input: RequestInfo | URL,
    init: RequestInit | undefined,
  ) => Promise<RequestInit | undefined>;
  onResponse?: FetchRateLimitHandlingOptions["onResponse"];
  onRequestTimeout?: (error: ProviderRequestTimeoutError) => void;
  onServiceUnavailable?: FetchRateLimitHandlingOptions["onServiceUnavailable"];
  onAdaptiveSuccessError?: (error: unknown) => void;
  providerId: string;
  scope?: ProviderRateLimitScope;
  userId?: string | null;
  createRateLimitError?: (response: Response, responseBody: string) => Error;
  createServiceUnavailableError?: (response: Response, responseBody: string) => Error;
  adaptiveStore?: AdaptiveRateLimitStore;
  additionalServiceUnavailableStatusCodes?: readonly number[];
}

const rateLimitAwareFetches = new WeakMap<
  typeof globalThis.fetch,
  { fetchFn: typeof globalThis.fetch; options: RateLimitAwareFetchOptions }
>();
const serviceUnavailableResponses = new WeakMap<Error, number>();

/** Returns the HTTP status observed when the transport created the error. */
export function observedServiceUnavailableStatus(error: Error): number | undefined {
  return serviceUnavailableResponses.get(error);
}

export const PROVIDER_HTTP_REQUEST_TIMEOUT_MS = 2 * 60 * 1000;

function callerAbortSignal(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): AbortSignal | undefined {
  if (init?.signal) return init.signal;
  return input instanceof Request ? input.signal : undefined;
}

/**
 * Parses an HTTP `Retry-After` header value, which may be either a number of
 * seconds or an HTTP-date. Returns the delay in seconds, or null when absent or
 * unparseable.
 */
export function parseRetryAfterHeader(header: string | null | undefined): number | null {
  const value = header?.trim();
  if (!value) return null;

  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isFinite(new Date(Date.now() + seconds * 1000).getTime()) ? seconds : null;
  }

  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(value)) return null;
  // The obsolete form without a time zone represents UTC.
  const obsoleteDate = /^[A-Za-z]{3} [A-Za-z]{3} {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(value);
  if (!obsoleteDate && !/ GMT$/i.test(value)) return null;
  const retryAt = Date.parse(obsoleteDate ? `${value} GMT` : value);
  if (Number.isNaN(retryAt)) return null;

  return Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
}

const PROVIDER_CONNECT_FAILURE_CODES = new Set(["ETIMEDOUT", "ECONNRESET", "ENETUNREACH"]);

function errorCause(error: unknown): unknown {
  if (typeof error !== "object" || error === null || !("cause" in error)) {
    return undefined;
  }
  return error.cause;
}

export function isProviderConnectFailure(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;

  while (current instanceof Error && !visited.has(current)) {
    visited.add(current);
    if (current.name === "ConnectTimeoutError") {
      return true;
    }

    const code =
      typeof current === "object" && current !== null && "code" in current ? current.code : null;
    if (typeof code === "string" && PROVIDER_CONNECT_FAILURE_CODES.has(code)) {
      return true;
    }

    current = errorCause(current);
  }

  return false;
}

export function isServiceUnavailableStatus(
  statusCode: number,
  additionalStatusCodes: readonly number[] = [],
): boolean {
  return (statusCode >= 500 && statusCode <= 599) || additionalStatusCodes.includes(statusCode);
}

async function notifyServiceUnavailable(
  observer: FetchRateLimitHandlingOptions["onServiceUnavailable"],
  signal: AbortSignal | null | undefined,
  error: Error,
  response: Response,
  bodyReadFailed?: true,
): Promise<void> {
  const observation = bodyReadFailed
    ? observer?.(error, response, bodyReadFailed)
    : observer?.(error, response);
  if (!signal || !observation) return await observation;

  let onAbort = () => {};
  const cancellation = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([cancellation, observation]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function fetchWithRateLimitHandling(
  fetchFn: typeof globalThis.fetch,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  options: FetchRateLimitHandlingOptions,
): Promise<Response> {
  const requestStartedAtMs = Date.now();
  const response = init === undefined ? await fetchFn(input) : await fetchFn(input, init);
  await options.onResponse?.(response, input, init, requestStartedAtMs);
  if (response.status === 429) {
    const responseBody = await response.text();
    throw options.createRateLimitError(response, responseBody);
  }
  if (
    isServiceUnavailableStatus(response.status, options.additionalServiceUnavailableStatusCodes)
  ) {
    let responseBody: string;
    try {
      responseBody = await response.text();
    } catch (error: unknown) {
      await notifyServiceUnavailable(
        options.onServiceUnavailable,
        callerAbortSignal(input, init),
        error instanceof Error
          ? error
          : new Error("Upstream response body read failed", { cause: error }),
        response,
        true,
      );
      throw error;
    }
    const createServiceUnavailableError =
      options.createServiceUnavailableError ??
      ((unavailableResponse, unavailableResponseBody) =>
        createDefaultServiceUnavailableError(
          "unknown",
          "provider",
          null,
          unavailableResponse,
          unavailableResponseBody,
        ));
    const error = createServiceUnavailableError(response, responseBody);
    serviceUnavailableResponses.set(error, response.status);
    await notifyServiceUnavailable(
      options.onServiceUnavailable,
      callerAbortSignal(input, init),
      error,
      response,
    );
    throw error;
  }
  return response;
}

function createDefaultRateLimitError(
  providerId: string,
  scope: ProviderRateLimitScope,
  userId: string | null,
  response: Response,
  responseBody: string,
): ProviderRateLimitError {
  return new ProviderRateLimitError({
    message: `${providerId} API rate limit exceeded (${response.status}). Try again later.`,
    providerId,
    statusCode: response.status,
    responseBody,
    scope,
    userId,
    retryAfterSeconds: parseRetryAfterHeader(response.headers.get("Retry-After")),
  });
}

function createDefaultServiceUnavailableError(
  providerId: string,
  scope: ProviderHttpErrorScope,
  userId: string | null,
  response: Response,
  responseBody: string,
): ProviderServiceUnavailableError {
  return new ProviderServiceUnavailableError({
    message: `${providerId} API service unavailable (${response.status}). Try again later.`,
    providerId,
    statusCode: response.status,
    responseBody,
    scope,
    userId,
    retryAfterSeconds: parseRetryAfterHeader(response.headers.get("Retry-After")),
  });
}

export function createRateLimitAwareFetch(
  fetchFn: typeof globalThis.fetch,
  options: RateLimitAwareFetchOptions,
): typeof globalThis.fetch {
  const existing = rateLimitAwareFetches.get(fetchFn);
  if (existing) {
    const prepareRequest = options.prepareRequest;
    if (!prepareRequest) return fetchFn;
    const previousPreparation = existing.options.prepareRequest;
    return createRateLimitAwareFetch(existing.fetchFn, {
      ...existing.options,
      prepareRequest: previousPreparation
        ? async (input, init) => {
            const prepared = (await previousPreparation(input, init)) ?? init;
            return (await prepareRequest(input, prepared)) ?? prepared;
          }
        : prepareRequest,
    });
  }

  const rateLimitFetch: typeof globalThis.fetch = async (input, init) => {
    const scope = options.scope ?? "provider";
    const userId = options.userId ?? null;
    if (options.adaptiveStore) {
      await options.adaptiveStore.awaitAdmission(options.providerId, scope, userId);
    }

    const preparedInit = options.prepareRequest
      ? ((await options.prepareRequest(input, init)) ?? init)
      : init;
    const timeoutSignal = AbortSignal.timeout(PROVIDER_HTTP_REQUEST_TIMEOUT_MS);
    const upstreamSignal = callerAbortSignal(input, preparedInit);
    const signal = upstreamSignal
      ? AbortSignal.any([upstreamSignal, timeoutSignal])
      : timeoutSignal;

    try {
      const response = await fetchWithRateLimitHandling(
        fetchFn,
        input,
        { ...preparedInit, signal },
        {
          onResponse: options.onResponse,
          onServiceUnavailable: options.onServiceUnavailable,
          createRateLimitError:
            options.createRateLimitError ??
            ((response, responseBody) =>
              createDefaultRateLimitError(
                options.providerId,
                scope,
                userId,
                response,
                responseBody,
              )),
          createServiceUnavailableError:
            options.createServiceUnavailableError ??
            ((response, responseBody) =>
              createDefaultServiceUnavailableError(
                options.providerId,
                scope,
                userId,
                response,
                responseBody,
              )),
          additionalServiceUnavailableStatusCodes: options.additionalServiceUnavailableStatusCodes,
        },
      );

      if (options.adaptiveStore && response.ok) {
        try {
          await options.adaptiveStore.recordSuccess(
            options.providerId,
            scope,
            userId,
            response.headers,
          );
        } catch (error: unknown) {
          if (!options.onAdaptiveSuccessError) throw error;
          options.onAdaptiveSuccessError(error);
        }
      }

      return response;
    } catch (err) {
      if (
        (timeoutSignal.aborted && signal.reason === timeoutSignal.reason) ||
        isProviderConnectFailure(err)
      ) {
        const timeout = new ProviderRequestTimeoutError({
          cause: err,
          providerId: options.providerId,
          scope,
          timeoutMs: PROVIDER_HTTP_REQUEST_TIMEOUT_MS,
          userId,
        });
        options.onRequestTimeout?.(timeout);
        throw timeout;
      }
      if (options.adaptiveStore && err instanceof ProviderRateLimitError) {
        await options.adaptiveStore.recordRateLimit(err);
      }
      throw err;
    }
  };
  rateLimitAwareFetches.set(rateLimitFetch, { fetchFn, options });
  return rateLimitFetch;
}
