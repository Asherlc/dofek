import { z } from "zod";
import { peerDbMirrorContracts } from "./peerdb/mirror-contracts.ts";

export interface PostgresQueryClient {
  query(queryText: string): Promise<unknown>;
}

export interface CdcHealthClickHouseClient {
  query(options: { query: string; format: "JSONEachRow" }): Promise<{ json(): Promise<unknown> }>;
}

export interface CdcHealthIssue {
  kind?: "normalization_stall";
  severity: "warning" | "failure";
  message: string;
}

export type CdcHealthInactiveSlotSummary = {
  count: number;
  failureCount: number;
  minInactiveSeconds: number | null;
  maxInactiveSeconds: number | null;
  sourceUptimeSeconds: number | null;
  catalogUptimeSeconds: number | null;
  sourceWalStatsResetSeconds: number | null;
};

export interface CdcHealthReport {
  issues: CdcHealthIssue[];
  slotCount: number;
  mirrorCount: number;
  peerDbMirrorCount: number | null;
  evidence: CdcHealthEvidence;
  inactiveSlotSummary: CdcHealthInactiveSlotSummary | null;
}

export interface CdcHealthThresholds {
  retainedWalWarningBytes: number;
  retainedWalFailureBytes: number;
}

interface MirrorFreshnessCheck {
  tableName: string;
  maxAgeMilliseconds: number;
}

interface CheckClickHouseCdcHealthOptions {
  postgresClient: PostgresQueryClient;
  peerDbClient?: PostgresQueryClient;
  clickHouseClient: CdcHealthClickHouseClient;
  now?: Date;
  thresholds?: Partial<CdcHealthThresholds>;
  mirrorFreshnessChecks?: readonly MirrorFreshnessCheck[];
}

const expectedPeerDbMirrorNames = peerDbMirrorContracts.map(({ name }) => name);
export const EXPECTED_PEERDB_REPLICATION_SLOT_NAMES = expectedPeerDbMirrorNames.map(
  (name) => `peerflow_slot_${name}`,
);

const defaultThresholds: CdcHealthThresholds = {
  retainedWalWarningBytes: 16 * 1024 * 1024 * 1024,
  retainedWalFailureBytes: 32 * 1024 * 1024 * 1024,
};

const defaultMirrorFreshnessChecks: readonly MirrorFreshnessCheck[] = [
  { tableName: "sleep_session", maxAgeMilliseconds: 36 * 60 * 60 * 1000 },
];

const numericStringSchema = z.string().regex(/^\d+$/);
const nullableIntegerLikeSchema = z.union([
  z.number().int().nonnegative(),
  numericStringSchema,
  z.null(),
]);
const integerLikeSchema = z.union([z.number().int().nonnegative(), numericStringSchema]);
const nullableStringLikeSchema = z.union([z.string(), z.number(), z.date(), z.null()]);

const postgresReplicationSlotRowsSchema = z.object({
  rows: z.array(
    z.object({
      active: z.boolean(),
      inactive_since_seconds: nullableIntegerLikeSchema,
      restart_lsn: z.string().nullable(),
      retained_wal_bytes: nullableIntegerLikeSchema,
      source_uptime_seconds: nullableIntegerLikeSchema,
      source_wal_stats_reset_seconds: nullableIntegerLikeSchema,
      slot_name: z.enum(EXPECTED_PEERDB_REPLICATION_SLOT_NAMES),
      wal_status: z.string().nullable(),
    }),
  ),
});

const peerDbMirrorRowsSchema = z.object({
  rows: z.array(
    z.object({
      name: z.enum(expectedPeerDbMirrorNames),
      catalog_uptime_seconds: nullableIntegerLikeSchema,
      status: nullableStringLikeSchema,
      updated_at: nullableStringLikeSchema,
      workflow_id: z.string().nullable(),
    }),
  ),
});

const clickHouseFreshnessRowsSchema = z.array(
  z.object({
    latest_peerdb_synced_at: z.string().nullable(),
    row_count: integerLikeSchema,
    table_name: z.string(),
  }),
);

export interface CdcHealthReplicationSlotEvidence {
  active: boolean;
  retainedWalBytes: string | null;
  slotName: string;
  walStatus: string | null;
}

export interface CdcHealthPeerDbMirrorEvidence {
  name: string;
  status: string | null;
  updatedAt: string | null;
  workflowId: string | null;
}

export interface CdcHealthEvidence {
  peerDbMirrors: CdcHealthPeerDbMirrorEvidence[];
  replicationSlots: CdcHealthReplicationSlotEvidence[];
}

function buildPeerDbNormalizationQuery(): string {
  return `
    WITH batch_progress AS (
      SELECT
        flow_name,
        max(batch_id) FILTER (WHERE sync_time IS NOT NULL) AS latest_synced_batch_id,
        max(batch_id) FILTER (WHERE end_time IS NOT NULL) AS latest_normalized_batch_id,
        min(batch_id) FILTER (WHERE sync_time IS NOT NULL AND end_time IS NULL) AS oldest_pending_batch_id
      FROM peerdb_stats.cdc_batches
      WHERE flow_name IN (${expectedPeerDbMirrorNames.map((name) => `'${name}'`).join(", ")})
      GROUP BY flow_name
    )
    SELECT
      progress.flow_name,
      progress.latest_synced_batch_id,
      progress.latest_normalized_batch_id,
      progress.oldest_pending_batch_id,
      string_agg(DISTINCT aggregate_counts.destination_table_name, ',')
        AS pending_destination_tables
    FROM batch_progress AS progress
    LEFT JOIN peerdb_stats.cdc_table_aggregate_counts AS aggregate_counts
      ON aggregate_counts.flow_name = progress.flow_name
      AND aggregate_counts.latest_batch_id >= progress.oldest_pending_batch_id
      AND aggregate_counts.latest_batch_id <= progress.latest_synced_batch_id
    GROUP BY
      progress.flow_name,
      progress.latest_synced_batch_id,
      progress.latest_normalized_batch_id,
      progress.oldest_pending_batch_id
    ORDER BY progress.flow_name
  `;
}

function parsePeerDbNormalizationRows(result: unknown) {
  return z
    .object({
      rows: z.array(
        z.object({
          flow_name: z.enum(expectedPeerDbMirrorNames),
          latest_normalized_batch_id: nullableIntegerLikeSchema,
          latest_synced_batch_id: nullableIntegerLikeSchema,
          oldest_pending_batch_id: nullableIntegerLikeSchema,
          pending_destination_tables: z
            .union([z.string(), z.null()])
            .transform((value) => (value === null ? [] : value.split(",")))
            .pipe(z.array(z.string().regex(/^[a-z][a-z0-9_]*$/))),
        }),
      ),
    })
    .parse(result).rows;
}

function integerLikeToNumber(value: z.infer<typeof integerLikeSchema>): number {
  return typeof value === "number" ? value : Number.parseInt(value, 10);
}

function nullableIntegerLikeToNumber(
  value: z.infer<typeof nullableIntegerLikeSchema>,
): number | null {
  if (value === null) {
    return null;
  }
  return integerLikeToNumber(value);
}

function nullableStringLikeToString(
  value: z.infer<typeof nullableStringLikeSchema>,
): string | null {
  if (value === null) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

function parseClickHouseDateTime(value: string): Date | null {
  const match = value.match(
    /^(?<date>\d{4}-\d{2}-\d{2}) (?<time>\d{2}:\d{2}:\d{2})(?:\.(?<fraction>\d+))?$/,
  );
  if (!match?.groups) {
    return null;
  }

  const fraction = match.groups.fraction ?? "";
  const milliseconds = fraction.padEnd(3, "0").slice(0, 3);
  const parsedDate = new Date(`${match.groups.date}T${match.groups.time}.${milliseconds}Z`);
  return Number.isNaN(parsedDate.getTime()) ? null : parsedDate;
}

function buildExpectedValues(values: readonly string[]): string {
  return values.map((value) => `('${value}')`).join(", ");
}

function assertSafeClickHouseTableName(tableName: string): void {
  if (!/^[a-z][a-z0-9_]*$/.test(tableName)) {
    throw new Error(`Unsafe ClickHouse table name: ${tableName}`);
  }
}

function buildPeerDbMirrorQuery(): string {
  return `
    SELECT
      flows.name,
      flows.status,
      flows.updated_at,
      flows.workflow_id,
      GREATEST(0, EXTRACT(EPOCH FROM (clock_timestamp() - pg_postmaster_start_time()))::bigint)
        AS catalog_uptime_seconds
    FROM public.flows
    JOIN (VALUES ${buildExpectedValues(expectedPeerDbMirrorNames)}) AS expected_mirrors(name)
      ON expected_mirrors.name = flows.name
    ORDER BY flows.name
  `;
}

function buildFreshnessQuery(mirrorFreshnessChecks: readonly MirrorFreshnessCheck[]): string {
  const tableQueries = mirrorFreshnessChecks.map((check) => {
    assertSafeClickHouseTableName(check.tableName);
    return [
      `SELECT '${check.tableName}' AS table_name,`,
      "count() AS row_count,",
      "max(_peerdb_synced_at) AS latest_peerdb_synced_at",
      `FROM postgres_fitness.${check.tableName}`,
      "WHERE _peerdb_is_deleted = 0",
    ].join(" ");
  });

  return tableQueries.join(" UNION ALL ");
}

function addPeerDbMirrorIssues(
  issues: CdcHealthIssue[],
  mirrorRows: z.infer<typeof peerDbMirrorRowsSchema>["rows"],
): void {
  const mirrorRowsByName = new Map(mirrorRows.map((mirrorRow) => [mirrorRow.name, mirrorRow]));

  for (const expectedMirrorName of expectedPeerDbMirrorNames) {
    if (!mirrorRowsByName.has(expectedMirrorName)) {
      issues.push({
        severity: "failure",
        message: `Missing required PeerDB raw mirror ${expectedMirrorName}`,
      });
    }
  }
}

function addPeerDbNormalizationIssues(
  issues: CdcHealthIssue[],
  rows: ReturnType<typeof parsePeerDbNormalizationRows>,
): void {
  for (const row of rows) {
    const latestSyncedBatchId =
      nullableIntegerLikeToNumber(row.latest_synced_batch_id) ?? Number.NEGATIVE_INFINITY;
    const latestNormalizedBatchId = nullableIntegerLikeToNumber(row.latest_normalized_batch_id);
    const normalizedCursor = latestNormalizedBatchId ?? Number.NEGATIVE_INFINITY;
    const oldestPendingBatchId = nullableIntegerLikeToNumber(row.oldest_pending_batch_id);
    if (
      oldestPendingBatchId === null ||
      latestSyncedBatchId <= oldestPendingBatchId ||
      normalizedCursor >= oldestPendingBatchId
    ) {
      continue;
    }
    const pendingTables = [...row.pending_destination_tables].sort().join(",");
    issues.push({
      kind: "normalization_stall",
      severity: "failure",
      message:
        `PeerDB normalization stalled for ${row.flow_name} tables=[${pendingTables}] ` +
        "classification=NORMALIZATION_CURSOR_STALLED " +
        `normalized_batch=${latestNormalizedBatchId ?? 0} synced_batch=${latestSyncedBatchId} ` +
        `oldest_pending_batch=${oldestPendingBatchId}`,
    });
  }
}

function addSlotIssues(
  issues: CdcHealthIssue[],
  slotRows: z.infer<typeof postgresReplicationSlotRowsSchema>["rows"],
  thresholds: CdcHealthThresholds,
): z.infer<typeof postgresReplicationSlotRowsSchema>["rows"] {
  const slotRowsByName = new Map(slotRows.map((slotRow) => [slotRow.slot_name, slotRow]));
  const inactiveRows: z.infer<typeof postgresReplicationSlotRowsSchema>["rows"] = [];

  for (const expectedSlotName of EXPECTED_PEERDB_REPLICATION_SLOT_NAMES) {
    const slotRow = slotRowsByName.get(expectedSlotName);
    if (!slotRow) {
      issues.push({
        severity: "failure",
        message: `Missing required PeerDB replication slot ${expectedSlotName}`,
      });
      continue;
    }

    if (slotRow.wal_status === "lost" || slotRow.restart_lsn === null) {
      issues.push({
        severity: "failure",
        message: `PeerDB replication slot ${expectedSlotName} is lost`,
      });
      continue;
    }

    if (!slotRow.active) {
      inactiveRows.push(slotRow);
      issues.push({
        severity: "failure",
        message: `PeerDB replication slot ${expectedSlotName} is inactive`,
      });
    }

    const retainedWalBytes = nullableIntegerLikeToNumber(slotRow.retained_wal_bytes);
    if (retainedWalBytes === null) {
      issues.push({
        severity: "warning",
        message: `PeerDB replication slot ${expectedSlotName} has unknown retained WAL bytes`,
      });
      continue;
    }

    if (retainedWalBytes >= thresholds.retainedWalFailureBytes) {
      issues.push({
        severity: "failure",
        message:
          `PeerDB replication slot ${expectedSlotName} retains ${retainedWalBytes} WAL bytes, ` +
          `above failure threshold ${thresholds.retainedWalFailureBytes}`,
      });
    } else if (retainedWalBytes >= thresholds.retainedWalWarningBytes) {
      issues.push({
        severity: "warning",
        message:
          `PeerDB replication slot ${expectedSlotName} retains ${retainedWalBytes} WAL bytes, ` +
          `above warning threshold ${thresholds.retainedWalWarningBytes}`,
      });
    }
  }
  return inactiveRows;
}

function addMirrorFreshnessIssues(
  issues: CdcHealthIssue[],
  freshnessRows: z.infer<typeof clickHouseFreshnessRowsSchema>,
  mirrorFreshnessChecks: readonly MirrorFreshnessCheck[],
  now: Date,
): void {
  const checksByTableName = new Map(
    mirrorFreshnessChecks.map((freshnessCheck) => [freshnessCheck.tableName, freshnessCheck]),
  );

  for (const freshnessRow of freshnessRows) {
    const freshnessCheck = checksByTableName.get(freshnessRow.table_name);
    if (!freshnessCheck) {
      continue;
    }

    const rowCount = integerLikeToNumber(freshnessRow.row_count);
    if (rowCount === 0 || freshnessRow.latest_peerdb_synced_at === null) {
      issues.push({
        severity: "warning",
        message: `ClickHouse mirror postgres_fitness.${freshnessRow.table_name} has no synced rows`,
      });
      continue;
    }

    const latestSyncedAt = parseClickHouseDateTime(freshnessRow.latest_peerdb_synced_at);
    if (!latestSyncedAt) {
      issues.push({
        severity: "failure",
        message:
          `ClickHouse mirror postgres_fitness.${freshnessRow.table_name} returned an ` +
          `unparseable _peerdb_synced_at value: ${freshnessRow.latest_peerdb_synced_at}`,
      });
      continue;
    }

    const ageMilliseconds = now.getTime() - latestSyncedAt.getTime();
    if (ageMilliseconds > freshnessCheck.maxAgeMilliseconds) {
      issues.push({
        severity: "failure",
        message:
          `ClickHouse mirror postgres_fitness.${freshnessRow.table_name} last synced at ` +
          `${freshnessRow.latest_peerdb_synced_at}, older than ` +
          `${Math.round(freshnessCheck.maxAgeMilliseconds / 60_000)} minutes`,
      });
    }
  }
}

function buildEvidence(
  slotRows: z.infer<typeof postgresReplicationSlotRowsSchema>["rows"],
  mirrorRows: z.infer<typeof peerDbMirrorRowsSchema>["rows"],
): CdcHealthEvidence {
  return {
    peerDbMirrors: mirrorRows.map((mirrorRow) => ({
      name: mirrorRow.name,
      status: nullableStringLikeToString(mirrorRow.status),
      updatedAt: nullableStringLikeToString(mirrorRow.updated_at),
      workflowId: mirrorRow.workflow_id,
    })),
    replicationSlots: slotRows.map((slotRow) => ({
      active: slotRow.active,
      retainedWalBytes: nullableStringLikeToString(slotRow.retained_wal_bytes),
      slotName: slotRow.slot_name,
      walStatus: slotRow.wal_status,
    })),
  };
}

function formatPeerDbMirrorEvidence(mirror: CdcHealthPeerDbMirrorEvidence): string {
  const status = mirror.status ?? "unknown";
  const workflowId = mirror.workflowId ?? "unknown";
  return `${mirror.name}(status=${status}, workflow=${workflowId})`;
}

function formatReplicationSlotEvidence(slot: CdcHealthReplicationSlotEvidence): string {
  const walStatus = slot.walStatus ?? "unknown";
  const retainedWalBytes = slot.retainedWalBytes ?? "unknown";
  return `${slot.slotName}(active=${slot.active}, wal_status=${walStatus}, retained_wal_bytes=${retainedWalBytes})`;
}

export function formatCdcHealthEvidence(evidence: CdcHealthEvidence): string {
  const mirrorSummary =
    evidence.peerDbMirrors.length === 0
      ? "none"
      : evidence.peerDbMirrors.map(formatPeerDbMirrorEvidence).join(", ");
  const slotSummary =
    evidence.replicationSlots.length === 0
      ? "none"
      : evidence.replicationSlots.map(formatReplicationSlotEvidence).join(", ");

  return [
    "CDC health evidence:",
    `- PeerDB raw mirrors observed: ${mirrorSummary}`,
    `- Postgres replication slots observed: ${slotSummary}`,
  ].join("\n");
}

export async function checkClickHouseCdcHealth(
  options: CheckClickHouseCdcHealthOptions,
): Promise<CdcHealthReport> {
  const thresholds = { ...defaultThresholds, ...options.thresholds };
  const mirrorFreshnessChecks = options.mirrorFreshnessChecks ?? defaultMirrorFreshnessChecks;
  const now = options.now ?? new Date();
  const peerDbClient = options.peerDbClient;
  const shouldCheckPeerDbMirrors = peerDbClient !== undefined;

  const peerDbMirrorRows = !shouldCheckPeerDbMirrors
    ? []
    : peerDbMirrorRowsSchema.parse(await peerDbClient.query(buildPeerDbMirrorQuery())).rows;
  const peerDbNormalizationRows = !shouldCheckPeerDbMirrors
    ? []
    : parsePeerDbNormalizationRows(await peerDbClient.query(buildPeerDbNormalizationQuery()));

  const slotQueryResult = await options.postgresClient.query(`
    SELECT
      slot_name,
      active,
      CASE
        WHEN active THEN NULL
        WHEN inactive_since IS NULL THEN NULL
        ELSE GREATEST(0, EXTRACT(EPOCH FROM (clock_timestamp() - inactive_since))::bigint)
      END AS inactive_since_seconds,
      GREATEST(0, EXTRACT(EPOCH FROM (clock_timestamp() - pg_postmaster_start_time()))::bigint)
        AS source_uptime_seconds,
      (
        SELECT CASE
          WHEN stats_reset IS NULL THEN NULL::bigint
          ELSE GREATEST(0, EXTRACT(EPOCH FROM (clock_timestamp() - stats_reset))::bigint)
        END
        FROM pg_stat_wal
      ) AS source_wal_stats_reset_seconds,
      wal_status,
      restart_lsn::text AS restart_lsn,
      CASE
        WHEN restart_lsn IS NULL THEN NULL
        ELSE pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)
      END AS retained_wal_bytes
    FROM pg_replication_slots
    WHERE slot_name = ANY (ARRAY[${EXPECTED_PEERDB_REPLICATION_SLOT_NAMES.map((slotName) => `'${slotName}'`).join(", ")}])
    ORDER BY slot_name
  `);
  const parsedSlotRows = postgresReplicationSlotRowsSchema.parse(slotQueryResult).rows;

  const freshnessQueryResult = await options.clickHouseClient.query({
    query: buildFreshnessQuery(mirrorFreshnessChecks),
    format: "JSONEachRow",
  });
  const freshnessRows = clickHouseFreshnessRowsSchema.parse(await freshnessQueryResult.json());

  const issues: CdcHealthIssue[] = [];
  if (shouldCheckPeerDbMirrors) {
    addPeerDbMirrorIssues(issues, peerDbMirrorRows);
  }
  addPeerDbNormalizationIssues(issues, peerDbNormalizationRows);
  const inactiveSlotRows = addSlotIssues(issues, parsedSlotRows, thresholds);
  addMirrorFreshnessIssues(issues, freshnessRows, mirrorFreshnessChecks, now);

  return {
    issues,
    slotCount: parsedSlotRows.length,
    mirrorCount: freshnessRows.length,
    peerDbMirrorCount: shouldCheckPeerDbMirrors ? peerDbMirrorRows.length : null,
    evidence: buildEvidence(parsedSlotRows, peerDbMirrorRows),
    inactiveSlotSummary: summarizeInactiveSlots(inactiveSlotRows, peerDbMirrorRows, issues),
  };
}

function summarizeInactiveSlots(
  inactiveRows: z.infer<typeof postgresReplicationSlotRowsSchema>["rows"],
  mirrorRows: z.infer<typeof peerDbMirrorRowsSchema>["rows"],
  issues: readonly CdcHealthIssue[],
): CdcHealthInactiveSlotSummary | null {
  if (inactiveRows.length === 0) return null;
  const durations = inactiveRows
    .map((row) => nullableIntegerLikeToNumber(row.inactive_since_seconds))
    .filter((value): value is number => value !== null);
  return {
    count: inactiveRows.length,
    failureCount: issues.filter((issue) => issue.severity === "failure").length,
    minInactiveSeconds: durations.length ? Math.min(...durations) : null,
    maxInactiveSeconds: durations.length ? Math.max(...durations) : null,
    sourceUptimeSeconds: nullableIntegerLikeToNumber(
      inactiveRows[0]?.source_uptime_seconds ?? null,
    ),
    catalogUptimeSeconds: nullableIntegerLikeToNumber(
      mirrorRows[0]?.catalog_uptime_seconds ?? null,
    ),
    sourceWalStatsResetSeconds: nullableIntegerLikeToNumber(
      inactiveRows[0]?.source_wal_stats_reset_seconds ?? null,
    ),
  };
}

export function assertClickHouseCdcHealth(report: CdcHealthReport): void {
  const failures = report.issues.filter((issue) => issue.severity === "failure");
  if (failures.length === 0) {
    return;
  }

  throw new Error(
    `ClickHouse CDC health check failed:\n${failures
      .map((failure) => `- ${failure.message}`)
      .join("\n")}\n${formatCdcHealthEvidence(report.evidence)}`,
  );
}
