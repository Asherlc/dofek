import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool, PoolClient } from "pg";

export type PoolQueryTiming = { checkoutMs?: number; queryDriverMs?: number };

export async function executeWithPoolTiming(
  pool: Pool,
  query: SQL,
  timing: PoolQueryTiming,
): Promise<unknown> {
  const checkoutStart = performance.now();
  let client: PoolClient;
  try {
    client = await pool.connect();
  } finally {
    timing.checkoutMs = performance.now() - checkoutStart;
  }

  let clientError: Error | undefined;
  let discard = true;
  const onClientError = (error: Error) => {
    clientError = error;
  };
  const queryStart = performance.now();
  try {
    client.on("error", onClientError);
    const result = await drizzle(client).execute(query);
    if (clientError) throw clientError;
    discard = false;
    return result;
  } catch (caught) {
    if (caught instanceof Error) {
      clientError = caught.cause instanceof Error ? caught.cause : caught;
    }
    throw caught;
  } finally {
    timing.queryDriverMs = performance.now() - queryStart;
    client.removeListener("error", onClientError);
    client.release(discard ? (clientError ?? true) : undefined);
  }
}
