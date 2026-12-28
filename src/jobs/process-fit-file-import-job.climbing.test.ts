import { fileURLToPath } from "node:url";
import { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  FitStreamConsumer,
  FitStreamMetadata,
  FitWorkoutStructureMessage,
} from "../fit/stream-decoder.ts";
import { exactLambertsWorkout } from "../fit/test-helpers.ts";
import { makeTransactionalTestDatabase } from "../providers/test-helpers.ts";
import { importFitFile } from "./process-fit-file-import-job.ts";

const mocks = vi.hoisted(() => ({
  stream: vi.fn(),
  upsertActivity: vi.fn().mockResolvedValue({ id: "activity-row-1" }),
  persistClimbing: vi.fn(),
  deviceObservations: vi.fn(),
}));
vi.mock("../provider-artifact-storage.ts", () => ({
  createProviderArtifactStorageFromEnv: () => ({
    retainFile: vi
      .fn()
      .mockResolvedValue(`provider-artifacts/user-1/fit-file/${"a".repeat(64)}.fit`),
  }),
}));
vi.mock("@sentry/node", () => ({ captureException: vi.fn() }));
vi.mock("../db/metric-stream-writer.ts", () => ({
  replaceMetricStreamBatch: vi.fn(),
  writeMetricStreamBatch: vi.fn(),
  writeMetricStreamBatchForScope: vi.fn(),
}));
vi.mock("../db/provider-activity-sync.ts", () => ({
  findUniqueProviderActivityByExactIdentity: vi.fn(),
  upsertProviderActivity: mocks.upsertActivity,
}));
vi.mock("../db/climbing-log-sync.ts", () => ({ persistClimbingLogEntries: mocks.persistClimbing }));
vi.mock("../db/activity-device-observations.ts", () => ({
  replaceActivityDeviceObservations: mocks.deviceObservations,
}));
vi.mock("../db/fit-workout-intervals.ts", () => ({ replaceFitWorkoutIntervals: vi.fn() }));
vi.mock("../fit/stream-decoder.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fit/stream-decoder.ts")>()),
  streamFitFile: mocks.stream,
}));
vi.mock("../sync-metrics.ts", () => ({
  fitImportDroppedFieldOccurrencesTotal: { add: vi.fn() },
  fitImportFilesWithDroppedFieldTotal: { add: vi.fn() },
}));
vi.mock("../logger.ts", () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));

const userId = "00000000-0000-4000-8000-000000000001";
const activityId = "activity-row-1";
const providerId = "fit-file";
const sourceName = "FIT File";
const activeSplit = {
  split_type: 9,
  status: 2,
  num_falls: 1,
  climb_grading_scale: 8,
  climb_grade_value: 6,
  start_time: "2026-07-01T12:00:00Z",
  end_time: "2026-07-01T12:00:12Z",
  total_timer_time: 12,
};
const restSplit = { split_type: 10, total_timer_time: 30 };

function metadata(sport = "rock_climbing", subSport = "generic"): FitStreamMetadata {
  return {
    fileId: null,
    fileType: 4,
    fileTypeName: "activity",
    fieldOccurrences: [{ messageType: "file_id", field: "type", occurrences: 1 }],
    recoveryError: null,
    isWeightFile: false,
    session: {
      sport,
      subSport,
      startTime: new Date("2026-07-01T12:00:00Z"),
      totalElapsedTime: 1800,
      totalTimerTime: 1800,
      totalDistance: 0,
      raw: { sport, sub_sport: subSport },
    },
  };
}

async function runImport(input: FitStreamMetadata, batches: FitWorkoutStructureMessage[][]) {
  const execute = vi.fn();
  const database = makeTransactionalTestDatabase({
    execute,
    select: vi.fn(),
    insert: vi.fn(),
    delete: vi.fn(),
  });
  const transaction = vi.spyOn(database, "transaction");
  mocks.stream.mockImplementationOnce(async (_filePath: string, consumer: FitStreamConsumer) => {
    await consumer.onMetadata(input);
    for (const batch of batches) await consumer.onWorkoutStructureBatch?.(batch);
    return { messageCount: batches.reduce((count, batch) => count + batch.length, 0) };
  });
  const result = await importFitFile(
    database,
    {
      filePath: fileURLToPath(new URL("../fit/fixtures/climbing.fit", import.meta.url)),
      originalPath: "workout_123.fit",
      userId,
      providerId,
      sourceName,
    },
    async () => {},
  );
  expect(result.errors).toEqual([]);
  const dialect = new PgDialect();
  const queries = execute.mock.calls.map(([query]) => {
    if (!(query instanceof SQL)) throw new Error("Expected a database query");
    return dialect.sqlToQuery(query);
  });
  return { database, transaction, queries };
}

function expectedEntry(raw: Record<string, unknown>, ordinal: number) {
  return expect.objectContaining({
    externalId: `fit:climb:${activityId}:${ordinal}`,
    activityId,
    title: `Climb ${ordinal}`,
    sourceName,
    discipline: "rock_climbing",
    raw,
  });
}

const lockQuery = expect.objectContaining({
  sql: expect.stringContaining("pg_advisory_xact_lock"),
  params: [`climbing-graph:${userId}:${providerId}`],
});
const retireQuery = expect.objectContaining({
  sql: expect.stringContaining("SET provider_absent_at = NOW()"),
  params: [userId, providerId, activityId, `fit:climb:${activityId}:%`],
});

beforeEach(() => vi.clearAllMocks());

describe("FIT climbing activity import", () => {
  it("reconciles a complete activity and retains active split order and evidence across batches", async () => {
    const completed = {
      ...activeSplit,
      status: 3,
      num_falls: 0,
      start_time: "2026-07-01T12:00:42Z",
    };
    const final = { split_type: 9, message_index: 3 };
    const { database, transaction, queries } = await runImport(metadata(), [
      [{ messageType: "split", raw: restSplit }],
      [
        { messageType: "split", raw: activeSplit },
        { messageType: "lap", raw: activeSplit },
        { messageType: "split", raw: completed },
      ],
      [
        { messageType: "split", raw: restSplit },
        { messageType: "split", raw: final },
      ],
    ]);
    expect(mocks.upsertActivity).toHaveBeenCalledWith(
      database,
      expect.objectContaining({
        activityType: { canonicalType: "climbing", providerType: "rock_climbing", modality: null },
      }),
      expect.anything(),
    );
    expect(transaction).toHaveBeenCalledOnce();
    expect(queries).toEqual([
      lockQuery,
      retireQuery,
      expect.objectContaining({ sql: expect.stringContaining("UPDATE fitness.activity") }),
    ]);
    expect(mocks.persistClimbing).toHaveBeenCalledTimes(2);
    expect(mocks.persistClimbing).toHaveBeenNthCalledWith(1, database, {
      userId,
      providerId,
      entries: [expectedEntry(activeSplit, 1), expectedEntry(completed, 2)],
    });
    expect(mocks.persistClimbing).toHaveBeenNthCalledWith(2, database, {
      userId,
      providerId,
      entries: [expectedEntry(final, 3)],
    });
  });

  it("retires a complete bouldering activity's stale entries even with only resting splits", async () => {
    const { database, transaction, queries } = await runImport(
      metadata("rock_climbing", "bouldering"),
      [[{ messageType: "split", raw: restSplit }]],
    );
    expect(mocks.upsertActivity).toHaveBeenCalledWith(
      database,
      expect.objectContaining({
        activityType: { canonicalType: "climbing", providerType: "bouldering", modality: null },
      }),
      expect.anything(),
    );
    expect(transaction).toHaveBeenCalledOnce();
    expect(queries.slice(0, 2)).toEqual([lockQuery, retireQuery]);
    expect(mocks.persistClimbing).not.toHaveBeenCalled();
  });

  it.each([
    { fileType: 4, recoveryError: "damaged tail" },
    { fileType: null, recoveryError: null },
  ])("preserves prior entries for incomplete activity evidence %j", async (overrides) => {
    const { database, transaction, queries } = await runImport(
      { ...metadata("rock_climbing", "indoor_climbing"), ...overrides },
      [[{ messageType: "split", raw: activeSplit }]],
    );
    expect(transaction).toHaveBeenCalledOnce();
    expect(queries).toEqual([
      lockQuery,
      expect.objectContaining({ sql: expect.stringContaining("UPDATE fitness.activity") }),
    ]);
    expect(mocks.persistClimbing).toHaveBeenCalledExactlyOnceWith(database, {
      userId,
      providerId,
      entries: [expectedEntry(activeSplit, 1)],
    });
  });

  it("keeps unrelated splits out of climbing entries and a complete cycling test", async () => {
    const { transaction, database } = await runImport(metadata("cycling", "indoor_cycling"), [
      [{ messageType: "split", raw: activeSplit }, ...exactLambertsWorkout()],
    ]);
    expect(mocks.upsertActivity).toHaveBeenCalledWith(
      database,
      expect.objectContaining({
        activityType: expect.objectContaining({ canonicalType: "cycling" }),
      }),
      expect.anything(),
    );
    expect(transaction).not.toHaveBeenCalled();
    expect(mocks.persistClimbing).not.toHaveBeenCalled();
    expect(mocks.deviceObservations).toHaveBeenCalledWith(
      database,
      { activityId, userId },
      expect.anything(),
      expect.objectContaining({
        intervals: expect.arrayContaining([expect.objectContaining({ segment: "lsct_stage_1" })]),
      }),
    );
  });
});
