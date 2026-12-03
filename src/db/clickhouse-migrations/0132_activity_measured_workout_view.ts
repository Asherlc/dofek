import { buildActivityOriginReadModelRefreshStatements } from "../clickhouse-read-models.ts";
import type { ClickHouseMigration } from "./types.ts";

export function createMigration(): ClickHouseMigration {
  return {
    id: "0132_activity_measured_workout_view",
    statements: buildActivityOriginReadModelRefreshStatements(true),
  };
}
