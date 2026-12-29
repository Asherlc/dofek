import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  type ClickHouseClient,
  type ClickHouseCommandClient,
  createClickHouseClientFromEnv,
} from "../clickhouse.ts";
import { createMigration } from "./0138_activity_sensor_replay_at.ts";

it("skips absent activity targets and adds a nullable replay timestamp without rewriting legacy rows", async () => {
  const database = `activity_sensor_replay_${randomUUID().replaceAll("-", "")}`;
  const client = createClickHouseClientFromEnv();
  const scope = (query: string) =>
    query
      .replaceAll("analytics.", `${database}.`)
      .replace("database = 'analytics'", `database = '${database}'`);
  const scopedClient: ClickHouseCommandClient = {
    command: (options) => client.command({ ...options, query: scope(options.query) }),
    query: <TRow extends object>(options: Parameters<ClickHouseClient["query"]>[0]) =>
      client.query<TRow>({ ...options, query: scope(options.query) }),
  };
  const { run } = createMigration();
  if (!run) throw new Error("Expected a guarded ClickHouse migration");

  try {
    await client.command({ query: `CREATE DATABASE ${database}` });
    await run(scopedClient, "postgres://test");
    await client.command({
      query: `CREATE TABLE ${database}.deduped_activities (refreshed_at DateTime64(9, 'UTC'))
        ENGINE = MergeTree ORDER BY tuple()`,
    });
    await client.command({
      query: `INSERT INTO ${database}.deduped_activities VALUES ('2026-09-07 12:00:00.123456789')`,
    });
    await run(scopedClient, "postgres://test");
    await run(scopedClient, "postgres://test");

    const result = await client.query({
      query: `SELECT toTypeName(sensor_replay_at) AS replay_type, sensor_replay_at,
        toString(coalesce(sensor_replay_at, refreshed_at)) AS effective_timestamp
        FROM ${database}.deduped_activities`,
      format: "JSONEachRow",
    });
    expect(await result.json()).toEqual([
      {
        replay_type: "Nullable(DateTime64(9, 'UTC'))",
        sensor_replay_at: null,
        effective_timestamp: "2026-09-07 12:00:00.123456789",
      },
    ]);
  } finally {
    await client.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
    await client.close?.();
  }
});
