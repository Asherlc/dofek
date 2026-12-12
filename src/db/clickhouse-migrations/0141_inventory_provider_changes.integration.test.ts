import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { type ClickHouseClient, createClickHouseClientFromEnv } from "../clickhouse.ts";
import { createMigration } from "./0141_inventory_provider_changes.ts";

const zeroUserId = "00000000-0000-0000-0000-000000000000";

const changeKeySchema = z.array(
  z.object({
    provider_id: z.string(),
    user_id: z.string().uuid(),
  }),
);

const skippingIndexSchema = z.array(
  z.object({
    expr: z.string(),
    granularity: z.string(),
    name: z.string(),
    table_name: z.string(),
    type: z.string(),
  }),
);

const sources = ["food_entry", "health_event", "clinical_record"] as const;

describe("0141_inventory_provider_changes migration", () => {
  const suffix = randomUUID().replaceAll("-", "");
  const analyticsDatabase = `inventory_provider_changes_analytics_${suffix}`;
  const rawDatabase = `inventory_provider_changes_raw_${suffix}`;
  let client: ClickHouseClient;

  beforeAll(async () => {
    client = createClickHouseClientFromEnv();
    await client.command({ query: `CREATE DATABASE ${analyticsDatabase}` });
    await client.command({ query: `CREATE DATABASE ${rawDatabase}` });
  });

  afterAll(async () => {
    await client?.command({ query: `DROP DATABASE IF EXISTS ${analyticsDatabase}` });
    await client?.command({ query: `DROP DATABASE IF EXISTS ${rawDatabase}` });
  });

  it("repairs legacy zero deletes via operator SQL and routes prior owners for fresh changes", async () => {
    await client.command({
      query: `CREATE TABLE ${analyticsDatabase}.provider_change_state (
        user_id UUID,
        provider_id String,
        changed_at SimpleAggregateFunction(max, DateTime64(9, 'UTC'))
      ) ENGINE = AggregatingMergeTree
      ORDER BY (user_id, provider_id)`,
    });
    for (const tableName of sources) {
      await client.command({
        query: `CREATE TABLE ${rawDatabase}.${tableName} (
          id UUID,
          user_id UUID,
          provider_id String,
          _peerdb_synced_at DateTime64(9, 'UTC'),
          _peerdb_is_deleted Int8,
          _peerdb_version Int64
        ) ENGINE = ReplacingMergeTree(_peerdb_version)
        ORDER BY (user_id, provider_id, id)`,
      });
    }

    const insertRow = async (input: {
      id: string;
      isDeleted: number;
      providerId: string;
      tableName: (typeof sources)[number];
      userId: string;
      version: number;
    }) => {
      await client.command({
        query: `INSERT INTO ${rawDatabase}.${input.tableName} VALUES
          ({id:UUID}, {userId:UUID}, {providerId:String}, now64(9), {isDeleted:Int8}, {version:Int64})`,
        query_params: input,
      });
    };

    const applyMigration = async () => {
      for (const migrationStatement of createMigration().statements) {
        const statement = migrationStatement
          .replaceAll("analytics.", `${analyticsDatabase}.`)
          .replaceAll("postgres_fitness.", `${rawDatabase}.`);
        await client.command({ query: statement });
      }
    };

    const applyRepair = async () => {
      const repairSql = readFileSync(
        new URL("../../../scripts/repair-inventory-provider-changes.sql", import.meta.url),
        "utf8",
      );
      const statement = repairSql
        .replaceAll("analytics.", `${analyticsDatabase}.`)
        .replaceAll("postgres_fitness.", `${rawDatabase}.`);
      await client.command({ query: statement });
    };

    const readSkippingIndexes = async () => {
      const result = await client.query({
        query: `SELECT table AS table_name, name, expr, type, toString(granularity) AS granularity
          FROM system.data_skipping_indices
          WHERE database = {database:String}
            AND name = 'inventory_id_bloom'
          ORDER BY table_name`,
        query_params: { database: rawDatabase },
        format: "JSONEachRow",
      });
      return skippingIndexSchema.parse(await result.json());
    };

    const readKeys = async () => {
      const result = await client.query({
        query: `SELECT toString(user_id) AS user_id, provider_id
          FROM ${analyticsDatabase}.provider_change_state
          GROUP BY user_id, provider_id
          ORDER BY user_id, provider_id`,
        format: "JSONEachRow",
      });
      const rows = changeKeySchema.parse(await result.json());
      return rows.map((row) => `${row.user_id}:${row.provider_id}`).sort();
    };

    const rows = [
      { providerId: "legacy-provider", tableName: "food_entry" },
      { providerId: "health-provider", tableName: "health_event" },
      { providerId: "clinical-provider", tableName: "clinical_record" },
    ] as const;
    const cases = rows.map((row) => ({
      ...row,
      deleteId: randomUUID(),
      deletePriorUserId: randomUUID(),
      historicalId: randomUUID(),
      legacyUserId: randomUUID(),
      transferId: randomUUID(),
      transferPriorUserId: randomUUID(),
      transferReplacementUserId: randomUUID(),
    }));

    const unrelatedUserId = randomUUID();
    const unrelatedId = randomUUID();
    await insertRow({
      id: unrelatedId,
      isDeleted: 0,
      providerId: "unrelated-provider",
      tableName: "food_entry",
      userId: unrelatedUserId,
      version: 1,
    });

    for (const row of cases) {
      await insertRow({
        id: row.historicalId,
        isDeleted: 0,
        providerId: row.providerId,
        tableName: row.tableName,
        userId: row.legacyUserId,
        version: 1,
      });
      await insertRow({
        id: row.historicalId,
        isDeleted: 1,
        providerId: "",
        tableName: row.tableName,
        userId: zeroUserId,
        version: 2,
      });
    }

    await applyMigration();
    expect(await readSkippingIndexes()).toEqual([
      {
        expr: "id",
        granularity: "1",
        name: "inventory_id_bloom",
        table_name: "clinical_record",
        type: expect.stringContaining("bloom_filter"),
      },
      {
        expr: "id",
        granularity: "1",
        name: "inventory_id_bloom",
        table_name: "food_entry",
        type: expect.stringContaining("bloom_filter"),
      },
      {
        expr: "id",
        granularity: "1",
        name: "inventory_id_bloom",
        table_name: "health_event",
        type: expect.stringContaining("bloom_filter"),
      },
    ]);
    expect(await readKeys()).toEqual([]);

    await applyRepair();

    const historicalKeys = cases.map((row) => `${row.legacyUserId}:${row.providerId}`).sort();
    expect(await readKeys()).toEqual(historicalKeys);

    await applyMigration();
    await applyRepair();
    expect(await readKeys()).toEqual(historicalKeys);

    for (const row of cases) {
      await insertRow({
        id: row.transferId,
        isDeleted: 0,
        providerId: row.providerId,
        tableName: row.tableName,
        userId: row.transferPriorUserId,
        version: 1,
      });
      await insertRow({
        id: row.transferId,
        isDeleted: 0,
        providerId: row.providerId,
        tableName: row.tableName,
        userId: row.transferReplacementUserId,
        version: 2,
      });
      await insertRow({
        id: row.deleteId,
        isDeleted: 0,
        providerId: row.providerId,
        tableName: row.tableName,
        userId: row.deletePriorUserId,
        version: 1,
      });
      await insertRow({
        id: row.deleteId,
        isDeleted: 1,
        providerId: "",
        tableName: row.tableName,
        userId: zeroUserId,
        version: 2,
      });
    }

    const expectedKeys = cases
      .flatMap((row) => [
        `${row.legacyUserId}:${row.providerId}`,
        `${row.transferPriorUserId}:${row.providerId}`,
        `${row.deletePriorUserId}:${row.providerId}`,
      ])
      .sort();
    expect(await readKeys()).toEqual(expectedKeys);

    const replay = cases[0];
    if (!replay) throw new Error("Missing replay case");
    await insertRow({
      id: replay.transferId,
      isDeleted: 0,
      providerId: replay.providerId,
      tableName: replay.tableName,
      userId: replay.transferReplacementUserId,
      version: 3,
    });
    expect(await readKeys()).toEqual(expectedKeys);

    await insertRow({
      id: replay.deleteId,
      isDeleted: 0,
      providerId: replay.providerId,
      tableName: replay.tableName,
      userId: replay.deletePriorUserId,
      version: 1,
    });
    expect(await readKeys()).toEqual(expectedKeys);
    expect(await readKeys()).not.toContain(`${zeroUserId}:`);
    expect(await readKeys()).not.toContain(`${unrelatedUserId}:unrelated-provider`);

    const bulkDeleteId1 = randomUUID();
    const bulkDeleteId2 = randomUUID();
    const bulkDeletePriorUserId1 = randomUUID();
    const bulkDeletePriorUserId2 = randomUUID();
    await insertRow({
      id: bulkDeleteId1,
      isDeleted: 0,
      providerId: "bulk-provider",
      tableName: "food_entry",
      userId: bulkDeletePriorUserId1,
      version: 1,
    });
    await insertRow({
      id: bulkDeleteId2,
      isDeleted: 0,
      providerId: "bulk-provider-2",
      tableName: "food_entry",
      userId: bulkDeletePriorUserId2,
      version: 1,
    });
    await client.command({
      query: `INSERT INTO ${rawDatabase}.food_entry VALUES
        ({bulkDeleteId1:UUID}, {zeroUserId:UUID}, {emptyProvider:String}, now64(9), {deleted:Int8}, {version:Int64}),
        ({bulkDeleteId2:UUID}, {zeroUserId:UUID}, {emptyProvider:String}, now64(9), {deleted:Int8}, {version:Int64}),
        ({unrelatedId:UUID}, {unrelatedUserId:UUID}, {unrelatedProvider:String}, now64(9), {notDeleted:Int8}, {version:Int64})`,
      query_params: {
        bulkDeleteId1,
        bulkDeleteId2,
        deleted: 1,
        emptyProvider: "",
        notDeleted: 0,
        unrelatedId,
        unrelatedProvider: "unrelated-provider",
        unrelatedUserId,
        version: 2,
        zeroUserId,
      },
    });
    const bulkExpectedKeys = [
      ...expectedKeys,
      `${bulkDeletePriorUserId1}:bulk-provider`,
      `${bulkDeletePriorUserId2}:bulk-provider-2`,
    ].sort();
    expect(await readKeys()).toEqual(bulkExpectedKeys);
    expect(await readKeys()).not.toContain(`${zeroUserId}:`);
    expect(await readKeys()).not.toContain(`${unrelatedUserId}:unrelated-provider`);
  });
});
