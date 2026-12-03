import { buildMotionSampleEvidenceTableSql } from "../../metric-stream/clickhouse-table.ts";
import type { ClickHouseMigration } from "./types.ts";

export function createMigration(): ClickHouseMigration {
  return {
    id: "0132_motion_sample_evidence",
    statements: [buildMotionSampleEvidenceTableSql()],
  };
}
