import { parsePostgresConnectionForClickHouse } from "../clickhouse.ts";
import { buildActivityOriginReadModelRefreshStatements } from "../clickhouse-read-models.ts";
import { clickHouseStringLiteral } from "./sql.ts";
import { runClickHouseMigrationStatement } from "./statement-runner.ts";
import type { ClickHouseMigration } from "./types.ts";
import { workspacePostgresAddress } from "./workspace-postgres-address.ts";

export function createMigration(): ClickHouseMigration {
  const statements = buildActivityOriginReadModelRefreshStatements(true, true);
  return {
    id: "0137_activity_group_type",
    statements,
    run: async (client, postgresConnectionString) => {
      const { hostAndPort, database, user, password } =
        parsePostgresConnectionForClickHouse(postgresConnectionString);
      const address = workspacePostgresAddress(postgresConnectionString) ?? hostAndPort;
      const postgres = [address, database, "v_activity_group", user, password, "fitness"]
        .map(clickHouseStringLiteral)
        .join(", ");
      await runClickHouseMigrationStatement(
        client,
        `CREATE TABLE IF NOT EXISTS postgres_fitness.activity_group_type (
  id UUID,
  user_id UUID,
  canonical_type String,
  modality Nullable(String)
) ENGINE = PostgreSQL(${postgres})`,
      );
      for (const statement of statements) {
        await runClickHouseMigrationStatement(client, statement);
      }
    },
  };
}
