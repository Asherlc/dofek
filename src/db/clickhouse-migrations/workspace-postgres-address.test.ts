import { afterEach, describe, expect, it, vi } from "vitest";
import { workspacePostgresAddress } from "./workspace-postgres-address.ts";

const validEnv = {
  COMPOSE_PROJECT_NAME: "dofek-workspace",
  POSTGRES_PORT: "55432",
  CLICKHOUSE_HTTP_PORT: "18123",
  CLICKHOUSE_URL: "http://localhost:18123",
} as const;

type WorkspaceEnvOverrides = Partial<Record<keyof typeof validEnv, string | undefined>>;

function stubWorkspaceEnv(overrides: WorkspaceEnvOverrides = {}) {
  const env = { ...validEnv, ...overrides };
  vi.stubEnv("COMPOSE_PROJECT_NAME", env.COMPOSE_PROJECT_NAME);
  vi.stubEnv("POSTGRES_PORT", env.POSTGRES_PORT);
  vi.stubEnv("CLICKHOUSE_HTTP_PORT", env.CLICKHOUSE_HTTP_PORT);
  vi.stubEnv("CLICKHOUSE_URL", env.CLICKHOUSE_URL);
}

const validPostgresUrl = "postgresql://user:pass@localhost:55432/fitness";

describe("workspacePostgresAddress", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("recognizes uppercase loopback hostnames from the workspace URLs", () => {
    stubWorkspaceEnv({ CLICKHOUSE_URL: "http://LOCALHOST:18123" });
    expect(workspacePostgresAddress("postgresql://user:pass@LOCALHOST:55432/fitness")).toBe(
      "db:5432",
    );
  });

  it.each([
    ["localhost", "localhost"],
    ["127.0.0.1", "127.0.0.1"],
    ["[::1]", "[::1]"],
  ])("recognizes loopback hosts %s / %s", (postgresHost, clickhouseHost) => {
    stubWorkspaceEnv({ CLICKHOUSE_URL: `http://${clickhouseHost}:18123` });
    expect(workspacePostgresAddress(`postgresql://user:pass@${postgresHost}:55432/fitness`)).toBe(
      "db:5432",
    );
  });

  it.each([
    { name: "the project is missing", env: { COMPOSE_PROJECT_NAME: undefined } },
    { name: "the project is blank", env: { COMPOSE_PROJECT_NAME: "   " } },
    { name: "POSTGRES_PORT is missing", env: { POSTGRES_PORT: undefined } },
    {
      name: "POSTGRES_PORT is empty",
      env: { POSTGRES_PORT: "" },
      postgres: "postgresql://user:pass@localhost/fitness",
    },
    {
      name: "CLICKHOUSE_HTTP_PORT is missing",
      env: { CLICKHOUSE_HTTP_PORT: undefined },
    },
    {
      name: "CLICKHOUSE_HTTP_PORT is empty",
      env: { CLICKHOUSE_HTTP_PORT: "", CLICKHOUSE_URL: "http://localhost" },
    },
    { name: "CLICKHOUSE_URL is missing", env: { CLICKHOUSE_URL: undefined } },
    { name: "the ClickHouse URL is malformed", env: { CLICKHOUSE_URL: "not-a-url" } },
    {
      name: "Postgres host is remote",
      postgres: "postgresql://user:pass@db.example.com:55432/fitness",
    },
    {
      name: "ClickHouse host is remote",
      env: { CLICKHOUSE_URL: "http://clickhouse.example.com:18123" },
    },
    {
      name: "Postgres port mismatches",
      postgres: "postgresql://user:pass@localhost:55433/fitness",
    },
    {
      name: "ClickHouse port mismatches",
      env: { CLICKHOUSE_URL: "http://localhost:18124" },
    },
  ] satisfies Array<{ name: string; env?: WorkspaceEnvOverrides; postgres?: string }>)(
    "returns undefined when $name",
    ({ env, postgres }) => {
      stubWorkspaceEnv(env);
      expect(workspacePostgresAddress(postgres ?? validPostgresUrl)).toBeUndefined();
    },
  );

  it("throws for an invalid Postgres URL in a configured workspace", () => {
    stubWorkspaceEnv();
    expect(() => workspacePostgresAddress("not-a-url")).toThrow(TypeError);
  });
});
