import type { Mock } from "vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClickHouseClient } from "../db/clickhouse.ts";
import { unexpectedClickHouseExec } from "../db/clickhouse-test-helpers.ts";
import {
  countActivePeerDbActivities,
  countActivePeerDbProviderRows,
  countProviderAbsentPeerDbActivities,
  waitForPeerDbActivityDeletes,
  waitForPeerDbActivityMembership,
  waitForPeerDbActivityRestores,
  waitForPeerDbProviderDeletes,
} from "./activity-read-model-build.ts";

function createMockClickHouseClient(query: Mock): ClickHouseClient {
  return {
    exec: vi.fn(unexpectedClickHouseExec),
    command: vi.fn(),
    query,
  };
}

describe("activity-read-model-build", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("returns zero without querying when no activity ids are provided", async () => {
    const query = vi.fn();
    const client = createMockClickHouseClient(query);

    await expect(countActivePeerDbActivities(client, [])).resolves.toBe(0);
    expect(query).not.toHaveBeenCalled();
  });

  it("counts active mirrored activities for the requested ids", async () => {
    const client = createMockClickHouseClient(
      vi.fn().mockResolvedValue({
        json: vi.fn().mockResolvedValue([{ active_count: 1 }]),
      }),
    );

    await expect(
      countActivePeerDbActivities(client, ["00000000-0000-0000-0000-000000000001"]),
    ).resolves.toBe(1);
  });

  it("passes activity ids to the PeerDB count query", async () => {
    const query = vi.fn().mockResolvedValue({
      json: vi.fn().mockResolvedValue([{ active_count: 2 }]),
    });
    const client = createMockClickHouseClient(query);

    await countActivePeerDbActivities(client, ["id-1", "id-2"]);

    expect(query).toHaveBeenCalledWith({
      query: expect.stringContaining(
        "coalesce(deleted_at, toDateTime64(0, 6, 'UTC')) = toDateTime64(0, 6, 'UTC')",
      ),
      format: "JSONEachRow",
      query_params: { activityIds: ["id-1", "id-2"] },
    });
  });

  it("returns zero when the count query returns no rows", async () => {
    const client = createMockClickHouseClient(
      vi.fn().mockResolvedValue({
        json: vi.fn().mockResolvedValue([]),
      }),
    );

    await expect(countActivePeerDbActivities(client, ["id-1"])).resolves.toBe(0);
  });

  it("returns zero without querying when no absent activity ids are provided", async () => {
    const query = vi.fn();
    const client = createMockClickHouseClient(query);

    await expect(countProviderAbsentPeerDbActivities(client, [])).resolves.toBe(0);
    expect(query).not.toHaveBeenCalled();
  });

  it("counts provider-absent mirrored activities for the requested ids", async () => {
    const client = createMockClickHouseClient(
      vi.fn().mockResolvedValue({
        json: vi.fn().mockResolvedValue([{ absent_count: 1 }]),
      }),
    );

    await expect(
      countProviderAbsentPeerDbActivities(client, ["00000000-0000-0000-0000-000000000001"]),
    ).resolves.toBe(1);
  });

  it("passes activity ids to the provider-absent PeerDB count query", async () => {
    const query = vi.fn().mockResolvedValue({
      json: vi.fn().mockResolvedValue([{ absent_count: 2 }]),
    });
    const client = createMockClickHouseClient(query);

    await countProviderAbsentPeerDbActivities(client, ["id-1", "id-2"]);

    expect(query).toHaveBeenCalledWith({
      query: expect.stringContaining(
        "coalesce(provider_absent_at, toDateTime64(0, 6, 'UTC')) != toDateTime64(0, 6, 'UTC')",
      ),
      format: "JSONEachRow",
      query_params: { activityIds: ["id-1", "id-2"] },
    });
  });

  it("returns zero when the provider-absent count query returns no rows", async () => {
    const client = createMockClickHouseClient(
      vi.fn().mockResolvedValue({
        json: vi.fn().mockResolvedValue([]),
      }),
    );

    await expect(countProviderAbsentPeerDbActivities(client, ["id-1"])).resolves.toBe(0);
  });

  it("returns immediately when no activity ids need waiting", async () => {
    const query = vi.fn();
    const client = createMockClickHouseClient(query);

    await expect(waitForPeerDbActivityDeletes(client, [])).resolves.toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  it("waits until PeerDB no longer reports deleted activities as active", async () => {
    const client = createMockClickHouseClient(
      vi
        .fn()
        .mockResolvedValueOnce({ json: vi.fn().mockResolvedValue([{ active_count: 1 }]) })
        .mockResolvedValueOnce({ json: vi.fn().mockResolvedValue([{ active_count: 0 }]) }),
    );

    await expect(
      waitForPeerDbActivityDeletes(client, ["00000000-0000-0000-0000-000000000001"], {
        pollIntervalMs: 0,
        timeoutMs: 1_000,
      }),
    ).resolves.toBeUndefined();
  });

  it("deduplicates activity ids while waiting for PeerDB", async () => {
    const query = vi.fn().mockResolvedValue({
      json: vi.fn().mockResolvedValue([{ active_count: 0 }]),
    });
    const client = createMockClickHouseClient(query);

    await waitForPeerDbActivityDeletes(client, ["id-1", "id-1"]);

    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        query_params: { activityIds: ["id-1"] },
      }),
    );
  });

  it("throws when PeerDB deletes are not reflected before timeout", async () => {
    const client = createMockClickHouseClient(
      vi.fn().mockResolvedValue({
        json: vi.fn().mockResolvedValue([{ active_count: 1 }]),
      }),
    );

    await expect(
      waitForPeerDbActivityDeletes(client, ["id-1"], { pollIntervalMs: 0, timeoutMs: 1 }),
    ).rejects.toThrow("Timed out waiting for PeerDB to reflect deletion of 1 activities");
  });

  it("returns immediately when no restored activity ids need waiting", async () => {
    const query = vi.fn();
    const client = createMockClickHouseClient(query);

    await expect(waitForPeerDbActivityRestores(client, [])).resolves.toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  it("waits until PeerDB no longer reports restored activities as provider-absent", async () => {
    const client = createMockClickHouseClient(
      vi
        .fn()
        .mockResolvedValueOnce({ json: vi.fn().mockResolvedValue([{ absent_count: 1 }]) })
        .mockResolvedValueOnce({ json: vi.fn().mockResolvedValue([{ absent_count: 0 }]) }),
    );

    await expect(
      waitForPeerDbActivityRestores(client, ["00000000-0000-0000-0000-000000000001"], {
        pollIntervalMs: 0,
        timeoutMs: 1_000,
      }),
    ).resolves.toBeUndefined();
  });

  it("deduplicates activity ids while waiting for PeerDB restores", async () => {
    const query = vi.fn().mockResolvedValue({
      json: vi.fn().mockResolvedValue([{ absent_count: 0 }]),
    });
    const client = createMockClickHouseClient(query);

    await waitForPeerDbActivityRestores(client, ["id-1", "id-1"]);

    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        query_params: { activityIds: ["id-1"] },
      }),
    );
  });

  it("throws when PeerDB restores are not reflected before timeout", async () => {
    const client = createMockClickHouseClient(
      vi.fn().mockResolvedValue({
        json: vi.fn().mockResolvedValue([{ absent_count: 1 }]),
      }),
    );

    await expect(
      waitForPeerDbActivityRestores(client, ["id-1"], { pollIntervalMs: 0, timeoutMs: 1 }),
    ).rejects.toThrow("Timed out waiting for PeerDB to reflect restoration of 1 activities");
  });

  it("waits until every provider-scoped Postgres source is deleted in ClickHouse", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ json: vi.fn().mockResolvedValue([{ active_count: 3 }]) })
      .mockResolvedValueOnce({ json: vi.fn().mockResolvedValue([{ active_count: 0 }]) });
    const client = createMockClickHouseClient(query);

    await waitForPeerDbProviderDeletes(client, "user-1", "strava", {
      pollIntervalMs: 0,
      timeoutMs: 100,
    });

    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ query_params: { userId: "user-1", providerId: "strava" } }),
    );
    expect(query.mock.calls[0]?.[0].query).toContain("postgres_fitness.daily_metrics FINAL");
    const normalizedQuery = query.mock.calls[0]?.[0].query.replace(/\s+/g, " ");
    for (const table of ["food_entry", "health_event", "clinical_record"]) {
      expect(normalizedQuery).toContain(
        `FROM postgres_fitness.${table} FINAL WHERE id IN (SELECT id FROM postgres_fitness.${table} WHERE user_id = {userId:UUID} AND provider_id = {providerId:String}) ORDER BY _peerdb_version DESC LIMIT 1 BY id`,
      );
    }
  });

  it("returns zero when the provider PeerDB count query returns no rows", async () => {
    const client = createMockClickHouseClient(
      vi.fn().mockResolvedValue({ json: vi.fn().mockResolvedValue([]) }),
    );

    await expect(countActivePeerDbProviderRows(client, "user-1", "strava")).resolves.toBe(0);
  });

  it("honors the provider PeerDB deletion timeout boundary", async () => {
    const query = vi.fn();
    const client = createMockClickHouseClient(query);
    vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(10);

    await expect(
      waitForPeerDbProviderDeletes(client, "user-1", "strava", {
        pollIntervalMs: 0,
        timeoutMs: 10,
      }),
    ).rejects.toThrow("Timed out waiting for PeerDB");
    expect(query).not.toHaveBeenCalled();
  });

  const membershipUserId = "10000000-0000-4000-8000-000000000001";
  const membershipActivityId = "20000000-0000-4000-8000-000000000001";
  const membershipGroupId = "30000000-0000-4000-8000-000000000001";
  const membershipFormerGroupId = "30000000-0000-4000-8000-000000000002";
  const membershipGroupOnlyId = "30000000-0000-4000-8000-000000000001";

  function createMembershipClient(chRowsByPoll: unknown[][]) {
    const query = vi.fn();
    for (const rows of chRowsByPoll) {
      query.mockResolvedValueOnce({ json: vi.fn().mockResolvedValue(rows) });
    }
    return { query, client: createMockClickHouseClient(query) };
  }

  it("resolves membership immediately when live CH rows exactly match owned live PG rows", async () => {
    const execute = vi
      .fn()
      .mockResolvedValue([{ id: membershipActivityId, group_id: membershipGroupId }]);
    const { query, client } = createMembershipClient([
      [{ id: membershipActivityId, group_id: membershipGroupId }],
    ]);

    await expect(
      waitForPeerDbActivityMembership(
        client,
        { execute },
        membershipUserId,
        [membershipActivityId, membershipActivityId, membershipGroupId],
        { pollIntervalMs: 0, timeoutMs: 1_000 },
      ),
    ).resolves.toBeUndefined();

    expect(execute).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "JSONEachRow",
        query_params: {
          userId: membershipUserId,
          activityIds: [membershipActivityId, membershipGroupId],
        },
      }),
    );
    expect(query.mock.calls[0]?.[0].query).toContain("postgres_fitness.activity FINAL");
    expect(query.mock.calls[0]?.[0].query).toContain("_peerdb_is_deleted = 0");
    expect(query.mock.calls[0]?.[0].query).toContain("user_id = {userId:UUID}");
    expect(query.mock.calls[0]?.[0].query).toContain("id IN {activityIds:Array(UUID)}");
    expect(query.mock.calls[0]?.[0].query).not.toContain("toString(id)");
  });

  it("does not query either database for membership when no activity ids are provided", async () => {
    const execute = vi.fn();
    const query = vi.fn();
    const client = createMockClickHouseClient(query);

    await expect(
      waitForPeerDbActivityMembership(client, { execute }, membershipUserId, []),
    ).resolves.toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("defers membership readiness while the mirror still shows the former group", async () => {
    const execute = vi
      .fn()
      .mockResolvedValue([{ id: membershipActivityId, group_id: membershipGroupId }]);
    const { query, client } = createMembershipClient([
      [{ id: membershipActivityId, group_id: membershipFormerGroupId }],
      [{ id: membershipActivityId, group_id: membershipGroupId }],
    ]);

    await expect(
      waitForPeerDbActivityMembership(
        client,
        { execute },
        membershipUserId,
        [membershipActivityId],
        { pollIntervalMs: 0, timeoutMs: 1_000 },
      ),
    ).resolves.toBeUndefined();

    expect(execute).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("follows a superseding PG assignment instead of waiting for the original group", async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ id: membershipActivityId, group_id: membershipFormerGroupId }])
      .mockResolvedValue([{ id: membershipActivityId, group_id: membershipGroupId }]);
    const { client } = createMembershipClient([
      [{ id: membershipActivityId, group_id: membershipGroupId }],
      [{ id: membershipActivityId, group_id: membershipGroupId }],
    ]);

    await expect(
      waitForPeerDbActivityMembership(
        client,
        { execute },
        membershipUserId,
        [membershipActivityId],
        { pollIntervalMs: 0, timeoutMs: 1_000 },
      ),
    ).resolves.toBeUndefined();

    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("waits for a stale live mirror row with no live PG row to disappear", async () => {
    const execute = vi.fn().mockResolvedValue([]);
    const { client } = createMembershipClient([
      [{ id: membershipGroupOnlyId, group_id: membershipGroupOnlyId }],
      [],
    ]);

    await expect(
      waitForPeerDbActivityMembership(
        client,
        { execute },
        membershipUserId,
        [membershipGroupOnlyId],
        { pollIntervalMs: 0, timeoutMs: 1_000 },
      ),
    ).resolves.toBeUndefined();

    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("resolves when neither PG nor the mirror has a live row for a group-only identifier", async () => {
    const execute = vi.fn().mockResolvedValue([]);
    const { client } = createMembershipClient([[]]);

    await expect(
      waitForPeerDbActivityMembership(
        client,
        { execute },
        membershipUserId,
        [membershipGroupOnlyId],
        { pollIntervalMs: 0, timeoutMs: 1_000 },
      ),
    ).resolves.toBeUndefined();
  });

  it("times out when mirror membership never matches current PG membership", async () => {
    const execute = vi
      .fn()
      .mockResolvedValue([{ id: membershipActivityId, group_id: membershipGroupId }]);
    const query = vi.fn().mockResolvedValue({
      json: vi
        .fn()
        .mockResolvedValue([{ id: membershipActivityId, group_id: membershipFormerGroupId }]),
    });
    const client = createMockClickHouseClient(query);

    await expect(
      waitForPeerDbActivityMembership(
        client,
        { execute },
        membershipUserId,
        [membershipActivityId],
        { pollIntervalMs: 0, timeoutMs: 1 },
      ),
    ).rejects.toThrow("Timed out waiting for PeerDB to reflect activity membership");
  });

  it("rejects malformed ClickHouse membership rows instead of treating them as ready", async () => {
    const execute = vi
      .fn()
      .mockResolvedValue([{ id: membershipActivityId, group_id: membershipGroupId }]);
    const { client } = createMembershipClient([[{ id: 42, group_id: membershipGroupId }]]);

    await expect(
      waitForPeerDbActivityMembership(
        client,
        { execute },
        membershipUserId,
        [membershipActivityId],
        { pollIntervalMs: 0, timeoutMs: 1_000 },
      ),
    ).rejects.toThrow();
  });

  it("distinguishes a null mirror group from a zero-UUID group", async () => {
    const zeroUuid = "00000000-0000-0000-0000-000000000000";
    const execute = vi.fn().mockResolvedValue([{ id: membershipActivityId, group_id: zeroUuid }]);
    const { client } = createMembershipClient([
      [{ id: membershipActivityId, group_id: null }],
      [{ id: membershipActivityId, group_id: zeroUuid }],
    ]);

    await expect(
      waitForPeerDbActivityMembership(
        client,
        { execute },
        membershipUserId,
        [membershipActivityId],
        { pollIntervalMs: 0, timeoutMs: 1_000 },
      ),
    ).resolves.toBeUndefined();

    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("treats a null or zero-UUID mirror group as absent rather than matching PG", async () => {
    const execute = vi
      .fn()
      .mockResolvedValue([{ id: membershipActivityId, group_id: membershipGroupId }]);
    const { client } = createMembershipClient([
      [{ id: membershipActivityId, group_id: null }],
      [{ id: membershipActivityId, group_id: "00000000-0000-0000-0000-000000000000" }],
      [{ id: membershipActivityId, group_id: membershipGroupId }],
    ]);

    await expect(
      waitForPeerDbActivityMembership(
        client,
        { execute },
        membershipUserId,
        [membershipActivityId],
        { pollIntervalMs: 0, timeoutMs: 1_000 },
      ),
    ).resolves.toBeUndefined();

    expect(execute).toHaveBeenCalledTimes(3);
  });

  it("accepts PostgreSQL UUIDs with non-RFC variant bits from PG and the mirror", async () => {
    const nonRfcActivityId = "20000000-0000-0000-0000-000000000001";
    const nonRfcGroupId = "30000000-0000-0000-0000-000000000001";
    const execute = vi.fn().mockResolvedValue([{ id: nonRfcActivityId, group_id: nonRfcGroupId }]);
    const { client } = createMembershipClient([
      [{ id: nonRfcActivityId, group_id: nonRfcGroupId }],
    ]);

    await expect(
      waitForPeerDbActivityMembership(client, { execute }, membershipUserId, [nonRfcActivityId], {
        pollIntervalMs: 0,
        timeoutMs: 1_000,
      }),
    ).resolves.toBeUndefined();

    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("waits for the configured interval before polling provider PeerDB deletes again", async () => {
    vi.useFakeTimers();
    const query = vi
      .fn()
      .mockResolvedValueOnce({ json: vi.fn().mockResolvedValue([{ active_count: 1 }]) })
      .mockResolvedValueOnce({ json: vi.fn().mockResolvedValue([{ active_count: 0 }]) });
    const client = createMockClickHouseClient(query);

    const waitPromise = waitForPeerDbProviderDeletes(client, "user-1", "strava", {
      pollIntervalMs: 25,
      timeoutMs: 100,
    });
    await vi.advanceTimersByTimeAsync(24);
    expect(query).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(waitPromise).resolves.toBeUndefined();
    expect(query).toHaveBeenCalledTimes(2);
  });
});
