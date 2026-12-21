import { beforeEach, describe, expect, it, vi } from "vitest";

const captureExceptionMock = vi.hoisted(() => vi.fn());

vi.mock("./error-reporting.ts", () => ({
  captureException: captureExceptionMock,
}));

describe("RedisCacheStore error reporting", () => {
  beforeEach(() => {
    captureExceptionMock.mockReset();
  });

  it("reports parse failures while evicting invalid Redis payloads", async () => {
    const client = {
      set: vi.fn(async () => "OK" as const),
      get: vi.fn(async () => "not-json"),
      mget: vi.fn(async (...keys: string[]) => keys.map(() => "not-json")),
      del: vi.fn(async () => 1),
      sadd: vi.fn(async () => 0),
      smembers: vi.fn(async () => []),
      srem: vi.fn(async () => 1),
    };

    const { RedisCacheStore } = await import("./cache.ts");
    const store = new RedisCacheStore(async () => client);

    await expect(store.get("user-1:dashboard")).resolves.toBeUndefined();

    expect(captureExceptionMock).toHaveBeenCalledWith(expect.any(Error), {
      tags: { cacheStore: "redis", cacheOperation: "get" },
    });
  });

  it("reads mixed batches with one MGET and cleans malformed and missing entries", async () => {
    const values = new Map([
      ["query-cache:data:bad", "not-json"],
      ["query-cache:data:good", JSON.stringify({ value: 42 })],
    ]);
    const client = {
      set: vi.fn(async () => "OK" as const),
      get: vi.fn(async () => null),
      mget: vi.fn(async (...keys: string[]) => keys.map((key) => values.get(key) ?? null)),
      del: vi.fn(async (...keys: string[]) => {
        for (const key of keys) values.delete(key);
        return keys.length;
      }),
      sadd: vi.fn(async () => 0),
      smembers: vi.fn(async () => []),
      srem: vi.fn(async () => 1),
    };
    const { RedisCacheStore } = await import("./cache.ts");
    const store = new RedisCacheStore(async () => client);

    await expect(store.getMany(["bad", "good", "missing"])).resolves.toEqual([
      undefined,
      { value: 42 },
      undefined,
    ]);

    expect(client.mget).toHaveBeenCalledExactlyOnceWith(
      "query-cache:data:bad",
      "query-cache:data:good",
      "query-cache:data:missing",
    );
    expect(client.del).toHaveBeenCalledExactlyOnceWith("query-cache:data:bad");
    expect(client.srem).toHaveBeenNthCalledWith(1, "query-cache:keys", "query-cache:data:missing");
    expect(client.srem).toHaveBeenNthCalledWith(2, "query-cache:keys", "query-cache:data:bad");
  });
});
