import { z } from "zod";
import type { ClickHouseCommandClient } from "../clickhouse.ts";

/** Migrations that extend dbt-owned tables must tolerate installations that have not built them yet. */
export async function clickHouseTableExists(
  client: ClickHouseCommandClient,
  tableName: string,
): Promise<boolean> {
  if (!client.query) {
    throw new Error("ClickHouse migrations require a query-capable client");
  }
  const result = await client.query({
    query: `SELECT count() AS count FROM system.tables WHERE database = 'analytics' AND name = {name:String}`,
    query_params: { name: tableName },
    format: "JSONEachRow",
  });
  const rows = z.array(z.object({ count: z.coerce.number() })).parse(await result.json());
  return (rows[0]?.count ?? 0) > 0;
}
