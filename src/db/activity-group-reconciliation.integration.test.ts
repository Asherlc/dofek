import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createProcessingOperation,
  recordRelationalCanonicalCommits,
} from "../processing/processing-event-store.ts";
import { reconcileActivityGroups } from "./activity-group-reconciliation.ts";
import { persistClimbingLogSnapshot } from "./climbing-log-snapshot.ts";
import { persistClimbingLogEntries } from "./climbing-log-sync.ts";
import { setupTestDatabase, type TestContext } from "./test-helpers.ts";
import { executeWithSchema } from "./typed-sql.ts";

describe("transactional activity group reconciliation", () => {
  let context: TestContext;
  let userId: string;

  beforeAll(async () => {
    context = await setupTestDatabase();
    await context.db.execute(sql`INSERT INTO fitness.provider (id, name)
      VALUES ('group-test-a', 'Group A'), ('group-test-b', 'Group B'),
        ('whoop', 'WHOOP'), ('strava', 'Strava'), ('peloton', 'Peloton')
      ON CONFLICT (id) DO NOTHING`);
  }, 120_000);
  afterAll(async () => {
    await context?.cleanup();
  });
  beforeEach(async () => {
    userId = randomUUID();
    await context.db.execute(sql`INSERT INTO fitness.user_profile (id, name)
      VALUES (${userId}, 'Activity group test')`);
  });

  async function activity(
    provider = "group-test-a",
    start = "2026-09-01T08:00:00Z",
    end = "2026-09-01T09:00:00Z",
    created = "2026-09-01T10:00:00Z",
    canonicalType = "cycling",
  ) {
    const id = randomUUID();
    const groupId = randomUUID();
    await context.db.execute(sql`INSERT INTO fitness.activity
      (id, group_id, user_id, provider_id, external_id, canonical_type, provider_type, started_at, ended_at, created_at)
      VALUES (${id}, ${groupId}, ${userId}, ${provider}, ${id}, ${canonicalType}, ${canonicalType}, ${start}, ${end}, ${created})`);
    return { id, groupId };
  }
  async function sourcedActivity(options: {
    provider?: string;
    start?: string;
    end?: string | null;
    created?: string;
    canonicalType?: "yoga" | "stretching";
    sourceName?: string | null;
    name?: string | null;
    raw?: Record<string, unknown>;
  }) {
    const id = randomUUID();
    const groupId = randomUUID();
    const canonicalType = options.canonicalType ?? "yoga";
    await context.db.execute(sql`INSERT INTO fitness.activity
      (id, group_id, user_id, provider_id, external_id, canonical_type, provider_type, started_at, ended_at, created_at, source_name, name, raw)
      VALUES (${id}, ${groupId}, ${userId}, ${options.provider ?? "group-test-a"}, ${id}, ${canonicalType}, ${canonicalType}, ${options.start ?? "2026-09-01T08:00:00Z"}, ${options.end === undefined ? "2026-09-01T08:06:00Z" : options.end}, ${options.created ?? "2026-09-01T10:00:00Z"}, ${options.sourceName ?? null}, ${options.name ?? null}, ${JSON.stringify(options.raw ?? {})}::jsonb)`);
    return { id, groupId };
  }
  const recordingRaw = (protocolType?: string) => ({
    sourceBundle: "com.synthetic.alpha",
    ...(protocolType ? { metadata: { protocolType } } : {}),
  });
  const malformedRecordingRaw = {
    sourceBundle: "com.synthetic.alpha",
    sourceName: 42,
    protocolType: "prewod",
    metadata: { protocolType: 42 },
  };
  const malformedImportedRaw = {
    sourceName: 42,
    protocolType: "activation",
    metadata: { protocolType: 42 },
  };
  const expectSeparate = async (first: { id: string }, second: { id: string }) => {
    expect((await membership(first.id))[0]?.group_id).not.toBe(
      (await membership(second.id))[0]?.group_id,
    );
  };
  const reconcile = () =>
    context.db.transaction((transaction) => reconcileActivityGroups(transaction, userId));
  const membership = (id: string) =>
    context.db.execute(sql`SELECT group_id FROM fitness.activity WHERE id = ${id}`);
  const aliases = () =>
    context.db.execute(
      sql`SELECT alias_id, group_id, reason FROM fitness.activity_group_alias WHERE user_id = ${userId} ORDER BY alias_id`,
    );

  async function point(time: string, externalId = randomUUID()) {
    await persistClimbingLogEntries(context.db, {
      userId,
      providerId: "group-test-a",
      entries: [{ externalId, activityObservation: { recordedAt: time }, attempts: [] }],
    });
    const [row] = await context.db.execute<{ id: string; group_id: string }>(sql`
      SELECT id, group_id FROM fitness.activity
      WHERE user_id = ${userId} AND provider_id = 'group-test-a' AND external_id = ${externalId}`);
    if (!row) throw new Error("Expected observation point");
    return { id: row.id, groupId: row.group_id, externalId, time };
  }

  it("connects the Kaya–WHOOP–Kilter incident through the actual activity canonical commit", async () => {
    const kaya = await activity(
      "group-test-b",
      "2026-11-10T01:28:42Z",
      "2026-11-10T01:44:17Z",
      undefined,
      "climbing",
    );
    const whoop = await activity(
      "whoop",
      "2026-11-10T00:48:00.490Z",
      "2026-11-10T01:48:59.410Z",
      "2026-09-02T10:00:00Z",
      "climbing",
    );
    const first = await point("2026-11-10T01:48:51.544Z");
    const second = await point("2026-11-10T01:53:24.245Z");
    const operation = await createProcessingOperation(context.db, {
      userId,
      providerId: "group-test-a",
      kind: "provider_sync",
      datasetKeys: ["activity"],
    });
    await recordRelationalCanonicalCommits(context.db, {
      operationId: operation.id,
      datasetKeys: ["activity"],
      idempotencyKey: "incident-source-logs",
    });
    for (const member of [kaya, whoop, first, second])
      expect(await membership(member.id)).toEqual([{ group_id: kaya.groupId }]);
    expect(
      await context.db.execute(sql`SELECT id FROM fitness.v_activity WHERE user_id = ${userId}`),
    ).toEqual([{ id: kaya.groupId }]);
  });

  it.each(["2026-09-01T08:00:00Z", "2026-09-01T09:00:00Z"])(
    "connects a point at the inclusive recording boundary %s",
    async (time) => {
      const workout = await activity("group-test-b", undefined, undefined, undefined, "climbing");
      const observation = await point(time);
      await reconcile();
      expect(await membership(observation.id)).toEqual([{ group_id: workout.groupId }]);
    },
  );

  it.each(["2026-09-01T07:59:59.999Z", "2026-09-01T09:00:00.001Z"])(
    "keeps a point outside the recorded interval separate: %s",
    async (time) => {
      const workout = await activity("group-test-b", undefined, undefined, undefined, "climbing");
      const observation = await point(time);
      await reconcile();
      expect(await membership(observation.id)).toEqual([{ group_id: observation.groupId }]);
      expect(await membership(workout.id)).toEqual([{ group_id: workout.groupId }]);
    },
  );

  it("does not connect through an unobserved gap surrounding a short workout", async () => {
    const workout = await activity(
      "group-test-b",
      "2026-09-01T08:03:00Z",
      "2026-09-01T08:04:00Z",
      undefined,
      "climbing",
    );
    const first = await point("2026-09-01T08:00:00Z");
    const second = await point("2026-09-01T08:08:00Z");
    await reconcile();
    expect(await membership(first.id)).toEqual([{ group_id: first.groupId }]);
    expect(await membership(second.id)).toEqual([{ group_id: first.groupId }]);
    expect(await membership(workout.id)).toEqual([{ group_id: workout.groupId }]);
  });

  it("does not turn a singleton into a one-hour interval", async () => {
    const workout = await activity(
      "group-test-b",
      "2026-09-01T08:30:00Z",
      "2026-09-01T08:45:00Z",
      undefined,
      "climbing",
    );
    const observation = await point("2026-09-01T08:00:00Z");
    await reconcile();
    expect(await membership(observation.id)).toEqual([{ group_id: observation.groupId }]);
    expect(await membership(workout.id)).toEqual([{ group_id: workout.groupId }]);
  });

  it("requires an active climbing recording with a real end and the same owner", async () => {
    const cycling = await activity();
    const noEnd = await activity("group-test-b", undefined, undefined, undefined, "climbing");
    const deleted = await activity("group-test-b", undefined, undefined, undefined, "climbing");
    const absent = await activity("whoop", undefined, undefined, undefined, "climbing");
    await context.db.execute(
      sql`UPDATE fitness.activity SET ended_at = NULL WHERE id = ${noEnd.id}`,
    );
    await context.db.execute(
      sql`UPDATE fitness.activity SET deleted_at = NOW() WHERE id = ${deleted.id}`,
    );
    await context.db.execute(
      sql`UPDATE fitness.activity SET provider_absent_at = NOW() WHERE id = ${absent.id}`,
    );
    const owner = userId;
    userId = randomUUID();
    await context.db.execute(
      sql`INSERT INTO fitness.user_profile (id, name) VALUES (${userId}, 'Other owner')`,
    );
    const otherOwner = await activity("group-test-b", undefined, undefined, undefined, "climbing");
    userId = owner;
    const observation = await point("2026-09-01T08:05:00Z");
    await reconcile();
    expect(await membership(observation.id)).toEqual([{ group_id: observation.groupId }]);
    for (const record of [cycling, noEnd])
      expect((await membership(record.id))[0]?.group_id).not.toBe(observation.groupId);
    for (const record of [deleted, absent, otherOwner])
      expect(await membership(record.id)).toEqual([{ group_id: record.groupId }]);
  });

  it("preserves raw and group links through late history, bridges, deletion, absence and restoration", async () => {
    const first = await point("2026-09-01T08:00:00Z");
    const second = await point("2026-09-01T08:18:00Z");
    await reconcile();
    expect(await membership(second.id)).toEqual([{ group_id: second.groupId }]);
    const bridge = await point("2026-09-01T08:09:00Z");
    const earlier = await point("2026-09-01T07:55:00Z");
    await reconcile();
    const afterMerge = await aliases();
    expect(afterMerge).toContainEqual(
      expect.objectContaining({ alias_id: second.groupId, group_id: first.groupId }),
    );
    for (const member of [first, second, bridge, earlier])
      expect(await membership(member.id)).toEqual([{ group_id: first.groupId }]);
    await reconcile();
    expect(await aliases()).toEqual(afterMerge);
    await context.db.execute(
      sql`UPDATE fitness.activity SET deleted_at = NOW() WHERE id = ${bridge.id}`,
    );
    await reconcile();
    const [split] = await membership(second.id);
    expect(split?.group_id).not.toBe(first.groupId);
    await context.db.execute(
      sql`UPDATE fitness.activity SET deleted_at = NULL WHERE id = ${bridge.id}`,
    );
    await reconcile();
    const snapshot = async (members: (typeof first)[]) => {
      await persistClimbingLogSnapshot(context.db, {
        userId,
        providerId: "group-test-a",
        entries: members.map((member) => ({
          externalId: member.externalId,
          activityObservation: { recordedAt: member.time },
          attempts: [],
        })),
      });
      await reconcile();
    };
    await snapshot([first, second, earlier]);
    expect((await membership(second.id))[0]?.group_id).not.toBe(first.groupId);
    await snapshot([first, second, bridge, earlier]);
    for (const member of [first, second, bridge, earlier])
      expect(await membership(member.id)).toEqual([{ group_id: first.groupId }]);
    expect(await aliases()).toContainEqual(
      expect.objectContaining({ alias_id: second.groupId, group_id: first.groupId }),
    );
  });

  it("matches a propagated WHOOP identity despite changed timing and activity type", async () => {
    const original = await activity("whoop", undefined, undefined, undefined, "climbing");
    const copy = await activity(
      "peloton",
      "2026-09-01T12:00:00Z",
      "2026-09-01T12:25:00Z",
      "2026-09-02T10:00:00Z",
      "cardio",
    );
    await context.db.execute(sql`UPDATE fitness.activity SET external_id = ${original.id.replaceAll("-", "")},
      raw = '{"platform":"whoop","deviceType":"whoop"}' WHERE id = ${copy.id}`);

    await reconcile();

    expect(await membership(copy.id)).toEqual([{ group_id: original.groupId }]);
    const [resolved] = await context.db.execute(sql`SELECT primary_activity_id, primary_provider_id
      FROM fitness.v_activity WHERE id = ${original.groupId}`);
    expect(resolved).toEqual({ primary_activity_id: original.id, primary_provider_id: "whoop" });
  });

  it.each([
    { platform: "home_bike", deviceType: "bike" },
    { platform: "whoop", deviceType: "bike" },
  ])(
    "keeps an unrelated Peloton ID separate when provenance is $platform / $deviceType",
    async (raw) => {
      const original = await activity("whoop", undefined, undefined, undefined, "climbing");
      const copy = await activity(
        "peloton",
        "2026-09-01T08:00:00Z",
        "2026-09-01T08:25:00Z",
        "2026-09-02T10:00:00Z",
        "cardio",
      );
      await context.db.execute(sql`UPDATE fitness.activity SET external_id = ${original.id.replaceAll("-", "")},
      raw = ${JSON.stringify(raw)}::jsonb WHERE id = ${copy.id}`);
      await reconcile();
      expect(await membership(copy.id)).toEqual([{ group_id: copy.groupId }]);
    },
  );

  it("keeps disjoint manually merged members together after reconciliation", async () => {
    const first = await activity("group-test-a", "2026-09-01T08:00:00Z", "2026-09-01T09:00:00Z");
    const second = await activity(
      "group-test-a",
      "2026-09-01T13:00:00Z",
      "2026-09-01T14:00:00Z",
      "2026-09-02T10:00:00Z",
    );
    await context.db.execute(sql`UPDATE fitness.activity SET group_id = ${first.groupId}
      WHERE id = ${second.id}`);
    await context.db.execute(sql`UPDATE fitness.activity_group SET manual_merge = true
      WHERE id = ${first.groupId}`);
    await context.db.execute(sql`INSERT INTO fitness.activity_group_alias
      (alias_id, group_id, user_id, reason)
      VALUES (${second.groupId}, ${first.groupId}, ${userId}, 'merge')`);

    await reconcile();

    expect(await membership(first.id)).toEqual([{ group_id: first.groupId }]);
    expect(await membership(second.id)).toEqual([{ group_id: first.groupId }]);
    const [merged] = await context.db.execute<{
      id: string;
      started_at: string;
      ended_at: string;
    }>(sql`SELECT id, started_at::text AS started_at, ended_at::text AS ended_at
      FROM fitness.v_activity WHERE id = ${first.groupId}`);
    expect(merged?.id).toBe(first.groupId);
    expect(new Date(merged?.started_at ?? "").toISOString()).toBe("2026-09-01T08:00:00.000Z");
    expect(new Date(merged?.ended_at ?? "").toISOString()).toBe("2026-09-01T14:00:00.000Z");
  });

  it("carries the manual merge marker when its group joins an overlap component", async () => {
    const olderGroup = await activity(
      "group-test-b",
      "2026-09-01T08:05:00Z",
      "2026-09-01T08:55:00Z",
      "2026-09-01T09:00:00Z",
    );
    const firstManualMember = await activity(
      "group-test-a",
      "2026-09-01T08:00:00Z",
      "2026-09-01T09:00:00Z",
      "2026-09-01T10:00:00Z",
    );
    const secondManualMember = await activity(
      "group-test-a",
      "2026-09-01T13:00:00Z",
      "2026-09-01T14:00:00Z",
      "2026-09-01T11:00:00Z",
    );
    await context.db.execute(sql`UPDATE fitness.activity SET group_id = ${firstManualMember.groupId}
      WHERE id = ${secondManualMember.id}`);
    await context.db.execute(sql`UPDATE fitness.activity_group SET manual_merge = true
      WHERE id = ${firstManualMember.groupId}`);

    await reconcile();

    expect(await membership(olderGroup.id)).toEqual([{ group_id: olderGroup.groupId }]);
    expect(await membership(firstManualMember.id)).toEqual([{ group_id: olderGroup.groupId }]);
    expect(await membership(secondManualMember.id)).toEqual([{ group_id: olderGroup.groupId }]);
    const [targetGroup] = await context.db.execute<{ manual_merge: boolean }>(
      sql`SELECT manual_merge FROM fitness.activity_group WHERE id = ${olderGroup.groupId}`,
    );
    expect(targetGroup?.manual_merge).toBe(true);
  });

  it("transfers a single confirmed original when its group merges into an overlap component", async () => {
    const olderGroup = await activity(
      "group-test-b",
      "2026-09-01T08:05:00Z",
      "2026-09-01T08:55:00Z",
      "2026-09-01T09:00:00Z",
      "stretching",
    );
    const firstManualMember = await activity(
      "group-test-a",
      "2026-09-01T08:00:00Z",
      "2026-09-01T09:00:00Z",
      "2026-09-01T10:00:00Z",
      "yoga",
    );
    const secondManualMember = await activity(
      "group-test-a",
      "2026-09-01T13:00:00Z",
      "2026-09-01T14:00:00Z",
      "2026-09-01T11:00:00Z",
      "stretching",
    );
    await context.db.execute(sql`UPDATE fitness.activity SET group_id = ${firstManualMember.groupId}
      WHERE id = ${secondManualMember.id}`);
    await context.db.execute(sql`UPDATE fitness.activity_group
      SET manual_merge = true, confirmed_recording_activity_id = ${firstManualMember.id}
      WHERE id = ${firstManualMember.groupId}`);

    await reconcile();

    expect(await membership(firstManualMember.id)).toEqual([{ group_id: olderGroup.groupId }]);
    const [targetGroup] = await executeWithSchema(
      context.db,
      z.object({ confirmed_recording_activity_id: z.guid().nullable() }),
      sql`SELECT confirmed_recording_activity_id FROM fitness.activity_group WHERE id = ${olderGroup.groupId}`,
    );
    expect(targetGroup?.confirmed_recording_activity_id).toBe(firstManualMember.id);
    expect(await aliases()).toContainEqual({
      alias_id: firstManualMember.groupId,
      group_id: olderGroup.groupId,
      reason: "merge",
    });
    const [merged] = await executeWithSchema(
      context.db,
      z.object({
        canonical_type: z.string(),
        started_at: z.string(),
        ended_at: z.string().nullable(),
      }),
      sql`SELECT canonical_type::text AS canonical_type, started_at::text AS started_at, ended_at::text AS ended_at
        FROM fitness.v_activity WHERE id = ${olderGroup.groupId}`,
    );
    expect(merged?.canonical_type).toBe("yoga");
    expect(new Date(merged?.started_at ?? "").toISOString()).toBe("2026-09-01T08:00:00.000Z");
    expect(new Date(merged?.ended_at ?? "").toISOString()).toBe("2026-09-01T09:00:00.000Z");
  });

  it("retains the target group's confirmed original when a merged group carries another", async () => {
    const olderGroup = await activity(
      "group-test-b",
      "2026-09-01T08:05:00Z",
      "2026-09-01T08:55:00Z",
      "2026-09-01T09:00:00Z",
    );
    const firstManualMember = await activity(
      "group-test-a",
      "2026-09-01T08:00:00Z",
      "2026-09-01T09:00:00Z",
      "2026-09-01T10:00:00Z",
    );
    const secondManualMember = await activity(
      "group-test-a",
      "2026-09-01T13:00:00Z",
      "2026-09-01T14:00:00Z",
      "2026-09-01T11:00:00Z",
    );
    await context.db.execute(sql`UPDATE fitness.activity SET group_id = ${firstManualMember.groupId}
      WHERE id = ${secondManualMember.id}`);
    await context.db.execute(sql`UPDATE fitness.activity_group
      SET manual_merge = true, confirmed_recording_activity_id = ${firstManualMember.id}
      WHERE id = ${firstManualMember.groupId}`);
    await context.db.execute(sql`UPDATE fitness.activity_group
      SET confirmed_recording_activity_id = ${olderGroup.id}
      WHERE id = ${olderGroup.groupId}`);

    await reconcile();

    expect(await membership(firstManualMember.id)).toEqual([{ group_id: olderGroup.groupId }]);
    const [targetGroup] = await executeWithSchema(
      context.db,
      z.object({ confirmed_recording_activity_id: z.guid().nullable() }),
      sql`SELECT confirmed_recording_activity_id FROM fitness.activity_group WHERE id = ${olderGroup.groupId}`,
    );
    expect(targetGroup?.confirmed_recording_activity_id).toBe(olderGroup.id);
  });

  it("leaves the target group confirmed original unset when merged groups carry distinct originals", async () => {
    const olderGroup = await activity(
      "group-test-b",
      "2026-09-01T08:05:00Z",
      "2026-09-01T08:55:00Z",
      "2026-09-01T09:00:00Z",
    );
    const firstManualMember = await activity(
      "group-test-a",
      "2026-09-01T08:00:00Z",
      "2026-09-01T09:00:00Z",
      "2026-09-01T10:00:00Z",
    );
    const secondManualMember = await activity(
      "group-test-a",
      "2026-09-01T13:00:00Z",
      "2026-09-01T14:00:00Z",
      "2026-09-01T11:00:00Z",
    );
    const thirdMember = await activity(
      "strava",
      "2026-09-01T08:02:00Z",
      "2026-09-01T08:58:00Z",
      "2026-09-01T12:00:00Z",
    );
    await context.db.execute(sql`UPDATE fitness.activity SET group_id = ${firstManualMember.groupId}
      WHERE id = ${secondManualMember.id}`);
    await context.db.execute(sql`UPDATE fitness.activity_group
      SET manual_merge = true, confirmed_recording_activity_id = ${firstManualMember.id}
      WHERE id = ${firstManualMember.groupId}`);
    await context.db.execute(sql`UPDATE fitness.activity_group
      SET confirmed_recording_activity_id = ${thirdMember.id}
      WHERE id = ${thirdMember.groupId}`);

    await reconcile();

    expect(await membership(firstManualMember.id)).toEqual([{ group_id: olderGroup.groupId }]);
    expect(await membership(thirdMember.id)).toEqual([{ group_id: olderGroup.groupId }]);
    const [targetGroup] = await executeWithSchema(
      context.db,
      z.object({ confirmed_recording_activity_id: z.guid().nullable() }),
      sql`SELECT confirmed_recording_activity_id FROM fitness.activity_group WHERE id = ${olderGroup.groupId}`,
    );
    expect(targetGroup?.confirmed_recording_activity_id).toBeNull();
  });

  it("transfers a single manual merge classification when its group merges into an overlap component", async () => {
    const olderGroup = await activity(
      "group-test-b",
      "2026-09-01T08:05:00Z",
      "2026-09-01T08:55:00Z",
      "2026-09-01T09:00:00Z",
    );
    const firstManualMember = await activity(
      "group-test-a",
      "2026-09-01T08:00:00Z",
      "2026-09-01T09:00:00Z",
      "2026-09-01T10:00:00Z",
    );
    const secondManualMember = await activity(
      "group-test-a",
      "2026-09-01T13:00:00Z",
      "2026-09-01T14:00:00Z",
      "2026-09-01T11:00:00Z",
    );
    await context.db.execute(sql`UPDATE fitness.activity SET group_id = ${firstManualMember.groupId}
      WHERE id = ${secondManualMember.id}`);
    await context.db.execute(sql`UPDATE fitness.activity_group
      SET manual_merge = true, manual_merge_canonical_type = 'stretching'
      WHERE id = ${firstManualMember.groupId}`);

    await reconcile();

    expect(await membership(firstManualMember.id)).toEqual([{ group_id: olderGroup.groupId }]);
    const [targetGroup] = await executeWithSchema(
      context.db,
      z.object({ manual_merge_canonical_type: z.string().nullable() }),
      sql`SELECT manual_merge_canonical_type FROM fitness.activity_group WHERE id = ${olderGroup.groupId}`,
    );
    expect(targetGroup?.manual_merge_canonical_type).toBe("stretching");
  });

  it("leaves the target group manual classification unset when merged groups carry distinct classifications", async () => {
    const olderGroup = await activity(
      "group-test-b",
      "2026-09-01T08:05:00Z",
      "2026-09-01T08:55:00Z",
      "2026-09-01T09:00:00Z",
    );
    const firstManualMember = await activity(
      "group-test-a",
      "2026-09-01T08:00:00Z",
      "2026-09-01T09:00:00Z",
      "2026-09-01T10:00:00Z",
    );
    const secondManualMember = await activity(
      "group-test-a",
      "2026-09-01T13:00:00Z",
      "2026-09-01T14:00:00Z",
      "2026-09-01T11:00:00Z",
    );
    const thirdMember = await activity(
      "strava",
      "2026-09-01T08:02:00Z",
      "2026-09-01T08:58:00Z",
      "2026-09-01T12:00:00Z",
    );
    await context.db.execute(sql`UPDATE fitness.activity SET group_id = ${firstManualMember.groupId}
      WHERE id = ${secondManualMember.id}`);
    await context.db.execute(sql`UPDATE fitness.activity_group
      SET manual_merge = true, manual_merge_canonical_type = 'stretching'
      WHERE id = ${firstManualMember.groupId}`);
    await context.db.execute(sql`UPDATE fitness.activity_group
      SET manual_merge = true, manual_merge_canonical_type = 'yoga'
      WHERE id = ${thirdMember.groupId}`);

    await reconcile();

    expect(await membership(firstManualMember.id)).toEqual([{ group_id: olderGroup.groupId }]);
    expect(await membership(thirdMember.id)).toEqual([{ group_id: olderGroup.groupId }]);
    const [targetGroup] = await executeWithSchema(
      context.db,
      z.object({ manual_merge_canonical_type: z.string().nullable() }),
      sql`SELECT manual_merge_canonical_type FROM fitness.activity_group WHERE id = ${olderGroup.groupId}`,
    );
    expect(targetGroup?.manual_merge_canonical_type).toBeNull();
  });

  it("does not transfer a confirmed original superseded by a newer HealthKit revision", async () => {
    await context.db.execute(sql`INSERT INTO fitness.provider (id, name)
      VALUES ('apple_health', 'Apple Health') ON CONFLICT (id) DO NOTHING`);
    const olderGroup = await activity(
      "group-test-b",
      "2026-09-01T08:05:00Z",
      "2026-09-01T08:55:00Z",
      "2026-09-01T09:00:00Z",
    );
    const superseded = await sourcedActivity({
      provider: "apple_health",
      canonicalType: "yoga",
      start: "2026-09-01T08:00:00Z",
      end: "2026-09-01T09:00:00Z",
      created: "2026-09-01T10:00:00Z",
      raw: {
        metadata: {
          HKMetadataKeySyncIdentifier: "reconciliation-superseded-sync",
          HKMetadataKeySyncVersion: "1",
        },
      },
    });
    const latest = await sourcedActivity({
      provider: "apple_health",
      canonicalType: "yoga",
      start: "2026-09-01T08:00:00Z",
      end: "2026-09-01T09:00:00Z",
      created: "2026-09-01T11:00:00Z",
      raw: {
        metadata: {
          HKMetadataKeySyncIdentifier: "reconciliation-superseded-sync",
          HKMetadataKeySyncVersion: "2",
        },
      },
    });
    await context.db.execute(sql`UPDATE fitness.activity_group
      SET manual_merge = true, confirmed_recording_activity_id = ${superseded.id}
      WHERE id = ${superseded.groupId}`);

    const effective = await executeWithSchema(
      context.db,
      z.object({ member_activity_ids: z.array(z.guid()) }),
      sql`SELECT member_activity_ids FROM fitness.v_activity_group
      WHERE id IN (${superseded.groupId}, ${latest.groupId})`,
    );
    expect(effective.flatMap((row) => row.member_activity_ids)).toEqual([latest.id]);

    await reconcile();

    // Automatic grouping is unchanged: the superseded member still joins the
    // component, but its stored confirmation must not transfer.
    expect(await membership(superseded.id)).toEqual([{ group_id: olderGroup.groupId }]);
    expect(await membership(latest.id)).toEqual([{ group_id: olderGroup.groupId }]);
    const [targetGroup] = await executeWithSchema(
      context.db,
      z.object({ confirmed_recording_activity_id: z.guid().nullable() }),
      sql`SELECT confirmed_recording_activity_id FROM fitness.activity_group WHERE id = ${olderGroup.groupId}`,
    );
    expect(targetGroup?.confirmed_recording_activity_id).toBeNull();
  });

  it("transfers a live confirmed original when a superseded candidate is also present", async () => {
    await context.db.execute(sql`INSERT INTO fitness.provider (id, name)
      VALUES ('apple_health', 'Apple Health') ON CONFLICT (id) DO NOTHING`);
    const olderGroup = await activity(
      "group-test-b",
      "2026-09-01T08:05:00Z",
      "2026-09-01T08:55:00Z",
      "2026-09-01T09:00:00Z",
    );
    const superseded = await sourcedActivity({
      provider: "apple_health",
      canonicalType: "yoga",
      start: "2026-09-01T08:00:00Z",
      end: "2026-09-01T09:00:00Z",
      created: "2026-09-01T10:00:00Z",
      raw: {
        metadata: {
          HKMetadataKeySyncIdentifier: "reconciliation-joint-sync",
          HKMetadataKeySyncVersion: "1",
        },
      },
    });
    const latest = await sourcedActivity({
      provider: "apple_health",
      canonicalType: "yoga",
      start: "2026-09-01T08:00:00Z",
      end: "2026-09-01T09:00:00Z",
      created: "2026-09-01T11:00:00Z",
      raw: {
        metadata: {
          HKMetadataKeySyncIdentifier: "reconciliation-joint-sync",
          HKMetadataKeySyncVersion: "2",
        },
      },
    });
    const live = await activity(
      "group-test-a",
      "2026-09-01T08:00:00Z",
      "2026-09-01T09:00:00Z",
      "2026-09-01T12:00:00Z",
    );
    await context.db.execute(sql`UPDATE fitness.activity_group
      SET manual_merge = true, confirmed_recording_activity_id = ${superseded.id}
      WHERE id = ${superseded.groupId}`);
    await context.db.execute(sql`UPDATE fitness.activity_group
      SET manual_merge = true, confirmed_recording_activity_id = ${live.id}
      WHERE id = ${live.groupId}`);

    const effective = await executeWithSchema(
      context.db,
      z.object({ member_activity_ids: z.array(z.guid()) }),
      sql`SELECT member_activity_ids FROM fitness.v_activity_group
      WHERE id IN (${superseded.groupId}, ${latest.groupId}, ${live.groupId})`,
    );
    expect(effective.flatMap((row) => row.member_activity_ids)).toEqual(
      expect.arrayContaining([latest.id, live.id]),
    );
    expect(effective.flatMap((row) => row.member_activity_ids)).not.toContain(superseded.id);

    await reconcile();

    expect(await membership(live.id)).toEqual([{ group_id: olderGroup.groupId }]);
    expect(await membership(superseded.id)).toEqual([{ group_id: olderGroup.groupId }]);
    expect(await membership(latest.id)).toEqual([{ group_id: olderGroup.groupId }]);
    const [targetGroup] = await executeWithSchema(
      context.db,
      z.object({ confirmed_recording_activity_id: z.guid().nullable() }),
      sql`SELECT confirmed_recording_activity_id FROM fitness.activity_group WHERE id = ${olderGroup.groupId}`,
    );
    expect(targetGroup?.confirmed_recording_activity_id).toBe(live.id);
  });

  it("preserves a provider-absent confirmed original through alias consolidation and restoration", async () => {
    const target = await activity(
      "group-test-b",
      "2026-09-01T08:05:00Z",
      "2026-09-01T08:55:00Z",
      "2026-09-01T09:00:00Z",
      "stretching",
    );
    const confirmed = await activity(
      "group-test-a",
      "2026-09-01T08:10:00Z",
      "2026-09-01T08:50:00Z",
      "2026-09-01T10:00:00Z",
      "yoga",
    );
    const imported = await activity(
      "group-test-a",
      "2026-09-01T08:00:00Z",
      "2026-09-01T09:00:00Z",
      "2026-09-01T11:00:00Z",
      "stretching",
    );
    await context.db.execute(sql`UPDATE fitness.activity SET group_id = ${confirmed.groupId}
      WHERE id = ${imported.id}`);
    await context.db.execute(sql`UPDATE fitness.activity_group
      SET manual_merge = true, confirmed_recording_activity_id = ${confirmed.id}
      WHERE id = ${confirmed.groupId}`);

    await context.db.execute(
      sql`UPDATE fitness.activity SET provider_absent_at = NOW() WHERE id = ${confirmed.id}`,
    );
    const [absentGroup] = await executeWithSchema(
      context.db,
      z.object({ member_activity_ids: z.array(z.guid()) }),
      sql`SELECT member_activity_ids FROM fitness.v_activity_group WHERE id = ${confirmed.groupId}`,
    );
    expect(absentGroup?.member_activity_ids).toEqual(
      expect.arrayContaining([confirmed.id, imported.id]),
    );

    await reconcile();

    expect(await membership(confirmed.id)).toEqual([{ group_id: target.groupId }]);
    expect(await membership(imported.id)).toEqual([{ group_id: target.groupId }]);
    expect(await aliases()).toContainEqual({
      alias_id: confirmed.groupId,
      group_id: target.groupId,
      reason: "merge",
    });
    const [targetGroup] = await executeWithSchema(
      context.db,
      z.object({ confirmed_recording_activity_id: z.guid().nullable() }),
      sql`SELECT confirmed_recording_activity_id FROM fitness.activity_group WHERE id = ${target.groupId}`,
    );
    expect(targetGroup?.confirmed_recording_activity_id).toBe(confirmed.id);

    await context.db.execute(
      sql`UPDATE fitness.activity SET provider_absent_at = NULL WHERE id = ${confirmed.id}`,
    );
    await reconcile();

    const [restored] = await executeWithSchema(
      context.db,
      z.object({
        canonical_type: z.string(),
        started_at: z.string(),
        ended_at: z.string().nullable(),
        member_activity_ids: z.array(z.guid()),
      }),
      sql`SELECT canonical_type::text AS canonical_type, started_at::text AS started_at,
        ended_at::text AS ended_at, member_activity_ids
      FROM fitness.v_activity WHERE id = ${target.groupId}`,
    );
    expect(restored?.canonical_type).toBe("yoga");
    expect(new Date(restored?.started_at ?? "").toISOString()).toBe("2026-09-01T08:10:00.000Z");
    expect(new Date(restored?.ended_at ?? "").toISOString()).toBe("2026-09-01T08:50:00.000Z");
    expect(restored?.member_activity_ids).toEqual(
      expect.arrayContaining([target.id, confirmed.id, imported.id]),
    );
  });

  it("preserves a confirmed original restored between the grouping snapshot and alias capture", async () => {
    const target = await activity(
      "group-test-b",
      "2026-09-01T08:05:00Z",
      "2026-09-01T08:55:00Z",
      "2026-09-01T09:00:00Z",
      "stretching",
    );
    const confirmed = await activity(
      "group-test-a",
      "2026-09-01T08:10:00Z",
      "2026-09-01T08:50:00Z",
      "2026-09-01T10:00:00Z",
      "yoga",
    );
    const imported = await activity(
      "group-test-a",
      "2026-09-01T08:00:00Z",
      "2026-09-01T09:00:00Z",
      "2026-09-01T11:00:00Z",
      "stretching",
    );
    await context.db.execute(sql`UPDATE fitness.activity SET group_id = ${confirmed.groupId}
      WHERE id = ${imported.id}`);
    await context.db.execute(sql`UPDATE fitness.activity_group
      SET manual_merge = true, confirmed_recording_activity_id = ${confirmed.id}
      WHERE id = ${confirmed.groupId}`);
    await context.db.execute(
      sql`UPDATE fitness.activity SET provider_absent_at = NOW() WHERE id = ${confirmed.id}`,
    );

    let statementCount = 0;
    let restored = false;
    await context.db.transaction(async (transaction) => {
      await reconcileActivityGroups(
        {
          async execute(query) {
            const rows = await transaction.execute(query);
            statementCount++;
            if (statementCount === 2) {
              // Statement 2 is the initial active-member snapshot. Commit the
              // restore on a separate connection before reconciliation reads
              // again, so alias capture now sees provider_absent_at cleared.
              await context.db.execute(sql`UPDATE fitness.activity
                SET provider_absent_at = NULL WHERE id = ${confirmed.id}`);
              restored = true;
            }
            return rows;
          },
        },
        userId,
      );
    });

    expect(restored).toBe(true);
    expect(await membership(confirmed.id)).toEqual([{ group_id: target.groupId }]);
    expect(await membership(imported.id)).toEqual([{ group_id: target.groupId }]);
    expect(await aliases()).toContainEqual({
      alias_id: confirmed.groupId,
      group_id: target.groupId,
      reason: "merge",
    });
    const [targetGroup] = await executeWithSchema(
      context.db,
      z.object({ confirmed_recording_activity_id: z.guid().nullable() }),
      sql`SELECT confirmed_recording_activity_id FROM fitness.activity_group WHERE id = ${target.groupId}`,
    );
    expect(targetGroup?.confirmed_recording_activity_id).toBe(confirmed.id);
  });

  it("does not let a superseded provider-absent candidate block a serving dormant original on the same alias target", async () => {
    await context.db.execute(sql`INSERT INTO fitness.provider (id, name)
      VALUES ('apple_health', 'Apple Health') ON CONFLICT (id) DO NOTHING`);
    const target = await activity(
      "group-test-b",
      "2026-09-01T08:05:00Z",
      "2026-09-01T08:55:00Z",
      "2026-09-01T09:00:00Z",
      "stretching",
    );
    const confirmed = await activity(
      "group-test-a",
      "2026-09-01T08:10:00Z",
      "2026-09-01T08:50:00Z",
      "2026-09-01T10:00:00Z",
      "yoga",
    );
    const imported = await activity(
      "group-test-a",
      "2026-09-01T08:00:00Z",
      "2026-09-01T09:00:00Z",
      "2026-09-01T11:00:00Z",
      "stretching",
    );
    await context.db.execute(sql`UPDATE fitness.activity SET group_id = ${confirmed.groupId}
      WHERE id = ${imported.id}`);
    await context.db.execute(sql`UPDATE fitness.activity_group
      SET manual_merge = true, confirmed_recording_activity_id = ${confirmed.id}
      WHERE id = ${confirmed.groupId}`);
    await context.db.execute(
      sql`UPDATE fitness.activity SET provider_absent_at = NOW() WHERE id = ${confirmed.id}`,
    );
    const superseded = await sourcedActivity({
      provider: "apple_health",
      canonicalType: "yoga",
      start: "2026-09-01T08:00:00Z",
      end: "2026-09-01T09:00:00Z",
      created: "2026-09-01T10:00:00Z",
      raw: {
        metadata: {
          HKMetadataKeySyncIdentifier: "reconciliation-absent-superseded-sync",
          HKMetadataKeySyncVersion: "1",
        },
      },
    });
    const latest = await sourcedActivity({
      provider: "apple_health",
      canonicalType: "yoga",
      start: "2026-09-01T08:00:00Z",
      end: "2026-09-01T09:00:00Z",
      created: "2026-09-01T11:00:00Z",
      raw: {
        metadata: {
          HKMetadataKeySyncIdentifier: "reconciliation-absent-superseded-sync",
          HKMetadataKeySyncVersion: "2",
        },
      },
    });
    await context.db.execute(sql`UPDATE fitness.activity SET group_id = ${superseded.groupId}
      WHERE id = ${latest.id}`);
    await context.db.execute(sql`UPDATE fitness.activity_group
      SET manual_merge = true, confirmed_recording_activity_id = ${superseded.id}
      WHERE id = ${superseded.groupId}`);
    await context.db.execute(
      sql`UPDATE fitness.activity SET provider_absent_at = NOW() WHERE id = ${superseded.id}`,
    );

    const servingBefore = await executeWithSchema(
      context.db,
      z.object({ member_activity_ids: z.array(z.guid()) }),
      sql`SELECT member_activity_ids FROM fitness.v_activity_group
        WHERE id IN (${confirmed.groupId}, ${superseded.groupId})`,
    );
    const servingBeforeIds = servingBefore.flatMap((row) => row.member_activity_ids);
    expect(servingBeforeIds).toContain(confirmed.id);
    expect(servingBeforeIds).not.toContain(superseded.id);

    await reconcile();

    expect(await membership(confirmed.id)).toEqual([{ group_id: target.groupId }]);
    expect(await membership(superseded.id)).toEqual([{ group_id: target.groupId }]);
    expect(await membership(latest.id)).toEqual([{ group_id: target.groupId }]);
    expect(await aliases()).toContainEqual({
      alias_id: confirmed.groupId,
      group_id: target.groupId,
      reason: "merge",
    });
    expect(await aliases()).toContainEqual({
      alias_id: superseded.groupId,
      group_id: target.groupId,
      reason: "merge",
    });
    const [targetGroup] = await executeWithSchema(
      context.db,
      z.object({ confirmed_recording_activity_id: z.guid().nullable() }),
      sql`SELECT confirmed_recording_activity_id FROM fitness.activity_group WHERE id = ${target.groupId}`,
    );
    expect(targetGroup?.confirmed_recording_activity_id).toBe(confirmed.id);

    await context.db.execute(
      sql`UPDATE fitness.activity SET provider_absent_at = NULL WHERE id = ${confirmed.id}`,
    );
    await reconcile();

    const [restored] = await executeWithSchema(
      context.db,
      z.object({
        canonical_type: z.string(),
        started_at: z.string(),
        ended_at: z.string().nullable(),
        member_activity_ids: z.array(z.guid()),
      }),
      sql`SELECT canonical_type::text AS canonical_type, started_at::text AS started_at,
        ended_at::text AS ended_at, member_activity_ids
      FROM fitness.v_activity WHERE id = ${target.groupId}`,
    );
    expect(restored?.canonical_type).toBe("yoga");
    expect(new Date(restored?.started_at ?? "").toISOString()).toBe("2026-09-01T08:10:00.000Z");
    expect(new Date(restored?.ended_at ?? "").toISOString()).toBe("2026-09-01T08:50:00.000Z");
    expect(restored?.member_activity_ids).toEqual(
      expect.arrayContaining([target.id, confirmed.id, imported.id, latest.id]),
    );
    expect(restored?.member_activity_ids).not.toContain(superseded.id);
  });

  it("keeps identity through late provider addition and provider priority changes", async () => {
    const first = await activity();
    await reconcile();
    const second = await activity("group-test-b", undefined, undefined, "2026-09-02T10:00:00Z");
    await reconcile();
    expect(await membership(second.id)).toEqual([{ group_id: first.groupId }]);
    await context.db.execute(sql`INSERT INTO fitness.provider_priority (provider_id, priority)
      VALUES ('group-test-b', 1) ON CONFLICT (provider_id) DO UPDATE SET priority = excluded.priority`);
    await reconcile();
    expect(await membership(first.id)).toEqual([{ group_id: first.groupId }]);
    expect(await membership(second.id)).toEqual([{ group_id: first.groupId }]);
    expect(await aliases()).toEqual([
      { alias_id: second.groupId, group_id: first.groupId, reason: "merge" },
    ]);
  });

  it("merges a late Strava run with an overlapping WHOOP activity despite different types", async () => {
    const whoop = await activity(
      "whoop",
      "2026-10-08T19:41:00.070Z",
      "2026-10-08T20:30:59Z",
      "2026-10-08T21:01:00Z",
      "other",
    );
    await reconcile();
    const strava = await activity(
      "strava",
      "2026-10-08T19:41:23Z",
      "2026-10-08T20:28:49Z",
      "2026-10-08T21:03:41Z",
      "running",
    );

    await reconcile();

    expect(await membership(whoop.id)).toEqual([{ group_id: whoop.groupId }]);
    expect(await membership(strava.id)).toEqual([{ group_id: whoop.groupId }]);
    expect(await aliases()).toEqual([
      { alias_id: strava.groupId, group_id: whoop.groupId, reason: "merge" },
    ]);
  });

  it("flattens historical aliases when their target later merges into an older group", async () => {
    const first = await activity(undefined, undefined, undefined, "2026-09-02T10:00:00Z");
    const second = await activity("group-test-b", undefined, undefined, "2026-09-03T10:00:00Z");
    await reconcile();
    const oldest = await activity(undefined, undefined, undefined, "2026-09-01T10:00:00Z");
    await reconcile();
    expect(await membership(first.id)).toEqual([{ group_id: oldest.groupId }]);
    expect(await membership(second.id)).toEqual([{ group_id: oldest.groupId }]);
    expect(await aliases()).toEqual(
      [
        { alias_id: first.groupId, group_id: oldest.groupId, reason: "merge" },
        { alias_id: second.groupId, group_id: oldest.groupId, reason: "merge" },
      ].sort((left, right) => left.alias_id.localeCompare(right.alias_id)),
    );
  });

  it("assigns a split component a new persisted group while the oldest active member retains identity", async () => {
    const first = await activity();
    const second = await activity("group-test-b", undefined, undefined, "2026-09-02T10:00:00Z");
    await reconcile();
    await context.db.execute(sql`UPDATE fitness.activity SET
      started_at = '2026-09-01T11:00:00Z', ended_at = '2026-09-01T12:00:00Z' WHERE id = ${second.id}`);
    await reconcile();
    expect(await membership(first.id)).toEqual([{ group_id: first.groupId }]);
    const split = await membership(second.id);
    expect(split[0]?.group_id).not.toBe(first.groupId);
    expect(split[0]?.group_id).not.toBe(second.groupId);
    expect(
      await context.db.execute(
        sql`SELECT anchor_activity_id FROM fitness.activity_group WHERE id = ${split[0]?.group_id}`,
      ),
    ).toEqual([{ anchor_activity_id: second.id }]);
    await reconcile();
    expect(await membership(second.id)).toEqual(split);
  });

  it.each(["deleted_at", "provider_absent_at"] as const)(
    "preserves %s members through merge, full inactivity, and restore",
    async (column) => {
      const first = await activity(undefined, undefined, undefined, "2026-09-02T10:00:00Z");
      const second = await activity("group-test-b", undefined, undefined, "2026-09-03T10:00:00Z");
      await reconcile();
      await context.db.execute(
        sql`UPDATE fitness.activity SET ${sql.identifier(column)} = now() WHERE id = ${second.id}`,
      );
      const older = await activity(undefined, undefined, undefined, "2026-09-01T10:00:00Z");
      await reconcile();
      expect(await membership(second.id)).toEqual([{ group_id: older.groupId }]);
      await context.db.execute(
        sql`UPDATE fitness.activity SET ${sql.identifier(column)} = now() WHERE user_id = ${userId}`,
      );
      await reconcile();
      expect(await membership(first.id)).toEqual([{ group_id: older.groupId }]);
      await context.db.execute(
        sql`UPDATE fitness.activity SET ${sql.identifier(column)} = NULL WHERE user_id = ${userId}`,
      );
      await reconcile();
      expect(await membership(second.id)).toEqual([{ group_id: older.groupId }]);
    },
  );

  it("does not let an inactive bridge connect separate active sessions", async () => {
    const first = await activity();
    const bridge = await activity("group-test-b", "2026-09-01T08:00:00Z", "2026-09-01T11:00:00Z");
    const last = await activity(undefined, "2026-09-01T10:00:00Z", "2026-09-01T11:00:00Z");
    await context.db.execute(
      sql`UPDATE fitness.activity SET provider_absent_at = now() WHERE id = ${bridge.id}`,
    );
    await reconcile();
    expect(await membership(first.id)).toEqual([{ group_id: first.groupId }]);
    expect(await membership(last.id)).toEqual([{ group_id: last.groupId }]);
    expect(await membership(bridge.id)).toEqual([{ group_id: bridge.groupId }]);
  });

  it.each([
    {
      provider: "group-test-b",
      start: "2026-09-01T08:15:00Z",
      end: "2026-09-01T08:45:00Z",
      merges: true,
    },
    {
      provider: "group-test-a",
      start: "2026-09-01T08:15:00Z",
      end: "2026-09-01T08:45:00Z",
      merges: false,
    },
    {
      provider: "group-test-a",
      start: "2026-09-01T08:00:00Z",
      end: "2026-09-01T08:48:00Z",
      merges: false,
    },
    {
      provider: "group-test-a",
      start: "2026-09-01T08:00:00Z",
      end: "2026-09-01T08:49:00Z",
      merges: true,
    },
    {
      provider: "group-test-b",
      start: "2026-09-01T09:00:00Z",
      end: "2026-09-01T10:00:00Z",
      merges: false,
    },
  ])(
    "preserves strict overlap and cross-provider containment rules: $provider $start $end",
    async ({ provider, start, end, merges }) => {
      const first = await activity();
      const second = await activity(provider, start, end, "2026-09-02T10:00:00Z");
      await reconcile();
      expect(await membership(second.id)).toEqual([
        { group_id: merges ? first.groupId : second.groupId },
      ]);
    },
  );

  it("uses the one-hour end fallback and transitive active overlap", async () => {
    const first = await activity();
    const bridge = await activity(
      "group-test-b",
      "2026-09-01T08:00:00Z",
      "2026-09-01T11:00:00Z",
      "2026-09-02T10:00:00Z",
    );
    const last = await activity(
      undefined,
      "2026-09-01T10:00:00Z",
      "2026-09-01T11:00:00Z",
      "2026-09-03T10:00:00Z",
    );
    await context.db.execute(
      sql`UPDATE fitness.activity SET ended_at = NULL WHERE id = ${first.id}`,
    );
    await reconcile();
    expect(await membership(bridge.id)).toEqual([{ group_id: first.groupId }]);
    expect(await membership(last.id)).toEqual([{ group_id: first.groupId }]);
  });

  it("serializes concurrent reconciliations for the same user", async () => {
    const first = await activity();
    const second = await activity("group-test-b", undefined, undefined, "2026-09-02T10:00:00Z");
    await Promise.all([reconcile(), reconcile(), reconcile()]);
    expect(await membership(second.id)).toEqual([{ group_id: first.groupId }]);
    expect(await aliases()).toEqual([
      { alias_id: second.groupId, group_id: first.groupId, reason: "merge" },
    ]);
  });

  it("preserves the surviving member's identity when its oldest member is tombstoned during the grouping read", async () => {
    const first = await activity();
    const second = await activity("group-test-b", undefined, undefined, "2026-09-02T10:00:00Z");
    await reconcile();
    expect(await membership(second.id)).toEqual([{ group_id: first.groupId }]);

    let statementCount = 0;
    let tombstoned = false;
    await context.db.transaction(async (transaction) => {
      await reconcileActivityGroups(
        {
          async execute(query) {
            const rows = await transaction.execute(query);
            statementCount++;
            if (statementCount === 2) {
              // Hold the first grouping read's result at the adapter boundary while a
              // separate PostgreSQL connection commits the tombstone. Subsequent SQL
              // statements would now observe a different READ COMMITTED snapshot.
              await context.db.execute(sql`UPDATE fitness.activity
              SET deleted_at = now() WHERE id = ${first.id}`);
              tombstoned = true;
            }
            return rows;
          },
        },
        userId,
      );
    });
    expect(tombstoned).toBe(true);
    expect(await membership(second.id)).toEqual([{ group_id: first.groupId }]);
    await reconcile();
    expect(await membership(second.id)).toEqual([{ group_id: first.groupId }]);
  });
  it("holds the per-user lock until transaction completion and leaves other users independent", async () => {
    await activity();
    const lock = (id: string) =>
      context.db.transaction((transaction) =>
        transaction.execute(sql`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${`activity-groups:${id}`}, 0)) AS acquired`),
      );
    await context.db.transaction(async (transaction) => {
      await reconcileActivityGroups(transaction, userId);
      expect(await lock(userId)).toEqual([{ acquired: false }]);
      expect(await lock(randomUUID())).toEqual([{ acquired: true }]);
    });
    expect(await lock(userId)).toEqual([{ acquired: true }]);
  });
  it("retains inactive members with the original group during a split", async () => {
    const first = await activity();
    const second = await activity("group-test-b", undefined, undefined, "2026-09-02T10:00:00Z");
    const third = await activity("group-test-b", undefined, undefined, "2026-09-03T10:00:00Z");
    await reconcile();
    await context.db.execute(
      sql`UPDATE fitness.activity SET deleted_at = now() WHERE id = ${first.id}`,
    );
    await context.db.execute(sql`UPDATE fitness.activity SET
      started_at = '2026-09-01T11:00:00Z', ended_at = '2026-09-01T12:00:00Z' WHERE id = ${third.id}`);
    await reconcile();
    expect(await membership(first.id)).toEqual([{ group_id: first.groupId }]);
    expect(await membership(second.id)).toEqual([{ group_id: first.groupId }]);
    expect((await membership(third.id))[0]?.group_id).not.toBe(first.groupId);
  });
  it("rolls membership and aliases back with the enclosing canonical transaction", async () => {
    const first = await activity();
    const second = await activity("group-test-b", undefined, undefined, "2026-09-02T10:00:00Z");
    await expect(
      context.db.transaction(async (transaction) => {
        await reconcileActivityGroups(transaction, userId);
        throw new Error("canonical commit failed");
      }),
    ).rejects.toThrow("canonical commit failed");
    expect(await membership(first.id)).toEqual([{ group_id: first.groupId }]);
    expect(await membership(second.id)).toEqual([{ group_id: second.groupId }]);
    expect(await aliases()).toEqual([]);
  });
  it.each([
    { title: "Synthetic Alpha - Warm-up", protocol: "prewod" },
    { title: "Synthetic Alpha - Session", protocol: undefined },
    { title: "Synthetic Alpha - Daily Mobility", protocol: "daily" },
    { title: "Synthetic Alpha - Bouldering Activation", protocol: "prewod" },
    { title: "Synthetic Alpha\t-\tBouldering Activation", protocol: "prewod" },
    { title: "Synthetic Alpha - Deactivation", protocol: "postwod" },
    { title: "Synthetic Alpha - Warm-up", recordingRaw: malformedRecordingRaw },
    { title: "Synthetic Alpha - Session", protocol: "prewod", importedRaw: malformedImportedRaw },
  ])("merges 360s yoga/stretching copies shifted 70s with $title", async (testCase) => {
    const { title } = testCase;
    const protocol = "protocol" in testCase ? testCase.protocol : undefined;
    const recordingRawOverride = "recordingRaw" in testCase ? testCase.recordingRaw : undefined;
    const importedRaw = "importedRaw" in testCase ? testCase.importedRaw : undefined;
    const recording = await sourcedActivity({
      canonicalType: "yoga",
      created: "2026-09-01T09:00:00Z",
      sourceName: "Synthetic Alpha",
      raw: recordingRawOverride ?? recordingRaw(protocol),
    });
    const imported = await sourcedActivity({
      provider: "group-test-b",
      start: "2026-09-01T08:01:10Z",
      end: "2026-09-01T08:07:10Z",
      canonicalType: "stretching",
      name: title,
      raw: importedRaw,
    });
    await reconcile();
    expect(await membership(imported.id)).toEqual([{ group_id: recording.groupId }]);
    expect(await membership(recording.id)).toEqual([{ group_id: recording.groupId }]);
  });
  it("merges swapped types when explicit labels and structured protocols agree after normalization", async () => {
    const recording = await sourcedActivity({
      canonicalType: "stretching",
      created: "2026-09-01T09:00:00Z",
      sourceName: "Synthetic Alpha",
      raw: { sourceBundle: "com.synthetic.alpha", protocolType: "activation" },
    });
    const imported = await sourcedActivity({
      provider: "group-test-b",
      start: "2026-09-01T08:01:10Z",
      end: "2026-09-01T08:07:10Z",
      canonicalType: "yoga",
      sourceName: "  synthetic   ALPHA ",
      raw: { metadata: { protocolType: "warm-up" } },
    });
    await reconcile();
    expect(await membership(imported.id)).toEqual([{ group_id: recording.groupId }]);
  });
  it("keeps a sport-qualified title protocol that conflicts with the structured protocol separate", async () => {
    const recording = await sourcedActivity({
      canonicalType: "yoga",
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("daily"),
    });
    const imported = await sourcedActivity({
      provider: "group-test-b",
      start: "2026-09-01T08:01:10Z",
      end: "2026-09-01T08:07:10Z",
      canonicalType: "stretching",
      name: "Synthetic Alpha - Bouldering Activation",
    });
    await reconcile();
    await expectSeparate(recording, imported);
  });
  it("normalizes leading and trailing tabs in recording labels", async () => {
    const recording = await sourcedActivity({
      canonicalType: "yoga",
      created: "2026-09-01T09:00:00Z",
      sourceName: "\tSynthetic Alpha\t",
      raw: recordingRaw("prewod"),
    });
    const imported = await sourcedActivity({
      provider: "group-test-b",
      start: "2026-09-01T08:01:10Z",
      end: "2026-09-01T08:07:10Z",
      canonicalType: "stretching",
      sourceName: "synthetic alpha",
      raw: { metadata: { protocolType: "activation" } },
    });
    await reconcile();
    expect(await membership(imported.id)).toEqual([{ group_id: recording.groupId }]);
  });
  it("keeps a different recording brand separate", async () => {
    const recording = await sourcedActivity({
      canonicalType: "yoga",
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("prewod"),
    });
    const imported = await sourcedActivity({
      provider: "group-test-b",
      start: "2026-09-01T08:01:10Z",
      end: "2026-09-01T08:07:10Z",
      canonicalType: "stretching",
      sourceName: "Synthetic Beta",
      name: "Synthetic Beta - Warm-up",
    });
    await reconcile();
    await expectSeparate(recording, imported);
  });
  it("keeps conflicting structured protocols separate", async () => {
    const recording = await sourcedActivity({
      canonicalType: "yoga",
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("prewod"),
    });
    const imported = await sourcedActivity({
      provider: "group-test-b",
      start: "2026-09-01T08:01:10Z",
      end: "2026-09-01T08:07:10Z",
      canonicalType: "stretching",
      sourceName: "Synthetic Alpha",
      raw: { metadata: { protocolType: "postwod" } },
    });
    await reconcile();
    await expectSeparate(recording, imported);
  });
  it("keeps a title protocol that conflicts with the structured protocol separate", async () => {
    const recording = await sourcedActivity({
      canonicalType: "yoga",
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("daily"),
    });
    const imported = await sourcedActivity({
      provider: "group-test-b",
      start: "2026-09-01T08:01:10Z",
      end: "2026-09-01T08:07:10Z",
      canonicalType: "stretching",
      name: "Synthetic Alpha - Recovery / Cool-down",
    });
    await reconcile();
    await expectSeparate(recording, imported);
  });
  it.each([
    { label: "exactly 80% overlap", start: "2026-09-01T08:01:12Z", end: "2026-09-01T08:07:12Z" },
    { label: "below 80% overlap", start: "2026-09-01T08:01:20Z", end: "2026-09-01T08:07:20Z" },
    { label: "unequal durations", start: "2026-09-01T08:00:00Z", end: "2026-09-01T08:08:00Z" },
  ])("keeps $label separate despite matching attribution", async ({ start, end }) => {
    const recording = await sourcedActivity({
      canonicalType: "yoga",
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("prewod"),
    });
    const imported = await sourcedActivity({
      provider: "group-test-b",
      start,
      end,
      canonicalType: "stretching",
      name: "Synthetic Alpha - Warm-up",
    });
    await reconcile();
    await expectSeparate(recording, imported);
  });
  it("keeps a recording with a missing end separate", async () => {
    const recording = await sourcedActivity({
      canonicalType: "yoga",
      end: null,
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("prewod"),
    });
    const imported = await sourcedActivity({
      provider: "group-test-b",
      start: "2026-09-01T08:01:10Z",
      end: "2026-09-01T08:07:10Z",
      canonicalType: "stretching",
      name: "Synthetic Alpha - Warm-up",
    });
    await reconcile();
    await expectSeparate(recording, imported);
  });
  it("does not use synthesized one-hour ends as recorded durations", async () => {
    const recording = await sourcedActivity({
      canonicalType: "yoga",
      end: null,
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("prewod"),
    });
    const imported = await sourcedActivity({
      provider: "group-test-b",
      start: "2026-09-01T08:10:00Z",
      end: null,
      canonicalType: "stretching",
      name: "Synthetic Alpha - Warm-up",
    });
    await reconcile();
    await expectSeparate(recording, imported);
  });
  it.each(["My Synthetic Alpha Session - Warm-up", "Synthetic Alpha - "])(
    "keeps an incomplete app title claim separate: %s",
    async (name) => {
      const recording = await sourcedActivity({
        canonicalType: "yoga",
        sourceName: "Synthetic Alpha",
        raw: recordingRaw("prewod"),
      });
      const imported = await sourcedActivity({
        provider: "group-test-b",
        start: "2026-09-01T08:01:10Z",
        end: "2026-09-01T08:07:10Z",
        canonicalType: "stretching",
        name,
        raw: { metadata: { protocolType: "activation" } },
      });
      await reconcile();
      await expectSeparate(recording, imported);
    },
  );

  it("keeps contradictory imported explicit labels separate", async () => {
    const recording = await sourcedActivity({
      canonicalType: "yoga",
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("prewod"),
    });
    const imported = await sourcedActivity({
      provider: "group-test-b",
      start: "2026-09-01T08:01:10Z",
      end: "2026-09-01T08:07:10Z",
      canonicalType: "stretching",
      sourceName: "Synthetic Alpha",
      name: "Synthetic Alpha - Warm-up",
      raw: { sourceName: "Synthetic Beta" },
    });
    await reconcile();
    await expectSeparate(recording, imported);
  });
  it("keeps an import carrying its own writer bundle separate", async () => {
    const recording = await sourcedActivity({
      canonicalType: "yoga",
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("prewod"),
    });
    const imported = await sourcedActivity({
      provider: "group-test-b",
      start: "2026-09-01T08:01:10Z",
      end: "2026-09-01T08:07:10Z",
      canonicalType: "stretching",
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("activation"),
    });
    await reconcile();
    await expectSeparate(recording, imported);
  });
  it("does not merge one recording matching two imports", async () => {
    const recording = await sourcedActivity({
      canonicalType: "yoga",
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("prewod"),
    });
    const firstImport = await sourcedActivity({
      provider: "group-test-b",
      start: "2026-09-01T08:01:00Z",
      end: "2026-09-01T08:07:00Z",
      canonicalType: "stretching",
      name: "Synthetic Alpha - Warm-up",
    });
    const secondImport = await sourcedActivity({
      provider: "strava",
      start: "2026-09-01T07:59:00Z",
      end: "2026-09-01T08:05:00Z",
      canonicalType: "stretching",
      name: "Synthetic Alpha - Warm-up",
    });
    await reconcile();
    await expectSeparate(recording, firstImport);
    await expectSeparate(recording, secondImport);
    await expectSeparate(firstImport, secondImport);
  });
  it("keeps grouped same-type recordings separate from an import matching both", async () => {
    const firstRecording = await sourcedActivity({
      canonicalType: "yoga",
      created: "2026-09-01T09:00:00Z",
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("prewod"),
    });
    const secondRecording = await sourcedActivity({
      start: "2026-09-01T08:00:20Z",
      end: "2026-09-01T08:06:20Z",
      created: "2026-09-01T09:01:00Z",
      canonicalType: "yoga",
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("prewod"),
    });
    const imported = await sourcedActivity({
      provider: "group-test-b",
      start: "2026-09-01T08:01:00Z",
      end: "2026-09-01T08:07:00Z",
      canonicalType: "stretching",
      name: "Synthetic Alpha - Warm-up",
    });
    await reconcile();
    expect(await membership(secondRecording.id)).toEqual([{ group_id: firstRecording.groupId }]);
    await expectSeparate(firstRecording, imported);
  });
  it("ignores deleted and other-user matches when deciding uniqueness and eligibility", async () => {
    const recording = await sourcedActivity({
      canonicalType: "yoga",
      created: "2026-09-01T09:00:00Z",
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("prewod"),
    });
    const deletedDuplicate = await sourcedActivity({
      start: "2026-09-01T08:01:00Z",
      end: "2026-09-01T08:07:00Z",
      canonicalType: "yoga",
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("prewod"),
    });
    await context.db.execute(
      sql`UPDATE fitness.activity SET deleted_at = now() WHERE id = ${deletedDuplicate.id}`,
    );
    const owner = userId;
    userId = randomUUID();
    await context.db.execute(
      sql`INSERT INTO fitness.user_profile (id, name) VALUES (${userId}, 'Other owner')`,
    );
    const otherRecording = await sourcedActivity({
      canonicalType: "yoga",
      sourceName: "Synthetic Alpha",
      raw: recordingRaw("prewod"),
    });
    const otherImport = await sourcedActivity({
      provider: "group-test-b",
      start: "2026-09-01T08:01:10Z",
      end: "2026-09-01T08:07:10Z",
      canonicalType: "stretching",
      name: "Synthetic Alpha - Warm-up",
    });
    userId = owner;
    const imported = await sourcedActivity({
      provider: "group-test-b",
      start: "2026-09-01T08:01:10Z",
      end: "2026-09-01T08:07:10Z",
      canonicalType: "stretching",
      name: "Synthetic Alpha - Warm-up",
    });
    await reconcile();
    expect(await membership(imported.id)).toEqual([{ group_id: recording.groupId }]);
    await expectSeparate(otherRecording, otherImport);
  });

  it("keeps disjoint nested intervals with their outer interval and isolates a touching interval across unchanged re-runs", async () => {
    const outer = await activity(
      "group-test-a",
      "2026-09-01T08:00:00Z",
      "2026-09-01T11:00:00Z",
      "2026-09-01T07:00:00Z",
    );
    const nestedEarly = await activity(
      "group-test-b",
      "2026-09-01T08:10:00Z",
      "2026-09-01T08:20:00Z",
      "2026-09-01T09:00:00Z",
    );
    const nestedLate = await activity(
      "group-test-b",
      "2026-09-01T09:00:00Z",
      "2026-09-01T09:30:00Z",
      "2026-09-01T09:01:00Z",
    );
    const touching = await activity(
      "group-test-b",
      "2026-09-01T11:00:00Z",
      "2026-09-01T11:30:00Z",
      "2026-09-01T09:02:00Z",
    );
    const expectedGroupById = new Map([
      [outer.id, outer.groupId],
      [nestedEarly.id, outer.groupId],
      [nestedLate.id, outer.groupId],
      [touching.id, touching.groupId],
    ]);
    const expectStableMembership = async () => {
      for (const [id, groupId] of expectedGroupById) {
        expect(await membership(id)).toEqual([{ group_id: groupId }]);
      }
    };
    const groupRows = () =>
      executeWithSchema(
        context.db,
        z.object({
          id: z.guid(),
          user_id: z.guid(),
          anchor_activity_id: z.guid().nullable(),
          manual_merge: z.boolean(),
          confirmed_recording_activity_id: z.guid().nullable(),
          manual_merge_canonical_type: z.string().nullable(),
        }),
        sql`SELECT id, user_id, anchor_activity_id, manual_merge,
          confirmed_recording_activity_id, manual_merge_canonical_type
          FROM fitness.activity_group WHERE user_id = ${userId} ORDER BY id`,
      );

    await reconcile();
    await expectStableMembership();
    const aliasesAfterFirstRun = await aliases();
    expect(aliasesAfterFirstRun).toEqual(
      [
        { alias_id: nestedEarly.groupId, group_id: outer.groupId, reason: "merge" },
        { alias_id: nestedLate.groupId, group_id: outer.groupId, reason: "merge" },
      ].sort((left, right) => left.alias_id.localeCompare(right.alias_id)),
    );
    const groupsAfterFirstRun = await groupRows();

    await reconcile();
    await expectStableMembership();
    expect(await aliases()).toEqual(aliasesAfterFirstRun);
    expect(await groupRows()).toEqual(groupsAfterFirstRun);
  });
});
