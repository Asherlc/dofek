import { afterEach, expect, it, vi } from "vitest";
import { createMigration } from "./0137_activity_group_type.ts";

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["matching workspace endpoints", "workspace", "127.0.0.1:15432", "127.0.0.1:18123", "db:5432"],
  ["a matching clone on IPv6 loopback", "workspace", "[::1]:15432", "localhost:18123", "db:5432"],
  [
    "missing workspace identity",
    "",
    "127.0.0.1:15432",
    "127.0.0.1:18123",
    "host.docker.internal:15432",
  ],
  [
    "another Postgres port",
    "workspace",
    "127.0.0.1:25432",
    "127.0.0.1:18123",
    "host.docker.internal:25432",
  ],
  [
    "another ClickHouse port",
    "workspace",
    "127.0.0.1:15432",
    "127.0.0.1:28123",
    "host.docker.internal:15432",
  ],
  [
    "an external Postgres host",
    "workspace",
    "db.example:15432",
    "127.0.0.1:18123",
    "db.example:15432",
  ],
  [
    "an external ClickHouse host",
    "workspace",
    "127.0.0.1:15432",
    "clickhouse.example:18123",
    "host.docker.internal:15432",
  ],
])(
  "uses the expected Postgres address for %s",
  async (_, project, postgres, clickhouse, expected) => {
    vi.stubEnv("COMPOSE_PROJECT_NAME", project);
    vi.stubEnv("POSTGRES_PORT", "15432");
    vi.stubEnv("CLICKHOUSE_HTTP_PORT", "18123");
    vi.stubEnv("CLICKHOUSE_URL", `http://${clickhouse}`);
    const command = vi.fn(async () => {});
    const { run } = createMigration();
    if (!run) throw new Error("Expected an executable activity group type migration");
    await run({ command }, `postgres://test:test@${postgres}/clone`);

    expect(command).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        query: expect.stringContaining(
          `ENGINE = PostgreSQL('${expected}', 'clone', 'v_activity_group'`,
        ),
      }),
    );
  },
);
