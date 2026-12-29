import {
  observedServiceUnavailableStatus,
  ProviderServiceUnavailableError,
} from "@dofek/provider-http/rate-limit";
import { isHttpServerErrorStatus } from "@dofek/telemetry/handled-failure";
import { metrics } from "@opentelemetry/api";

const recorded = new WeakSet<object>();

/** Call at an external response boundary using the status from the response. */
export function recordUpstreamHttpFailure<Failure extends object>(
  error: Failure,
  service: string,
  operation: string,
  status: number | undefined,
): Failure {
  if (status !== undefined && isHttpServerErrorStatus(status)) {
    // The portable worker installs its meter provider after loading this module.
    metrics
      .getMeter("dofek-upstream-http")
      .createCounter("external.http.server_errors", {
        description: "External HTTP operations that failed with a confirmed 5xx response",
        unit: "{operations}",
      })
      .add(1, { service, operation, status_code: status });
    recorded.add(error);
  }
  return error;
}

/** Preserve provenance when replacing an error to remove sensitive response content. */
export function preserveUpstreamHttpFailure<Failure extends Error>(
  original: object,
  replacement: Failure,
): Failure {
  if (recorded.has(original) || isMetricsOnlyUpstreamHttpFailure(original)) {
    recorded.add(replacement);
  }
  return replacement;
}

function everyFailureMatches(
  error: unknown,
  matches: (candidate: Error) => boolean,
  ancestors = new Set<Error>(),
): boolean {
  if (!(error instanceof Error) || ancestors.has(error)) return false;
  ancestors.add(error);
  try {
    if (error instanceof AggregateError) {
      // Visit every member so a reportable sibling cannot prevent metric recording.
      const members = error.errors.map((failure: unknown) =>
        everyFailureMatches(failure, matches, ancestors),
      );
      const causeMatches =
        error.cause === undefined || everyFailureMatches(error.cause, matches, ancestors);
      return members.length > 0 && members.every(Boolean) && causeMatches;
    }
    return matches(error) || everyFailureMatches(error.cause, matches, ancestors);
  } finally {
    ancestors.delete(error);
  }
}

function hasRecordedFailure(candidate: Error): boolean {
  if (recorded.has(candidate)) return true;
  // Stripe retains the exact payload or parse exception from the terminal response.
  const raw: unknown = Reflect.getOwnPropertyDescriptor(candidate, "raw")?.value;
  if (typeof raw !== "object" || raw === null) return false;
  const exception: unknown = Reflect.getOwnPropertyDescriptor(raw, "exception")?.value;
  return recorded.has(raw) || (exception instanceof Error && recorded.has(exception));
}

export function isRecordedUpstreamHttpServerError(error: unknown): boolean {
  return everyFailureMatches(error, hasRecordedFailure);
}

/** Observe typed HTTP response failures from integrations without a response observer. */
export function isMetricsOnlyUpstreamHttpFailure(error: unknown): boolean {
  if (isRecordedUpstreamHttpServerError(error)) return true;
  return everyFailureMatches(error, (candidate) => {
    if (hasRecordedFailure(candidate)) return true;
    if (candidate instanceof ProviderServiceUnavailableError) {
      recordUpstreamHttpFailure(
        candidate,
        candidate.providerId,
        "request",
        observedServiceUnavailableStatus(candidate),
      );
    }
    return recorded.has(candidate);
  });
}
