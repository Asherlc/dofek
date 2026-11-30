import {
  ProviderRateLimitError,
  ProviderRequestTimeoutError,
  ProviderServiceUnavailableError,
} from "@dofek/provider-http/rate-limit";
import { describe, expect, it } from "vitest";
import {
  AccessTokenExpiredError,
  ProviderAccessDeniedError,
  ProviderConnectionError,
  ProviderStoredIdentityInvalidError,
} from "../providers/auth-errors.ts";
import {
  isKnownProviderHttp5xxError,
  providerSyncFailureKind,
  shouldReportProviderError,
} from "./provider-error-reporting.ts";

describe("provider exception reporting", () => {
  it.each([
    new ProviderStoredIdentityInvalidError("Reconnect theCrag"),
    new Error("sync failed", { cause: new ProviderStoredIdentityInvalidError("Reconnect") }),
    new DOMException("cancelled", "AbortError"),
    new ProviderRequestTimeoutError({ providerId: "thecrag", timeoutMs: 120000 }),
    new ProviderServiceUnavailableError({
      message: "Mountain Project is temporarily unavailable",
      providerId: "mountain-project",
      statusCode: 503,
      responseBody: "maintenance",
    }),
    new ProviderRateLimitError({
      message: "theCrag limited this request",
      providerId: "thecrag",
      statusCode: 429,
      responseBody: "limited",
      scope: "provider",
    }),
    new ProviderAccessDeniedError(
      "Withings denied access to measurements (status 2555). Try again later.",
    ),
    new AccessTokenExpiredError("Withings"),
    new AggregateError([
      new ProviderRequestTimeoutError({ providerId: "withings", timeoutMs: 1000 }),
      new ProviderRequestTimeoutError({ providerId: "withings", timeoutMs: 1000 }),
    ]),
  ])("leaves known operational outcomes in sync status and metrics: %s", (error) => {
    expect(shouldReportProviderError(error)).toBe(false);
  });

  it("reports a mixed timeout aggregate as an unexpected failure", () => {
    const error = new AggregateError([
      new ProviderRequestTimeoutError({ providerId: "withings", timeoutMs: 1000 }),
      new SyntaxError("Invalid response JSON"),
    ]);

    expect(shouldReportProviderError(error)).toBe(true);
  });

  it("reports a mistyped non-5xx service-unavailable response", () => {
    const error = new ProviderServiceUnavailableError({
      message: "Provider rejected the request",
      providerId: "provider",
      statusCode: 400,
      responseBody: "bad request",
    });

    expect(shouldReportProviderError(error)).toBe(true);
    expect(shouldReportProviderError(new Error("wrapped response", { cause: error }))).toBe(true);
  });

  it("reports a mixed aggregate that carries a timeout in its cause", () => {
    const error = new AggregateError([new SyntaxError("Invalid response JSON")]);
    error.cause = new ProviderRequestTimeoutError({ providerId: "withings", timeoutMs: 1000 });

    expect(shouldReportProviderError(error)).toBe(true);
  });

  it.each([
    new AccessTokenExpiredError("Withings"),
    new ProviderServiceUnavailableError({
      message: "Unexpected response",
      providerId: "withings",
      statusCode: 503,
      responseBody: "",
    }),
  ])("reports unexpected aggregate members despite an operational cause: %s", (cause) => {
    const error = new AggregateError([new SyntaxError("Invalid JSON")], "Sync failed", { cause });
    expect(shouldReportProviderError(error)).toBe(true);
    expect(shouldReportProviderError(new Error("Wrapped sync failure", { cause: error }))).toBe(
      true,
    );
  });

  it("counts an aggregate of timeouts as a timeout", () => {
    const timeout = new ProviderRequestTimeoutError({ providerId: "withings", timeoutMs: 1000 });
    expect(providerSyncFailureKind(new AggregateError([timeout, timeout]))).toBe("timeout");
  });

  it.each([500, 503, 521, 599])(
    "keeps a typed HTTP %i response in sync status and metrics without a Sentry alert",
    (statusCode) => {
      const error = new ProviderServiceUnavailableError({
        message: `Provider returned HTTP ${statusCode}`,
        providerId: "provider",
        statusCode,
        responseBody: "unavailable",
      });

      expect(shouldReportProviderError(error)).toBe(false);
      expect(shouldReportProviderError(new Error("wrapped response", { cause: error }))).toBe(
        false,
      );
      expect(isKnownProviderHttp5xxError(error)).toBe(true);
      expect(isKnownProviderHttp5xxError(new Error("wrapped response", { cause: error }))).toBe(
        true,
      );
    },
  );

  it("does not classify a transport timeout as an HTTP 5xx response", () => {
    expect(
      isKnownProviderHttp5xxError(
        new ProviderRequestTimeoutError({ providerId: "provider", timeoutMs: 1000 }),
      ),
    ).toBe(false);
  });

  it.each([
    new SyntaxError("Invalid response JSON"),
    new Error("Database is unavailable"),
    new Error("HTTP 503 with unknown cause"),
    new Error("HTTP 403 with unknown cause"),
    new ProviderConnectionError("Garmin", "permissions", 403),
    "Unexpected thrown value",
    null,
  ])("retains unexpected failures and unexplained authorization errors: %s", (error) => {
    expect(shouldReportProviderError(error)).toBe(true);
  });

  it("terminates on cyclic unexpected causes", () => {
    const error = new Error("Unexpected failure");
    error.cause = error;
    expect(shouldReportProviderError(error)).toBe(true);
  });
});
