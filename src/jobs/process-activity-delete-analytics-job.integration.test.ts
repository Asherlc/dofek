import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { type SQLWrapper, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initiateAccountErasure } from "../db/account-erasure.ts";
import { createClickHouseClientFromEnv } from "../db/clickhouse.ts";
import { buildPostgresFitnessActivityRawTableStatement } from "../db/clickhouse-raw-tables.ts";
import type { Database } from "../db/index.ts";
import { createTestBarrier, setupTestDatabase, type TestContext } from "../db/test-helpers.ts";
import { createAccountErasureWorkLockPool } from "./account-erasure-work-guard.ts";
import { processActivityDeleteAnalyticsJob } from "./process-activity-delete-analytics-job.ts";
import {
  type ActivityAnalyticsJobData,
  ANALYTICS_REFRESH_QUEUE,
  closeAllQueueResources,
  closeAnalyticsRefreshWaiters,
  getAnalyticsRefreshQueue,
} from "./queues.ts";

interface PausedAnalyticsQueueHarness {
  pool: ReturnType<typeof createAccountErasureWorkLockPool>;
  waiterRegistered: Promise<void>;
  readonly queuedJobId: string | undefined;
  start: (data: ActivityAnalyticsJobData, database: Pick<Database, "execute">) => Promise<void>;
  shutdown: () => Promise<void>;
  cleanup: () => Promise<void>;
}

/**
 * Pauses the shared analytics-refresh queue, records any fresh job dispatched
 * to it, and restores the queue afterwards.
 */
async function setupPausedAnalyticsQueue(
  connectionString: string,
): Promise<PausedAnalyticsQueueHarness> {
  const pool = createAccountErasureWorkLockPool(connectionString);
  const queue = getAnalyticsRefreshQueue();
  let previousJobId: string | null | undefined;
  let wasPaused: boolean | undefined;
  let queuedJobId: string | undefined;
  let processing: Promise<void> | undefined;
  let cleaned = false;
  // `waiting` tracks a fresh job for cleanup only; a deduplicated add
  // inserts none, so ignore the pre-existing job id.
  const onQueued = (job: { id?: string }) => {
    if (job.id !== previousJobId) queuedJobId = job.id;
  };
  queue.on("waiting", onQueued);
  let signalWaiterRegistered: () => void = () => undefined;
  const waiterRegistered = new Promise<void>((resolve) => {
    signalWaiterRegistered = resolve;
  });
  const onListener = (event: string | symbol) => {
    if (event === "closing") signalWaiterRegistered();
  };
  EventEmitter.prototype.on.call(queue, "newListener", onListener);
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    queue.removeListener("newListener", onListener);
    queue.removeListener("waiting", onQueued);
    // Restore the queue and close resources even if an earlier cleanup step rejects.
    try {
      await closeAnalyticsRefreshWaiters();
      await processing?.catch(() => undefined); // Expected shutdown rejection asserted via shutdown().
      if (previousJobId !== undefined && queuedJobId && queuedJobId !== previousJobId) {
        const queuedJob = await queue.getJob(queuedJobId);
        await queuedJob?.remove();
        expect.soft(await queue.getJob(queuedJobId)).toBeUndefined();
      }
    } finally {
      try {
        if (wasPaused === false) await queue.resume();
        if (previousJobId !== undefined)
          expect
            .soft(await queue.getDeduplicationJobId(ANALYTICS_REFRESH_QUEUE))
            .toBe(previousJobId);
      } finally {
        await Promise.all([closeAllQueueResources(), pool.close()]);
      }
    }
  };
  try {
    previousJobId = await queue.getDeduplicationJobId(ANALYTICS_REFRESH_QUEUE);
    wasPaused = await queue.isPaused();
    await queue.pause();
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
  return {
    pool,
    waiterRegistered,
    get queuedJobId() {
      return queuedJobId;
    },
    start(data, database) {
      processing = processActivityDeleteAnalyticsJob(
        { data, updateProgress: async () => {} },
        database,
        pool,
      );
      return processing;
    },
    async shutdown() {
      if (!processing) throw new Error("Analytics job was not started");
      const interrupted = expect(processing).rejects.toThrow("worker is shutting down");
      await closeAnalyticsRefreshWaiters();
      await interrupted;
    },
    cleanup,
  };
}

describe("activity analytics wait lifecycle (Postgres and Redis integration)", () => {
  let context: TestContext;
  beforeAll(async () => {
    context = await setupTestDatabase();
  });
  afterAll(async () => {
    await context.cleanup();
  });

  it("allows account erasure while awaiting analytics and settles the waiter on shutdown", async () => {
    const userId = randomUUID();
    await context.db.execute(
      sql`INSERT INTO fitness.user_profile (id,name,email) VALUES (${userId}::uuid,'Analytics wait',${`analytics-wait-${userId}@example.test`})`,
    );
    let harness: PausedAnalyticsQueueHarness | undefined;
    try {
      harness = await setupPausedAnalyticsQueue(context.connectionString);
      harness.start(
        { type: "activity-recompute-analytics-refresh", userId, activityIds: [] },
        context.db,
      );
      await harness.waiterRegistered;
      // This must acquire immediately: the queued analytics job is still waiting.
      expect(await harness.pool.tryRunWithExclusiveUserLock(userId, async () => "acquired")).toBe(
        "acquired",
      );
      await initiateAccountErasure(
        context.db,
        userId,
        async () => "encrypted-test-snapshot",
        async () => undefined,
      );
      await harness.shutdown();
    } finally {
      await harness?.cleanup();
    }
  }, 15_000);

  it("waits for the ClickHouse mirror to catch up before dispatching analytics refresh", async () => {
    const userId = randomUUID();
    const activityId = randomUUID();
    const formerGroupId = randomUUID();
    const newGroupId = randomUUID();
    const clickHouse = createClickHouseClientFromEnv();
    const dialect = new PgDialect();
    const secondPollStarted = createTestBarrier();
    const releaseSecondPoll = createTestBarrier();
    let membershipPolls = 0;
    // Hold the second membership poll: reaching it proves the first poll
    // already consumed the stale ClickHouse mirror row.
    const gatedDatabase: Pick<Database, "execute"> = {
      execute: async <TRow extends Record<string, unknown> = Record<string, unknown>>(
        query: string | SQLWrapper,
      ) => {
        const rendered = typeof query === "string" ? query : dialect.sqlToQuery(query.getSQL()).sql;
        if (rendered.includes("FROM fitness.activity") && rendered.includes("group_id")) {
          membershipPolls += 1;
          if (membershipPolls === 2) {
            secondPollStarted.resolve();
            await releaseSecondPoll.promise;
          }
        }
        return context.db.execute<TRow>(query);
      },
    };
    const insertMirrorRow = async (groupId: string, version: number) => {
      if (!clickHouse.insert) throw new Error("Test client requires insert support");
      await clickHouse.insert({
        table: "postgres_fitness.activity",
        format: "JSONEachRow",
        values: [
          {
            id: activityId,
            provider_id: "whoop",
            user_id: userId,
            canonical_type: "cycling",
            provider_type: "Ride",
            started_at: "2026-09-29T14:28:31.000000Z",
            created_at: "2026-09-29T14:28:31.000000Z",
            group_id: groupId,
            _peerdb_is_deleted: 0,
            _peerdb_version: version,
          },
        ],
      });
    };
    let harness: PausedAnalyticsQueueHarness | undefined;
    // Only attempt the scoped DELETE once the fixture insert has been attempted
    // after the table was created; otherwise the DELETE itself would fail and
    // mask the original setup error.
    let mirrorInsertAttempted = false;
    try {
      await context.db.execute(sql`INSERT INTO fitness.provider (id, name)
        VALUES ('whoop', 'WHOOP') ON CONFLICT (id) DO NOTHING`);
      await context.db.execute(
        sql`INSERT INTO fitness.user_profile (id,name,email) VALUES (${userId}::uuid,'Mirror wait',${`mirror-wait-${userId}@example.test`})`,
      );
      await context.db.execute(sql`INSERT INTO fitness.activity
        (id, group_id, user_id, provider_id, external_id, canonical_type, provider_type, started_at)
        VALUES (${activityId}, ${newGroupId}, ${userId}, 'whoop', ${activityId}, 'cycling', 'Ride',
          '2026-09-29T14:28:31Z')`);
      await clickHouse.command({ query: "CREATE DATABASE IF NOT EXISTS postgres_fitness" });
      await clickHouse.command({ query: buildPostgresFitnessActivityRawTableStatement() });
      mirrorInsertAttempted = true;
      await insertMirrorRow(formerGroupId, 1);

      harness = await setupPausedAnalyticsQueue(context.connectionString);
      const processing = harness.start(
        { type: "activity-recompute-analytics-refresh", userId, activityIds: [activityId] },
        gatedDatabase,
      );
      // `waiterRegistered` proves the worker's add and waiter registration,
      // whether the add inserted a fresh job or deduplicated onto one.
      const outcome = await Promise.race([
        secondPollStarted.promise.then(() => "second-poll" as const),
        harness.waiterRegistered.then(() => "waiter-registered" as const),
        processing.then(
          () => "settled" as const,
          () => "settled" as const,
        ),
      ]);
      expect(outcome).toBe("second-poll");
      expect(harness.queuedJobId).toBeUndefined();

      await insertMirrorRow(newGroupId, 2);
      releaseSecondPoll.resolve();
      await harness.waiterRegistered;
      await harness.shutdown();
    } finally {
      releaseSecondPoll.resolve();
      try {
        await harness?.cleanup();
      } finally {
        try {
          if (mirrorInsertAttempted) {
            await clickHouse.command({
              query: `ALTER TABLE postgres_fitness.activity DELETE WHERE id = toUUID('${activityId}') SETTINGS mutations_sync = 1`,
            });
          }
        } finally {
          await clickHouse.close?.();
        }
      }
    }
  }, 30_000);
});
