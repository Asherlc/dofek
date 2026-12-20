import { randomUUID } from "node:crypto";
import { eq, inArray, type SQL, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  persistClimbingLogEntries,
  type SourceClimbingLogEntry,
} from "../../../../src/db/climbing-log-sync.ts";
import { executeWithSchema } from "../../../../src/db/execute-with-schema.ts";
import { activity } from "../../../../src/db/schema/activity.ts";
import { area, climb, climbingLogEntry } from "../../../../src/db/schema/climbing.ts";
import { TEST_USER_ID as userId } from "../../../../src/db/schema/core.ts";
import { setupTestDatabase, type TestContext } from "../../../../src/db/test-helpers.ts";
import { ensureProvider } from "../../../../src/db/tokens.ts";
import { countActivityOriginCalls } from "./activity-origin-call-test-helpers.ts";
import { ClimbingActivityLogEntryRepository } from "./climbing-activity-log-entry-repository.ts";
import { seedClimbingActivity } from "./climbing-integration-test-helpers.ts";
import { ProviderDetailRepository } from "./provider-detail-repository.ts";

describe("ClimbingActivityLogEntryRepository PostgreSQL projection", () => {
  let context: TestContext;
  beforeAll(async () => {
    context = await setupTestDatabase();
    await ensureProvider(context.db, "openbeta", "OpenBeta", undefined, userId);
  });
  afterEach(async () => {
    await context.db.delete(climbingLogEntry);
    await context.db.delete(climb);
    await context.db.update(area).set({ parentAreaId: null });
    await context.db.delete(area);
    await context.db
      .delete(activity)
      .where(inArray(activity.providerId, ["openbeta", "mountain-project", "kaya", "whoop"]));
  });
  afterAll(async () => {
    await context.cleanup();
  });
  const repo = () => new ClimbingActivityLogEntryRepository(context.db, userId, "UTC");
  async function write(source: SourceClimbingLogEntry) {
    const result = await persistClimbingLogEntries(context.db, {
      userId,
      providerId: "openbeta",
      entries: [source],
    });
    const [entry] = await repo().getLogEntries(result.logEntryIds);
    if (!entry) throw new Error("Expected projected log");
    return entry.toDetail();
  }
  function captureRepositoryQueries() {
    const statements: SQL[] = [];
    const captured = new ClimbingActivityLogEntryRepository(
      {
        execute: (query) => {
          if (typeof query !== "string") statements.push(query.getSQL());
          return context.db.execute(query);
        },
      },
      userId,
      "UTC",
    );
    return { captured, statements };
  }
  it("projects distinct source sessions in a visible group and follows late history, attachments and absence", async () => {
    await ensureProvider(context.db, "whoop", "WHOOP", undefined, userId);
    const recordedId = randomUUID();
    await context.db.insert(activity).values({
      id: recordedId,
      userId,
      providerId: "whoop",
      externalId: randomUUID(),
      canonicalType: "climbing",
      providerType: "climbing",
      startedAt: new Date("2026-11-10T01:00:00Z"),
      endedAt: new Date("2026-11-10T02:00:00Z"),
    });
    const seed = async (entries: SourceClimbingLogEntry[]) =>
      persistClimbingLogEntries(context.db, { userId, providerId: "openbeta", entries });
    const result = await seed([
      {
        externalId: "point-one",
        activityObservation: { recordedAt: "2026-11-10T01:10:00Z" },
        board: { externalId: "A", name: "Board" },
        attempts: [],
      },
      {
        externalId: "point-two",
        activityObservation: { recordedAt: "2026-11-10T01:14:00Z" },
        board: { externalId: "A", name: "Board" },
        attempts: [],
      },
      {
        externalId: "point-three",
        activityObservation: { recordedAt: "2026-11-10T01:15:00Z" },
        board: { externalId: "B", name: "Board" },
        attempts: [],
      },
      { externalId: "attached", activityId: recordedId, climbedOn: "2026-11-10", attempts: [] },
    ]);
    await context.db.execute(
      sql`UPDATE fitness.activity SET group_id = (SELECT group_id FROM fitness.activity WHERE id = ${recordedId}) WHERE user_id=${userId} AND provider_type='climbing_log'`,
    );
    const [group] = await context.db
      .select({ id: activity.groupId })
      .from(activity)
      .where(eq(activity.id, recordedId));
    if (!group) throw new Error("Expected group");
    const sessionQuery = await countActivityOriginCalls(context, () =>
      repo().getActivityLogSessions([group.id]),
    );
    const projected = sessionQuery.result.get(group.id);
    expect(projected).toHaveLength(2);
    expect(
      projected?.map((session) => [
        session.firstLoggedAt,
        session.lastLoggedAt,
        session.memberActivityIds.length,
      ]),
    ).toEqual([
      ["2026-11-10T01:10:00.000Z", "2026-11-10T01:14:00.000Z", 2],
      ["2026-11-10T01:15:00.000Z", "2026-11-10T01:15:00.000Z", 1],
    ]);
    expect(sessionQuery.calls).toBe(0);
    const canonicalLogs = await repo().getActivityLogEntries(group.id);
    expect(canonicalLogs.map((entry) => entry.toDetail().id).sort()).toEqual(
      [...result.logEntryIds].sort(),
    );
    expect(
      await new ClimbingActivityLogEntryRepository(
        context.db,
        randomUUID(),
        "UTC",
      ).getActivityLogSessions([group.id]),
    ).toEqual(new Map());
    await seed([
      {
        externalId: "earlier",
        activityObservation: { recordedAt: "2026-11-10T01:09:00Z" },
        board: { externalId: "A", name: "Board" },
        attempts: [],
      },
    ]);
    await context.db.execute(
      sql`UPDATE fitness.activity SET group_id=${group.id} WHERE user_id=${userId} AND provider_type='climbing_log'`,
    );
    const late = (await repo().getActivityLogSessions([group.id])).get(group.id);
    expect(late?.[0]?.memberActivityIds).toEqual(
      expect.arrayContaining(projected?.[0]?.memberActivityIds ?? []),
    );
    expect(late?.[0]?.firstLoggedAt).toBe("2026-11-10T01:09:00.000Z");
    expect(late?.[0]?.id).not.toBe(projected?.[0]?.id);
    await context.db
      .update(climbingLogEntry)
      .set({ providerAbsentAt: new Date() })
      .where(eq(climbingLogEntry.externalId, "earlier"));
    expect((await repo().getActivityLogSessions([group.id])).get(group.id)?.[0]?.id).toBe(
      projected?.[0]?.id,
    );
    await context.db
      .update(climbingLogEntry)
      .set({ activityId: recordedId })
      .where(eq(climbingLogEntry.externalId, "point-two"));
    expect(
      (await repo().getActivityLogSessions([group.id])).get(group.id)?.[0]?.memberActivityIds,
    ).toHaveLength(1);
    const limited = new ClimbingActivityLogEntryRepository(context.db, userId, "UTC", {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2026-11-11",
      endDateExclusive: "2026-11-12",
    });
    expect(await limited.getActivityLogSessions([group.id])).toEqual(new Map());
    expect(await repo().getActivityLogSessions([])).toEqual(new Map());
  });

  const route = {
    externalId: "route-one",
    name: "Route",
    kind: "route",
    publishedGrades: [{ value: "5.10a", system: "yds" }],
    pitches: [
      { externalId: "pitch-one", number: 1, publishedGrades: [{ value: "5.8", system: "yds" }] },
    ],
  } as const;
  it("returns batched details equal to individual reads with fewer statements and scoped access", async () => {
    const outings = await Promise.all(
      ["batch-first", "batch-empty", "batch-third", "batch-fourth"].map((externalId) =>
        seedClimbingActivity(context.db, "openbeta", externalId, new Date("2026-10-02T12:00:00Z")),
      ),
    );
    const [firstOuting, emptyOuting, thirdOuting, fourthOuting] = outings;
    if (
      !firstOuting?.groupId ||
      !emptyOuting?.groupId ||
      !thirdOuting?.groupId ||
      !fourthOuting?.groupId
    )
      throw new Error("Expected four canonical activity groups");
    const groups = [
      firstOuting.groupId,
      emptyOuting.groupId,
      thirdOuting.groupId,
      fourthOuting.groupId,
    ];
    const firstLog = await write({
      externalId: "batch-first-log",
      activityId: firstOuting.id,
      climbedOn: "2026-10-02",
      climb: route,
      attempts: [{ scope: "climb", ropeMethod: "lead" }],
    });
    const thirdLog = await write({
      externalId: "batch-third-log",
      activityId: thirdOuting.id,
      climbedOn: "2026-10-02",
      climb: { ...route, externalId: "batch-third-route" },
      attempts: [],
    });
    const fourthLog = await write({
      externalId: "batch-fourth-log",
      activityId: fourthOuting.id,
      climbedOn: "2026-10-02",
      climb: { ...route, externalId: "batch-fourth-route" },
      attempts: [],
    });

    const { captured, statements } = captureRepositoryQueries();
    const individual = new Map(
      await Promise.all(
        groups.map(
          async (groupId) =>
            [
              groupId,
              (await captured.getActivityLogEntries(groupId)).map((entry) => entry.toDetail()),
            ] as const,
        ),
      ),
    );
    const individualReads = statements.length;
    expect(individualReads).toBe(4);
    statements.length = 0;
    const batched = await captured.getActivityLogEntriesByActivityIds(groups);
    expect(statements.length).toBe(2);
    expect(
      new Map([...batched].map(([id, entries]) => [id, entries.map((entry) => entry.toDetail())])),
    ).toEqual(individual);
    const [firstGroup, emptyGroup, thirdGroup, fourthGroup] = groups;
    if (!firstGroup || !emptyGroup || !thirdGroup || !fourthGroup)
      throw new Error("Expected four canonical activity groups");
    expect(batched.get(emptyGroup)).toEqual([]);
    expect(batched.get(firstGroup)?.map((entry) => entry.toDetail().id)).toEqual([firstLog.id]);
    expect(batched.get(thirdGroup)?.map((entry) => entry.toDetail().id)).toEqual([thirdLog.id]);
    expect(batched.get(fourthGroup)?.map((entry) => entry.toDetail().id)).toEqual([fourthLog.id]);

    const limited = new ClimbingActivityLogEntryRepository(context.db, userId, "UTC", {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2026-10-02",
      endDateExclusive: "2026-10-03",
    });
    const limitedBatch = await limited.getActivityLogEntriesByActivityIds(groups);
    expect(limitedBatch).toEqual(batched);
    const outsideWindow = new ClimbingActivityLogEntryRepository(context.db, userId, "UTC", {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2026-10-03",
      endDateExclusive: "2026-10-04",
    });
    expect(await outsideWindow.getActivityLogEntriesByActivityIds(groups)).toEqual(new Map());
    const otherOwner = new ClimbingActivityLogEntryRepository(context.db, randomUUID(), "UTC");
    expect(await otherOwner.getActivityLogEntriesByActivityIds(groups)).toEqual(new Map());
  });
  it("keeps peer location resolution scoped to each requested activity group", async () => {
    const activities = await Promise.all(
      ["peer-target-a", "peer-source-a", "peer-target-b", "peer-source-b"].map((externalId) =>
        seedClimbingActivity(context.db, "openbeta", externalId, new Date("2026-10-02T12:00:00Z")),
      ),
    );
    const [targetA, sourceA, targetB, sourceB] = activities;
    if (!targetA?.groupId || !sourceA?.groupId || !targetB?.groupId || !sourceB)
      throw new Error("Expected peer activity groups");
    const firstLocation = await write({
      externalId: "peer-target-a-log",
      activityId: targetA.id,
      climb: { ...route, setting: "indoor" },
      raw: { session_id: "peer-session-a" },
      attempts: [],
    });
    const firstPeer = await write({
      externalId: "peer-source-a-log",
      activityId: sourceA.id,
      climb: { ...route, setting: "indoor", externalId: "peer-route-a" },
      areas: [
        {
          externalId: "peer-area-a",
          name: "Peer Area A",
          coordinates: { latitude: 11, longitude: 21 },
        },
      ],
      raw: { session_id: "peer-session-a" },
      attempts: [],
    });
    const secondLocation = await write({
      externalId: "peer-target-b-log",
      activityId: targetB.id,
      climb: { ...route, setting: "indoor", externalId: "peer-route-b" },
      raw: { session_id: "peer-session-b" },
      attempts: [],
    });
    const secondPeer = await write({
      externalId: "peer-source-b-log",
      activityId: sourceB.id,
      climb: { ...route, setting: "indoor", externalId: "peer-route-b-source" },
      areas: [
        {
          externalId: "peer-area-b",
          name: "Peer Area B",
          coordinates: { latitude: 31, longitude: 41 },
        },
      ],
      raw: { session_id: "peer-session-b" },
      attempts: [],
    });
    const groupIds = [targetA.groupId, sourceA.groupId, targetB.groupId];
    const { captured, statements } = captureRepositoryQueries();
    const individual = new Map(
      await Promise.all(
        groupIds.map(
          async (groupId) =>
            [
              groupId,
              (await captured.getActivityLogEntries(groupId)).map((entry) => entry.toDetail()),
            ] as const,
        ),
      ),
    );
    statements.length = 0;
    const batched = await captured.getActivityLogEntriesByActivityIds(groupIds);
    expect(statements.length).toBe(3);
    expect(
      new Map([...batched].map(([id, entries]) => [id, entries.map((entry) => entry.toDetail())])),
    ).toEqual(individual);
    expect(batched.get(targetA.groupId)?.[0]?.toDetail().mapLocation).toEqual(
      firstPeer.mapLocation,
    );
    expect(batched.get(targetB.groupId)?.[0]?.toDetail().mapLocation).toEqual(
      secondPeer.mapLocation,
    );
    expect(batched.get(targetA.groupId)?.[0]?.toDetail().mapLocation).not.toEqual(
      secondLocation.mapLocation,
    );
    expect(batched.get(targetB.groupId)?.[0]?.toDetail().mapLocation).not.toEqual(
      firstLocation.mapLocation,
    );
  });
  it("bounds attached entry membership work", async () => {
    const outing = await seedClimbingActivity(
      context.db,
      "openbeta",
      "membership-work-target",
      new Date("2026-10-02T10:00:00Z"),
    );
    const entry = await write({
      externalId: "membership-work-attached-entry",
      activityId: outing.id,
      climbedOn: "2026-10-02",
      climb: route,
      attempts: [],
    });
    await context.db.execute(sql`
      INSERT INTO fitness.activity (
        provider_id, user_id, external_id, canonical_type, provider_type, started_at
      )
      SELECT
        'openbeta', ${userId}, 'membership-work-unrelated-' || generated.activity_number::text,
        'climbing', 'climbing', NOW() - INTERVAL '1 day'
      FROM generate_series(1, 256) AS generated(activity_number)
    `);

    const { captured, statements } = captureRepositoryQueries();
    const entries = await captured.getActivityLogEntries(outing.groupId);
    expect(entries.map((row) => row.toDetail().id)).toEqual([entry.id]);
    const statement = statements[0];
    if (!statement) throw new Error("Expected attached entries SQL");
    const [planRow] = await executeWithSchema(
      context.db,
      z.object({ "QUERY PLAN": z.array(z.object({ Plan: z.json() })).length(1) }),
      sql`EXPLAIN (ANALYZE, FORMAT JSON) ${statement}`,
    );
    const plan = planRow?.["QUERY PLAN"][0]?.Plan;
    if (!plan) throw new Error("Expected an analyzed entries query plan");
    const rowsRemovedByJoinFilter: number[] = [];
    const nodes = [plan];
    for (const node of nodes) {
      if (typeof node !== "object" || node === null || Array.isArray(node)) continue;
      const rowsRemoved = node["Rows Removed by Join Filter"];
      if (typeof rowsRemoved === "number") rowsRemovedByJoinFilter.push(rowsRemoved);
      if (Array.isArray(node.Plans)) nodes.push(...node.Plans);
    }
    // Ten times the unrelated group count leaves headroom below the old quadratic 32k work.
    expect(Math.max(0, ...rowsRemovedByJoinFilter)).toBeLessThan(2560);
  });
  it("serves a log-specific gym ahead of shared climb geometry without changing the shared climb facts", async () => {
    const source = {
      ...route,
      coordinates: { latitude: 40, longitude: 10 },
      areas: [{ externalId: "source-area", name: "Source area" }],
    };
    const first = await write({
      externalId: "gym-log",
      climb: source,
      areas: [
        { externalId: "gym-a", name: "Gym A", coordinates: { latitude: 0, longitude: -120 } },
      ],
      attempts: [],
    });
    expect(first.areaPath?.map((area) => area.name)).toEqual(["Gym A"]);
    expect(first.climb?.areaPath.map((area) => area.name)).toEqual(["Source area"]);
    expect(first.climb?.coordinates).toEqual({ latitude: 40, longitude: 10 });
    expect(first.mapLocation).toMatchObject({
      scope: "area",
      name: "Gym A",
      coordinates: { latitude: 0, longitude: -120 },
    });
    const second = await write({
      externalId: "gym-log-b",
      climb: source,
      areas: [{ externalId: "gym-b", name: "Gym B", coordinates: null }],
      attempts: [],
    });
    expect(second.climb?.id).toBe(first.climb?.id);
    expect(second.areaPath?.map((area) => area.name)).toEqual(["Gym B"]);
    expect(second.mapLocation).toBeNull();
  });
  it("serves recorded locations even when the log has no named climb", async () => {
    const detail = await write({
      externalId: "gym-only",
      areas: [{ externalId: "gym", name: "Gym", coordinates: { latitude: 1, longitude: 2 } }],
      attempts: [],
    });
    expect(detail.climb).toBeNull();
    expect(detail.areaPath?.map((area) => area.name)).toEqual(["Gym"]);
    expect(detail.mapLocation).toMatchObject({
      scope: "area",
      name: "Gym",
      coordinates: { latitude: 1, longitude: 2 },
    });
  });
  it.each([
    { sends: 1, nextDay: false },
    { sends: 2, nextDay: false },
    { sends: 1, nextDay: true },
  ])(
    "combines $sends count-free Kaya sends with failed session attempts (next day: $nextDay)",
    async ({ sends, nextDay }) => {
      await ensureProvider(context.db, "kaya", "Kaya", undefined, userId);
      const [session] = await context.db
        .insert(activity)
        .values({
          userId,
          providerId: "kaya",
          externalId: "1000",
          providerType: "climbing",
          canonicalType: "climbing",
          startedAt: new Date("2026-10-02T12:00:00Z"),
        })
        .returning();
      if (!session) throw new Error("Expected session");
      const written = await persistClimbingLogEntries(context.db, {
        userId,
        providerId: "kaya",
        entries: [
          {
            externalId: "kaya:session:1000:attempted:1000_2001",
            activityId: session.id,
            climbedOn: "2026-10-02",
            discipline: "rock_climbing",
            climb: { ...route, externalId: "2001" },
            raw: { id: "1000_2001", sent: false, attempts: 1 },
            attempts: [{ scope: "climb", sourceResult: "Attempt", ropeMethod: "top_rope" }],
          },
          {
            externalId: "kaya:ascent:3001",
            activityId: session.id,
            climbedOn: nextDay ? "2026-10-03" : "2026-10-02",
            discipline: "rock_climbing",
            climb: { ...route, externalId: "2001" },
            raw: { session_id: "1000", attempts: null, ascent_type: { name: "Redpoint" } },
            attempts: [
              {
                scope: "climb",
                sourceResult: "Redpoint",
                qualifier: "free-send",
                ropeMethod: "top_rope",
              },
            ],
          },
        ],
      });
      if (sends === 2) {
        const repeated = await persistClimbingLogEntries(context.db, {
          userId,
          providerId: "kaya",
          entries: [
            {
              externalId: "kaya:ascent:3002",
              notes: "Second send comment",
              activityId: session.id,
              climbedOn: "2026-10-02",
              discipline: "rock_climbing",
              climb: { ...route, externalId: "2001" },
              raw: { session_id: "1000", attempts: null, ascent_type: { name: "Repeat" } },
              attempts: [
                {
                  scope: "climb",
                  sourceResult: "Repeat",
                  qualifier: "free-send",
                  ropeMethod: "top_rope",
                },
              ],
            },
          ],
        });
        const repeatedId = repeated.logEntryIds[0];
        if (!repeatedId) throw new Error("Expected repeat");
        expect(await repo().getProviderLogEntry("kaya", repeatedId)).toMatchObject({
          recordedClimbAttemptCount: 1,
          notes: "Second send comment",
          photoLogEntryId: repeatedId,
        });
      }
      const sentId = written.logEntryIds[1];
      if (!sentId) throw new Error("Expected send");
      const detail = await repo().getProviderLogEntry("kaya", sentId);
      expect(detail).toMatchObject({
        id: sentId,
        recordedClimbAttemptCount: sends === 1 ? 2 : 1,
        recordedClimbOutcome: "completed",
      });
      expect(detail?.attempts.filter((attempt) => attempt.outcome === "completed")).toHaveLength(1);
      expect(detail?.attempts.filter((attempt) => attempt.outcome === "failed")).toHaveLength(
        sends === 1 ? 1 : 0,
      );
      expect(detail?.attempts.every((attempt) => attempt.attemptIndex === null)).toBe(true);
      const logs = await repo().getActivityLogEntries(session.groupId);
      expect(logs).toHaveLength(sends === 1 ? 1 : 3);
      if (sends === 1) expect(logs[0]?.toDetail().recordedClimbAttemptCount).toBe(2);
      else
        expect(logs.map((log) => log.toDetail())).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              notes: "Second send comment",
              photoLogEntryId: expect.any(String),
            }),
          ]),
        );
    },
  );

  it.each([false, true])(
    "projects historical retained KAYA tags without rewriting raw source records (ascent: %s)",
    async (ascent) => {
      await ensureProvider(context.db, "kaya", "KAYA", undefined, userId);
      const tags = [
        { id: "custom", name: "Funky", tag_type_id: "81" },
        { id: "technical", name: "Technical", tag_type_id: "6" },
      ];
      const raw = ascent ? { climb: { tags } } : { tags };
      const written = await persistClimbingLogEntries(context.db, {
        userId,
        providerId: "kaya",
        entries: [
          {
            externalId: "historical-tags",
            climbedOn: "2026-10-02",
            raw,
            attempts: [{ scope: "climb" }],
          },
        ],
      });
      const id = written.logEntryIds[0];
      if (!id) throw new Error("Expected historical KAYA log");
      const [active] = await repo().getLogEntries([id]);
      const retained = await repo().getProviderLogEntry("kaya", id);
      const expected = [
        {
          providerId: "kaya",
          sourceKey: "custom",
          label: "Funky",
          categoryKey: "81",
          categoryLabel: null,
        },
        {
          providerId: "kaya",
          sourceKey: "technical",
          label: "Technical",
          categoryKey: "6",
          categoryLabel: "Style",
        },
      ];
      expect(active?.toDetail().tags).toEqual(expected);
      expect(retained?.tags).toEqual(expected);
      const [stored] = await context.db
        .select({ raw: climbingLogEntry.raw })
        .from(climbingLogEntry)
        .where(eq(climbingLogEntry.id, id));
      expect(stored?.raw).toEqual(raw);
    },
  );
  it("unions retained tags from a secondary KAYA activity member", async () => {
    await ensureProvider(context.db, "kaya", "KAYA", undefined, userId);
    const [preferred] = await context.db
      .insert(activity)
      .values({
        userId,
        providerId: "openbeta",
        externalId: "tags-preferred",
        canonicalType: "climbing",
        providerType: "climbing",
        startedAt: new Date("2026-10-02T10:00:00Z"),
      })
      .returning();
    if (!preferred?.groupId) throw new Error("Expected preferred activity group");
    const [other] = await context.db
      .insert(activity)
      .values({
        userId,
        providerId: "kaya",
        externalId: "tags-other",
        groupId: preferred.groupId,
        canonicalType: "climbing",
        providerType: "climbing",
        startedAt: new Date("2026-10-02T10:00:00Z"),
      })
      .returning();
    if (!other) throw new Error("Expected KAYA activity");
    const sharedClimb = { ...route, areas: [{ externalId: "tags-wall", name: "Wall" }] };
    await write({
      externalId: "tags-preferred-log",
      activityId: preferred.id,
      climb: sharedClimb,
      attempts: [
        {
          scope: "climb",
          ropeMethod: "lead",
          sourceResult: "Send",
          qualifier: "free-send",
          fellOrHung: false,
          usedAid: false,
        },
      ],
    });
    await persistClimbingLogEntries(context.db, {
      userId,
      providerId: "kaya",
      entries: [
        {
          externalId: "tags-other-log",
          activityId: other.id,
          climb: sharedClimb,
          attempts: [{ scope: "climb", ropeMethod: "lead" }],
          raw: { tags: [{ id: "technical", name: "Technical", tag_type_id: "6" }] },
        },
      ],
    });
    const details = (await repo().getActivityLogEntries(preferred.groupId)).map((entry) =>
      entry.toDetail(),
    );
    expect(details).toHaveLength(1);
    expect(details[0]?.providerId).toBe("openbeta");
    expect(details[0]?.tags).toEqual([
      {
        providerId: "kaya",
        sourceKey: "technical",
        label: "Technical",
        categoryKey: "6",
        categoryLabel: "Style",
      },
    ]);
  });
  it("retains private KAYA media provenance in Postgres while serving sanitized active and provider details", async () => {
    await ensureProvider(context.db, "kaya", "KAYA", undefined, userId);
    const raw = {
      photo: {
        photo_url: "https://upstream.test/private.jpg?token=secret",
        thumb_url: "https://upstream.test/thumb.jpg",
      },
      climb: { slug: "corner", color: "blue" },
      rating: 4,
    };
    const written = await persistClimbingLogEntries(context.db, {
      userId,
      providerId: "kaya",
      entries: [
        {
          externalId: "kaya:ascent:private-photo",
          climbedOn: "2026-10-02",
          attempts: [{ scope: "climb" }],
          raw,
        },
      ],
    });
    const id = written.logEntryIds[0];
    if (!id) throw new Error("Expected KAYA log");
    const [active] = await repo().getLogEntries([id]);
    const provider = new ProviderDetailRepository(context.db, userId);
    const detail = await provider.getRecordDetail("kaya", "climbingLogEntries", id);
    expect(active?.toDetail().raw).toEqual({ climb: { slug: "corner", color: "blue" }, rating: 4 });
    expect(detail?.raw).toEqual({ climb: { slug: "corner", color: "blue" }, rating: 4 });
    const [retained] = await context.db
      .select({ raw: climbingLogEntry.raw })
      .from(climbingLogEntry)
      .where(eq(climbingLogEntry.id, id));
    expect(retained?.raw).toEqual(raw);
    await context.db
      .update(climbingLogEntry)
      .set({ providerAbsentAt: new Date() })
      .where(eq(climbingLogEntry.id, id));
    const absent = await provider.getRecordDetail("kaya", "climbingLogEntries", id);
    expect(absent?.raw).toEqual({ climb: { slug: "corner", color: "blue" }, rating: 4 });
  });
  it.each([null, "indoor", "outdoor"] as const)(
    "uses the canonical catalogue setting when the source setting is %s",
    async (setting) => {
      const log = await write({
        externalId: "catalogue-setting",
        discipline: "rock_climbing",
        climb: { ...route, setting },
        attempts: [{ scope: "climb", ropeMethod: "lead" }],
      });
      expect(log.climb?.setting).toBe(setting ?? "outdoor");
      if (!log.climbId) throw new Error("Expected a catalogue climb");
      const [stored] = await context.db
        .select({ setting: climb.setting })
        .from(climb)
        .where(eq(climb.id, log.climbId));
      expect(stored?.setting).toBe(setting);
    },
  );
  it("uses the same selected source graph as activity detail for equivalent cross-provider logs", async () => {
    await ensureProvider(context.db, "mountain-project", "Mountain Project", undefined, userId);
    const [first] = await context.db
      .insert(activity)
      .values({
        userId,
        providerId: "openbeta",
        externalId: "equivalent-one",
        canonicalType: "climbing",
        providerType: "climbing",
        startedAt: new Date("2026-10-02T10:00:00Z"),
      })
      .returning();
    if (!first?.groupId) throw new Error("Expected group");
    const [second] = await context.db
      .insert(activity)
      .values({
        userId,
        providerId: "mountain-project",
        externalId: "equivalent-two",
        groupId: first.groupId,
        canonicalType: "climbing",
        providerType: "climbing",
        startedAt: new Date("2026-10-02T10:00:00Z"),
      })
      .returning();
    if (!second) throw new Error("Expected member");
    await write({
      externalId: "equivalent-openbeta",
      activityId: first.id,
      climbedOn: "2026-10-02",
      climb: {
        ...route,
        coordinates: { latitude: 10, longitude: 10 },
        areas: [{ externalId: "crag", name: "Crag" }],
      },
      attempts: [{ scope: "climb", ropeMethod: "lead", sourceResult: "Unrecognized result" }],
    });
    await persistClimbingLogEntries(context.db, {
      userId,
      providerId: "mountain-project",
      entries: [
        {
          externalId: "equivalent-mp",
          activityId: second.id,
          climbedOn: "2026-10-02",
          climb: {
            ...route,
            coordinates: { latitude: 40.007, longitude: -105.4 },
            areas: [{ externalId: "crag", name: "Crag" }],
          },
          attempts: [
            {
              scope: "climb",
              ropeMethod: "lead",
              sourceResult: "Send",
              qualifier: "free-send",
              usedAid: false,
              fellOrHung: false,
            },
          ],
        },
      ],
    });
    const detail = (await repo().getActivityLogEntries(first.groupId)).map((entry) =>
      entry.toDetail(),
    );
    expect(detail).toHaveLength(1);
    expect(detail[0]?.mapLocation?.providerId).toBe("mountain-project");
    const [native] = await context.db
      .insert(activity)
      .values({
        userId,
        providerId: "openbeta",
        externalId: "native-in-mixed-batch",
        canonicalType: "climbing",
        providerType: "climbing",
        startedAt: new Date("2026-10-03T10:00:00Z"),
      })
      .returning();
    if (!native?.groupId) throw new Error("Expected native activity group");
    const nativeLog = await write({
      externalId: "native-log-in-mixed-batch",
      activityId: native.id,
      climb: { ...route, externalId: "native-route", coordinates: { latitude: 0, longitude: 10 } },
      attempts: [],
    });
    const locations = await repo().getActivityMapLocations([first.groupId, native.groupId]);
    expect(locations.get(first.groupId)).toEqual(detail.map((entry) => entry.mapLocation));
    expect(locations.get(native.groupId)).toEqual([nativeLog.mapLocation]);
  });
  it("batches native source points across canonical activity members without crossing ownership", async () => {
    const [first] = await context.db
      .insert(activity)
      .values({
        userId,
        providerId: "openbeta",
        externalId: "map-session-one",
        canonicalType: "climbing",
        providerType: "rock-climbing",
        startedAt: new Date("2026-10-02T12:00:00Z"),
      })
      .returning();
    if (!first?.groupId) throw new Error("Expected canonical activity group");
    const [second] = await context.db
      .insert(activity)
      .values({
        userId,
        providerId: "openbeta",
        externalId: "map-session-two",
        groupId: first.groupId,
        canonicalType: "climbing",
        providerType: "rock-climbing",
        startedAt: new Date("2026-10-02T12:00:00Z"),
      })
      .returning();
    if (!second) throw new Error("Expected second activity member");
    const exact = await write({
      externalId: "exact-map-log",
      activityId: first.id,
      attempts: [{ scope: "climb", ropeMethod: "lead" }],
      climb: { ...route, coordinates: { latitude: 0, longitude: -122.25 } },
    });
    const areaLog = await write({
      externalId: "area-map-log",
      activityId: second.id,
      attempts: [{ scope: "climb", ropeMethod: "lead" }],
      climb: {
        ...route,
        externalId: "area-route",
        areas: [
          {
            externalId: "outer-map-area",
            name: "Outer",
            coordinates: { latitude: 12, longitude: 0 },
          },
          {
            externalId: "near-map-area",
            name: "Nearest",
            coordinates: { latitude: 40.01, longitude: -105.28 },
          },
          { externalId: "unknown-map-wall", name: "Wall" },
        ],
      },
    });
    await write({
      externalId: "repeated-map-log",
      activityId: second.id,
      attempts: [{ scope: "climb", ropeMethod: "lead" }],
      climb: { externalId: "area-route" },
    });
    await write({
      externalId: "no-map-log",
      activityId: first.id,
      title: "No GPS",
      attempts: [{ scope: "climb" }],
    });
    await write({
      externalId: "unattached-map-log",
      attempts: [{ scope: "climb", ropeMethod: "lead" }],
      climb: {
        ...route,
        externalId: "unattached-route",
        coordinates: { latitude: 50, longitude: 50 },
      },
    });
    const locationQuery = await countActivityOriginCalls(context, () =>
      repo().getActivityMapLocations([first.groupId]),
    );
    const locations = locationQuery.result;
    expect(locations.get(first.groupId)).toEqual(
      expect.arrayContaining([exact.mapLocation, areaLog.mapLocation]),
    );
    expect(locations.get(first.groupId)).toHaveLength(2);
    expect(locationQuery.calls).toBe(0);
    expect(
      await new ClimbingActivityLogEntryRepository(
        context.db,
        "00000000-0000-4000-8000-000000000099",
        "UTC",
      ).getActivityMapLocations([first.groupId]),
    ).toEqual(new Map());
    await context.db
      .update(climbingLogEntry)
      .set({ providerAbsentAt: new Date() })
      .where(eq(climbingLogEntry.id, exact.id));
    expect((await repo().getActivityMapLocations([first.groupId])).get(first.groupId)).toEqual([
      areaLog.mapLocation,
    ]);
    await context.db
      .update(activity)
      .set({ deletedAt: new Date() })
      .where(eq(activity.id, second.id));
    expect(await repo().getActivityMapLocations([first.groupId])).toEqual(new Map());
  });
  it("keeps the native gym pin inferred from an indoor log in another activity", async () => {
    const [unlocated, located] = await context.db
      .insert(activity)
      .values(
        ["unlocated", "located"].map((label) => ({
          userId,
          providerId: "openbeta",
          externalId: `indoor-map-${label}`,
          canonicalType: "climbing" as const,
          providerType: "climbing",
          startedAt: new Date("2026-10-02T12:00:00Z"),
        })),
      )
      .returning();
    if (!unlocated?.groupId || !located?.groupId) throw new Error("Expected activity groups");
    const raw = { session_id: "indoor-map-session" };
    await write({
      externalId: "unlocated-indoor-map-log",
      activityId: unlocated.id,
      climb: { ...route, externalId: "unlocated-indoor-route", setting: "indoor" },
      raw,
      attempts: [],
    });
    const gym = await write({
      externalId: "located-indoor-map-log",
      activityId: located.id,
      climb: { ...route, externalId: "located-indoor-route", setting: "indoor" },
      areas: [
        { externalId: "map-gym", name: "Map Gym", coordinates: { latitude: 10, longitude: 20 } },
      ],
      raw,
      attempts: [],
    });
    expect(gym.mapLocation?.scope).toBe("area");
    const locations = await repo().getActivityMapLocations([unlocated.groupId]);
    expect(locations.get(unlocated.groupId)).toEqual([gym.mapLocation]);
  });
  it("reads map-only fields for unambiguous native pins without hydrating attempt detail", async () => {
    const [first] = await context.db
      .insert(activity)
      .values({
        userId,
        providerId: "openbeta",
        externalId: "fast-map-first",
        canonicalType: "climbing",
        providerType: "climbing",
        startedAt: new Date("2026-10-02T12:00:00Z"),
      })
      .returning();
    if (!first?.groupId) throw new Error("Expected canonical activity group");
    const [second] = await context.db
      .insert(activity)
      .values({
        userId,
        providerId: "openbeta",
        externalId: "fast-map-second",
        groupId: first.groupId,
        canonicalType: "climbing",
        providerType: "climbing",
        startedAt: new Date("2026-10-02T12:00:00Z"),
      })
      .returning();
    if (!second) throw new Error("Expected second activity member");
    const firstLog = await write({
      externalId: "fast-map-log-one",
      activityId: first.id,
      climbedOn: "2026-10-02",
      climb: {
        ...route,
        externalId: "fast-map-route-one",
        name: "Fast Pin One",
        coordinates: { latitude: 10, longitude: 20 },
      },
      attempts: [{ scope: "climb", ropeMethod: "lead", sourceResult: "Send" }],
    });
    const secondLog = await write({
      externalId: "fast-map-log-two",
      activityId: second.id,
      climbedOn: "2026-10-02",
      climb: {
        ...route,
        externalId: "fast-map-route-two",
        name: "Fast Pin Two",
        coordinates: { latitude: 30, longitude: 40 },
      },
      attempts: [{ scope: "climb", ropeMethod: "lead", sourceResult: "Send" }],
    });
    const { captured, statements } = captureRepositoryQueries();
    const locations = await captured.getActivityMapLocations([first.groupId]);
    expect(locations.get(first.groupId)).toEqual(
      expect.arrayContaining([firstLog.mapLocation, secondLog.mapLocation]),
    );
    expect(locations.get(first.groupId)).toHaveLength(2);
    expect(statements.length).toBeGreaterThan(0);
    const scannedRelations: string[] = [];
    for (const statement of statements) {
      const [row] = await executeWithSchema(
        context.db,
        z.object({ "QUERY PLAN": z.array(z.object({ Plan: z.json() })).length(1) }),
        sql`EXPLAIN (ANALYZE, FORMAT JSON) ${statement}`,
      );
      const plan = row?.["QUERY PLAN"][0]?.Plan;
      if (!plan) throw new Error("Expected an executed PostgreSQL plan");
      const nodes = [plan];
      for (const node of nodes) {
        if (typeof node !== "object" || node === null || Array.isArray(node)) continue;
        const relation = node["Relation Name"];
        if (typeof relation === "string" && Number(node["Actual Loops"]) > 0) {
          scannedRelations.push(relation);
        }
        if (Array.isArray(node.Plans)) nodes.push(...node.Plans);
      }
    }
    expect(scannedRelations).toContain("climbing_log_entry");
    expect(scannedRelations).not.toContain("climbing_attempt");
  });
  it("projects native Climb points before the nearest native Area point", async () => {
    const first = await write({
      externalId: "mapped-log",
      climb: {
        ...route,
        coordinates: { latitude: 12, longitude: 0 },
        areas: [
          { externalId: "region", name: "Region", coordinates: { latitude: 40, longitude: -120 } },
          { externalId: "crag", name: "Crag", coordinates: { latitude: 0, longitude: -122.25 } },
          { externalId: "wall", name: "Wall" },
        ],
      },
      attempts: [{ scope: "climb", ropeMethod: "lead" }],
    });
    expect(first.mapLocation).toEqual({
      coordinates: { latitude: 12, longitude: 0 },
      scope: "climb",
      objectId: first.climbId,
      providerId: "openbeta",
      name: "Route",
    });
    const updated = await write({
      externalId: "mapped-log",
      climb: { externalId: "route-one", coordinates: null },
      attempts: [{ scope: "climb", ropeMethod: "lead" }],
    });
    expect(updated.climb?.areaPath.map((area) => area.name)).toEqual(["Region", "Crag", "Wall"]);
    const crag = updated.climb?.areaPath.find((area) => area.externalId === "crag");
    if (!crag) throw new Error("Expected source Crag");
    expect(updated.mapLocation).toEqual({
      coordinates: { latitude: 0, longitude: -122.25 },
      scope: "area",
      objectId: crag.id,
      providerId: "openbeta",
      name: "Crag",
    });
    expect(updated.climb?.coordinates).toBeNull();
  });

  it.each([
    { sourceResult: "Redpoint", outcome: "completed", labels: ["sent"] },
    { sourceResult: "failed", outcome: "failed", labels: [] },
    { sourceResult: null, outcome: "completed", labels: ["sent"] },
    { sourceResult: "Unrecognized result", outcome: null, labels: [] },
  ])("computes $outcome from stored source evidence", async ({ sourceResult, outcome, labels }) => {
    const before = await write({
      externalId: "source-result",
      discipline: "rock_climbing",
      climb: route,
      attempts: [{ scope: "climb", ropeMethod: "lead", fellOrHung: false, usedAid: false }],
    });
    await context.db.execute(sql`
      UPDATE fitness.climbing_attempt SET source_result = ${sourceResult}
      WHERE climbing_log_entry_id = ${before.id}::uuid
    `);
    const [entry] = await repo().getLogEntries([before.id]);
    expect(entry?.toDetail()).toMatchObject({
      recordedClimbAttemptCount: 1,
      recordedPitchAttemptCount: 0,
      recordedClimbOutcome: outcome,
      attempts: [{ outcome, rockResultLabels: labels }],
    });
  });
  it.each([
    {
      name: "clean completion",
      sourceResult: "completed",
      fellOrHung: false,
      usedAid: false,
      freeSend: true,
    },
    {
      name: "failed attempt",
      sourceResult: "failed",
      fellOrHung: null,
      usedAid: null,
      freeSend: false,
    },
    {
      name: "completion with a fall or hang",
      sourceResult: "completed",
      fellOrHung: true,
      usedAid: false,
      freeSend: false,
    },
    {
      name: "completion using aid",
      sourceResult: "completed",
      fellOrHung: false,
      usedAid: true,
      freeSend: false,
    },
    {
      name: "completion with unknown fall or hang",
      sourceResult: "completed",
      fellOrHung: null,
      usedAid: false,
      freeSend: null,
    },
    {
      name: "unknown outcome",
      sourceResult: "Unrecognized result",
      fellOrHung: false,
      usedAid: false,
      freeSend: null,
    },
    {
      name: "unlabeled OpenBeta completion",
      sourceResult: null,
      fellOrHung: null,
      usedAid: null,
      freeSend: true,
    },
  ])(
    "projects free-send evidence for $name",
    async ({ sourceResult, fellOrHung, usedAid, freeSend }) => {
      const log = await write({
        externalId: "free-send-evidence",
        discipline: "rock_climbing",
        climb: route,
        attempts: [{ scope: "climb", ropeMethod: "lead", sourceResult, fellOrHung, usedAid }],
      });
      expect(log).toMatchObject({ freeSend });
    },
  );
  it.each([{ outcomes: ["failed", "completed"] }, { outcomes: ["completed", "failed"] }] as const)(
    "retains a free send across mixed attempts $outcomes",
    async ({ outcomes }) => {
      const log = await write({
        externalId: "mixed-free-send-evidence",
        discipline: "rock_climbing",
        climb: route,
        attempts: outcomes.map((sourceResult, index) => ({
          scope: "climb",
          attemptIndex: index + 1,
          ropeMethod: "lead",
          sourceResult,
          fellOrHung: sourceResult === "failed",
          usedAid: false,
        })),
      });
      expect(log).toMatchObject({ freeSend: true, recordedClimbAttemptCount: 2 });
      expect(log.attempts.map((attempt) => attempt.outcome)).toEqual(outcomes);
    },
  );
  it("projects a completed pitch without claiming route completion", async () => {
    const log = await write({
      externalId: "pitch-only",
      discipline: "rock_climbing",
      climb: route,
      attempts: [
        {
          scope: "pitch",
          pitch: { number: 1 },
          ropeMethod: "lead",
          sourceResult: "Onsight",
          qualifier: "free-onsight",
        },
        { scope: "pitch", pitch: { number: 1 }, ropeMethod: "lead" },
      ],
      reportedAttemptCounts: [{ scope: "pitch", pitch: { number: 1 }, count: 2 }],
    });
    expect(log).toMatchObject({
      recordedClimbAttemptCount: 0,
      recordedPitchAttemptCount: 2,
      recordedClimbOutcome: null,
      pitchResults: [
        { recordedAttemptCount: 2, recordedOutcome: "completed", displayGrade: "5.8" },
      ],
    });
    expect(
      log.attempts.find((attempt) => attempt.outcome === "completed")?.rockResultLabels,
    ).toEqual(["sent", "Onsight"]);
  });
  it("counts one whole try and two pitch children separately", async () => {
    const log = await write({
      externalId: "grouped",
      climb: route,
      attempts: [
        {
          scope: "climb",
          sourceKey: "whole",
          ropeMethod: "lead",
          sourceResult: "completed",
          usedAid: true,
        },
        {
          scope: "pitch",
          pitch: { number: 1 },
          parentSourceKey: "whole",
          ropeMethod: "lead",
          sourceResult: "completed",
        },
        { scope: "pitch", parentSourceKey: "whole", ropeMethod: "lead", sourceResult: "failed" },
      ],
    });
    expect(log).toMatchObject({
      recordedClimbAttemptCount: 1,
      recordedPitchAttemptCount: 2,
      recordedClimbOutcome: "completed",
    });
    const whole = log.attempts.find((attempt) => attempt.scope === "climb");
    expect(whole?.rockResultLabels).toEqual([]);
    expect(
      log.attempts
        .filter((attempt) => attempt.scope === "pitch")
        .map((attempt) => attempt.parentAttemptId),
    ).toEqual([whole?.id, whole?.id]);
  });
  it("keeps unidentified pitch results visible without inventing shared identity", async () => {
    const log = await write({
      externalId: "unidentified",
      climb: route,
      attempts: [
        {
          scope: "pitch",
          ropeMethod: "lead",
          sourceResult: "completed",
          notes: "First unidentified pitch",
        },
        {
          scope: "pitch",
          ropeMethod: "lead",
          sourceResult: "failed",
          notes: "Another unidentified pitch",
        },
      ],
    });
    expect(log.pitchResults).toHaveLength(2);
    expect(log.pitchResults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pitch: null,
          recordedAttemptCount: 1,
          recordedOutcome: "completed",
        }),
        expect.objectContaining({
          pitch: null,
          recordedAttemptCount: 1,
          recordedOutcome: "failed",
        }),
      ]),
    );
    expect(new Set(log.pitchResults.flatMap((result) => result.attemptIds)).size).toBe(2);
  });
  it("preserves reported grades while displaying current shared grades hierarchy and coordinates", async () => {
    const first = await write({
      externalId: "old",
      climbedOn: "2026-10-01",
      reportedGrades: [{ value: "5.9", system: "yds" }],
      climb: {
        ...route,
        areas: [
          { externalId: "country", name: "Country" },
          { externalId: "wall", name: "Wall", coordinates: { latitude: 0, longitude: -122.25 } },
        ],
      },
      attempts: [
        { scope: "climb", ropeMethod: "lead", sourceResult: "Send", qualifier: "free-send" },
      ],
    });
    await write({
      externalId: "new",
      climb: {
        ...route,
        name: "Renamed",
        publishedGrades: [{ value: "5.11a", system: "yds" }],
        areas: [
          { externalId: "country", name: "Country" },
          { externalId: "wall", name: "Renamed wall" },
        ],
      },
      attempts: [{ scope: "climb", ropeMethod: "lead" }],
    });
    const [entry] = await repo().getLogEntries([first.id]);
    expect(entry?.toDetail()).toMatchObject({
      reportedGrades: [{ value: "5.9", system: "yds" }],
      displayGrade: "5.11a",
      climb: {
        name: "Renamed",
        publishedGrades: [{ value: "5.11a", system: "yds" }],
        areaPath: [
          { name: "Country" },
          { name: "Renamed wall", coordinates: { latitude: 0, longitude: -122.25 } },
        ],
      },
    });
  });
  it("retains nullable summit data and excludes aid and dabs from free sends", async () => {
    const summit = await write({
      externalId: "summit",
      discipline: "mountaineering",
      climb: { externalId: "summit-one", kind: "summit", name: "Summit" },
      attempts: [{ scope: "climb", sourceResult: "completed" }],
    });
    expect(summit).toMatchObject({
      climbedOn: null,
      displayGrade: null,
      recordedClimbAttemptCount: 1,
      recordedClimbOutcome: "completed",
      freeSend: null,
      climb: { publishedGrades: [] },
    });
    expect(summit.attempts[0]?.rockResultLabels).toEqual([]);
    const dab = await write({
      externalId: "dab",
      discipline: "rock_climbing",
      climb: {
        externalId: "boulder-one",
        kind: "boulder",
        publishedGrades: [{ value: "V4", system: "v_scale" }],
      },
      attempts: [
        {
          scope: "climb",
          sourceResult: "Dab",
          qualifier: "dab",
          fellOrHung: false,
          usedAid: false,
        },
      ],
    });
    expect(dab).toMatchObject({ recordedClimbOutcome: "completed", freeSend: false });
    expect(dab.attempts[0]?.rockResultLabels).toEqual([]);
  });
  it("loads attached logs for a hiking activity without changing source dates", async () => {
    const [parent] = await context.db
      .insert(activity)
      .values({
        userId,
        providerId: "openbeta",
        externalId: "hike",
        canonicalType: "hiking",
        providerType: "hike",
        startedAt: new Date("2026-10-02T00:00:00Z"),
      })
      .returning();
    if (!parent?.groupId) throw new Error("Expected hiking group");
    const log = await write({
      externalId: "hiking-log",
      activityId: parent.id,
      climbedOn: "2026-10-01",
      discipline: "mountaineering",
      climb: { externalId: "summit", kind: "summit" },
      attempts: [{ scope: "climb", sourceResult: "completed" }],
    });
    expect(
      (await repo().getActivityLogEntries(parent.groupId)).map((entry) => entry.toDetail()),
    ).toEqual([log]);
  });
  it("applies the access window to the source-resolved activity date", async () => {
    const [outing] = await context.db
      .insert(activity)
      .values({
        userId,
        providerId: "openbeta",
        externalId: "offset-access",
        canonicalType: "climbing",
        providerType: "climbing",
        startedAt: new Date("2026-10-02T00:30:00Z"),
        localTimeSource: "provider_offset",
        startUtcOffsetMinutes: 120,
        endUtcOffsetMinutes: 120,
      })
      .returning();
    if (!outing?.groupId) throw new Error("Expected activity group");
    const log = await write({
      externalId: "offset-access-log",
      activityId: outing.id,
      climbedOn: "2026-10-01",
      climb: { ...route, coordinates: { latitude: 12, longitude: 0 } },
      attempts: [{ scope: "climb", ropeMethod: "lead" }],
    });
    const accessWindow = {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2026-10-02",
      endDateExclusive: "2026-10-03",
    } as const;
    const limited = new ClimbingActivityLogEntryRepository(
      context.db,
      userId,
      "America/Los_Angeles",
      accessWindow,
    );
    expect(
      (await limited.getActivityLogEntries(outing.groupId)).map((row) => row.toDetail().id),
    ).toEqual([log.id]);
    expect((await limited.getActivityMapLocations([outing.groupId])).get(outing.groupId)).toEqual([
      log.mapLocation,
    ]);
    const outside = new ClimbingActivityLogEntryRepository(
      context.db,
      userId,
      "America/Los_Angeles",
      {
        kind: "limited",
        paid: false,
        reason: "free_recent_week",
        startDate: "2026-10-03",
        endDateExclusive: "2026-10-04",
      },
    );
    expect(await outside.getActivityLogEntries(outing.groupId)).toEqual([]);
    expect(await outside.getActivityMapLocations([outing.groupId])).toEqual(new Map());
    let movedOutsideWindow = false;
    const concurrentUpdate = new ClimbingActivityLogEntryRepository(
      {
        execute: async (query) => {
          const result = await context.db.execute(query);
          if (!movedOutsideWindow) {
            await context.db
              .update(activity)
              .set({ startedAt: new Date("2026-10-01T00:30:00Z") })
              .where(eq(activity.id, outing.id));
            movedOutsideWindow = true;
          }
          return result;
        },
      },
      userId,
      "America/Los_Angeles",
      accessWindow,
    );
    expect(await concurrentUpdate.getActivityMapLocations([outing.groupId])).toEqual(new Map());
  });
});
