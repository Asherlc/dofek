const loopbackHostnames = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function workspacePostgresAddress(postgresConnectionString: string): string | undefined {
  const { COMPOSE_PROJECT_NAME, POSTGRES_PORT, CLICKHOUSE_HTTP_PORT, CLICKHOUSE_URL } = process.env;
  if (!COMPOSE_PROJECT_NAME?.trim() || !POSTGRES_PORT || !CLICKHOUSE_HTTP_PORT || !CLICKHOUSE_URL) {
    return undefined;
  }
  const postgres = new URL(postgresConnectionString);
  const clickhouse = URL.parse(CLICKHOUSE_URL);
  if (
    clickhouse &&
    loopbackHostnames.has(postgres.hostname.toLowerCase()) &&
    loopbackHostnames.has(clickhouse.hostname.toLowerCase()) &&
    postgres.port === POSTGRES_PORT &&
    clickhouse.port === CLICKHOUSE_HTTP_PORT
  ) {
    // Both URLs belong to the workspace. Reach Postgres over the Compose network.
    return "db:5432";
  }
  return undefined;
}
