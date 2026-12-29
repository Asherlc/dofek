import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { type ClickHouseClient, createClickHouseClientFromEnv } from "../db/clickhouse.ts";
import { buildPostgresFitnessRawTableStatements } from "../db/clickhouse-raw-tables.ts";
import { setupTestDatabase, type TestContext } from "../db/test-helpers.ts";
import { executeWithSchema } from "../db/typed-sql.ts";
import { buildMetricStreamProcessingAcknowledgementTableSql } from "../metric-stream/clickhouse-table.ts";
import {
  appendProcessingStageEvent,
  createProcessingOperation,
  getLatestProcessingEvents,
  listProcessingDatasetsAwaitingAnalytics,
  recordMetricStreamBatchPublished,
} from "./processing-event-store.ts";
import {
  reconcilePendingProcessingOperations,
  wakePendingProcessingBatch,
} from "./processing-reconciler.ts";
import { recordCanonicalCommit } from "./test-helpers.ts";

describe("processing reconciler (integration)", () => {
  let testContext: TestContext;
  let clickHouseClient: ClickHouseClient;
  const operationIds: string[] = [];

  beforeAll(async () => {
    testContext = await setupTestDatabase();
    clickHouseClient = createClickHouseClientFromEnv();
    await clickHouseClient.command({ query: "CREATE DATABASE IF NOT EXISTS postgres_fitness" });
    await clickHouseClient.command({ query: "CREATE DATABASE IF NOT EXISTS ingest" });
    const markerTableStatement = buildPostgresFitnessRawTableStatements().find((statement) =>
      statement.includes("postgres_fitness.processing_flow_marker ("),
    );
    if (!markerTableStatement) throw new Error("Missing processing flow marker table statement");
    await clickHouseClient.command({ query: markerTableStatement });
    const providerInventoryMarkerTableStatement = buildPostgresFitnessRawTableStatements().find(
      (statement) =>
        statement.includes("postgres_fitness.processing_flow_marker_provider_inventory ("),
    );
    if (!providerInventoryMarkerTableStatement) {
      throw new Error("Missing provider inventory processing flow marker table statement");
    }
    await clickHouseClient.command({ query: providerInventoryMarkerTableStatement });
    await clickHouseClient.command({
      query: buildMetricStreamProcessingAcknowledgementTableSql(),
    });
  }, 120_000);

  afterAll(async () => {
    if (operationIds.length > 0) {
      const queryParameters = { operation_ids: operationIds };
      await clickHouseClient.command({
        query: `ALTER TABLE postgres_fitness.processing_flow_marker
          DELETE WHERE operation_id IN {operation_ids:Array(UUID)}
          SETTINGS mutations_sync = 1`,
        query_params: queryParameters,
      });
      await clickHouseClient.command({
        query: `ALTER TABLE postgres_fitness.processing_flow_marker_provider_inventory
          DELETE WHERE operation_id IN {operation_ids:Array(UUID)}
          SETTINGS mutations_sync = 1`,
        query_params: queryParameters,
      });
      await clickHouseClient.command({
        query: `ALTER TABLE ingest.metric_stream_processing_acknowledgement
          DELETE WHERE operation_id IN {operation_ids:Array(UUID)}
          SETTINGS mutations_sync = 1`,
        query_params: queryParameters,
      });
    }
    await clickHouseClient?.close?.();
    await testContext?.cleanup();
  });

  it("advances relational CDC only after ClickHouse contains the exact PeerDB marker", async () => {
    const operation = await createProcessingOperation(testContext.db, {
      userId: null,
      providerId: "kaya-export",
      kind: "file_import",
      externalCorrelationKey: "reconciler-relational",
      datasetKeys: ["activity"],
    });
    operationIds.push(operation.id);
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      stage: "ingest",
      status: "running",
      idempotencyKey: "ingest-running",
    });
    await recordCanonicalCommit(testContext.db, {
      operationId: operation.id,
      datasetKey: "activity",
      sourceWatermark: "0/1852",
      flowNames: ["dofek_fitness_raw_analytics"],
      idempotencyKey: "relational-batch-1",
    });

    await expect(
      reconcilePendingProcessingOperations({
        requestAnalyticsRefresh: async () => {},
        database: testContext.db,
        clickHouseClient,
      }),
    ).resolves.toMatchObject({ completed: 0, waiting: 1 });

    await clickHouseClient.command({
      query: `INSERT INTO postgres_fitness.processing_flow_marker (
          id, operation_id, dataset_key, flow_name, batch_key, source_watermark,
          created_at, _peerdb_version
        ) VALUES (
          generateUUIDv4(), {operation_id:UUID}, 'activity',
          'dofek_fitness_raw_analytics', 'relational-batch-1', '0/1852', now64(6), 1
        )`,
      query_params: { operation_id: operation.id },
    });

    let refreshRequests = 0;
    const requestAnalyticsRefresh = async () => {
      refreshRequests += 1;
    };
    await expect(
      reconcilePendingProcessingOperations({
        requestAnalyticsRefresh,
        database: testContext.db,
        clickHouseClient,
      }),
    ).resolves.toMatchObject({ completed: 0, waiting: 1 });
    expect(refreshRequests).toBe(0);
    expect(await listProcessingDatasetsAwaitingAnalytics(testContext.db)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ operationId: operation.id })]),
    );

    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      stage: "ingest",
      status: "succeeded",
      idempotencyKey: "ingest-succeeded",
    });
    await expect(
      reconcilePendingProcessingOperations({
        requestAnalyticsRefresh,
        database: testContext.db,
        clickHouseClient,
      }),
    ).resolves.toMatchObject({ completed: 1, waiting: 0 });
    expect(refreshRequests).toBe(1);
    expect(await listProcessingDatasetsAwaitingAnalytics(testContext.db)).toEqual(
      expect.arrayContaining([{ operationId: operation.id, datasetKey: "activity" }]),
    );
    const events = await getLatestProcessingEvents(testContext.db, operation.id);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: "cdc",
          status: "succeeded",
          datasetKey: "activity",
          outputPath: "relational",
        }),
        expect.objectContaining({
          stage: "analytics",
          status: "queued",
          datasetKey: "activity",
        }),
      ]),
    );
  });

  it("advances metric CDC only after ClickHouse contains the exact sink batch receipt", async () => {
    const operation = await createProcessingOperation(testContext.db, {
      userId: null,
      providerId: "fit-file",
      kind: "file_import",
      externalCorrelationKey: "reconciler-metric",
      datasetKeys: ["recovery"],
    });
    operationIds.push(operation.id);
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      stage: "ingest",
      status: "succeeded",
      idempotencyKey: "ingest-succeeded",
    });
    await recordMetricStreamBatchPublished(testContext.db, {
      operationId: operation.id,
      batchId: "metric-batch-1",
      datasetKeys: ["recovery"],
      expectedEventCount: 2,
    });

    await expect(
      reconcilePendingProcessingOperations({
        requestAnalyticsRefresh: async () => {},
        database: testContext.db,
        clickHouseClient,
      }),
    ).resolves.toMatchObject({ completed: 0, waiting: 1 });

    await clickHouseClient.command({
      query: `INSERT INTO ingest.metric_stream_processing_acknowledgement (
          operation_id, batch_id, dataset_keys, expected_event_count,
          topic, topic_partition, marker_offset
        ) VALUES (
          {operation_id:UUID}, 'metric-batch-1', ['recovery'], 2,
          'metric-stream-v1', 0, 12
        )`,
      query_params: { operation_id: operation.id },
    });

    await expect(
      reconcilePendingProcessingOperations({
        requestAnalyticsRefresh: async () => {},
        database: testContext.db,
        clickHouseClient,
      }),
    ).resolves.toMatchObject({ completed: 1, waiting: 0 });
  });

  it("keeps an old operation pending when a fresh metric batch was published", async () => {
    const operation = await createProcessingOperation(testContext.db, {
      userId: null,
      providerId: "fit-file",
      kind: "file_import",
      externalCorrelationKey: `reconciler-old-operation-fresh-output-${randomUUID()}`,
      datasetKeys: ["recovery"],
    });
    operationIds.push(operation.id);
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      stage: "ingest",
      status: "running",
      idempotencyKey: "ingest-running",
    });
    await recordMetricStreamBatchPublished(testContext.db, {
      operationId: operation.id,
      batchId: "metric-batch-old",
      datasetKeys: ["recovery"],
      expectedEventCount: 2,
    });
    await testContext.db.execute(sql`UPDATE fitness.processing_operation
      SET created_at = now() - interval '8 days'
      WHERE id = ${operation.id}::uuid`);
    await testContext.db.execute(sql`UPDATE fitness.processing_queue_outbox
      SET created_at = now() - interval '8 days'
      WHERE operation_id = ${operation.id}::uuid
        AND queue_name = 'processing-reconcile'
        AND job_id = ${`${operation.id}:metric-batch-old`}`);
    await recordMetricStreamBatchPublished(testContext.db, {
      operationId: operation.id,
      batchId: "metric-batch-fresh",
      datasetKeys: ["recovery"],
      expectedEventCount: 3,
    });

    await expect(
      reconcilePendingProcessingOperations({
        requestAnalyticsRefresh: async () => {},
        database: testContext.db,
        clickHouseClient,
      }),
    ).resolves.toMatchObject({ abandoned: 0, waiting: 1 });
    const eventsBeforeReceipts = await getLatestProcessingEvents(testContext.db, operation.id);
    expect(eventsBeforeReceipts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: "cdc", status: "running", errorCode: null }),
      ]),
    );
    expect(eventsBeforeReceipts).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ errorCode: "processing_stalled" })]),
    );
    await expect(
      executeWithSchema(
        testContext.db,
        z.object({ pending_count: z.coerce.number() }),
        sql`SELECT count(*) AS pending_count
            FROM fitness.processing_queue_outbox
            WHERE operation_id = ${operation.id}::uuid
              AND queue_name = 'processing-reconcile'
              AND status IN ('pending', 'dispatched', 'failed')`,
      ),
    ).resolves.toEqual([{ pending_count: 2 }]);

    await clickHouseClient.command({
      query: `INSERT INTO ingest.metric_stream_processing_acknowledgement (
          operation_id, batch_id, dataset_keys, expected_event_count,
          topic, topic_partition, marker_offset
        ) VALUES
          ({operation_id:UUID}, 'metric-batch-old', ['recovery'], 2, 'metric-stream-v1', 0, 12),
          ({operation_id:UUID}, 'metric-batch-fresh', ['recovery'], 3, 'metric-stream-v1', 0, 13)`,
      query_params: { operation_id: operation.id },
    });
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      stage: "ingest",
      status: "succeeded",
      idempotencyKey: "ingest-succeeded",
    });
    let refreshRequests = 0;
    await expect(
      reconcilePendingProcessingOperations({
        requestAnalyticsRefresh: async () => {
          refreshRequests += 1;
        },
        database: testContext.db,
        clickHouseClient,
      }),
    ).resolves.toMatchObject({ completed: 1, waiting: 0 });
    expect(refreshRequests).toBe(1);
    expect(await listProcessingDatasetsAwaitingAnalytics(testContext.db)).toEqual(
      expect.arrayContaining([{ operationId: operation.id, datasetKey: "recovery" }]),
    );
  });

  it("stalls old output despite fresh CDC and dispatch bookkeeping", async () => {
    const operation = await createProcessingOperation(testContext.db, {
      userId: null,
      providerId: "fit-file",
      kind: "file_import",
      externalCorrelationKey: "reconciler-stale-output",
      datasetKeys: ["recovery"],
    });
    operationIds.push(operation.id);
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      stage: "ingest",
      status: "succeeded",
      idempotencyKey: "ingest-succeeded",
    });
    await recordMetricStreamBatchPublished(testContext.db, {
      operationId: operation.id,
      batchId: "metric-batch-stale",
      datasetKeys: ["recovery"],
      expectedEventCount: 2,
    });
    await expect(
      reconcilePendingProcessingOperations({
        requestAnalyticsRefresh: async () => {},
        database: testContext.db,
        clickHouseClient,
      }),
    ).resolves.toMatchObject({ abandoned: 0, waiting: 1 });

    await testContext.db.execute(sql`UPDATE fitness.processing_operation
      SET created_at = now() - interval '8 days'
      WHERE id = ${operation.id}::uuid`);
    await testContext.db.execute(sql`UPDATE fitness.processing_queue_outbox
      SET created_at = now() - interval '8 days',
          dispatched_at = now(), status = 'dispatched'
      WHERE operation_id = ${operation.id}::uuid
        AND queue_name = 'processing-reconcile'
        AND status IN ('pending', 'dispatched', 'failed')`);

    await expect(
      reconcilePendingProcessingOperations({
        requestAnalyticsRefresh: async () => {},
        database: testContext.db,
        clickHouseClient,
      }),
    ).resolves.toMatchObject({ abandoned: 1, waiting: 0 });
    expect(await getLatestProcessingEvents(testContext.db, operation.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: "cdc",
          status: "failed",
          errorCode: "processing_stalled",
        }),
      ]),
    );
    await expect(
      executeWithSchema(
        testContext.db,
        z.object({ completed_count: z.coerce.number() }),
        sql`SELECT count(*) AS completed_count
            FROM fitness.processing_queue_outbox
            WHERE operation_id = ${operation.id}::uuid
              AND queue_name = 'processing-reconcile'
              AND status = 'completed'`,
      ),
    ).resolves.toEqual([{ completed_count: 1 }]);
  });

  it("keeps a concurrent late receipt runnable and requires the complete batch manifest", async () => {
    const operation = await createProcessingOperation(testContext.db, {
      userId: null,
      providerId: "fit-file",
      kind: "file_import",
      externalCorrelationKey: "reconciler-late-receipts",
      datasetKeys: ["recovery"],
    });
    operationIds.push(operation.id);
    const operationId = operation.id;
    await appendProcessingStageEvent(testContext.db, {
      operationId,
      stage: "ingest",
      status: "succeeded",
      idempotencyKey: "ingest-succeeded",
    });
    for (const batchId of ["first", "last"]) {
      await recordMetricStreamBatchPublished(testContext.db, {
        operationId,
        batchId,
        datasetKeys: ["recovery"],
        expectedEventCount: 2,
      });
    }
    await testContext.db.execute(sql`UPDATE fitness.processing_queue_outbox
      SET created_at = '2020-01-01T00:00:00Z'
      WHERE operation_id = ${operationId}::uuid AND queue_name = 'processing-reconcile'`);

    let refreshRequests = 0;
    const reconcile = (client: Pick<ClickHouseClient, "query"> = clickHouseClient) =>
      reconcilePendingProcessingOperations({
        database: testContext.db,
        clickHouseClient: client,
        requestAnalyticsRefresh: async () => {
          refreshRequests += 1;
        },
      });
    const wake = (batchId: string, expectedEventCount = 2) =>
      wakePendingProcessingBatch({
        database: testContext.db,
        operationId,
        batchId,
        expectedEventCount,
      });
    const receive = async (batchId: string) => {
      await clickHouseClient.command({
        query: `INSERT INTO ingest.metric_stream_processing_acknowledgement (
            operation_id, batch_id, dataset_keys, expected_event_count, topic, topic_partition, marker_offset
          ) VALUES ({operation_id:UUID}, {batch_id:String}, ['recovery'], 2, 'metric-stream-v1', 0, {offset:UInt64})`,
        query_params: {
          operation_id: operationId,
          batch_id: batchId,
          offset: batchId === "first" ? 12 : 13,
        },
      });
      await wake(batchId);
    };

    // Deliver after the empty ClickHouse read but before the stale pass closes its outbox.
    await expect(
      reconcile({
        async query<TRow extends object>(options: Parameters<ClickHouseClient["query"]>[0]) {
          const result = await clickHouseClient.query<TRow>(options);
          if (options.query.includes("metric_stream_processing_acknowledgement")) {
            await receive("first");
          }
          return result;
        },
      }),
    ).resolves.toMatchObject({ abandoned: 1 });
    await expect(reconcile()).resolves.toMatchObject({ checked: 1, abandoned: 1 });
    await wake("unrelated");
    await wake("last", 1);
    await expect(reconcile()).resolves.toMatchObject({ checked: 0 });
    expect(refreshRequests).toBe(0);

    await receive("last");
    await expect(
      executeWithSchema(
        testContext.db,
        z.object({ job_id: z.string(), original_time: z.boolean() }),
        sql`SELECT job_id, created_at = '2020-01-01T00:00:00Z' AS original_time
            FROM fitness.processing_queue_outbox
            WHERE operation_id = ${operationId}::uuid
              AND queue_name = 'processing-reconcile' AND status = 'dispatched'`,
      ),
    ).resolves.toEqual([{ job_id: `${operationId}:last`, original_time: true }]);
    await expect(reconcile()).resolves.toMatchObject({ completed: 1 });
    expect(await listProcessingDatasetsAwaitingAnalytics(testContext.db)).toContainEqual({
      operationId,
      datasetKey: "recovery",
    });
    await wake("last");
    await expect(reconcile()).resolves.toMatchObject({ checked: 0 });
    expect(refreshRequests).toBe(1);
  });

  it("keeps activity eligible for analytics when a stale pass resumes after a newer success", async () => {
    const operation = await createProcessingOperation(testContext.db, {
      userId: null,
      providerId: "fit-file",
      kind: "file_import",
      externalCorrelationKey: `reconciler-concurrent-activity-receipt-${randomUUID()}`,
      datasetKeys: ["activity"],
    });
    operationIds.push(operation.id);
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      stage: "ingest",
      status: "succeeded",
      idempotencyKey: "activity-ingest-succeeded",
    });
    await recordMetricStreamBatchPublished(testContext.db, {
      operationId: operation.id,
      batchId: "activity-metric-batch",
      datasetKeys: ["activity"],
      expectedEventCount: 1,
    });
    await testContext.db.execute(sql`UPDATE fitness.processing_queue_outbox
      SET created_at = now() - interval '13 hours'
      WHERE operation_id = ${operation.id}::uuid
        AND queue_name = 'processing-reconcile'`);

    let refreshRequests = 0;
    const reconcile = (client: Pick<ClickHouseClient, "query"> = clickHouseClient) =>
      reconcilePendingProcessingOperations({
        database: testContext.db,
        clickHouseClient: client,
        requestAnalyticsRefresh: async () => {
          refreshRequests += 1;
        },
      });
    const receiveActivityReceipt = async () => {
      await clickHouseClient.command({
        query: `INSERT INTO ingest.metric_stream_processing_acknowledgement (
            operation_id, batch_id, dataset_keys, expected_event_count,
            topic, topic_partition, marker_offset
          ) VALUES ({operation_id:UUID}, 'activity-metric-batch', ['activity'], 1,
            'metric-stream-v1', 0, 14)`,
        query_params: { operation_id: operation.id },
      });
      await wakePendingProcessingBatch({
        database: testContext.db,
        operationId: operation.id,
        batchId: "activity-metric-batch",
        expectedEventCount: 1,
      });
      await expect(reconcile()).resolves.toMatchObject({ completed: 1, waiting: 0 });
    };

    await expect(
      reconcile({
        async query<TRow extends object>(options: Parameters<ClickHouseClient["query"]>[0]) {
          const result = await clickHouseClient.query<TRow>(options);
          if (options.query.includes("metric_stream_processing_acknowledgement")) {
            await receiveActivityReceipt();
          }
          return result;
        },
      }),
    ).resolves.toMatchObject({ checked: 1 });

    expect(await getLatestProcessingEvents(testContext.db, operation.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: "cdc",
          datasetKey: "activity",
          outputPath: "metric_stream",
          status: "succeeded",
        }),
      ]),
    );
    expect(await listProcessingDatasetsAwaitingAnalytics(testContext.db)).toContainEqual({
      operationId: operation.id,
      datasetKey: "activity",
    });
    expect(refreshRequests).toBe(1);
    await expect(
      executeWithSchema(
        testContext.db,
        z.object({ pending_count: z.coerce.number() }),
        sql`SELECT count(*) AS pending_count
            FROM fitness.processing_queue_outbox
            WHERE operation_id = ${operation.id}::uuid
              AND queue_name = 'processing-reconcile'
              AND status IN ('pending', 'dispatched', 'failed')`,
      ),
    ).resolves.toEqual([{ pending_count: 0 }]);
  });

  it("waits for each applicable PeerDB flow before provider analytics", async () => {
    const operation = await createProcessingOperation(testContext.db, {
      userId: null,
      providerId: "cronometer-csv",
      kind: "file_import",
      externalCorrelationKey: "reconciler-provider-flows",
      datasetKeys: ["providers"],
    });
    operationIds.push(operation.id);
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      stage: "ingest",
      status: "succeeded",
      idempotencyKey: "ingest-succeeded",
    });
    await recordCanonicalCommit(testContext.db, {
      operationId: operation.id,
      datasetKey: "providers",
      sourceWatermark: "0/1853",
      flowNames: ["dofek_fitness_raw_analytics", "dofek_provider_inventory_raw_analytics"],
      idempotencyKey: "provider-relational-batch-1",
    });

    await clickHouseClient.command({
      query: `INSERT INTO postgres_fitness.processing_flow_marker (
          id, operation_id, dataset_key, flow_name, batch_key, source_watermark,
          created_at, _peerdb_version
        ) VALUES
        (
          generateUUIDv4(), {operation_id:UUID}, 'providers',
          'dofek_fitness_raw_analytics', 'provider-relational-batch-1',
          '0/1853', now64(6), 1
        ),
        (
          generateUUIDv4(), {operation_id:UUID}, 'providers',
          'dofek_provider_inventory_raw_analytics', 'provider-relational-batch-1',
          '0/1853', now64(6), 1
        )`,
      query_params: { operation_id: operation.id },
    });

    await expect(
      reconcilePendingProcessingOperations({
        requestAnalyticsRefresh: async () => {},
        database: testContext.db,
        clickHouseClient,
      }),
    ).resolves.toMatchObject({ completed: 0, waiting: 1 });

    await clickHouseClient.command({
      query: `INSERT INTO postgres_fitness.processing_flow_marker_provider_inventory (
          id, operation_id, dataset_key, flow_name, batch_key, source_watermark,
          created_at, _peerdb_version
        ) VALUES (
          generateUUIDv4(), {operation_id:UUID}, 'providers',
          'dofek_provider_inventory_raw_analytics', 'provider-relational-batch-1',
          '0/1853', now64(6), 1
        )`,
      query_params: { operation_id: operation.id },
    });

    await expect(
      reconcilePendingProcessingOperations({
        requestAnalyticsRefresh: async () => {},
        database: testContext.db,
        clickHouseClient,
      }),
    ).resolves.toMatchObject({ completed: 1, waiting: 0 });
  });

  it("does not repeat completed analytics while another dataset waits for replication", async () => {
    const operation = await createProcessingOperation(testContext.db, {
      userId: null,
      providerId: "kaya-export",
      kind: "file_import",
      externalCorrelationKey: "reconciler-partial-analytics",
      datasetKeys: ["activity", "hiking"],
    });
    operationIds.push(operation.id);
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      stage: "ingest",
      status: "succeeded",
      idempotencyKey: "ingest-succeeded",
    });
    for (const datasetKey of ["activity", "hiking"] as const) {
      await recordCanonicalCommit(testContext.db, {
        operationId: operation.id,
        datasetKey,
        sourceWatermark: "0/1854",
        flowNames: ["dofek_fitness_raw_analytics"],
        idempotencyKey: `partial-${datasetKey}`,
      });
    }
    const replicateDataset = async (datasetKey: "activity" | "hiking") => {
      await clickHouseClient.command({
        query: `INSERT INTO postgres_fitness.processing_flow_marker (
            id, operation_id, dataset_key, flow_name, batch_key, source_watermark,
            created_at, _peerdb_version
          ) VALUES (
            generateUUIDv4(), {operation_id:UUID}, {dataset_key:String},
            'dofek_fitness_raw_analytics', {batch_key:String}, '0/1854', now64(6), 1
          )`,
        query_params: {
          operation_id: operation.id,
          dataset_key: datasetKey,
          batch_key: `partial-${datasetKey}`,
        },
      });
    };
    await replicateDataset("activity");
    let refreshRequests = 0;
    const reconcile = () =>
      reconcilePendingProcessingOperations({
        database: testContext.db,
        clickHouseClient,
        requestAnalyticsRefresh: async () => {
          refreshRequests += 1;
        },
      });

    await expect(reconcile()).resolves.toMatchObject({ completed: 0, waiting: 1 });
    expect(refreshRequests).toBe(1);
    await appendProcessingStageEvent(testContext.db, {
      operationId: operation.id,
      stage: "analytics",
      datasetKey: "activity",
      status: "succeeded",
      idempotencyKey: "partial-activity-analytics-succeeded",
    });
    await expect(reconcile()).resolves.toMatchObject({ completed: 0, waiting: 1 });
    expect(refreshRequests).toBe(1);

    await replicateDataset("hiking");
    await expect(reconcile()).resolves.toMatchObject({ completed: 1, waiting: 0 });
    expect(refreshRequests).toBe(2);
  });
});
