import { parsePostgresConnectionForClickHouse } from "../clickhouse.ts";
import { buildActivityOriginReadModelRefreshStatements } from "../clickhouse-read-models.ts";
import { clickHouseStringLiteral } from "./sql.ts";
import { runClickHouseMigrationStatement } from "./statement-runner.ts";
import type { ClickHouseMigration } from "./types.ts";

const loopbackHostnames = new Set(["localhost", "127.0.0.1", "[::1]"]);

function workspacePostgresAddress(postgresConnectionString: string): string | undefined {
  const { COMPOSE_PROJECT_NAME, POSTGRES_PORT, CLICKHOUSE_HTTP_PORT, CLICKHOUSE_URL } = process.env;
  if (!COMPOSE_PROJECT_NAME?.trim() || !POSTGRES_PORT || !CLICKHOUSE_HTTP_PORT || !CLICKHOUSE_URL) {
    return undefined;
  }
  const postgres = new URL(postgresConnectionString);
  const clickhouse = URL.parse(CLICKHOUSE_URL);
  if (
    clickhouse &&
    loopbackHostnames.has(postgres.hostname) &&
    loopbackHostnames.has(clickhouse.hostname) &&
    postgres.port === POSTGRES_PORT &&
    clickhouse.port === CLICKHOUSE_HTTP_PORT
  ) {
    // Both URLs belong to the workspace. Reach Postgres over the Compose network.
    return "db:5432";
  }
  return undefined;
}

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
