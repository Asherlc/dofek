import "./worker-test/test-helpers.ts";
import { CatalogueSearchError } from "@dofek/climbing-catalogue";
import {
  ProviderRequestTimeoutError,
  ProviderServiceUnavailableError,
} from "@dofek/provider-http/rate-limit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WHOOP_ALARM_QUEUE } from "./enqueue-whoop-alarm.ts";
import {
  APPLE_HEALTH_IMPORT_VALIDATION_ERROR_NAME,
  STRONG_CSV_IMPORT_VALIDATION_ERROR_NAME,
} from "./import-validation-error.ts";
import { WhoopAlarmNetworkFailure } from "./process-whoop-alarm-job.ts";
import {
  ACTIVITY_DELETE_ANALYTICS_QUEUE,
  EXPORT_QUEUE,
  POST_SYNC_QUEUE,
  providerSyncQueueName,
  SYNC_QUEUE,
} from "./queues.ts";
import { attachWorkerEvents } from "./worker-events.ts";
import { createWorkerQueues } from "./worker-queues.ts";
import {
  getFitWorkerFailedHandler,
  getProviderDataDeletionRedriveHandler,
  getQueueWorkerHandler,
  getWorkerFailedHandler,
  getWorkerHandler,
  hoisted,
  mockAddJobLog,
  workerQueueDependencies,
} from "./worker-test/test-helpers.ts";

const dependencies = await workerQueueDependencies();
const queues = createWorkerQueues(dependencies);
attachWorkerEvents(queues.allWorkers, dependencies.db, queues.providerDataDeletionWorker);

describe("worker events", () => {
  it("failed event handler reports to Sentry and logs the error", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();

    const error = new Error("test failure");
    getWorkerHandler("failed")(undefined, error);

    expect(Sentry.captureException).toHaveBeenCalledWith(error);
    expect(logger.error).toHaveBeenCalledWith("[worker] Job failed: test failure");
  });

  it("failed event handler appends the detailed cause to the BullMQ job log", async () => {
    mockAddJobLog.mockClear();
    mockAddJobLog.mockResolvedValue(1);
    const failedJob = { attemptsMade: 1, opts: {}, id: "failed-fit-1" };

    getWorkerHandler("failed")(failedJob, new Error("invalid timestamp in activity.fit"));
    await vi.waitFor(() => {
      expect(mockAddJobLog).toHaveBeenCalledWith(
        expect.objectContaining({ name: "sync-strava" }),
        "failed-fit-1",
        "[error] BullMQ job failed: queue=sync-strava jobId=failed-fit-1 cause=invalid timestamp in activity.fit",
        100,
      );
    });
  });

  it.each([
    { unrecoverable: false, attempts: 1 },
    { unrecoverable: true, attempts: 3 },
    { unrecoverable: false, attempts: undefined },
    { unrecoverable: false, attempts: 0 },
  ])(
    "reports an automatically removed failure without writing to its deleted job (unrecoverable=$unrecoverable, attempts=$attempts)",
    async ({ unrecoverable, attempts }) => {
      const Sentry = await import("@sentry/node");
      const { UnrecoverableError } = await import("bullmq");
      const { logger } = await import("../logger.ts");
      vi.mocked(Sentry.captureException).mockClear();
      vi.mocked(logger.error).mockClear();
      mockAddJobLog.mockClear();
      const error = unrecoverable
        ? new UnrecoverableError("catalogue failed")
        : new Error("catalogue failed");

      getWorkerHandler("failed")(
        {
          id: "removed-catalogue-job",
          attemptsMade: 1,
          opts: { removeOnFail: true, attempts },
        },
        error,
      );

      expect(Sentry.captureException).toHaveBeenCalledWith(error);
      expect(logger.error).toHaveBeenCalledWith("[worker] Job failed: catalogue failed");
      expect(mockAddJobLog).not.toHaveBeenCalled();
    },
  );

  it("keeps job failure logs while an automatically removed job still has retries", () => {
    mockAddJobLog.mockClear();
    getWorkerHandler("failed")(
      { id: "retrying-catalogue-job", attemptsMade: 1, opts: { removeOnFail: true, attempts: 3 } },
      new Error("catalogue failed"),
    );
    expect(mockAddJobLog).toHaveBeenCalledWith(
      expect.objectContaining({ name: "sync-strava" }),
      "retrying-catalogue-job",
      "[error] BullMQ job failed: queue=sync-strava jobId=retrying-catalogue-job cause=catalogue failed",
      100,
    );
  });

  it("sanitizes account erasure job failures across Sentry, logs, and BullMQ", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    const privateRequestId = "10000000-0000-4000-8000-000000001994";
    const privateFailure = new Error("Processor rejected private@example.com");
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();
    mockAddJobLog.mockClear();

    getQueueWorkerHandler("account-erasure-queue", "failed")(
      { id: privateRequestId },
      privateFailure,
    );

    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Account erasure job failed",
      }),
      {
        tags: {
          bullmqEvent: "failed",
          queue: "account-erasure-queue",
        },
      },
    );
    expect(logger.error).toHaveBeenCalledWith("[worker] Account erasure job failed");
    expect(mockAddJobLog).not.toHaveBeenCalled();
    const capturedMessages = vi
      .mocked(Sentry.captureException)
      .mock.calls.map(([error]) => (error instanceof Error ? error.message : String(error)))
      .join("\n");
    const loggedMessages = vi.mocked(logger.error).mock.calls.flat().map(String).join("\n");
    expect(`${capturedMessages}\n${loggedMessages}`).not.toContain(privateRequestId);
    expect(`${capturedMessages}\n${loggedMessages}`).not.toContain("private@example.com");
  });

  it("skips Sentry and BullMQ failure log for the typed WHOOP alarm network wrapper only on the WHOOP queue", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();
    mockAddJobLog.mockClear();

    getQueueWorkerHandler(WHOOP_ALARM_QUEUE, "failed")(
      { id: "whoop-alarm-1", attemptsMade: 1, opts: {} },
      new WhoopAlarmNetworkFailure(),
    );

    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expect(mockAddJobLog).not.toHaveBeenCalled();
  });

  it("reports a non-wrapper WHOOP queue failure normally", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();

    const error = new Error("WHOOP alarm failed unexpectedly");
    getQueueWorkerHandler(WHOOP_ALARM_QUEUE, "failed")(
      { id: "whoop-alarm-2", attemptsMade: 1, opts: {} },
      error,
    );

    expect(Sentry.captureException).toHaveBeenCalledWith(error);
    expect(logger.error).toHaveBeenCalledWith(
      "[worker] Job failed: WHOOP alarm failed unexpectedly",
    );
  });

  it("sanitizes account erasure stalled, lock, and worker errors", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    const privateRequestId = "20000000-0000-4000-8000-000000001994";
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();
    mockAddJobLog.mockClear();

    getQueueWorkerHandler("account-erasure-queue", "stalled")(privateRequestId, "active");
    getQueueWorkerHandler("account-erasure-queue", "lockRenewalFailed")([privateRequestId]);
    getQueueWorkerHandler(
      "account-erasure-queue",
      "error",
    )(new Error("Redis rejected private@example.com"));

    const capturedMessages = vi
      .mocked(Sentry.captureException)
      .mock.calls.map(([error]) => (error instanceof Error ? error.message : String(error)));
    expect(capturedMessages).toEqual([
      "Account erasure BullMQ job stalled",
      "Account erasure BullMQ lock renewal failed",
      "Account erasure worker error",
    ]);
    expect(vi.mocked(logger.error).mock.calls).toEqual([
      ["[worker] Account erasure BullMQ job stalled"],
      ["[worker] Account erasure BullMQ lock renewal failed"],
      ["[worker] Account erasure worker error"],
    ]);
    expect(mockAddJobLog).not.toHaveBeenCalled();
    expect(capturedMessages.join("\n")).not.toContain(privateRequestId);
    expect(capturedMessages.join("\n")).not.toContain("private@example.com");
  });

  it("reports a failed-event BullMQ job-log write failure", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    const logError = new Error("job log Redis unavailable");
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();
    mockAddJobLog.mockRejectedValueOnce(logError);

    getWorkerHandler("failed")(
      { attemptsMade: 1, opts: {}, id: "failed-fit-log-1" },
      new Error("invalid FIT"),
    );

    await vi.waitFor(() => {
      expect(Sentry.captureException).toHaveBeenCalledWith(logError, {
        tags: { bullmqEvent: "failed", queue: "sync-strava" },
        extra: { jobId: "failed-fit-log-1", operation: "addJobLog" },
      });
    });
    expect(logger.error).toHaveBeenCalledWith(
      "[worker] Failed to append failed job log: queue=sync-strava jobId=failed-fit-log-1: Error: job log Redis unavailable",
    );
  });

  it.each([1, 287])(
    "logs Zepp HTTP500 attempt %s as retrying without Sentry capture",
    async (attemptsMade) => {
      const Sentry = await import("@sentry/node");
      const { logger } = await import("../logger.ts");
      vi.mocked(Sentry.captureException).mockClear();
      vi.mocked(logger.warn).mockClear();

      const error = new ProviderServiceUnavailableError({
        message: "Zepp API service unavailable (500): upstream outage",
        providerId: "amazfit-zepp",
        statusCode: 500,
        responseBody: "upstream outage",
      });
      getWorkerHandler("failed")({ attemptsMade, opts: { attempts: 288 } }, error);

      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "[worker] Job retrying after provider service unavailable: Zepp API service unavailable (500): upstream outage",
      );
    },
  );

  it.each([
    undefined,
    { attemptsMade: 288, opts: { attempts: 288 } },
    { attemptsMade: 1, opts: {} },
    { attemptsMade: 1, opts: { attempts: 1 } },
  ])("keeps terminal Zepp HTTP500 out of Sentry on a sync queue: %j", async (job) => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();
    vi.mocked(logger.warn).mockClear();
    const error = new ProviderServiceUnavailableError({
      providerId: "amazfit-zepp",
      statusCode: 500,
      message: "Zepp unavailable",
      responseBody: "outage",
    });
    getWorkerHandler("failed")(job, error);
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(`[worker] Job failed: ${error.message}`);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([504, "timeout"])(
    "keeps retrying OpenBeta %s observable without Sentry alerts",
    async (status) => {
      const Sentry = await import("@sentry/node");
      const { logger } = await import("../logger.ts");
      vi.mocked(Sentry.captureException).mockClear();
      vi.mocked(logger.warn).mockClear();
      const error =
        status === "timeout"
          ? new ProviderRequestTimeoutError({ providerId: "openbeta", timeoutMs: 120_000 })
          : new ProviderServiceUnavailableError({
              providerId: "openbeta",
              statusCode: 504,
              message: "upstream timeout",
              responseBody: "timeout",
            });

      getWorkerHandler("failed")({ attemptsMade: 1, opts: { attempts: 288 } }, error);

      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("retrying"));
    },
  );

  it("keeps exhausted OpenBeta retries out of Sentry on a sync queue", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();
    const error = new ProviderServiceUnavailableError({
      providerId: "openbeta",
      statusCode: 504,
      message: "upstream timeout",
      responseBody: "timeout",
    });

    getWorkerHandler("failed")({ attemptsMade: 288, opts: { attempts: 288 } }, error);

    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(`[worker] Job failed: ${error.message}`);
  });

  it.each([undefined, { attemptsMade: 1, opts: {} }, { attemptsMade: 2, opts: { attempts: 2 } }])(
    "keeps provider timeout job failures visible in logs without alerting: %j",
    async (job) => {
      const Sentry = await import("@sentry/node");
      const { logger } = await import("../logger.ts");
      vi.mocked(Sentry.captureException).mockClear();
      vi.mocked(logger.error).mockClear();
      const error = new ProviderRequestTimeoutError({ providerId: "kaya", timeoutMs: 120_000 });
      getWorkerHandler("failed")(job, error);
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(`[worker] Job failed: ${error.message}`);
    },
  );

  it("reports locally constructed provider service-unavailable errors on a non-sync worker", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    const error = new ProviderServiceUnavailableError({
      message: "Zwift API service unavailable (503): upstream outage",
      providerId: "zwift",
      statusCode: 503,
      responseBody: "upstream outage",
    });
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();

    getQueueWorkerHandler(EXPORT_QUEUE, "failed")(undefined, error);

    expect(Sentry.captureException).toHaveBeenCalledWith(error);
    expect(logger.error).toHaveBeenCalledWith(
      "[worker] Job failed: Zwift API service unavailable (503): upstream outage",
    );
  });

  it("reports unexpected sync job failures to Sentry", async () => {
    const Sentry = await import("@sentry/node");
    vi.mocked(Sentry.captureException).mockClear();
    const error = new Error("Provider returned invalid JSON");

    getWorkerHandler("failed")(undefined, error);

    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(error);
  });

  it.each([SYNC_QUEUE, providerSyncQueueName("strava")])(
    "scopes the sync-queue suppression to %s only",
    async (queueName) => {
      const Sentry = await import("@sentry/node");
      vi.mocked(Sentry.captureException).mockClear();
      const error = new ProviderServiceUnavailableError({
        providerId: "zwift",
        statusCode: 503,
        message: "Zwift API service unavailable (503): upstream outage",
        responseBody: "outage",
      });

      getQueueWorkerHandler(queueName, "failed")(undefined, error);

      expect(Sentry.captureException).not.toHaveBeenCalled();
    },
  );

  it.each([1, 2])("keeps catalogue outage attempt %s out of Sentry", async (attemptsMade) => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.warn).mockClear();
    vi.mocked(logger.error).mockClear();
    const outage = new ProviderServiceUnavailableError({
      providerId: "openbeta",
      statusCode: 502,
      message: "OpenBeta temporarily unavailable",
      responseBody: "gateway page",
    });
    const failure = new CatalogueSearchError([{ providerId: "openbeta", error: outage }], []);
    getQueueWorkerHandler(POST_SYNC_QUEUE, "failed")(
      { name: "climbing-catalogue", attemptsMade, opts: { attempts: 2 } },
      failure,
    );

    expect(Sentry.captureException).not.toHaveBeenCalled();
    if (attemptsMade === 1) {
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Job retrying"));
    } else {
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("Job failed"));
    }
  });

  it("does not recapture an aggregate after the catalogue service reports its unexpected cause", async () => {
    const Sentry = await import("@sentry/node");
    const { UnrecoverableError } = await import("bullmq");
    vi.mocked(Sentry.captureException).mockClear();
    const failure = new UnrecoverableError("Kaya rejected the catalogue request");
    failure.cause = new CatalogueSearchError(
      [{ providerId: "kaya", error: new Error("Kaya rejected the catalogue request") }],
      [],
    );
    getQueueWorkerHandler(POST_SYNC_QUEUE, "failed")(
      { name: "climbing-catalogue", attemptsMade: 1, opts: { attempts: 2 } },
      failure,
    );
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it.each([
    { queue: POST_SYNC_QUEUE, jobName: undefined },
    { queue: POST_SYNC_QUEUE, jobName: "user-refit" },
    { queue: "sync-strava", jobName: "climbing-catalogue" },
  ])(
    "reports catalogue-shaped errors outside a known catalogue job ($queue, $jobName)",
    async ({ queue, jobName }) => {
      const Sentry = await import("@sentry/node");
      vi.mocked(Sentry.captureException).mockClear();
      const failure = new CatalogueSearchError(
        [{ providerId: "kaya", error: new Error("Provider response invalid") }],
        [],
      );
      const job = jobName ? { name: jobName, attemptsMade: 1, opts: { attempts: 1 } } : undefined;
      getQueueWorkerHandler(queue, "failed")(job, failure);
      expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(failure);
    },
  );

  it("reports catalogue worker setup failures that bypass the catalogue service", async () => {
    const Sentry = await import("@sentry/node");
    const { UnrecoverableError } = await import("bullmq");
    vi.mocked(Sentry.captureException).mockClear();
    const failure = new UnrecoverableError("Account-erasure work lock unavailable");
    failure.cause = new Error("Database connection failed");
    getQueueWorkerHandler(POST_SYNC_QUEUE, "failed")(
      { name: "climbing-catalogue", attemptsMade: 1, opts: { attempts: 2 } },
      failure,
    );
    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it("redrives provider deletion after BullMQ exhausts all attempts", async () => {
    const retry = vi.fn(async () => undefined);

    getProviderDataDeletionRedriveHandler()(
      { attemptsMade: 20, opts: { attempts: 20 }, retry },
      new Error("ClickHouse unavailable"),
    );

    await vi.waitFor(() => {
      expect(retry).toHaveBeenCalledWith("failed", {
        resetAttemptsMade: true,
        resetAttemptsStarted: true,
      });
    });
  });

  it("lets BullMQ handle provider deletion failures before the terminal attempt", () => {
    const retry = vi.fn(async () => undefined);

    getProviderDataDeletionRedriveHandler()(
      { attemptsMade: 19, opts: { attempts: 20 }, retry },
      new Error("ClickHouse unavailable"),
    );

    expect(retry).not.toHaveBeenCalled();
  });

  it("ignores provider deletion failure events without a job", async () => {
    const { markProviderDataDeletionFailed } = await import("../db/provider-data-deletion.ts");
    vi.mocked(markProviderDataDeletionFailed).mockClear();

    expect(
      getProviderDataDeletionRedriveHandler()(undefined, new Error("Missing BullMQ job")),
    ).toBeUndefined();
    expect(markProviderDataDeletionFailed).not.toHaveBeenCalled();
  });

  it("persists unrecoverable provider deletion failures", async () => {
    const { markProviderDataDeletionFailed } = await import("../db/provider-data-deletion.ts");
    const retry = vi.fn(async () => undefined);
    vi.mocked(markProviderDataDeletionFailed).mockClear();

    getProviderDataDeletionRedriveHandler()(
      {
        attemptsMade: 20,
        data: { eventId: "10000000-0000-4000-8000-000000000001" },
        opts: { attempts: 20 },
        retry,
      },
      new hoisted.MockUnrecoverableError("Invalid provider data deletion job payload"),
    );

    expect(retry).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(markProviderDataDeletionFailed).toHaveBeenCalledWith(
        hoisted.mockDatabase,
        "10000000-0000-4000-8000-000000000001",
        "Invalid provider data deletion job payload",
      ),
    );
  });

  it("reports provider deletion failure persistence errors", async () => {
    const Sentry = await import("@sentry/node");
    const { markProviderDataDeletionFailed } = await import("../db/provider-data-deletion.ts");
    const { logger } = await import("../logger.ts");
    const persistenceError = new Error("Postgres unavailable");
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(markProviderDataDeletionFailed).mockRejectedValueOnce(persistenceError);
    vi.mocked(logger.error).mockClear();

    getProviderDataDeletionRedriveHandler()(
      {
        attemptsMade: 20,
        data: { eventId: "10000000-0000-4000-8000-000000000001" },
        opts: { attempts: 20 },
        retry: vi.fn(async () => undefined),
      },
      new hoisted.MockUnrecoverableError("Invalid provider data deletion job payload"),
    );

    await vi.waitFor(() =>
      expect(Sentry.captureException).toHaveBeenCalledWith(persistenceError, {
        tags: { providerDataDeletionStep: "persistFailure" },
        extra: { eventId: "10000000-0000-4000-8000-000000000001" },
      }),
    );
    expect(logger.error).toHaveBeenCalledWith(
      "[provider-data-deletion] Failed to persist terminal failure for 10000000-0000-4000-8000-000000000001: Error: Postgres unavailable",
    );
  });

  it("reports a provider deletion redrive failure with the deletion event context", async () => {
    const Sentry = await import("@sentry/node");
    const { markProviderDataDeletionFailed } = await import("../db/provider-data-deletion.ts");
    const { logger } = await import("../logger.ts");
    const redriveError = new Error("Redis unavailable");
    const retry = vi.fn().mockRejectedValue(redriveError);
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(markProviderDataDeletionFailed).mockClear();
    vi.mocked(logger.error).mockClear();

    getProviderDataDeletionRedriveHandler()(
      {
        attemptsMade: 20,
        data: { eventId: "10000000-0000-4000-8000-000000000001" },
        opts: { attempts: 20 },
        retry,
      },
      new Error("ClickHouse unavailable"),
    );

    await vi.waitFor(() =>
      expect(Sentry.captureException).toHaveBeenCalledWith(redriveError, {
        tags: { providerDataDeletionStep: "redrive" },
        extra: { eventId: "10000000-0000-4000-8000-000000000001" },
      }),
    );
    expect(logger.error).toHaveBeenCalledWith(
      "[provider-data-deletion] Failed to redrive terminal job 10000000-0000-4000-8000-000000000001: Error: Redis unavailable",
    );
    expect(markProviderDataDeletionFailed).toHaveBeenCalledWith(
      hoisted.mockDatabase,
      "10000000-0000-4000-8000-000000000001",
      "ClickHouse unavailable",
    );
  });

  it("suppresses Sentry for FIT batch child failures with UnrecoverableError", async () => {
    const Sentry = await import("@sentry/node");
    const { UnrecoverableError } = await import("bullmq");
    vi.mocked(Sentry.captureException).mockClear();

    const job = {
      attemptsMade: 1,
      opts: {},
      id: "fit-child-1",
      parentKey: "bull:fit-batch:batch-1",
    };
    const error = new UnrecoverableError("invalid FIT file");
    getFitWorkerFailedHandler()(job, error);

    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("suppresses Sentry for invalid Apple Health import archives", async () => {
    const Sentry = await import("@sentry/node");
    const { UnrecoverableError } = await import("bullmq");
    vi.mocked(Sentry.captureException).mockClear();

    const error = new UnrecoverableError(
      "Apple Health ZIP must contain export.xml; upload the original Apple Health export archive",
    );
    error.name = APPLE_HEALTH_IMPORT_VALIDATION_ERROR_NAME;
    getWorkerFailedHandler("import-queue")(
      { attemptsMade: 1, opts: {}, id: "apple-health-import-1" },
      error,
    );

    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("suppresses Sentry for invalid Strong CSV imports", async () => {
    const Sentry = await import("@sentry/node");
    const { UnrecoverableError } = await import("bullmq");
    vi.mocked(Sentry.captureException).mockClear();

    const error = new UnrecoverableError("Strong CSV must declare one consistent weight unit");
    error.name = STRONG_CSV_IMPORT_VALIDATION_ERROR_NAME;
    getWorkerFailedHandler("import-queue")(
      { attemptsMade: 1, opts: {}, id: "strong-import-1" },
      error,
    );

    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("does not suppress Sentry for FIT worker failures without UnrecoverableError", async () => {
    const Sentry = await import("@sentry/node");
    vi.mocked(Sentry.captureException).mockClear();

    const job = {
      attemptsMade: 1,
      opts: {},
      id: "fit-child-2",
      parentKey: "bull:fit-batch:batch-2",
    };
    const error = new Error("transient connection error");
    getFitWorkerFailedHandler()(job, error);

    expect(Sentry.captureException).toHaveBeenCalledWith(error);
  });

  it("does not suppress Sentry for non-FIT worker UnrecoverableError failures", async () => {
    const Sentry = await import("@sentry/node");
    const { UnrecoverableError } = await import("bullmq");
    vi.mocked(Sentry.captureException).mockClear();

    const job = {
      attemptsMade: 1,
      opts: {},
      id: "sync-child-1",
      parentKey: "bull:sync-batch:batch-1",
    };
    const error = new UnrecoverableError("unrecoverable sync error");
    getWorkerFailedHandler("sync-queue")(job, error);

    expect(Sentry.captureException).toHaveBeenCalledWith(error);
  });

  it("does not suppress Sentry for FIT worker failures without a parent job", async () => {
    const Sentry = await import("@sentry/node");
    const { UnrecoverableError } = await import("bullmq");
    vi.mocked(Sentry.captureException).mockClear();

    const error = new UnrecoverableError("unrecoverable fit error");
    getFitWorkerFailedHandler()(undefined, error);

    expect(Sentry.captureException).toHaveBeenCalledWith(error);
  });

  it("error event handler reports to Sentry and logs the error", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();

    const error = new Error("test worker error");
    getWorkerHandler("error")(error);

    expect(Sentry.captureException).toHaveBeenCalledWith(error);
    expect(logger.error).toHaveBeenCalledWith("[worker] Worker error: test worker error");
  });

  it("stalled event handler reports to Sentry and appends the failure to the BullMQ job log", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();
    mockAddJobLog.mockClear();

    getWorkerHandler("stalled")("stalled-job-1", "active");
    await vi.waitFor(() => expect(mockAddJobLog).toHaveBeenCalledOnce());

    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "BullMQ job stalled: queue=sync-strava jobId=stalled-job-1 previousState=active",
      }),
      expect.objectContaining({
        tags: expect.objectContaining({ bullmqEvent: "stalled", queue: "sync-strava" }),
      }),
    );
    expect(mockAddJobLog).toHaveBeenCalledWith(
      expect.objectContaining({ name: "sync-strava" }),
      "stalled-job-1",
      "[error] BullMQ job stalled: queue=sync-strava jobId=stalled-job-1 previousState=active",
      100,
    );
    expect(logger.error).toHaveBeenCalledWith(
      "[worker] BullMQ job stalled: queue=sync-strava jobId=stalled-job-1 previousState=active",
    );
    expect(logger.error).toHaveBeenCalledOnce();
  });

  it("reports a stalled-event job-log write failure", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    const logError = new Error("Redis job log unavailable");
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();
    mockAddJobLog.mockRejectedValueOnce(logError);

    getWorkerHandler("stalled")("stalled-job-1", "active");
    await vi.waitFor(() => expect(Sentry.captureException).toHaveBeenCalledWith(logError));

    expect(logger.error).toHaveBeenCalledWith(
      "[worker] Failed to append stalled job log: Error: Redis job log unavailable",
    );
  });

  it("lockRenewalFailed event handler reports to Sentry and appends the failure to every BullMQ job log", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();
    mockAddJobLog.mockClear();

    getWorkerHandler("lockRenewalFailed")(["locked-job-1", "locked-job-2"]);
    await vi.waitFor(() => expect(mockAddJobLog).toHaveBeenCalledTimes(2));

    const message =
      "BullMQ lock renewal failed: queue=sync-strava jobIds=locked-job-1,locked-job-2";
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message }),
      expect.objectContaining({
        tags: expect.objectContaining({
          bullmqEvent: "lockRenewalFailed",
          queue: "sync-strava",
        }),
        extra: { jobIds: ["locked-job-1", "locked-job-2"] },
      }),
    );
    expect(mockAddJobLog).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ name: "sync-strava" }),
      "locked-job-1",
      `[error] ${message}`,
      100,
    );
    expect(mockAddJobLog).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ name: "sync-strava" }),
      "locked-job-2",
      `[error] ${message}`,
      100,
    );
    expect(logger.error).toHaveBeenCalledWith(`[worker] ${message}`);
  });

  it("reports a lock-renewal job-log write failure with queue and job context", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    const logError = new Error("Redis job log unavailable");
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.error).mockClear();
    mockAddJobLog.mockRejectedValueOnce(logError);

    getWorkerHandler("lockRenewalFailed")(["locked-job-1"]);
    await vi.waitFor(() =>
      expect(Sentry.captureException).toHaveBeenCalledWith(logError, {
        tags: { bullmqEvent: "lockRenewalFailed", queue: "sync-strava" },
        extra: { jobId: "locked-job-1", operation: "addJobLog" },
      }),
    );

    expect(logger.error).toHaveBeenCalledWith(
      "[worker] Failed to append lock renewal failure job log: queue=sync-strava jobId=locked-job-1: Error: Redis job log unavailable",
    );
  });
});

describe("activity analytics follow-up worker events", () => {
  const ABORT = "Analytics refresh aborted before completion";
  const HEADER = `Error: ${ABORT}`;
  const SIGNAL = "Activity analytics follow-up queue outcome";

  beforeEach(async () => {
    const { logger } = await import("../logger.ts");
    const Sentry = await import("@sentry/node");
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(logger.warn).mockClear();
    vi.mocked(logger.error).mockClear();
    vi.mocked(logger.info).mockClear();
    mockAddJobLog.mockClear();
  });

  const handler = (event: string) => getQueueWorkerHandler(ACTIVITY_DELETE_ANALYTICS_QUEUE, event);
  const sig = (name: string, outcome: string) =>
    `[worker] Activity analytics follow-up: type=${name} outcome=${outcome}`;

  it.each([
    ["activity-delete-analytics-refresh", null, "aborted_retrying"],
    ["activity-restore-analytics-refresh", null, "aborted_retrying"],
    ["activity-recompute-analytics-refresh", null, "aborted_retrying"],
    ["provider-delete-analytics-refresh", null, "aborted_retrying"],
    ["activity-delete-analytics-refresh", 1, "aborted_terminal"],
  ])("reports abort %s finishedOn=%s as %s", async (name, finishedOn, outcome) => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    handler("failed")(
      {
        name,
        id: "secret-id",
        data: { userId: "secret-user", activityIds: ["secret-activity"] },
        finishedOn,
        attemptsMade: 1,
        opts: { attempts: 5 },
      },
      new Error(ABORT),
    );
    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: SIGNAL }),
      {
        tags: {
          bullmqEvent: "failed",
          queue: ACTIVITY_DELETE_ANALYTICS_QUEUE,
          jobType: name,
          outcome,
        },
      },
    );
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(sig(name, outcome));
    expect(logger.error).not.toHaveBeenCalled();
    expect(mockAddJobLog).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(Sentry.captureException).mock.calls)).not.toContain("secret");
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain("secret");
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(ABORT);
  });

  it("maps unknown job names to unknown", async () => {
    const Sentry = await import("@sentry/node");
    handler("failed")(
      {
        name: "hostile-name-secret",
        data: { userId: "secret" },
        finishedOn: null,
        attemptsMade: 1,
        opts: { attempts: 5 },
      },
      new Error(ABORT),
    );
    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: SIGNAL }),
      {
        tags: {
          bullmqEvent: "failed",
          queue: ACTIVITY_DELETE_ANALYTICS_QUEUE,
          jobType: "unknown",
          outcome: "aborted_retrying",
        },
      },
    );
    expect(JSON.stringify(vi.mocked(Sentry.captureException).mock.calls)).not.toContain("secret");
  });

  it("logs queue_completed after prior abort in history", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    handler("completed")({
      name: "activity-restore-analytics-refresh",
      stacktrace: ["Error: other\n    at x", `${HEADER}\n    at y`],
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledExactlyOnceWith(
      sig("activity-restore-analytics-refresh", "queue_completed"),
    );
  });

  it("ignores near-miss stacktrace headers", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    handler("completed")({
      name: "activity-delete-analytics-refresh",
      stacktrace: [`${HEADER} during cleanup\n    at x`],
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("emits only sanitized terminal_after_abort for terminal error after abort", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    const other = new Error("secret-other-error");
    handler("failed")(
      {
        name: "activity-recompute-analytics-refresh",
        finishedOn: 1,
        attemptsMade: 5,
        opts: { attempts: 5 },
        stacktrace: [`${HEADER}\n    at y`],
      },
      other,
    );
    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: SIGNAL }),
      {
        tags: {
          bullmqEvent: "failed",
          queue: ACTIVITY_DELETE_ANALYTICS_QUEUE,
          jobType: "activity-recompute-analytics-refresh",
          outcome: "terminal_after_abort",
        },
      },
    );
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      sig("activity-recompute-analytics-refresh", "terminal_after_abort"),
    );
    expect(logger.error).not.toHaveBeenCalled();
    expect(mockAddJobLog).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(Sentry.captureException).mock.calls)).not.toContain("secret");
  });

  it("keeps non-exact abort on ordinary path", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    const fail = new Error(`${ABORT}: detail-secret`);
    handler("failed")(
      {
        name: "activity-delete-analytics-refresh",
        id: "j1",
        finishedOn: null,
        attemptsMade: 1,
        opts: { attempts: 5 },
      },
      fail,
    );
    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(fail);
    expect(logger.error).toHaveBeenCalledWith(`[worker] Job failed: ${fail.message}`);
    expect(logger.warn).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(mockAddJobLog).toHaveBeenCalled());
  });

  it("keeps exact abort on unrelated queue ordinary", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    const fail = new Error(ABORT);
    getWorkerHandler("failed")(
      { name: "sync", finishedOn: null, attemptsMade: 1, opts: { attempts: 5 } },
      fail,
    );
    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(fail);
    expect(logger.error).toHaveBeenCalledWith(`[worker] Job failed: ${ABORT}`);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("emits nothing for completion without prior abort", async () => {
    const Sentry = await import("@sentry/node");
    const { logger } = await import("../logger.ts");
    handler("completed")({
      name: "activity-delete-analytics-refresh",
      stacktrace: ["Error: other\n    at x"],
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });
});
