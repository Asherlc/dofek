import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import type { AccessWindow } from "../billing/entitlement.ts";
import type { ClimbingLogEntryDetail } from "../contracts/climbing-log-contracts.ts";
import { serializeClimbingLogEntryDetailResponse } from "../contracts/climbing-log-contracts.ts";
import { ClimbingActivityLogEntryRepository } from "./climbing-activity-log-entry-repository.ts";
import {
  climbingActivitySessionFixtures,
  climbingAttemptFixture,
  climbingBoardSeshGradeSortFixtures,
  climbingConflictingResultFixtures,
  climbingConsolidationCases,
  climbingGradeSortFixtures,
  climbingLogDatabaseFixture,
  climbingLogEntryFixture,
  climbingMapPinDatabaseFixture,
  climbingMapTestCases,
  climbingKayaHistoryFixture as kayaHistory,
  climbingNamedLogEntryFixture as named,
} from "./climbing-test-helpers.ts";

function repositoryForQuery(execute: ReturnType<typeof vi.fn>, accessWindow?: AccessWindow) {
  return new ClimbingActivityLogEntryRepository(
    { execute },
    "20000000-0000-4000-8000-000000000002",
    "UTC",
    accessWindow,
  );
}

function repository(logs: ClimbingLogEntryDetail[]) {
  const execute = vi.fn().mockResolvedValue(logs.map(climbingLogDatabaseFixture));
  return repositoryForQuery(execute);
}

describe("ClimbingActivityLogEntryRepository", () => {
  it.each([
    { access: "full", accessWindow: undefined, expectedReferences: 1 },
    {
      access: "restricted",
      accessWindow: {
        kind: "limited",
        paid: false,
        reason: "free_recent_week",
        startDate: "2026-10-01",
        endDateExclusive: "2026-10-08",
      },
      expectedReferences: 2,
    },
  ] as const)(
    "references activity groups as needed for $access access",
    async ({ accessWindow, expectedReferences }) => {
      const activityId = "20000000-0000-4000-8000-000000000002";
      const execute = vi.fn().mockResolvedValue([]);
      await repositoryForQuery(execute, accessWindow).getActivityLogEntries(activityId);
      const query = new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0]);
      expect([...query.sql.matchAll(/fitness\.v_activity_group/g)]).toHaveLength(
        expectedReferences,
      );
    },
  );

  it("batches exact session peers and returns only the requested log occurrences", async () => {
    const unknown = named("boardsesh");
    if (!unknown.climb) throw new Error("Expected climb fixture");
    unknown.climb = { ...unknown.climb, setting: "indoor", areaPath: [] };
    unknown.areaPath = [];
    unknown.raw = { sessionId: "first-session" };
    const repeat = { ...unknown, id: "20000000-0000-4000-8000-000000000011" };
    const other = {
      ...unknown,
      id: "20000000-0000-4000-8000-000000000012",
      raw: { session_id: "second-session" },
    };
    const known = named("boardsesh", "20000000-0000-4000-8000-000000000013");
    if (!known.climb) throw new Error("Expected climb fixture");
    known.climb = { ...known.climb, setting: "indoor" };
    known.raw = { session_id: "first-session" };
    const otherKnown = {
      ...known,
      id: "20000000-0000-4000-8000-000000000014",
      raw: { sessionId: "second-session" },
    };
    const execute = vi
      .fn()
      .mockResolvedValueOnce([unknown, repeat, other].map(climbingLogDatabaseFixture))
      .mockResolvedValueOnce([known, otherKnown, unknown].map(climbingLogDatabaseFixture));
    const repo = new ClimbingActivityLogEntryRepository({ execute }, unknown.userId, "UTC");
    const resolved = await repo.getLogEntries([unknown.id, repeat.id, other.id]);
    expect(resolved.map((log) => log.toDetail().id)).toEqual([unknown.id, repeat.id, other.id]);
    for (const log of resolved) {
      expect(log.toDetail().areaPath).toEqual(known.climb.areaPath);
    }
    expect(new PgDialect().sqlToQuery(execute.mock.calls[1]?.[0]).params).toEqual(
      expect.arrayContaining([unknown.providerId, "first-session", "second-session"]),
    );
  });

  it("propagates a session context read failure instead of returning a partial location", async () => {
    const unknown = named("boardsesh");
    if (!unknown.climb) throw new Error("Expected climb fixture");
    unknown.climb = { ...unknown.climb, setting: "indoor", areaPath: [] };
    unknown.areaPath = [];
    unknown.raw = { sessionId: "session" };
    const execute = vi
      .fn()
      .mockResolvedValueOnce([climbingLogDatabaseFixture(unknown)])
      .mockRejectedValueOnce(new Error("Session context unavailable"));
    await expect(
      new ClimbingActivityLogEntryRepository({ execute }, unknown.userId, "UTC").getLogEntries([
        unknown.id,
      ]),
    ).rejects.toThrow("Session context unavailable");
  });

  describe("getActivityLogSessions", () => {
    const { activityId, otherActivityId, firstSessionId, secondSessionId, rows } =
      climbingActivitySessionFixtures();

    it("groups multiple source sessions under their canonical activities", async () => {
      const execute = vi.fn().mockResolvedValue(rows);
      const repo = repositoryForQuery(execute);

      const sessions = await repo.getActivityLogSessions([activityId, otherActivityId]);

      expect(sessions.get(activityId)).toEqual([
        expect.objectContaining({ id: firstSessionId, providerId: "kilter" }),
        expect.objectContaining({ id: secondSessionId, providerId: "kilter" }),
      ]);
      expect(sessions.get(otherActivityId)).toEqual([
        expect.objectContaining({ id: "30000000-0000-4000-8000-000000000003" }),
      ]);
      const query = new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0]);
      expect(query.params).toEqual(
        expect.arrayContaining([
          "20000000-0000-4000-8000-000000000002",
          activityId,
          otherActivityId,
        ]),
      );
    });

    it("returns an empty map without querying for an empty activity selection", async () => {
      const execute = vi.fn();
      const repo = repositoryForQuery(execute);

      await expect(repo.getActivityLogSessions([])).resolves.toEqual(new Map());
      expect(execute).not.toHaveBeenCalled();
    });

    it("validates rows returned from the database boundary", async () => {
      const execute = vi
        .fn()
        .mockResolvedValue([{ ...rows[0], activityId: "invalid-activity-id" }]);
      const repo = repositoryForQuery(execute);

      await expect(repo.getActivityLogSessions([activityId])).rejects.toThrow();
    });
  });

  it("combines a count-free Kaya send with known failed attempts and preserves identities", async () => {
    const { send, failed } = kayaHistory();
    const logs = await repository([send, failed]).getActivityLogEntries("activity");
    expect(logs).toHaveLength(1);
    expect(logs[0]?.toDetail()).toMatchObject({
      id: send.id,
      chartAnnotations: [expect.objectContaining({ startedAt: "2026-10-01T17:15:00.000Z" })],
      recordedClimbAttemptCount: 2,
      recordedClimbOutcome: "completed",
      attempts: [
        { id: send.attempts[0]?.id, outcome: "completed", attemptIndex: null },
        { id: failed.attempts[0]?.id, outcome: "failed", attemptIndex: null },
      ],
    });
  });
  it("keeps an unknown failed-attempt count separate from an uncounted send", async () => {
    const { send, failed } = kayaHistory();
    failed.raw = { attempts: null, sent: false };
    const logs = await repository([send, failed]).getActivityLogEntries("activity");
    expect(logs).toHaveLength(2);
    expect(logs.map((log) => log.toDetail().attempts)).toEqual(
      expect.arrayContaining([
        [expect.objectContaining({ id: failed.attempts[0]?.id })],
        [expect.objectContaining({ id: send.attempts[0]?.id })],
      ]),
    );
  });
  it("keeps a locally retained result without a source ID as one occurrence", async () => {
    const { failed } = kayaHistory();
    failed.externalId = null;
    const logs = await repository([failed]).getActivityLogEntries("activity");
    expect(logs).toHaveLength(1);
    expect(logs[0]?.toDetail().recordedClimbAttemptCount).toBe(1);
  });
  it("keeps another provider's occurrence independent of Kaya history", async () => {
    const { send, failed } = kayaHistory();
    failed.providerId = "openbeta";
    if (send.climb) send.climb.name = null;
    const logs = await repository([send, failed]).getActivityLogEntries("activity");
    expect(logs).toHaveLength(2);
  });
  it("keeps mixed failed and completed history independent", async () => {
    const { send, failed } = kayaHistory();
    failed.attempts.push(
      climbingAttemptFixture(failed.id, {
        id: "20000000-0000-4000-8000-000000000007",
        outcome: "completed",
      }),
    );
    const logs = await repository([send, failed]).getActivityLogEntries("activity");
    expect(logs).toHaveLength(2);
  });
  it("counts whole-climb attempts separately from pitches in combined history", async () => {
    const { send, failed } = kayaHistory();
    send.attempts.push(
      climbingAttemptFixture(send.id, {
        id: "20000000-0000-4000-8000-000000000007",
        scope: "pitch",
        outcome: "completed",
      }),
    );
    const logs = await repository([send, failed]).getActivityLogEntries("activity");
    expect(logs).toHaveLength(1);
    expect(logs[0]?.toDetail()).toMatchObject({
      recordedClimbAttemptCount: 2,
      recordedPitchAttemptCount: 1,
    });
  });
  it("combines the same history for provider detail without changing the selected source", async () => {
    const { send, failed } = kayaHistory();
    const execute = vi
      .fn()
      .mockResolvedValueOnce([climbingLogDatabaseFixture(send)])
      .mockResolvedValueOnce([climbingLogDatabaseFixture(failed)]);
    const repo = new ClimbingActivityLogEntryRepository({ execute }, send.userId, "UTC");
    expect(await repo.getProviderLogEntry("kaya", send.id)).toMatchObject({
      id: send.id,
      raw: send.raw,
      recordedClimbAttemptCount: 2,
      attempts: [
        expect.objectContaining({ id: send.attempts[0]?.id }),
        expect.objectContaining({ id: failed.attempts[0]?.id }),
      ],
    });
  });
  it.each([
    {
      name: "another provider",
      change: (log: ClimbingLogEntryDetail) => {
        log.providerId = "openbeta";
      },
    },
    {
      name: "an absent ascent",
      change: (log: ClimbingLogEntryDetail) => {
        log.providerAbsentAt = "2026-10-02T00:00:00Z";
      },
    },
    {
      name: "a session record",
      change: (log: ClimbingLogEntryDetail) => {
        log.externalId = "kaya:session:1000:attempted:1000_2001";
      },
    },
    {
      name: "a missing source identity",
      change: (log: ClimbingLogEntryDetail) => {
        log.externalId = null;
      },
    },
    {
      name: "missing raw evidence",
      change: (log: ClimbingLogEntryDetail) => {
        log.raw = null;
      },
    },
    {
      name: "an explicit count",
      change: (log: ClimbingLogEntryDetail) => {
        log.raw = { session_id: "1000", attempts: 2, ascent_type: { name: "Redpoint" } };
      },
    },
    {
      name: "an unknown result",
      change: (log: ClimbingLogEntryDetail) => {
        log.raw = { session_id: "1000", attempts: null, ascent_type: { name: "Unfamiliar" } };
      },
    },
    {
      name: "an unidentified climb",
      change: (log: ClimbingLogEntryDetail) => {
        if (log.climb) log.climb.externalId = null;
      },
    },
    {
      name: "a missing climb",
      change: (log: ClimbingLogEntryDetail) => {
        log.climb = null;
      },
    },
  ])(
    "retains the selected provider record without a historical lookup for $name",
    async ({ change }) => {
      const { send } = kayaHistory();
      change(send);
      const execute = vi.fn().mockResolvedValueOnce([climbingLogDatabaseFixture(send)]);
      const repo = new ClimbingActivityLogEntryRepository({ execute }, send.userId, "UTC");
      expect(await repo.getProviderLogEntry(send.providerId, send.id)).toMatchObject({
        id: send.id,
        attempts: [expect.objectContaining({ id: send.attempts[0]?.id })],
      });
      expect(execute).toHaveBeenCalledTimes(1);
    },
  );
  it.each([
    {
      name: "different climb",
      change: (failed: ClimbingLogEntryDetail) => {
        failed.climbId = "20000000-0000-4000-8000-000000000088";
      },
    },
    {
      name: "different activity",
      change: (failed: ClimbingLogEntryDetail) => {
        failed.activityId = "20000000-0000-4000-8000-000000000088";
      },
    },
    {
      name: "missing attempts",
      change: (failed: ClimbingLogEntryDetail) => {
        failed.attempts = [];
      },
    },
    {
      name: "unknown outcome",
      change: (failed: ClimbingLogEntryDetail) => {
        if (failed.attempts[0]) failed.attempts[0].outcome = null;
      },
    },
    {
      name: "pitch attempt",
      change: (failed: ClimbingLogEntryDetail) => {
        if (failed.attempts[0]) failed.attempts[0].scope = "pitch";
      },
    },
    {
      name: "different session",
      change: (failed: ClimbingLogEntryDetail) => {
        failed.externalId = "kaya:session:999:attempted:999_2001";
      },
    },
  ])("keeps $name history as independent source occurrences", async ({ change }) => {
    const { send, failed } = kayaHistory();
    change(failed);
    const logs = await repository([send, failed]).getActivityLogEntries("activity");
    expect(logs).toHaveLength(2);
    expect(logs.map((log) => log.toDetail().id).sort()).toEqual([send.id, failed.id].sort());
  });
  it("preserves separate send notes and photo sources when failure attribution is ambiguous", async () => {
    const { send, failed } = kayaHistory();
    const repeat = {
      ...send,
      id: "20000000-0000-4000-8000-000000000022",
      externalId: "kaya:ascent:3002",
      notes: "Another send",
    };
    repeat.attempts = [
      climbingAttemptFixture(repeat.id, {
        id: "20000000-0000-4000-8000-000000000027",
        outcome: "completed",
        ropeMethod: "lead",
        usedAid: false,
        fellOrHung: false,
      }),
    ];
    const logs = (await repository([send, failed, repeat]).getActivityLogEntries("activity")).map(
      (log) => log.toDetail(),
    );
    expect(logs).toHaveLength(3);
    expect(logs.find((log) => log.id === repeat.id)).toMatchObject({
      notes: "Another send",
      photoLogEntryId: repeat.id,
      recordedClimbAttemptCount: 1,
    });
    const execute = vi
      .fn()
      .mockResolvedValueOnce([climbingLogDatabaseFixture(send)])
      .mockResolvedValueOnce([
        climbingLogDatabaseFixture(failed),
        climbingLogDatabaseFixture(repeat),
      ]);
    const repo = new ClimbingActivityLogEntryRepository({ execute }, send.userId, "UTC");
    expect(await repo.getProviderLogEntry("kaya", send.id)).toMatchObject({
      recordedClimbAttemptCount: 1,
    });
  });

  it.each([1, 2, 3] as const)(
    "keeps attempt-free project counts unknown in response V%s",
    async (version) => {
      const log = named("eight-a");
      log.attempts = [];
      const [result] = await repository([log]).getLogEntries([log.id]);
      if (!result) throw new Error("Expected project log");
      expect(serializeClimbingLogEntryDetailResponse(result.toDetail(), version)).toMatchObject({
        recordedClimbAttemptCount: null,
        attempts: [],
      });
    },
  );
  it.each(climbingConsolidationCases())(
    "consolidates same-name climbs with $scenario",
    async ({ entries, count }) => {
      expect(await repository(entries).getActivityLogEntries("activity")).toHaveLength(count);
    },
  );
  it("retains distinct recorded times from consolidated sources", async () => {
    const api = named("kaya");
    api.externalId = "kaya:ascent:123";
    api.raw = { date: "2026-07-06T22:21:59Z" };
    const exported = named("kaya-export", "20000000-0000-4000-8000-000000000011");
    exported.externalId = "kaya:entry:123";
    exported.raw = { date: "Mon Jul 06 2026 22:23:07 GMT+0000 (GMT+00:00)" };
    const [result] = await repository([api, exported]).getActivityLogEntries("activity");
    expect(result?.toDetail().chartAnnotations?.map((annotation) => annotation.startedAt)).toEqual([
      "2026-07-06T22:21:59.000Z",
      "2026-07-06T22:23:07.000Z",
    ]);
  });
  it.each([false, true])(
    "plots a consolidated API/export ascent once while retaining separate same-provider ascents (API first: %s)",
    async (apiFirst) => {
      const api = named("kaya");
      api.externalId = "kaya:ascent:123";
      api.raw = { date: "2026-07-06T22:21:59Z" };
      const exported = named("kaya-export", "20000000-0000-4000-8000-000000000011");
      exported.externalId = "kaya:entry:123";
      exported.raw = { date: "Mon Jul 06 2026 22:21:59 GMT+0000 (GMT+00:00)" };
      const repeated = named("kaya", "20000000-0000-4000-8000-000000000012");
      repeated.externalId = "kaya:ascent:124";
      repeated.raw = api.raw;
      const logs = (
        await repository([
          ...(apiFirst ? [api, exported] : [exported, api]),
          repeated,
        ]).getActivityLogEntries("activity")
      ).map((log) => log.toDetail());
      expect(logs).toHaveLength(2);
      expect(logs.map((log) => log.chartAnnotations?.length)).toEqual([1, 1]);
    },
  );
  it.each([false, true])(
    "preserves timed climbs when a richer source wins (KAYA first: %s)",
    async (kayaFirst) => {
      const kaya = named("kaya");
      kaya.externalId = "kaya:ascent:123";
      kaya.raw = { date: "2026-10-01T17:15:00-07:00" };
      const richer = named("openbeta", "20000000-0000-4000-8000-000000000011", true);
      const [result] = await repository(
        kayaFirst ? [kaya, richer] : [richer, kaya],
      ).getActivityLogEntries("activity");
      expect(result?.toDetail().chartAnnotations).toEqual([
        {
          id: kaya.id,
          label: "Corner · 5.10a",
          startedAt: "2026-10-02T00:15:00.000Z",
          endedAt: null,
        },
      ]);
    },
  );
  it.each([
    ["kaya", "kaya:ascent:123", "2026-10-01"],
    ["kaya", "kaya:ascent:123", "2026-10-01T17:15:00"],
    ["kaya", "kaya:ascent:123", "2026-02-30T17:15:00Z"],
    ["kaya", "kaya:session:123:attempted:456", "2026-10-01T17:15:00Z"],
    ["mountain-project", "tick", "2026-10-01T17:15:00Z"],
  ])("does not invent timing for %s %s %s", async (providerId, externalId, date) => {
    const log = named(providerId);
    log.externalId = externalId;
    log.raw = { date };
    const [result] = await repository([log]).getLogEntries([log.id]);
    expect(result?.toDetail().chartAnnotations).toEqual([]);
  });
  it("projects a precisely timed KAYA export using its title and reported grade", async () => {
    const log = climbingLogEntryFixture({
      providerId: "kaya-export",
      externalId: "kaya:entry:123",
      title: "Blue",
      reportedGrades: [{ value: "V3", system: "v_scale" }],
      raw: { date: "2026-10-01T17:15:00Z" },
    });
    const [result] = await repository([log]).getLogEntries([log.id]);
    expect(result?.toDetail().chartAnnotations).toEqual([
      { id: log.id, label: "Blue · V3", startedAt: "2026-10-01T17:15:00.000Z", endedAt: null },
    ]);
  });
  it.each([false, true])(
    "hydrates historical retained source tags (ascent: %s)",
    async (ascent) => {
      const log = named("kaya");
      const tags = [{ id: "custom", name: "Funky", tag_type_id: "81" }];
      log.raw = ascent ? { climb: { tags } } : { tags };
      const repo = repository([log]);
      const [active] = await repo.getLogEntries([log.id]);
      const retained = await repo.getProviderLogEntry("kaya", log.id);
      for (const detail of [active?.toDetail(), retained]) {
        expect(detail).toHaveProperty("tags", [
          {
            providerId: "kaya",
            sourceKey: "custom",
            label: "Funky",
            categoryKey: "81",
            categoryLabel: null,
          },
        ]);
      }
    },
  );
  it("hydrates missing tags as an empty collection", async () => {
    const log = named("openbeta");
    const [active] = await repository([log]).getLogEntries([log.id]);
    expect(active?.toDetail()).toHaveProperty("tags", []);
  });
  it.each([false, true])(
    "retains tags from the secondary source during consolidation (KAYA first: %s)",
    async (kayaFirst) => {
      const kaya = named("kaya");
      kaya.raw = {
        tags: [
          { id: "937", name: "Crimp", tag_type_id: "3" },
          { id: "937", name: "Crimp", tag_type_id: "3" },
          { id: "937", name: "Technical", tag_type_id: "6" },
          { id: "custom", name: "Funky", tag_type_id: "81" },
        ],
      };
      const richer = named("openbeta", "20000000-0000-4000-8000-000000000011", true);
      const logs = (
        await repository(kayaFirst ? [kaya, richer] : [richer, kaya]).getActivityLogEntries(
          "20000000-0000-4000-8000-000000000012",
        )
      ).map((log) => log.toDetail());
      expect(logs).toHaveLength(1);
      expect(logs[0]?.providerId).toBe("openbeta");
      expect(logs[0]).toHaveProperty("tags", [
        {
          providerId: "kaya",
          sourceKey: "937",
          label: "Crimp",
          categoryKey: "3",
          categoryLabel: "Grip",
        },
        {
          providerId: "kaya",
          sourceKey: "937",
          label: "Technical",
          categoryKey: "6",
          categoryLabel: "Style",
        },
        {
          providerId: "kaya",
          sourceKey: "custom",
          label: "Funky",
          categoryKey: "81",
          categoryLabel: null,
        },
      ]);
    },
  );
  it("keeps KAYA photo URLs out of active and retained details while preserving raw climb facts", async () => {
    const log = named("kaya");
    log.externalId = "kaya:ascent:photo-ascent";
    log.raw = {
      photo: {
        photo_url: "https://upstream.test/original?signature=secret",
        thumb_url: "https://upstream.test/thumb",
      },
      climb: { slug: "corner", color: "blue" },
      comment: "Great climb",
    };
    const repo = repository([log]);
    const [active] = await repo.getLogEntries([log.id]);
    const retained = await repo.getProviderLogEntry("kaya", log.id);
    for (const detail of [active?.toDetail(), retained]) {
      expect(detail?.raw).toEqual({
        climb: { slug: "corner", color: "blue" },
        comment: "Great climb",
      });
      expect(detail?.sourceLinks).toContainEqual({
        providerId: "kaya",
        kind: "route",
        url: "https://kaya-app.kayaclimb.com/climb/corner",
      });
    }
    expect(log.raw).toHaveProperty(
      "photo.photo_url",
      "https://upstream.test/original?signature=secret",
    );
  });
  it.each([false, true])(
    "retains the KAYA photo owner when a richer provider wins (KAYA first: %s)",
    async (kayaFirst) => {
      const kaya = named("kaya");
      kaya.externalId = "kaya:ascent:photo-ascent";
      const richer = named("openbeta", "20000000-0000-4000-8000-000000000006", true);
      const [result] = await repository(
        kayaFirst ? [kaya, richer] : [richer, kaya],
      ).getActivityLogEntries("activity");
      expect(result?.toDetail()).toMatchObject({
        id: richer.id,
        providerId: "openbeta",
        photoLogEntryId: kaya.id,
      });
    },
  );
  it.each([
    { externalId: "kaya:ascent:standalone", expected: "20000000-0000-4000-8000-000000000001" },
    { externalId: "kaya:attempt:standalone", expected: null },
  ])(
    "derives the photo query owner from a standalone source record $externalId",
    async ({ externalId, expected }) => {
      const log = named("kaya");
      log.externalId = externalId;
      const [result] = await repository([log]).getLogEntries([log.id]);
      expect(result?.toDetail().photoLogEntryId).toBe(expected);
    },
  );
  it.each([true, false, null])("retains the database free-send state %s", async (freeSend) => {
    const log = named("openbeta");
    const execute = vi.fn().mockResolvedValue([{ ...climbingLogDatabaseFixture(log), freeSend }]);
    const repo = repositoryForQuery(execute);
    const [result] = await repo.getLogEntries([log.id]);
    expect(result?.toDetail()).toMatchObject({ freeSend });
  });
  it.each(climbingMapTestCases())("$name", async (c) => {
    const execute = vi.fn().mockResolvedValueOnce(c.groups);
    if (c.mapLogs) execute.mockResolvedValueOnce(c.mapLogs.map(climbingMapPinDatabaseFixture));
    for (const logs of c.detailLogs)
      execute.mockResolvedValueOnce(logs.map(climbingLogDatabaseFixture));
    const repo = new ClimbingActivityLogEntryRepository({ execute }, "user", "UTC", c.access);
    const result = await repo.getActivityMapLocations(c.groups.map((g) => g.activityId));
    expect(execute).toHaveBeenCalledTimes(c.expectedCallCount);
    if (c.expectedSize !== undefined) expect(result.size).toBe(c.expectedSize);
    for (const [groupId, pins] of Object.entries(c.expectedPins ?? {}))
      expect(result.get(groupId)).toEqual(pins.map((pin) => expect.objectContaining(pin)));
    if (c.checkEmpty) expect(await repo.getActivityMapLocations([])).toEqual(new Map());
    if (c.detailsSqlContains)
      expect(new PgDialect().sqlToQuery(execute.mock.lastCall?.[0]).sql).toContain(
        c.detailsSqlContains,
      );
    if (c.detailsSqlNotContains)
      expect(new PgDialect().sqlToQuery(execute.mock.lastCall?.[0]).sql).not.toContain(
        c.detailsSqlNotContains,
      );
  });
  it("uses native Climb GPS before Area GPS, including zero coordinates", async () => {
    const log = named("openbeta");
    if (!log.climb?.areaPath[0]) throw new Error("Expected catalogue fixture");
    log.climb.coordinates = { latitude: 0, longitude: 0 };
    log.climb.areaPath[0].coordinates = { latitude: 37, longitude: -122 };
    const [result] = await repository([log]).getLogEntries([log.id]);
    expect(result?.toDetail().mapLocation).toEqual({
      coordinates: { latitude: 0, longitude: 0 },
      scope: "climb",
      objectId: log.climb.id,
      providerId: "openbeta",
      name: "Corner",
    });
  });
  it("uses the nearest coordinate-bearing Area while keeping the source path order", async () => {
    const log = named("mountain-project");
    const area = log.climb?.areaPath[0];
    if (!log.climb || !area) throw new Error("Expected catalogue fixture");
    log.climb.areaPath = [
      {
        ...area,
        id: "20000000-0000-4000-8000-000000000010",
        name: "Region",
        coordinates: { latitude: 40, longitude: -120 },
      },
      {
        ...area,
        id: "20000000-0000-4000-8000-000000000011",
        name: "Crag",
        coordinates: { latitude: 37, longitude: 0 },
      },
      { ...area, name: "Wall", coordinates: null },
    ];
    const [result] = await repository([log]).getLogEntries([log.id]);
    expect(result?.toDetail().mapLocation).toEqual({
      coordinates: { latitude: 37, longitude: 0 },
      scope: "area",
      objectId: "20000000-0000-4000-8000-000000000011",
      providerId: "mountain-project",
      name: "Crag",
    });
    expect(result?.toDetail().climb?.areaPath.map((area) => area.name)).toEqual([
      "Region",
      "Crag",
      "Wall",
    ]);
  });
  it.each([true, false])(
    "returns no map location when native coordinates are absent (Climb: %s)",
    async (hasClimb) => {
      const log = hasClimb ? named("openbeta") : climbingLogEntryFixture();
      const [result] = await repository([log]).getLogEntries([log.id]);
      expect(result?.toDetail().mapLocation).toBeNull();
    },
  );
  it.each([true, false])(
    "keeps map ownership with the preferred complete provider graph (GPS: %s)",
    async (hasCoordinates) => {
      const earlier = named("mountain-project");
      const preferred = named("openbeta", "20000000-0000-4000-8000-000000000006", true);
      if (!earlier.climb || !preferred.climb) throw new Error("Expected catalogue fixtures");
      earlier.climb.coordinates = { latitude: 45, longitude: -100 };
      preferred.climb.coordinates = hasCoordinates ? { latitude: 37, longitude: -122 } : null;
      const [result] = await repository([earlier, preferred]).getActivityLogEntries("activity");
      expect(result?.toDetail().providerId).toBe("openbeta");
      expect(result?.toDetail().mapLocation).toEqual(
        hasCoordinates
          ? {
              coordinates: { latitude: 37, longitude: -122 },
              scope: "climb",
              objectId: preferred.climb.id,
              providerId: "openbeta",
              name: "Corner",
            }
          : null,
      );
    },
  );
  it.each([
    { facts: {}, labels: ["sent"] },
    { facts: { attemptIndex: 1, receivedBeta: false }, labels: ["sent", "Onsight"] },
    { facts: { attemptIndex: 1, receivedBeta: true }, labels: ["sent", "Flash"] },
    { facts: { attemptIndex: 1, receivedBeta: null }, labels: ["sent"] },
    { facts: { attemptIndex: 2, receivedBeta: true }, labels: ["sent"] },
    { facts: { attemptIndex: 1, receivedBeta: false, hadCompletedBefore: true }, labels: ["sent"] },
    {
      facts: { attemptIndex: 1, receivedBeta: false, priorFailedAttemptsGroundUp: true },
      labels: ["sent"],
    },
    { facts: { outcome: "failed" }, labels: [] },
    { facts: { outcome: null }, labels: [] },
    { facts: { fellOrHung: true }, labels: [] },
    { facts: { fellOrHung: null }, labels: [] },
    { facts: { usedAid: true }, labels: [] },
    { facts: { usedAid: null }, labels: [] },
  ] satisfies Array<{
    facts: Partial<ClimbingLogEntryDetail["attempts"][number]>;
    labels: string[];
  }>)("derives rock labels from independent attempt facts: $facts", async ({ facts, labels }) => {
    const log = named("openbeta", undefined, true);
    log.attempts = [
      climbingAttemptFixture(log.id, {
        outcome: "completed",
        usedAid: false,
        fellOrHung: false,
        ...facts,
      }),
    ];
    const [result] = await repository([log]).getLogEntries([log.id]);
    expect(result?.toDetail().attempts[0]?.rockResultLabels).toEqual(labels);
  });
  it.each([false, true, null])(
    "requires a recorded absence of dabs for a boulder send (%s)",
    async (dabbed) => {
      const log = named("openbeta", undefined, true);
      if (!log.climb) throw new Error("Expected catalogue fixture");
      log.climb.kind = "boulder";
      log.attempts[0] = climbingAttemptFixture(log.id, {
        outcome: "completed",
        usedAid: false,
        fellOrHung: false,
        dabbed,
      });
      const [result] = await repository([log]).getLogEntries([log.id]);
      expect(result?.toDetail().attempts[0]?.rockResultLabels).toEqual(
        dabbed === false ? ["sent"] : [],
      );
    },
  );
  it("keeps mountaineering completions separate from rock send labels", async () => {
    const log = named("openbeta", undefined, true);
    log.discipline = "mountaineering";
    const [result] = await repository([log]).getLogEntries([log.id]);
    expect(result?.toDetail().recordedClimbOutcome).toBe("completed");
    expect(result?.toDetail().attempts[0]?.rockResultLabels).toEqual([]);
    if (!log.climb) throw new Error("Expected catalogue fixture");
    log.climb.kind = "summit";
    log.discipline = "rock_climbing";
    const [summit] = await repository([log]).getLogEntries([log.id]);
    expect(summit?.toDetail().attempts[0]?.rockResultLabels).toEqual([]);
  });
  it.each([
    { outcomes: ["failed", "completed"], expected: "completed" },
    { outcomes: ["failed", "failed"], expected: "failed" },
    { outcomes: ["failed", null], expected: null },
    { outcomes: [], expected: null },
  ] as const)("projects a whole-climb outcome from $outcomes", async ({ outcomes, expected }) => {
    const log = named("openbeta");
    log.attempts = outcomes.map((outcome) => climbingAttemptFixture(log.id, { outcome }));
    const [result] = await repository([log]).getLogEntries([log.id]);
    expect(result?.toDetail().recordedClimbOutcome).toBe(expected);
    expect(result?.toDetail().recordedClimbAttemptCount).toBe(
      outcomes.length === 0 ? null : outcomes.length,
    );
  });
  it.each([null, "completed", "failed"] as const)(
    "leaves Mountain Project attempt counts unknown while retaining the %s result and rope method",
    async (outcome) => {
      const log = named("mountain-project");
      log.attempts = [climbingAttemptFixture(log.id, { outcome, ropeMethod: "top_rope" })];
      const [result] = await repository([log]).getLogEntries([log.id]);
      expect(result?.toDetail()).toMatchObject({
        recordedClimbAttemptCount: null,
        recordedClimbOutcome: outcome,
        attempts: [{ outcome, ropeMethod: "top_rope" }],
      });
    },
  );
  it("groups repeated identified pitches while retaining separate unidentified pitch occurrences", async () => {
    const log = named("openbeta");
    if (!log.climb) throw new Error("Expected catalogue fixture");
    const pitch = {
      id: "20000000-0000-4000-8000-000000000020",
      climbId: log.climb.id,
      externalId: "pitch-one",
      number: 1,
      name: "First pitch",
      publishedGrades: [{ value: "5.9", system: "yds" }],
    } as const;
    log.climb.pitches = [{ ...pitch, publishedGrades: [...pitch.publishedGrades] }];
    log.attempts = [
      climbingAttemptFixture(log.id, { outcome: "failed" }),
      ...["failed", "completed"].map((outcome, index) =>
        climbingAttemptFixture(log.id, {
          id: `20000000-0000-4000-8000-00000000002${index + 1}`,
          scope: "pitch",
          pitchId: pitch.id,
          outcome: outcome === "failed" ? "failed" : "completed",
        }),
      ),
      ...[3, 4].map((index) =>
        climbingAttemptFixture(log.id, {
          id: `20000000-0000-4000-8000-00000000002${index}`,
          scope: "pitch",
        }),
      ),
    ];
    const [result] = await repository([log]).getLogEntries([log.id]);
    expect(result?.toDetail()).toMatchObject({
      recordedClimbAttemptCount: 1,
      recordedPitchAttemptCount: 4,
      recordedClimbOutcome: "failed",
      pitchResults: [
        {
          pitch,
          attemptIds: [log.attempts[1]?.id, log.attempts[2]?.id],
          recordedAttemptCount: 2,
          recordedOutcome: "completed",
          displayGrade: "5.9",
        },
        {
          pitch: null,
          attemptIds: [log.attempts[3]?.id],
          recordedAttemptCount: 1,
          recordedOutcome: null,
          displayGrade: null,
        },
        {
          pitch: null,
          attemptIds: [log.attempts[4]?.id],
          recordedAttemptCount: 1,
          recordedOutcome: null,
          displayGrade: null,
        },
      ],
    });
  });
  it.each([
    { kind: "route", ropeMethod: "lead" },
    { kind: "route", ropeMethod: "top_rope" },
    { kind: "route", ropeMethod: null },
    { kind: "boulder", ropeMethod: "lead" },
  ] as const)(
    "derives Pinkpoint only for a free lead route completion ($kind/$ropeMethod)",
    async ({ kind, ropeMethod }) => {
      const log = named("openbeta");
      if (!log.climb) throw new Error("Expected catalogue fixture");
      log.climb.kind = kind;
      log.attempts = [
        climbingAttemptFixture(log.id, {
          ropeMethod,
          outcome: "completed",
          usedAid: false,
          fellOrHung: false,
          usedPreplacedProtection: true,
          dabbed: false,
        }),
      ];
      const [result] = await repository([log]).getLogEntries([log.id]);
      expect(result?.toDetail().attempts[0]?.rockResultLabels).toEqual(
        kind === "route" && ropeMethod === "lead" ? ["sent", "Pinkpoint"] : ["sent"],
      );
    },
  );
  it("projects an unknown scoped occurrence without requiring a grade or source date", async () => {
    const log = climbingLogEntryFixture();
    log.attempts = [climbingAttemptFixture(log.id)];
    const [result] = await repository([log]).getLogEntries([log.id]);
    expect(result?.toDetail()).toMatchObject({
      climbedOn: null,
      climb: null,
      displayGrade: null,
      recordedClimbAttemptCount: 1,
      recordedClimbOutcome: null,
      attempts: [{ scope: "climb", rockResultLabels: [] }],
    });
  });
  it("chooses a complete provider graph while preserving source links", async () => {
    const left = named("mountain-project");
    left.raw = { URL: "https://www.mountainproject.com/route/105734732/swiss-cheese" };
    const right = named("openbeta", "20000000-0000-4000-8000-000000000006", true);
    right.raw = { climb: { uuid: "10000000-0000-4000-8000-000000000001" } };
    const rows = await repository([left, right]).getActivityLogEntries("activity");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.toDetail()).toMatchObject({
      id: right.id,
      providerId: "openbeta",
      climb: { providerId: "openbeta" },
      recordedClimbOutcome: "completed",
      sourceName: "mountain-project, openbeta",
      sourceLinks: [
        { providerId: "mountain-project", kind: "route" },
        { providerId: "openbeta", kind: "route" },
      ],
    });
  });
  it("keeps same-provider repetitions while consolidating each other provider once", async () => {
    const first = named("mountain-project");
    const repeat = named("mountain-project", "20000000-0000-4000-8000-000000000030");
    const other = named("openbeta", "20000000-0000-4000-8000-000000000031");
    const logs = await repository([first, repeat, other]).getActivityLogEntries("activity");
    expect(logs).toHaveLength(2);
  });
  it("retains pitch evidence and all three sources when whole-climb results conflict", async () => {
    const entries = await repository(climbingConflictingResultFixtures()).getActivityLogEntries(
      "activity",
    );
    const conflict = entries[0]?.toDetail();
    expect(conflict?.attempts).toEqual([expect.objectContaining({ scope: "pitch" })]);
    expect(conflict?.conflictingResults?.map((report) => report.result)).toEqual([
      "Sent",
      "Fell/Hung",
      "Attempted",
    ]);
  });
  it("keeps different recorded methods and scopes distinct", async () => {
    const lead = named("mountain-project");
    const follow = named("openbeta", "20000000-0000-4000-8000-000000000006");
    follow.attempts = [climbingAttemptFixture(follow.id, { ropeMethod: "follow" })];
    const pitch = named("thecrag", "20000000-0000-4000-8000-000000000007");
    pitch.attempts = [climbingAttemptFixture(pitch.id, { scope: "pitch", ropeMethod: "lead" })];
    expect(await repository([lead, follow, pitch]).getActivityLogEntries("activity")).toHaveLength(
      3,
    );
  });
  it("keeps unnamed objects and direct provider record requests separate", async () => {
    const first = named("mountain-project");
    const second = named("openbeta", "20000000-0000-4000-8000-000000000006");
    first.climb = null;
    first.climbId = null;
    expect(await repository([first, second]).getActivityLogEntries("activity")).toHaveLength(2);
    expect(
      await repository([named("mountain-project"), second]).getLogEntries([first.id, second.id]),
    ).toHaveLength(2);
  });
  it("orders known rock grades before ungraded observations with stable ties", async () => {
    const { sortRows, sortedRows } = climbingGradeSortFixtures();
    const sorted = await repository(sortRows).getActivityLogEntries("activity");
    expect(sorted.map((row) => row.toDetail().id)).toEqual(sortedRows.map((row) => row.id));
    const { other, historical, boardRows, sortedBoardRows } = climbingBoardSeshGradeSortFixtures();
    const sortedBoard = await repository(boardRows).getActivityLogEntries("activity");
    expect(sortedBoard.map((row) => row.toDetail().id)).toEqual(
      sortedBoardRows.map((row) => row.id),
    );
    expect(sortedBoard[1]?.toDetail().displayGrade).toBe("V4+");
    expect(sortedBoard.find((row) => row.toDetail().id === other.id)?.toDetail().displayGrade).toBe(
      "V1",
    );
    const [old] = await repository([historical]).getActivityLogEntries("activity");
    expect(old?.toDetail().displayGrade).toBe("V2");
  });
});
