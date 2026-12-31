import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { executeWithSchema } from "../../../../src/db/execute-with-schema.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { ensureProvider, saveTokens } from "../../../../src/db/tokens.ts";
import {
  appendProcessingStageEvent,
  createProcessingOperation,
} from "../../../../src/processing/processing-event-store.ts";
import { SyncRepository } from "./sync-repository.ts";

const SYNC_REPOSITORY_TEST_USER_ID = "00000000-0000-4000-8000-0000000000f2";
const SECOND_SYNC_REPOSITORY_TEST_USER_ID = "00000000-0000-4000-8000-0000000000f3";
const SYNC_REPOSITORY_PROVIDER_IDS = [
  "sync-repository-provider",
  "sync-repository-historical-provider",
  "sync-repository-other-provider",
  "sync-repository-uncataloged-provider",
];

interface QueryPlanNode {
  "Node Type": string;
  "Index Name"?: string;
  "Relation Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  Plans?: QueryPlanNode[];
}

const queryPlanNodeSchema: z.ZodType<QueryPlanNode> = z.lazy(() =>
  z.object({
    "Node Type": z.string(),
    "Index Name": z.string().optional(),
    "Relation Name": z.string().optional(),
    "Actual Rows": z.number(),
    "Actual Loops": z.number(),
    "Rows Removed by Filter": z.number().optional(),
    Plans: z.array(queryPlanNodeSchema).optional(),
  }),
);
const explainPlanRowSchema = z.object({
  "QUERY PLAN": z.array(z.object({ Plan: queryPlanNodeSchema })).length(1),
});

function scannedRelationRows(plan: QueryPlanNode, relationName: string): number {
  const scannedRows =
    plan["Relation Name"] === relationName
      ? (plan["Actual Rows"] + (plan["Rows Removed by Filter"] ?? 0)) * plan["Actual Loops"]
      : 0;
  return (
    scannedRows +
    (plan.Plans ?? []).reduce((total, child) => total + scannedRelationRows(child, relationName), 0)
  );
}

function scannedSyncLogRows(plan: QueryPlanNode): number {
  return scannedRelationRows(plan, "sync_log");
}

describe("SyncRepository integration", () => {
  let testContext: TestContext;

  beforeAll(async () => {
    testContext = await setupTestDatabase();
    await testContext.db.execute(
      sql`INSERT INTO fitness.user_profile (id, name)
          VALUES
            (${SYNC_REPOSITORY_TEST_USER_ID}, 'Sync Repository Test User'),
            (${SECOND_SYNC_REPOSITORY_TEST_USER_ID}, 'Second Sync Repository Test User')
          ON CONFLICT (id) DO NOTHING`,
    );
  }, 120_000);

  afterAll(async () => {
    await testContext?.cleanup();
  });

  afterEach(async () => {
    await testContext.db.execute(
      sql`DELETE FROM fitness.processing_operation
          WHERE provider_id = ANY(${sql.param(SYNC_REPOSITORY_PROVIDER_IDS)}::text[])`,
    );
    await testContext.db.execute(
      sql`DELETE FROM fitness.processing_operation
          WHERE provider_id IS NULL
            AND user_id IN (${SYNC_REPOSITORY_TEST_USER_ID}::uuid, ${SECOND_SYNC_REPOSITORY_TEST_USER_ID}::uuid)`,
    );
    await testContext.db.execute(
      sql`DELETE FROM fitness.sync_log
          WHERE provider_id = ANY(${sql.param(SYNC_REPOSITORY_PROVIDER_IDS)}::text[])`,
    );
    await testContext.db.execute(
      sql`DELETE FROM fitness.oauth_token
          WHERE provider_id = ANY(${sql.param(SYNC_REPOSITORY_PROVIDER_IDS)}::text[])`,
    );
    await testContext.db.execute(
      sql`DELETE FROM fitness.provider_connection
          WHERE provider_id = ANY(${sql.param(SYNC_REPOSITORY_PROVIDER_IDS)}::text[])`,
    );
    await testContext.db.execute(
      sql`DELETE FROM fitness.provider
          WHERE id = ANY(${sql.param(SYNC_REPOSITORY_PROVIDER_IDS)}::text[])`,
    );
  });

  async function seedProviders(): Promise<void> {
    await testContext.db.execute(
      sql`INSERT INTO fitness.provider (id, name, user_id)
          VALUES
            ('sync-repository-provider', 'Sync Repository Provider', NULL),
            (
              'sync-repository-historical-provider',
              'Historical Provider',
              ${SECOND_SYNC_REPOSITORY_TEST_USER_ID}
            ),
            ('sync-repository-other-provider', 'Other Provider', NULL)`,
    );
  }

  async function runRepositoryQuery<T>(
    run: (repository: SyncRepository) => Promise<T>,
  ): Promise<{ result: T; plan: QueryPlanNode }> {
    let repositoryQuery: Parameters<TestContext["db"]["execute"]>[0] | undefined;
    const execute: TestContext["db"]["execute"] = (query) => {
      repositoryQuery = query;
      return testContext.db.execute(query);
    };
    const repository = new SyncRepository(
      { execute, select: testContext.db.select },
      SYNC_REPOSITORY_TEST_USER_ID,
    );
    const result = await run(repository);
    if (repositoryQuery === undefined || typeof repositoryQuery === "string") {
      throw new Error("Expected the repository to execute a parameterized query");
    }
    const [explained] = await executeWithSchema(
      testContext.db,
      explainPlanRowSchema,
      sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${repositoryQuery}`,
    );
    const plan = explained?.["QUERY PLAN"][0]?.Plan;
    if (!plan) throw new Error("PostgreSQL did not return a query plan");
    return { result, plan };
  }

  describe("push update evidence", () => {
    async function seedOperation(input: {
      at: string;
      output?: boolean;
      userId?: string;
      kind?: "push_ingest" | "provider_sync";
      status?: "succeeded" | "failed" | "running";
      errorCode?: string;
      providerId?: string | null;
    }) {
      const ownerId = input.userId ?? SYNC_REPOSITORY_TEST_USER_ID;
      const operation = await createProcessingOperation(testContext.db, {
        userId: ownerId,
        providerId: input.providerId === undefined ? "sync-repository-provider" : input.providerId,
        kind: input.kind ?? "push_ingest",
        datasetKeys: ["activity"],
      });
      await appendProcessingStageEvent(testContext.db, {
        operationId: operation.id,
        stage: "ingest",
        status: input.status ?? "succeeded",
        occurredAt: new Date(input.at),
        errorCode: input.errorCode,
        errorMessage:
          input.status === "failed" ? "The received activity could not be processed." : undefined,
        idempotencyKey: "first-ingest-outcome",
      });
      if (input.output) {
        await testContext.db.execute(sql`
          INSERT INTO fitness.processing_operation_output (operation_id, dataset_key, output_path)
          VALUES (${operation.id}::uuid, 'activity', 'relational')
        `);
      }
      return operation.id;
    }

    it("advances the last processed update only for successful output-bearing push ingestion", async () => {
      await seedOperation({ at: "2026-10-24T10:00:00Z", output: true });
      await seedOperation({ at: "2026-10-24T11:00:00Z" });
      await seedOperation({ at: "2026-10-24T12:00:00Z", status: "failed", output: true });
      await seedOperation({ at: "2026-10-24T13:00:00Z", kind: "provider_sync", output: true });
      await seedOperation({
        at: "2026-10-24T14:00:00Z",
        userId: SECOND_SYNC_REPOSITORY_TEST_USER_ID,
        output: true,
      });
      await seedOperation({
        at: "2026-10-24T14:30:00Z",
        providerId: null,
        status: "failed",
      });
      const retryId = await seedOperation({ at: "2026-10-24T15:00:00Z", output: true });
      await appendProcessingStageEvent(testContext.db, {
        operationId: retryId,
        stage: "ingest",
        status: "running",
        occurredAt: new Date("2026-10-24T15:01:00Z"),
        idempotencyKey: "retry-running",
      });
      const repository = new SyncRepository(testContext.db, SYNC_REPOSITORY_TEST_USER_ID);

      const summary = await repository.getPushUpdateSummaryByProvider(3);
      expect(summary.lastProcessedUpdateTimes).toEqual(
        new Map([["sync-repository-provider", "2026-10-24T10:00:00.000Z"]]),
      );
    });

    it("combines registered history with full-window success times and owner isolation", async () => {
      await testContext.db.execute(sql`INSERT INTO fitness.provider (id, name)
        VALUES
          ('sync-repository-provider', 'Sync Repository Provider'),
          ('sync-repository-other-provider', 'Other Provider')`);
      await seedOperation({ at: "2026-10-24T10:00:00Z", output: true });
      await seedOperation({ at: "2026-10-24T11:00:00Z", status: "failed" });
      await seedOperation({ at: "2026-10-24T12:00:00Z", status: "failed" });
      await seedOperation({
        at: "2026-10-24T12:30:00Z",
        providerId: "sync-repository-other-provider",
        status: "failed",
      });
      await seedOperation({
        at: "2026-10-24T13:00:00Z",
        providerId: "sync-repository-uncataloged-provider",
        output: true,
      });
      await seedOperation({
        at: "2026-10-24T14:00:00Z",
        providerId: "sync-repository-other-provider",
        userId: SECOND_SYNC_REPOSITORY_TEST_USER_ID,
        output: true,
      });
      const repository = new SyncRepository(testContext.db, SYNC_REPOSITORY_TEST_USER_ID);

      const summary = await repository.getPushUpdateSummaryByProvider(2);

      expect(summary.lastProcessedUpdateTimes).toEqual(
        new Map([
          ["sync-repository-provider", "2026-10-24T10:00:00.000Z"],
          ["sync-repository-uncataloged-provider", "2026-10-24T13:00:00.000Z"],
        ]),
      );
      expect(summary.recentPushUpdatesByProvider.get("sync-repository-provider")).toHaveLength(2);
      expect(
        summary.recentPushUpdatesByProvider.get("sync-repository-other-provider"),
      ).toHaveLength(1);
      expect(summary.lastProcessedUpdateTimes.has("sync-repository-other-provider")).toBe(false);
      expect(summary.recentPushUpdatesByProvider.has("sync-repository-uncataloged-provider")).toBe(
        false,
      );
    });

    it("pages current push outcomes with user isolation, recovery, and history filters", async () => {
      await testContext.db.execute(sql`INSERT INTO fitness.provider (id, name)
        VALUES ('sync-repository-provider', 'Push Provider')`);
      const successId = await seedOperation({ at: "2026-10-24T09:00:00Z", output: true });
      const failedId = await seedOperation({
        at: "2026-10-24T10:00:00Z",
        status: "failed",
        errorCode: "provider_auth_failed",
      });
      await seedOperation({ at: "2026-10-24T11:00:00Z" });
      await seedOperation({ at: "2026-10-24T12:00:00Z", kind: "provider_sync", output: true });
      await seedOperation({
        at: "2026-10-24T13:00:00Z",
        userId: SECOND_SYNC_REPOSITORY_TEST_USER_ID,
        output: true,
      });
      const recoveredId = await seedOperation({
        at: "2026-10-24T14:00:00Z",
        status: "failed",
        output: true,
      });
      await appendProcessingStageEvent(testContext.db, {
        operationId: recoveredId,
        stage: "ingest",
        status: "succeeded",
        occurredAt: new Date("2026-10-24T14:01:00Z"),
        idempotencyKey: "retry-succeeded",
      });
      const repository = new SyncRepository(testContext.db, SYNC_REPOSITORY_TEST_USER_ID);

      const recent = (await repository.getPushUpdateSummaryByProvider(2))
        .recentPushUpdatesByProvider;
      expect(recent.get("sync-repository-provider")).toEqual([
        expect.objectContaining({
          id: recoveredId,
          status: "success",
          recordCount: null,
          durationMs: null,
        }),
        expect.objectContaining({
          id: failedId,
          status: "error",
          authFailureReason: "authorization_failed",
        }),
      ]);
      const page = await repository.getPushUpdateHistory("sync-repository-provider", 1, 2);
      expect(page.map((row) => row.id)).toEqual([successId]);
      const failures = await repository.getPushUpdateHistory("sync-repository-provider", 20, 0, {
        status: "error",
      });
      expect(failures.map((row) => row.id)).toEqual([failedId]);
      expect(failures[0]?.errorMessage).toBe("The received activity could not be processed.");
      await expect(
        repository.getPushUpdateHistory("sync-repository-other-provider", 20),
      ).resolves.toEqual([]);
      await expect(
        repository.getPushUpdateFilterOptions("sync-repository-provider"),
      ).resolves.toEqual({
        status: [{ value: "error" }, { value: "success" }],
        dataType: [{ value: "update" }],
        authFailureReason: [{ value: "authorization_failed" }],
      });
      const summary = await repository.getPushUpdateSummaryByProvider(2);
      expect(summary.lastProcessedUpdateTimes).toEqual(
        new Map([["sync-repository-provider", "2026-10-24T14:01:00.000Z"]]),
      );
    });

    it("limits push history per provider without reading all operations repeatedly", async () => {
      await seedProviders();

      // Equal timestamps are ordered by descending ID.
      const firstFailedId = await seedOperation({ at: "2026-10-24T10:00:00Z", status: "failed" });
      const secondFailedId = await seedOperation({ at: "2026-10-24T10:00:00Z", status: "failed" });
      const thirdFailedId = await seedOperation({ at: "2026-10-24T10:00:00Z", status: "failed" });

      await seedOperation({
        at: "2026-10-24T11:00:00Z",
        status: "failed",
        userId: SECOND_SYNC_REPOSITORY_TEST_USER_ID,
      });

      const historicalResultId = await seedOperation({
        at: "2026-10-24T12:00:00Z",
        output: true,
        providerId: "sync-repository-historical-provider",
      });

      await seedOperation({ at: "2026-10-24T13:00:00Z" });

      await testContext.db.execute(
        sql`ANALYZE fitness.provider, fitness.processing_operation, fitness.processing_stage_event, fitness.processing_operation_output`,
      );

      const { result: summary, plan } = await runRepositoryQuery((repository) =>
        repository.getPushUpdateSummaryByProvider(2),
      );
      const recent = summary.recentPushUpdatesByProvider;

      const defaultProviderIds = recent.get("sync-repository-provider")?.map((row) => row.id) ?? [];
      expect(defaultProviderIds).toHaveLength(2);
      expect(defaultProviderIds).toEqual(
        [firstFailedId, secondFailedId, thirdFailedId].sort().reverse().slice(0, 2),
      );
      expect(recent.get("sync-repository-historical-provider")).toEqual([
        expect.objectContaining({
          id: historicalResultId,
          syncedAt: "2026-10-24T12:00:00.000Z",
        }),
      ]);
      expect(recent.has("sync-repository-other-provider")).toBe(false);
      expect(summary.lastProcessedUpdateTimes).toEqual(
        new Map([["sync-repository-historical-provider", "2026-10-24T12:00:00.000Z"]]),
      );

      const scannedRows = scannedRelationRows(plan, "processing_operation");
      expect(scannedRows).toBeGreaterThan(0);
      expect(scannedRows).toBeLessThanOrEqual(12);
    });
  });

  describe("getRecentLogsByProvider", () => {
    it("returns the latest limit for each provider with descending timestamp and id ties", async () => {
      await seedProviders();
      await testContext.db.execute(
        sql`INSERT INTO fitness.sync_log (id, provider_id, user_id, data_type, status, synced_at)
            VALUES
              ('00000000-0000-4000-8000-000000000099', 'sync-repository-provider',
               ${SYNC_REPOSITORY_TEST_USER_ID}, 'sync', 'success', '2026-07-09T10:00:00Z'),
              ('00000000-0000-4000-8000-000000000002', 'sync-repository-provider',
               ${SYNC_REPOSITORY_TEST_USER_ID}, 'sync', 'error', '2026-07-09T12:00:00Z'),
              ('00000000-0000-4000-8000-000000000003', 'sync-repository-provider',
               ${SYNC_REPOSITORY_TEST_USER_ID}, 'sync', 'success', '2026-07-09T12:00:00Z'),
              ('00000000-0000-4000-8000-000000000004', 'sync-repository-provider',
               ${SYNC_REPOSITORY_TEST_USER_ID}, 'sync', 'degraded', '2026-07-09T12:00:00Z'),
              ('00000000-0000-4000-8000-000000000005', 'sync-repository-other-provider',
               ${SYNC_REPOSITORY_TEST_USER_ID}, 'activities', 'success', '2026-07-09T11:00:00Z'),
              ('00000000-0000-4000-8000-000000000006', 'sync-repository-other-provider',
               ${SYNC_REPOSITORY_TEST_USER_ID}, 'activities', 'error', '2026-07-09T13:00:00Z')`,
      );

      const repository = new SyncRepository(testContext.db, SYNC_REPOSITORY_TEST_USER_ID);
      const logs = await repository.getRecentLogsByProvider(2);

      expect([...logs.keys()]).toEqual([
        "sync-repository-other-provider",
        "sync-repository-provider",
      ]);
      expect(logs.get("sync-repository-provider")).toEqual([
        expect.objectContaining({
          id: "00000000-0000-4000-8000-000000000004",
          status: "degraded",
          syncedAt: "2026-07-09T12:00:00.000Z",
        }),
        expect.objectContaining({
          id: "00000000-0000-4000-8000-000000000003",
          status: "success",
          syncedAt: "2026-07-09T12:00:00.000Z",
        }),
      ]);
      expect(logs.get("sync-repository-other-provider")).toEqual([
        expect.objectContaining({ id: "00000000-0000-4000-8000-000000000006" }),
        expect.objectContaining({ id: "00000000-0000-4000-8000-000000000005" }),
      ]);
      await expect(repository.getRecentLogsByProvider(0)).resolves.toEqual(new Map());
    });

    it("keeps another user's newer logs out of each provider's history", async () => {
      await seedProviders();
      await testContext.db.execute(
        sql`INSERT INTO fitness.sync_log (provider_id, user_id, data_type, status, record_count, synced_at)
            VALUES
              ('sync-repository-provider', ${SYNC_REPOSITORY_TEST_USER_ID},
               'sync', 'success', 12, '2026-07-09T10:00:00Z'),
              ('sync-repository-provider', ${SECOND_SYNC_REPOSITORY_TEST_USER_ID},
               'sync', 'error', 99, '2026-07-09T12:00:00Z'),
              ('sync-repository-other-provider', ${SECOND_SYNC_REPOSITORY_TEST_USER_ID},
               'sync', 'success', 100, '2026-07-09T12:00:00Z')`,
      );

      const repository = new SyncRepository(testContext.db, SYNC_REPOSITORY_TEST_USER_ID);

      await expect(repository.getRecentLogsByProvider(3)).resolves.toEqual(
        new Map([
          [
            "sync-repository-provider",
            [expect.objectContaining({ recordCount: 12, status: "success" })],
          ],
        ]),
      );
    });

    it("retains disconnected and unconfigured history regardless of catalog user ownership", async () => {
      await seedProviders();
      await ensureProvider(
        testContext.db,
        "sync-repository-provider",
        "Sync Repository Provider",
        undefined,
        SYNC_REPOSITORY_TEST_USER_ID,
      );
      await testContext.db.execute(
        sql`DELETE FROM fitness.provider_connection
            WHERE user_id = ${SYNC_REPOSITORY_TEST_USER_ID}
              AND provider_id = 'sync-repository-provider'`,
      );
      await testContext.db.execute(
        sql`INSERT INTO fitness.sync_log (provider_id, user_id, data_type, status, synced_at)
            VALUES
              ('sync-repository-provider', ${SYNC_REPOSITORY_TEST_USER_ID},
               'sync', 'success', '2026-07-09T10:00:00Z'),
              ('sync-repository-historical-provider', ${SYNC_REPOSITORY_TEST_USER_ID},
               'sync', 'error', '2026-07-09T12:00:00Z')`,
      );

      const repository = new SyncRepository(testContext.db, SYNC_REPOSITORY_TEST_USER_ID);
      const logs = await repository.getRecentLogsByProvider(3);

      expect([...logs.keys()]).toEqual([
        "sync-repository-historical-provider",
        "sync-repository-provider",
      ]);
      expect(logs.get("sync-repository-historical-provider")).toEqual([
        expect.objectContaining({ status: "error", syncedAt: "2026-07-09T12:00:00.000Z" }),
      ]);
    });

    it("returns no provider histories when the user has no logs", async () => {
      await seedProviders();
      const repository = new SyncRepository(testContext.db, SYNC_REPOSITORY_TEST_USER_ID);

      await expect(repository.getRecentLogsByProvider(3)).resolves.toEqual(new Map());
    });

    it.each([
      { timestamps: "distinct", secondsPerEntry: 1 },
      { timestamps: "equal", secondsPerEntry: 0 },
    ])("reads bounded log rows with 10,000 $timestamps timestamps", async ({ secondsPerEntry }) => {
      await seedProviders();
      await testContext.db.execute(
        sql`INSERT INTO fitness.sync_log (id, provider_id, user_id, data_type, status, record_count, synced_at)
            SELECT ('00000000-0000-4000-8000-' || lpad(entry::text, 12, '0'))::uuid,
                   'sync-repository-provider', ${SYNC_REPOSITORY_TEST_USER_ID}, 'sync',
                   'success', entry,
                   '2026-07-01T00:00:00Z'::timestamptz + entry * ${secondsPerEntry}::int * INTERVAL '1 second'
            FROM generate_series(1, 10000) AS entry`,
      );
      await testContext.db.execute(sql`ANALYZE fitness.provider, fitness.sync_log`);

      const { result: logs, plan } = await runRepositoryQuery((repository) =>
        repository.getRecentLogsByProvider(3),
      );

      expect(logs.get("sync-repository-provider")?.map((log) => log.recordCount)).toEqual([
        10000, 9999, 9998,
      ]);

      const scannedRows = scannedSyncLogRows(plan);
      expect(scannedRows).toBeGreaterThan(0);
      expect(
        scannedRows,
        `Fetching three recent logs must not scan all historical logs: ${JSON.stringify(plan)}`,
      ).toBeLessThan(100);
    });
  });

  describe("last sync timestamps", () => {
    it("returns ISO strings from PostgreSQL timestamptz rows for both last-sync queries", async () => {
      await testContext.db.execute(
        sql`INSERT INTO fitness.provider (id, name, user_id)
            VALUES ('sync-repository-provider', 'Sync Repository Provider', ${SYNC_REPOSITORY_TEST_USER_ID})`,
      );
      await testContext.db.execute(
        sql`INSERT INTO fitness.sync_log (provider_id, user_id, data_type, status, origin, synced_at)
            VALUES
              (
                'sync-repository-provider',
                ${SYNC_REPOSITORY_TEST_USER_ID},
                'activities',
                'success',
                'scheduled',
                '2026-07-09T12:00:00Z'
              ),
              (
                'sync-repository-provider',
                ${SYNC_REPOSITORY_TEST_USER_ID},
                'activities',
                'error',
                'unknown',
                '2026-07-09T13:00:00Z'
              )`,
      );

      const repository = new SyncRepository(testContext.db, SYNC_REPOSITORY_TEST_USER_ID);

      await expect(repository.getLastSyncTimes()).resolves.toEqual([
        {
          providerId: "sync-repository-provider",
          lastSynced: "2026-07-09T13:00:00.000Z",
        },
      ]);
      await expect(repository.getLastSuccessfulSyncTimes()).resolves.toEqual([
        {
          providerId: "sync-repository-provider",
          lastSynced: "2026-07-09T12:00:00.000Z",
        },
      ]);
    });

    it("ignores a newer successful manual sync when reporting scheduled freshness", async () => {
      await testContext.db.execute(
        sql`INSERT INTO fitness.provider (id, name, user_id)
            VALUES ('sync-repository-provider', 'Sync Repository Provider', ${SYNC_REPOSITORY_TEST_USER_ID})`,
      );
      await testContext.db.execute(
        sql`INSERT INTO fitness.sync_log (provider_id, user_id, data_type, status, origin, synced_at)
            VALUES
              (
                'sync-repository-provider',
                ${SYNC_REPOSITORY_TEST_USER_ID},
                'activities',
                'success',
                'scheduled',
                '2026-07-09T12:00:00Z'
              ),
              (
                'sync-repository-provider',
                ${SYNC_REPOSITORY_TEST_USER_ID},
                'activities',
                'success',
                'manual',
                '2026-07-09T13:00:00Z'
              )`,
      );

      const repository = new SyncRepository(testContext.db, SYNC_REPOSITORY_TEST_USER_ID);

      await expect(repository.getLastSuccessfulSyncTimes()).resolves.toEqual([
        {
          providerId: "sync-repository-provider",
          lastSynced: "2026-07-09T12:00:00.000Z",
        },
      ]);
    });

    it("bounds rows scanned for the latest scheduled success per provider over dense history", async () => {
      await seedProviders();
      await testContext.db.execute(
        sql`INSERT INTO fitness.sync_log (id, provider_id, user_id, data_type, status, origin, synced_at)
            SELECT ('00000000-0000-4000-8000-' || lpad(entry::text, 12, '0'))::uuid,
                   'sync-repository-provider', ${SYNC_REPOSITORY_TEST_USER_ID}, 'sync',
                   'success', 'scheduled',
                   '2026-07-01T00:00:00Z'::timestamptz + entry * INTERVAL '1 second'
            FROM generate_series(1, 10000) AS entry`,
      );
      // The quiet provider's only scheduled success for this user is historical
      // (its catalog owner is the second user); newer manual/error rows must
      // not advance it, and the second user's newer scheduled success must
      // not leak. The other provider has only a manual row for this user, so
      // it has no qualifying row and is excluded.
      await testContext.db.execute(
        sql`INSERT INTO fitness.sync_log (provider_id, user_id, data_type, status, origin, synced_at)
            VALUES
              ('sync-repository-historical-provider', ${SYNC_REPOSITORY_TEST_USER_ID},
               'sync', 'success', 'scheduled', '2026-01-15T12:00:00Z'),
              ('sync-repository-historical-provider', ${SYNC_REPOSITORY_TEST_USER_ID},
               'sync', 'success', 'manual', '2026-07-09T13:00:00Z'),
              ('sync-repository-historical-provider', ${SYNC_REPOSITORY_TEST_USER_ID},
               'sync', 'error', 'scheduled', '2026-07-09T14:00:00Z'),
              ('sync-repository-other-provider', ${SYNC_REPOSITORY_TEST_USER_ID},
               'sync', 'success', 'manual', '2026-07-09T13:00:00Z'),
              ('sync-repository-historical-provider', ${SECOND_SYNC_REPOSITORY_TEST_USER_ID},
               'sync', 'success', 'scheduled', '2026-07-09T15:00:00Z')`,
      );
      await testContext.db.execute(sql`ANALYZE fitness.provider, fitness.sync_log`);

      const { result, plan } = await runRepositoryQuery((repository) =>
        repository.getLastSuccessfulSyncTimes(),
      );

      const sortedResult = [...result].sort((left, right) =>
        left.providerId.localeCompare(right.providerId),
      );
      expect(sortedResult).toEqual([
        {
          providerId: "sync-repository-historical-provider",
          lastSynced: "2026-01-15T12:00:00.000Z",
        },
        {
          providerId: "sync-repository-provider",
          lastSynced: "2026-07-01T02:46:40.000Z",
        },
      ]);

      const scannedRows = scannedSyncLogRows(plan);
      expect(scannedRows).toBeGreaterThan(0);
      expect(
        scannedRows,
        `Latest scheduled success per provider must not scan all historical logs: ${JSON.stringify(plan)}`,
      ).toBeLessThan(100);
    });
  });

  describe("getLatestErrors", () => {
    it("returns an error when the latest provider sync timestamp also has a success row", async () => {
      await testContext.db.execute(
        sql`INSERT INTO fitness.provider (id, name, user_id)
            VALUES ('sync-repository-provider', 'Sync Repository Provider', ${SYNC_REPOSITORY_TEST_USER_ID})
            ON CONFLICT DO NOTHING`,
      );
      await testContext.db.execute(
        sql`INSERT INTO fitness.sync_log (
              provider_id,
              user_id,
              data_type,
              status,
              error_message,
              auth_failure_reason,
              synced_at
            )
            VALUES
              (
                'sync-repository-provider',
                ${SYNC_REPOSITORY_TEST_USER_ID},
                'activities',
                'error',
                'authorization failed',
                'authorization_failed',
                '2026-07-09T12:00:00Z'
              ),
              (
                'sync-repository-provider',
                ${SYNC_REPOSITORY_TEST_USER_ID},
                'daily_metrics',
                'success',
                NULL,
                NULL,
                '2026-07-09T12:00:00Z'
              ),
              (
                'sync-repository-provider',
                ${SYNC_REPOSITORY_TEST_USER_ID},
                'sleep_sessions',
                'error',
                'old error',
                'authorization_failed',
                '2026-07-08T12:00:00Z'
              )`,
      );

      const repository = new SyncRepository(testContext.db, SYNC_REPOSITORY_TEST_USER_ID);

      await expect(repository.getLatestErrors()).resolves.toEqual([
        {
          providerId: "sync-repository-provider",
          errorMessage: "authorization failed",
          authFailureReason: "authorization_failed",
          syncedAt: new Date("2026-07-09T12:00:00Z"),
        },
      ]);
    });
  });

  describe("getScheduledSyncHealth", () => {
    it("counts an error after an equal-timestamp success using the defined id ordering", async () => {
      await ensureProvider(
        testContext.db,
        "sync-repository-provider",
        "Sync Repository Provider",
        undefined,
        SYNC_REPOSITORY_TEST_USER_ID,
      );
      await testContext.db.execute(
        sql`INSERT INTO fitness.sync_log (
              id,
              provider_id,
              user_id,
              data_type,
              status,
              error_message,
              origin,
              synced_at
            )
            VALUES
              (
                '00000000-0000-4000-8000-000000000001',
                'sync-repository-provider',
                ${SYNC_REPOSITORY_TEST_USER_ID},
                'sync',
                'success',
                NULL,
                'scheduled',
                '2026-07-09T12:00:00Z'
              ),
              (
                '00000000-0000-4000-8000-000000000002',
                'sync-repository-provider',
                ${SYNC_REPOSITORY_TEST_USER_ID},
                'sync',
                'error',
                'later attempt failed',
                'scheduled',
                '2026-07-09T12:00:00Z'
              )`,
      );

      const repository = new SyncRepository(testContext.db, SYNC_REPOSITORY_TEST_USER_ID);

      await expect(repository.getScheduledSyncHealth()).resolves.toEqual([
        {
          providerId: "sync-repository-provider",
          lastSuccess: "2026-07-09T12:00:00.000Z",
          lastAttempt: "2026-07-09T12:00:00.000Z",
          lastError: "later attempt failed",
          consecutiveFailures: 1,
        },
      ]);
    });
  });

  describe("tie-breaking latest sync log entry", () => {
    it("bounds rows scanned for getLastSyncTimes and getLatestErrors with dense history and ties", async () => {
      await seedProviders();
      await testContext.db.execute(
        sql`INSERT INTO fitness.sync_log (provider_id, user_id, data_type, status, origin, synced_at)
            SELECT 'sync-repository-provider', ${SYNC_REPOSITORY_TEST_USER_ID}, 'sync',
                   'success', 'scheduled',
                   '2026-07-01T00:00:00Z'::timestamptz + entry * INTERVAL '1 second'
            FROM generate_series(1, 10000) AS entry`,
      );
      await testContext.db.execute(
        sql`INSERT INTO fitness.sync_log
              (id, provider_id, user_id, data_type, status, error_message, origin,
               auth_failure_reason, synced_at)
            VALUES
              ('00000000-0000-5000-8000-000000000001', 'sync-repository-provider',
               ${SYNC_REPOSITORY_TEST_USER_ID}, 'sync', 'error', 'first', 'manual', NULL,
               '2026-07-09T12:00:00Z'),
              ('00000000-0000-5000-8000-000000000002', 'sync-repository-provider',
               ${SYNC_REPOSITORY_TEST_USER_ID}, 'sync', 'error', 'winner', 'unknown',
               'authorization_failed', '2026-07-09T12:00:00Z'),
              ('00000000-0000-5000-8000-000000000003', 'sync-repository-provider',
               ${SYNC_REPOSITORY_TEST_USER_ID}, 'sync', 'success', NULL, 'scheduled', NULL,
               '2026-07-09T12:00:00Z'),
              ('00000000-0000-6000-8000-000000000001', 'sync-repository-historical-provider',
               ${SYNC_REPOSITORY_TEST_USER_ID}, 'sync', 'error', 'older error', 'unknown', NULL,
               '2026-07-09T11:00:00Z'),
              ('00000000-0000-6000-8000-000000000002', 'sync-repository-historical-provider',
               ${SYNC_REPOSITORY_TEST_USER_ID}, 'sync', 'success', NULL, 'manual', NULL,
               '2026-07-09T13:00:00Z'),
              ('00000000-0000-6000-8000-000000000003', 'sync-repository-historical-provider',
               ${SECOND_SYNC_REPOSITORY_TEST_USER_ID}, 'sync', 'error', 'other user error',
               'unknown', NULL, '2026-07-09T14:00:00Z'),
              ('00000000-0000-6000-8000-000000000004', 'sync-repository-other-provider',
               ${SECOND_SYNC_REPOSITORY_TEST_USER_ID}, 'sync', 'success', NULL, 'manual', NULL,
               '2026-07-09T15:00:00Z')`,
      );
      await testContext.db.execute(sql`ANALYZE fitness.provider, fitness.sync_log`);

      const { result: lastSyncResult, plan } = await runRepositoryQuery((repository) =>
        repository.getLastSyncTimes(),
      );

      const scannedRows = scannedSyncLogRows(plan);
      expect.soft(scannedRows).toBeGreaterThan(0);
      expect.soft(scannedRows, JSON.stringify(plan)).toBeLessThan(100);

      const { result: lastSyncErrors, plan: errorsPlan } = await runRepositoryQuery((repository) =>
        repository.getLatestErrors(),
      );
      const errorScannedRows = scannedSyncLogRows(errorsPlan);
      expect.soft(errorScannedRows).toBeGreaterThan(0);
      expect.soft(errorScannedRows, JSON.stringify(errorsPlan)).toBeLessThan(100);

      const sortedResult = [...lastSyncResult].sort((left, right) =>
        left.providerId.localeCompare(right.providerId),
      );
      expect(sortedResult).toEqual([
        {
          providerId: "sync-repository-historical-provider",
          lastSynced: "2026-07-09T13:00:00.000Z",
        },
        {
          providerId: "sync-repository-provider",
          lastSynced: "2026-07-09T12:00:00.000Z",
        },
      ]);
      expect(lastSyncErrors).toEqual([
        {
          providerId: "sync-repository-provider",
          errorMessage: "winner",
          authFailureReason: "authorization_failed",
          syncedAt: new Date("2026-07-09T12:00:00Z"),
        },
      ]);
    });
  });

  describe("getConnectedProviderIds", () => {
    it("lists and disconnects the same provider independently for two users", async () => {
      await ensureProvider(
        testContext.db,
        "sync-repository-provider",
        "Sync Repository Provider",
        undefined,
        SYNC_REPOSITORY_TEST_USER_ID,
      );
      await ensureProvider(
        testContext.db,
        "sync-repository-provider",
        "Sync Repository Provider",
        undefined,
        SECOND_SYNC_REPOSITORY_TEST_USER_ID,
      );

      const firstRepository = new SyncRepository(testContext.db, SYNC_REPOSITORY_TEST_USER_ID);
      const secondRepository = new SyncRepository(
        testContext.db,
        SECOND_SYNC_REPOSITORY_TEST_USER_ID,
      );

      await expect(firstRepository.getConnectedProviderIds()).resolves.toEqual([
        expect.objectContaining({
          providerId: "sync-repository-provider",
          hasTokens: false,
        }),
      ]);
      await expect(secondRepository.getConnectedProviderIds()).resolves.toEqual([
        expect.objectContaining({
          providerId: "sync-repository-provider",
          hasTokens: false,
        }),
      ]);

      await saveTokens(
        testContext.db,
        "sync-repository-provider",
        {
          accessToken: "first-user-token",
          refreshToken: null,
          expiresAt: new Date("2026-08-01T00:00:00Z"),
          scopes: null,
        },
        SYNC_REPOSITORY_TEST_USER_ID,
      );

      await expect(firstRepository.getConnectedProviderIds()).resolves.toEqual([
        expect.objectContaining({
          providerId: "sync-repository-provider",
          hasTokens: true,
        }),
      ]);
      await expect(secondRepository.getConnectedProviderIds()).resolves.toEqual([
        expect.objectContaining({
          providerId: "sync-repository-provider",
          hasTokens: false,
        }),
      ]);

      await testContext.db.execute(
        sql`DELETE FROM fitness.provider_connection
            WHERE user_id = ${SYNC_REPOSITORY_TEST_USER_ID}
              AND provider_id = 'sync-repository-provider'`,
      );

      await expect(firstRepository.getConnectedProviderIds()).resolves.toEqual([]);
      await expect(secondRepository.getConnectedProviderIds()).resolves.toEqual([
        expect.objectContaining({ providerId: "sync-repository-provider" }),
      ]);
    });
  });
});
