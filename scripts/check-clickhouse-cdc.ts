import { pathToFileURL } from "node:url";
import * as Sentry from "@sentry/node";
import { Client, DatabaseError } from "pg";
import { createClickHouseClientFromEnv } from "../src/db/clickhouse.ts";
import {
  assertClickHouseCdcHealth,
  type CdcHealthInactiveSlotSummary,
  checkClickHouseCdcHealth,
} from "../src/db/clickhouse-cdc-health.ts";
import { captureException } from "../src/lib/error-reporting.ts";
import { sentryDataCollection } from "../src/lib/sentry-options.ts";

function requireEnvironmentVariable(environmentVariableName: string): string {
  const value = process.env[environmentVariableName];
  if (!value) {
    throw new Error(`${environmentVariableName} is required`);
  }

  return value;
}

function isLocalhost(host: string): boolean {
  const normalizedHost = host.toLowerCase();
  return (
    normalizedHost === "localhost" ||
    normalizedHost === "127.0.0.1" ||
    normalizedHost === "::1" ||
    normalizedHost === "[::1]"
  );
}

function resolvePeerDbPassword(databaseUrl: string): string {
  if (!isLocalhost(new URL(databaseUrl).hostname)) {
    return requireEnvironmentVariable("PEERDB_SQL_PASSWORD");
  }
  const dedicatedPassword = process.env.PEERDB_CDC_PASSWORD?.trim();
  if (dedicatedPassword) {
    return dedicatedPassword;
  }

  return requireEnvironmentVariable("POSTGRES_PASSWORD");
}

function resolvePeerDbHost(databaseUrl: string): string {
  const peerDbHostOverride = process.env.PEERDB_CDC_HOST;
  if (peerDbHostOverride !== undefined) {
    const trimmedOverride = peerDbHostOverride.trim();
    if (!trimmedOverride) {
      throw new Error("PEERDB_CDC_HOST must be a non-empty host");
    }
    return trimmedOverride;
  }

  const sourceHost = new URL(databaseUrl).hostname;
  return isLocalhost(sourceHost) ? "127.0.0.1" : "peerdb";
}

function resolvePeerDbPort(): number {
  const rawPort = process.env.PEERDB_CDC_PORT ?? "9900";
  if (!/^\d+$/.test(rawPort)) {
    throw new Error("PEERDB_CDC_PORT must be a valid TCP port");
  }
  const port = Number.parseInt(rawPort, 10);
  if (port <= 0 || port > 65_535) {
    throw new Error("PEERDB_CDC_PORT must be a valid TCP port");
  }
  return port;
}

function buildPeerDbUrl(databaseUrl: string): string {
  const peerDbUrl = new URL("postgres://peerdb@peerdb/peerdb");
  peerDbUrl.hostname = resolvePeerDbHost(databaseUrl);
  peerDbUrl.port = String(resolvePeerDbPort());
  peerDbUrl.password = resolvePeerDbPassword(databaseUrl);
  return peerDbUrl.toString();
}

function isStrictSqlStateCode(code: unknown): code is string {
  return typeof code === "string" && /^[A-Z0-9]{5}$/.test(code);
}

class PostgresHealthFailure extends Error {
  readonly tags: {
    phase: "connect" | "query";
    source: "cdc-health";
    sqlstate_class: string;
    target: "postgres" | "peerdb";
  };

  constructor(target: "postgres" | "peerdb", phase: "connect" | "query", error: unknown) {
    super("Postgres CDC health failure");
    const sqlstateClass =
      error instanceof DatabaseError && isStrictSqlStateCode(error.code)
        ? error.code.slice(0, 2)
        : "unknown";
    this.tags = {
      phase,
      source: "cdc-health",
      sqlstate_class: sqlstateClass,
      target,
    };
  }
}

async function runPostgresStep<T>(
  target: "postgres" | "peerdb",
  phase: "connect" | "query",
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error: unknown) {
    throw new PostgresHealthFailure(target, phase, error);
  }
}

async function connectHealthClient(client: Client, target: "postgres" | "peerdb") {
  await runPostgresStep(target, "connect", () => client.connect());
  return {
    query: (text: string) => runPostgresStep(target, "query", () => client.query(text)),
  };
}

export async function main(): Promise<void> {
  const sentryDsn = process.env.SENTRY_DSN || process.env.SENTRY_DSN_unencrypted;
  if (sentryDsn) {
    Sentry.init({
      dsn: sentryDsn,
      enableOpenTelemetrySetup: false,
      dataCollection: sentryDataCollection,
    });
  }

  let postgresClient: Client | null = null;
  let peerDbClient: Client | null = null;
  let clickHouseClient: ReturnType<typeof createClickHouseClientFromEnv> | null = null;
  let inactiveSlotSummary: CdcHealthInactiveSlotSummary | null = null;

  let exitCode = 0;
  try {
    const databaseUrl = requireEnvironmentVariable("DATABASE_URL");
    postgresClient = new Client({
      connectionString: databaseUrl,
    });
    peerDbClient = new Client({
      connectionString: buildPeerDbUrl(databaseUrl),
    });
    clickHouseClient = createClickHouseClientFromEnv();

    const postgresHealthClient = await connectHealthClient(postgresClient, "postgres");
    const peerDbHealthClient = await connectHealthClient(peerDbClient, "peerdb");
    const report = await checkClickHouseCdcHealth({
      postgresClient: postgresHealthClient,
      peerDbClient: peerDbHealthClient,
      clickHouseClient,
    });
    inactiveSlotSummary = report.inactiveSlotSummary;
    Sentry.setContext(
      "clickhouse_cdc_health",
      inactiveSlotSummary ?? {
        evidence: report.evidence,
        issues: report.issues,
        mirrorCount: report.mirrorCount,
        peerDbMirrorCount: report.peerDbMirrorCount,
        slotCount: report.slotCount,
      },
    );

    if (inactiveSlotSummary === null) {
      for (const issue of report.issues) {
        const prefix = issue.severity === "failure" ? "failure" : "warning";
        console.error(`[clickhouse-cdc-health] ${prefix}: ${issue.message}`);
      }
    }

    assertClickHouseCdcHealth(report);
    const mirrorLabel = report.mirrorCount === 1 ? "mirror" : "mirrors";
    console.log(
      `[clickhouse-cdc-health] ok: checked ${report.slotCount} slots and ${report.mirrorCount} ${mirrorLabel}`,
    );
  } catch (error: unknown) {
    exitCode = 1;
    if (inactiveSlotSummary !== null) {
      const safeError = new Error("Inactive Postgres replication slots detected");
      captureException(safeError);
      console.error(`[clickhouse-cdc-health] ${safeError.message}`);
    } else if (error instanceof PostgresHealthFailure) {
      captureException(error, { tags: error.tags });
      console.error(
        `[clickhouse-cdc-health] ${error.message}: source=${error.tags.source} target=${error.tags.target} phase=${error.tags.phase} sqlstate_class=${error.tags.sqlstate_class}`,
      );
    } else {
      captureException(error);
      console.error(`[clickhouse-cdc-health] ${error}`);
    }
  } finally {
    await Sentry.close(2_000);
    await Promise.all([postgresClient?.end(), peerDbClient?.end(), clickHouseClient?.close?.()]);
  }

  process.exit(exitCode);
}

const isDirectExecution =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  void main();
}
