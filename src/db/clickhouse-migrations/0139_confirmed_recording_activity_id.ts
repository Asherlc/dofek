import { z } from "zod";
import { parsePostgresConnectionForClickHouse } from "../clickhouse.ts";
import { clickHouseStringLiteral } from "./sql.ts";
import { runClickHouseMigrationStatement } from "./statement-runner.ts";
import type { ClickHouseMigration } from "./types.ts";
import { workspacePostgresAddress } from "./workspace-postgres-address.ts";

const marker = "0139_confirmed_recording_activity_id";

const tableCommentRowsSchema = z.array(z.object({ comment: z.string() }));

export function createMigration(): ClickHouseMigration {
  return {
    id: marker,
    statements: [],
    run: async (client, postgresConnectionString) => {
      if (!client.query) {
        throw new Error("ClickHouse migrations require a query-capable client");
      }

      // Retry guard: if the live table already carries this migration's
      // marker, the exchange completed in a prior attempt. A crash between
      // the exchange and the cleanup drop can leave the retired definition
      // staged under the _next name; drop any leftover so a retry converges.
      const liveResult = await client.query({
        query: `SELECT comment FROM system.tables
WHERE database = 'postgres_fitness' AND name = 'activity_group_type'`,
        format: "JSONEachRow",
      });
      const liveRows = tableCommentRowsSchema.parse(await liveResult.json());
      if (liveRows[0]?.comment === marker) {
        await runClickHouseMigrationStatement(
          client,
          "DROP TABLE IF EXISTS postgres_fitness.activity_group_type_next",
        );
        return;
      }

      const { hostAndPort, database, user, password } =
        parsePostgresConnectionForClickHouse(postgresConnectionString);
      const address = workspacePostgresAddress(postgresConnectionString) ?? hostAndPort;
      const postgres = [address, database, "v_activity_group", user, password, "fitness"]
        .map(clickHouseStringLiteral)
        .join(", ");

      // Drop any leftover staging table from a previous failed attempt and
      // create the replacement with the new column and migration marker.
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
  confirmed_recording_activity_id Nullable(UUID)
) ENGINE = PostgreSQL(${postgres})
COMMENT '${marker}'`,
      );

      // Verify the staged table shape and that a bounded read succeeds before
      // exchanging. A failure here leaves the live table untouched.
      const verification = await client.query({
        query:
          "SELECT id, confirmed_recording_activity_id FROM postgres_fitness.activity_group_type_next LIMIT 1",
        format: "JSONEachRow",
      });
      await verification.json();

      // Atomically swap the live and staged definitions.
      await runClickHouseMigrationStatement(
        client,
        `EXCHANGE TABLES postgres_fitness.activity_group_type
AND postgres_fitness.activity_group_type_next`,
      );

      // The staged name now holds the retired old definition. Drop it; the
      // migration is complete and retry-safe via the marker on the live table.
      await runClickHouseMigrationStatement(
        client,
        "DROP TABLE IF EXISTS postgres_fitness.activity_group_type_next",
      );
    },
  };
}
