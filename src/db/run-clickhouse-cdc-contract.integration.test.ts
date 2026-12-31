import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { peerDbMirrorContracts } from "./peerdb/mirror-contracts.ts";
import { writePeerDbDeploymentMarker } from "./run-clickhouse-cdc-contract.ts";
import { setupTestDatabase, type TestContext } from "./test-helpers.ts";
import { executeWithSchema } from "./typed-sql.ts";

describe("PeerDB deployment marker writer (Postgres integration)", () => {
  let testContext: TestContext;

  beforeAll(async () => {
    testContext = await setupTestDatabase();
  }, 120_000);

  afterAll(async () => {
    await testContext?.cleanup();
  });

  it("writes only idempotent parents and exact markers for every managed flow", async () => {
    const markerSchema = z.object({
      operation_id: z.uuid(),
      dataset_key: z.string(),
      flow_name: z.string(),
      batch_key: z.string(),
      source_watermark: z.string(),
    });
    const operationSchema = z.object({
      user_id: z.null(),
      kind: z.literal("analytics_build"),
      external_correlation_key: z.string(),
      dataset_keys: z.array(z.string()),
    });
    const countSchema = z.object({ events: z.number(), outputs: z.number(), outbox: z.number() });

    for (const contract of peerDbMirrorContracts) {
      const batchKey = randomUUID();
      const marker = {
        batchKey,
        datasetKey: contract.processingMarker.datasetKey,
        flowName: contract.processingMarker.flow,
      };
      const first = await writePeerDbDeploymentMarker(testContext.db, marker);
      const second = await writePeerDbDeploymentMarker(testContext.db, marker);
      const operation = await executeWithSchema(
        testContext.db,
        operationSchema,
        sql`SELECT user_id, kind, external_correlation_key, dataset_keys
          FROM fitness.processing_operation WHERE id = ${first.operationId}::uuid`,
      );
      const markers = await executeWithSchema(
        testContext.db,
        markerSchema,
        sql`SELECT operation_id, dataset_key, flow_name, batch_key, source_watermark
          FROM fitness.processing_flow_marker WHERE batch_key = ${batchKey}`,
      );
      const counts = await executeWithSchema(
        testContext.db,
        countSchema,
        sql`SELECT
            (SELECT count(*) FROM fitness.processing_stage_event WHERE operation_id = ${first.operationId}::uuid)::int AS events,
            (SELECT count(*) FROM fitness.processing_operation_output WHERE operation_id = ${first.operationId}::uuid)::int AS outputs,
            (SELECT count(*) FROM fitness.processing_queue_outbox WHERE operation_id = ${first.operationId}::uuid)::int AS outbox`,
      );

      expect(second).toEqual(first);
      expect(first.sourceWatermark).toBe(batchKey);
      expect(operation).toEqual([
        {
          user_id: null,
          kind: "analytics_build",
          external_correlation_key: `peerdb-deploy-canary:${batchKey}`,
          dataset_keys: [marker.datasetKey],
        },
      ]);
      expect(markers).toEqual([
        {
          operation_id: first.operationId,
          dataset_key: marker.datasetKey,
          flow_name: marker.flowName,
          batch_key: batchKey,
          source_watermark: batchKey,
        },
      ]);
      expect(counts[0]).toEqual({ events: 0, outputs: 0, outbox: 0 });
    }
  });
});
