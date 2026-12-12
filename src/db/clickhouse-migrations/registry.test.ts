import { afterEach, describe, expect, it, vi } from "vitest";
import { buildActivitySummaryViewSql } from "../clickhouse-activity-summary.ts";

describe("clickHouseMigrations", () => {
  afterEach(() => {
    vi.doUnmock("./0058_migrate_body_measurement_to_dbt.ts");
    vi.resetModules();
  });

  it("returns the ordered ClickHouse migration list", async () => {
    const { clickHouseMigrations } = await import("./registry.ts");

    const migrations = clickHouseMigrations("postgres://test");

    expect(migrations.length).toBeGreaterThan(40);
    expect(migrations.at(0)?.id).toBe("0001_clickhouse_analytics_schema_cleanup");
    const migrationIds = migrations.map((migration) => migration.id);
    expect(new Set(migrationIds).size).toBe(migrationIds.length);
    expect(migrationIds.slice(-27)).toEqual([
      "0112_remove_healthspan",
      "0113_activity_fit_recovery_error",
      "0114_normalized_power_projection",
      "0115_restore_user_profile_ftp_mirror_column",
      "0116_exclude_catalog_only_daily_metrics",
      "0117_cycling_polarization_elapsed_seconds",
      "0118_daily_sleep_wake_date_index",
      "0119_heart_rate_changed_at",
      "0120_ghost_track_index",
      "0121_ghost_session_results",
      "0122_ghost_session_history",
      "0123_ghost_session_scalar_audit",
      "0124_activity_heart_rate_coverage",
      "0128_active_member_activity_ids",
      "0129_activity_location_summary_source_version",
      "0130_activity_sensor_summary_source_version",
      "0131_activity_summary_source_version",
      "0132_activity_measured_workout_view",
      "0133_motion_sample_evidence",
      "0134_sensor_coverage_source_day",
      "0135_sensor_motion_sample",
      "0136_motion_sample_evidence_transport_coordinates",
      "0137_activity_group_type",
      "0138_activity_sensor_replay_at",
      "0139_confirmed_recording_activity_id",
      "0140_daily_health_measurement",
      "0141_inventory_provider_changes",
    ]);
    expect(migrations.find((migration) => migration.id === "0120_ghost_track_index")).toMatchObject(
      {
        id: "0120_ghost_track_index",
        statements: expect.arrayContaining([
          expect.stringContaining("CREATE TABLE IF NOT EXISTS analytics.ghost_track"),
          expect.stringContaining("ORDER BY (user_id, activity_id)"),
        ]),
      },
    );
    expect(
      migrations.find((migration) => migration.id === "0121_ghost_session_results"),
    ).toMatchObject({
      id: "0121_ghost_session_results",
      statements: expect.arrayContaining([
        expect.stringContaining("CREATE TABLE IF NOT EXISTS analytics.ghost_session_page"),
        expect.stringContaining(
          "ORDER BY (user_id, activity_id, anchor_generation, history_generation, request_cursor)",
        ),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0122_ghost_session_history"),
    ).toMatchObject({
      id: "0122_ghost_session_history",
      statements: expect.arrayContaining([
        expect.stringContaining("CREATE TABLE IF NOT EXISTS analytics.ghost_session_history"),
        expect.stringContaining("ORDER BY (user_id, activity_id)"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0123_ghost_session_scalar_audit"),
    ).toMatchObject({
      id: "0123_ghost_session_scalar_audit",
      statements: [
        expect.stringContaining("ADD COLUMN IF NOT EXISTS audit_cursor Nullable(String)"),
      ],
    });
    expect(
      migrations.find((migration) => migration.id === "0124_activity_heart_rate_coverage"),
    ).toMatchObject({
      id: "0124_activity_heart_rate_coverage",
      statements: [
        expect.stringContaining(
          "CREATE TABLE IF NOT EXISTS analytics.activity_heart_rate_coverage",
        ),
      ],
    });
    expect(
      migrations.find((migration) => migration.id === "0128_active_member_activity_ids"),
    ).toMatchObject({
      id: "0128_active_member_activity_ids",
      statements: [
        expect.stringContaining(
          "ADD COLUMN IF NOT EXISTS active_member_activity_ids Array(UUID) DEFAULT []",
        ),
      ],
    });
    expect(
      migrations.find(
        (migration) => migration.id === "0129_activity_location_summary_source_version",
      ),
    ).toMatchObject({
      id: "0129_activity_location_summary_source_version",
      statements: [
        expect.stringContaining(
          "ALTER TABLE analytics.activity_location_summary_rows ADD COLUMN IF NOT EXISTS activity_source_refresh_version UInt64 DEFAULT 0",
        ),
      ],
    });
    expect(
      migrations.find(
        (migration) => migration.id === "0130_activity_sensor_summary_source_version",
      ),
    ).toMatchObject({
      id: "0130_activity_sensor_summary_source_version",
      statements: [
        expect.stringContaining(
          "ALTER TABLE analytics.activity_sensor_summary_rows ADD COLUMN IF NOT EXISTS activity_source_refresh_version UInt64 DEFAULT 0",
        ),
      ],
    });
    expect(
      migrations.find((migration) => migration.id === "0131_activity_summary_source_version"),
    ).toMatchObject({
      id: "0131_activity_summary_source_version",
      statements: [
        expect.stringContaining(
          "ALTER TABLE analytics.activity_summary_rows ADD COLUMN IF NOT EXISTS activity_source_refresh_version UInt64 DEFAULT 0",
        ),
        expect.stringContaining("CREATE OR REPLACE VIEW analytics.activity_summary"),
      ],
    });
    const summaryMigration = migrations.find(
      (migration) => migration.id === "0131_activity_summary_source_version",
    );
    expect(summaryMigration?.statements[0]).toContain(
      "ADD COLUMN IF NOT EXISTS activity_source_refresh_version UInt64 DEFAULT 0",
    );
    expect(summaryMigration?.statements[1]).toBe(buildActivitySummaryViewSql());
    expect(summaryMigration?.statements[1]).toContain("summary.activity_source_refresh_version");
    expect(
      migrations.find((migration) => migration.id === "0119_heart_rate_changed_at"),
    ).toMatchObject({
      id: "0119_heart_rate_changed_at",
      statements: expect.arrayContaining([
        expect.stringContaining("ADD COLUMN IF NOT EXISTS heart_rate_changed_at"),
        expect.stringContaining("ALTER TABLE analytics.heart_rate_day_change_ingest"),
        expect.stringContaining("MODIFY QUERY"),
        expect.stringContaining("max(heart_rate_changed_at) AS changed_at"),
      ]),
    });
    const migrationNumbers = migrationIds.map((migrationId) => Number(migrationId.slice(0, 4)));
    expect(migrationNumbers).toEqual(
      [...migrationNumbers].sort(
        (firstMigrationNumber, secondMigrationNumber) =>
          firstMigrationNumber - secondMigrationNumber,
      ),
    );
    expect(
      migrations.find((migration) => migration.id === "0047_cover_provider_generation_projection"),
    ).toMatchObject({
      statements: expect.arrayContaining([
        expect.stringContaining("DROP PROJECTION IF EXISTS by_provider_generation"),
        expect.stringContaining("ADD PROJECTION IF NOT EXISTS by_provider_generation"),
        expect.stringContaining("source_type"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0048_provider_live_generation_projection"),
    ).toMatchObject({
      id: "0048_provider_live_generation_projection",
      statements: expect.arrayContaining([
        expect.stringContaining("ADD PROJECTION IF NOT EXISTS by_provider_live_generation"),
        expect.stringContaining("is_deleted"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0049_daily_sleep_provenance"),
    ).toMatchObject({
      id: "0049_daily_sleep_provenance",
      statements: expect.arrayContaining([
        expect.stringContaining("source_name Nullable(String)"),
        expect.stringContaining("source_providers Array(String) DEFAULT []"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0050_repair_body_measurement_sample_ingest"),
    ).toMatchObject({
      id: "0050_repair_body_measurement_sample_ingest",
      statements: expect.arrayContaining([
        "DROP VIEW IF EXISTS analytics.body_measurement_sample_ingest",
        expect.stringContaining("FROM ingest.metric_stream"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0054_activity_load_lifecycle"),
    ).toMatchObject({
      id: "0054_activity_load_lifecycle",
      statements: expect.arrayContaining([
        expect.stringContaining("ALTER TABLE analytics.daily_activity_load"),
        expect.stringContaining("ALTER TABLE analytics.daily_strain"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0055_provider_connection_catalog"),
    ).toMatchObject({
      id: "0055_provider_connection_catalog",
      statements: expect.arrayContaining([
        expect.stringContaining("user_id Nullable(UUID)"),
        expect.stringContaining("CREATE TABLE IF NOT EXISTS postgres_fitness.provider_connection"),
      ]),
      run: expect.any(Function),
    });
    expect(
      migrations.find((migration) => migration.id === "0056_daily_body_measurement_lifecycle"),
    ).toMatchObject({
      id: "0056_daily_body_measurement_lifecycle",
      statements: expect.arrayContaining([
        expect.stringContaining("ADD COLUMN IF NOT EXISTS is_deleted"),
        expect.stringContaining("ADD COLUMN IF NOT EXISTS source_synced_at"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0057_daily_recovery_lifecycle"),
    ).toMatchObject({
      id: "0057_daily_recovery_lifecycle",
      statements: expect.arrayContaining([
        expect.stringContaining("ALTER TABLE analytics.daily_recovery_inputs"),
        expect.stringContaining("ALTER TABLE analytics.daily_recovery"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0058_migrate_body_measurement_to_dbt"),
    ).toMatchObject({
      id: "0058_migrate_body_measurement_to_dbt",
      statements: expect.arrayContaining([
        expect.stringContaining("CREATE TABLE IF NOT EXISTS analytics.body_measurement"),
        expect.stringContaining("INSERT INTO analytics.body_measurement"),
        "DROP VIEW IF EXISTS analytics.v_body_measurement",
        "DROP TABLE IF EXISTS analytics.v_body_measurement",
        expect.stringContaining("CREATE VIEW IF NOT EXISTS analytics.v_body_measurement"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0059_provider_change_state"),
    ).toMatchObject({
      id: "0059_provider_change_state",
      statements: expect.arrayContaining([
        expect.stringContaining("CREATE TABLE IF NOT EXISTS analytics.provider_change_state"),
        expect.stringContaining(
          "CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.provider_change_from_provider_connection",
        ),
        expect.stringContaining("FROM ingest.metric_stream"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0060_heart_rate_day_change"),
    ).toMatchObject({
      id: "0060_heart_rate_day_change",
      statements: expect.arrayContaining([
        expect.stringContaining("CREATE TABLE IF NOT EXISTS analytics.heart_rate_day_change"),
        expect.stringContaining(
          "CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.heart_rate_day_change_ingest",
        ),
        expect.stringContaining("CREATE TABLE IF NOT EXISTS analytics.sleep_heart_rate_window"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0061_provider_current_state_projection"),
    ).toMatchObject({
      id: "0061_provider_current_state_projection",
      statements: expect.arrayContaining([
        expect.stringContaining("ADD PROJECTION IF NOT EXISTS by_provider_current_state"),
        expect.stringContaining("argMax(is_deleted, tuple(version, ingested_at)) AS is_deleted"),
        expect.stringContaining("GROUP BY user_id, provider_id, id"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0062_daily_recovery_baseline_context"),
    ).toMatchObject({
      id: "0062_daily_recovery_baseline_context",
      statements: expect.arrayContaining([
        expect.stringContaining("hrv_baseline_sample_count"),
        expect.stringContaining("efficiency_mean_previous_28d"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0063_record_local_time_context"),
    ).toMatchObject({
      id: "0063_record_local_time_context",
      statements: expect.arrayContaining([
        expect.stringContaining("start_utc_offset_minutes"),
        expect.stringContaining("local_time_source"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0064_activity_summary_freshness"),
    ).toMatchObject({
      id: "0064_activity_summary_freshness",
      statements: [
        "DROP VIEW IF EXISTS analytics.activity_summary",
        expect.stringContaining("climbing_seconds,\n  refreshed_at"),
      ],
    });
    expect(
      migrations.find((migration) => migration.id === "0065_sleep_staging_available")?.id,
    ).toBe("0065_sleep_staging_available");
    expect(
      migrations.find((migration) => migration.id === "0066_daily_sleep_overlap_evidence"),
    ).toMatchObject({
      id: "0066_daily_sleep_overlap_evidence",
      statements: expect.arrayContaining([
        expect.stringContaining("selected_session_id Nullable(UUID)"),
        expect.stringContaining("overlapping_sessions Array(Tuple("),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0067_repair_local_time_column_order"),
    ).toMatchObject({
      id: "0067_repair_local_time_column_order",
      statements: expect.arrayContaining([
        expect.stringContaining(
          "MODIFY COLUMN start_utc_offset_minutes Nullable(Int16) AFTER timezone",
        ),
        expect.stringContaining(
          "MODIFY COLUMN timezone Nullable(String) AFTER overlapping_sessions",
        ),
      ]),
      run: expect.any(Function),
    });
    expect(
      migrations.find((migration) => migration.id === "0068_provider_metric_stream_daily_counts"),
    ).toMatchObject({
      id: "0068_provider_metric_stream_daily_counts",
      statements: expect.arrayContaining([
        expect.stringContaining("CREATE TABLE IF NOT EXISTS analytics.metric_stream_day_change"),
        expect.stringContaining("ORDER BY (user_id, provider_id, recorded_date)"),
        expect.stringContaining(
          "CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.metric_stream_day_change_ingest",
        ),
        expect.stringContaining("FROM ingest.metric_stream"),
        expect.stringContaining("toDate(recorded_at) AS recorded_date"),
        expect.stringContaining(
          "ADD PROJECTION IF NOT EXISTS by_provider_current_state_recorded_at",
        ),
      ]),
    });
    expect(
      migrations.find(
        (migration) => migration.id === "0073_activity_sensor_summary_source_version",
      ),
    ).toMatchObject({
      statements: expect.arrayContaining([
        expect.stringContaining("source_refresh_version UInt64 DEFAULT 0"),
        expect.stringContaining("by_activity_source_refresh_version"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0076_activity_sensor_provenance"),
    ).toMatchObject({
      id: "0076_activity_sensor_provenance",
      statements: expect.arrayContaining([
        expect.stringContaining("analytics.sensor_scalar_sample"),
        expect.stringContaining("analytics.activity_sensor_sample"),
        expect.stringContaining("analytics.activity_location_sample"),
      ]),
      run: expect.any(Function),
    });
    expect(
      migrations.find((migration) => migration.id === "0078_sensor_provider_priority_type"),
    ).toMatchObject({
      statements: [
        expect.stringContaining("analytics.sensor_scalar_sample"),
        expect.stringContaining("analytics.deduped_sensor"),
      ],
    });
    expect(
      migrations.find((migration) => migration.id === "0069_canonical_activity_types"),
    ).toMatchObject({
      id: "0069_canonical_activity_types",
      statements: expect.arrayContaining([
        expect.stringContaining(
          "ALTER TABLE postgres_fitness.activity RENAME COLUMN activity_type TO canonical_type",
        ),
        expect.stringContaining(
          "ALTER TABLE analytics.activity_summary_rows RENAME COLUMN activity_type TO canonical_type",
        ),
      ]),
      run: expect.any(Function),
    });
    expect(
      migrations.find((migration) => migration.id === "0070_account_erasure_fence"),
    ).toMatchObject({
      id: "0070_account_erasure_fence",
      statements: [
        expect.stringContaining("CREATE TABLE IF NOT EXISTS ingest.account_erasure_fence"),
        expect.stringContaining(
          "CREATE TABLE IF NOT EXISTS ingest.account_erasure_operation_fence",
        ),
      ],
    });
    expect(
      migrations.find((migration) => migration.id === "0071_repair_canonical_activity_type_reads"),
    ).toMatchObject({
      id: "0071_repair_canonical_activity_type_reads",
      statements: expect.arrayContaining([
        "DROP VIEW IF EXISTS analytics.v_activity",
        "DROP VIEW IF EXISTS analytics.activity_summary",
        expect.stringContaining("ENGINE = Join(ANY, LEFT, activity_id)"),
        expect.stringContaining("ALTER TABLE analytics.activity_summary_rows"),
      ]),
      run: expect.any(Function),
    });
    expect(
      migrations.find((migration) => migration.id === "0072_canonical_clinical_records"),
    ).toMatchObject({
      id: "0072_canonical_clinical_records",
      statements: expect.arrayContaining([
        "DROP VIEW IF EXISTS analytics.provider_change_from_lab_panel",
        "DROP VIEW IF EXISTS analytics.provider_change_from_lab_result",
        expect.stringContaining("FROM postgres_fitness.clinical_record"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0081_stable_activity_read_views"),
    ).toMatchObject({
      id: "0081_stable_activity_read_views",
      statements: expect.arrayContaining([
        "DROP VIEW IF EXISTS analytics.v_activity_members",
        "DROP VIEW IF EXISTS analytics.v_activity",
        expect.stringContaining("group_id AS id"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0086_activity_location_member_change"),
    ).toMatchObject({
      id: "0086_activity_location_member_change",
      statements: expect.arrayContaining([
        expect.stringContaining(
          "CREATE TABLE IF NOT EXISTS analytics.activity_location_member_change",
        ),
        expect.stringContaining(
          "CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.activity_location_member_change_ingest",
        ),
        expect.stringContaining("INSERT INTO analytics.activity_location_member_change"),
        expect.stringContaining("FROM ingest.metric_stream"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0087_complete_peerdb_raw_schema"),
    ).toMatchObject({
      id: "0087_complete_peerdb_raw_schema",
      statements: expect.arrayContaining([
        expect.stringContaining("food_entry ADD COLUMN IF NOT EXISTS nutrition_grain"),
        expect.stringContaining("health_event ADD COLUMN IF NOT EXISTS source_bundle"),
        expect.stringContaining("health_event ADD COLUMN IF NOT EXISTS metadata"),
      ]),
    });
    expect(
      migrations.find((migration) => migration.id === "0088_sensor_priority_processing_marker"),
    ).toMatchObject({
      id: "0088_sensor_priority_processing_marker",
      phase: "pre-cdc",
      statements: [
        expect.stringContaining(
          "CREATE TABLE IF NOT EXISTS postgres_fitness.processing_flow_marker_sensor_priority",
        ),
      ],
    });
    expect(
      migrations.find((migration) => migration.id === "0095_food_entry_source_account_key"),
    ).toMatchObject({
      id: "0095_food_entry_source_account_key",
      phase: "pre-cdc",
      statements: [
        "ALTER TABLE postgres_fitness.food_entry ADD COLUMN IF NOT EXISTS source_account_key Nullable(String)",
      ],
    });
    expect(
      migrations.find((migration) => migration.id === "0141_inventory_provider_changes"),
    ).toMatchObject({
      id: "0141_inventory_provider_changes",
      statements: expect.arrayContaining([
        "ALTER TABLE postgres_fitness.food_entry ADD INDEX IF NOT EXISTS inventory_id_bloom id TYPE bloom_filter(0.001) GRANULARITY 1",
        "ALTER TABLE postgres_fitness.health_event ADD INDEX IF NOT EXISTS inventory_id_bloom id TYPE bloom_filter(0.001) GRANULARITY 1",
        "ALTER TABLE postgres_fitness.clinical_record ADD INDEX IF NOT EXISTS inventory_id_bloom id TYPE bloom_filter(0.001) GRANULARITY 1",
        expect.stringContaining("CREATE VIEW IF NOT EXISTS analytics.inventory_keys_food_entry"),
        expect.stringContaining(
          "CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.provider_change_previous_food_entry",
        ),
        expect.stringContaining("CREATE VIEW IF NOT EXISTS analytics.inventory_keys_health_event"),
        expect.stringContaining(
          "CREATE VIEW IF NOT EXISTS analytics.inventory_keys_clinical_record",
        ),
      ]),
    });
  });

  it("rejects duplicate migration ids", async () => {
    vi.doMock("./0058_migrate_body_measurement_to_dbt.ts", () => ({
      createMigration: () => ({
        id: "0043_activity_stream_lifecycle_columns",
        statements: [],
      }),
    }));
    const { clickHouseMigrations } = await import("./registry.ts");

    expect(() => clickHouseMigrations("postgres://test")).toThrow(
      "Duplicate ClickHouse migration id: 0043_activity_stream_lifecycle_columns",
    );
  });

  it("rejects migration ids without a four digit prefix", async () => {
    vi.doMock("./0058_migrate_body_measurement_to_dbt.ts", () => ({
      createMigration: () => ({
        id: "body_measurement_view",
        statements: [],
      }),
    }));
    const { clickHouseMigrations } = await import("./registry.ts");

    expect(() => clickHouseMigrations("postgres://test")).toThrow(
      "ClickHouse migration id must start with a four digit prefix: body_measurement_view",
    );
  });

  it("rejects migration ids with non-numeric four character prefixes", async () => {
    vi.doMock("./0058_migrate_body_measurement_to_dbt.ts", () => ({
      createMigration: () => ({
        id: "abcd_body_measurement_view",
        statements: [],
      }),
    }));
    const { clickHouseMigrations } = await import("./registry.ts");

    expect(() => clickHouseMigrations("postgres://test")).toThrow(
      "ClickHouse migration id must start with a four digit prefix: abcd_body_measurement_view",
    );
  });

  it("rejects migration ids with embedded numeric prefixes", async () => {
    vi.doMock("./0058_migrate_body_measurement_to_dbt.ts", () => ({
      createMigration: () => ({
        id: "x0044_body_measurement_view",
        statements: [],
      }),
    }));
    const { clickHouseMigrations } = await import("./registry.ts");

    expect(() => clickHouseMigrations("postgres://test")).toThrow(
      "ClickHouse migration id must start with a four digit prefix: x0044_body_measurement_view",
    );
  });

  it("rejects out-of-order migration ids", async () => {
    vi.doMock("./0058_migrate_body_measurement_to_dbt.ts", () => ({
      createMigration: () => ({
        id: "0042_body_measurement_view",
        statements: [],
      }),
    }));
    const { clickHouseMigrations } = await import("./registry.ts");

    expect(() => clickHouseMigrations("postgres://test")).toThrow(
      "ClickHouse migration id is out of order: 0042_body_measurement_view",
    );
  });
});
