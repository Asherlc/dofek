import { createMigration as createMigration0001 } from "./0001_clickhouse_analytics_schema_cleanup.ts";
import { createMigration as createMigration0002 } from "./0002_clickhouse_postgres_bridge_and_activity_read_models.ts";
import { createMigration as createMigration0004 } from "./0004_reenable_materialized_metric_stream.ts";
import { createMigration as createMigration0005 } from "./0005_backfill_materialized_metric_stream.ts";
import { createMigration as createMigration0006 } from "./0006_backfill_native_metric_stream.ts";
import { createMigration as createMigration0007RemainingViews } from "./0007_remaining_postgres_views_to_clickhouse.ts";
import { createMigration as createMigration0007RepairMetricStream } from "./0007_repair_legacy_metric_stream_engine.ts";
import { createMigration as createMigration0008 } from "./0008_complete_provider_stats_raw_mirrors.ts";
import { createMigration as createMigration0009 } from "./0009_drop_derived_resting_heart_rate_read_model.ts";
import { createMigration as createMigration0010 } from "./0010_include_standalone_deduped_sensor_samples.ts";
import { createMigration as createMigration0011 } from "./0011_activity_trend_daily_read_model.ts";
import { createMigration as createMigration0012 } from "./0012_repair_metric_stream_backfill.ts";
import { createMigration as createMigration0013 } from "./0013_metric_stream_location_point.ts";
import { createMigration as createMigration0014 } from "./0014_resting_heart_rate_sleep_window_materialized_view.ts";
import { createMigration as createMigration0015 } from "./0015_activity_summary_centroids.ts";
import { createMigration as createMigration0016 } from "./0016_reduce_metric_stream_refresh_load.ts";
import { createMigration as createMigration0017 } from "./0017_body_measurement_sample_projection.ts";
import { createMigration as createMigration0018 } from "./0018_sensor_priority_raw_tables.ts";
import { createMigration as createMigration0019 } from "./0019_non_sensor_read_models_as_views.ts";
import { createMigration as createMigration0020 } from "./0020_incremental_deduped_sensor.ts";
import { createMigration as createMigration0021 } from "./0021_incremental_resting_heart_rate.ts";
import { createMigration as createMigration0022 } from "./0022_incremental_activity_summary.ts";
import { createMigration as createMigration0023 } from "./0023_incremental_activity_vo2max_estimate.ts";
import { createMigration as createMigration0024 } from "./0024_create_dbt_serving_read_model_tables.ts";
import { createMigration as createMigration0025 } from "./0025_recreate_provider_stats_dbt_table.ts";
import { createMigration as createMigration0026 } from "./0026_create_dashboard_tables.ts";
import { createMigration as createMigration0027 } from "./0027_create_daily_sleep_table.ts";
import { createMigration as createMigration0028 } from "./0028_create_domain_dashboard_tables.ts";
import { createMigration as createMigration0029 } from "./0029_activity_provider_absence.ts";
import { createMigration as createMigration0030 } from "./0030_activity_mirror_order_key.ts";
import { createMigration as createMigration0031 } from "./0031_activity_user_soft_delete.ts";
import { createMigration as createMigration0032 } from "./0032_deduped_activities_absent_source_links.ts";
import { createMigration as createMigration0033 } from "./0033_recreate_deduped_activities_column_order.ts";
import { createMigration as createMigration0034 } from "./0034_move_metric_stream_to_ingest.ts";
import { createMigration as createMigration0035 } from "./0035_activity_summary_power_climbing_columns.ts";
import { createMigration as createMigration0036 } from "./0036_activity_sensor_summary_power_climbing_columns.ts";
import { createMigration as createMigration0037 } from "./0037_sleep_session_is_nap.ts";
import { createMigration as createMigration0038 } from "./0038_body_measurement_sample_synced_at_non_nullable.ts";
import { createMigration as createMigration0039 } from "./0039_create_daily_endurance_load_table.ts";
import { createMigration as createMigration0040 } from "./0040_create_weekly_endurance_training_tables.ts";
import { createMigration as createMigration0041 } from "./0041_drop_daily_metrics_cycling_distance.ts";
import { createMigration as createMigration0042 } from "./0042_recreate_activity_sensor_summary_column_order.ts";
import { createMigration as createMigration0043 } from "./0043_activity_stream_lifecycle_columns.ts";
import { createMigration as createMigration0045 } from "./0045_metric_stream_delete_acknowledgement.ts";
import { createMigration as createMigration0046 } from "./0046_provider_data_generation.ts";
import { createMigration as createMigration0047 } from "./0047_cover_provider_generation_projection.ts";
import { createMigration as createMigration0048 } from "./0048_provider_live_generation_projection.ts";
import { createMigration as createMigration0049 } from "./0049_daily_sleep_provenance.ts";
import { createMigration as createMigration0050 } from "./0050_repair_body_measurement_sample_ingest.ts";
import { createMigration as createMigration0051 } from "./0051_metric_stream_processing_acknowledgement.ts";
import { createMigration as createMigration0052 } from "./0052_processing_flow_markers.ts";
import { createMigration as createMigration0053 } from "./0053_daily_sleep_lifecycle.ts";
import { createMigration as createMigration0054 } from "./0054_activity_load_lifecycle.ts";
import { createMigration as createMigration0055 } from "./0055_provider_connection_catalog.ts";
import { createMigration as createMigration0056 } from "./0056_daily_body_measurement_lifecycle.ts";
import { createMigration as createMigration0057 } from "./0057_daily_recovery_lifecycle.ts";
import { createMigration as createMigration0058 } from "./0058_migrate_body_measurement_to_dbt.ts";
import { createMigration as createMigration0059 } from "./0059_provider_change_state.ts";
import { createMigration as createMigration0060 } from "./0060_heart_rate_day_change.ts";
import { createMigration as createMigration0061 } from "./0061_provider_current_state_projection.ts";
import { createMigration as createMigration0062 } from "./0062_daily_recovery_baseline_context.ts";
import { createMigration as createMigration0063 } from "./0063_record_local_time_context.ts";
import { createMigration as createMigration0064 } from "./0064_activity_summary_freshness.ts";
import { createMigration as createMigration0065 } from "./0065_sleep_staging_available.ts";
import { createMigration as createMigration0066 } from "./0066_daily_sleep_overlap_evidence.ts";
import { createMigration as createMigration0067 } from "./0067_repair_local_time_column_order.ts";
import { createMigration as createMigration0068 } from "./0068_provider_metric_stream_daily_counts.ts";
import { createMigration as createMigration0069 } from "./0069_canonical_activity_types.ts";
import { createMigration as createMigration0070 } from "./0070_account_erasure_fence.ts";
import { createMigration as createMigration0071 } from "./0071_repair_canonical_activity_type_reads.ts";
import { createMigration as createMigration0072 } from "./0072_canonical_clinical_records.ts";
import { createMigration as createMigration0073 } from "./0073_activity_sensor_summary_source_version.ts";
import { createMigration as createMigration0074 } from "./0074_metric_stream_external_id_projection.ts";
import { createMigration as createMigration0075 } from "./0075_activity_rejected_local_time_context.ts";
import { createMigration as createMigration0076 } from "./0076_activity_sensor_provenance.ts";
import { createMigration as createMigration0077 } from "./0077_activity_power_curve_evidence.ts";
import { createMigration as createMigration0078 } from "./0078_sensor_provider_priority_type.ts";
import { createMigration as createMigration0079 } from "./0079_stable_activity_group_id.ts";
import { createMigration as createMigration0080 } from "./0080_sensor_source_activity_id.ts";
import { createMigration as createMigration0081 } from "./0081_stable_activity_read_views.ts";
import { createMigration as createMigration0082 } from "./0082_metric_stream_delete_scope.ts";
import { createMigration as createMigration0083 } from "./0083_activity_location_source_refresh.ts";
import { createMigration as createMigration0084 } from "./0084_activity_location_source_refresh_default.ts";
import { createMigration as createMigration0085 } from "./0085_remove_provider_derived_metrics.ts";
import { createMigration as createMigration0086 } from "./0086_activity_location_member_change.ts";
import { createMigration as createMigration0087 } from "./0087_complete_peerdb_raw_schema.ts";
import { createMigration as createMigration0088 } from "./0088_sensor_priority_processing_marker.ts";
import { createMigration as createMigration0089 } from "./0089_activity_lifecycle_nullable.ts";
import { createMigration as createMigration0090 } from "./0090_sensor_scalar_sample_refresh_index.ts";
import { createMigration as createMigration0091 } from "./0091_metric_stream_freshness_index.ts";
import { createMigration as createMigration0092 } from "./0092_sensor_scalar_sample_refresh_projection.ts";
import { createMigration as createMigration0093 } from "./0093_refresh_daily_metrics_view.ts";
import { createMigration as createMigration0094 } from "./0094_sensor_scalar_sample_lightweight_refresh_projection.ts";
import { createMigration as createMigration0095 } from "./0095_food_entry_source_account_key.ts";
import { createMigration as createMigration0096 } from "./0096_fix_daily_metrics_null_coercion.ts";
import { createMigration as createMigration0097 } from "./0097_activity_route_source_freshness_projections.ts";
import { createMigration as createMigration0098 } from "./0098_heart_rate_source_access.ts";
import { createMigration as createMigration0099 } from "./0099_activity_sensor_day_versions.ts";
import { createMigration as createMigration0100 } from "./0100_remove_tracking.ts";
import { createMigration as createMigration0101 } from "./0101_activity_end_time_nullability.ts";
import { createMigration as createMigration0102 } from "./0102_activity_field_source_priorities.ts";
import { createMigration as createMigration0103 } from "./0103_strong_strength_title_precedence.ts";
import { createMigration as createMigration0104 } from "./0104_activity_origin.ts";
import { createMigration as createMigration0105 } from "./0105_activity_absence_provider.ts";
import { createMigration as createMigration0106 } from "./0106_activity_primary_type.ts";
import { createMigration as createMigration0107 } from "./0107_running_step_cadence.ts";
import { createMigration as createMigration0108 } from "./0108_computed_cycling_power.ts";
import { createMigration as createMigration0109 } from "./0109_remove_heart_rate_tss.ts";
import { createMigration as createMigration0110 } from "./0110_remove_daily_scores.ts";
import { createMigration as createMigration0111 } from "./0111_daily_health_sensor.ts";
import { createMigration as createMigration0112 } from "./0112_remove_healthspan.ts";
import { createMigration as createMigration0113 } from "./0113_activity_fit_recovery_error.ts";
import { createMigration as createMigration0114 } from "./0114_normalized_power_projection.ts";
import { createMigration as createMigration0115 } from "./0115_restore_user_profile_ftp_mirror_column.ts";
import { createMigration as createMigration0116 } from "./0116_exclude_catalog_only_daily_metrics.ts";
import { createMigration as createMigration0117 } from "./0117_cycling_polarization_elapsed_seconds.ts";
import { createMigration as createMigration0118 } from "./0118_daily_sleep_wake_date_index.ts";
import { createMigration as createMigration0119 } from "./0119_heart_rate_changed_at.ts";
import { createMigration as createMigration0120 } from "./0120_ghost_track_index.ts";
import { createMigration as createMigration0121 } from "./0121_ghost_session_results.ts";
import { createMigration as createMigration0122 } from "./0122_ghost_session_history.ts";
import { createMigration as createMigration0123 } from "./0123_ghost_session_scalar_audit.ts";
import { createMigration as createMigration0124 } from "./0124_activity_heart_rate_coverage.ts";
import { createMigration as createMigration0128 } from "./0128_active_member_activity_ids.ts";
import { createMigration as createMigration0129 } from "./0129_activity_location_summary_source_version.ts";
import { createMigration as createMigration0130 } from "./0130_activity_sensor_summary_source_version.ts";
import { createMigration as createMigration0131 } from "./0131_activity_summary_source_version.ts";
import { createMigration as createMigration0132 } from "./0132_activity_measured_workout_view.ts";
import { createMigration as createMigration0133 } from "./0133_motion_sample_evidence.ts";
import { createMigration as createMigration0134 } from "./0134_sensor_coverage_source_day.ts";
import { createMigration as createMigration0135 } from "./0135_sensor_motion_sample.ts";
import { createMigration as createMigration0136 } from "./0136_motion_sample_evidence_transport_coordinates.ts";
import { createMigration as createMigration0137 } from "./0137_activity_group_type.ts";
import { createMigration as createMigration0138 } from "./0138_activity_sensor_replay_at.ts";
import { createMigration as createMigration0139 } from "./0139_confirmed_recording_activity_id.ts";
import { createMigration as createMigration0140 } from "./0140_daily_health_measurement.ts";
import { createMigration as createMigration0141 } from "./0141_inventory_provider_changes.ts";
import type { ClickHouseMigration, ClickHouseMigrationFactory } from "./types.ts";

const migrationFactories: ClickHouseMigrationFactory[] = [
  createMigration0001,
  createMigration0002,
  createMigration0004,
  createMigration0005,
  createMigration0006,
  createMigration0007RemainingViews,
  createMigration0007RepairMetricStream,
  createMigration0008,
  createMigration0009,
  createMigration0010,
  createMigration0011,
  createMigration0012,
  createMigration0013,
  createMigration0014,
  createMigration0015,
  createMigration0016,
  createMigration0017,
  createMigration0018,
  createMigration0019,
  createMigration0020,
  createMigration0021,
  createMigration0022,
  createMigration0023,
  createMigration0024,
  createMigration0025,
  createMigration0026,
  createMigration0027,
  createMigration0028,
  createMigration0029,
  createMigration0030,
  createMigration0031,
  createMigration0032,
  createMigration0033,
  createMigration0034,
  createMigration0035,
  createMigration0036,
  createMigration0037,
  createMigration0038,
  createMigration0039,
  createMigration0040,
  createMigration0041,
  createMigration0042,
  createMigration0043,
  createMigration0045,
  createMigration0046,
  createMigration0047,
  createMigration0048,
  createMigration0049,
  createMigration0050,
  createMigration0051,
  createMigration0052,
  createMigration0053,
  createMigration0054,
  createMigration0055,
  createMigration0056,
  createMigration0057,
  createMigration0058,
  createMigration0059,
  createMigration0060,
  createMigration0061,
  createMigration0062,
  createMigration0063,
  createMigration0064,
  createMigration0065,
  createMigration0066,
  createMigration0067,
  createMigration0068,
  createMigration0069,
  createMigration0070,
  createMigration0071,
  createMigration0072,
  createMigration0073,
  createMigration0074,
  createMigration0075,
  createMigration0076,
  createMigration0077,
  createMigration0078,
  createMigration0079,
  createMigration0080,
  createMigration0081,
  createMigration0082,
  createMigration0083,
  createMigration0084,
  createMigration0085,
  createMigration0086,
  createMigration0087,
  createMigration0088,
  createMigration0089,
  createMigration0090,
  createMigration0091,
  createMigration0092,
  createMigration0093,
  createMigration0094,
  createMigration0095,
  createMigration0096,
  createMigration0097,
  createMigration0098,
  createMigration0099,
  createMigration0100,
  createMigration0101,
  createMigration0102,
  createMigration0103,
  createMigration0104,
  createMigration0105,
  createMigration0106,
  createMigration0107,
  createMigration0108,
  createMigration0109,
  createMigration0110,
  createMigration0111,
  createMigration0112,
  createMigration0113,
  createMigration0114,
  createMigration0115,
  createMigration0116,
  createMigration0117,
  createMigration0118,
  createMigration0119,
  createMigration0120,
  createMigration0121,
  createMigration0122,
  createMigration0123,
  createMigration0124,
  createMigration0128,
  createMigration0129,
  createMigration0130,
  createMigration0131,
  createMigration0132,
  createMigration0133,
  createMigration0134,
  createMigration0135,
  createMigration0136,
  createMigration0137,
  createMigration0138,
  createMigration0139,
  createMigration0140,
  createMigration0141,
];

export function clickHouseMigrations(postgresConnectionString: string): ClickHouseMigration[] {
  const migrations = migrationFactories.map((createMigration) =>
    createMigration(postgresConnectionString),
  );
  validateClickHouseMigrations(migrations);
  return migrations;
}

function validateClickHouseMigrations(migrations: ClickHouseMigration[]): void {
  const seenMigrationIds = new Set<string>();
  let previousMigrationNumber = 0;

  for (const migration of migrations) {
    if (seenMigrationIds.has(migration.id)) {
      throw new Error(`Duplicate ClickHouse migration id: ${migration.id}`);
    }
    seenMigrationIds.add(migration.id);

    const migrationNumberMatch = migration.id.match(/^([0-9]{4})_/);
    if (!migrationNumberMatch) {
      throw new Error(
        `ClickHouse migration id must start with a four digit prefix: ${migration.id}`,
      );
    }

    const migrationNumber = Number(migrationNumberMatch[1]);
    if (migrationNumber < previousMigrationNumber) {
      throw new Error(`ClickHouse migration id is out of order: ${migration.id}`);
    }
    previousMigrationNumber = migrationNumber;
  }
}
