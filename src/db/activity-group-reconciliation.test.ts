import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import { reconcileActivityGroups } from "./activity-group-reconciliation.ts";

const userId = "10000000-0000-4000-8000-000000000001";
const first = "20000000-0000-4000-8000-000000000001";
const second = "20000000-0000-4000-8000-000000000002";
const group = "30000000-0000-4000-8000-000000000001";
const newerGroup = "30000000-0000-4000-8000-000000000002";
const createdAt = "2026-09-01T10:00:00Z";

function memberRow(id: string, groupId = group, anchorId = first) {
  return {
    id,
    group_id: groupId,
    created_at: createdAt,
    group_created_at: createdAt,
    anchor_activity_id: anchorId,
    confirmed_recording_activity_id: null,
    manual_merge_canonical_type: null,
    overlapping_activity_ids: [],
    manual_merge: false,
    manual_merge_anchor_id: anchorId,
  };
}

function databaseWithRows(responses: unknown[][]) {
  const execute = vi.fn(async (_query: SQL) => responses.shift() ?? []);
  return {
    execute,
    queries: () => execute.mock.calls.map(([query]) => new PgDialect().sqlToQuery(query)),
  };
}

describe("activity group reconciliation adapter", () => {
  it("accepts PostgreSQL UUID identities without RFC version bits", async () => {
    const postgresId = "00000000-0000-0000-0000-000000000001";
    const database = databaseWithRows([[], [memberRow(postgresId, postgresId, postgresId)], []]);
    await expect(reconcileActivityGroups(database, postgresId)).resolves.toBeUndefined();
    expect(database.queries().filter((query) => /INSERT|UPDATE/.test(query.sql))).toEqual([]);
  });

  it("translates stored member and oldest-anchor metadata into durable merge decisions", async () => {
    const responses: unknown[][] = [
      [],
      [
        {
          id: first,
          group_id: group,
          created_at: createdAt,
          group_created_at: createdAt,
          anchor_activity_id: first,
          confirmed_recording_activity_id: null,
          manual_merge_canonical_type: null,
          overlapping_activity_ids: [second],
          manual_merge: false,
          manual_merge_anchor_id: first,
        },
        {
          id: second,
          group_id: newerGroup,
          created_at: "2026-09-02T10:00:00Z",
          group_created_at: "2026-09-02T10:00:00Z",
          anchor_activity_id: second,
          confirmed_recording_activity_id: null,
          manual_merge_canonical_type: null,
          overlapping_activity_ids: [],
          manual_merge: false,
          manual_merge_anchor_id: second,
        },
      ],
      [],
    ];
    const execute = vi.fn(async (_query: SQL) => responses.shift() ?? []);
    await reconcileActivityGroups({ execute }, userId);
    const calls = execute.mock.calls.map((call) => new PgDialect().sqlToQuery(call[0]));
    expect(calls.find((call) => call.sql.includes("UPDATE fitness.activity"))?.params).toEqual([
      group,
      userId,
      first,
      second,
      group,
    ]);
    expect(
      calls.find((call) => call.sql.includes("INSERT INTO fitness.activity_group_alias"))?.params,
    ).toEqual([newerGroup, group, userId]);
  });

  it("preserves a manual merge when reconciliation joins it to an overlapping activity", async () => {
    const database = databaseWithRows([
      [],
      [
        {
          ...memberRow(first),
          manual_merge: true,
          manual_merge_anchor_id: first,
        },
        {
          ...memberRow(second),
          manual_merge: true,
          manual_merge_anchor_id: first,
          overlapping_activity_ids: [newerGroup],
        },
        {
          ...memberRow(newerGroup, newerGroup, newerGroup),
          created_at: "2026-09-03T10:00:00Z",
          group_created_at: "2026-09-03T10:00:00Z",
          overlapping_activity_ids: [second],
        },
      ],
      [],
    ]);
    await reconcileActivityGroups(database, userId);
    const calls = database.queries();
    expect(
      calls.find((call) => call.sql.includes("UPDATE fitness.activity_group SET manual_merge"))
        ?.params,
    ).toEqual([group]);
    expect(
      calls.find((call) => call.sql.includes("INSERT INTO fitness.activity_group_alias"))?.params,
    ).toEqual([newerGroup, group, userId]);
    expect(calls.some((call) => call.sql.includes("INSERT INTO fitness.activity_group ("))).toBe(
      false,
    );
  });

  it("persists the manual merge marker for a single active member", async () => {
    const database = databaseWithRows([
      [],
      [
        { ...memberRow(first), manual_merge: true },
        { ...memberRow(second, newerGroup, second), created_at: "2026-09-02T10:00:00Z" },
      ],
      [],
    ]);
    await reconcileActivityGroups(database, userId);
    const markerUpdates = database
      .queries()
      .filter((query) => query.sql.includes("UPDATE fitness.activity_group SET manual_merge"));
    expect(markerUpdates).toHaveLength(1);
    expect(markerUpdates[0]?.params).toEqual([group]);
  });

  it("propagates storage failures before applying membership writes", async () => {
    const error = new Error("database unavailable");
    const execute = vi.fn().mockRejectedValue(error);
    await expect(reconcileActivityGroups({ execute }, userId)).rejects.toBe(error);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("creates a split group before assigning its members", async () => {
    const database = databaseWithRows([
      [],
      [memberRow(first), memberRow(second)],
      [],
      [{ id: newerGroup }],
    ]);
    await reconcileActivityGroups(database, userId);
    const writes = database.queries().filter((query) => /INSERT|UPDATE/.test(query.sql));
    expect(writes.map((query) => query.params)).toEqual([
      [userId, second],
      [newerGroup, userId, second, newerGroup],
    ]);
    expect(writes[0]?.sql).toContain("INSERT INTO fitness.activity_group");
    expect(writes[1]?.sql).toContain("UPDATE fitness.activity");
  });

  it("fails a split without changing membership when group allocation returns no identity", async () => {
    const database = databaseWithRows([[], [memberRow(first), memberRow(second)], [], []]);
    await expect(reconcileActivityGroups(database, userId)).rejects.toThrow(
      "Activity group insert did not return an ID",
    );
    expect(database.queries().filter((query) => query.sql.includes("UPDATE"))).toEqual([]);
  });

  it("avoids rewriting already reconciled memberships", async () => {
    const database = databaseWithRows([[], [memberRow(first)], []]);
    await reconcileActivityGroups(database, userId);
    expect(database.queries().filter((query) => /INSERT|UPDATE/.test(query.sql))).toEqual([]);
  });

  it("resolves a historical alias chain to its terminal group before assigning membership", async () => {
    const terminal = "30000000-0000-4000-8000-000000000003";
    const database = databaseWithRows([
      [],
      [memberRow(first)],
      [
        { alias_id: group, group_id: newerGroup },
        { alias_id: newerGroup, group_id: terminal },
      ],
    ]);
    await reconcileActivityGroups(database, userId);
    expect(
      database.queries().find((query) => query.sql.includes("UPDATE fitness.activity"))?.params,
    ).toEqual([terminal, userId, first, terminal]);
  });

  it("rejects stored alias cycles without changing membership", async () => {
    const database = databaseWithRows([
      [],
      [memberRow(first)],
      [
        { alias_id: group, group_id: newerGroup },
        { alias_id: newerGroup, group_id: group },
      ],
    ]);
    await expect(reconcileActivityGroups(database, userId)).rejects.toThrow(
      "Activity group alias cycle",
    );
    expect(database.queries().filter((query) => /INSERT|UPDATE/.test(query.sql))).toEqual([]);
  });

  it("transfers a single manual merge classification to the consolidation target", async () => {
    const database = databaseWithRows([
      [],
      [
        { ...memberRow(first), overlapping_activity_ids: [second] },
        {
          ...memberRow(second, newerGroup, second),
          created_at: "2026-09-02T10:00:00Z",
          group_created_at: "2026-09-02T10:00:00Z",
          manual_merge_canonical_type: "stretching",
        },
      ],
      [],
    ]);
    await reconcileActivityGroups(database, userId);
    const calls = database.queries();
    expect(
      calls.find((call) => call.sql.includes("SET manual_merge_canonical_type"))?.params,
    ).toEqual(["stretching", userId, group]);
    expect(calls.some((call) => call.sql.includes("v_activity_group"))).toBe(false);
  });

  it("transfers a confirmed original only when the group view still lists it as a member", async () => {
    const database = databaseWithRows([
      [],
      [
        {
          ...memberRow(first),
          confirmed_recording_activity_id: first,
          overlapping_activity_ids: [second],
        },
        {
          ...memberRow(second, newerGroup, second),
          created_at: "2026-09-02T10:00:00Z",
          group_created_at: "2026-09-02T10:00:00Z",
        },
      ],
      [],
      [{ confirmed_recording_activity_id: first }, { confirmed_recording_activity_id: null }],
    ]);
    await reconcileActivityGroups(database, userId);
    const calls = database.queries();
    expect(calls.some((call) => call.sql.includes("v_activity_group"))).toBe(true);
    expect(
      calls.find((call) => call.sql.includes("SET confirmed_recording_activity_id"))?.params,
    ).toEqual([first, userId, group]);
  });

  it("skips a confirmed original the group view no longer lists as a member", async () => {
    const database = databaseWithRows([
      [],
      [
        {
          ...memberRow(first),
          confirmed_recording_activity_id: first,
          overlapping_activity_ids: [second],
        },
        {
          ...memberRow(second, newerGroup, second),
          created_at: "2026-09-02T10:00:00Z",
          group_created_at: "2026-09-02T10:00:00Z",
        },
      ],
      [],
      // The superseded revision projects no effective confirmed ID.
      [{ confirmed_recording_activity_id: null }, { confirmed_recording_activity_id: null }],
    ]);
    await reconcileActivityGroups(database, userId);
    const calls = database.queries();
    expect(calls.some((call) => call.sql.includes("v_activity_group"))).toBe(true);
    expect(calls.some((call) => call.sql.includes("SET confirmed_recording_activity_id"))).toBe(
      false,
    );
    // Membership still consolidates.
    expect(
      calls.find((call) => call.sql.includes("UPDATE fitness.activity SET group_id"))?.params,
    ).toEqual([group, userId, first, second, group]);
  });

  it("transfers a unique stored confirmed original after alias consolidation", async () => {
    const storedId = "20000000-0000-4000-8000-000000000003";
    const database = databaseWithRows([
      [],
      [
        {
          ...memberRow(first),
          created_at: "2026-09-01T09:00:00Z",
          group_created_at: "2026-09-01T09:00:00Z",
        },
        {
          ...memberRow(second, newerGroup, second),
          created_at: "2026-09-01T11:00:00Z",
          group_created_at: "2026-09-01T11:00:00Z",
          confirmed_recording_activity_id: storedId,
          overlapping_activity_ids: [first],
        },
      ],
      [],
      // Component membership update for the active imported member.
      [],
      // Stored candidate on the alias source group.
      [{ group_id: newerGroup, confirmed_recording_activity_id: storedId }],
      // Alias membership, alias rewrite, and alias insert writes.
      [],
      [],
      [],
      [{ member_activity_ids: [first, second, storedId] }],
    ]);
    await reconcileActivityGroups(database, userId);
    const calls = database.queries();
    const aliasMoveIndex = calls.findIndex(
      (call) =>
        call.sql.includes("UPDATE fitness.activity SET group_id") && call.params[2] === newerGroup,
    );
    const servingIndex = calls.findIndex((call) => call.sql.includes("member_activity_ids"));
    const transferIndex = calls.findIndex((call) =>
      call.sql.includes("SET confirmed_recording_activity_id"),
    );
    expect(aliasMoveIndex).toBeGreaterThanOrEqual(0);
    expect(servingIndex).toBeGreaterThan(aliasMoveIndex);
    expect(transferIndex).toBeGreaterThan(servingIndex);
    expect(calls[transferIndex]?.params).toEqual([storedId, userId, group]);
    // The stored candidate must still belong to the alias source group; a
    // restore after the snapshot must not drop it, so capture does not
    // re-check provider absence.
    const captureCall = calls.find((call) => call.sql.includes("a.group_id = g.id"));
    expect(captureCall?.sql).toContain("a.user_id = g.user_id");
    expect(captureCall?.sql).toContain("a.deleted_at IS NULL");
    expect(captureCall?.sql).not.toContain("a.provider_absent_at IS NOT NULL");
  });

  it("does not choose a stored confirmed original when aliases to one target are ambiguous", async () => {
    const storedId = "20000000-0000-4000-8000-000000000003";
    const otherStoredId = "20000000-0000-4000-8000-000000000004";
    const third = "20000000-0000-4000-8000-000000000005";
    const thirdGroup = "30000000-0000-4000-8000-000000000003";
    const database = databaseWithRows([
      [],
      [
        {
          ...memberRow(first),
          created_at: "2026-09-01T09:00:00Z",
          group_created_at: "2026-09-01T09:00:00Z",
        },
        {
          ...memberRow(second, newerGroup, second),
          created_at: "2026-09-01T11:00:00Z",
          group_created_at: "2026-09-01T11:00:00Z",
          confirmed_recording_activity_id: storedId,
          overlapping_activity_ids: [first],
        },
        {
          ...memberRow(third, thirdGroup, third),
          created_at: "2026-09-01T12:00:00Z",
          group_created_at: "2026-09-01T12:00:00Z",
          confirmed_recording_activity_id: otherStoredId,
          overlapping_activity_ids: [first],
        },
      ],
      [],
      // Component membership update.
      [],
      [
        { group_id: newerGroup, confirmed_recording_activity_id: storedId },
        { group_id: thirdGroup, confirmed_recording_activity_id: otherStoredId },
      ],
      // Alias membership, alias rewrite, and alias insert writes for both aliases.
      [],
      [],
      [],
      [],
      [],
      [],
      // Both candidates still serve the target, so the choice stays ambiguous.
      [{ member_activity_ids: [first, second, storedId, otherStoredId] }],
    ]);
    await reconcileActivityGroups(database, userId);
    const calls = database.queries();
    expect(calls.some((call) => call.sql.includes("SET confirmed_recording_activity_id"))).toBe(
      false,
    );
    expect(calls.some((call) => call.sql.includes("member_activity_ids"))).toBe(true);
  });

  it("transfers the serving stored candidate when a superseded candidate also aliases to the target", async () => {
    const storedId = "20000000-0000-4000-8000-000000000003";
    const supersededId = "20000000-0000-4000-8000-000000000004";
    const third = "20000000-0000-4000-8000-000000000005";
    const thirdGroup = "30000000-0000-4000-8000-000000000003";
    const database = databaseWithRows([
      [],
      [
        {
          ...memberRow(first),
          created_at: "2026-09-01T09:00:00Z",
          group_created_at: "2026-09-01T09:00:00Z",
        },
        {
          ...memberRow(second, newerGroup, second),
          created_at: "2026-09-01T11:00:00Z",
          group_created_at: "2026-09-01T11:00:00Z",
          confirmed_recording_activity_id: storedId,
          overlapping_activity_ids: [first],
        },
        {
          ...memberRow(third, thirdGroup, third),
          created_at: "2026-09-01T12:00:00Z",
          group_created_at: "2026-09-01T12:00:00Z",
          confirmed_recording_activity_id: supersededId,
          overlapping_activity_ids: [first],
        },
      ],
      [],
      // Component membership update.
      [],
      [
        { group_id: newerGroup, confirmed_recording_activity_id: storedId },
        { group_id: thirdGroup, confirmed_recording_activity_id: supersededId },
      ],
      // Alias membership, alias rewrite, and alias insert writes for both aliases.
      [],
      [],
      [],
      [],
      [],
      [],
      // The superseded candidate is absent from the serving projection.
      [{ member_activity_ids: [first, second, third, storedId] }],
    ]);
    await reconcileActivityGroups(database, userId);
    const calls = database.queries();
    expect(
      calls.find((call) => call.sql.includes("SET confirmed_recording_activity_id"))?.params,
    ).toEqual([storedId, userId, group]);
  });

  it("rejects a merge that would close an existing alias chain", async () => {
    const database = databaseWithRows([
      [],
      [
        { ...memberRow(first), overlapping_activity_ids: [second] },
        {
          ...memberRow(second, newerGroup, second),
          created_at: "2026-09-02T10:00:00Z",
          group_created_at: "2026-09-02T10:00:00Z",
          overlapping_activity_ids: [first],
        },
      ],
      [{ alias_id: group, group_id: newerGroup }],
    ]);
    await expect(reconcileActivityGroups(database, userId)).rejects.toThrow(
      "Activity group merge would create an alias cycle",
    );
  });
});
