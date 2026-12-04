import { randomUUID } from "node:crypto";
import type { Database } from "dofek/db";
import { sql } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createClickHouseClientFromEnv } from "../../../../src/db/clickhouse.ts";
import { buildClickHouseBootstrapStatementsForNativeMetricStream } from "../../../../src/db/clickhouse-metric-stream-bootstrap.ts";
import { bindProviderSourceAccount } from "../../../../src/db/provider-data-deletion.ts";
import { activity, runningRaceResult } from "../../../../src/db/schema/activity.ts";
import { userProfile } from "../../../../src/db/schema/reference.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { deleteProviderAuthorization, ensureProvider } from "../../../../src/db/tokens.ts";
import { createIntegrationMswFixture } from "../../../../src/test/early-msw-lifecycle.ts";
import { executeWithSchema } from "../lib/typed-sql.ts";
import type { BodyClickHouseStore } from "./body-clickhouse.ts";
import {
  type MetricStreamSeedRow,
  seedMetricStreamRows,
} from "./metric-stream-integration-test-helpers.ts";
import { ProviderDetailRepository } from "./provider-detail-repository.ts";

const archiveKeys = new Set<string>();
const archiveNetwork = createIntegrationMswFixture(
  http.get("http://provider-archives.test/original-fits", ({ request }) => {
    const prefix = new URL(request.url).searchParams.get("prefix") ?? "";
    const key = [...archiveKeys].find((candidate) => candidate.startsWith(prefix));
    return HttpResponse.xml(
      `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${key ? `<Contents><Key>${key}</Key></Contents>` : ""}<IsTruncated>false</IsTruncated></ListBucketResult>`,
    );
  }),
);

beforeAll(() => {
  vi.stubEnv("R2_ACCESS_KEY_ID", "integration-key");
  vi.stubEnv("R2_SECRET_ACCESS_KEY", "integration-secret");
  vi.stubEnv("R2_ENDPOINT", "http://provider-archives.test");
  vi.stubEnv("IMPORT_R2_BUCKET", "original-fits");
  archiveNetwork.activate({ onUnhandledFrame: "bypass" });
});
afterEach(() => {
  archiveKeys.clear();
  archiveNetwork.resetHandlers();
});
afterAll(() => {
  archiveNetwork.deactivate();
  vi.unstubAllEnvs();
});

// metricStream reads only touch ClickHouse; the repository still requires a
// Postgres Database to construct, but it is never queried by these tests.
const noopDb: Pick<Database, "execute" | "transaction"> = {
  execute: vi.fn(async () => []),
  transaction: vi.fn(),
};

const testUserId = "00000000-0000-0000-0000-0000000000b2";

const client = createClickHouseClientFromEnv();

// The repository only needs a ClickHouse query runner (BodyClickHouseStore shape).
const clickHouse: BodyClickHouseStore = {
  async query(schema, query, params) {
    if (!client.query) throw new Error("ClickHouse client must support query");
    const result = await client.query({ query, query_params: params, format: "JSONEachRow" });
    const rows = await result.json();
    return rows.map((row) => schema.parse(row));
  },
};

const noRetainedMetricStream: BodyClickHouseStore = {
  async query(schema) {
    return [schema.parse({ has_data: 0 })];
  },
};

async function seed(rows: MetricStreamSeedRow[]): Promise<void> {
  await seedMetricStreamRows(client, testUserId, rows);
}

const rowSchema = z.object({
  id: z.string(),
  recorded_at: z.string(),
  provider_id: z.string(),
  channel: z.string(),
  scalar: z.number().nullable(),
});

const countSchema = z.object({ count: z.coerce.number() });

describe("ProviderDetailRepository metric stream (integration)", () => {
  const supersededId = "11111111-1111-4111-8111-111111111111";
  const tiedVersionTombstonedId = "33333333-3333-4333-8333-333333333333";

  beforeAll(async () => {
    for (const statement of buildClickHouseBootstrapStatementsForNativeMetricStream("")) {
      await client.command({ query: statement });
    }
    await client.command({
      query: `ALTER TABLE ingest.metric_stream
        DELETE WHERE user_id = {userId:UUID}
        SETTINGS mutations_sync = 1`,
      query_params: { userId: testUserId },
    });
    await seed([
      {
        id: randomUUID(),
        recorded_at: "2026-04-12 10:00:00.000",
        provider_id: "withings",
        channel: "heart_rate",
        scalar: 60,
        is_deleted: 0,
        version: 0,
      },
      {
        id: randomUUID(),
        recorded_at: "2026-04-12 10:05:00.000",
        provider_id: "withings",
        channel: "body_weight",
        scalar: 80,
        is_deleted: 0,
        version: 0,
      },
      // version dedup: v1 (90) supersedes v0 (50)
      {
        id: supersededId,
        recorded_at: "2026-04-12 10:10:00.000",
        provider_id: "withings",
        channel: "body_weight",
        scalar: 50,
        is_deleted: 0,
        version: 0,
      },
      {
        id: supersededId,
        recorded_at: "2026-04-12 10:10:00.000",
        provider_id: "withings",
        channel: "body_weight",
        scalar: 90,
        is_deleted: 0,
        version: 1,
      },
      // excluded: deleted + other provider
      {
        id: randomUUID(),
        recorded_at: "2026-04-12 10:15:00.000",
        provider_id: "withings",
        channel: "heart_rate",
        scalar: 70,
        is_deleted: 1,
        version: 1,
      },
      {
        id: randomUUID(),
        recorded_at: "2026-04-12 10:20:00.000",
        provider_id: "fitbit",
        channel: "heart_rate",
        scalar: 65,
        is_deleted: 0,
        version: 0,
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        recorded_at: "2026-04-12 10:25:00.000",
        provider_id: "tombstoned-provider",
        channel: "heart_rate",
        scalar: 65,
        is_deleted: 0,
        version: 0,
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        recorded_at: "2026-04-12 10:25:00.000",
        provider_id: "tombstoned-provider",
        channel: "heart_rate",
        scalar: 65,
        is_deleted: 1,
        version: 1,
      },
      {
        id: tiedVersionTombstonedId,
        recorded_at: "2026-04-12 10:30:00.000",
        provider_id: "tied-version-tombstoned-provider",
        channel: "heart_rate",
        scalar: 65,
        is_deleted: 0,
        ingested_at: "2026-04-12 10:31:00.000",
        version: 1,
      },
      {
        id: tiedVersionTombstonedId,
        recorded_at: "2026-04-12 10:30:00.000",
        provider_id: "tied-version-tombstoned-provider",
        channel: "heart_rate",
        scalar: 65,
        is_deleted: 1,
        ingested_at: "2026-04-12 10:32:00.000",
        version: 1,
      },
    ]);
  }, 120_000);

  afterAll(async () => {
    await client.command({
      query: `ALTER TABLE ingest.metric_stream
        DELETE WHERE user_id = {userId:UUID}
        SETTINGS mutations_sync = 1`,
      query_params: { userId: testUserId },
    });
    await client.close?.();
  });

  it("returns a provider's metric-stream rows, version-deduped, newest first", async () => {
    const repo = new ProviderDetailRepository(noopDb, testUserId, clickHouse);

    const rows = (await repo.getRecords("withings", "metricStream", 50, 0)).map((row) =>
      rowSchema.parse(row),
    );

    // withings only, deleted excluded, superseded version dedup -> 90 (not 50), newest first
    expect(rows).toEqual([
      {
        id: supersededId,
        recorded_at: "2026-04-12T10:10:00.000000Z",
        provider_id: "withings",
        channel: "body_weight",
        scalar: 90,
      },
      {
        id: expect.any(String),
        recorded_at: "2026-04-12T10:05:00.000000Z",
        provider_id: "withings",
        channel: "body_weight",
        scalar: 80,
      },
      {
        id: expect.any(String),
        recorded_at: "2026-04-12T10:00:00.000000Z",
        provider_id: "withings",
        channel: "heart_rate",
        scalar: 60,
      },
    ]);
    expect(rows.some((row) => row.provider_id === "fitbit")).toBe(false);
  });

  it("returns a single record by id", async () => {
    const repo = new ProviderDetailRepository(noopDb, testUserId, clickHouse);
    const detail = await repo.getRecordDetail("withings", "metricStream", supersededId);
    expect(detail).toMatchObject({ id: supersededId, scalar: 90, channel: "body_weight" });
  });

  it("excludes older provider samples from limited record lists, details and filter options", async () => {
    const recentId = randomUUID();
    await seed([
      {
        id: recentId,
        recorded_at: "2026-04-13 00:00:00.000",
        provider_id: "withings",
        channel: "body_weight",
        scalar: 82,
        is_deleted: 0,
        version: 0,
      },
    ]);
    const repo = new ProviderDetailRepository(noopDb, testUserId, clickHouse, {
      timezone: "UTC",
      accessWindow: {
        kind: "limited",
        paid: false,
        reason: "free_recent_week",
        startDate: "2026-04-13",
        endDateExclusive: "2026-04-20",
      },
    });

    try {
      await expect(repo.getRecords("withings", "metricStream", 50, 0)).resolves.toMatchObject([
        { id: recentId, channel: "body_weight", scalar: 82 },
      ]);
      await expect(
        repo.getRecordDetail("withings", "metricStream", recentId),
      ).resolves.toMatchObject({
        id: recentId,
        channel: "body_weight",
        scalar: 82,
      });
      await expect(
        repo.getRecordDetail("withings", "metricStream", supersededId),
      ).resolves.toBeNull();
      await expect(repo.getRecordFilterOptions("withings", "metricStream")).resolves.toMatchObject({
        channel: [{ value: "body_weight" }],
      });
    } finally {
      await client.command({
        query: `ALTER TABLE ingest.metric_stream
          DELETE WHERE user_id = {userId:UUID} AND id = {recentId:UUID}
          SETTINGS mutations_sync = 1`,
        query_params: { userId: testUserId, recentId },
      });
    }
  });

  it("uses only active deduplicated metric-stream rows as retained ownership evidence", async () => {
    const repository = new ProviderDetailRepository(noopDb, testUserId, clickHouse);

    await expect(repository.canDeleteProviderData("withings")).resolves.toBe(true);
    await expect(repository.canDeleteProviderData("tombstoned-provider")).resolves.toBe(false);
    await expect(
      repository.canDeleteProviderData("tied-version-tombstoned-provider"),
    ).resolves.toBe(false);
    await expect(repository.canDeleteProviderData("fitbit")).resolves.toBe(true);
  });
});

describe("ProviderDetailRepository provider data deletion (integration)", () => {
  const userId = "00000000-0000-4000-8000-0000000000b3";
  const secondUserId = "00000000-0000-4000-8000-0000000000b4";
  const providerId = "provider-delete-integration";
  const retainedProviderId = "provider-disconnect-retained-integration";
  let testContext: TestContext;

  beforeAll(async () => {
    testContext = await setupTestDatabase();
    await testContext.db.execute(
      sql`INSERT INTO fitness.user_profile (id, name)
          VALUES
            (${userId}, 'Provider Delete Integration User'),
            (${secondUserId}, 'Second Provider Delete Integration User')
          ON CONFLICT (id) DO NOTHING`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.provider (id, name, user_id)
          VALUES
            (${providerId}, 'Provider Delete Integration', ${userId}),
            (${retainedProviderId}, 'Provider Disconnect Retained Integration', ${userId})`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.provider_connection (user_id, provider_id)
          VALUES
            (${userId}, ${providerId}),
            (${secondUserId}, ${providerId}),
            (${userId}, ${retainedProviderId})`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.oauth_token (provider_id, user_id, access_token, expires_at)
          VALUES
            (${providerId}, ${userId}, 'encrypted-test-token', now() + interval '1 hour'),
            (${providerId}, ${secondUserId}, 'encrypted-second-token', now() + interval '1 hour'),
            (${retainedProviderId}, ${userId}, 'encrypted-retained-token', now() + interval '1 hour')`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.activity
            (provider_id, user_id, external_id, canonical_type, provider_type, started_at)
          VALUES
            (${providerId}, ${userId}, 'activity-1', 'running', 'running', now()),
            (${providerId}, ${secondUserId}, 'activity-2', 'cycling', 'cycling', now()),
            (${retainedProviderId}, ${userId}, 'retained-activity', 'running', 'running', now())`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.daily_metrics (provider_id, user_id, date)
          VALUES (${providerId}, ${userId}, '2026-07-17')`,
    );
    await testContext.db.execute(
      sql`INSERT INTO fitness.clinical_record (
            user_id, provider_id, external_id, clinical_type, display_name,
            source_name, fhir_version, fhir, downloaded_at
          ) VALUES
            (
              ${userId}, ${providerId}, 'selected-provider-clinical-record',
              'condition', 'Selected provider condition', 'Integration fixture', 'R4',
              '{"resourceType":"Condition","id":"selected-provider-clinical-record"}'::jsonb,
              now()
            ),
            (
              ${userId}, ${retainedProviderId}, 'retained-provider-clinical-record',
              'condition', 'Retained provider condition', 'Integration fixture', 'R4',
              '{"resourceType":"Condition","id":"retained-provider-clinical-record"}'::jsonb,
              now()
            ),
            (
              ${secondUserId}, ${providerId}, 'second-user-clinical-record',
              'condition', 'Second user condition', 'Integration fixture', 'R4',
              '{"resourceType":"Condition","id":"second-user-clinical-record"}'::jsonb,
              now()
            )`,
    );
  }, 120_000);

  afterAll(async () => {
    await testContext?.cleanup();
  });

  it("deletes disconnected Runalyze race results only for the requesting owner", async () => {
    const runalyze = "runalyze";
    await testContext.db.execute(
      sql`INSERT INTO fitness.provider (id, name) VALUES (${runalyze}, 'Runalyze')`,
    );
    await testContext.db.insert(runningRaceResult).values(
      [userId, secondUserId].map((ownerId) => ({
        userId: ownerId,
        providerId: runalyze,
        sourceActivityId: "42",
        sourceSport: "Running",
        sourceDateTime: "2026-04-01T09:00:00+02:00",
        distanceMeters: 5000,
        finishSeconds: 1500,
      })),
    );
    const repository = new ProviderDetailRepository(testContext.db, userId);
    await expect(repository.canDeleteProviderData(runalyze)).resolves.toBe(true);
    await repository.requestProviderDataDeletion(runalyze);
    expect(await testContext.db.select().from(runningRaceResult)).toMatchObject([
      { userId: secondUserId, providerId: runalyze, sourceActivityId: "42" },
    ]);
  });

  it("deletes one user's records while preserving both users' connections and tokens", async () => {
    const repository = new ProviderDetailRepository(testContext.db, userId);

    const request = await repository.requestProviderDataDeletion(providerId);

    expect(request).toMatchObject({
      generation: 1,
      providerId,
      userId,
    });

    const countSchema = z.object({ count: z.coerce.number() });
    const [activityCount] = await executeWithSchema(
      testContext.db,
      countSchema,
      sql`SELECT count(*) AS count FROM fitness.activity
          WHERE provider_id = ${providerId} AND user_id = ${userId}`,
    );
    const [dailyMetricsCount] = await executeWithSchema(
      testContext.db,
      countSchema,
      sql`SELECT count(*) AS count FROM fitness.daily_metrics
          WHERE provider_id = ${providerId} AND user_id = ${userId}`,
    );
    const [tokenCount] = await executeWithSchema(
      testContext.db,
      countSchema,
      sql`SELECT count(*) AS count FROM fitness.oauth_token
          WHERE provider_id = ${providerId} AND user_id = ${userId}`,
    );
    const [secondUserActivityCount] = await executeWithSchema(
      testContext.db,
      countSchema,
      sql`SELECT count(*) AS count FROM fitness.activity
          WHERE provider_id = ${providerId} AND user_id = ${secondUserId}`,
    );
    const [connectionCount] = await executeWithSchema(
      testContext.db,
      countSchema,
      sql`SELECT count(*) AS count FROM fitness.provider_connection
          WHERE provider_id = ${providerId}`,
    );
    const [allTokenCount] = await executeWithSchema(
      testContext.db,
      countSchema,
      sql`SELECT count(*) AS count FROM fitness.oauth_token
          WHERE provider_id = ${providerId}`,
    );
    const [selectedClinicalRecordCount] = await executeWithSchema(
      testContext.db,
      countSchema,
      sql`SELECT count(*) AS count FROM fitness.clinical_record
          WHERE provider_id = ${providerId} AND user_id = ${userId}`,
    );
    const [retainedProviderClinicalRecordCount] = await executeWithSchema(
      testContext.db,
      countSchema,
      sql`SELECT count(*) AS count FROM fitness.clinical_record
          WHERE provider_id = ${retainedProviderId} AND user_id = ${userId}`,
    );
    const [secondUserClinicalRecordCount] = await executeWithSchema(
      testContext.db,
      countSchema,
      sql`SELECT count(*) AS count FROM fitness.clinical_record
          WHERE provider_id = ${providerId} AND user_id = ${secondUserId}`,
    );

    expect(activityCount?.count).toBe(0);
    expect(dailyMetricsCount?.count).toBe(0);
    expect(tokenCount?.count).toBe(1);
    expect(secondUserActivityCount?.count).toBe(1);
    expect(connectionCount?.count).toBe(2);
    expect(allTokenCount?.count).toBe(2);
    expect(selectedClinicalRecordCount?.count).toBe(0);
    expect(retainedProviderClinicalRecordCount?.count).toBe(1);
    expect(secondUserClinicalRecordCount?.count).toBe(1);
  });

  it("keeps deletion available when only a retained source-account binding remains", async () => {
    await bindProviderSourceAccount(testContext.db, userId, "intervals.icu", "i123");
    const repository = new ProviderDetailRepository(testContext.db, userId, noRetainedMetricStream);

    await expect(repository.canDeleteProviderData("intervals.icu")).resolves.toBe(true);
  });

  it("authorizes canonical deletion from retained rows after disconnect and emits its outbox event", async () => {
    await deleteProviderAuthorization(testContext.db, retainedProviderId, userId);
    const repository = new ProviderDetailRepository(testContext.db, userId, noRetainedMetricStream);

    await expect(repository.canDeleteProviderData(retainedProviderId)).resolves.toBe(true);
    const request = await repository.requestProviderDataDeletion(retainedProviderId);

    const [connectionCount] = await executeWithSchema(
      testContext.db,
      countSchema,
      sql`SELECT count(*) AS count
          FROM fitness.provider_connection
          WHERE user_id = ${userId} AND provider_id = ${retainedProviderId}`,
    );
    const [activityCount] = await executeWithSchema(
      testContext.db,
      countSchema,
      sql`SELECT count(*) AS count
          FROM fitness.activity
          WHERE user_id = ${userId} AND provider_id = ${retainedProviderId}`,
    );
    const [outboxCount] = await executeWithSchema(
      testContext.db,
      countSchema,
      sql`SELECT count(*) AS count
          FROM fitness.provider_data_deletion_outbox
          WHERE event_id = ${request.eventId}
            AND user_id = ${userId}
            AND provider_id = ${retainedProviderId}`,
    );

    expect(connectionCount?.count).toBe(0);
    expect(activityCount?.count).toBe(0);
    expect(outboxCount?.count).toBe(1);
  });

  it("does not authorize another user from someone else's retained records", async () => {
    const repository = new ProviderDetailRepository(
      testContext.db,
      secondUserId,
      noRetainedMetricStream,
    );

    await expect(repository.canDeleteProviderData(retainedProviderId)).resolves.toBe(false);
  });

  it("authorizes an owned FIT archive without a connection or canonical records and emits its outbox event", async () => {
    const archiveProviderId = "wahoo";
    archiveKeys.add(`provider-artifacts/${userId}/${archiveProviderId}/${"a".repeat(64)}.fit`);
    const repository = new ProviderDetailRepository(testContext.db, userId, noRetainedMetricStream);

    await expect(repository.canDeleteProviderData(archiveProviderId)).resolves.toBe(true);
    const request = await repository.requestProviderDataDeletion(archiveProviderId);
    const [outbox] = await executeWithSchema(
      testContext.db,
      z.object({ user_id: z.string(), provider_id: z.string(), generation: z.coerce.number() }),
      sql`SELECT user_id, provider_id, generation FROM fitness.provider_data_deletion_outbox
          WHERE event_id = ${request.eventId}::uuid`,
    );
    expect(outbox).toEqual({ user_id: userId, provider_id: archiveProviderId, generation: 1 });
  });

  it.each([
    [secondUserId, "wahoo"],
    [userId, "garmin"],
  ])("does not authorize %s/%s from a foreign FIT archive", async (ownerId, sourceId) => {
    archiveKeys.add(`provider-artifacts/${userId}/wahoo/${"a".repeat(64)}.fit`);
    const repository = new ProviderDetailRepository(
      testContext.db,
      ownerId,
      noRetainedMetricStream,
    );

    await expect(repository.canDeleteProviderData(sourceId)).resolves.toBe(false);
  });

  it("propagates archive access failures after canonical ownership checks find no records", async () => {
    archiveNetwork.use(
      http.get("http://provider-archives.test/original-fits", () =>
        HttpResponse.xml(
          "<Error><Code>AccessDenied</Code><Message>Archive access denied</Message></Error>",
          { status: 403 },
        ),
      ),
    );
    const repository = new ProviderDetailRepository(testContext.db, userId, noRetainedMetricStream);

    await expect(repository.canDeleteProviderData("wahoo")).rejects.toThrow(
      "Archive access denied",
    );
  });

  it("fails with the missing-table error before writing another outbox event", async () => {
    await testContext.db.execute(
      sql`ALTER TABLE fitness.daily_metrics RENAME TO daily_metrics_unavailable`,
    );
    try {
      const repository = new ProviderDetailRepository(testContext.db, userId);

      await expect(repository.requestProviderDataDeletion(providerId)).rejects.toMatchObject({
        cause: { code: "42P01" },
      });

      const [outboxCount] = await executeWithSchema(
        testContext.db,
        z.object({ count: z.coerce.number() }),
        sql`SELECT count(*) AS count
            FROM fitness.provider_data_deletion_outbox
            WHERE provider_id = ${providerId} AND user_id = ${userId}`,
      );
      expect(outboxCount?.count).toBe(1);
    } finally {
      await testContext.db.execute(
        sql`ALTER TABLE fitness.daily_metrics_unavailable RENAME TO daily_metrics`,
      );
    }
  });
});

/** Whether another connection waits on the account advisory lock specifically. */
async function hasAdvisoryLockWaiter(db: TestContext["db"]): Promise<boolean> {
  const rows = await executeWithSchema(
    db,
    z.object({ waiting: z.number().int() }),
    sql`SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
  );
  return (rows[0]?.waiting ?? 0) > 0;
}

/** Resolves true once another connection waits on the advisory lock, or false if work settles first. */
async function waitForLockWaiterOrSettlement(
  db: TestContext["db"],
  settled: () => boolean,
): Promise<boolean> {
  return vi.waitFor(
    async () => {
      if (await hasAdvisoryLockWaiter(db)) return true;
      if (settled()) return false;
      throw new Error("The deletion neither waited on the account lock nor settled yet.");
    },
    { timeout: 5_000, interval: 10 },
  );
}

describe("provider deletion racing a motion receipt (two connections)", () => {
  let context: TestContext;

  beforeAll(async () => {
    context = await setupTestDatabase();
  }, 120_000);

  afterAll(async () => {
    await context?.cleanup();
  });

  it("waits for the account lock held by an in-flight receipt, then removes that receipt", async () => {
    const userId = randomUUID();
    const providerId = "deletion-race-device-provider";
    const activityProviderId = "deletion-race-activity-provider";
    await ensureProvider(context.db, providerId, "Deletion race device");
    await ensureProvider(context.db, activityProviderId, "Deletion race activity");
    await context.db.insert(userProfile).values({ id: userId, name: "Deletion race user" });
    // Owned by a different provider, so the provider-table DELETE loops touch no rows.
    const [owned] = await context.db
      .insert(activity)
      .values({
        providerId: activityProviderId,
        userId,
        externalId: randomUUID(),
        canonicalType: "cycling",
        providerType: "cycling",
        startedAt: new Date("2026-09-10T12:00:00Z"),
        endedAt: new Date("2026-09-10T13:00:00Z"),
      })
      .returning({ id: activity.id });
    if (!owned) throw new Error("Expected activity fixture");

    const writer = new Client({ connectionString: context.connectionString });
    await writer.connect();
    try {
      await writer.query("BEGIN");
      // The motion write fence: the account advisory lock, then the receipt for provider P.
      await writer.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [userId]);
      await writer.query(
        `INSERT INTO fitness.activity_motion_delivery
           (user_id, activity_id, provider_id, device_id, sample_id, recorded_at,
            operation_revision, generation, device_type, device_name)
         VALUES ($1, $2, $3, 'wrist', $4, '2026-09-10T12:10:00Z', 5, 0, 'whoop', 'Left strap')`,
        [userId, owned.id, providerId, randomUUID()],
      );

      let settled = false;
      const deletion = new ProviderDetailRepository(context.db, userId)
        .requestProviderDataDeletion(providerId)
        .finally(() => {
          settled = true;
        });
      const deletionWaitedForLock = await waitForLockWaiterOrSettlement(context.db, () => settled);
      await writer.query("COMMIT");
      await deletion;
      expect(deletionWaitedForLock).toBe(true);
    } finally {
      await writer.end();
    }

    const remaining = await executeWithSchema(
      context.db,
      z.object({ count: z.number().int() }),
      sql`SELECT count(*)::int AS count FROM fitness.activity_motion_delivery
          WHERE user_id = ${userId} AND provider_id = ${providerId}`,
    );
    expect(remaining[0]?.count).toBe(0);
  });
});
