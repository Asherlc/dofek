import { z } from "zod";
import { runClickHouseMigrationStatement } from "./statement-runner.ts";
import type { ClickHouseMigration } from "./types.ts";

const statement = `ALTER TABLE analytics.deduped_activities
  ADD COLUMN IF NOT EXISTS sensor_replay_at Nullable(DateTime64(9, 'UTC')) DEFAULT NULL`;

const tableCountSchema = z.array(z.object({ count: z.coerce.number() }));

export function createMigration(): ClickHouseMigration {
  return {
    id: "0138_activity_sensor_replay_at",
    statements: [statement],
    run: async (client) => {
      if (!client.query) throw new Error("ClickHouse migrations require a query-capable client");
      const result = await client.query({
        query:
          "SELECT count() AS count FROM system.tables WHERE database = 'analytics' AND name = 'deduped_activities'",
        format: "JSONEachRow",
      });
      const [row] = tableCountSchema.parse(await result.json());
      if ((row?.count ?? 0) > 0) {
        await runClickHouseMigrationStatement(client, statement);
      }
    },
  };
}
