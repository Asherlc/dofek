import {
  ProviderRateLimitError,
  ProviderServiceUnavailableError,
} from "@dofek/provider-http/rate-limit";
import { HttpResponseError } from "@dofek/telemetry/handled-failure";
import { authFailureReasonFromError, ProviderAccessDeniedError } from "../providers/auth-errors.ts";
import { findProviderTransportError, isProviderTimeoutOnly } from "./provider-transport-error.ts";
import { isRetryableInfraError } from "./retryable-infra-error.ts";

function isProviderRateLimit(error: unknown): boolean {
  return (
    error instanceof ProviderRateLimitError ||
    (error instanceof HttpResponseError && error.status === 429)
  );
}

export function providerSyncFailureKind(error: unknown) {
  if (error instanceof ProviderAccessDeniedError) return "access_denied";
  if (isProviderRateLimit(error)) return "rate_limited";
  if (error instanceof ProviderStreamAbortedError) return "stream_aborted";
  if (authFailureReasonFromError(error)) return "authorization";
  if (isProviderTimeoutOnly(error)) return "timeout";
  const transport = findProviderTransportError(error);
  if (transport instanceof ProviderServiceUnavailableError) return "service_unavailable";
  if (isRetryableInfraError(error)) return "infrastructure";
  return "unknown";
}

export class ProviderStreamAbortedError extends Error {
  override readonly name = "ProviderStreamAbortedError";
}

/** Only a typed provider HTTP 5xx response is a known server-side outage. */
export function isKnownProviderHttp5xxError(error: unknown): boolean {
  const transportError = findProviderTransportError(error);
  return (
    transportError instanceof ProviderServiceUnavailableError &&
    transportError.statusCode >= 500 &&
    transportError.statusCode <= 599
  );
}

/** Keep known operational outcomes in sync status, logs and persistence escalation. */
export function shouldReportProviderError(error: unknown): boolean {
  if (error instanceof Error && error.name === "AbortError") return false;
  if (
    isProviderRateLimit(error) ||
    error instanceof ProviderAccessDeniedError ||
    error instanceof ProviderStreamAbortedError ||
    isProviderTimeoutOnly(error)
  )
    return false;

  // An aggregate's cause does not establish the outcomes of its other errors.
  const visited = new Set<Error>();
  let cause = error;
  while (cause instanceof Error && !visited.has(cause)) {
    if (cause instanceof AggregateError) return true;
    visited.add(cause);
    cause = cause.cause;
  }
  return !isKnownProviderHttp5xxError(error) && !authFailureReasonFromError(error);
}
