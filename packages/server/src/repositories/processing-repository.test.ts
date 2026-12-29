import type { TRPCError } from "@trpc/server";
import type { Database } from "dofek/db";
import type { ProcessingOperationWithEvents } from "dofek/processing/processing-event-store";
import type { DerivedProcessingStatus } from "dofek/processing/processing-state";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockDeriveProcessingState,
  mockExecuteWithSchema,
  mockListProcessingHistory,
  mockListScopedProcessingOperations,
} = vi.hoisted(() => ({
  mockDeriveProcessingState: vi.fn(),
  mockExecuteWithSchema: vi.fn(),
  mockListProcessingHistory: vi.fn(),
  mockListScopedProcessingOperations: vi.fn(),
}));

vi.mock("dofek/processing/processing-state", () => ({
  deriveProcessingState: mockDeriveProcessingState,
}));

vi.mock("../lib/typed-sql.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../lib/typed-sql.ts")>();
  return {
    ...original,
    executeWithSchema: (...args: unknown[]) => mockExecuteWithSchema(...args),
  };
});

vi.mock("dofek/processing/processing-event-store", () => ({
  listProcessingHistory: mockListProcessingHistory,
  listScopedProcessingOperations: mockListScopedProcessingOperations,
}));

import { ProcessingRepository } from "./processing-repository.ts";

const operationId = "10000000-0000-4000-8000-000000000001";
const userId = "10000000-0000-4000-8000-000000000002";
const now = new Date("2026-07-22T18:00:00.000Z");
const database: Database = Object.create(null);
const postgresDialect = new PgDialect();

function event(
  sequence: number,
  input: Partial<ProcessingOperationWithEvents["events"][number]>,
): ProcessingOperationWithEvents["events"][number] {
  return {
    id: `10000000-0000-4000-8000-${sequence.toString().padStart(12, "0")}`,
    sequence,
    operationId,
    stage: "ingest",
    status: "succeeded",
    datasetKey: "activity",
    outputPath: null,
    modelName: null,
    occurredAt: now,
    progressPercentage: null,
    sourceWatermark: null,
    servingWatermark: null,
    message: null,
    errorCode: null,
    errorMessage: null,
    metadataSchemaVersion: 1,
    metadata: null,
    idempotencyKey: `event-${sequence}`,
    ...input,
  };
}

function operation(
  input: Partial<ProcessingOperationWithEvents> = {},
): ProcessingOperationWithEvents {
  return {
    id: operationId,
    userId,
    providerId: "kaya-export",
    kind: "file_import",
    externalCorrelationKey: "import-1",
    datasetKeys: ["activity"],
    createdAt: now,
    outputManifest: { activity: ["relational", "metric_stream"] },
    events: [event(1, {})],
    ...input,
  };
}

describe("ProcessingRepository", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(now);
    mockExecuteWithSchema.mockResolvedValue([]);
    mockDeriveProcessingState.mockImplementation((input: { datasetKeys: readonly string[] }) => ({
      overallStatus: "ready",
      datasets: input.datasetKeys.map((datasetKey) => ({
        datasetKey,
        currentStage: "cache_refresh",
        status: "ready",
        progressPercentage: 100,
        lastAdvancedAt: now,
      })),
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("scopes status to the authenticated user, provider, and datasets", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([]);
    const repository = new ProcessingRepository(database, userId);

    const result = await repository.status({ providerId: "kaya-export", datasets: ["activity"] });

    expect(mockListScopedProcessingOperations).toHaveBeenCalledWith(database, {
      userId,
      providerId: "kaya-export",
      datasetKeys: ["activity"],
    });
    expect(result.scope).toEqual({ providerId: "kaya-export", datasets: ["activity"] });
    expect(result.generatedAt).toBe("2026-07-22T18:00:00.000Z");
  });

  it("scopes push status before selecting the latest operations for each dataset", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([]);

    await new ProcessingRepository(database, userId).status({
      providerId: "garmin",
      datasets: ["activity"],
      kind: "push_ingest",
    });

    expect(mockListScopedProcessingOperations).toHaveBeenCalledWith(database, {
      userId,
      providerId: "garmin",
      datasetKeys: ["activity"],
      kind: "push_ingest",
    });
  });

  it("selects the matching dataset contract for labels", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([]);
    const repository = new ProcessingRepository(database, userId);

    const result = await repository.status({ datasets: ["nutrition"] });

    expect(result.datasets).toEqual([
      {
        key: "nutrition",
        label: "Nutrition",
        status: "ready",
        currentStage: null,
        progressPercentage: null,
        lastAdvancedAt: null,
        lastFailedAt: null,
        lastReadyAt: null,
      },
    ]);
    expect(result.scope).toEqual({ providerId: null, datasets: ["nutrition"] });
  });

  it("rejects a requested dataset without a registered contract", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([]);
    const repository = new ProcessingRepository(database, userId);
    const scope = { datasets: ["activity"] } satisfies Parameters<
      ProcessingRepository["status"]
    >[0];
    Reflect.set(scope.datasets, 0, "missing");

    await expect(repository.status(scope)).rejects.toThrow(
      "Missing processing dataset contract for missing",
    );
  });

  it("maps the latest ingest event into the processing-state operation status", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        id: "10000000-0000-4000-8000-000000000011",
        events: [
          event(1, { stage: "ingest", status: "failed" }),
          event(3, { stage: "ingest", status: "running" }),
          event(4, { stage: "cdc", status: "failed" }),
        ],
      }),
      operation({
        id: "10000000-0000-4000-8000-000000000012",
        events: [event(1, { stage: "ingest", status: "queued" })],
      }),
      operation({
        id: "10000000-0000-4000-8000-000000000013",
        events: [event(1, { stage: "ingest", status: "succeeded" })],
      }),
      operation({
        id: "10000000-0000-4000-8000-000000000014",
        events: [event(1, { stage: "ingest", status: "failed" })],
      }),
      operation({
        id: "10000000-0000-4000-8000-000000000015",
        events: [event(1, { stage: "ingest", status: "cancelled" })],
      }),
      operation({
        id: "10000000-0000-4000-8000-000000000016",
        events: [event(1, { stage: "ingest", status: "skipped" })],
      }),
      operation({
        id: "10000000-0000-4000-8000-000000000017",
        events: [event(1, { stage: "cdc", status: "running" })],
      }),
    ]);
    const repository = new ProcessingRepository(database, userId);

    await repository.status({ datasets: ["activity"] });

    expect(mockDeriveProcessingState.mock.calls.map(([input]) => input.operationStatus)).toEqual([
      "running",
      "queued",
      "succeeded",
      "failed",
      "cancelled",
      "succeeded",
      undefined,
    ]);
    expect(mockDeriveProcessingState).toHaveBeenNthCalledWith(1, {
      datasetKeys: ["activity"],
      outputManifest: { activity: ["relational", "metric_stream"] },
      events: [
        {
          sequence: 1,
          stage: "ingest",
          status: "failed",
          datasetKey: "activity",
          outputPath: null,
          occurredAt: now,
          progressPercentage: null,
        },
        {
          sequence: 3,
          stage: "ingest",
          status: "running",
          datasetKey: "activity",
          outputPath: null,
          occurredAt: now,
          progressPercentage: null,
        },
        {
          sequence: 4,
          stage: "cdc",
          status: "failed",
          datasetKey: "activity",
          outputPath: null,
          occurredAt: now,
          progressPercentage: null,
        },
      ],
      operationStatus: "running",
      now,
      delayedAfterMs: 900_000,
    });
  });

  it("uses the latest operation for current state and an older ready operation for history", async () => {
    const readyAt = new Date("2026-07-22T17:00:00.000Z");
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({ id: "10000000-0000-4000-8000-000000000021", events: [] }),
      operation({ id: "10000000-0000-4000-8000-000000000022", events: [] }),
    ]);
    mockDeriveProcessingState
      .mockReturnValueOnce({
        overallStatus: "active",
        datasets: [
          {
            datasetKey: "sleep",
            currentStage: "cache_refresh",
            status: "ready",
            progressPercentage: 100,
            lastAdvancedAt: now,
          },
          {
            datasetKey: "activity",
            currentStage: "cdc",
            status: "active",
            progressPercentage: 40,
            lastAdvancedAt: now,
          },
        ],
      })
      .mockReturnValueOnce({
        overallStatus: "ready",
        datasets: [
          {
            datasetKey: "sleep",
            currentStage: "cache_refresh",
            status: "ready",
            progressPercentage: 100,
            lastAdvancedAt: new Date("2026-07-22T16:00:00.000Z"),
          },
          {
            datasetKey: "activity",
            currentStage: "cache_refresh",
            status: "ready",
            progressPercentage: 100,
            lastAdvancedAt: readyAt,
          },
        ],
      });
    const repository = new ProcessingRepository(database, userId);

    const result = await repository.status({ datasets: ["activity"] });

    expect(result.datasets).toEqual([
      {
        key: "activity",
        label: "Activities",
        status: "active",
        currentStage: "cdc",
        progressPercentage: 40,
        lastAdvancedAt: "2026-07-22T18:00:00.000Z",
        lastFailedAt: null,
        lastReadyAt: "2026-07-22T17:00:00.000Z",
      },
    ]);
    expect(result.overallStatus).toBe("active");
  });

  it("ignores newer operations that do not include the requested dataset", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        id: "10000000-0000-4000-8000-000000000031",
        datasetKeys: ["sleep"],
        outputManifest: { sleep: ["relational"] },
        events: [],
      }),
      operation({ id: "10000000-0000-4000-8000-000000000032", events: [] }),
    ]);
    mockDeriveProcessingState
      .mockReturnValueOnce({
        overallStatus: "ready",
        datasets: [
          {
            datasetKey: "sleep",
            currentStage: "cache_refresh",
            status: "ready",
            progressPercentage: 100,
            lastAdvancedAt: now,
          },
        ],
      })
      .mockReturnValueOnce({
        overallStatus: "active",
        datasets: [
          {
            datasetKey: "activity",
            currentStage: "analytics",
            status: "active",
            progressPercentage: 75,
            lastAdvancedAt: null,
          },
        ],
      });
    const repository = new ProcessingRepository(database, userId);

    const result = await repository.status({ datasets: ["activity"] });

    expect(result.datasets[0]).toEqual({
      key: "activity",
      label: "Activities",
      status: "active",
      currentStage: "analytics",
      progressPercentage: 75,
      lastAdvancedAt: null,
      lastFailedAt: null,
      lastReadyAt: null,
    });
  });

  it("preserves a null ready timestamp when the ready event has no advancement time", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([operation({ events: [] })]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "ready",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "cache_refresh",
          status: "ready",
          progressPercentage: 100,
          lastAdvancedAt: null,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    const result = await repository.status({ datasets: ["activity"] });

    expect(result.datasets[0]?.lastAdvancedAt).toBeNull();
    expect(result.datasets[0]?.lastFailedAt).toBeNull();
    expect(result.datasets[0]?.lastReadyAt).toBeNull();
  });

  it("derives dataset failure timestamps from the failed event occurrence time", async () => {
    const failedAt = new Date("2026-07-22T16:00:00.000Z");
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        createdAt: new Date("2026-07-22T15:00:00.000Z"),
        events: [
          event(1, {
            stage: "analytics",
            status: "failed",
            datasetKey: "activity",
            occurredAt: failedAt,
            errorMessage: "Activity analytics failed.",
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    const result = await repository.status({ datasets: ["activity"] });

    expect(result.datasets[0]?.lastAdvancedAt).toBe("2026-07-22T18:00:00.000Z");
    expect(result.datasets[0]?.lastFailedAt).toBe("2026-07-22T16:00:00.000Z");
    expect(result.operations[0]?.dismissed).toBe(false);
    expect(result.operations[0]?.errorMessage).toBe("Activity analytics failed.");
  });

  it("selects the newest failed event for the requested dataset", async () => {
    const newestActivityFailure = new Date("2026-07-22T17:45:00.000Z");
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        datasetKeys: ["activity", "sleep"],
        outputManifest: { activity: ["relational"], sleep: ["relational"] },
        events: [
          event(1, {
            stage: "analytics",
            status: "failed",
            datasetKey: "sleep",
            occurredAt: new Date("2026-07-22T17:55:00.000Z"),
            errorMessage: "Sleep analytics failed.",
          }),
          event(2, {
            stage: "ingest",
            status: "failed",
            datasetKey: "activity",
            occurredAt: new Date("2026-07-22T17:10:00.000Z"),
            errorMessage: "Old activity failure.",
          }),
          event(3, {
            stage: "analytics",
            status: "failed",
            datasetKey: "activity",
            occurredAt: newestActivityFailure,
            errorMessage: "Newest activity failure.",
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    const status = await repository.status({ datasets: ["activity"] });
    const alerts = await repository.alerts();

    expect(status.datasets[0]?.lastFailedAt).toBe(newestActivityFailure.toISOString());
    expect(status.operations[0]?.errorMessage).toBe("Newest activity failure.");
    expect(alerts.alerts[0]?.occurredAt).toBe(newestActivityFailure.toISOString());
  });

  it("uses event sequence to break ties between same-time failures", async () => {
    const failedAt = new Date("2026-07-22T17:45:00.000Z");
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        events: [
          event(1, {
            stage: "analytics",
            status: "failed",
            occurredAt: failedAt,
            errorMessage: "Earlier failure at the same time.",
          }),
          event(2, {
            stage: "analytics",
            status: "failed",
            occurredAt: failedAt,
            errorMessage: "Later failure at the same time.",
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    const status = await repository.status({ datasets: ["activity"] });

    expect(status.datasets[0]?.lastFailedAt).toBe(failedAt.toISOString());
    expect(status.operations[0]?.errorMessage).toBe("Later failure at the same time.");
  });

  it("keeps a dataset ready when a later operation succeeds and suppresses the old alert", async () => {
    const olderFailure = operation({
      id: "10000000-0000-4000-8000-000000000041",
      createdAt: new Date("2026-07-22T16:00:00.000Z"),
      events: [
        event(1, {
          operationId: "10000000-0000-4000-8000-000000000041",
          stage: "analytics",
          status: "failed",
          datasetKey: "activity",
          occurredAt: new Date("2026-07-22T16:30:00.000Z"),
        }),
      ],
    });
    const laterReady = operation({
      id: "10000000-0000-4000-8000-000000000042",
      createdAt: new Date("2026-07-22T17:30:00.000Z"),
      events: [
        event(1, {
          operationId: "10000000-0000-4000-8000-000000000042",
          stage: "cache_refresh",
          status: "succeeded",
          datasetKey: "activity",
          occurredAt: new Date("2026-07-22T17:45:00.000Z"),
        }),
      ],
    });
    mockListScopedProcessingOperations.mockResolvedValue([laterReady, olderFailure]);
    mockDeriveProcessingState
      .mockReturnValueOnce({
        overallStatus: "ready",
        datasets: [
          {
            datasetKey: "activity",
            currentStage: "cache_refresh",
            status: "ready",
            progressPercentage: 100,
            lastAdvancedAt: new Date("2026-07-22T17:45:00.000Z"),
          },
        ],
      })
      .mockReturnValueOnce({
        overallStatus: "failed",
        datasets: [
          {
            datasetKey: "activity",
            currentStage: "analytics",
            status: "failed",
            progressPercentage: null,
            lastAdvancedAt: new Date("2026-07-22T16:30:00.000Z"),
          },
        ],
      })
      .mockReturnValueOnce({
        overallStatus: "ready",
        datasets: [
          {
            datasetKey: "activity",
            currentStage: "cache_refresh",
            status: "ready",
            progressPercentage: 100,
            lastAdvancedAt: new Date("2026-07-22T17:45:00.000Z"),
          },
        ],
      })
      .mockReturnValueOnce({
        overallStatus: "failed",
        datasets: [
          {
            datasetKey: "activity",
            currentStage: "analytics",
            status: "failed",
            progressPercentage: null,
            lastAdvancedAt: new Date("2026-07-22T16:30:00.000Z"),
          },
        ],
      });
    const repository = new ProcessingRepository(database, userId);

    const status = await repository.status({ datasets: ["activity"] });
    const alerts = await repository.alerts();

    expect(status.datasets[0]?.status).toBe("ready");
    expect(status.datasets[0]?.lastFailedAt).toBe("2026-07-22T16:30:00.000Z");
    expect(alerts.alerts).toEqual([]);
  });

  it.each<DerivedProcessingStatus>([
    "failed",
    "blocked",
    "delayed",
    "partial",
    "active",
    "waiting",
    "cancelled",
    "ready",
  ])("aggregates a %s dataset status", async (status) => {
    mockListScopedProcessingOperations.mockResolvedValue([operation()]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: status,
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "ingest",
          status,
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    const result = await repository.status({ datasets: ["activity"] });

    expect(result.overallStatus).toBe(status);
  });

  it("prioritizes cancellation over non-failure in-progress statuses", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({ datasetKeys: ["activity", "sleep"] }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "cancelled",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "ingest",
          status: "cancelled",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
        {
          datasetKey: "sleep",
          currentStage: "cdc",
          status: "active",
          progressPercentage: 50,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    const result = await repository.status({ datasets: ["activity", "sleep"] });

    expect(result.overallStatus).toBe("cancelled");
  });

  it("turns the current provider analytics failure into a customer alert", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: "garmin",
        kind: "provider_sync",
        datasetKeys: ["providers"],
        outputManifest: { providers: ["relational"] },
        events: [
          event(1, {
            stage: "ingest",
            status: "succeeded",
            datasetKey: null,
          }),
          event(2, {
            stage: "analytics",
            status: "failed",
            datasetKey: "providers",
            errorCode: "upstream_skipped",
            errorMessage: "Some analytics calculations could not be completed.",
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "providers",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    await expect(repository.alerts()).resolves.toEqual({
      generatedAt: "2026-07-22T18:00:00.000Z",
      alerts: [
        {
          id: operationId,
          providerId: "garmin",
          providerLabel: "Garmin",
          datasetKeys: ["providers"],
          datasetLabels: ["Data sources"],
          occurredAt: "2026-07-22T18:00:00.000Z",
          title: "Garmin summary wasn’t updated",
          message:
            "Your Garmin data synced, but its totals and latest-sync information couldn’t be refreshed. Your previously synced data is still available.",
          action: "retry_sync",
          actionLabel: "Retry Garmin sync",
        },
      ],
    });
  });

  it.each([
    { providerId: "garmin-dump", providerName: null, label: "Garmin Dump" },
    { providerId: "app-ext_runner", providerName: "Runner", label: "Runner" },
  ])(
    "names $providerId in failed file import guidance",
    async ({ providerId, providerName, label }) => {
      mockListScopedProcessingOperations.mockResolvedValue([
        operation({
          providerId,
          providerName,
          kind: "file_import",
          datasetKeys: ["activity"],
          events: [
            event(1, {
              stage: "ingest",
              status: "failed",
              datasetKey: "activity",
              errorCode: "file_import_failed",
              errorMessage: "The file could not be imported.",
            }),
          ],
        }),
      ]);
      mockDeriveProcessingState.mockReturnValue({
        overallStatus: "failed",
        datasets: [
          {
            datasetKey: "activity",
            currentStage: "ingest",
            status: "failed",
            progressPercentage: null,
            lastAdvancedAt: now,
          },
        ],
      });
      const repository = new ProcessingRepository(database, userId);

      await expect(repository.alerts()).resolves.toEqual({
        generatedAt: "2026-07-22T18:00:00.000Z",
        alerts: [
          expect.objectContaining({
            providerLabel: label,
            title: `${label} file wasn’t imported`,
            message: `Dofek couldn’t finish importing the ${label} file. Check that you selected the correct file, then import it again.`,
            action: "retry_import",
            actionLabel: `Import ${label} again`,
          }),
        ],
      });
    },
  );

  it("alerts when a failed analytics model is omitted from the displayed timeline", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: "garmin",
        kind: "provider_sync",
        events: [
          event(1, { stage: "ingest", status: "succeeded" }),
          event(2, {
            stage: "analytics",
            status: "failed",
            modelName: "activity_summary",
            errorCode: "analytics_failed",
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    await expect(repository.alerts()).resolves.toEqual({
      generatedAt: "2026-07-22T18:00:00.000Z",
      alerts: [
        expect.objectContaining({
          title: "Garmin activities wasn’t updated",
          action: "retry_sync",
        }),
      ],
    });
  });

  it("uses dataset-specific guidance when provider analytics fail", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: "garmin",
        kind: "provider_sync",
        events: [
          event(1, {
            stage: "analytics",
            status: "failed",
            datasetKey: "activity",
            errorCode: "analytics_failed",
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    await expect(repository.alerts()).resolves.toEqual({
      generatedAt: "2026-07-22T18:00:00.000Z",
      alerts: [
        expect.objectContaining({
          title: "Garmin activities wasn’t updated",
          message:
            "Your Garmin data synced, but Dofek couldn’t update activities. Your previously synced data is still available.",
          action: "retry_sync",
        }),
      ],
    });
  });

  it("offers a retry instead of reconnecting after a provider service failure", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: "whoop",
        kind: "provider_sync",
        events: [
          event(1, {
            stage: "ingest",
            status: "failed",
            datasetKey: "activity",
            errorCode: "request_failed",
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "ingest",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    await expect(repository.alerts()).resolves.toEqual({
      generatedAt: "2026-07-22T18:00:00.000Z",
      alerts: [
        expect.objectContaining({
          providerLabel: "WHOOP (Cloud)",
          title: "WHOOP (Cloud) couldn’t sync",
          message:
            "Dofek couldn’t get the latest data from WHOOP (Cloud). Try the sync again later.",
          action: "retry_sync",
          actionLabel: "Retry WHOOP (Cloud) sync",
        }),
      ],
    });
  });

  it.each([
    ["Activity file could not be decoded", "Activity file could not be decoded."],
    ["The file is missing. Check the attachment", "The file is missing. Check the attachment."],
    ["Activity file could not be decoded.", "Activity file could not be decoded."],
    ["Check the activity file!", "Check the activity file!"],
    ["Is the activity file available?", "Is the activity file available?"],
    ["Activity file could not be decoded.  ", "Activity file could not be decoded."],
    [null, "Dofek couldn’t finish processing the Garmin update."],
    [undefined, "Dofek couldn’t finish processing the Garmin update."],
  ])("separates push failure %j from support guidance", async (errorMessage, sentence) => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: "garmin",
        kind: "push_ingest",
        events:
          errorMessage === undefined
            ? [event(1, { stage: "analytics", status: "failed", modelName: "activity" })]
            : [event(1, { stage: "ingest", status: "failed", errorMessage })],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "ingest",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });

    const result = await new ProcessingRepository(database, userId).alerts();

    expect(result.alerts[0]).toMatchObject({
      action: "contact_support",
      message: `${sentence} Contact support for help.`,
    });
  });

  it.each([
    {
      errorCode: "provider_sync_failed",
      action: "contact_support",
      actionLabel: "Contact support",
    },
    { errorCode: "provider_auth_failed", action: "reconnect", actionLabel: "Reconnect Garmin" },
  ])(
    "offers $action for a push ingestion $errorCode",
    async ({ errorCode, action, actionLabel }) => {
      mockListScopedProcessingOperations.mockResolvedValue([
        operation({
          providerId: "garmin",
          kind: "push_ingest",
          events: [
            event(1, {
              stage: "ingest",
              status: "failed",
              errorCode,
              errorMessage: "Garmin data could not be processed.",
            }),
          ],
        }),
      ]);
      mockDeriveProcessingState.mockReturnValue({
        overallStatus: "failed",
        datasets: [
          {
            datasetKey: "activity",
            currentStage: "ingest",
            status: "failed",
            progressPercentage: null,
            lastAdvancedAt: now,
          },
        ],
      });

      const result = await new ProcessingRepository(database, userId).alerts();

      expect(result.alerts[0]).toMatchObject({ providerId: "garmin", action, actionLabel });
      expect(result.alerts[0]?.message).not.toMatch(/try.*sync|start.*sync/i);
      if (action === "contact_support") {
        expect(result.alerts[0]?.message).toContain("Garmin data could not be processed.");
      }
    },
  );

  it("offers a retry for a provider-level sync failure after ingestion", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: "whoop",
        kind: "provider_sync",
        events: [
          event(1, {
            stage: "analytics",
            status: "failed",
            datasetKey: "activity",
            errorCode: "provider_sync_failed",
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    await expect(repository.alerts()).resolves.toEqual({
      generatedAt: "2026-07-22T18:00:00.000Z",
      alerts: [
        expect.objectContaining({
          title: "WHOOP (Cloud) couldn’t sync",
          action: "retry_sync",
        }),
      ],
    });
  });

  it("directs a provider authentication failure to reconnect the named source", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: "whoop",
        kind: "provider_sync",
        events: [
          event(1, {
            stage: "ingest",
            status: "failed",
            datasetKey: "activity",
            errorCode: "provider_auth_failed",
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "ingest",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    await expect(repository.alerts()).resolves.toEqual({
      generatedAt: "2026-07-22T18:00:00.000Z",
      alerts: [
        expect.objectContaining({
          title: "WHOOP (Cloud) needs to reconnect",
          action: "reconnect",
          actionLabel: "Reconnect WHOOP (Cloud)",
        }),
      ],
    });
  });

  it("uses the latest matching failure when operation events cover several datasets", async () => {
    const latestFailureAt = new Date("2026-07-22T17:45:00.000Z");
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: null,
        events: [
          event(1, {
            stage: "ingest",
            status: "failed",
            datasetKey: "activity",
            occurredAt: new Date("2026-07-22T17:00:00.000Z"),
          }),
          event(2, {
            stage: "analytics",
            status: "succeeded",
            datasetKey: "activity",
            occurredAt: new Date("2026-07-22T17:50:00.000Z"),
          }),
          event(3, {
            stage: "analytics",
            status: "failed",
            datasetKey: "sleep",
            occurredAt: new Date("2026-07-22T17:55:00.000Z"),
          }),
          event(4, {
            stage: "analytics",
            status: "failed",
            datasetKey: null,
            occurredAt: latestFailureAt,
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    await expect(repository.alerts()).resolves.toEqual({
      generatedAt: "2026-07-22T18:00:00.000Z",
      alerts: [
        {
          id: operationId,
          providerId: null,
          providerLabel: null,
          datasetKeys: ["activity"],
          datasetLabels: ["Activities"],
          occurredAt: latestFailureAt.toISOString(),
          title: "Activities wasn’t updated",
          message:
            "Dofek imported your file, but couldn’t update activities. Your previously imported data is still available.",
          action: "retry_import",
          actionLabel: "Import the file again",
        },
      ],
    });
  });

  it("uses sequence order when failed events share a timestamp", async () => {
    const failedAt = new Date("2026-07-22T17:45:00.000Z");
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: "garmin",
        kind: "provider_sync",
        events: [
          event(1, {
            stage: "analytics",
            status: "failed",
            datasetKey: "activity",
            occurredAt: failedAt,
            errorCode: "provider_sync_failed",
            errorMessage: "The earlier failure.",
          }),
          event(2, {
            stage: "analytics",
            status: "failed",
            datasetKey: "activity",
            occurredAt: failedAt,
            errorMessage: "The latest failure.",
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: null,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    await expect(repository.alerts()).resolves.toEqual({
      generatedAt: "2026-07-22T18:00:00.000Z",
      alerts: [
        expect.objectContaining({
          occurredAt: failedAt.toISOString(),
          message:
            "Your Garmin data synced, but Dofek couldn’t update activities. Your previously synced data is still available.",
        }),
      ],
    });
  });

  it("uses generic import guidance and the operation time when no failure event is available", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: null,
        events: [event(1, { stage: "ingest", status: "succeeded" })],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "ingest",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: null,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    await expect(repository.alerts()).resolves.toEqual({
      generatedAt: "2026-07-22T18:00:00.000Z",
      alerts: [
        expect.objectContaining({
          occurredAt: "2026-07-22T18:00:00.000Z",
          datasetKeys: ["activity"],
          title: "Activities wasn’t updated",
          message:
            "Dofek imported your file, but couldn’t update activities. Your previously imported data is still available.",
          actionLabel: "Import the file again",
        }),
      ],
    });
  });

  it("uses the first available dataset timestamp when no failure event is available", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: null,
        datasetKeys: ["activity", "recovery"],
        outputManifest: { activity: ["relational"], recovery: ["relational"] },
        events: [event(1, { stage: "ingest", status: "succeeded" })],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "ingest",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: null,
        },
        {
          datasetKey: "recovery",
          currentStage: "ingest",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: new Date("2026-07-22T17:30:00.000Z"),
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    const alerts = await repository.alerts();

    expect(alerts.alerts[0]?.occurredAt).toBe("2026-07-22T17:30:00.000Z");
  });

  it("falls back to support guidance for a failed recomputation", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: "garmin",
        kind: "recompute",
        events: [
          event(1, {
            stage: "analytics",
            status: "failed",
            datasetKey: "activity",
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    await expect(repository.alerts()).resolves.toEqual({
      generatedAt: "2026-07-22T18:00:00.000Z",
      alerts: [
        {
          id: operationId,
          providerId: "garmin",
          providerLabel: "Garmin",
          datasetKeys: ["activity"],
          datasetLabels: ["Activities"],
          occurredAt: "2026-07-22T18:00:00.000Z",
          title: "Activities wasn’t updated",
          message: "Dofek couldn’t update activities. Contact support for help.",
          action: "contact_support",
          actionLabel: "Contact support",
        },
      ],
    });
  });

  it("omits a failed dataset alert when its operation is no longer available", async () => {
    const repository = new ProcessingRepository(database, userId);
    vi.spyOn(repository, "status").mockResolvedValue({
      generatedAt: "2026-07-22T18:00:00.000Z",
      scope: { providerId: null, datasets: ["activity"] },
      overallStatus: "failed",
      datasets: [
        {
          key: "activity",
          label: "Activities",
          status: "failed",
          currentStage: "analytics",
          progressPercentage: null,
          lastAdvancedAt: "2026-07-22T18:00:00.000Z",
          lastFailedAt: null,
          lastReadyAt: null,
        },
      ],
      operations: [],
    });

    await expect(repository.alerts()).resolves.toEqual({
      generatedAt: "2026-07-22T18:00:00.000Z",
      alerts: [],
    });
  });

  it.each(["strava", "withings", "kaya-export"])(
    "keeps stalled %s updates in processing status without a failure alert",
    async (providerId) => {
      mockListScopedProcessingOperations.mockResolvedValue([
        operation({
          providerId,
          kind: providerId === "kaya-export" ? "file_import" : "provider_sync",
        }),
      ]);
      mockDeriveProcessingState.mockReturnValue({
        overallStatus: "blocked",
        datasets: [
          {
            datasetKey: "activity",
            currentStage: "analytics",
            status: "blocked",
            progressPercentage: null,
            lastAdvancedAt: now,
          },
        ],
      });
      const repository = new ProcessingRepository(database, userId);

      const status = await repository.status({ datasets: ["activity"] });
      expect(status.datasets[0]?.status).toBe("blocked");
      await expect(repository.alerts()).resolves.toEqual({
        generatedAt: "2026-07-22T18:00:00.000Z",
        alerts: [],
      });
    },
  );

  it("alerts only for the failed dataset when the same operation also has a stalled update", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: "withings",
        kind: "provider_sync",
        datasetKeys: ["activity", "sleep"],
        outputManifest: {},
        createdAt: new Date("2026-07-22T17:00:00.000Z"),
        events: [
          event(1, {
            stage: "ingest",
            status: "succeeded",
            datasetKey: null,
            occurredAt: new Date("2026-07-22T17:05:00.000Z"),
          }),
          event(2, {
            stage: "analytics",
            status: "failed",
            datasetKey: "activity",
            errorCode: "analytics_failed",
            occurredAt: new Date("2026-07-22T17:50:00.000Z"),
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: new Date("2026-07-22T17:50:00.000Z"),
        },
        {
          datasetKey: "sleep",
          currentStage: "analytics",
          status: "blocked",
          progressPercentage: null,
          lastAdvancedAt: new Date("2026-07-22T17:05:00.000Z"),
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    await expect(repository.alerts()).resolves.toEqual({
      generatedAt: "2026-07-22T18:00:00.000Z",
      alerts: [
        expect.objectContaining({
          providerId: "withings",
          datasetKeys: ["activity"],
          datasetLabels: ["Activities"],
          occurredAt: "2026-07-22T17:50:00.000Z",
          action: "retry_sync",
        }),
      ],
    });
  });

  it("groups several failed datasets in one provider operation into one alert", async () => {
    const latestFailureAt = new Date("2026-07-22T17:50:00.000Z");
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: "garmin",
        kind: "provider_sync",
        datasetKeys: ["activity", "recovery", "sleep"],
        outputManifest: {
          activity: ["relational"],
          recovery: ["relational"],
          sleep: ["relational"],
        },
        events: [
          event(1, {
            stage: "analytics",
            status: "failed",
            datasetKey: "activity",
            occurredAt: new Date("2026-07-22T17:10:00.000Z"),
          }),
          event(2, {
            stage: "analytics",
            status: "failed",
            datasetKey: "recovery",
            occurredAt: new Date("2026-07-22T17:30:00.000Z"),
          }),
          event(3, {
            stage: "analytics",
            status: "failed",
            datasetKey: "sleep",
            occurredAt: latestFailureAt,
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
        {
          datasetKey: "recovery",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
        {
          datasetKey: "sleep",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    const alerts = await repository.alerts();

    expect(alerts.alerts).toHaveLength(1);
    expect(alerts.alerts[0]?.id).toBe(operationId);
    expect(alerts.alerts[0]?.datasetKeys).toEqual(["activity", "recovery", "sleep"]);
    expect(alerts.alerts[0]?.datasetLabels).toEqual(["Activities", "Recovery", "Sleep"]);
    expect(alerts.alerts[0]?.occurredAt).toBe("2026-07-22T17:50:00.000Z");
    expect(alerts.alerts[0]).toMatchObject({
      title: "Garmin activities, recovery, and sleep weren’t updated",
      message:
        "Your Garmin data synced, but Dofek couldn’t update activities, recovery, and sleep. Your previously synced data is still available.",
      action: "retry_sync",
      actionLabel: "Retry Garmin sync",
    });
  });

  it("formats a two-dataset provider alert without an Oxford comma", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: "garmin",
        kind: "provider_sync",
        datasetKeys: ["activity", "recovery"],
        outputManifest: { activity: ["relational"], recovery: ["relational"] },
        events: [
          event(1, { stage: "analytics", status: "failed", datasetKey: "activity" }),
          event(2, { stage: "analytics", status: "failed", datasetKey: "recovery" }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
        {
          datasetKey: "recovery",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    const alerts = await repository.alerts();

    expect(alerts.alerts[0]).toMatchObject({
      title: "Garmin activities and recovery weren’t updated",
      message:
        "Your Garmin data synced, but Dofek couldn’t update activities and recovery. Your previously synced data is still available.",
    });
  });

  it("formats a two-dataset provider alert with provider-specific and dataset-specific labels", async () => {
    const failedAt = new Date("2026-07-22T17:50:00.000Z");
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        providerId: "garmin",
        kind: "provider_sync",
        datasetKeys: ["providers", "activity"],
        outputManifest: {
          providers: ["relational"],
          activity: ["relational"],
        },
        events: [
          event(1, {
            stage: "analytics",
            status: "failed",
            datasetKey: "providers",
            occurredAt: failedAt,
          }),
          event(2, {
            stage: "analytics",
            status: "failed",
            datasetKey: "activity",
            occurredAt: failedAt,
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "providers",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: null,
        },
        {
          datasetKey: "activity",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: null,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    await expect(repository.alerts()).resolves.toEqual({
      generatedAt: "2026-07-22T18:00:00.000Z",
      alerts: [
        expect.objectContaining({
          datasetKeys: ["providers", "activity"],
          datasetLabels: ["Data sources", "Activities"],
          occurredAt: failedAt.toISOString(),
          title: "Garmin summary and activities weren’t updated",
          message:
            "Your Garmin data synced, but Dofek couldn’t update summary and activities. Your previously synced data is still available.",
        }),
      ],
    });
  });

  it("marks dismissed operations in status and omits them from alerts", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        events: [
          event(1, {
            stage: "analytics",
            status: "failed",
            datasetKey: "activity",
            occurredAt: new Date("2026-07-22T17:20:00.000Z"),
          }),
        ],
      }),
    ]);
    mockExecuteWithSchema.mockResolvedValue([{ operation_id: operationId }]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    const status = await repository.status({ datasets: ["activity"] });
    const alerts = await repository.alerts();

    expect(status.operations[0]?.dismissed).toBe(true);
    expect(alerts.alerts).toEqual([]);
  });

  it("alerts only for the newest current failed operation when older failed operations share the dataset", async () => {
    const newerOperationId = "10000000-0000-4000-8000-000000000051";
    const olderOperationId = "10000000-0000-4000-8000-000000000052";
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        id: newerOperationId,
        createdAt: new Date("2026-07-22T17:40:00.000Z"),
        events: [
          event(1, {
            operationId: newerOperationId,
            stage: "analytics",
            status: "failed",
            datasetKey: "activity",
            occurredAt: new Date("2026-07-22T17:50:00.000Z"),
          }),
        ],
      }),
      operation({
        id: olderOperationId,
        createdAt: new Date("2026-07-22T16:40:00.000Z"),
        events: [
          event(1, {
            operationId: olderOperationId,
            stage: "analytics",
            status: "failed",
            datasetKey: "activity",
            occurredAt: new Date("2026-07-22T16:50:00.000Z"),
          }),
        ],
      }),
    ]);
    mockDeriveProcessingState
      .mockReturnValueOnce({
        overallStatus: "failed",
        datasets: [
          {
            datasetKey: "activity",
            currentStage: "analytics",
            status: "failed",
            progressPercentage: null,
            lastAdvancedAt: new Date("2026-07-22T17:50:00.000Z"),
          },
        ],
      })
      .mockReturnValueOnce({
        overallStatus: "failed",
        datasets: [
          {
            datasetKey: "activity",
            currentStage: "analytics",
            status: "failed",
            progressPercentage: null,
            lastAdvancedAt: new Date("2026-07-22T16:50:00.000Z"),
          },
        ],
      });
    const repository = new ProcessingRepository(database, userId);

    const alerts = await repository.alerts();

    expect(alerts.alerts).toHaveLength(1);
    expect(alerts.alerts[0]?.id).toBe(newerOperationId);
    expect(alerts.alerts[0]?.datasetKeys).toEqual(["activity"]);
    expect(alerts.alerts[0]?.datasetLabels).toEqual(["Activities"]);
    expect(alerts.alerts[0]?.occurredAt).toBe("2026-07-22T17:50:00.000Z");
  });

  it("does not alert for resolved or in-progress datasets", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([operation()]);
    const repository = new ProcessingRepository(database, userId);

    await expect(repository.alerts()).resolves.toEqual({
      generatedAt: "2026-07-22T18:00:00.000Z",
      alerts: [],
    });
  });

  it("keeps model details private while preserving independent output paths", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        events: [
          event(1, {}),
          event(2, {
            stage: "canonical_commit",
            outputPath: "relational",
          }),
          event(3, {
            stage: "canonical_commit",
            outputPath: "metric_stream",
          }),
          event(4, {
            stage: "analytics",
            modelName: "activity_summary_rows",
          }),
        ],
      }),
    ]);
    const repository = new ProcessingRepository(database, userId);

    const result = await repository.status({ datasets: ["activity"] });

    expect(result.operations[0]?.timeline).toEqual([
      {
        sequence: 1,
        stage: "ingest",
        status: "succeeded",
        datasetKey: "activity",
        outputPath: null,
        occurredAt: "2026-07-22T18:00:00.000Z",
        progressPercentage: null,
        message: null,
        errorCode: null,
        errorMessage: null,
      },
      {
        sequence: 2,
        stage: "canonical_commit",
        status: "succeeded",
        datasetKey: "activity",
        outputPath: "relational",
        occurredAt: "2026-07-22T18:00:00.000Z",
        progressPercentage: null,
        message: null,
        errorCode: null,
        errorMessage: null,
      },
      {
        sequence: 3,
        stage: "canonical_commit",
        status: "succeeded",
        datasetKey: "activity",
        outputPath: "metric_stream",
        occurredAt: "2026-07-22T18:00:00.000Z",
        progressPercentage: null,
        message: null,
        errorCode: null,
        errorMessage: null,
      },
    ]);
    expect(result.operations[0]?.timeline).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ modelName: expect.any(String) })]),
    );
  });

  it("limits operation details and status to the requested datasets", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        datasetKeys: ["activity", "sleep"],
        outputManifest: { activity: ["relational"], sleep: ["relational"] },
        events: [
          event(1, { datasetKey: null }),
          event(2, { datasetKey: "activity", stage: "cdc" }),
          event(3, { datasetKey: "sleep", stage: "cdc", status: "failed" }),
        ],
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
        {
          datasetKey: "sleep",
          currentStage: "cache_refresh",
          status: "ready",
          progressPercentage: 100,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    const result = await repository.status({ datasets: ["activity"] });

    expect(result.operations[0]).toEqual(
      expect.objectContaining({
        status: "failed",
        datasets: ["activity"],
        timeline: [
          expect.objectContaining({ datasetKey: null }),
          expect.objectContaining({ datasetKey: "activity" }),
        ],
      }),
    );
  });

  it("does not include a dataset failure outside the requested scope", async () => {
    mockListScopedProcessingOperations.mockResolvedValue([
      operation({
        datasetKeys: ["activity", "sleep"],
        outputManifest: { activity: ["relational"], sleep: ["relational"] },
      }),
    ]);
    mockDeriveProcessingState.mockReturnValue({
      overallStatus: "failed",
      datasets: [
        {
          datasetKey: "activity",
          currentStage: "cache_refresh",
          status: "ready",
          progressPercentage: 100,
          lastAdvancedAt: now,
        },
        {
          datasetKey: "sleep",
          currentStage: "analytics",
          status: "failed",
          progressPercentage: null,
          lastAdvancedAt: now,
        },
      ],
    });
    const repository = new ProcessingRepository(database, userId);

    const result = await repository.status({ datasets: ["activity"] });

    expect(result.operations[0]?.status).toBe("ready");
  });

  it("delegates history with the authenticated user and pagination", async () => {
    const page = { operations: [], nextCursor: null };
    mockListProcessingHistory.mockResolvedValue(page);
    const repository = new ProcessingRepository(database, userId);

    await expect(repository.history({ cursor: operationId, limit: 25 })).resolves.toBe(page);
    expect(mockListProcessingHistory).toHaveBeenCalledWith(database, {
      userId,
      cursor: operationId,
      limit: 25,
    });
  });

  it("inserts a dismissal once and returns dismissed on repeated requests", async () => {
    mockExecuteWithSchema
      .mockResolvedValueOnce([{ operation_id: operationId }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ operation_id: operationId }]);
    const repository = new ProcessingRepository(database, userId);

    await expect(repository.dismiss(operationId)).resolves.toEqual({ dismissed: true });
    await expect(repository.dismiss(operationId)).resolves.toEqual({ dismissed: true });
    expect(mockExecuteWithSchema).toHaveBeenCalledTimes(3);
  });

  it("scopes dismissal inserts to operations owned by the authenticated user", async () => {
    mockExecuteWithSchema.mockResolvedValueOnce([{ operation_id: operationId }]);
    const repository = new ProcessingRepository(database, userId);

    await repository.dismiss(operationId);

    const compiledQuery = postgresDialect.sqlToQuery(mockExecuteWithSchema.mock.calls[0]?.[2]);
    expect(compiledQuery.sql).toContain("operation.user_id =");
    expect(compiledQuery.params).toEqual(expect.arrayContaining([userId, operationId, userId]));
  });

  it.each(["10000000-0000-4000-8000-000000000091", "10000000-0000-4000-8000-000000000092"])(
    "rejects dismissing an unknown or foreign operation (%s)",
    async (targetOperationId) => {
      mockExecuteWithSchema.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      const repository = new ProcessingRepository(database, userId);

      await expect(repository.dismiss(targetOperationId)).rejects.toMatchObject<Partial<TRPCError>>(
        {
          code: "NOT_FOUND",
          message: "Processing operation not found",
        },
      );
    },
  );
});
