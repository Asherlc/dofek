import * as Sentry from "@sentry/node";
import { Client, DatabaseError } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClickHouseClientFromEnv } from "../src/db/clickhouse.ts";
import {
  assertClickHouseCdcHealth,
  checkClickHouseCdcHealth,
} from "../src/db/clickhouse-cdc-health.ts";
import { main } from "./check-clickhouse-cdc.ts";

let failure: { index: number; phase: "connect" | "query"; error: Error } | undefined;

const pgClientInstances = vi.hoisted<MockPgClient[]>(() => []);

class MockPgClient {
  readonly connectionString: string;
  connect = vi.fn().mockResolvedValue(undefined);
  end = vi.fn().mockResolvedValue(undefined);
  query = vi.fn().mockResolvedValue({ rows: [] });

  constructor(options: { connectionString: string }) {
    this.connectionString = options.connectionString;
    if (failure && pgClientInstances.length === failure.index)
      this[failure.phase].mockRejectedValueOnce(failure.error);
    pgClientInstances.push(this);
  }
}

vi.mock("pg", async () => {
  const actual = await vi.importActual<typeof import("pg")>("pg");
  return {
    ...actual,
    Client: vi.fn(function vitestConstructor(options: { connectionString: string }) {
      return new MockPgClient(options);
    }),
  };
});

vi.mock("../src/db/clickhouse.ts", () => ({
  createClickHouseClientFromEnv: vi.fn(),
}));

vi.mock("../src/db/clickhouse-cdc-health.ts", () => ({
  assertClickHouseCdcHealth: vi.fn(),
  checkClickHouseCdcHealth: vi.fn(),
}));

vi.mock("@sentry/node", () => ({
  captureException: vi.fn(),
  close: vi.fn().mockResolvedValue(undefined),
  init: vi.fn(),
  setContext: vi.fn(),
}));

const mockedCreateClickHouseClientFromEnv = vi.mocked(createClickHouseClientFromEnv);
const mockedCheckClickHouseCdcHealth = vi.mocked(checkClickHouseCdcHealth);
const mockedAssertClickHouseCdcHealth = vi.mocked(assertClickHouseCdcHealth);
const mockedSentryCaptureException = vi.mocked(Sentry.captureException);
const mockedSentryClose = vi.mocked(Sentry.close);
const mockedSentryInit = vi.mocked(Sentry.init);
const mockedSentrySetContext = vi.mocked(Sentry.setContext);

const trackedEnvVars = [
  "CLICKHOUSE_URL",
  "DATABASE_URL",
  "PEERDB_CDC_HOST",
  "PEERDB_CDC_PASSWORD",
  "PEERDB_CDC_PORT",
  "PEERDB_SQL_PASSWORD",
  "POSTGRES_PASSWORD",
  "SENTRY_DSN",
  "SENTRY_DSN_unencrypted",
] as const;

describe("check-clickhouse-cdc", () => {
  const processExitSentinel = new Error("process.exit called");
  let clickHouseClient: ReturnType<typeof createClickHouseClientFromEnv>;

  const originalValues: Record<(typeof trackedEnvVars)[number], string | undefined> = {
    CLICKHOUSE_URL: undefined,
    DATABASE_URL: undefined,
    PEERDB_CDC_HOST: undefined,
    PEERDB_CDC_PASSWORD: undefined,
    PEERDB_CDC_PORT: undefined,
    PEERDB_SQL_PASSWORD: undefined,
    POSTGRES_PASSWORD: undefined,
    SENTRY_DSN: undefined,
    SENTRY_DSN_unencrypted: undefined,
  };

  beforeEach(() => {
    for (const envName of trackedEnvVars) {
      originalValues[envName] = process.env[envName];
      delete process.env[envName];
    }
    pgClientInstances.length = 0;
    failure = undefined;
    vi.clearAllMocks();
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw processExitSentinel;
    });
    clickHouseClient = {
      close: vi.fn().mockResolvedValue(undefined),
      command: vi.fn().mockResolvedValue(undefined),
      exec: vi.fn().mockResolvedValue(undefined),
      query: vi.fn().mockResolvedValue({ json: vi.fn().mockResolvedValue([]) }),
    };
    mockedCreateClickHouseClientFromEnv.mockReturnValue(clickHouseClient);
    mockedAssertClickHouseCdcHealth.mockReset();
    mockedCheckClickHouseCdcHealth.mockResolvedValue({
      evidence: {
        peerDbMirrors: [
          {
            name: "dofek_fitness_raw_analytics",
            status: "1",
            updatedAt: "2026-06-17 22:09:34.510293",
            workflowId: "dofek_fitness_raw_analytics-peerflow",
          },
        ],
        replicationSlots: [],
      },
      inactiveSlotSummary: null,
      issues: [],
      mirrorCount: 1,
      peerDbMirrorCount: 1,
      slotCount: 0,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const envName of trackedEnvVars) {
      const originalValue = originalValues[envName];
      if (originalValue === undefined) {
        delete process.env[envName];
      } else {
        process.env[envName] = originalValue;
      }
    }
  });

  it("passes PeerDB catalog state into the health check and records evidence on failure", async () => {
    process.env.CLICKHOUSE_URL = "http://default:clickhouse-password@clickhouse:8123";
    process.env.DATABASE_URL = "postgres://health:postgres-password@db:5432/health";
    process.env.PEERDB_SQL_PASSWORD = "peerdb-password";
    process.env.PEERDB_CDC_PASSWORD = "ignored-dedicated-password";
    process.env.POSTGRES_PASSWORD = "ignored-postgres-password";
    process.env.PEERDB_CDC_HOST = "peerdb";
    process.env.PEERDB_CDC_PORT = "9900";
    process.env.SENTRY_DSN = "dsn";
    const healthError = new Error("ClickHouse CDC health check failed");
    mockedAssertClickHouseCdcHealth.mockImplementation(() => {
      throw healthError;
    });

    await expect(main()).rejects.toBe(processExitSentinel);

    expect(Client).toHaveBeenCalledTimes(2);
    expect(pgClientInstances.map((client) => client.connectionString)).toEqual([
      "postgres://health:postgres-password@db:5432/health",
      "postgres://peerdb:peerdb-password@peerdb:9900/peerdb",
    ]);
    expect(mockedCheckClickHouseCdcHealth).toHaveBeenCalledWith({
      clickHouseClient: expect.any(Object),
      peerDbClient: expect.objectContaining({ query: expect.any(Function) }),
      postgresClient: expect.objectContaining({ query: expect.any(Function) }),
    });
    expect(mockedSentrySetContext).toHaveBeenCalledWith("clickhouse_cdc_health", {
      evidence: {
        peerDbMirrors: [
          {
            name: "dofek_fitness_raw_analytics",
            status: "1",
            updatedAt: "2026-06-17 22:09:34.510293",
            workflowId: "dofek_fitness_raw_analytics-peerflow",
          },
        ],
        replicationSlots: [],
      },
      issues: [],
      mirrorCount: 1,
      peerDbMirrorCount: 1,
      slotCount: 0,
    });
    expect(mockedSentryCaptureException).toHaveBeenCalledWith(healthError);
    expect(mockedSentryInit).toHaveBeenCalledWith({
      dsn: "dsn",
      enableOpenTelemetrySetup: false,
      dataCollection: expect.any(Object),
    });
    expect(mockedSentryClose).toHaveBeenCalledWith(2_000);
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it("uses dedicated PeerDB credentials and routes IPv6 localhost DATABASE_URL to 127.0.0.1", async () => {
    process.env.CLICKHOUSE_URL = "http://default:clickhouse-password@clickhouse:8123";
    process.env.DATABASE_URL = "postgres://health:postgres-password@[::1]:5432/health";
    process.env.PEERDB_CDC_PASSWORD = "peerdb-dedicated-password";
    process.env.PEERDB_SQL_PASSWORD = "peerdb-password";
    process.env.POSTGRES_PASSWORD = "postgres-password";
    process.env.PEERDB_CDC_PORT = "9900";

    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await expect(main()).rejects.toBe(processExitSentinel);

    expect(pgClientInstances.map((client) => client.connectionString)).toEqual([
      "postgres://health:postgres-password@[::1]:5432/health",
      "postgres://peerdb:peerdb-dedicated-password@127.0.0.1:9900/peerdb",
    ]);
    expect(process.exit).toHaveBeenCalledWith(0);
    expect(consoleLog).toHaveBeenCalledWith(
      "[clickhouse-cdc-health] ok: checked 0 slots and 1 mirror",
    );
  });

  it("uses POSTGRES_PASSWORD for localhost when the dedicated password is blank even if PEERDB_SQL_PASSWORD is present", async () => {
    process.env.CLICKHOUSE_URL = "http://default:clickhouse-password@clickhouse:8123";
    process.env.DATABASE_URL = "postgres://health:postgres-password@[::1]:5432/health";
    process.env.PEERDB_CDC_PASSWORD = "  ";
    process.env.PEERDB_SQL_PASSWORD = "peerdb-password";
    process.env.POSTGRES_PASSWORD = "local-postgres-password";
    process.env.PEERDB_CDC_PORT = "9900";

    await expect(main()).rejects.toBe(processExitSentinel);

    expect(pgClientInstances.map((client) => client.connectionString)).toEqual([
      "postgres://health:postgres-password@[::1]:5432/health",
      "postgres://peerdb:local-postgres-password@127.0.0.1:9900/peerdb",
    ]);
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  it("requires POSTGRES_PASSWORD for localhost even if PEERDB_SQL_PASSWORD is present", async () => {
    process.env.CLICKHOUSE_URL = "http://default:clickhouse-password@clickhouse:8123";
    process.env.DATABASE_URL = "postgres://health:postgres-password@localhost:5432/health";
    process.env.PEERDB_SQL_PASSWORD = "peerdb-password";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(main()).rejects.toBe(processExitSentinel);

    expect(pgClientInstances.map((client) => client.connectionString)).toEqual([
      "postgres://health:postgres-password@localhost:5432/health",
    ]);
    expect(mockedSentryCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "POSTGRES_PASSWORD is required" }),
    );
    expect(consoleError).toHaveBeenCalledWith(
      "[clickhouse-cdc-health] Error: POSTGRES_PASSWORD is required",
    );
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it("sends only numeric inactivity context to Sentry for inactive-slot failures", async () => {
    process.env.CLICKHOUSE_URL = "http://default:clickhouse-password@clickhouse:8123";
    process.env.DATABASE_URL = "postgres://health:postgres-password@db:5432/health";
    process.env.PEERDB_SQL_PASSWORD = "peerdb-password";
    mockedCheckClickHouseCdcHealth.mockResolvedValue({
      evidence: {
        peerDbMirrors: [
          {
            name: "private marker",
            status: "secret status",
            updatedAt: "secret timestamp",
            workflowId: "secret workflow",
          },
        ],
        replicationSlots: [],
      },
      inactiveSlotSummary: {
        count: 1,
        failureCount: 1,
        minInactiveSeconds: 12,
        maxInactiveSeconds: 12,
        sourceUptimeSeconds: 900,
        catalogUptimeSeconds: 800,
        sourceWalStatsResetSeconds: 700,
      },
      issues: [{ severity: "failure", message: "replication slot private marker inactive secret" }],
      mirrorCount: 1,
      peerDbMirrorCount: 1,
      slotCount: 1,
    });
    mockedAssertClickHouseCdcHealth.mockImplementation(() => {
      throw new Error("private marker secret exception text");
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(main()).rejects.toBe(processExitSentinel);

    expect(mockedSentrySetContext).toHaveBeenCalledWith("clickhouse_cdc_health", {
      count: 1,
      failureCount: 1,
      minInactiveSeconds: 12,
      maxInactiveSeconds: 12,
      sourceUptimeSeconds: 900,
      catalogUptimeSeconds: 800,
      sourceWalStatsResetSeconds: 700,
    });
    expect(mockedSentryCaptureException).toHaveBeenCalledWith(
      new Error("Inactive Postgres replication slots detected"),
    );
    expect(JSON.stringify(mockedSentryCaptureException.mock.calls)).not.toContain("private marker");
    expect(JSON.stringify(mockedSentryCaptureException.mock.calls)).not.toContain("secret");
    expect(consoleError).toHaveBeenCalledWith(
      "[clickhouse-cdc-health] Inactive Postgres replication slots detected",
    );
    expect(consoleError.mock.calls.flat().join(" ")).not.toContain("private marker");
  });

  it.each([
    ["connect", 0, "postgres", "28", "28P01"],
    ["connect", 1, "peerdb", "28", "28P01"],
    ["connect", 0, "postgres", "unknown", undefined],
    ["connect", 1, "peerdb", "unknown", undefined],
    ["query", 0, "postgres", "28", "28P01"],
    ["query", 1, "peerdb", "28", "28P01"],
    ["query", 0, "postgres", "unknown", undefined],
    ["query", 1, "peerdb", "unknown", "28bad"],
  ] as const)(
    "sanitizes Postgres failures from the %s boundary for case $#",
    async (phase, rejectClientIndex, expectedTarget, expectedSqlstateClass, code) => {
      process.env.CLICKHOUSE_URL = "http://default:clickhouse-password@clickhouse:8123";
      process.env.DATABASE_URL = "postgres://health:postgres-password@db:5432/health";
      process.env.PEERDB_SQL_PASSWORD = "peerdb-password";
      process.env.PEERDB_CDC_PASSWORD = "ignored-dedicated-password";
      process.env.POSTGRES_PASSWORD = "ignored-postgres-password";
      process.env.PEERDB_CDC_HOST = "peerdb";
      process.env.PEERDB_CDC_PORT = "9900";

      failure = {
        index: rejectClientIndex,
        phase,
        error: Object.assign(new DatabaseError("synthetic private marker", 0, "error"), {
          code,
          detail: "catalog lookup failed",
        }),
      };
      if (phase === "query") {
        const actualHealth = await vi.importActual<
          typeof import("../src/db/clickhouse-cdc-health.ts")
        >("../src/db/clickhouse-cdc-health.ts");
        mockedCheckClickHouseCdcHealth.mockImplementation(actualHealth.checkClickHouseCdcHealth);
      }

      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

      await expect(main()).rejects.toBe(processExitSentinel);

      expect(process.exit).toHaveBeenCalledWith(1);
      expect(mockedSentryCaptureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Postgres CDC health failure" }),
        {
          tags: {
            phase,
            source: "cdc-health",
            sqlstate_class: expectedSqlstateClass,
            target: expectedTarget,
          },
        },
      );
      expect(consoleError).toHaveBeenCalledWith(
        `[clickhouse-cdc-health] Postgres CDC health failure: source=cdc-health target=${expectedTarget} phase=${phase} sqlstate_class=${expectedSqlstateClass}`,
      );
      expect(mockedSentryClose).toHaveBeenCalledWith(2_000);
      for (const client of pgClientInstances) expect(client.end).toHaveBeenCalledOnce();
      expect(clickHouseClient.close).toHaveBeenCalledOnce();
      expect(mockedSentryCaptureException).toHaveBeenCalledOnce();
      expect(mockedSentryCaptureException.mock.calls[0]?.[0]).not.toHaveProperty("cause");
      expect(JSON.stringify(mockedSentryCaptureException.mock.calls[0]?.[0])).not.toContain(
        "synthetic private marker",
      );
      expect(JSON.stringify(mockedSentryCaptureException.mock.calls[0]?.[0])).not.toContain(
        "catalog lookup failed",
      );
      expect(consoleError.mock.calls.flat().join(" ")).not.toContain("synthetic private marker");
      expect(consoleError.mock.calls.flat().join(" ")).not.toContain("catalog lookup failed");
      expect(consoleError.mock.calls.flat().join(" ")).not.toContain("28P01");
    },
  );
});
