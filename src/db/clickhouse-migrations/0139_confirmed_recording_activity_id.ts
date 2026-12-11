import { Client } from "pg";
import { z } from "zod";
import { captureException } from "../../lib/error-reporting.ts";
import { logger } from "../../logger.ts";
import { parsePostgresConnectionForClickHouse } from "../clickhouse.ts";
import { MIGRATION_LOCK_KEY } from "../migrate.ts";
import { clickHouseStringLiteral } from "./sql.ts";
import { runClickHouseMigrationStatement } from "./statement-runner.ts";
import type { ClickHouseMigration } from "./types.ts";
import { workspacePostgresAddress } from "./workspace-postgres-address.ts";

const marker = "0139_confirmed_recording_activity_id";

const tableCommentRowsSchema = z.array(z.object({ comment: z.string() }));
const liveSampleRowsSchema = z.array(z.object({ id: z.guid(), user_id: z.guid() }));
const stagedRowsSchema = z.array(
  z.object({
    id: z.guid(),
    user_id: z.guid(),
    canonical_type: z.string(),
    modality: z.string().nullable(),
    confirmed_recording_activity_id: z.guid().nullable(),
    manual_merge_canonical_type: z.string().nullable(),
  }),
);

export function createMigration(): ClickHouseMigration {
  return {
    id: marker,
    statements: [],
    run: async (client, postgresConnectionString) => {
      if (!client.query) {
        throw new Error("ClickHouse migrations require a query-capable client");
      }

      // The ClickHouse runner runs after the Postgres lock is released, so
      // hold the same key on this dedicated session until the exchange ends.
      const lockClient = new Client({ connectionString: postgresConnectionString });
      try {
        await lockClient.connect();
        await lockClient.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);

        const liveResult = await client.query({
          query: `SELECT comment FROM system.tables
WHERE database = 'postgres_fitness' AND name = 'activity_group_type'`,
          format: "JSONEachRow",
        });
        const liveRows = tableCommentRowsSchema.parse(await liveResult.json());
        if (liveRows[0]?.comment === marker) {
          return;
        }

        const { hostAndPort, database, user, password } =
          parsePostgresConnectionForClickHouse(postgresConnectionString);
        const address = workspacePostgresAddress(postgresConnectionString) ?? hostAndPort;
        const postgres = [address, database, "v_activity_group", user, password, "fitness"]
          .map(clickHouseStringLiteral)
          .join(", ");

        await runClickHouseMigrationStatement(
          client,
          "DROP TABLE IF EXISTS postgres_fitness.activity_group_type_next",
        );
        await runClickHouseMigrationStatement(
          client,
          `CREATE TABLE postgres_fitness.activity_group_type_next (
  id UUID,
  user_id UUID,
  canonical_type String,
  modality Nullable(String),
  confirmed_recording_activity_id Nullable(UUID),
  manual_merge_canonical_type Nullable(String)
) ENGINE = PostgreSQL(${postgres})
COMMENT '${marker}'`,
        );

        const liveSampleResult = await client.query({
          query: "SELECT id, user_id FROM postgres_fitness.activity_group_type LIMIT 1",
          format: "JSONEachRow",
        });
        const liveSample = liveSampleRowsSchema.parse(await liveSampleResult.json())[0];
        const stagedResult = await client.query({
          query: liveSample
            ? `SELECT id, user_id, canonical_type, modality, confirmed_recording_activity_id, manual_merge_canonical_type FROM postgres_fitness.activity_group_type_next WHERE id = ${clickHouseStringLiteral(liveSample.id)} AND user_id = ${clickHouseStringLiteral(liveSample.user_id)} LIMIT 1`
            : "SELECT id, user_id, canonical_type, modality, confirmed_recording_activity_id, manual_merge_canonical_type FROM postgres_fitness.activity_group_type_next LIMIT 1",
          format: "JSONEachRow",
        });
        const stagedRows = stagedRowsSchema.parse(await stagedResult.json());
        if (liveSample) {
          const staged = stagedRows[0];
          if (!staged || staged.id !== liveSample.id || staged.user_id !== liveSample.user_id) {
            throw new Error(
              "0139 staged activity_group_type preflight did not return the bounded live owner/group sample",
            );
          }
        }

        await runClickHouseMigrationStatement(
          client,
          `EXCHANGE TABLES postgres_fitness.activity_group_type
AND postgres_fitness.activity_group_type_next`,
        );
      } finally {
        await lockClient.end().catch((error: unknown) => {
          logger.warn("0139 migration lock client shutdown failed: %s", error);
          captureException(error, { tags: { migration: marker } });
        });
      }
    },
  };
}
