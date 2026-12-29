import {
  createRateLimitAwareFetch,
  ProviderRequestTimeoutError,
  ProviderServiceUnavailableError,
} from "@dofek/provider-http/rate-limit";
import { PgDialect } from "drizzle-orm/pg-core";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ProviderStreamAbortedError,
  providerSyncFailureKind,
} from "../lib/provider-error-reporting.ts";
import { isRecordedUpstreamHttpServerError } from "../lib/upstream-http-metrics.ts";
import { AccessTokenExpiredError, ProviderAccessDeniedError } from "../providers/auth-errors.ts";
import { createMockDatabase } from "../providers/test-helpers.ts";
import { AccountErasureUserFencedError } from "./account-erasure.ts";
import type { SyncLogEntry } from "./sync-log.ts";
import { logSync, PartialSyncError, withSyncLog } from "./sync-log.ts";

const { captureException, notifyProviderSyncIssue } = vi.hoisted(() => ({
  captureException: vi.fn(),
  notifyProviderSyncIssue: vi.fn(),
}));

vi.mock("dofek/lib/error-reporting", () => ({ captureException }));
vi.mock("./provider-issue-notification.ts", () => ({ notifyProviderSyncIssue }));

describe("logSync", () => {
  let db: ReturnType<typeof createMockDatabase>;

  beforeEach(() => {
    captureException.mockReset();
    notifyProviderSyncIssue.mockReset();
    db = createMockDatabase();
  });

  it("checks user notification eligibility after recording an overall auth failure", async () => {
    await logSync(db.db, {
      providerId: "whoop",
      userId: "user-123",
      dataType: "sync",
      status: "error",
      origin: "manual",
      authFailureReason: "session_expired",
    });

    expect(db.spies.values).toHaveBeenCalledWith(
      expect.objectContaining({ authFailureReason: "session_expired", status: "error" }),
    );
    expect(notifyProviderSyncIssue).toHaveBeenCalledWith(db.db, "user-123", "whoop");
    expect(db.spies.values).toHaveBeenCalledBefore(notifyProviderSyncIssue);
    expect(db.spies.execute).not.toHaveBeenCalled();
  });

  it("records a successful overall recovery without sending a failure notification", async () => {
    await logSync(db.db, {
      providerId: "whoop",
      userId: "user-123",
      dataType: "sync",
      status: "success",
      origin: "manual",
      recordCount: 12,
    });

    expect(db.spies.values).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "whoop",
        userId: "user-123",
        dataType: "sync",
        status: "success",
        origin: "manual",
        recordCount: 12,
      }),
    );
    expect(notifyProviderSyncIssue).not.toHaveBeenCalled();
  });

  it("propagates a recovery-state write failure instead of reporting successful recovery", async () => {
    const writeError = new Error("Could not clear the provider issue email marker");
    db.spies.execute.mockResolvedValueOnce([]).mockRejectedValueOnce(writeError);

    await expect(
      logSync(db.db, {
        providerId: "whoop",
        userId: "user-123",
        dataType: "sync",
        status: "success",
        origin: "manual",
      }),
    ).rejects.toBe(writeError);
    expect(notifyProviderSyncIssue).not.toHaveBeenCalled();
  });

  it("stops notification delivery when account deletion fences the user", async () => {
    notifyProviderSyncIssue.mockRejectedValueOnce(new AccountErasureUserFencedError());

    await expect(
      logSync(db.db, {
        providerId: "whoop",
        userId: "user-123",
        dataType: "sync",
        status: "error",
        origin: "manual",
      }),
    ).resolves.toBeUndefined();

    expect(captureException).not.toHaveBeenCalled();
  });

  it("reports email delivery errors to Sentry while preserving the recorded sync outcome", async () => {
    const deliveryError = new Error("Brevo rejected the email");
    notifyProviderSyncIssue.mockRejectedValueOnce(deliveryError);

    await expect(
      logSync(db.db, {
        providerId: "whoop",
        userId: "user-123",
        dataType: "sync",
        status: "error",
        authFailureReason: "session_expired",
      }),
    ).resolves.toBeUndefined();

    expect(db.spies.values).toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
    expect(captureException).toHaveBeenCalledWith(deliveryError, {
      tags: { provider: "whoop", operation: "provider-issue-email" },
    });
  });

  it("alerts when a scheduled provider reaches two consecutive top-level failures", async () => {
    db = createMockDatabase({ executeResult: [{ consecutive_failures: "2" }] });

    await logSync(db.db, {
      providerId: "amazfit-zepp",
      dataType: "sync",
      status: "error",
      errorMessage: "access token expired",
      authFailureReason: "access_token_expired",
      userId: "user-123",
      origin: "scheduled",
    });

    expect(db.spies.execute).toHaveBeenCalledTimes(3);
    const fenceQuery = new PgDialect().sqlToQuery(db.spies.execute.mock.calls[0]?.[0]);
    expect(fenceQuery.sql).toContain("lock_and_reject_account_erasure_write");
    const lockQuery = new PgDialect().sqlToQuery(db.spies.execute.mock.calls[1]?.[0]);
    expect(lockQuery.sql).toContain("pg_advisory_xact_lock");
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      extra: {
        error_message: "access token expired",
        user_id: "user-123",
      },
      level: "warning",
      fingerprint: ["scheduled-provider-sync", "amazfit-zepp", "authorization"],
      tags: {
        consecutive_failures: "2",
        failure_kind: "authorization",
        operation: "scheduled-provider-sync",
        provider: "amazfit-zepp",
      },
    });
  });

  it("keeps a repeated typed access denial operational without a Sentry warning", async () => {
    db = createMockDatabase({ executeResult: [{ consecutive_failures: "2" }] });
    const denial = new ProviderAccessDeniedError(
      "Withings denied access to measurements (status 2555). Try again later.",
    );

    await logSync(db.db, {
      providerId: "withings",
      dataType: "sync",
      status: "error",
      errorMessage: denial.message,
      errorCauses: [denial],
      userId: "user-123",
      origin: "scheduled",
    });

    expect(db.spies.values).toHaveBeenCalledWith(
      expect.objectContaining({ errorMessage: denial.message, status: "error" }),
    );
    expect(providerSyncFailureKind(denial)).toBe("access_denied");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("keeps a repeated typed auth failure operational without a Sentry warning", async () => {
    db = createMockDatabase({ executeResult: [{ consecutive_failures: "2" }] });
    const authError = new AccessTokenExpiredError("Whoop");

    await logSync(db.db, {
      providerId: "whoop",
      dataType: "sync",
      status: "error",
      errorMessage: authError.message,
      errorCauses: [authError],
      authFailureReason: "access_token_expired",
      userId: "user-123",
      origin: "scheduled",
    });

    expect(captureException).not.toHaveBeenCalled();
  });

  it("keeps a repeated timeout-only aggregate operational without a Sentry warning", async () => {
    db = createMockDatabase({ executeResult: [{ consecutive_failures: "2" }] });
    const timeout = new ProviderRequestTimeoutError({ providerId: "provider", timeoutMs: 1000 });
    const aggregate = new AggregateError([timeout, timeout], "All requests timed out");

    await logSync(db.db, {
      providerId: "provider",
      dataType: "sync",
      status: "error",
      errorMessage: aggregate.message,
      errorCauses: [aggregate],
      userId: "user-123",
      origin: "scheduled",
    });

    expect(captureException).not.toHaveBeenCalled();
    expect(providerSyncFailureKind(aggregate)).toBe("timeout");
  });

  it("keeps a mixed timeout aggregate reportable at two scheduled failures", async () => {
    db = createMockDatabase({ executeResult: [{ consecutive_failures: "2" }] });
    const timeout = new ProviderRequestTimeoutError({ providerId: "provider", timeoutMs: 1000 });
    const aggregate = new AggregateError([timeout, new SyntaxError("Invalid JSON")], "mixed");

    await logSync(db.db, {
      providerId: "provider",
      dataType: "sync",
      status: "error",
      errorMessage: aggregate.message,
      errorCauses: [aggregate],
      userId: "user-123",
      origin: "scheduled",
    });

    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        level: "warning",
        tags: expect.objectContaining({ operation: "scheduled-provider-sync" }),
      }),
    );
  });

  it("fingerprints repeated distinct causes as mixed", async () => {
    db = createMockDatabase({ executeResult: [{ consecutive_failures: "2" }] });

    await logSync(db.db, {
      providerId: "provider",
      dataType: "sync",
      status: "error",
      errorMessage: "Provider failed",
      errorCauses: [
        new ProviderServiceUnavailableError({
          message: "Provider returned HTTP 503",
          providerId: "provider",
          statusCode: 503,
          responseBody: "unavailable",
        }),
        new SyntaxError("Invalid response JSON"),
      ],
      userId: "user-123",
      origin: "scheduled",
    });

    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: "warning",
      fingerprint: ["scheduled-provider-sync", "provider", "mixed"],
      tags: {
        provider: "provider",
        operation: "scheduled-provider-sync",
        consecutive_failures: "2",
        failure_kind: "mixed",
      },
      extra: { user_id: "user-123", error_message: "Provider failed" },
    });
  });

  it("fingerprints a legacy failure row without recorded causes as unknown", async () => {
    db = createMockDatabase({ executeResult: [{ consecutive_failures: "2" }] });

    await logSync(db.db, {
      providerId: "whoop",
      dataType: "sync",
      status: "error",
      errorMessage: "legacy failure",
      userId: "user-123",
      origin: "scheduled",
    });

    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: "warning",
      fingerprint: ["scheduled-provider-sync", "whoop", "unknown"],
      tags: {
        provider: "whoop",
        operation: "scheduled-provider-sync",
        consecutive_failures: "2",
        failure_kind: "unknown",
      },
      extra: { user_id: "user-123", error_message: "legacy failure" },
    });
  });

  it("does not escalate a repeated typed HTTP 5xx response to Sentry", async () => {
    db = createMockDatabase({ executeResult: [{ consecutive_failures: "2" }] });
    const errorCause = new Error("wrapped", {
      cause: new ProviderServiceUnavailableError({
        message: "Provider returned HTTP 503",
        providerId: "provider",
        statusCode: 503,
        responseBody: "unavailable",
      }),
    });

    await logSync(db.db, {
      providerId: "provider",
      dataType: "sync",
      status: "error",
      errorMessage: "Provider is unavailable",
      errorCauses: [errorCause],
      userId: "user-123",
      origin: "scheduled",
    });

    expect(db.spies.values).toHaveBeenCalledWith(
      expect.objectContaining({ errorMessage: "Provider is unavailable", status: "error" }),
    );
    expect(db.spies.values.mock.calls[0]?.[0]).not.toHaveProperty("errorCauses");
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    new ProviderServiceUnavailableError({
      message: "Provider returned HTTP 503",
      providerId: "provider",
      statusCode: 503,
      responseBody: "unavailable",
    }),
    new ProviderRequestTimeoutError({ providerId: "provider", timeoutMs: 1000 }),
    new ProviderStreamAbortedError("Kilter Board app sync failed: Connection aborted"),
  ])(
    "keeps the repeated-failure alert when $name is mixed with an unexpected cause",
    async (error) => {
      db = createMockDatabase({ executeResult: [{ consecutive_failures: "2" }] });

      await logSync(db.db, {
        providerId: "provider",
        dataType: "sync",
        status: "error",
        errorMessage: "Provider failed",
        errorCauses: [error, new SyntaxError("Invalid response JSON")],
        userId: "user-123",
        origin: "scheduled",
      });

      expect(captureException).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          level: "warning",
          tags: expect.objectContaining({ operation: "scheduled-provider-sync" }),
        }),
      );
    },
  );

  it("keeps repeated typed provider timeouts in sync status without a Sentry warning", async () => {
    db = createMockDatabase({ executeResult: [{ consecutive_failures: "2" }] });

    await logSync(db.db, {
      providerId: "provider",
      dataType: "sync",
      status: "error",
      errorMessage: "Provider request timed out",
      errorCauses: [
        new Error("Wrapped timeout", {
          cause: new ProviderRequestTimeoutError({ providerId: "provider", timeoutMs: 1000 }),
        }),
      ],
      userId: "user-123",
      origin: "scheduled",
    });

    expect(db.spies.values).toHaveBeenCalledWith(
      expect.objectContaining({ errorMessage: "Provider request timed out", status: "error" }),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("keeps repeated Kilter stream aborts in sync status without a Sentry warning", async () => {
    db = createMockDatabase({ executeResult: [{ consecutive_failures: "2" }] });
    const error = new ProviderStreamAbortedError(
      "Kilter Board app sync failed: Connection aborted",
    );

    await logSync(db.db, {
      providerId: "kilter",
      dataType: "sync",
      status: "error",
      errorMessage: error.message,
      errorCauses: [error],
      userId: "user-123",
      origin: "scheduled",
    });

    expect(db.spies.values).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "kilter",
        status: "error",
        errorMessage: error.message,
      }),
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([1, 3])("does not alert at consecutive-failure count %i", async (consecutiveFailures) => {
    db = createMockDatabase({
      executeResult: [{ consecutive_failures: String(consecutiveFailures) }],
    });

    await logSync(db.db, {
      providerId: "whoop",
      dataType: "sync",
      status: "error",
      userId: "user-123",
      origin: "scheduled",
    });

    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    { origin: "manual" as const, dataType: "sync", status: "error" as const },
    { origin: "scheduled" as const, dataType: "activities", status: "error" as const },
    { origin: "scheduled" as const, dataType: "sync", status: "success" as const },
  ])("does not query failure history for $origin $dataType $status logs", async (entry) => {
    await logSync(db.db, { providerId: "whoop", userId: "user-123", ...entry });
    const statements = db.spies.execute.mock.calls.map(
      ([query]) => new PgDialect().sqlToQuery(query).sql,
    );
    expect(statements).not.toContainEqual(expect.stringContaining("WITH ordered_attempts"));
    expect(captureException).not.toHaveBeenCalled();
  });

  it("does not report an alert when the failure-history query returns no row", async () => {
    await logSync(db.db, {
      providerId: "whoop",
      dataType: "sync",
      status: "error",
      userId: "user-123",
      origin: "scheduled",
    });
    expect(db.spies.execute).toHaveBeenCalledTimes(3);
    expect(captureException).not.toHaveBeenCalled();
  });

  it("rejects malformed failure-history rows", async () => {
    db = createMockDatabase({ executeResult: [{}] });
    await expect(
      logSync(db.db, {
        providerId: "whoop",
        dataType: "sync",
        status: "error",
        userId: "user-123",
        origin: "scheduled",
      }),
    ).rejects.toThrow("consecutive_failures");
    expect(captureException).not.toHaveBeenCalled();
  });

  it("inserts a success log entry with all fields", async () => {
    const entry: SyncLogEntry = {
      providerId: "wahoo",
      dataType: "activities",
      status: "success",
      recordCount: 42,
      durationMs: 1500,
      userId: "user-123",
      origin: "manual",
    };

    await logSync(db.db, entry);

    expect(db.spies.insert).toHaveBeenCalled();
    expect(db.spies.values).toHaveBeenCalledWith({
      providerId: "wahoo",
      dataType: "activities",
      status: "success",
      recordCount: 42,
      errorMessage: undefined,
      authFailureReason: undefined,
      degradationKind: undefined,
      durationMs: 1500,
      userId: "user-123",
      origin: "manual",
    });
  });

  it("inserts an error log entry with error message", async () => {
    const entry: SyncLogEntry = {
      providerId: "whoop",
      dataType: "sleep",
      status: "error",
      errorMessage: "API timeout",
      durationMs: 5000,
      userId: "user-456",
    };

    await logSync(db.db, entry);

    expect(db.spies.values).toHaveBeenCalledWith({
      providerId: "whoop",
      dataType: "sleep",
      status: "error",
      recordCount: 0,
      errorMessage: "API timeout",
      authFailureReason: undefined,
      degradationKind: undefined,
      durationMs: 5000,
      userId: "user-456",
      origin: "unknown",
    });
  });

  it("inserts a structured auth failure reason", async () => {
    const entry: SyncLogEntry = {
      providerId: "wahoo",
      dataType: "sync",
      status: "error",
      errorMessage: "Wahoo access token expired.",
      authFailureReason: "access_token_expired",
      userId: "user-123",
    };

    await logSync(db.db, entry);

    expect(db.spies.values).toHaveBeenCalledWith(
      expect.objectContaining({
        authFailureReason: "access_token_expired",
      }),
    );
  });

  it("inserts a degraded log entry with degradation kind", async () => {
    const entry: SyncLogEntry = {
      providerId: "whoop",
      dataType: "developer_workouts",
      status: "degraded",
      recordCount: 25,
      degradationKind: "pagination_stalled",
      errorMessage: "WHOOP returned a repeated workout cursor",
      userId: "user-123",
    };

    await logSync(db.db, entry);

    expect(db.spies.values).toHaveBeenCalledWith({
      providerId: "whoop",
      dataType: "developer_workouts",
      status: "degraded",
      recordCount: 25,
      errorMessage: "WHOOP returned a repeated workout cursor",
      authFailureReason: undefined,
      degradationKind: "pagination_stalled",
      durationMs: undefined,
      userId: "user-123",
      origin: "unknown",
    });
  });

  it("defaults recordCount to 0 when not provided", async () => {
    const entry: SyncLogEntry = {
      providerId: "wahoo",
      dataType: "activities",
      status: "success",
      userId: "user-123",
    };

    await logSync(db.db, entry);

    expect(db.spies.values).toHaveBeenCalledWith(expect.objectContaining({ recordCount: 0 }));
  });

  it("preserves non-zero recordCount", async () => {
    const entry: SyncLogEntry = {
      providerId: "wahoo",
      dataType: "activities",
      status: "success",
      recordCount: 15,
      userId: "user-123",
    };

    await logSync(db.db, entry);

    expect(db.spies.values).toHaveBeenCalledWith(expect.objectContaining({ recordCount: 15 }));
  });
});

describe("withSyncLog", () => {
  let db: ReturnType<typeof createMockDatabase>;

  beforeEach(() => {
    db = createMockDatabase();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("logs success and returns the result on success", async () => {
    const fn = vi.fn().mockResolvedValue({ recordCount: 10, result: "data" });

    const result = await withSyncLog(db.db, "wahoo", "activities", fn, "user-123");

    expect(result).toBe("data");
    expect(fn).toHaveBeenCalled();
    expect(db.spies.values).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "wahoo",
        dataType: "activities",
        status: "success",
        recordCount: 10,
      }),
    );
  });

  it("logs degraded when the operation returns a degradation", async () => {
    const fn = vi.fn().mockResolvedValue({
      recordCount: 10,
      result: "data",
      degradations: [
        {
          kind: "pagination_stalled",
          providerId: "whoop",
          stepName: "developer_workouts",
          message: "WHOOP returned a repeated workout cursor",
        },
      ],
    });

    const result = await withSyncLog(db.db, "whoop", "developer_workouts", fn, "user-123");

    expect(result).toBe("data");
    expect(db.spies.values).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "whoop",
        dataType: "developer_workouts",
        status: "degraded",
        recordCount: 10,
        errorMessage: "WHOOP returned a repeated workout cursor",
        degradationKind: "pagination_stalled",
      }),
    );
  });

  it("logs error and re-throws on failure", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("sync failed"));

    await expect(withSyncLog(db.db, "whoop", "sleep", fn, "user-123")).rejects.toThrow(
      "sync failed",
    );

    expect(db.spies.values).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "whoop",
        dataType: "sleep",
        status: "error",
        errorMessage: "sync failed",
        authFailureReason: undefined,
      }),
    );
  });

  it("records a terminal upstream response before a failed sync-log insert", async () => {
    vi.useRealTimers();
    const endpoint = "https://api.prod.whoop.com/developer/v2/activity/workout";
    const server = setupServer(http.get(endpoint, () => new HttpResponse(null, { status: 503 })));
    server.listen({ onUnhandledFrame: "error" });
    try {
      const fetchFn = createRateLimitAwareFetch(globalThis.fetch, { providerId: "whoop" });
      const upstream = await fetchFn(endpoint).catch((error: unknown) => error);
      expect(isRecordedUpstreamHttpServerError(upstream)).toBe(false);

      const insertFailure = new Error("Sync log insert failed");
      db.spies.values.mockRejectedValueOnce(insertFailure);
      await expect(
        withSyncLog(
          db.db,
          "whoop",
          "developer_workouts",
          async () => {
            throw upstream;
          },
          "user-123",
        ),
      ).rejects.toBe(insertFailure);
      expect(isRecordedUpstreamHttpServerError(upstream)).toBe(true);
    } finally {
      server.close();
    }
  });

  it("logs partial record counts on partial sync failure", async () => {
    const cause = new Error("page failed");
    const fn = vi.fn().mockRejectedValue(new PartialSyncError("activity: page failed", 3, cause));

    await expect(withSyncLog(db.db, "komoot", "activity", fn, "user-123")).rejects.toThrow(
      "activity: page failed",
    );

    expect(db.spies.values).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "komoot",
        dataType: "activity",
        status: "error",
        recordCount: 3,
        errorMessage: "activity: page failed",
      }),
    );
  });

  it("logs non-Error exceptions as strings", async () => {
    const fn = vi.fn().mockRejectedValue("string error");

    await expect(withSyncLog(db.db, "wahoo", "body", fn, "user-123")).rejects.toBe("string error");

    expect(db.spies.values).toHaveBeenCalledWith(
      expect.objectContaining({
        errorMessage: "string error",
      }),
    );
  });

  it("records durationMs in both success and error logs", async () => {
    vi.setSystemTime(new Date("2026-03-15T10:00:00Z"));

    const fn = vi.fn().mockImplementation(async () => {
      vi.advanceTimersByTime(500);
      return { recordCount: 1, result: "ok" };
    });

    await withSyncLog(db.db, "wahoo", "activities", fn, "user-123");

    expect(db.spies.values).toHaveBeenCalledWith(
      expect.objectContaining({
        durationMs: 500,
      }),
    );
  });

  it("records durationMs for error path", async () => {
    vi.setSystemTime(new Date("2026-03-15T10:00:00Z"));

    const fn = vi.fn().mockImplementation(async () => {
      vi.advanceTimersByTime(300);
      throw new Error("timeout");
    });

    await expect(withSyncLog(db.db, "whoop", "sleep", fn, "user-123")).rejects.toThrow("timeout");

    expect(db.spies.values).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "error",
        durationMs: 300,
      }),
    );
  });

  it("passes correct providerId and dataType on success", async () => {
    const fn = vi.fn().mockResolvedValue({ recordCount: 0, result: null });

    await withSyncLog(db.db, "strava", "body_composition", fn, "user-123");

    expect(db.spies.values).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "strava",
        dataType: "body_composition",
        status: "success",
      }),
    );
  });
});
