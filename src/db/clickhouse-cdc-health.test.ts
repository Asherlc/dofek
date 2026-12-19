import { describe, expect, it } from "vitest";
import {
  assertClickHouseCdcHealth,
  type CdcHealthClickHouseClient,
  checkClickHouseCdcHealth,
  type PostgresQueryClient,
} from "./clickhouse-cdc-health.ts";

interface SlotRow {
  active: boolean;
  inactive_since_seconds: number | string | null;
  source_uptime_seconds: number | string | null;
  source_wal_stats_reset_seconds: number | string | null;
  restart_lsn: string | null;
  retained_wal_bytes: number | string | null;
  slot_name: string;
  wal_status: string | null;
}

interface FreshnessRow {
  latest_peerdb_synced_at: string | null;
  row_count: number | string;
  table_name: string;
}

interface PeerDbMirrorRow {
  catalog_uptime_seconds: number | string | null;
  name: string;
  status: number | string | null;
  updated_at: string | null;
  workflow_id: string | null;
}

interface PeerDbNormalizationRow {
  flow_name: string;
  latest_normalized_batch_id: number | string | null;
  latest_synced_batch_id: number | string | null;
  oldest_pending_batch_id: number | string | null;
  pending_destination_tables: string | null;
}

class FakePostgresClient implements PostgresQueryClient {
  readonly #rows: readonly SlotRow[];
  queryTexts: string[] = [];

  constructor(rows: readonly SlotRow[]) {
    this.#rows = rows;
  }

  async query(queryText: string): Promise<unknown> {
    this.queryTexts.push(queryText);
    return { rows: this.#rows };
  }
}

class FakeClickHouseClient implements CdcHealthClickHouseClient {
  readonly #rows: readonly FreshnessRow[];
  queryOptions: Array<{ query: string; format: "JSONEachRow" }> = [];

  constructor(rows: readonly FreshnessRow[]) {
    this.#rows = rows;
  }

  async query(options: {
    query: string;
    format: "JSONEachRow";
  }): Promise<{ json(): Promise<unknown> }> {
    this.queryOptions.push(options);
    return {
      json: async () => this.#rows,
    };
  }
}

class FakePeerDbClient implements PostgresQueryClient {
  readonly #rows: readonly PeerDbMirrorRow[];
  readonly #normalizationRows: readonly PeerDbNormalizationRow[];
  queryTexts: string[] = [];

  constructor(
    rows: readonly PeerDbMirrorRow[],
    normalizationRows: readonly PeerDbNormalizationRow[] = healthyNormalizationRows(),
  ) {
    this.#rows = rows;
    this.#normalizationRows = normalizationRows;
  }

  async query(queryText: string): Promise<unknown> {
    this.queryTexts.push(queryText);
    return {
      rows: queryText.includes("peerdb_stats.cdc_batches") ? this.#normalizationRows : this.#rows,
    };
  }
}

function healthyNormalizationRows(): PeerDbNormalizationRow[] {
  return mirrorNames.map((flowName) => ({
    flow_name: flowName,
    latest_normalized_batch_id: "42",
    latest_synced_batch_id: "42",
    oldest_pending_batch_id: null,
    pending_destination_tables: null,
  }));
}

const slotNames = [
  "peerflow_slot_dofek_fitness_raw_analytics",
  "peerflow_slot_dofek_provider_inventory_raw_analytics",
  "peerflow_slot_dofek_sensor_priority_raw_analytics",
] as const;

const mirrorNames = [
  "dofek_fitness_raw_analytics",
  "dofek_provider_inventory_raw_analytics",
  "dofek_sensor_priority_raw_analytics",
] as const;

function healthySlotRows(overrides: Partial<SlotRow> = {}): SlotRow[] {
  return slotNames.map((slotName) => ({
    active: true,
    inactive_since_seconds: null,
    restart_lsn: "33/A67E2A78",
    retained_wal_bytes: "1024",
    source_uptime_seconds: null,
    source_wal_stats_reset_seconds: null,
    slot_name: slotName,
    wal_status: "reserved",
    ...overrides,
  }));
}

function healthyPeerDbMirrorRows(overrides: Partial<PeerDbMirrorRow> = {}): PeerDbMirrorRow[] {
  return mirrorNames.map((mirrorName) => ({
    catalog_uptime_seconds: null,
    name: mirrorName,
    status: 1,
    updated_at: "2026-06-03 19:45:00.000000",
    workflow_id: `${mirrorName}-peerflow`,
    ...overrides,
  }));
}

function healthyFreshnessRows(
  latestPeerDbSyncedAt = "2026-06-03 19:30:00.000000000",
): FreshnessRow[] {
  return [
    {
      latest_peerdb_synced_at: latestPeerDbSyncedAt,
      row_count: "10",
      table_name: "sleep_session",
    },
    {
      latest_peerdb_synced_at: latestPeerDbSyncedAt,
      row_count: "10",
      table_name: "activity",
    },
  ];
}

function withSlotOverride(
  slotRows: readonly SlotRow[],
  slotName: (typeof slotNames)[number],
  overrides: Partial<SlotRow>,
): SlotRow[] {
  return slotRows.map((slotRow) =>
    slotRow.slot_name === slotName ? { ...slotRow, ...overrides } : slotRow,
  );
}

async function checkHealth(slotRows: readonly SlotRow[], freshnessRows: readonly FreshnessRow[]) {
  return checkClickHouseCdcHealth({
    postgresClient: new FakePostgresClient(slotRows),
    clickHouseClient: new FakeClickHouseClient(freshnessRows),
    now: new Date("2026-06-03T20:00:00.000Z"),
  });
}

describe("checkClickHouseCdcHealth", () => {
  it("passes when every slot is active and mirrored tables are fresh", async () => {
    const postgresClient = new FakePostgresClient(healthySlotRows());
    const clickHouseClient = new FakeClickHouseClient(healthyFreshnessRows());

    const report = await checkClickHouseCdcHealth({
      postgresClient,
      clickHouseClient,
      now: new Date("2026-06-03T20:00:00.000Z"),
    });

    expect(report.issues).toEqual([]);
    expect(report.inactiveSlotSummary).toBeNull();
    expect(report.slotCount).toBe(3);
    expect(report.mirrorCount).toBe(2);
    expect(clickHouseClient.queryOptions).toEqual([
      {
        format: "JSONEachRow",
        query:
          "SELECT 'sleep_session' AS table_name, count() AS row_count, " +
          "max(_peerdb_synced_at) AS latest_peerdb_synced_at FROM " +
          "postgres_fitness.sleep_session WHERE _peerdb_is_deleted = 0",
      },
    ]);
    expect(() => assertClickHouseCdcHealth(report)).not.toThrow();
  });

  it("uses the current time when no explicit clock is supplied", async () => {
    const report = await checkClickHouseCdcHealth({
      postgresClient: new FakePostgresClient(healthySlotRows()),
      clickHouseClient: new FakeClickHouseClient(healthyFreshnessRows("1970-01-01 00:00:00")),
    });

    expect(report.issues).toContainEqual({
      severity: "failure",
      message:
        "ClickHouse mirror postgres_fitness.sleep_session last synced at " +
        "1970-01-01 00:00:00, older than 2160 minutes",
    });
  });

  it("fails when a required PeerDB replication slot is missing", async () => {
    const report = await checkHealth(healthySlotRows().slice(1), healthyFreshnessRows());

    expect(report.issues).toContainEqual({
      severity: "failure",
      message: "Missing required PeerDB replication slot peerflow_slot_dofek_fitness_raw_analytics",
    });
  });

  it("summarizes inactive duration and both database uptimes without raw timestamps", async () => {
    const slots = withSlotOverride(healthySlotRows(), slotNames[0], {
      active: false,
      inactive_since_seconds: 42,
      source_uptime_seconds: 900,
      source_wal_stats_reset_seconds: 3_600,
    });
    const postgresClient = new FakePostgresClient(slots);
    const peerDbClient = new FakePeerDbClient(
      healthyPeerDbMirrorRows({ catalog_uptime_seconds: 1_800 }),
    );
    const report = await checkClickHouseCdcHealth({
      postgresClient,
      peerDbClient,
      clickHouseClient: new FakeClickHouseClient(healthyFreshnessRows()),
      now: new Date("2026-06-03T20:00:00.000Z"),
    });

    expect(report.inactiveSlotSummary).toEqual({
      count: 1,
      failureCount: 1,
      minInactiveSeconds: 42,
      maxInactiveSeconds: 42,
      sourceUptimeSeconds: 900,
      catalogUptimeSeconds: 1_800,
      sourceWalStatsResetSeconds: 3_600,
    });
    expect(postgresClient.queryTexts[0]).toContain("inactive_since");
    expect(postgresClient.queryTexts[0]).toContain("pg_postmaster_start_time()");
    expect(postgresClient.queryTexts[0]).toContain("GREATEST(0");
    expect(postgresClient.queryTexts[0]).toContain("stats_reset IS NULL");
    expect(peerDbClient.queryTexts[0]).toContain("pg_postmaster_start_time()");
  });

  it("keeps unknown inactive timing null and excludes active slots", async () => {
    const slots = withSlotOverride(healthySlotRows(), slotNames[0], {
      active: false,
      inactive_since_seconds: null,
      source_uptime_seconds: null,
    });
    const report = await checkHealth(slots, healthyFreshnessRows());

    expect(report.inactiveSlotSummary).toEqual({
      count: 1,
      failureCount: 1,
      minInactiveSeconds: null,
      maxInactiveSeconds: null,
      sourceUptimeSeconds: null,
      catalogUptimeSeconds: null,
      sourceWalStatsResetSeconds: null,
    });
  });

  it("summarizes recent and long-running inactive slots as numeric seconds", async () => {
    const slots = healthySlotRows().map((row, index) => ({
      ...row,
      active: index === 2,
      inactive_since_seconds: index === 0 ? "30" : index === 1 ? "86400" : null,
      source_uptime_seconds: "172800",
    }));
    const report = await checkHealth(slots, healthyFreshnessRows());

    expect(report.inactiveSlotSummary).toEqual({
      count: 2,
      failureCount: 2,
      minInactiveSeconds: 30,
      maxInactiveSeconds: 86_400,
      sourceUptimeSeconds: 172_800,
      catalogUptimeSeconds: null,
      sourceWalStatsResetSeconds: null,
    });
  });

  it("does not summarize a lost inactive slot as an ordinary inactive failure", async () => {
    const slots = withSlotOverride(healthySlotRows(), slotNames[0], {
      active: false,
      restart_lsn: null,
      wal_status: "lost",
    });
    const report = await checkHealth(slots, healthyFreshnessRows());

    expect(report.inactiveSlotSummary).toBeNull();
  });

  it("fails when a required PeerDB raw mirror is missing from the catalog", async () => {
    const report = await checkClickHouseCdcHealth({
      postgresClient: new FakePostgresClient(healthySlotRows()),
      peerDbClient: new FakePeerDbClient(healthyPeerDbMirrorRows().slice(1)),
      clickHouseClient: new FakeClickHouseClient(healthyFreshnessRows()),
      now: new Date("2026-06-03T20:00:00.000Z"),
    });

    expect(report.peerDbMirrorCount).toBe(2);
    expect(report.issues).toContainEqual({
      severity: "failure",
      message: "Missing required PeerDB raw mirror dofek_fitness_raw_analytics",
    });
  });

  it("fails immediately when normalization is behind a newer synced batch", async () => {
    const peerDbClient = new FakePeerDbClient(healthyPeerDbMirrorRows(), [
      ...healthyNormalizationRows().slice(1),
      {
        flow_name: "dofek_fitness_raw_analytics",
        latest_normalized_batch_id: "40",
        latest_synced_batch_id: "43",
        oldest_pending_batch_id: "41",
        pending_destination_tables: "sleep_session,daily_metrics",
      },
    ]);
    const report = await checkClickHouseCdcHealth({
      postgresClient: new FakePostgresClient(healthySlotRows()),
      peerDbClient,
      clickHouseClient: new FakeClickHouseClient(healthyFreshnessRows()),
      now: new Date("2026-06-03T20:00:00.000Z"),
    });

    expect(report.issues).toContainEqual({
      kind: "normalization_stall",
      severity: "failure",
      message:
        "PeerDB normalization stalled for dofek_fitness_raw_analytics " +
        "tables=[daily_metrics,sleep_session] classification=NORMALIZATION_CURSOR_STALLED " +
        "normalized_batch=40 synced_batch=43 oldest_pending_batch=41",
    });
    expect(peerDbClient.queryTexts[1]).toContain(
      "WHERE flow_name IN ('dofek_fitness_raw_analytics', " +
        "'dofek_provider_inventory_raw_analytics', 'dofek_sensor_priority_raw_analytics')",
    );
  });

  it("reads pending destination tables from the live PeerDB aggregate counts table", async () => {
    const peerDbClient = new FakePeerDbClient(healthyPeerDbMirrorRows());

    await checkClickHouseCdcHealth({
      postgresClient: new FakePostgresClient(healthySlotRows()),
      peerDbClient,
      clickHouseClient: new FakeClickHouseClient(healthyFreshnessRows()),
      now: new Date("2026-06-03T20:00:00.000Z"),
    });

    const normalizationQuery = peerDbClient.queryTexts[1];
    expect(normalizationQuery).toContain("peerdb_stats.cdc_table_aggregate_counts");
    expect(normalizationQuery).not.toContain("cdc_batch_table");
  });

  it("projects pending destination tables as scalar text the catalog proxy can serialize", async () => {
    const peerDbClient = new FakePeerDbClient(healthyPeerDbMirrorRows());

    await checkClickHouseCdcHealth({
      postgresClient: new FakePostgresClient(healthySlotRows()),
      peerDbClient,
      clickHouseClient: new FakeClickHouseClient(healthyFreshnessRows()),
      now: new Date("2026-06-03T20:00:00.000Z"),
    });

    const normalizationQuery = peerDbClient.queryTexts[1];
    expect(normalizationQuery).toContain("string_agg");
    expect(normalizationQuery).not.toContain("array_agg");
  });

  it("fails when no batch has normalized before multiple synced batches are pending", async () => {
    const report = await checkClickHouseCdcHealth({
      postgresClient: new FakePostgresClient(healthySlotRows()),
      peerDbClient: new FakePeerDbClient(healthyPeerDbMirrorRows(), [
        {
          flow_name: "dofek_fitness_raw_analytics",
          latest_normalized_batch_id: null,
          latest_synced_batch_id: "43",
          oldest_pending_batch_id: "41",
          pending_destination_tables: "d",
        },
      ]),
      clickHouseClient: new FakeClickHouseClient(healthyFreshnessRows()),
      now: new Date("2026-06-03T20:00:00.000Z"),
    });

    expect(report.issues).toContainEqual({
      kind: "normalization_stall",
      severity: "failure",
      message:
        "PeerDB normalization stalled for dofek_fitness_raw_analytics " +
        "tables=[d] classification=NORMALIZATION_CURSOR_STALLED " +
        "normalized_batch=0 synced_batch=43 oldest_pending_batch=41",
    });
  });

  it("allows one currently normalizing batch without reporting a stall", async () => {
    const report = await checkClickHouseCdcHealth({
      postgresClient: new FakePostgresClient(healthySlotRows()),
      peerDbClient: new FakePeerDbClient(healthyPeerDbMirrorRows(), [
        {
          flow_name: "dofek_fitness_raw_analytics",
          latest_normalized_batch_id: "40",
          latest_synced_batch_id: "41",
          oldest_pending_batch_id: "41",
          pending_destination_tables: "daily_metrics",
        },
      ]),
      clickHouseClient: new FakeClickHouseClient(healthyFreshnessRows()),
      now: new Date("2026-06-03T20:00:00.000Z"),
    });

    expect(report.issues).toEqual([]);
  });

  it("reports a stall with an empty table list when the catalog returns no pending tables", async () => {
    const report = await checkClickHouseCdcHealth({
      postgresClient: new FakePostgresClient(healthySlotRows()),
      peerDbClient: new FakePeerDbClient(healthyPeerDbMirrorRows(), [
        {
          flow_name: "dofek_fitness_raw_analytics",
          latest_normalized_batch_id: "40",
          latest_synced_batch_id: "43",
          oldest_pending_batch_id: "41",
          pending_destination_tables: null,
        },
      ]),
      clickHouseClient: new FakeClickHouseClient(healthyFreshnessRows()),
      now: new Date("2026-06-03T20:00:00.000Z"),
    });

    expect(report.issues).toContainEqual({
      kind: "normalization_stall",
      severity: "failure",
      message:
        "PeerDB normalization stalled for dofek_fitness_raw_analytics " +
        "tables=[] classification=NORMALIZATION_CURSOR_STALLED " +
        "normalized_batch=40 synced_batch=43 oldest_pending_batch=41",
    });
  });

  it.each([
    {
      name: "no synced batch",
      latestNormalized: null,
      latestSynced: null,
      oldestPending: "41",
    },
    {
      name: "no pending batch",
      latestNormalized: null,
      latestSynced: "1",
      oldestPending: null,
    },
    {
      name: "normalization reached the oldest pending batch",
      latestNormalized: "41",
      latestSynced: "43",
      oldestPending: "41",
    },
    {
      name: "normalization passed the oldest pending batch",
      latestNormalized: "42",
      latestSynced: "43",
      oldestPending: "41",
    },
  ])(
    "does not report a stall when $name",
    async ({ latestNormalized, latestSynced, oldestPending }) => {
      const report = await checkClickHouseCdcHealth({
        postgresClient: new FakePostgresClient(healthySlotRows()),
        peerDbClient: new FakePeerDbClient(healthyPeerDbMirrorRows(), [
          {
            flow_name: "dofek_fitness_raw_analytics",
            latest_normalized_batch_id: latestNormalized,
            latest_synced_batch_id: latestSynced,
            oldest_pending_batch_id: oldestPending,
            pending_destination_tables: null,
          },
        ]),
        clickHouseClient: new FakeClickHouseClient(healthyFreshnessRows()),
        now: new Date("2026-06-03T20:00:00.000Z"),
      });

      expect(report.issues).toEqual([]);
    },
  );

  it.each(["_daily_metrics", "Daily_metrics", "daily-metrics", "daily_metrics!"])(
    "rejects unsafe pending destination table name %s",
    async (tableName) => {
      await expect(
        checkClickHouseCdcHealth({
          postgresClient: new FakePostgresClient(healthySlotRows()),
          peerDbClient: new FakePeerDbClient(healthyPeerDbMirrorRows(), [
            {
              flow_name: "dofek_fitness_raw_analytics",
              latest_normalized_batch_id: "40",
              latest_synced_batch_id: "43",
              oldest_pending_batch_id: "41",
              pending_destination_tables: tableName,
            },
          ]),
          clickHouseClient: new FakeClickHouseClient(healthyFreshnessRows()),
        }),
      ).rejects.toThrow();
    },
  );

  it("records sanitized PeerDB and Postgres evidence for failed health checks", async () => {
    const report = await checkClickHouseCdcHealth({
      postgresClient: new FakePostgresClient(healthySlotRows().slice(1)),
      peerDbClient: new FakePeerDbClient(healthyPeerDbMirrorRows().slice(1)),
      clickHouseClient: new FakeClickHouseClient(healthyFreshnessRows()),
      now: new Date("2026-06-03T20:00:00.000Z"),
    });

    expect(report.evidence).toEqual({
      peerDbMirrors: [
        {
          name: "dofek_provider_inventory_raw_analytics",
          status: "1",
          updatedAt: "2026-06-03 19:45:00.000000",
          workflowId: "dofek_provider_inventory_raw_analytics-peerflow",
        },
        {
          name: "dofek_sensor_priority_raw_analytics",
          status: "1",
          updatedAt: "2026-06-03 19:45:00.000000",
          workflowId: "dofek_sensor_priority_raw_analytics-peerflow",
        },
      ],
      replicationSlots: [
        {
          active: true,
          retainedWalBytes: "1024",
          slotName: "peerflow_slot_dofek_provider_inventory_raw_analytics",
          walStatus: "reserved",
        },
        {
          active: true,
          retainedWalBytes: "1024",
          slotName: "peerflow_slot_dofek_sensor_priority_raw_analytics",
          walStatus: "reserved",
        },
      ],
    });
    expect(() => assertClickHouseCdcHealth(report)).toThrow(
      "CDC health evidence:\n" +
        "- PeerDB raw mirrors observed: dofek_provider_inventory_raw_analytics(status=1, workflow=dofek_provider_inventory_raw_analytics-peerflow), dofek_sensor_priority_raw_analytics(status=1, workflow=dofek_sensor_priority_raw_analytics-peerflow)\n" +
        "- Postgres replication slots observed: peerflow_slot_dofek_provider_inventory_raw_analytics(active=true, wal_status=reserved, retained_wal_bytes=1024), peerflow_slot_dofek_sensor_priority_raw_analytics(active=true, wal_status=reserved, retained_wal_bytes=1024)",
    );
  });

  it("fails when a required PeerDB replication slot is lost", async () => {
    const slotRows = withSlotOverride(
      healthySlotRows(),
      "peerflow_slot_dofek_fitness_raw_analytics",
      {
        restart_lsn: null,
        wal_status: "lost",
      },
    );

    const report = await checkHealth(slotRows, healthyFreshnessRows());

    expect(report.issues).toContainEqual({
      severity: "failure",
      message: "PeerDB replication slot peerflow_slot_dofek_fitness_raw_analytics is lost",
    });
    expect(() => assertClickHouseCdcHealth(report)).toThrow("ClickHouse CDC health check failed");
  });

  it("fails when a required PeerDB replication slot is inactive", async () => {
    const slotRows = withSlotOverride(
      healthySlotRows(),
      "peerflow_slot_dofek_provider_inventory_raw_analytics",
      { active: false },
    );

    const report = await checkHealth(slotRows, healthyFreshnessRows());

    expect(report.issues).toContainEqual({
      severity: "failure",
      message:
        "PeerDB replication slot peerflow_slot_dofek_provider_inventory_raw_analytics is inactive",
    });
  });

  it("warns when retained WAL bytes are unknown", async () => {
    const slotRows = withSlotOverride(
      healthySlotRows(),
      "peerflow_slot_dofek_sensor_priority_raw_analytics",
      { retained_wal_bytes: null },
    );

    const report = await checkHealth(slotRows, healthyFreshnessRows());

    expect(report.issues).toContainEqual({
      severity: "warning",
      message:
        "PeerDB replication slot peerflow_slot_dofek_sensor_priority_raw_analytics has unknown " +
        "retained WAL bytes",
    });
  });

  it("warns before retained WAL reaches the failure threshold", async () => {
    const slotRows = withSlotOverride(
      healthySlotRows(),
      "peerflow_slot_dofek_fitness_raw_analytics",
      {
        retained_wal_bytes: String(16 * 1024 * 1024 * 1024),
      },
    );

    const report = await checkHealth(slotRows, healthyFreshnessRows());

    expect(report.issues).toContainEqual({
      severity: "warning",
      message:
        "PeerDB replication slot peerflow_slot_dofek_fitness_raw_analytics retains " +
        "17179869184 WAL bytes, above warning threshold 17179869184",
    });
    expect(() => assertClickHouseCdcHealth(report)).not.toThrow();
  });

  it("fails before retained WAL reaches the Postgres lost-slot cap", async () => {
    const slotRows = withSlotOverride(
      healthySlotRows(),
      "peerflow_slot_dofek_fitness_raw_analytics",
      {
        retained_wal_bytes: String(32 * 1024 * 1024 * 1024),
      },
    );

    const report = await checkHealth(slotRows, healthyFreshnessRows());

    expect(report.issues).toContainEqual({
      severity: "failure",
      message:
        "PeerDB replication slot peerflow_slot_dofek_fitness_raw_analytics retains " +
        "34359738368 WAL bytes, above failure threshold 34359738368",
    });
  });

  it("accepts numeric retained WAL bytes and row counts", async () => {
    const report = await checkClickHouseCdcHealth({
      postgresClient: new FakePostgresClient(
        healthySlotRows({
          retained_wal_bytes: 1024,
        }),
      ),
      clickHouseClient: new FakeClickHouseClient([
        {
          latest_peerdb_synced_at: "2026-06-03 19:30:00",
          row_count: 10,
          table_name: "sleep_session",
        },
      ]),
      now: new Date("2026-06-03T20:00:00.000Z"),
    });

    expect(report.issues).toEqual([]);
  });

  it("fails when an active ClickHouse mirror has not synced recently", async () => {
    const report = await checkHealth(
      healthySlotRows(),
      healthyFreshnessRows("2026-06-01 16:00:00.000000000"),
    );

    expect(report.issues).toContainEqual({
      severity: "failure",
      message:
        "ClickHouse mirror postgres_fitness.sleep_session last synced at " +
        "2026-06-01 16:00:00.000000000, older than 2160 minutes",
    });
  });

  it("does not fail when a mirror is exactly at its freshness boundary", async () => {
    const report = await checkHealth(
      healthySlotRows(),
      healthyFreshnessRows("2026-06-03 18:00:00.000000000"),
    );

    expect(report.issues).toEqual([]);
  });

  it("fails when ClickHouse returns an unparseable sync timestamp", async () => {
    const report = await checkHealth(healthySlotRows(), [
      {
        latest_peerdb_synced_at: "not-a-date",
        row_count: "10",
        table_name: "sleep_session",
      },
    ]);

    expect(report.issues).toContainEqual({
      severity: "failure",
      message:
        "ClickHouse mirror postgres_fitness.sleep_session returned an unparseable " +
        "_peerdb_synced_at value: not-a-date",
    });
  });

  it("warns instead of failing for empty staging mirrors", async () => {
    const report = await checkHealth(healthySlotRows(), [
      {
        latest_peerdb_synced_at: null,
        row_count: "0",
        table_name: "sleep_session",
      },
    ]);

    expect(report.issues).toEqual([
      {
        severity: "warning",
        message: "ClickHouse mirror postgres_fitness.sleep_session has no synced rows",
      },
    ]);
    expect(() => assertClickHouseCdcHealth(report)).not.toThrow();
  });

  it("rejects unsafe ClickHouse table names before querying ClickHouse", async () => {
    const clickHouseClient = new FakeClickHouseClient([]);

    await expect(
      checkClickHouseCdcHealth({
        postgresClient: new FakePostgresClient(healthySlotRows()),
        clickHouseClient,
        mirrorFreshnessChecks: [{ tableName: "metric-stream", maxAgeMilliseconds: 1 }],
      }),
    ).rejects.toThrow("Unsafe ClickHouse table name: metric-stream");
    expect(clickHouseClient.queryOptions).toEqual([]);
  });

  it("includes every failure message in the assertion error", async () => {
    const report = await checkHealth(
      withSlotOverride(healthySlotRows(), "peerflow_slot_dofek_fitness_raw_analytics", {
        active: false,
      }),
      [
        {
          latest_peerdb_synced_at: "not-a-date",
          row_count: "10",
          table_name: "sleep_session",
        },
      ],
    );

    expect(() => assertClickHouseCdcHealth(report)).toThrow(
      "ClickHouse CDC health check failed:\n" +
        "- PeerDB replication slot peerflow_slot_dofek_fitness_raw_analytics is inactive\n" +
        "- ClickHouse mirror postgres_fitness.sleep_session returned an unparseable " +
        "_peerdb_synced_at value: not-a-date",
    );
  });
});
