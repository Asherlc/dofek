import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CacheStore,
  invalidateAllUserQueries,
  invalidateUserQueryDomains,
  MemoryCacheStore,
  NullCacheStore,
  queryCache,
  RedisCacheStore,
} from "./cache.js";

const TTL_MS = 60_000;

afterEach(async () => {
  await queryCache.invalidateAll();
});

describe("query cache invalidation", () => {
  it("invalidates every prefix for the requested user domains", async () => {
    await Promise.all([
      queryCache.set("user-1:activity.list", "entries", TTL_MS),
      queryCache.set("user-1:calendar.events", "calendar", TTL_MS),
      queryCache.set("user-1:cycling.performance", "cycling", TTL_MS),
      queryCache.set("user-1:cyclingAdvanced.activityVariability", "variability", TTL_MS),
      queryCache.set("user-1:personalization.preferences", "preferences", TTL_MS),
      queryCache.set("user-1:mobileDashboard.summary", "dashboard", TTL_MS),
      queryCache.set("user-1:recovery.score", "recovery", TTL_MS),
      queryCache.set("user-1:stress.score", "stress", TTL_MS),
      queryCache.set("user-1:pmc.chart", "pmc", TTL_MS),
      queryCache.set("user-1:sleep.list", "sleep", TTL_MS),
      queryCache.set("user-2:activity.list", "other user", TTL_MS),
    ]);

    await invalidateUserQueryDomains("user-1", ["activity", "personalization"]);

    await expect(queryCache.get("user-1:activity.list")).resolves.toBeUndefined();
    await expect(queryCache.get("user-1:calendar.events")).resolves.toBeUndefined();
    await expect(queryCache.get("user-1:cycling.performance")).resolves.toBeUndefined();
    await expect(
      queryCache.get("user-1:cyclingAdvanced.activityVariability"),
    ).resolves.toBeUndefined();
    await expect(queryCache.get("user-1:personalization.preferences")).resolves.toBeUndefined();
    await expect(queryCache.get("user-1:mobileDashboard.summary")).resolves.toBeUndefined();
    await expect(queryCache.get("user-1:recovery.score")).resolves.toBeUndefined();
    await expect(queryCache.get("user-1:stress.score")).resolves.toBeUndefined();
    await expect(queryCache.get("user-1:pmc.chart")).resolves.toBeUndefined();
    await expect(queryCache.get("user-1:sleep.list")).resolves.toBe("sleep");
    await expect(queryCache.get("user-2:activity.list")).resolves.toBe("other user");
  });

  it("invalidates every query belonging to one user", async () => {
    await Promise.all([
      queryCache.set("user-1:food.list", "entries", TTL_MS),
      queryCache.set("user-1:recovery.score", "recovery", TTL_MS),
      queryCache.set("user-2:food.list", "other user", TTL_MS),
    ]);

    await invalidateAllUserQueries("user-1");

    await expect(queryCache.get("user-1:food.list")).resolves.toBeUndefined();
    await expect(queryCache.get("user-1:recovery.score")).resolves.toBeUndefined();
    await expect(queryCache.get("user-2:food.list")).resolves.toBe("other user");
  });
});

it("invalidates exactly one key and preserves adjacent and other-user entries", async () => {
  const key = "user-1:activity.stream";
  await queryCache.set(key, "removed", TTL_MS);
  await queryCache.set(`${key}:adjacent`, "adjacent", TTL_MS);
  await queryCache.set("user-2:activity.stream", "other", TTL_MS);
  await queryCache.invalidate(key);
  await expect(queryCache.get(key)).resolves.toBeUndefined();
  await expect(queryCache.get(`${key}:adjacent`)).resolves.toBe("adjacent");
  await expect(queryCache.get("user-2:activity.stream")).resolves.toBe("other");
});

describe("Redis exact cache invalidation", () => {
  function createClient() {
    return {
      set: vi.fn(async () => "OK" as const),
      get: vi.fn(async () => null),
      mget: vi.fn(async (...keys: string[]): Promise<Array<string | null>> => keys.map(() => null)),
      del: vi.fn(async (..._keys: string[]) => 1),
      sadd: vi.fn(async () => 1),
      smembers: vi.fn(async () => []),
      srem: vi.fn(async (_key: string, ..._members: string[]) => 1),
    };
  }

  it("returns an empty batch without issuing MGET", async () => {
    const client = createClient();
    const store = new RedisCacheStore(async () => client);

    await expect(store.getMany([])).resolves.toEqual([]);
    expect(client.mget).not.toHaveBeenCalled();
  });

  it("returns ordered hits without removing registry entries", async () => {
    const client = createClient();
    client.mget.mockImplementation(async (...keys: string[]) =>
      keys.map((key) => JSON.stringify({ key })),
    );
    const store = new RedisCacheStore(async () => client);

    await expect(store.getMany(["first", "second"])).resolves.toEqual([
      { key: "query-cache:data:first" },
      { key: "query-cache:data:second" },
    ]);
    expect(client.mget).toHaveBeenCalledExactlyOnceWith(
      "query-cache:data:first",
      "query-cache:data:second",
    );
    expect(client.srem).not.toHaveBeenCalled();
  });

  it("deletes only the exact payload and registration without prefix enumeration", async () => {
    const client = createClient();
    const store = new RedisCacheStore(async () => client);
    const key = 'user-1:activity.stream:UTC:{"activityId":"activity-1"}';

    await store.invalidate(key);

    expect(client.del).toHaveBeenCalledExactlyOnceWith(`query-cache:data:${key}`);
    expect(client.srem).toHaveBeenCalledExactlyOnceWith(
      "query-cache:keys",
      `query-cache:data:${key}`,
    );
    expect(client.smembers).not.toHaveBeenCalled();
  });

  it("propagates payload deletion failure without removing the registration", async () => {
    const client = createClient();
    const error = new Error("Redis DEL failed");
    client.del.mockRejectedValue(error);
    const store = new RedisCacheStore(async () => client);

    await expect(store.invalidate("user-1:activity.stream")).rejects.toBe(error);
    expect(client.srem).not.toHaveBeenCalled();
  });

  it("propagates registration removal failure after deleting the exact payload", async () => {
    const client = createClient();
    const error = new Error("Redis SREM failed");
    client.srem.mockRejectedValue(error);
    const store = new RedisCacheStore(async () => client);

    await expect(store.invalidate("user-1:activity.stream")).rejects.toBe(error);
    expect(client.del).toHaveBeenCalledExactlyOnceWith("query-cache:data:user-1:activity.stream");
  });
});

it("reads memory cache hits and misses in key order", async () => {
  const store = new MemoryCacheStore();
  await store.set("first", { value: 1 }, TTL_MS);
  await store.set("third", { value: 3 }, TTL_MS);

  await expect(store.getMany(["first", "missing", "third"])).resolves.toEqual([
    { value: 1 },
    undefined,
    { value: 3 },
  ]);
});

it("supports exact invalidation while caching is disabled", async () => {
  const store: CacheStore = new NullCacheStore();
  await store.set("user-1:activity.stream", "unused", TTL_MS);

  await expect(store.invalidate("user-1:activity.stream")).resolves.toBeUndefined();
  await expect(store.get("user-1:activity.stream")).resolves.toBeUndefined();
});

it("returns one disabled-cache miss for each batch key", async () => {
  const store = new NullCacheStore();

  await expect(store.getMany(["first", "second", "third"])).resolves.toEqual([
    undefined,
    undefined,
    undefined,
  ]);
});
