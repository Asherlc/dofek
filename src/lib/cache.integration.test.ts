import { randomUUID } from "node:crypto";
import { RedisConnection } from "bullmq";
import { afterAll, beforeAll, expect, it } from "vitest";
import type {} from "../bullmq-redis-client.ts";
import { getRedisConnection } from "../jobs/queues.ts";
import { RedisCacheStore } from "./cache.ts";

let connection: RedisConnection;
beforeAll(() => {
  connection = new RedisConnection(getRedisConnection(), {
    blocking: false,
    shared: false,
    skipVersionCheck: true,
  });
});
afterAll(async () => {
  await connection.close();
});

it("removes exactly one Redis payload and registration while preserving neighboring and other-user keys", async () => {
  const user = randomUUID();
  const target = `${user}:activity.stream:UTC:undefined`;
  const targetRedisKey = `query-cache:data:${target}`;
  const keys = [
    target,
    `${user}:activity.stream:UTC:undefined:adjacent`,
    `${randomUUID()}:activity.stream:UTC:undefined`,
  ];
  const redisKeys = keys.map((key) => `query-cache:data:${key}`);
  const client = await connection.client;
  const store = new RedisCacheStore(async () => connection.client);
  try {
    for (const key of keys) await store.set(key, { value: key }, 60000);
    await store.invalidate(target);
    await expect(client.get(targetRedisKey)).resolves.toBeNull();
    const registered = await client.smembers("query-cache:keys");
    expect(registered).not.toContain(targetRedisKey);
    for (const key of redisKeys.slice(1)) {
      await expect(client.get(key)).resolves.not.toBeNull();
      expect(registered).toContain(key);
    }
  } finally {
    await client.del(...redisKeys);
    await client.srem("query-cache:keys", ...redisKeys);
  }
});

it("reads a Redis batch in key order and observes Redis expiry", async () => {
  const user = randomUUID();
  const first = `${user}:climbing:first`;
  const second = `${user}:climbing:second`;
  const expired = `${user}:climbing:expired`;
  const client = await connection.client;
  const store = new RedisCacheStore(async () => connection.client);
  try {
    await store.set(first, { id: "first" }, 60_000);
    await store.set(second, { id: "second" }, 60_000);
    await store.set(expired, { id: "expired" }, 60_000);
    await client.expire(`query-cache:data:${expired}`, 0);
    await expect(store.getMany([second, expired, first])).resolves.toEqual([
      { id: "second" },
      undefined,
      { id: "first" },
    ]);
    await expect(client.smembers("query-cache:keys")).resolves.not.toContain(
      `query-cache:data:${expired}`,
    );
  } finally {
    const redisKeys = [first, second, expired].map((key) => `query-cache:data:${key}`);
    await client.del(...redisKeys);
    await client.srem("query-cache:keys", ...redisKeys);
  }
});
