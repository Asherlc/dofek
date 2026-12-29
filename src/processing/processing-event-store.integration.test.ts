import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { setupTestDatabase, type TestContext } from "../db/test-helpers.ts";
import { executeWithSchema } from "../db/typed-sql.ts";
import {
  appendProcessingStageEvent,
  createProcessingOperation,
  getLatestProcessingEvents,
  getProcessingOutputManifest,
  listProcessingDatasetsAwaitingAnalytics,
  listProcessingDatasetsAwaitingCacheRefresh,
  listProcessingHistory,
  listScopedProcessingOperations,
  recordMetricStreamBatchPublished,
  recordProcessingOutput,
  recordRelationalCanonicalCommits,
} from "./processing-event-store.ts";
import { recordCanonicalCommit } from "./test-helpers.ts";

describe("processing event store (integration)", () => {
  const userId = "00000000-0000-4000-8000-000000001852";
  const otherUserId = "00000000-0000-4000-8000-000000001853";
  const historyUserId = "00000000-0000-4000-8000-000000001854";
  let testContext: TestContext;

  beforeAll(async () => {
    testContext = await setupTestDatabase();
    await testContext.db.execute(sql`INSERT INTO fitness.user_profile (id, name)
      VALUES (${userId}, 'Processing User'),
             (${otherUserId}, 'Other Processing User'),
             (${historyUserId}, 'History Processing User')`);
  }, 120_000);

  afterAll(async () => {
    await testContext?.cleanup();
  });

  async function createOperation(ownerId = userId, correlationKey = randomUUID()) {
    return createProcessingOperation(testContext.db, {
      userId: ownerId,
      providerId: "kaya",
      kind: "provider_sync",
      externalCorrelationKey: correlationKey,
      datasetKeys: ["activity", "hiking"],
    });
  }

  const datasetStateRowSchema = z.object({
    has_output: z.boolean(),
    analytics_sequence: z.coerce.number().nullable(),
    analytics_status: z.string().nullable(),
    cache_sequence: z.coerce.number().nullable(),
    cache_status: z.string().nullable(),
  });

  interface DatasetState {
    hasOutput: boolean;
    analyticsSequence: number | null;
    analyticsStatus: string | null;
    cacheSequence: number | null;
    cacheStatus: string | null;
  }

  type AppendEventInput = Parameters<typeof appendProcessingStageEvent>[1];
  type SummaryStage = Extract<AppendEventInput["stage"], "analytics" | "cache_refresh">;
  type EventStatus = AppendEventInput["status"];
  type DatasetKey = NonNullable<AppendEventInput["datasetKey"]>;
  type OutputPath = NonNullable<AppendEventInput["outputPath"]>;

  async function getDatasetState(
    operationId: string,
    datasetKey = "activity",
  ): Promise<DatasetState | undefined> {
    const rows = await executeWithSchema(
      testContext.db,
      datasetStateRowSchema,
      sql`SELECT has_output, analytics_sequence, analytics_status, cache_sequence, cache_status
          FROM fitness.processing_dataset_state
          WHERE operation_id = ${operationId}::uuid AND dataset_key = ${datasetKey}`,
    );
    const row = rows[0];
    if (!row) return undefined;
    return {
      hasOutput: row.has_output,
      analyticsSequence: row.analytics_sequence,
      analyticsStatus: row.analytics_status,
      cacheSequence: row.cache_sequence,
      cacheStatus: row.cache_status,
    };
  }

  function expectedDatasetState(partial: Partial<DatasetState>): DatasetState {
    return {
      hasOutput: false,
      analyticsSequence: null,
      analyticsStatus: null,
      cacheSequence: null,
      cacheStatus: null,
      ...partial,
    };
  }

  async function expectDatasetState(
    operationId: string,
    partial: Partial<DatasetState>,
    datasetKey = "activity",
  ) {
    expect(await getDatasetState(operationId, datasetKey)).toEqual(expectedDatasetState(partial));
  }

  async function recordOutput(
    operationId: string,
    datasetKey: DatasetKey = "activity",
    outputPath: OutputPath = "relational",
    database: Parameters<typeof recordProcessingOutput>[0] = testContext.db,
  ) {
    return recordProcessingOutput(database, { operationId, datasetKey, outputPath });
  }

  async function appendEvent(
    operationId: string,
    input: Omit<AppendEventInput, "operationId" | "idempotencyKey"> & {
      idempotencyKey?: string;
    },
    database: Parameters<typeof appendProcessingStageEvent>[0] = testContext.db,
  ) {
    const { idempotencyKey, ...event } = input;
    return appendProcessingStageEvent(database, {
      ...event,
      operationId,
      idempotencyKey: idempotencyKey ?? `state-${event.stage}-${randomUUID()}`,
    });
  }

  async function appendSummary(
    operationId: string,
    stage: SummaryStage,
    status: EventStatus,
    datasetKey: DatasetKey = "activity",
    database: Parameters<typeof appendProcessingStageEvent>[0] = testContext.db,
  ) {
    return appendEvent(operationId, { stage, status, datasetKey }, database);
  }

  async function insertStaleSummary(
    operationId: string,
    stage: SummaryStage,
    status: EventStatus,
    sequence: number,
  ) {
    await testContext.db.execute(sql`
      INSERT INTO fitness.processing_stage_event
        (sequence, operation_id, stage, status, dataset_key, idempotency_key)
      OVERRIDING SYSTEM VALUE
      VALUES (${sequence}, ${operationId}::uuid, ${stage}, ${status}, 'activity',
        ${`state-stale-${stage}-${randomUUID()}`})`);
  }

  async function countNullDatasetRows(operationId: string) {
    const rows = await executeWithSchema(
      testContext.db,
      z.object({ count: z.coerce.number() }),
      sql`SELECT count(*)::integer AS count FROM fitness.processing_dataset_state
          WHERE operation_id = ${operationId}::uuid AND dataset_key IS NULL`,
    );
    return rows[0]?.count;
  }

  it("reuses an operation for the same external correlation key", async () => {
    const correlationKey = randomUUID();
    const first = await createOperation(userId, correlationKey);
    const repeated = await createOperation(userId, correlationKey);

    expect(repeated).toEqual(first);
  });

  it("inserts stage facts idempotently and orders them by a monotonic sequence", async () => {
    const operation = await createOperation();
    const input: Parameters<typeof appendProcessingStageEvent>[1] = {
      operationId: operation.id,
      stage: "ingest" as const,
      status: "running" as const,
      datasetKey: "activity",
      idempotencyKey: "worker-started",
      progressPercentage: 10,
    };

    const first = await appendProcessingStageEvent(testContext.db, input);
    const repeated = await appendProcessingStageEvent(testContext.db, input);
    const completed = await appendProcessingStageEvent(testContext.db, {
      ...input,
      status: "succeeded",
      idempotencyKey: "worker-completed",
      progressPercentage: 100,
    });

    expect(repeated).toEqual(first);
    expect(completed.sequence).toBeGreaterThan(first.sequence);
    expect(await getLatestProcessingEvents(testContext.db, operation.id)).toEqual([completed]);
  });

  it("records emitted output paths idempotently without storing their payloads", async () => {
    const operation = await createOperation();
    await recordProcessingOutput(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      outputPath: "relational",
    });
    await recordProcessingOutput(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      outputPath: "relational",
    });
    await recordProcessingOutput(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      outputPath: "metric_stream",
    });

    expect(await getProcessingOutputManifest(testContext.db, operation.id)).toEqual({
      activity: ["relational", "metric_stream"],
    });
  });

  it("loads scoped operations with their latest events and output manifests", async () => {
    const operation = await createOperation();
    await recordProcessingOutput(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      outputPath: "relational",
    });
    const event = await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      stage: "ingest",
      status: "succeeded",
      datasetKey: "activity",
      idempotencyKey: `scoped:${operation.id}`,
    });

    await expect(
      listScopedProcessingOperations(testContext.db, {
        userId,
        providerId: "kaya",
        datasetKeys: ["activity"],
        limit: 100,
      }),
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: operation.id,
          events: [event],
          outputManifest: { activity: ["relational"] },
        }),
      ]),
    );
  });

  it("filters push operation kind before the status limit while preserving tenant isolation", async () => {
    const push = await createProcessingOperation(testContext.db, {
      userId,
      providerId: "garmin",
      kind: "push_ingest",
      datasetKeys: ["activity"],
    });
    const legacy = await createProcessingOperation(testContext.db, {
      userId,
      providerId: "garmin",
      kind: "provider_sync",
      datasetKeys: ["activity"],
    });
    await testContext.db.execute(sql`UPDATE fitness.processing_operation
      SET created_at = now() + interval '1 minute' WHERE id = ${legacy.id}::uuid`);
    await createProcessingOperation(testContext.db, {
      userId: otherUserId,
      providerId: "garmin",
      kind: "push_ingest",
      datasetKeys: ["activity"],
    });

    const status = await listScopedProcessingOperations(testContext.db, {
      userId,
      providerId: "garmin",
      kind: "push_ingest",
      datasetKeys: ["activity"],
      limit: 1,
    });

    expect(status.map((operation) => operation.id)).toEqual([push.id]);
    const raw = await listScopedProcessingOperations(testContext.db, {
      userId,
      providerId: "garmin",
      limit: 1,
    });
    expect(raw.map((operation) => operation.id)).toEqual([legacy.id]);
  });

  it("keeps relational and metric-stream stage facts independent", async () => {
    const operation = await createOperation();
    const commonInput = {
      operationId: operation.id,
      stage: "canonical_commit" as const,
      status: "succeeded" as const,
      datasetKey: "activity" as const,
      idempotencyKey: "batch-1",
    };
    await appendProcessingStageEvent(testContext.db, {
      ...commonInput,
      outputPath: "relational",
    });
    await appendProcessingStageEvent(testContext.db, {
      ...commonInput,
      outputPath: "metric_stream",
    });

    expect(await getLatestProcessingEvents(testContext.db, operation.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ outputPath: "relational" }),
        expect.objectContaining({ outputPath: "metric_stream" }),
      ]),
    );
  });

  it("prevents stage-event mutation and deletion", async () => {
    const operation = await createOperation();
    const stageEvent = await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      stage: "ingest",
      status: "running",
      datasetKey: "activity",
      idempotencyKey: "immutable-event",
    });

    await expect(
      testContext.db.execute(
        sql`UPDATE fitness.processing_stage_event SET status = 'succeeded'
            WHERE id = ${stageEvent.id}::uuid`,
      ),
    ).rejects.toThrow();
    await expect(
      testContext.db.execute(
        sql`DELETE FROM fitness.processing_stage_event WHERE id = ${stageEvent.id}::uuid`,
      ),
    ).rejects.toThrow();
    expect(await getLatestProcessingEvents(testContext.db, operation.id)).toEqual([stageEvent]);
  });

  it("prevents relational evidence marker mutation", async () => {
    const operation = await createOperation();
    await recordCanonicalCommit(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      sourceWatermark: "immutable-watermark",
      flowNames: ["dofek_fitness_raw_analytics"],
      idempotencyKey: "immutable-marker",
    });

    await expect(
      testContext.db.execute(
        sql`UPDATE fitness.processing_flow_marker SET source_watermark = 'changed'
            WHERE operation_id = ${operation.id}::uuid`,
      ),
    ).rejects.toThrow();
  });

  it("records commit evidence, flow markers, and reconciliation dispatch atomically", async () => {
    const operation = await createOperation();
    await recordCanonicalCommit(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      sourceWatermark: randomUUID(),
      flowNames: ["dofek_fitness_raw_analytics"],
      idempotencyKey: "canonical-commit-1",
    });
    await recordCanonicalCommit(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      sourceWatermark: randomUUID(),
      flowNames: ["dofek_fitness_raw_analytics"],
      idempotencyKey: "canonical-commit-1",
    });

    const counts = await testContext.db.execute(
      sql`SELECT
            (SELECT count(*)::integer FROM fitness.processing_stage_event
              WHERE operation_id = ${operation.id}::uuid AND stage = 'canonical_commit') AS events,
            (SELECT count(*)::integer FROM fitness.processing_flow_marker
              WHERE operation_id = ${operation.id}::uuid) AS markers,
            (SELECT count(*)::integer FROM fitness.processing_stage_event
              WHERE operation_id = ${operation.id}::uuid
                AND stage = 'cdc' AND status = 'queued') AS cdc_events,
            (SELECT count(*)::integer FROM fitness.processing_queue_outbox
              WHERE operation_id = ${operation.id}::uuid) AS outbox`,
    );
    expect(counts[0]).toEqual({ events: 1, markers: 1, cdc_events: 1, outbox: 1 });
  });

  it("records metric-stream batch expectations without storing metric payloads", async () => {
    const operation = await createOperation();
    await recordMetricStreamBatchPublished(testContext.db, {
      operationId: operation.id,
      batchId: "metric-batch-1",
      datasetKeys: ["activity", "hiking"],
      expectedEventCount: 63,
    });
    await recordMetricStreamBatchPublished(testContext.db, {
      operationId: operation.id,
      batchId: "metric-batch-1",
      datasetKeys: ["activity", "hiking"],
      expectedEventCount: 63,
    });

    const counts = await testContext.db.execute(sql`SELECT
      (SELECT count(*)::integer FROM fitness.processing_metric_stream_batch
        WHERE operation_id = ${operation.id}::uuid) AS batches,
      (SELECT count(*)::integer FROM fitness.processing_operation_output
        WHERE operation_id = ${operation.id}::uuid AND output_path = 'metric_stream') AS outputs,
      (SELECT count(*)::integer FROM fitness.processing_stage_event
        WHERE operation_id = ${operation.id}::uuid
          AND stage = 'canonical_commit'
          AND output_path = 'metric_stream') AS events,
      (SELECT count(*)::integer FROM fitness.processing_stage_event
        WHERE operation_id = ${operation.id}::uuid
          AND stage = 'cdc'
          AND status = 'queued'
          AND output_path = 'metric_stream') AS cdc_events,
      (SELECT count(*)::integer FROM fitness.processing_queue_outbox
        WHERE operation_id = ${operation.id}::uuid) AS outbox`);

    expect(counts[0]).toEqual({ batches: 1, outputs: 2, events: 2, cdc_events: 2, outbox: 1 });
    expect(await getProcessingOutputManifest(testContext.db, operation.id)).toEqual({
      activity: ["metric_stream"],
      hiking: ["metric_stream"],
    });
  });

  it("enqueues every distinct relational batch for a long-running operation", async () => {
    const operation = await createOperation();
    for (const batchKey of ["relational-batch-1", "relational-batch-2"]) {
      await recordCanonicalCommit(testContext.db, {
        operationId: operation.id,
        datasetKey: "activity",
        sourceWatermark: batchKey,
        flowNames: ["dofek_fitness_raw_analytics"],
        idempotencyKey: batchKey,
      });
    }

    const counts = await testContext.db.execute(sql`SELECT
      (SELECT count(*)::integer FROM fitness.processing_flow_marker
        WHERE operation_id = ${operation.id}::uuid) AS markers,
      (SELECT count(*)::integer FROM fitness.processing_queue_outbox
        WHERE operation_id = ${operation.id}::uuid) AS outbox`);

    expect(counts[0]).toEqual({ markers: 2, outbox: 2 });
  });

  it("records one relational fence for every emitted dataset in one transaction", async () => {
    const operation = await createOperation();

    await recordRelationalCanonicalCommits(testContext.db, {
      operationId: operation.id,
      datasetKeys: ["activity", "nutrition"],
      idempotencyKey: "provider-write-batch-1",
    });

    const evidence = await testContext.db.execute(sql`SELECT
      (SELECT count(*)::integer FROM fitness.processing_operation_output
        WHERE operation_id = ${operation.id}::uuid AND output_path = 'relational') AS outputs,
      (SELECT count(*)::integer FROM fitness.processing_flow_marker
        WHERE operation_id = ${operation.id}::uuid) AS markers,
      (SELECT count(*)::integer FROM fitness.processing_stage_event
        WHERE operation_id = ${operation.id}::uuid
          AND stage = 'canonical_commit'
          AND output_path = 'relational') AS events`);

    expect(evidence[0]).toEqual({ outputs: 2, markers: 1, events: 2 });
  });

  it("keeps history tenant-scoped and cursor-paginated", async () => {
    const ownedFirst = await createOperation(historyUserId);
    const ownedSecond = await createOperation(historyUserId);
    await createOperation(otherUserId);

    const firstPage = await listProcessingHistory(testContext.db, {
      userId: historyUserId,
      limit: 1,
    });
    const secondPage = await listProcessingHistory(testContext.db, {
      userId: historyUserId,
      limit: 10,
      cursor: firstPage.nextCursor,
    });

    expect(firstPage.operations).toHaveLength(1);
    expect(secondPage.operations.map(({ id }) => id)).toEqual(
      expect.arrayContaining(
        [ownedFirst.id, ownedSecond.id].filter((id) => id !== firstPage.operations[0]?.id),
      ),
    );
    expect([...firstPage.operations, ...secondPage.operations]).toHaveLength(2);
  });

  it("selects datasets only when their durable prerequisite stage completed", async () => {
    const operation = await createOperation();
    await recordProcessingOutput(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      outputPath: "relational",
    });
    for (const eventInput of [
      { stage: "ingest", status: "succeeded", outputPath: null },
      { stage: "canonical_commit", status: "succeeded", outputPath: "relational" },
      { stage: "cdc", status: "succeeded", outputPath: "relational" },
    ] as const) {
      await appendProcessingStageEvent(testContext.db, {
        operationId: operation.id,
        datasetKey: "activity",
        ...eventInput,
        idempotencyKey: `awaiting-${eventInput.stage}`,
      });
    }

    expect(await listProcessingDatasetsAwaitingAnalytics(testContext.db)).toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
    });
    expect(await listProcessingDatasetsAwaitingCacheRefresh(testContext.db)).not.toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
      userId,
    });

    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      stage: "analytics",
      status: "succeeded",
      idempotencyKey: "awaiting-analytics",
    });

    expect(await listProcessingDatasetsAwaitingCacheRefresh(testContext.db)).toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
      userId,
    });
  });

  it("requires a matching processing output before awaiting cache refresh", async () => {
    const operation = await createOperation();
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      stage: "analytics",
      status: "succeeded",
      idempotencyKey: `analytics-without-output-${randomUUID()}`,
    });
    const target = { operationId: operation.id, datasetKey: "activity" as const, userId };

    expect(await listProcessingDatasetsAwaitingCacheRefresh(testContext.db)).not.toContainEqual(
      target,
    );

    await recordProcessingOutput(testContext.db, {
      operationId: operation.id,
      datasetKey: "hiking",
      outputPath: "relational",
    });
    expect(await listProcessingDatasetsAwaitingCacheRefresh(testContext.db)).not.toContainEqual(
      target,
    );

    await recordProcessingOutput(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      outputPath: "relational",
    });
    expect(await listProcessingDatasetsAwaitingCacheRefresh(testContext.db)).toContainEqual(target);
  });

  it("treats the latest analytics and cache summaries as authoritative across retries and reopens", async () => {
    const operation = await createOperation();
    await recordProcessingOutput(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      outputPath: "relational",
    });
    const append = (
      stage: "ingest" | "cdc" | "analytics" | "cache_refresh",
      status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "skipped",
      extra: { outputPath?: "relational" | "metric_stream" } = {},
    ) =>
      appendProcessingStageEvent(testContext.db, {
        operationId: operation.id,
        datasetKey: "activity",
        stage,
        status,
        ...extra,
        idempotencyKey: `${stage}-${status}-${randomUUID()}`,
      });
    await append("ingest", "succeeded");
    await append("cdc", "succeeded", { outputPath: "relational" });

    await append("analytics", "skipped");
    expect(await listProcessingDatasetsAwaitingAnalytics(testContext.db)).not.toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
    });

    // A newer queued summary reopens the dataset for another analytics attempt.
    await append("analytics", "queued");
    expect(await listProcessingDatasetsAwaitingAnalytics(testContext.db)).toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
    });

    await append("analytics", "succeeded");
    expect(await listProcessingDatasetsAwaitingAnalytics(testContext.db)).not.toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
    });
    expect(await listProcessingDatasetsAwaitingCacheRefresh(testContext.db)).toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
      userId,
    });

    await append("cache_refresh", "succeeded");
    expect(await listProcessingDatasetsAwaitingCacheRefresh(testContext.db)).not.toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
      userId,
    });

    // A newer running cache summary reopens the dataset for cache refresh again.
    await append("cache_refresh", "running");
    expect(await listProcessingDatasetsAwaitingCacheRefresh(testContext.db)).toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
      userId,
    });
  });

  it("accepts a global null-dataset ingest until a newer dataset ingest supersedes it", async () => {
    const operation = await createOperation();
    await recordProcessingOutput(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      outputPath: "relational",
    });
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      stage: "ingest",
      status: "succeeded",
      idempotencyKey: `global-ingest-${randomUUID()}`,
    });
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      stage: "cdc",
      status: "succeeded",
      outputPath: "relational",
      idempotencyKey: `global-cdc-${randomUUID()}`,
    });

    expect(await listProcessingDatasetsAwaitingAnalytics(testContext.db)).toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
    });

    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      stage: "ingest",
      status: "failed",
      idempotencyKey: `dataset-ingest-${randomUUID()}`,
    });

    expect(await listProcessingDatasetsAwaitingAnalytics(testContext.db)).not.toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
    });
  });

  it("waits for every output path cdc to succeed before selecting a dataset for analytics", async () => {
    const operation = await createOperation();
    await recordProcessingOutput(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      outputPath: "relational",
    });
    await recordProcessingOutput(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      outputPath: "metric_stream",
    });
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      stage: "ingest",
      status: "succeeded",
      idempotencyKey: `extra-path-ingest-${randomUUID()}`,
    });
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      stage: "cdc",
      status: "succeeded",
      outputPath: "relational",
      idempotencyKey: `extra-path-cdc-relational-${randomUUID()}`,
    });

    expect(await listProcessingDatasetsAwaitingAnalytics(testContext.db)).not.toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
    });

    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      stage: "cdc",
      status: "succeeded",
      outputPath: "metric_stream",
      idempotencyKey: `extra-path-cdc-metric-${randomUUID()}`,
    });

    expect(await listProcessingDatasetsAwaitingAnalytics(testContext.db)).toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
    });
  });

  it("ignores per-model analytics and cache statuses when selecting summary candidates", async () => {
    const operation = await createOperation();
    await recordProcessingOutput(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      outputPath: "relational",
    });
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      stage: "ingest",
      status: "succeeded",
      idempotencyKey: `per-model-ingest-${randomUUID()}`,
    });
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      stage: "cdc",
      status: "succeeded",
      outputPath: "relational",
      idempotencyKey: `per-model-cdc-${randomUUID()}`,
    });

    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      stage: "analytics",
      status: "succeeded",
      modelName: "some-model",
      idempotencyKey: `per-model-analytics-${randomUUID()}`,
    });
    expect(await listProcessingDatasetsAwaitingAnalytics(testContext.db)).toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
    });

    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      stage: "analytics",
      status: "succeeded",
      idempotencyKey: `summary-analytics-${randomUUID()}`,
    });
    expect(await listProcessingDatasetsAwaitingCacheRefresh(testContext.db)).toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
      userId,
    });

    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      stage: "cache_refresh",
      status: "succeeded",
      modelName: "some-model",
      idempotencyKey: `per-model-cache-${randomUUID()}`,
    });
    expect(await listProcessingDatasetsAwaitingCacheRefresh(testContext.db)).toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
      userId,
    });

    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      stage: "cache_refresh",
      status: "succeeded",
      idempotencyKey: `summary-cache-${randomUUID()}`,
    });
    expect(await listProcessingDatasetsAwaitingCacheRefresh(testContext.db)).not.toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
      userId,
    });
  });

  it("materializes dataset state from summaries recorded before output arrives", async () => {
    const operation = await createOperation();
    const analytics = await appendSummary(operation.id, "analytics", "succeeded");
    const cache = await appendSummary(operation.id, "cache_refresh", "succeeded");
    const summaries = {
      analyticsSequence: analytics.sequence,
      analyticsStatus: "succeeded",
      cacheSequence: cache.sequence,
      cacheStatus: "succeeded",
    };
    await expectDatasetState(operation.id, summaries);
    await recordOutput(operation.id);
    await expectDatasetState(operation.id, { ...summaries, hasOutput: true });
  });

  it("reopens each dataset-state stage independently on newer summaries", async () => {
    const operation = await createOperation();
    await recordOutput(operation.id);
    const a1 = await appendSummary(operation.id, "analytics", "succeeded");
    await expectDatasetState(operation.id, {
      hasOutput: true,
      analyticsSequence: a1.sequence,
      analyticsStatus: "succeeded",
    });
    const a2 = await appendSummary(operation.id, "analytics", "queued");
    await expectDatasetState(operation.id, {
      hasOutput: true,
      analyticsSequence: a2.sequence,
      analyticsStatus: "queued",
    });
    const c1 = await appendSummary(operation.id, "cache_refresh", "succeeded");
    await expectDatasetState(operation.id, {
      hasOutput: true,
      analyticsSequence: a2.sequence,
      analyticsStatus: "queued",
      cacheSequence: c1.sequence,
      cacheStatus: "succeeded",
    });
    const a3 = await appendSummary(operation.id, "analytics", "succeeded");
    await expectDatasetState(operation.id, {
      hasOutput: true,
      analyticsSequence: a3.sequence,
      analyticsStatus: "succeeded",
      cacheSequence: c1.sequence,
      cacheStatus: "succeeded",
    });
    const c2 = await appendSummary(operation.id, "cache_refresh", "running");
    await expectDatasetState(operation.id, {
      hasOutput: true,
      analyticsSequence: a3.sequence,
      analyticsStatus: "succeeded",
      cacheSequence: c2.sequence,
      cacheStatus: "running",
    });
  });

  it("ignores per-model, null-dataset, and non-summary events in dataset state", async () => {
    const operation = await createOperation();
    await recordOutput(operation.id);
    for (const input of [
      { stage: "analytics", status: "succeeded", datasetKey: "activity", modelName: "some-model" },
      { stage: "analytics", status: "succeeded" },
      { stage: "cache_refresh", status: "succeeded", datasetKey: "activity", modelName: "x" },
      { stage: "ingest", status: "succeeded", datasetKey: "activity" },
      { stage: "cdc", status: "succeeded", datasetKey: "activity", outputPath: "relational" },
    ] satisfies Omit<AppendEventInput, "operationId" | "idempotencyKey">[]) {
      await appendEvent(operation.id, input);
    }
    await expectDatasetState(operation.id, { hasOutput: true });
    expect(await countNullDatasetRows(operation.id)).toBe(0);
    const analytics = await appendSummary(operation.id, "analytics", "failed");
    await expectDatasetState(operation.id, {
      hasOutput: true,
      analyticsSequence: analytics.sequence,
      analyticsStatus: "failed",
    });
  });

  it("keeps dataset state independent across datasets and output paths", async () => {
    const operation = await createOperation();
    await recordOutput(operation.id);
    await recordOutput(operation.id, "activity", "metric_stream");
    await recordOutput(operation.id, "hiking");
    const analytics = await appendSummary(operation.id, "analytics", "succeeded");
    const cache = await appendSummary(operation.id, "cache_refresh", "skipped");
    await recordOutput(operation.id, "hiking", "metric_stream");
    const activityState = {
      hasOutput: true,
      analyticsSequence: analytics.sequence,
      analyticsStatus: "succeeded",
      cacheSequence: cache.sequence,
      cacheStatus: "skipped",
    };
    await expectDatasetState(operation.id, activityState);
    await expectDatasetState(operation.id, { hasOutput: true }, "hiking");
    const hikingAnalytics = await appendSummary(operation.id, "analytics", "queued", "hiking");
    await expectDatasetState(
      operation.id,
      {
        hasOutput: true,
        analyticsSequence: hikingAnalytics.sequence,
        analyticsStatus: "queued",
      },
      "hiking",
    );
    await expectDatasetState(operation.id, activityState);
  });

  it("ignores stale-sequence summary events in dataset state", async () => {
    const operation = await createOperation();
    await recordOutput(operation.id);
    const analytics = await appendSummary(operation.id, "analytics", "succeeded");
    const cache = await appendSummary(operation.id, "cache_refresh", "succeeded");
    await insertStaleSummary(operation.id, "analytics", "queued", analytics.sequence - 1);
    await insertStaleSummary(operation.id, "cache_refresh", "running", cache.sequence - 1);
    await expectDatasetState(operation.id, {
      hasOutput: true,
      analyticsSequence: analytics.sequence,
      analyticsStatus: "succeeded",
      cacheSequence: cache.sequence,
      cacheStatus: "succeeded",
    });
  });

  it("cascades dataset state rows when the operation is deleted", async () => {
    const operation = await createOperation();
    await recordOutput(operation.id);
    const analytics = await appendSummary(operation.id, "analytics", "succeeded");
    await expectDatasetState(operation.id, {
      hasOutput: true,
      analyticsSequence: analytics.sequence,
      analyticsStatus: "succeeded",
    });
    await testContext.db.execute(
      sql`DELETE FROM fitness.processing_operation WHERE id = ${operation.id}::uuid`,
    );
    expect(await getDatasetState(operation.id)).toBeUndefined();
  });

  it("rolls back dataset state writes with their transaction", async () => {
    const operation = await createOperation();
    await expect(
      testContext.db.transaction(async (tx) => {
        await recordOutput(operation.id, "activity", "relational", tx);
        await appendSummary(operation.id, "analytics", "succeeded", "activity", tx);
        throw new Error("rollback dataset state");
      }),
    ).rejects.toThrow("rollback dataset state");
    expect(await getDatasetState(operation.id)).toBeUndefined();
  });
});
