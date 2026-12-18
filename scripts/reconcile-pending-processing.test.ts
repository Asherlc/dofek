import * as Sentry from "@sentry/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClickHouseClientFromEnv } from "../src/db/clickhouse.ts";
import {
  createProcessingReconciliationDatabaseFromEnv,
  reconcilePendingProcessingOperations,
} from "../src/processing/processing-reconciler.ts";
import { main } from "./reconcile-pending-processing.ts";

const queueMocks = vi.hoisted(() => ({
  close: vi.fn().mockResolvedValue(undefined),
  on: vi.fn(),
  enqueue: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/analytics-refresh-queue.ts", () => ({
  enqueueAnalyticsRefresh: queueMocks.enqueue,
}));

vi.mock("../src/jobs/queues.ts", () => ({
  createAnalyticsRefreshQueue: () => ({ close: queueMocks.close, on: queueMocks.on }),
}));

vi.mock("../src/db/clickhouse.ts", () => ({
  createClickHouseClientFromEnv: vi.fn(),
}));

vi.mock("../src/processing/processing-reconciler.ts", () => ({
  createProcessingReconciliationDatabaseFromEnv: vi.fn(),
  reconcilePendingProcessingOperations: vi.fn(),
}));

vi.mock("@sentry/node", () => ({
  captureException: vi.fn(),
  close: vi.fn().mockResolvedValue(undefined),
  init: vi.fn(),
}));

const mockedCreateClickHouseClientFromEnv = vi.mocked(createClickHouseClientFromEnv);
const mockedCreateProcessingReconciliationDatabaseFromEnv = vi.mocked(
  createProcessingReconciliationDatabaseFromEnv,
);
const mockedReconcilePendingProcessingOperations = vi.mocked(reconcilePendingProcessingOperations);
const mockedSentryCaptureException = vi.mocked(Sentry.captureException);
const mockedSentryClose = vi.mocked(Sentry.close);
const mockedSentryInit = vi.mocked(Sentry.init);

describe("reconcile-pending-processing", () => {
  const processExitSentinel = new Error("process.exit called");
  let clickHouseClient: ReturnType<typeof createClickHouseClientFromEnv>;
  let reconciliationDatabase: ReturnType<typeof createProcessingReconciliationDatabaseFromEnv>;
  let originalSentryDsn: string | undefined;

  beforeEach(() => {
    originalSentryDsn = process.env.SENTRY_DSN;
    vi.clearAllMocks();
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw processExitSentinel;
    });
    clickHouseClient = {
      close: vi.fn().mockResolvedValue(undefined),
      command: vi.fn().mockResolvedValue(undefined),
      exec: vi.fn(),
      query: vi.fn().mockResolvedValue({ json: vi.fn().mockResolvedValue([]) }),
    };
    reconciliationDatabase = {
      execute: vi.fn(),
      transaction: vi.fn(),
    };
    mockedCreateClickHouseClientFromEnv.mockReturnValue(clickHouseClient);
    mockedCreateProcessingReconciliationDatabaseFromEnv.mockReturnValue(reconciliationDatabase);
    mockedReconcilePendingProcessingOperations.mockResolvedValue({
      checked: 2,
      completed: 1,
      abandoned: 0,
      waiting: 1,
    });
  });

  afterEach(() => {
    if (originalSentryDsn === undefined) {
      delete process.env.SENTRY_DSN;
    } else {
      process.env.SENTRY_DSN = originalSentryDsn;
    }
    vi.restoreAllMocks();
  });

  it("reports successful reconciliation after the bounded CDC check has persisted success", async () => {
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await expect(main()).rejects.toBe(processExitSentinel);

    expect(mockedReconcilePendingProcessingOperations).toHaveBeenCalledWith({
      clickHouseClient,
      database: reconciliationDatabase,
      requestAnalyticsRefresh: expect.any(Function),
    });
    const input = mockedReconcilePendingProcessingOperations.mock.calls[0]?.[0];
    await input?.requestAnalyticsRefresh();
    expect(queueMocks.enqueue).toHaveBeenCalledOnce();
    expect(queueMocks.close).toHaveBeenCalledOnce();
    expect(consoleLog).toHaveBeenCalledWith(
      "[processing-reconciliation] checked 2, completed 1, abandoned 0, waiting 1",
    );
    expect(clickHouseClient.close).toHaveBeenCalledOnce();
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  it("reports reconciliation failures without changing CDC health state", async () => {
    const reconciliationError = new Error("ClickHouse query failed");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mockedReconcilePendingProcessingOperations.mockRejectedValue(reconciliationError);

    await expect(main()).rejects.toBe(processExitSentinel);

    expect(mockedSentryCaptureException).toHaveBeenCalledWith(reconciliationError);
    expect(consoleError).toHaveBeenCalledWith(
      "[processing-reconciliation] Error: ClickHouse query failed",
    );
    expect(mockedSentryClose).toHaveBeenCalledWith(2_000);
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it("reports ClickHouse initialization failures", async () => {
    const initializationError = new Error("CLICKHOUSE_URL is required");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mockedCreateClickHouseClientFromEnv.mockImplementation(() => {
      throw initializationError;
    });

    await expect(main()).rejects.toBe(processExitSentinel);

    expect(mockedSentryCaptureException).toHaveBeenCalledWith(initializationError);
    expect(consoleError).toHaveBeenCalledWith(
      "[processing-reconciliation] Error: CLICKHOUSE_URL is required",
    );
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it("initializes Sentry when configured", async () => {
    process.env.SENTRY_DSN = "dsn";

    await expect(main()).rejects.toBe(processExitSentinel);

    expect(mockedSentryInit).toHaveBeenCalledWith({
      dsn: "dsn",
      enableOpenTelemetrySetup: false,
      dataCollection: expect.any(Object),
    });
  });
});
