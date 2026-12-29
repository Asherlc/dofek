import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type ClickHouseClient, createClickHouseClientFromEnv } from "../db/clickhouse.ts";
import { createTestBarrier, setupTestDatabase, type TestContext } from "../db/test-helpers.ts";
import {
  countActivePeerDbProviderRows,
  waitForPeerDbActivityMembership,
} from "./activity-read-model-build.ts";

describe("waitForPeerDbActivityMembership against Postgres and ClickHouse", () => {
  let context: TestContext;
  const real = createClickHouseClientFromEnv();
  const database = `activity_membership_${randomUUID().replaceAll("-", "")}`;
  const providerTables = [
    "activity",
    "daily_metrics",
    "sleep_session",
    "food_entry",
    "health_event",
    "clinical_record",
  ] as const;
  const rewrite = (query: string) => query.replaceAll("postgres_fitness.", `${database}.`);
  const insert = real.insert;
  if (!insert) throw new Error("Test client requires insert support");
  const baseClient = {
    exec: (options) => real.exec({ ...options, query: rewrite(options.query) }),
    command: (options) => real.command({ ...options, query: rewrite(options.query) }),
    query: (options) => real.query({ ...options, query: rewrite(options.query) }),
    insert: (options) => insert.call(real, { ...options, table: rewrite(options.table) }),
  } satisfies ClickHouseClient;

  beforeAll(async () => {
    context = await setupTestDatabase();
    await context.db.execute(sql`INSERT INTO fitness.provider (id, name)
      VALUES ('whoop', 'WHOOP') ON CONFLICT (id) DO NOTHING`);
    await real.command({ query: `CREATE DATABASE ${database}` });
    await baseClient.command({
      query: `CREATE TABLE postgres_fitness.activity
        (id UUID, user_id UUID, provider_id String DEFAULT '', group_id Nullable(UUID), _peerdb_is_deleted UInt8,
         _peerdb_version UInt64, provider_absent_at Nullable(DateTime64(6, 'UTC')),
         deleted_at Nullable(DateTime64(6, 'UTC')))
        ENGINE = ReplacingMergeTree(_peerdb_version) ORDER BY id`,
    });
    await baseClient.command({
      query: `CREATE TABLE postgres_fitness.daily_metrics
        (user_id UUID, provider_id String, _peerdb_is_deleted UInt8, _peerdb_version UInt64)
        ENGINE = ReplacingMergeTree(_peerdb_version) ORDER BY (user_id, provider_id)`,
    });
    await baseClient.command({
      query: `CREATE TABLE postgres_fitness.sleep_session
        (user_id UUID, provider_id String, _peerdb_is_deleted UInt8, _peerdb_version UInt64)
        ENGINE = ReplacingMergeTree(_peerdb_version) ORDER BY (user_id, provider_id)`,
    });
    for (const table of ["food_entry", "health_event", "clinical_record"] as const) {
      await baseClient.command({
        query: `CREATE TABLE postgres_fitness.${table}
          (id UUID, user_id UUID, provider_id String, _peerdb_is_deleted UInt8, _peerdb_version UInt64)
          ENGINE = ReplacingMergeTree(_peerdb_version) ORDER BY (user_id, provider_id, id)`,
      });
    }
  }, 120_000);

  afterAll(async () => {
    await real.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
    await real.close?.();
    await context?.cleanup();
  });

  beforeEach(async () => {
    for (const table of providerTables) {
      await real.command({ query: `TRUNCATE TABLE ${database}.${table}` });
    }
  });

  async function createUser(): Promise<string> {
    const userId = randomUUID();
    await context.db.execute(sql`INSERT INTO fitness.user_profile (id, name)
      VALUES (${userId}, 'Membership wait test')`);
    return userId;
  }

  async function insertPgActivity(userId: string, activityId: string, groupId: string) {
    await context.db.execute(sql`INSERT INTO fitness.activity
      (id, group_id, user_id, provider_id, external_id, canonical_type, provider_type, started_at)
      VALUES (${activityId}, ${groupId}, ${userId}, 'whoop', ${activityId}, 'cycling', 'Ride',
        '2026-09-29T14:28:31Z')`);
  }

  async function insertChActivity(row: {
    id: string;
    userId: string;
    groupId: string | null;
    version: number;
    deleted?: boolean;
  }) {
    await baseClient.insert({
      table: "postgres_fitness.activity",
      format: "JSONEachRow",
      values: [
        {
          id: row.id,
          user_id: row.userId,
          group_id: row.groupId,
          _peerdb_is_deleted: row.deleted ? 1 : 0,
          _peerdb_version: row.version,
          provider_absent_at: null,
          deleted_at: null,
        },
      ],
    });
  }

  async function insertProviderRow(table: string, values: Record<string, unknown>) {
    await baseClient.insert({
      table: `postgres_fitness.${table}`,
      format: "JSONEachRow",
      values: [values],
    });
  }

  function gatedClient() {
    const firstQuery = createTestBarrier();
    const release = createTestBarrier();
    let gateArmed = true;
    let attempts = 0;
    const client = {
      ...baseClient,
      query: async <TRow extends object>(options: Parameters<ClickHouseClient["query"]>[0]) => {
        if (!options.query.includes("postgres_fitness.activity")) {
          return baseClient.query<TRow>(options);
        }
        attempts += 1;
        // Execute (and capture) the first query before signalling, so the
        // held result provably reflects the stale rows present at poll time.
        // The fixture writes the new version only after this point; readiness
        // then requires a second poll.
        const result = await baseClient.query<TRow>(options);
        if (gateArmed) {
          gateArmed = false;
          firstQuery.resolve();
          await release.promise;
        }
        return result;
      },
    } satisfies ClickHouseClient;
    return { client, firstQuery, release, attempts: () => attempts };
  }

  it("stays pending while the mirror shows the former group, then resolves once it updates", async () => {
    const userId = await createUser();
    const activityId = randomUUID();
    const formerGroupId = randomUUID();
    const newGroupId = randomUUID();
    await insertPgActivity(userId, activityId, newGroupId);
    await insertChActivity({ id: activityId, userId, groupId: formerGroupId, version: 1 });

    const { client, firstQuery, release, attempts } = gatedClient();
    const waitPromise = waitForPeerDbActivityMembership(client, context.db, userId, [activityId], {
      pollIntervalMs: 5,
      timeoutMs: 10_000,
    });
    let settled = false;
    void waitPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await firstQuery.promise;
    expect(settled).toBe(false);
    await insertChActivity({ id: activityId, userId, groupId: newGroupId, version: 2 });
    release.resolve();

    await expect(waitPromise).resolves.toBeUndefined();
    expect(attempts()).toBeGreaterThanOrEqual(2);
  });

  it("follows a superseding Postgres assignment instead of the group captured on the first poll", async () => {
    const userId = await createUser();
    const activityId = randomUUID();
    const formerGroupId = randomUUID();
    const newGroupId = randomUUID();
    await insertPgActivity(userId, activityId, formerGroupId);
    await insertChActivity({ id: activityId, userId, groupId: newGroupId, version: 1 });

    const { client, firstQuery, release, attempts } = gatedClient();
    const waitPromise = waitForPeerDbActivityMembership(client, context.db, userId, [activityId], {
      pollIntervalMs: 5,
      timeoutMs: 10_000,
    });
    let settled = false;
    void waitPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await firstQuery.promise;
    expect(settled).toBe(false);
    await context.db.execute(sql`INSERT INTO fitness.activity_group (id, user_id)
      VALUES (${newGroupId}, ${userId})`);
    await context.db.execute(sql`UPDATE fitness.activity SET group_id = ${newGroupId}
      WHERE id = ${activityId}`);
    release.resolve();

    await expect(waitPromise).resolves.toBeUndefined();
    expect(attempts()).toBeGreaterThanOrEqual(2);
  });

  it("waits for a stale live mirror row for a group-only identifier to disappear", async () => {
    const userId = await createUser();
    const groupOnlyId = randomUUID();
    await insertChActivity({ id: groupOnlyId, userId, groupId: groupOnlyId, version: 1 });

    const { client, firstQuery, release, attempts } = gatedClient();
    const waitPromise = waitForPeerDbActivityMembership(client, context.db, userId, [groupOnlyId], {
      pollIntervalMs: 5,
      timeoutMs: 10_000,
    });
    let settled = false;
    void waitPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await firstQuery.promise;
    expect(settled).toBe(false);
    await insertChActivity({
      id: groupOnlyId,
      userId,
      groupId: groupOnlyId,
      version: 2,
      deleted: true,
    });
    release.resolve();

    await expect(waitPromise).resolves.toBeUndefined();
    expect(attempts()).toBeGreaterThanOrEqual(2);
  });

  it("ignores mirrored rows owned by another user and times out", async () => {
    const userId = await createUser();
    const otherUserId = await createUser();
    const activityId = randomUUID();
    const groupId = randomUUID();
    await insertPgActivity(userId, activityId, groupId);
    await insertChActivity({ id: activityId, userId: otherUserId, groupId, version: 1 });

    await expect(
      waitForPeerDbActivityMembership(baseClient, context.db, userId, [activityId], {
        pollIntervalMs: 5,
        timeoutMs: 150,
      }),
    ).rejects.toThrow("Timed out waiting for PeerDB to reflect activity membership");
  });

  it("counts active provider rows across every branch after tombstones and reassignments", async () => {
    const userId = await createUser();
    const otherUserId = await createUser();
    const zeroUserId = "00000000-0000-0000-0000-000000000000";
    const providerId = "test_provider";
    const otherProviderId = "other_provider";
    const liveRow = {
      _peerdb_is_deleted: 0,
      _peerdb_version: 1,
      provider_id: providerId,
      user_id: userId,
    };

    await insertProviderRow("activity", {
      ...liveRow,
      deleted_at: null,
      group_id: null,
      id: randomUUID(),
      provider_absent_at: null,
    });
    await insertProviderRow("daily_metrics", { ...liveRow });
    await insertProviderRow("sleep_session", { ...liveRow });

    const tombstonedFoodEntryId = randomUUID();
    await insertProviderRow("food_entry", { ...liveRow, id: tombstonedFoodEntryId });
    await insertProviderRow("food_entry", {
      _peerdb_is_deleted: 1,
      _peerdb_version: 2,
      id: tombstonedFoodEntryId,
      provider_id: "",
      user_id: zeroUserId,
    });
    await insertProviderRow("food_entry", { ...liveRow, id: randomUUID() });

    const reassignedHealthEventId = randomUUID();
    await insertProviderRow("health_event", {
      ...liveRow,
      id: reassignedHealthEventId,
      provider_id: otherProviderId,
      user_id: otherUserId,
    });
    await insertProviderRow("health_event", {
      ...liveRow,
      _peerdb_version: 2,
      id: reassignedHealthEventId,
    });

    const transferredOutClinicalRecordId = randomUUID();
    await insertProviderRow("clinical_record", { ...liveRow, id: transferredOutClinicalRecordId });
    await insertProviderRow("clinical_record", {
      ...liveRow,
      _peerdb_version: 2,
      id: transferredOutClinicalRecordId,
      provider_id: otherProviderId,
      user_id: otherUserId,
    });
    await insertProviderRow("clinical_record", { ...liveRow, id: randomUUID() });

    await expect(countActivePeerDbProviderRows(baseClient, userId, providerId)).resolves.toBe(6);
    await expect(
      countActivePeerDbProviderRows(baseClient, otherUserId, otherProviderId),
    ).resolves.toBe(1);
  });
});
