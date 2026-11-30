import {
  isProviderConnectFailure,
  isServiceUnavailableStatus,
  ProviderRateLimitError,
  ProviderRequestTimeoutError,
  ProviderServiceUnavailableError,
} from "@dofek/provider-http/rate-limit";
import { HttpResponseError } from "@dofek/telemetry/handled-failure";
import { ProviderAccessDeniedError, ProviderAuthError } from "../providers/auth-errors.ts";
import { findProviderTransportError } from "./provider-transport-error.ts";
import { isRetryableInfraError } from "./retryable-infra-error.ts";

function isProviderRateLimit(error: unknown): boolean {
  return (
    error instanceof ProviderRateLimitError ||
    (error instanceof HttpResponseError && error.status === 429)
  );
}

export function providerSyncFailureKind(error: unknown) {
  const { kind, reportable } = classifyProviderFailure(error);
  if (kind !== undefined) return kind;
  if (reportable && isRetryableInfraError(error)) return "infrastructure";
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
    isServiceUnavailableStatus(transportError.statusCode)
  );
}

interface ProviderFailure {
  kind?:
    | "access_denied"
    | "rate_limited"
    | "stream_aborted"
    | "authorization"
    | "timeout"
    | "service_unavailable";
  reportable: boolean;
}

function classifyProviderAggregate(
  error: AggregateError,
  ancestors: Set<Error>,
  timeoutDiagnostics: boolean,
): ProviderFailure {
  if (error.errors.length === 0) return { reportable: true };

  const failures: unknown[] = [...error.errors];
  if (error.cause !== undefined) failures.push(error.cause);
  const outcomes = failures.map((failure) =>
    classifyProviderFailure(failure, ancestors, undefined, timeoutDiagnostics),
  );
  if (outcomes.some((outcome) => outcome.reportable)) return { reportable: true };

  // A heterogeneous group of known failures has no single metric kind.
  const firstKind = outcomes[0]?.kind;
  return {
    kind: outcomes.every((outcome) => outcome.kind === firstKind) ? firstKind : undefined,
    reportable: false,
  };
}

function classifyTypedProviderFailure(
  error: Error,
  timeoutDiagnostics: boolean,
): ProviderFailure | undefined {
  if (error instanceof ProviderAccessDeniedError)
    return { kind: "access_denied", reportable: false };
  if (isProviderRateLimit(error)) return { kind: "rate_limited", reportable: false };
  if (error instanceof ProviderStreamAbortedError)
    return { kind: "stream_aborted", reportable: false };
  if (error instanceof ProviderAuthError) return { kind: "authorization", reportable: false };
  // A confirmed timeout can carry multiple native connection failures as diagnostics.
  if (
    error instanceof ProviderRequestTimeoutError ||
    (timeoutDiagnostics && isProviderConnectFailure(error))
  )
    return { kind: "timeout", reportable: false };
  if (error instanceof ProviderServiceUnavailableError) {
    return {
      kind: "service_unavailable",
      reportable: !isServiceUnavailableStatus(error.statusCode),
    };
  }
  if (error.name === "AbortError") return { reportable: false };
}

function classifyProviderFailure(
  error: unknown,
  ancestors = new Set<Error>(),
  confirmed?: ProviderFailure,
  timeoutDiagnostics = false,
): ProviderFailure {
  if (!(error instanceof Error)) return confirmed ?? { reportable: true };
  if (ancestors.has(error)) return { reportable: true };

  ancestors.add(error);
  const outcome =
    error instanceof AggregateError
      ? classifyProviderAggregate(
          error,
          ancestors,
          timeoutDiagnostics || confirmed?.kind === "timeout",
        )
      : classifyProviderFailure(
          error.cause,
          ancestors,
          confirmed ?? classifyTypedProviderFailure(error, timeoutDiagnostics),
          timeoutDiagnostics,
        );
  ancestors.delete(error);
  return outcome;
}

export function isProviderTimeoutOnly(error: unknown): boolean {
  return classifyProviderFailure(error).kind === "timeout";
}

/** Keep known operational outcomes in sync status, logs and persistence escalation. */
export function shouldReportProviderError(error: unknown): boolean {
  return classifyProviderFailure(error).reportable;
}
