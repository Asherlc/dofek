import { buildSensorMotionSampleTableSql } from "../clickhouse-motion-sample.ts";
import type { ClickHouseMigration } from "./types.ts";

export function createMigration(): ClickHouseMigration {
  return {
    id: "0132_sensor_motion_sample",
    statements: [buildSensorMotionSampleTableSql()],
  };
}
