import { MOTION_SAMPLE_EVIDENCE_TABLE } from "../../metric-stream/clickhouse-table.ts";
import type { ClickHouseMigration } from "./types.ts";

export function createMigration(): ClickHouseMigration {
  return {
    id: "0136_motion_sample_evidence_transport_coordinates",
    statements: [
      `ALTER TABLE ${MOTION_SAMPLE_EVIDENCE_TABLE}
  ADD COLUMN IF NOT EXISTS kafka_topic Nullable(String),
  ADD COLUMN IF NOT EXISTS kafka_partition Nullable(Int32),
  ADD COLUMN IF NOT EXISTS kafka_offset Nullable(UInt64),
  ADD COLUMN IF NOT EXISTS kafka_recorded_at Nullable(DateTime64(6, 'UTC'))`,
    ],
  };
}
