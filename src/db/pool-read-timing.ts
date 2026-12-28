import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import type { Pool, PoolClient } from "pg";

export interface PostgresPoolRead {
  dispatchOffsetMs: number;
  checkoutMs?: number;
  idleCount: number;
  waitingCount: number;
  heldMs?: number;
}

export interface PostgresReadTiming {
  startedAt: number;
  postgresReads: PostgresPoolRead[];
}

export const activePostgresReadTiming = new AsyncLocalStorage<PostgresReadTiming>();
const checkedOutClients = new WeakMap<PoolClient, { startedAt: number; read: PostgresPoolRead }>();

export function startPostgresCheckout(
  pool: Pick<Pool, "idleCount" | "waitingCount">,
): ((client?: PoolClient) => void) | undefined {
  const timing = activePostgresReadTiming.getStore();
  if (!timing || timing.postgresReads.length >= 8) return undefined;

  const idleCount = pool.idleCount;
  const waitingCount = pool.waitingCount;
  const startedAt = performance.now();
  const read: PostgresPoolRead = {
    dispatchOffsetMs: Math.round(startedAt - timing.startedAt),
    idleCount,
    waitingCount,
  };
  timing.postgresReads.push(read);
  return (client) => {
    const checkedOutAt = performance.now();
    read.checkoutMs = Math.round(checkedOutAt - startedAt);
    if (client) checkedOutClients.set(client, { startedAt: checkedOutAt, read });
  };
}

export function recordPostgresClientRelease(client: PoolClient): void {
  const checkout = checkedOutClients.get(client);
  if (!checkout) return;
  checkedOutClients.delete(client);
  checkout.read.heldMs = Math.round(performance.now() - checkout.startedAt);
}
