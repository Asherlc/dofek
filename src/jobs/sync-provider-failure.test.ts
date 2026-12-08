import {
  createRateLimitAwareFetch,
  ProviderRateLimitError,
  ProviderRequestTimeoutError,
  ProviderServiceUnavailableError,
} from "@dofek/provider-http/rate-limit";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncDatabase } from "../db/index.ts";
import { isRecordedUpstreamHttpServerError } from "../lib/upstream-http-metrics.ts";
import { AccessTokenExpiredError, ProviderAccessDeniedError } from "../providers/auth-errors.ts";
import { SyncWindow } from "../providers/sync-window.ts";
import type { SyncResult } from "../providers/types.ts";
import type { SyncJob } from "./queues.ts";

import {
  createMockJob,
  createMockProvider,
  MockJobDataSchema,
  mockAppendProcessingStageEvent,
  mockCaptureException,
  mockDb,
  mockEnqueueDebouncedPostSyncMaintenance,
  mockEnqueueDebouncedUserRefit,
  mockGetEnabledSyncProviders,
  mockLoggerError,
  mockLogSync,
  mockProviderQueueAdd,
  mockSyncDuration,
  mockSyncErrorsTotal,
  mockSyncOperationsTotal,
  processingOperationId,
  resetSyncMocks,
} from "./sync-test/test-helpers.ts";

const { SyncJobContext } = await import("./sync-job-context.ts");
const { SyncProcessingOperation } = await import("./sync-processing-operation.ts");
const { handleSyncProviderFailure, throwRetryableSyncResultError } = await import(
  "./sync-provider-failure.ts"
);
async function runSyncJob(job: SyncJob, db: SyncDatabase, signal?: AbortSignal) {
  const context = await SyncJobContext.create(job, db, signal);
  const providers = mockGetEnabledSyncProviders().filter(
    (provider) => !job.data.providerId || provider.id === job.data.providerId,
  );
  await context.initializeProviders(providers);
  for (const provider of providers) {
    const operation = await SyncProcessingOperation.start(job, db, provider);
    const startedAt = Date.now();
    try {
      const result = await provider.sync(context.createRun(provider));
      throwRetryableSyncResultError(result.errors);
    } catch (error) {
      await handleSyncProviderFailure(context, provider, operation, startedAt, error);
    }
  }
}

describe("sync-provider-failure", () => {
  beforeEach(resetSyncMocks);
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("records a terminal provider HTTP response without calling the exception reporter", async () => {
    const endpoint = "https://api.prod.whoop.com/developer/v2/activity/workout";
    const server = setupServer(
      http.get(endpoint, () => HttpResponse.text("Unavailable", { status: 503 })),
    );
    server.listen({ onUnhandledFrame: "error" });
    try {
      const fetchFn = createRateLimitAwareFetch(globalThis.fetch, { providerId: "whoop" });
      const failure = await fetchFn(endpoint).catch((error: unknown) => error);
      expect(isRecordedUpstreamHttpServerError(failure)).toBe(false);

      const provider = createMockProvider({
        id: "whoop",
        name: "WHOOP",
        sync: vi.fn().mockRejectedValue(failure),
      });
      mockGetEnabledSyncProviders.mockReturnValue([provider]);
      await runSyncJob(createMockJob({ providerId: "whoop" }), mockDb);

      expect(isRecordedUpstreamHttpServerError(failure)).toBe(true);
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });

  it("records push processing failures without prescribing a manual sync", async () => {
    const provider = createMockProvider({
      id: "garmin",
      name: "Garmin",
      pushOnly: true,
      sync: vi.fn().mockRejectedValue(new Error("Activity file could not be decoded")),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    await runSyncJob(createMockJob({ providerId: "garmin" }), mockDb);

    expect(mockAppendProcessingStageEvent.mock.calls.at(-1)?.[1]).toMatchObject({
      stage: "ingest",
      status: "failed",
      errorMessage: "Activity file could not be decoded",
    });
  });

  it.each([
    ["The activity attachment is missing.", "The activity attachment is missing."],
    [{ unexpected: "provider response" }, "Garmin data could not be processed."],
  ])("records a safe push outcome when rejection is %j", async (failure, expected) => {
    const provider = createMockProvider({
      id: "garmin",
      name: "Garmin",
      pushOnly: true,
      sync: vi.fn().mockRejectedValue(failure),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);
    await runSyncJob(createMockJob({ providerId: "garmin" }), mockDb);
    expect(mockAppendProcessingStageEvent.mock.calls.at(-1)?.[1]).toMatchObject({
      stage: "ingest",
      status: "failed",
      errorMessage: expected,
    });
  });

  it("bounds a retained push cause to the processing ledger's 500-character message limit", async () => {
    const prefix = "The activity export could not be read. ";
    const provider = createMockProvider({
      id: "garmin",
      name: "Garmin",
      pushOnly: true,
      sync: vi.fn().mockRejectedValue(new Error(prefix + "x".repeat(600))),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);
    await runSyncJob(createMockJob({ providerId: "garmin" }), mockDb);
    const event = mockAppendProcessingStageEvent.mock.calls.at(-1)?.[1];
    expect(event).toMatchObject({ errorMessage: expect.stringMatching(/^.{500}$/s) });
    expect(event).toMatchObject({
      errorMessage: expect.stringMatching(/^The activity export could not be read\. /),
    });
  });

  it.each([
    {
      message: "Garmin provider data deletion must complete before this notification can run",
      expected: "Garmin provider data deletion must complete before this notification can run",
    },
    {
      message: "Garmin download rejected: Authorization: Bearer private-value",
      expected: "Garmin download rejected: Authorization: Bearer [REDACTED]",
    },
    {
      message: "Activity download rejected: Bearer private-value",
      expected: "Activity download rejected: Bearer [REDACTED]",
    },
    {
      message: "Activity download rejected: Basic dXNlcjpwYXNz",
      expected: "Activity download rejected: Basic [REDACTED]",
    },
    {
      message: "Garmin download rejected: https://apis.garmin.com/file?access_token=private-value",
      expected: "Garmin download rejected: https://apis.garmin.com/file?[REDACTED]",
    },
    {
      message:
        "Failed query: SELECT secret FROM fitness.oauth_token\n    at query (/app/worker.ts:1)",
      expected: "Garmin data could not be processed.",
    },
  ])("retains a safe push failure cause for $message", async ({ message, expected }) => {
    const provider = createMockProvider({
      id: "garmin",
      name: "Garmin",
      pushOnly: true,
      sync: vi.fn().mockRejectedValue(new Error(message)),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    await runSyncJob(createMockJob({ providerId: "garmin" }), mockDb);

    expect(mockAppendProcessingStageEvent.mock.calls.at(-1)?.[1]).toMatchObject({
      stage: "ingest",
      status: "failed",
      errorMessage: expected,
    });
  });

  it("records provider rate-limit cooldown records and schedules a deterministic delayed retry", async () => {
    vi.setSystemTime(new Date("2026-06-02T12:00:00Z"));
    const provider = createMockProvider({
      id: "example",
      name: "Example",
      sync: vi.fn().mockRejectedValue(
        new ProviderRateLimitError({
          message: "Example API rate limit exceeded (429): limited",
          providerId: "example",
          statusCode: 429,
          responseBody: "limited",
          scope: "provider",
          retryAfterSeconds: 600,
        }),
      ),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    const job = createMockJob({ providerId: "example", userId: "user-1", sinceDays: 1 });
    await runSyncJob(job, mockDb);

    expect(mockProviderQueueAdd).toHaveBeenCalledWith(
      "sync",
      {
        providerId: "example",
        processingOperationIds: { example: processingOperationId },
        userId: "user-1",
        requestedAtIso: "2026-06-02T12:00:00.000Z",
        sinceDays: 1,
        sinceIso: "2026-06-01T00:00:00.000Z",
        untilIso: "2026-06-02T23:59:59.999Z",
      },
      expect.objectContaining({
        attempts: 288,
        delay: 600_000,
        jobId: expect.stringMatching(
          /^provider-rate-limit-example-provider-1780402200000-[a-f0-9]{24}$/,
        ),
      }),
    );
    expect(mockCaptureException).not.toHaveBeenCalledWith(
      expect.any(ProviderRateLimitError),
      expect.anything(),
    );

    // The rate-limited provider counts as completed (1/1 → 100%) and its status
    // is reported as running with the retry message.
    expect(job.updateProgress).toHaveBeenCalledWith({
      providers: {
        example: { status: "running", message: expect.stringContaining("retry scheduled") },
      },
      percentage: 100,
    });

    // The 429 is logged as an error with the provider's message and the elapsed
    // duration (0 under frozen time — guards against Date.now() + syncStart).
    expect(mockLogSync).toHaveBeenCalledWith(mockDb, {
      providerId: "example",
      dataType: "sync",
      status: "error",
      errorMessage: "Example API rate limit exceeded (429): limited",
      errorCauses: [expect.any(ProviderRateLimitError)],
      durationMs: 0,
      userId: "user-1",
      origin: "unknown",
    });

    // Metrics are tagged with the provider, not an empty options object.
    expect(mockSyncOperationsTotal.add).toHaveBeenCalledWith(1, {
      provider: "example",
      data_type: "sync",
      status: "error",
    });
    expect(mockSyncDuration.record).toHaveBeenCalledWith(0, {
      provider: "example",
      data_type: "sync",
    });
    expect(mockSyncErrorsTotal.add).toHaveBeenCalledWith(1, {
      provider: "example",
      data_type: "sync",
      failure_kind: "rate_limited",
      origin: "unknown",
    });
    vi.useRealTimers();
  });

  it("requeues a rate-limited run with the resolved absolute since timestamp", async () => {
    vi.setSystemTime(new Date("2026-06-02T12:00:00Z"));
    const provider = createMockProvider({
      id: "example",
      name: "Example",
      sync: vi.fn().mockRejectedValue(
        new ProviderRateLimitError({
          message: "Example API rate limit exceeded (429): limited",
          providerId: "example",
          statusCode: 429,
          responseBody: "limited",
          scope: "provider",
          retryAfterSeconds: 600,
        }),
      ),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    const job = createMockJob({ providerId: "example", userId: "user-1", sinceDays: 7 });
    await runSyncJob(job, mockDb);

    // The original run resolved a 7-day window ending at the end of the sync day.
    const expectedWindow = SyncWindow.lastDays(7, { now: new Date("2026-06-02T12:00:00Z") });
    const firstCall = mockProviderQueueAdd.mock.calls[0];
    expect(firstCall).toBeDefined();
    const requeuedData = MockJobDataSchema.parse(firstCall?.[1]);
    expect(requeuedData.sinceIso).toBe(expectedWindow.sinceIso);
    expect(requeuedData.untilIso).toBe(expectedWindow.untilIso);

    // The delayed retry resolves the same absolute window from persisted ISO timestamps.
    vi.setSystemTime(new Date("2026-06-02T12:30:00Z"));
    const retryProvider = createMockProvider({ id: "example", name: "Example" });
    mockGetEnabledSyncProviders.mockReturnValue([retryProvider]);
    await runSyncJob(createMockJob(requeuedData), mockDb);

    expect(retryProvider.sync).toHaveBeenCalledWith(
      expect.objectContaining({
        db: mockDb,
        window: expectedWindow,
        options: expect.objectContaining({
          onProgress: expect.any(Function),
          userId: "user-1",
        }),
      }),
    );
    vi.useRealTimers();
  });

  it("preserves a scheduled request anchor in a delayed rate-limit retry", async () => {
    vi.setSystemTime(new Date("2026-09-22T18:00:00.000Z"));
    const requestedAtIso = "2026-09-21T06:30:00.000Z";
    const provider = createMockProvider({
      id: "ziva",
      name: "Ziva",
      sync: vi.fn().mockRejectedValue(
        new ProviderRateLimitError({
          message: "Ziva API rate limit exceeded (429): limited",
          providerId: "ziva",
          statusCode: 429,
          responseBody: "limited",
          scope: "user",
          retryAfterSeconds: 600,
        }),
      ),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    await runSyncJob(
      createMockJob({
        origin: "scheduled",
        providerId: "ziva",
        requestedAtIso,
        sinceDays: 1,
      }),
      mockDb,
    );

    const requeuedData = MockJobDataSchema.parse(mockProviderQueueAdd.mock.calls[0]?.[1]);
    expect(requeuedData).toMatchObject({
      origin: "scheduled",
      providerId: "ziva",
      requestedAtIso,
      sinceIso: "2026-09-20T00:00:00.000Z",
      untilIso: "2026-09-21T23:59:59.999Z",
    });
    vi.useRealTimers();
  });

  it("schedules a delayed retry when a sync result returns a rate-limit error", async () => {
    vi.setSystemTime(new Date("2026-06-02T12:00:00Z"));
    const rateLimitError = new ProviderRateLimitError({
      message: "Example API rate limit exceeded (429): limited",
      providerId: "example",
      statusCode: 429,
      responseBody: "limited",
      scope: "provider",
      retryAfterSeconds: 600,
    });
    const provider = createMockProvider({
      id: "example",
      name: "Example",
      sync: vi.fn().mockResolvedValue({
        provider: "example",
        recordsSynced: 0,
        errors: [{ message: rateLimitError.message, cause: rateLimitError }],
        duration: 100,
      } satisfies SyncResult),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    const job = createMockJob({ providerId: "example", userId: "user-1", sinceDays: 1 });
    await runSyncJob(job, mockDb);

    expect(mockProviderQueueAdd).toHaveBeenCalledWith(
      "sync",
      expect.objectContaining({
        providerId: "example",
        userId: "user-1",
        sinceIso: "2026-06-01T00:00:00.000Z",
        untilIso: "2026-06-02T23:59:59.999Z",
      }),
      expect.objectContaining({
        delay: 600_000,
        jobId: expect.stringMatching(
          /^provider-rate-limit-example-provider-1780402200000-[a-f0-9]{24}$/,
        ),
      }),
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("reports a returned parsing failure when the same sync is deferred", async () => {
    vi.setSystemTime(new Date("2026-06-02T12:00:00Z"));
    const rateLimit = new ProviderRateLimitError({
      message: "Rate limited",
      providerId: "example",
      statusCode: 429,
      responseBody: "",
      scope: "provider",
      retryAfterSeconds: 600,
    });
    const parsingError = new SyntaxError("Invalid response JSON");
    const provider = createMockProvider({
      id: "example",
      name: "Example",
      sync: vi.fn().mockResolvedValue({
        provider: "example",
        recordsSynced: 0,
        errors: [
          { message: rateLimit.message, cause: rateLimit },
          { message: parsingError.message, cause: parsingError, context: { page: 2 } },
        ],
        duration: 100,
      } satisfies SyncResult),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    await runSyncJob(createMockJob({ providerId: "example" }), mockDb);

    expect(mockProviderQueueAdd).toHaveBeenCalledExactlyOnceWith(
      "sync",
      expect.objectContaining({ providerId: "example" }),
      expect.objectContaining({ delay: 600_000 }),
    );
    expect(mockLogSync).toHaveBeenCalledExactlyOnceWith(
      mockDb,
      expect.objectContaining({
        providerId: "example",
        status: "error",
        errorMessage: "Rate limited; Invalid response JSON",
        errorCauses: [rateLimit, parsingError],
      }),
    );
    const metricAttributes = { provider: "example", data_type: "sync", origin: "unknown" };
    expect(mockSyncErrorsTotal.add).toHaveBeenCalledTimes(2);
    expect(mockSyncErrorsTotal.add).toHaveBeenCalledWith(1, {
      ...metricAttributes,
      failure_kind: "rate_limited",
    });
    expect(mockSyncErrorsTotal.add).toHaveBeenCalledWith(1, {
      ...metricAttributes,
      failure_kind: "unknown",
    });
    expect(mockLoggerError).toHaveBeenCalledExactlyOnceWith(
      "[worker] Example sync error: Invalid response JSON",
    );
    expect(mockCaptureException).toHaveBeenCalledExactlyOnceWith(parsingError, {
      tags: { provider: "example" },
      extra: { page: 2 },
    });
  });

  it("logs errors to sync log when provider.sync throws", async () => {
    const error = new Error("API timeout");
    const provider = createMockProvider({
      id: "broken",
      name: "Broken",
      sync: vi.fn().mockRejectedValue(error),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    const progressSnapshots: Array<Record<string, unknown>> = [];
    const job = createMockJob();
    job.updateProgress.mockImplementation((data: Record<string, unknown>) => {
      progressSnapshots.push(structuredClone(data));
      return Promise.resolve();
    });

    // Should not throw — errors are caught per-provider
    await runSyncJob(job, mockDb);

    expect(mockAppendProcessingStageEvent).toHaveBeenCalledWith(mockDb, {
      operationId: processingOperationId,
      stage: "ingest",
      status: "failed",
      errorCode: "provider_sync_failed",
      errorMessage: "Broken could not be synced. Try the sync again later.",
      idempotencyKey: "worker-failed",
    });

    expect(mockLogSync).toHaveBeenCalledWith(
      mockDb,
      expect.objectContaining({
        providerId: "broken",
        dataType: "sync",
        status: "error",
        errorMessage: "API timeout",
        errorCauses: [error],
        durationMs: expect.any(Number),
        userId: "user-1",
        origin: "unknown",
      }),
    );

    // Verify error status was reported in progress with the error message
    const lastSnapshot = progressSnapshots[progressSnapshots.length - 1];
    expect(lastSnapshot).toEqual({
      providers: { broken: { status: "error", message: "API timeout" } },
      percentage: 100,
    });
  });

  it("reports thrown sync errors to Sentry", async () => {
    const thrownError = new Error("API timeout");
    const provider = createMockProvider({
      id: "broken",
      name: "Broken",
      sync: vi.fn().mockRejectedValue(thrownError),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    await runSyncJob(createMockJob(), mockDb);

    expect(mockCaptureException).toHaveBeenCalledWith(thrownError, {
      tags: { provider: "broken" },
    });
  });

  it("does not report thrown expired access token errors to Sentry", async () => {
    const expiredTokenError = new AccessTokenExpiredError("Wahoo");
    const provider = createMockProvider({
      id: "wahoo",
      name: "Wahoo",
      sync: vi.fn().mockRejectedValue(expiredTokenError),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    await runSyncJob(createMockJob(), mockDb);

    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockLogSync).toHaveBeenCalledWith(
      mockDb,
      expect.objectContaining({
        providerId: "wahoo",
        status: "error",
        errorMessage: expiredTokenError.message,
        authFailureReason: "access_token_expired",
      }),
    );
    expect(mockAppendProcessingStageEvent).toHaveBeenCalledWith(
      mockDb,
      expect.objectContaining({
        errorCode: "provider_auth_failed",
        errorMessage: "Wahoo authorization needs attention. Reconnect Wahoo, then try again.",
      }),
    );
  });

  it("keeps a typed access denial actionable without prescribing a reconnect", async () => {
    const denial = new ProviderAccessDeniedError(
      "theCrag denied logbook access (403). Check your API key.",
    );
    const provider = createMockProvider({
      id: "thecrag",
      name: "theCrag",
      sync: vi.fn().mockRejectedValue(denial),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    await runSyncJob(createMockJob({ providerId: "thecrag" }), mockDb);

    expect(mockAppendProcessingStageEvent).toHaveBeenCalledWith(
      mockDb,
      expect.objectContaining({
        stage: "ingest",
        status: "failed",
        errorCode: "provider_sync_failed",
        errorMessage: denial.message,
        idempotencyKey: "worker-failed",
      }),
    );
    expect(mockLogSync).toHaveBeenCalledWith(
      mockDb,
      expect.objectContaining({
        providerId: "thecrag",
        status: "error",
        errorMessage: denial.message,
        errorCauses: [denial],
        authFailureReason: undefined,
      }),
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockSyncErrorsTotal.add).toHaveBeenCalledWith(1, {
      provider: "thecrag",
      data_type: "sync",
      failure_kind: "access_denied",
      origin: "unknown",
    });
  });

  it("treats a 502 with a positive Retry-After as an ordinary outage rather than a deferral", async () => {
    vi.setSystemTime(new Date("2026-06-02T12:00:00Z"));
    const outage = new ProviderServiceUnavailableError({
      message: "Example API service unavailable (502): bad gateway",
      providerId: "example",
      statusCode: 502,
      responseBody: "bad gateway",
      retryAfterSeconds: 600,
    });
    const provider = createMockProvider({
      id: "example",
      name: "Example",
      sync: vi.fn().mockRejectedValue(outage),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);
    const job = createMockJob({ providerId: "example" });

    await runSyncJob(job, mockDb);

    expect(mockProviderQueueAdd).not.toHaveBeenCalled();
    expect(job.updateProgress).toHaveBeenCalledWith({
      providers: { example: { status: "error", message: outage.message } },
      percentage: 100,
    });
    expect(mockAppendProcessingStageEvent).toHaveBeenCalledWith(
      mockDb,
      expect.objectContaining({
        errorCode: "provider_sync_failed",
        errorMessage: "Example could not be synced. Try the sync again later.",
        idempotencyKey: "worker-failed",
      }),
    );
    expect(mockLogSync).toHaveBeenCalledWith(
      mockDb,
      expect.objectContaining({
        providerId: "example",
        status: "error",
        errorMessage: outage.message,
        errorCauses: [outage],
      }),
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("rethrows retryable infrastructure errors so BullMQ retries the same job", async () => {
    const infraError = new Error("FATAL: the database system is in recovery mode");
    const provider = createMockProvider({
      id: "example",
      name: "Example",
      sync: vi.fn().mockRejectedValue(infraError),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    const job = createMockJob({ providerId: "example" });

    await expect(runSyncJob(job, mockDb)).rejects.toThrow("database system is in recovery mode");

    expect(mockCaptureException).toHaveBeenCalledWith(infraError, {
      tags: { provider: "example", retryable: "true" },
      level: "warning",
    });
    expect(mockLogSync).not.toHaveBeenCalled();
    expect(mockSyncErrorsTotal.add).toHaveBeenCalledWith(1, {
      provider: "example",
      data_type: "sync",
      failure_kind: "infrastructure",
      origin: "unknown",
    });
    expect(mockEnqueueDebouncedPostSyncMaintenance).not.toHaveBeenCalled();
    expect(mockEnqueueDebouncedUserRefit).not.toHaveBeenCalled();
  });

  it("rethrows retryable infrastructure errors returned in sync results", async () => {
    const cause = Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
    const fetchError = new TypeError("fetch failed", { cause });
    const provider = createMockProvider({
      id: "withings",
      name: "Withings",
      sync: vi.fn().mockResolvedValue({
        provider: "withings",
        recordsSynced: 0,
        errors: [{ message: "metric_stream: fetch failed", cause: fetchError }],
        duration: 50,
      }),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    await expect(runSyncJob(createMockJob({ providerId: "withings" }), mockDb)).rejects.toThrow(
      "fetch failed",
    );

    expect(mockCaptureException).toHaveBeenCalledWith(fetchError, {
      tags: { provider: "withings", retryable: "true" },
      level: "warning",
    });
    expect(mockLogSync).not.toHaveBeenCalled();
  });

  it.each([500, 502, 503, 504, 525, 599, "timeout"])(
    "retries OpenBeta %s without per-attempt Sentry alerts",
    async (status) => {
      const error =
        status === "timeout"
          ? new ProviderRequestTimeoutError({ providerId: "openbeta", timeoutMs: 120_000 })
          : new ProviderServiceUnavailableError({
              providerId: "openbeta",
              statusCode: Number(status),
              message: "upstream unavailable",
              responseBody: "unavailable",
            });
      const provider = createMockProvider({
        id: "openbeta",
        name: "OpenBeta",
        sync: vi.fn().mockRejectedValue(error),
      });
      mockGetEnabledSyncProviders.mockReturnValue([provider]);
      const job = createMockJob({ providerId: "openbeta" });

      await expect(runSyncJob(job, mockDb)).rejects.toBe(error);
      expect(job.updateProgress).toHaveBeenLastCalledWith({
        providers: { openbeta: { status: "running", message: "Service unavailable; retrying" } },
        percentage: 0,
      });
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(mockLogSync).not.toHaveBeenCalled();
      expect(mockEnqueueDebouncedPostSyncMaintenance).not.toHaveBeenCalled();
    },
  );

  it.each([500, 525, 599])(
    "records OpenBeta HTTP %s retry exhaustion with telemetry",
    async (statusCode) => {
      const error = new ProviderServiceUnavailableError({
        providerId: "openbeta",
        statusCode,
        message: "upstream unavailable",
        responseBody: "unavailable",
      });
      mockGetEnabledSyncProviders.mockReturnValue([
        createMockProvider({
          id: "openbeta",
          name: "OpenBeta",
          sync: vi.fn().mockRejectedValue(error),
        }),
      ]);
      const job = createMockJob({ providerId: "openbeta" });
      job.attemptsMade = 287;

      await expect(runSyncJob(job, mockDb)).rejects.toBe(error);
      expect(job.updateProgress).toHaveBeenLastCalledWith({
        providers: {
          openbeta: {
            status: "error",
            message:
              "OpenBeta is unavailable and automatic retries were exhausted. Try syncing again later.",
          },
        },
        percentage: 100,
      });
      expect(mockLogSync).toHaveBeenCalledWith(
        mockDb,
        expect.objectContaining({ providerId: "openbeta", status: "error" }),
      );
      expect(mockAppendProcessingStageEvent).toHaveBeenCalledWith(
        mockDb,
        expect.objectContaining({ stage: "ingest", status: "failed" }),
      );
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(mockEnqueueDebouncedPostSyncMaintenance).not.toHaveBeenCalled();
      expect(mockSyncErrorsTotal.add).toHaveBeenCalledWith(1, {
        provider: "openbeta",
        data_type: "sync",
        failure_kind: "service_unavailable",
        origin: "unknown",
      });
      expect(mockSyncOperationsTotal.add).toHaveBeenCalledWith(1, {
        provider: "openbeta",
        data_type: "sync",
        status: "error",
      });
      expect(mockSyncDuration.record).toHaveBeenCalledWith(expect.any(Number), {
        provider: "openbeta",
        data_type: "sync",
      });
    },
  );

  it.each([0, 286])(
    "retries Zepp HTTP500 when attemptsMade=%s without Sentry capture",
    async (attemptsMade) => {
      const serviceUnavailableError = new ProviderServiceUnavailableError({
        message: "Zepp API service unavailable (500): upstream outage",
        providerId: "amazfit-zepp",
        statusCode: 500,
        responseBody: "upstream outage",
      });
      const provider = createMockProvider({
        id: "amazfit-zepp",
        name: "Amazfit/Zepp",
        sync: vi.fn().mockRejectedValue(serviceUnavailableError),
      });
      mockGetEnabledSyncProviders.mockReturnValue([provider]);

      const job = createMockJob({ providerId: "amazfit-zepp" });
      job.attemptsMade = attemptsMade;

      await expect(runSyncJob(job, mockDb)).rejects.toBe(serviceUnavailableError);

      expect(job.updateProgress).toHaveBeenLastCalledWith({
        providers: {
          "amazfit-zepp": { status: "running", message: "Service unavailable; retrying" },
        },
        percentage: 0,
      });
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(mockLogSync).not.toHaveBeenCalled();
      expect(mockEnqueueDebouncedPostSyncMaintenance).not.toHaveBeenCalled();
      expect(mockEnqueueDebouncedUserRefit).not.toHaveBeenCalled();
    },
  );

  it.each([
    { attemptsMade: 287, attempts: 288 },
    { attemptsMade: 0, attempts: undefined },
    { attemptsMade: 0, attempts: 1 },
  ])("records terminal Zepp HTTP500 with retry policy %j", async ({ attemptsMade, attempts }) => {
    const error = new ProviderServiceUnavailableError({
      providerId: "amazfit-zepp",
      statusCode: 500,
      message: "Zepp unavailable",
      responseBody: "outage",
    });
    mockGetEnabledSyncProviders.mockReturnValue([
      createMockProvider({
        id: "amazfit-zepp",
        name: "Amazfit/Zepp",
        sync: vi.fn().mockRejectedValue(error),
      }),
    ]);
    const job = {
      ...createMockJob({ providerId: "amazfit-zepp" }),
      attemptsMade,
      opts: { attempts },
    };
    const message =
      "Amazfit/Zepp is unavailable and automatic retries were exhausted. Try syncing again later.";
    await expect(runSyncJob(job, mockDb)).rejects.toBe(error);
    expect(job.updateProgress).toHaveBeenLastCalledWith({
      providers: { "amazfit-zepp": { status: "error", message } },
      percentage: 100,
    });
    expect(mockAppendProcessingStageEvent).toHaveBeenCalledWith(
      mockDb,
      expect.objectContaining({
        stage: "ingest",
        status: "failed",
        errorCode: "provider_sync_failed",
        errorMessage: message,
      }),
    );
    expect(mockLogSync).toHaveBeenCalledWith(
      mockDb,
      expect.objectContaining({
        providerId: "amazfit-zepp",
        status: "error",
        errorMessage: message,
      }),
    );
    expect(mockSyncOperationsTotal.add).toHaveBeenCalledWith(1, {
      provider: "amazfit-zepp",
      data_type: "sync",
      status: "error",
    });
    expect(mockSyncErrorsTotal.add).toHaveBeenCalledWith(1, {
      provider: "amazfit-zepp",
      data_type: "sync",
      failure_kind: "service_unavailable",
      origin: "unknown",
    });
    expect(mockCaptureException).not.toHaveBeenCalled(); // Terminal failed event owns the alert.
  });

  it("records a non-Zepp HTTP 500 service outage without retrying or reporting it to Sentry", async () => {
    const serviceUnavailableError = new ProviderServiceUnavailableError({
      message: "Zwift API service unavailable (500): upstream outage",
      providerId: "zwift",
      statusCode: 500,
      responseBody: "upstream outage",
    });
    const provider = createMockProvider({
      id: "zwift",
      name: "Zwift",
      sync: vi.fn().mockRejectedValue(serviceUnavailableError),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    await runSyncJob(createMockJob({ providerId: "zwift" }), mockDb);

    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockSyncOperationsTotal.add).toHaveBeenCalledWith(1, {
      provider: "zwift",
      data_type: "sync",
      status: "error",
    });
    expect(mockSyncErrorsTotal.add).toHaveBeenCalledWith(1, {
      provider: "zwift",
      data_type: "sync",
      failure_kind: "service_unavailable",
      origin: "unknown",
    });
  });

  it.each(["thrown", "returned"])("defers a %s 503 with explicit retry guidance", async (mode) => {
    vi.setSystemTime(new Date("2026-06-02T12:00:00Z"));
    const unavailable = new ProviderServiceUnavailableError({
      message: "Example is unavailable",
      providerId: "example",
      statusCode: 503,
      responseBody: "",
      retryAfterSeconds: 600,
    });
    const provider = createMockProvider({
      id: "example",
      name: "Example",
      sync:
        mode === "thrown"
          ? vi.fn().mockRejectedValue(unavailable)
          : vi.fn().mockResolvedValue({
              errors: [{ message: unavailable.message, cause: unavailable }],
            }),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);
    const job = createMockJob({ providerId: "example" });

    await runSyncJob(job, mockDb);

    expect(mockProviderQueueAdd).toHaveBeenCalledWith(
      "sync",
      expect.objectContaining({ providerId: "example" }),
      expect.objectContaining({ delay: 600_000 }),
    );
    expect(job.updateProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        providers: {
          example: {
            status: "running",
            message: "Service unavailable; retry scheduled for 2026-06-02T12:10:00.000Z",
          },
        },
      }),
    );
  });

  it.each([false, true])(
    "keeps both scopes when rate limits and outages arrive together (reverse=%s)",
    async (reverse) => {
      vi.setSystemTime(new Date("2026-06-02T12:00:00Z"));
      const outages = new ProviderServiceUnavailableError({
        providerId: "example",
        statusCode: 503,
        message: "Service unavailable",
        responseBody: "",
        scope: "user",
        retryAfterSeconds: 60,
      });
      const limited = new ProviderRateLimitError({
        providerId: "example",
        statusCode: 429,
        message: "Rate limited",
        responseBody: "",
        scope: "provider",
        retryAfterSeconds: 600,
      });
      const errors = (reverse ? [limited, outages] : [outages, limited]).map((cause) => ({
        cause,
        message: cause.message,
      }));
      const provider = createMockProvider({
        id: "example",
        sync: vi.fn().mockResolvedValue({ errors }),
      });
      mockGetEnabledSyncProviders.mockReturnValue([provider]);

      await runSyncJob(createMockJob({ providerId: "example" }), mockDb);

      expect(mockProviderQueueAdd).toHaveBeenCalledExactlyOnceWith(
        "sync",
        expect.anything(),
        expect.objectContaining({ delay: 600_000 }),
      );
      expect(mockSyncErrorsTotal.add).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ failure_kind: "rate_limited" }),
      );
      expect(mockSyncErrorsTotal.add).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ failure_kind: "service_unavailable" }),
      );
      const { providerRateLimitCooldownStore } = await import("./provider-rate-limit-cooldown.ts");
      await expect(
        providerRateLimitCooldownStore.getActive("example", "another-owner"),
      ).resolves.toMatchObject({ expiresAt: new Date("2026-06-02T12:10:00Z") });
    },
  );

  it("records a Zepp HTTP 503 service outage without retrying or reporting it to Sentry", async () => {
    const serviceUnavailableError = new ProviderServiceUnavailableError({
      message: "Zepp API service unavailable (503): upstream outage",
      providerId: "amazfit-zepp",
      statusCode: 503,
      responseBody: "upstream outage",
    });
    const provider = createMockProvider({
      id: "amazfit-zepp",
      name: "Amazfit/Zepp",
      sync: vi.fn().mockRejectedValue(serviceUnavailableError),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    await runSyncJob(createMockJob({ providerId: "amazfit-zepp" }), mockDb);

    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockSyncOperationsTotal.add).toHaveBeenCalledWith(1, {
      provider: "amazfit-zepp",
      data_type: "sync",
      status: "error",
    });
    expect(mockSyncErrorsTotal.add).toHaveBeenCalledWith(1, {
      provider: "amazfit-zepp",
      data_type: "sync",
      failure_kind: "service_unavailable",
      origin: "unknown",
    });
  });

  it("reports an untyped Zepp HTTP 500 error instead of retrying it", async () => {
    const lookalikeError = Object.assign(new Error("Zepp API returned 500"), {
      providerId: "amazfit-zepp",
      statusCode: 500,
    });
    const provider = createMockProvider({
      id: "amazfit-zepp",
      name: "Amazfit/Zepp",
      sync: vi.fn().mockRejectedValue(lookalikeError),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    await runSyncJob(createMockJob({ providerId: "amazfit-zepp" }), mockDb);

    expect(mockCaptureException).toHaveBeenCalledWith(lookalikeError, {
      tags: { provider: "amazfit-zepp" },
    });
    expect(mockSyncOperationsTotal.add).toHaveBeenCalledWith(1, {
      provider: "amazfit-zepp",
      data_type: "sync",
      status: "error",
    });
  });

  it("records metrics without reporting thrown provider outages to Sentry", async () => {
    const outage = new ProviderServiceUnavailableError({
      message: "zwift API service unavailable (503)",
      providerId: "zwift",
      statusCode: 503,
      responseBody: "Service Unavailable",
    });
    const provider = createMockProvider({
      id: "zwift",
      name: "Zwift",
      sync: vi.fn().mockRejectedValue(outage),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    await runSyncJob(createMockJob(), mockDb);

    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockSyncOperationsTotal.add).toHaveBeenCalledWith(1, {
      provider: "zwift",
      data_type: "sync",
      status: "error",
    });
    expect(mockSyncErrorsTotal.add).toHaveBeenCalledWith(1, {
      provider: "zwift",
      data_type: "sync",
      failure_kind: "service_unavailable",
      origin: "unknown",
    });
  });

  it("does not report provider outages wrapped in an error cause chain", async () => {
    const outage = new ProviderServiceUnavailableError({
      message: "zwift API service unavailable (503)",
      providerId: "zwift",
      statusCode: 503,
      responseBody: "Service Unavailable",
    });
    const provider = createMockProvider({
      id: "zwift",
      name: "Zwift",
      sync: vi.fn().mockRejectedValue(new Error("activity sync failed", { cause: outage })),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    await runSyncJob(createMockJob(), mockDb);

    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockSyncErrorsTotal.add).toHaveBeenCalledWith(1, {
      provider: "zwift",
      data_type: "sync",
      failure_kind: "service_unavailable",
      origin: "unknown",
    });
  });

  it("reports non-outage errors with a cyclic cause chain", async () => {
    const cycle = new Error("activity sync failed");
    cycle.cause = cycle;
    const provider = createMockProvider({
      id: "zwift",
      name: "Zwift",
      sync: vi.fn().mockRejectedValue(cycle),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    await runSyncJob(createMockJob(), mockDb);

    expect(mockCaptureException).toHaveBeenCalledWith(cycle, {
      tags: { provider: "zwift" },
    });
  });

  it("emits sync error metrics when sync throws", async () => {
    const provider = createMockProvider({
      id: "broken",
      name: "Broken",
      sync: vi.fn().mockRejectedValue(new Error("API timeout")),
    });
    mockGetEnabledSyncProviders.mockReturnValue([provider]);

    await runSyncJob(createMockJob(), mockDb);

    expect(mockSyncOperationsTotal.add).toHaveBeenCalledWith(1, {
      provider: "broken",
      data_type: "sync",
      status: "error",
    });
    expect(mockSyncDuration.record).toHaveBeenCalledWith(expect.any(Number), {
      provider: "broken",
      data_type: "sync",
    });
    expect(mockSyncErrorsTotal.add).toHaveBeenCalledWith(1, {
      provider: "broken",
      data_type: "sync",
      failure_kind: "unknown",
      origin: "unknown",
    });
  });
});
