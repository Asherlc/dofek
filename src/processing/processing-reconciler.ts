import { sql } from "drizzle-orm";
import { z } from "zod";
import type { ClickHouseClient } from "../db/clickhouse.ts";
import { createDatabaseFromEnv } from "../db/index.ts";
import { executeWithSchema, type SchemaExecutionDatabase } from "../db/typed-sql.ts";
import {
  DATASET_CONTRACTS,
  PROCESSING_DATASET_KEYS,
  PROCESSING_OUTPUT_PATHS,
  type ProcessingDatasetKey,
  type ProcessingOutputPath,
} from "./dataset-contracts.ts";
import { appendProcessingStageEvent, getLatestProcessingEvents } from "./processing-event-store.ts";

interface ProcessingOutput {
  datasetKey: ProcessingDatasetKey;
  outputPath: ProcessingOutputPath;
}

interface RelationalMarkerExpectation {
  datasetKey: ProcessingDatasetKey;
  flowName: string;
  batchKey: string;
  sourceWatermark: string;
}

interface MetricBatchExpectation {
  batchId: string;
  datasetKeys: readonly ProcessingDatasetKey[];
  expectedEventCount: number;
}

interface ObservedRelationalMarker {
  operationId: string;
  datasetKey: ProcessingDatasetKey;
  flowName: string;
  batchKey: string;
  sourceWatermark: string;
}

interface ObservedMetricBatch {
  operationId: string;
  batchId: string;
  expectedEventCount: number;
}

export interface ReconcileProcessingEvidenceInput {
  operationId: string;
  outputs: readonly ProcessingOutput[];
  relationalMarkers: readonly RelationalMarkerExpectation[];
  metricBatches: readonly MetricBatchExpectation[];
  observedRelationalMarkers: readonly ObservedRelationalMarker[];
  observedMetricBatches: readonly ObservedMetricBatch[];
}

export interface ProcessingEvidenceDecision {
  datasetKey: ProcessingDatasetKey;
  outputPath: ProcessingOutputPath;
  status: "running" | "succeeded";
  sourceWatermark: string | null;
  servingWatermark: string | null;
  idempotencyKey: string;
}

const datasetKeySchema = z.enum(PROCESSING_DATASET_KEYS);
const outputPathSchema = z.enum(PROCESSING_OUTPUT_PATHS);
const pendingOperationRowSchema = z.object({
  operation_id: z.uuid(),
  last_output_at: z.coerce.date(),
  checked_at: z.string().min(1),
});
const outputRowSchema = z.object({
  dataset_key: datasetKeySchema,
  output_path: outputPathSchema,
});
const relationalMarkerRowSchema = z.object({
  dataset_key: datasetKeySchema,
  flow_name: z.string().min(1),
  batch_key: z.string().min(1),
  source_watermark: z.string().min(1),
});
const metricBatchRowSchema = z.object({
  batch_id: z.string().min(1),
  dataset_keys: z.array(datasetKeySchema).min(1),
  expected_event_count: z.coerce.number().int().positive(),
});
const observedRelationalMarkerRowsSchema = z.array(
  z.object({
    operation_id: z.uuid(),
    dataset_key: datasetKeySchema,
    flow_name: z.string().min(1),
    batch_key: z.string().min(1),
    source_watermark: z.string().min(1),
  }),
);
const observedMetricBatchRowsSchema = z.array(
  z.object({
    operation_id: z.uuid(),
    batch_id: z.string().min(1),
    expected_event_count: z.coerce.number().int().positive(),
  }),
);

export interface ReconcilePendingProcessingOperationsInput {
  database: ProcessingReconciliationDatabase;
  clickHouseClient: Pick<ClickHouseClient, "query">;
  requestAnalyticsRefresh(): Promise<void>;
  limit?: number;
}

interface ProcessingReconciliationDatabase extends SchemaExecutionDatabase {
  transaction<T>(operation: (transaction: SchemaExecutionDatabase) => Promise<T>): Promise<T>;
}

export interface WakePendingProcessingBatchInput {
  operationId: string;
  batchId: string;
  expectedEventCount: number;
}

export interface ProcessingReconciliationResult {
  checked: number;
  completed: number;
  abandoned: number;
  waiting: number;
}

/**
 * An operation open longer than this without fully reconciling is declared
 * stalled rather than left "waiting" forever. Generous enough to cover the
 * slowest legitimate step-chain provider syncs (e.g. WHOOP's per-day/per-sleep
 * step plan draining behind a shared, rate-limited queue), but bounded so a
 * lost or abandoned sync surfaces as an actionable failure instead of eternal
 * silence in the UI.
 */
export const STALE_OPERATION_THRESHOLD_MS = 12 * 60 * 60 * 1_000;

export function createProcessingReconciliationDatabaseFromEnv(): ProcessingReconciliationDatabase {
  return createDatabaseFromEnv();
}

export async function wakePendingProcessingBatch({
  database,
  operationId,
  batchId,
  expectedEventCount,
}: {
  database: SchemaExecutionDatabase;
} & WakePendingProcessingBatchInput): Promise<void> {
  await database.execute(sql`
    UPDATE fitness.processing_queue_outbox AS outbox
      SET status = 'dispatched',
          dispatched_at = clock_timestamp()
      FROM fitness.processing_metric_stream_batch AS batch
      WHERE outbox.operation_id = ${operationId}::uuid
        AND outbox.job_id = ${`${operationId}:${batchId}`}
        AND outbox.queue_name = 'processing-reconcile'
        AND outbox.status IN ('pending', 'dispatched', 'failed', 'completed')
        AND outbox.created_at <= now() - (${STALE_OPERATION_THRESHOLD_MS} * interval '1 millisecond')
        AND batch.operation_id = outbox.operation_id
        AND batch.batch_id = ${batchId}
        AND batch.expected_event_count = ${expectedEventCount}
        AND EXISTS (
          SELECT 1
          FROM unnest(batch.dataset_keys) AS key(dataset_key)
          CROSS JOIN LATERAL (
            SELECT cdc.status, cdc.error_code
            FROM fitness.processing_stage_event AS cdc
            WHERE cdc.operation_id = outbox.operation_id
              AND cdc.dataset_key = key.dataset_key
              AND cdc.stage = 'cdc'
              AND cdc.output_path = 'metric_stream'
              AND cdc.model_name IS NULL
            ORDER BY cdc.sequence DESC NULLS LAST
            LIMIT 1
          ) AS cdc
          WHERE (
            outbox.status <> 'completed'
            AND cdc.status IN ('queued', 'running')
          )
          OR (
            cdc.status = 'failed'
            AND cdc.error_code = 'processing_stalled'
          )
        )
  `);
}

function evidenceDecision(
  operationId: string,
  output: ProcessingOutput,
  complete: boolean,
  sourceWatermark: string | null,
): ProcessingEvidenceDecision {
  const status = complete ? "succeeded" : "running";
  return {
    ...output,
    status,
    sourceWatermark,
    servingWatermark: complete ? sourceWatermark : null,
    idempotencyKey: [
      "cdc",
      operationId,
      output.datasetKey,
      output.outputPath,
      status,
      sourceWatermark ?? "none",
    ].join(":"),
  };
}

function reconcileRelationalOutput(
  input: ReconcileProcessingEvidenceInput,
  output: ProcessingOutput,
  requiredFlowNames: readonly string[],
): ProcessingEvidenceDecision {
  if (requiredFlowNames.length === 0) {
    return evidenceDecision(input.operationId, output, true, null);
  }

  const requiredFlows = new Set(requiredFlowNames);
  const expectedMarkers = input.relationalMarkers.filter(
    (marker) => marker.datasetKey === output.datasetKey && requiredFlows.has(marker.flowName),
  );
  const observedMarkers = new Set(
    input.observedRelationalMarkers
      .filter(
        (marker) =>
          marker.operationId === input.operationId && marker.datasetKey === output.datasetKey,
      )
      .map((marker) => `${marker.flowName}:${marker.batchKey}:${marker.sourceWatermark}`),
  );
  const expectedFlows = new Set(expectedMarkers.map((marker) => marker.flowName));
  const hasEveryRequiredFlow = requiredFlowNames.every((flowName) => expectedFlows.has(flowName));
  const complete =
    hasEveryRequiredFlow &&
    expectedMarkers.every((marker) =>
      observedMarkers.has(`${marker.flowName}:${marker.batchKey}:${marker.sourceWatermark}`),
    );
  const sourceWatermark = expectedMarkers.at(-1)?.sourceWatermark ?? null;

  return evidenceDecision(input.operationId, output, complete, sourceWatermark);
}

function reconcileMetricOutput(
  input: ReconcileProcessingEvidenceInput,
  output: ProcessingOutput,
): ProcessingEvidenceDecision {
  const expectedBatches = input.metricBatches.filter((batch) =>
    batch.datasetKeys.includes(output.datasetKey),
  );
  const observedBatches = new Map(
    input.observedMetricBatches
      .filter((batch) => batch.operationId === input.operationId)
      .map((batch) => [batch.batchId, batch.expectedEventCount]),
  );
  const complete =
    expectedBatches.length > 0 &&
    expectedBatches.every(
      (batch) => observedBatches.get(batch.batchId) === batch.expectedEventCount,
    );
  const sourceWatermark = expectedBatches.at(-1)?.batchId ?? null;

  return evidenceDecision(input.operationId, output, complete, sourceWatermark);
}

export function reconcileProcessingEvidence(
  input: ReconcileProcessingEvidenceInput,
): ProcessingEvidenceDecision[] {
  return input.outputs.map((output) => {
    const contract = DATASET_CONTRACTS.find(
      (candidateContract) => candidateContract.key === output.datasetKey,
    );
    const outputContract = contract?.outputPaths.find(
      (candidateOutput) => candidateOutput.path === output.outputPath,
    );
    if (!outputContract) {
      throw new Error(
        `Dataset ${output.datasetKey} does not define output path ${output.outputPath}`,
      );
    }

    if (output.outputPath === "metric_stream") {
      if (outputContract.cdcEvidence.length === 0) {
        return evidenceDecision(input.operationId, output, true, null);
      }
      return reconcileMetricOutput(input, output);
    }

    const requiredFlowNames = outputContract.cdcEvidence
      .filter((dependency) => dependency.kind === "peerdb_marker")
      .map((dependency) => dependency.flowName);
    return reconcileRelationalOutput(input, output, requiredFlowNames);
  });
}

async function loadReconciliationInput(
  database: SchemaExecutionDatabase,
  clickHouseClient: Pick<ClickHouseClient, "query">,
  operationId: string,
): Promise<ReconcileProcessingEvidenceInput> {
  const [outputs, relationalMarkers, metricBatches, relationalResult, metricResult] =
    await Promise.all([
      executeWithSchema(
        database,
        outputRowSchema,
        sql`SELECT dataset_key, output_path
            FROM fitness.processing_operation_output
            WHERE operation_id = ${operationId}::uuid
            ORDER BY dataset_key, output_path`,
      ),
      executeWithSchema(
        database,
        relationalMarkerRowSchema,
        sql`SELECT dataset_key, flow_name, batch_key, source_watermark
            FROM fitness.processing_flow_marker
            WHERE operation_id = ${operationId}::uuid
            ORDER BY created_at, id`,
      ),
      executeWithSchema(
        database,
        metricBatchRowSchema,
        sql`SELECT batch_id, dataset_keys, expected_event_count
            FROM fitness.processing_metric_stream_batch
            WHERE operation_id = ${operationId}::uuid
            ORDER BY published_at, id`,
      ),
      clickHouseClient.query({
        query: `SELECT operation_id, dataset_key, flow_name, batch_key, source_watermark
          FROM (
            SELECT
              toString(raw_marker.operation_id) AS operation_id,
              raw_marker.dataset_key AS dataset_key,
              raw_marker.flow_name AS flow_name,
              raw_marker.batch_key AS batch_key,
              raw_marker.source_watermark AS source_watermark
            FROM postgres_fitness.processing_flow_marker AS raw_marker FINAL
            WHERE raw_marker.operation_id = {operation_id:UUID}
              AND raw_marker.flow_name = 'dofek_fitness_raw_analytics'
              AND raw_marker._peerdb_is_deleted = 0
            UNION ALL
            SELECT
              toString(inventory_marker.operation_id) AS operation_id,
              inventory_marker.dataset_key AS dataset_key,
              inventory_marker.flow_name AS flow_name,
              inventory_marker.batch_key AS batch_key,
              inventory_marker.source_watermark AS source_watermark
            FROM postgres_fitness.processing_flow_marker_provider_inventory AS inventory_marker FINAL
            WHERE inventory_marker.operation_id = {operation_id:UUID}
              AND inventory_marker.flow_name = 'dofek_provider_inventory_raw_analytics'
              AND inventory_marker._peerdb_is_deleted = 0
          )`,
        query_params: { operation_id: operationId },
        format: "JSONEachRow",
      }),
      clickHouseClient.query({
        query: `SELECT
            toString(acknowledgement.operation_id) AS operation_id,
            acknowledgement.batch_id,
            acknowledgement.expected_event_count
          FROM ingest.metric_stream_processing_acknowledgement AS acknowledgement
          WHERE acknowledgement.operation_id = {operation_id:UUID}`,
        query_params: { operation_id: operationId },
        format: "JSONEachRow",
      }),
    ]);

  const observedRelationalMarkers = observedRelationalMarkerRowsSchema.parse(
    await relationalResult.json(),
  );
  const observedMetricBatches = observedMetricBatchRowsSchema.parse(await metricResult.json());

  return {
    operationId,
    outputs: outputs.map((output) => ({
      datasetKey: output.dataset_key,
      outputPath: output.output_path,
    })),
    relationalMarkers: relationalMarkers.map((marker) => ({
      datasetKey: marker.dataset_key,
      flowName: marker.flow_name,
      batchKey: marker.batch_key,
      sourceWatermark: marker.source_watermark,
    })),
    metricBatches: metricBatches.map((batch) => ({
      batchId: batch.batch_id,
      datasetKeys: batch.dataset_keys,
      expectedEventCount: batch.expected_event_count,
    })),
    observedRelationalMarkers: observedRelationalMarkers.map((marker) => ({
      operationId: marker.operation_id,
      datasetKey: marker.dataset_key,
      flowName: marker.flow_name,
      batchKey: marker.batch_key,
      sourceWatermark: marker.source_watermark,
    })),
    observedMetricBatches: observedMetricBatches.map((batch) => ({
      operationId: batch.operation_id,
      batchId: batch.batch_id,
      expectedEventCount: batch.expected_event_count,
    })),
  };
}

async function persistEvidenceDecision(
  database: SchemaExecutionDatabase,
  decision: ProcessingEvidenceDecision,
  operationId: string,
): Promise<void> {
  await appendProcessingStageEvent(database, {
    operationId,
    stage: "cdc",
    status: decision.status,
    datasetKey: decision.datasetKey,
    outputPath: decision.outputPath,
    sourceWatermark: decision.sourceWatermark,
    servingWatermark: decision.servingWatermark,
    message:
      decision.status === "succeeded"
        ? "Stored data is available for analysis"
        : "Waiting for stored data to become available for analysis",
    idempotencyKey: decision.idempotencyKey,
  });
}

async function recordStalledOutputs(
  database: SchemaExecutionDatabase,
  operationId: string,
  staleDecisions: readonly ProcessingEvidenceDecision[],
): Promise<void> {
  for (const decision of staleDecisions) {
    await appendProcessingStageEvent(database, {
      operationId,
      stage: "cdc",
      status: "failed",
      datasetKey: decision.datasetKey,
      outputPath: decision.outputPath,
      sourceWatermark: decision.sourceWatermark,
      errorCode: "processing_stalled",
      errorMessage:
        "This update did not finish reconciling within the expected window. Try the update again.",
      message: "Stored data never became available for analysis",
      idempotencyKey: `stalled:${decision.datasetKey}:${decision.outputPath}`,
    });
  }
}

export async function reconcilePendingProcessingOperations({
  database,
  clickHouseClient,
  requestAnalyticsRefresh,
  limit = 100,
}: ReconcilePendingProcessingOperationsInput): Promise<ProcessingReconciliationResult> {
  const parsedLimit = z.number().int().min(1).max(1_000).parse(limit);
  const pendingOperations = await executeWithSchema(
    database,
    pendingOperationRowSchema,
    sql`SELECT outbox.operation_id AS operation_id, MAX(outbox.created_at) AS last_output_at,
            statement_timestamp()::text AS checked_at
        FROM fitness.processing_queue_outbox outbox
        JOIN fitness.processing_operation operation ON operation.id = outbox.operation_id
        WHERE outbox.queue_name = 'processing-reconcile'
          AND outbox.status IN ('pending', 'dispatched', 'failed')
        GROUP BY outbox.operation_id, operation.created_at
        ORDER BY min(outbox.created_at), outbox.operation_id
        LIMIT ${parsedLimit}`,
  );

  let completed = 0;
  let abandoned = 0;
  for (const pendingOperation of pendingOperations) {
    // Ingestion success must be observed before loading its final output manifest.
    const latestEvents = [
      ...(await getLatestProcessingEvents(database, pendingOperation.operation_id)),
    ].reverse();
    const reconciliationInput = await loadReconciliationInput(
      database,
      clickHouseClient,
      pendingOperation.operation_id,
    );
    const decisions = reconcileProcessingEvidence(reconciliationInput);
    const datasetStates = [...new Set(decisions.map((decision) => decision.datasetKey))].map(
      (datasetKey) => ({
        datasetKey,
        ingestStatus: latestEvents.find(
          (event) =>
            event.stage === "ingest" &&
            (event.datasetKey === null || event.datasetKey === datasetKey),
        )?.status,
        analyticsStatus: latestEvents.find(
          (event) =>
            event.stage === "analytics" &&
            event.datasetKey === datasetKey &&
            event.modelName === null,
        )?.status,
      }),
    );
    const ingestionFinished = datasetStates.every(
      ({ ingestStatus }) =>
        ingestStatus !== undefined && ingestStatus !== "queued" && ingestStatus !== "running",
    );
    const allSucceeded =
      decisions.length > 0 &&
      decisions.every((decision) => decision.status === "succeeded") &&
      ingestionFinished;

    const isStale =
      !allSucceeded &&
      new Date(pendingOperation.checked_at).getTime() - pendingOperation.last_output_at.getTime() >
        STALE_OPERATION_THRESHOLD_MS;
    const incomplete = decisions.filter((decision) => decision.status !== "succeeded");

    const transactionResult = await database.transaction(async (transaction) => {
      await transaction.execute(sql`SELECT id FROM fitness.processing_operation
        WHERE id = ${pendingOperation.operation_id}::uuid FOR NO KEY UPDATE`);

      let superseded = false;
      if (incomplete.length > 0) {
        // Recheck CDC under the operation lock before recording an older result.
        const currentEvents = await getLatestProcessingEvents(
          transaction,
          pendingOperation.operation_id,
        );
        superseded = incomplete.some((decision) =>
          currentEvents.some(
            (event) =>
              event.stage === "cdc" &&
              event.datasetKey === decision.datasetKey &&
              event.outputPath === decision.outputPath &&
              event.modelName === null &&
              event.status === "succeeded",
          ),
        );
      }

      for (const decision of decisions) {
        if ((isStale || superseded) && decision.status !== "succeeded") continue;
        await persistEvidenceDecision(transaction, decision, pendingOperation.operation_id);
      }

      let analyticsReady = false;
      for (const { datasetKey, ingestStatus, analyticsStatus } of datasetStates) {
        if (ingestStatus !== "succeeded") continue;
        if (analyticsStatus && analyticsStatus !== "queued" && analyticsStatus !== "running")
          continue;
        const datasetDecisions = decisions.filter((decision) => decision.datasetKey === datasetKey);
        if (datasetDecisions.every((decision) => decision.status === "succeeded")) {
          const servingWatermark = datasetDecisions
            .map((decision) => decision.servingWatermark)
            .filter((watermark): watermark is string => watermark !== null)
            .join(":");
          await appendProcessingStageEvent(transaction, {
            operationId: pendingOperation.operation_id,
            stage: "analytics",
            status: "queued",
            datasetKey,
            servingWatermark: servingWatermark || undefined,
            message: "Waiting for analytics calculations",
            idempotencyKey: `analytics:${datasetKey}:${servingWatermark || "no-cdc-transport"}`,
          });
          analyticsReady = true;
        }
      }

      if (isStale && !superseded) {
        await recordStalledOutputs(transaction, pendingOperation.operation_id, incomplete);
      }
      // Keep confirmed independent outputs when another path superseded this evidence snapshot.
      return { analyticsReady, superseded };
    });

    if (transactionResult.analyticsReady) await requestAnalyticsRefresh();
    if (transactionResult.superseded) continue;

    if (isStale || allSucceeded) {
      await database.execute(sql`UPDATE fitness.processing_queue_outbox
          SET status = 'completed', dispatched_at = coalesce(dispatched_at, now())
          WHERE operation_id = ${pendingOperation.operation_id}::uuid
            AND queue_name = 'processing-reconcile'
            AND (dispatched_at IS NULL OR dispatched_at <= ${pendingOperation.checked_at}::timestamptz)
            AND status IN ('pending', 'dispatched', 'failed')`);
      if (isStale) abandoned += 1;
      else completed += 1;
    }
  }

  return {
    checked: pendingOperations.length,
    completed,
    abandoned,
    waiting: pendingOperations.length - completed - abandoned,
  };
}
