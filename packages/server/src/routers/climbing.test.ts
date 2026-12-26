import { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityRepository } from "../repositories/activity-repository.ts";
import { ClimbingActivityLogEntry } from "../repositories/climbing-activity-log-entry-repository.ts";
import { ClimbingLogEntryAssociator } from "../repositories/climbing-log-entry-associator.ts";
import { ClimbingRepository } from "../repositories/climbing-repository.ts";
import { ClimbingStrengthsRepository } from "../repositories/climbing-strengths-repository.ts";
import {
  climbingActivityFixture,
  climbingLogEntryFixture,
} from "../repositories/climbing-test-helpers.ts";
import { HangboardingRepository } from "../repositories/hangboarding-repository.ts";
import type { ClimbingStrengthsObservation } from "../services/climbing-strengths.ts";
import { observation } from "../services/climbing-strengths-test-helpers.ts";
import { activeProcedure, type ProcedureTiming } from "../trpc-timing.ts";
import { createTestCallerFactory, makeMockSensorStore, makeTestCaller } from "./test-helpers.ts";

const { signActivityImage, readActivityImage } = vi.hoisted(() => ({
  signActivityImage: vi.fn(
    async (key: string) => `https://private.example.test/${key}?signed=private`,
  ),
  readActivityImage: vi.fn(),
}));
vi.mock("dofek/activity-images/storage", () => ({
  createActivityImageUrl: signActivityImage,
  readActivityImageObject: readActivityImage,
}));

const catalogue = vi.hoisted(() => ({ read: vi.fn(), requestRefresh: vi.fn() }));
const enrichment = vi.hoisted(() => ({
  getContexts: vi.fn(async () => {
    const errors: string[] = [];
    return {
      seeds: new Map(),
      contexts: new Map(),
      pending: false,
      errors,
    };
  }),
}));
vi.mock("../repositories/climbing-strengths-enrichment-repository.ts", () => ({
  ClimbingStrengthsEnrichmentRepository: class {
    getContexts = enrichment.getContexts;
  },
}));
vi.mock("../repositories/climbing-catalogue-repository.ts", () => ({
  ClimbingCatalogueRepository: class {
    read = catalogue.read;
    requestRefresh = catalogue.requestRefresh;
  },
}));

const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }));
const { invalidateByPrefix } = vi.hoisted(() => ({ invalidateByPrefix: vi.fn() }));
const { loggerInfo } = vi.hoisted(() => ({ loggerInfo: vi.fn() }));
const cachedQueryOptions = vi.hoisted((): Array<{ maxAge: number; keyVersion?: string }> => []);

vi.mock("@sentry/node", () => ({ captureException }));
vi.mock("dofek/lib/cache", () => ({ queryCache: { invalidateByPrefix } }));
vi.mock("../logger.ts", () => ({
  logger: { info: loggerInfo },
}));

vi.mock("../trpc.ts", async () => {
  const { initTRPC } = await import("@trpc/server");
  const trpc = initTRPC
    .context<{
      db: unknown;
      userId: string | null;
      timezone: string;
    }>()
    .create();
  return {
    router: trpc.router,
    protectedProcedure: trpc.procedure,
    cachedProtectedQuery: (options: { maxAge: number; keyVersion?: string }) => {
      cachedQueryOptions.push(options);
      return trpc.procedure;
    },
    CacheTTL: { SHORT: 120_000, MEDIUM: 600_000, LONG: 3_600_000 },
  };
});

vi.mock("../lib/typed-sql.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../lib/typed-sql.ts")>();
  return {
    ...original,
    executeWithSchema: vi.fn(
      async (
        db: { execute: (query: unknown) => Promise<unknown[]> },
        _schema: unknown,
        query: unknown,
      ) => db.execute(query),
    ),
  };
});

import { climbingRouter } from "./climbing.ts";

const createCaller = createTestCallerFactory(climbingRouter);
const callerContext = { userId: "user-1", timezone: "America/Los_Angeles" };

function makeCaller(rows: Record<string, unknown>[] = []) {
  const execute = vi.fn().mockResolvedValue(rows);
  const caller = createCaller({ db: { execute }, ...callerContext });
  return { caller, execute };
}

function makeCallerWithResponses(responses: Record<string, unknown>[][]) {
  const sensorStore = makeMockSensorStore();
  const result = makeTestCaller(createCaller, responses, (db) => ({
    db,
    ...callerContext,
    sensorStore,
  }));
  return { ...result, sensorStore };
}

const groupId = "00000000-0000-4000-8000-000000000701";
describe("climbingRouter", () => {
  it("exposes a visible climb record without a session date as unavailable", async () => {
    const { caller } = makeCaller([{ throughDate: null, date: null }]);
    await expect(caller.projectHistory({ logEntryId: groupId })).resolves.toBeNull();
  });

  it("reports a missing or inaccessible climb record as not found", async () => {
    const { caller } = makeCaller([]);
    await expect(caller.projectHistory({ logEntryId: groupId })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Climbing log not found",
    });
  });

  it("serves an increase in recorded climbing attempts through its own query", async () => {
    const { caller, execute } = makeCaller([
      { daysAgo: 0, attempts: 20 },
      { daysAgo: 7, attempts: 20 },
      { daysAgo: 14, attempts: 20 },
    ]);
    expect(await caller.attemptIncrease()).toEqual({
      status: "increase",
      recentAttempts: 20,
      baselineAttempts: 10,
      increasePercent: 100,
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("serves the best recorded onsight for each climbing type and setting", async () => {
    const recordId = "00000000-0000-4000-8000-000000000801";
    const { caller, execute } = makeCallerWithResponses([
      [{ start_date: "2025-11-22", end_date: "2026-11-21" }],
      [
        {
          entry_id: recordId,
          provider_id: "kaya",
          climbed_on: "2026-10-01",
          climb_kind: "boulder",
          setting: "indoor",
          published_grades: [{ value: "V5", system: "v_scale" }],
          reported_grades: [],
          attempt_observations: [{ ropeMethod: null, onsight: true }],
        },
      ],
    ]);
    const result = await caller.bestOnsight();
    expect(result.startDate).toBe("2025-11-22");
    expect(result.endDate).toBe("2026-11-21");
    expect(result.rows.find((row) => row.type === "bouldering")?.gym).toEqual({
      grade: "V5",
      gradeSystem: "v_scale",
      providerId: "kaya",
      recordId,
    });
    expect(result.rows.find((row) => row.type === "lead")?.gym).toBeNull();
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("serves a fixed-window climbing volume increase", async () => {
    const { caller, execute } = makeCaller([
      { daysAgo: 7, durationMicroseconds: 28_800_000_000 },
      { daysAgo: 14, durationMicroseconds: 28_800_000_000 },
      { daysAgo: 0, durationMicroseconds: 18_000_000_000 },
    ]);
    expect(await caller.volumeIncrease()).toEqual({
      status: "increase",
      recentMinutes: 300,
      baselineMinutes: 240,
      increasePercent: 25,
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 1, 2] as const)(
    "negotiates attached and suggested log traits for response version %s",
    async (responseVersion) => {
      vi.spyOn(ActivityRepository.prototype, "findCalendarContext").mockResolvedValue(
        climbingActivityFixture({ id: groupId }),
      );
      const detail = climbingLogEntryFixture({
        holdTypes: ["crimp", "jug"],
        wallAngle: { category: "slab" },
      });
      vi.spyOn(ClimbingRepository.prototype, "getActivityLogEntries").mockResolvedValue([
        new ClimbingActivityLogEntry(detail),
      ]);
      vi.spyOn(ClimbingLogEntryAssociator.prototype, "getSuggestions").mockResolvedValue([detail]);
      const { caller } = makeCaller();
      const { holdTypes: _holds, ...legacy } = detail;
      const expected =
        responseVersion === 2 ? detail : { ...legacy, holdType: null, wallAngle: null };
      const input = {
        activityId: groupId,
        ...(responseVersion === undefined ? {} : { responseVersion }),
      };
      expect(await caller.activityLogEntries(input)).toEqual([expected]);
      expect(await caller.unattachedClimbingLogEntries(input)).toEqual([expected]);
    },
  );

  beforeEach(() => {
    captureException.mockClear();
    invalidateByPrefix.mockClear();
    loggerInfo.mockClear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  it("serves authorized stored ascent photos through the private storage signer", async () => {
    const source = {
      activityId: null,
      climbingLogEntryId: groupId,
      providerId: "kaya",
      sourceId: "ascent-photo",
      kind: "photo",
      caption: "Summit",
      position: 0,
    };
    const stored = {
      id: "stored-object",
      objectKey: "images/owner/ascent-hash",
      width: 1200,
      height: 800,
      mimeType: "image/jpeg",
      sizeBytes: 2048,
      sources: [source],
    };
    const coverage = {
      activityId: null,
      climbingLogEntryId: groupId,
      providerId: "kaya",
      coverage: "complete",
      reason: null,
      expectedCount: 1,
    };
    const { caller } = makeCallerWithResponses([[{ id: groupId }], [stored], [coverage], []]);
    expect(await caller.images({ id: groupId })).toEqual({
      images: [
        {
          id: "stored-object",
          url: "https://private.example.test/images/owner/ascent-hash?signed=private",
          width: 1200,
          height: 800,
          mimeType: "image/jpeg",
          sizeBytes: 2048,
          sources: [source],
        },
      ],
      coverage: [coverage],
      acquisition: [],
    });
    expect(signActivityImage).toHaveBeenCalledWith("images/owner/ascent-hash");
  });
  it("rejects an inaccessible climbing photo owner before reading or signing media", async () => {
    const { caller, execute } = makeCaller();
    await expect(caller.images({ id: groupId })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Climbing log entry not found",
    });
    expect(execute).toHaveBeenCalledOnce();
  });
  it("validates climbing photo IDs before querying", async () => {
    const { caller, execute } = makeCaller();
    await expect(caller.images({ id: "invalid" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(execute).not.toHaveBeenCalled();
  });
  it.each([
    groupId,
    "00000000-0000-4000-8000-000000000702",
    "00000000-0000-4000-8000-000000000703",
  ])(
    "hydrates canonical climbing logs through the resolved activity group %s",
    async (requestedId) => {
      const activityLookup = vi
        .spyOn(ActivityRepository.prototype, "findCalendarContext")
        .mockResolvedValue(climbingActivityFixture({ id: groupId }));
      const detail = climbingLogEntryFixture();
      const logLookup = vi
        .spyOn(ClimbingRepository.prototype, "getActivityLogEntries")
        .mockResolvedValue([new ClimbingActivityLogEntry(detail)]);
      const { caller } = makeCaller();
      expect(
        await caller.activityLogEntries({ activityId: requestedId, responseVersion: 2 }),
      ).toEqual([detail]);
      expect(activityLookup).toHaveBeenCalledWith(requestedId);
      expect(logLookup).toHaveBeenCalledWith(groupId);
    },
  );
  it("returns NOT_FOUND before reading an unresolved or cross-user activity", async () => {
    vi.spyOn(ActivityRepository.prototype, "findCalendarContext").mockResolvedValue(null);
    const lookup = vi.spyOn(ClimbingRepository.prototype, "getActivityLogEntries");
    const { caller } = makeCaller();
    await expect(caller.activityLogEntries({ activityId: groupId })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Activity not found",
    });
    expect(lookup).not.toHaveBeenCalled();
  });
  it("logs the successful activity log entry timing stages", async () => {
    const activityLookup = vi
      .spyOn(ActivityRepository.prototype, "findCalendarContext")
      .mockResolvedValue(climbingActivityFixture({ id: groupId }));
    const detail = climbingLogEntryFixture();
    vi.spyOn(ClimbingRepository.prototype, "getActivityLogEntries").mockResolvedValue([
      new ClimbingActivityLogEntry(detail),
    ]);
    vi.spyOn(performance, "now")
      .mockReturnValueOnce(10)
      .mockReturnValueOnce(11.2)
      .mockReturnValueOnce(13.4)
      .mockReturnValueOnce(16.1)
      .mockReturnValueOnce(20.2);
    const { caller } = makeCaller();

    await expect(caller.activityLogEntries({ activityId: groupId })).resolves.toEqual([
      expect.objectContaining({ id: detail.id }),
    ]);
    expect(activityLookup).toHaveBeenCalledWith(groupId);
    expect(loggerInfo.mock.calls).toStrictEqual([
      [
        "climbing.activityLogEntries.timing",
        { validationMs: 1, preferenceMs: 2, entriesMs: 3, serializationMs: 4 },
      ],
    ]);
  });
  it("serves canonical same-day log suggestions", async () => {
    const detail = climbingLogEntryFixture();
    const lookup = vi
      .spyOn(ClimbingLogEntryAssociator.prototype, "getSuggestions")
      .mockResolvedValue([detail]);
    const { caller } = makeCaller();
    expect(
      await caller.unattachedClimbingLogEntries({ activityId: groupId, responseVersion: 2 }),
    ).toEqual([detail]);
    expect(lookup).toHaveBeenCalledWith(groupId);
  });
  it("returns activity attachment choices with their local start times", async () => {
    const options = [
      {
        id: groupId,
        name: "Morning climbing",
        activityType: "climbing",
        providerId: "whoop",
        startTime: "09:16",
      },
    ];
    const { caller } = makeCaller(options);
    expect(await caller.attachmentActivities({ date: "2026-10-04" })).toEqual(options);
  });
  it("rejects invalid attachment dates before querying activities", async () => {
    const { caller, execute } = makeCaller();
    await expect(caller.attachmentActivities({ date: "2026-02-30" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(execute).not.toHaveBeenCalled();
  });
  it("reports activity attachment lookup failures with the server error", async () => {
    const { caller, execute } = makeCaller();
    execute.mockRejectedValue(new Error("Activity lookup is unavailable. Try again."));
    await expect(caller.attachmentActivities({ date: "2026-10-04" })).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: "Activity lookup is unavailable. Try again.",
    });
    expect(captureException).toHaveBeenCalled();
  });
  it("attaches a log and invalidates every affected climbing cache", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    vi.advanceTimersByTime(10);
    const attach = vi
      .spyOn(ClimbingLogEntryAssociator.prototype, "attachLogEntry")
      .mockImplementation(async () => void vi.advanceTimersByTime(30));
    invalidateByPrefix.mockImplementationOnce(async () => void vi.advanceTimersByTime(78));
    const { caller } = makeCaller();
    const input = { activityId: groupId, climbingLogEntryId: climbingLogEntryFixture().id };
    expect(await caller.attachClimbingLogEntry(input)).toEqual({ attached: true });
    expect(attach).toHaveBeenCalledWith(input);
    expect(attach).toHaveBeenCalledBefore(invalidateByPrefix);
    for (const procedure of [
      "activityLogEntries",
      "unattachedClimbingLogEntries",
      "gradeProgression",
      "gradeProgressionV2",
      "volumeByGrade",
      "volumeOverTime",
      "sessionSummary",
      "locationMap",
    ])
      expect(invalidateByPrefix).toHaveBeenCalledWith(`user-1:climbing.${procedure}:`);
    expect(invalidateByPrefix).toHaveBeenCalledWith("user-1:activity.list:");
    expect(invalidateByPrefix).toHaveBeenCalledWith("user-1:mobileDashboard.training:");
    expect(invalidateByPrefix).toHaveBeenCalledWith("user-1:mobileDashboard.trainingV2:");
    expect(invalidateByPrefix).toHaveBeenCalledWith("user-1:calendar.weekList:");
    expect(invalidateByPrefix).toHaveBeenCalledWith("user-1:calendar.weekListV2:");
    expect(loggerInfo.mock.calls).toStrictEqual([
      ["climbing.attachClimbingLogEntry.timing", { associationMs: 30, invalidationMs: 78 }],
    ]);
  });
  it.each([
    { name: "association", failAssociation: true, message: "Association failed" },
    { name: "cache invalidation", failAssociation: false, message: "Cache invalidation failed" },
  ])("does not log timing when $name fails", async ({ failAssociation, message }) => {
    const error = new Error(message);
    vi.spyOn(ClimbingLogEntryAssociator.prototype, "attachLogEntry").mockImplementation(
      failAssociation ? () => Promise.reject(error) : async () => undefined,
    );
    if (!failAssociation) invalidateByPrefix.mockRejectedValueOnce(error);
    const { caller } = makeCaller();
    const input = { activityId: groupId, climbingLogEntryId: climbingLogEntryFixture().id };
    await expect(caller.attachClimbingLogEntry(input)).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message,
    });
    expect(captureException).toHaveBeenCalledWith(error);
    if (failAssociation) expect(invalidateByPrefix).not.toHaveBeenCalled();
    expect(loggerInfo).not.toHaveBeenCalled();
  });
  it("returns server-computed volume with the canonical kind", async () => {
    const { caller } = makeCaller([
      {
        climb_kind: "route",
        grade_system: "yds",
        grade: "5.10c",
        attempts: 3,
        recorded_attempts: 3,
        sends: 2,
      },
    ]);
    expect(await caller.volumeByGrade({ days: 90 })).toEqual([
      {
        climbKind: "route",
        gradeSystem: "yds",
        grade: "5.10c",
        gradeSortValue: 64.5,
        attempts: 3,
        recordedAttempts: 3,
        sends: 2,
      },
    ]);
  });
  it.each([30, null])("serves weekly attempts and time for a %s-day range", async (days) => {
    const weeks = [{ week: "2026-10-19", attempts: null, minutes: 90 }];
    const { caller } = makeCaller(weeks);
    expect(await caller.volumeOverTime({ days })).toEqual(weeks);
  });
  it("records awaited setup and weekly read timing on the climbing volume procedure", async () => {
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const weeks = [{ week: "2026-10-19", attempts: 2, minutes: 30 }];
    const { caller, execute } = makeCaller();
    execute
      .mockImplementationOnce(async () => {
        await Promise.resolve();
        now += 10.4;
        return [];
      })
      .mockImplementationOnce(async () => {
        await Promise.resolve();
        now += 14.8;
        return weeks;
      });
    const state: ProcedureTiming = {
      path: "climbing.volumeOverTime",
      startedAt: 0,
      isQuery: true,
    };
    const result = await activeProcedure.run(state, () => caller.volumeOverTime({ days: 30 }));
    expect(result).toEqual(weeks);
    expect(state.climbingVolumeOverTime).toEqual({ repositorySetupMs: 10, weeklyReadMs: 15 });
  });
  it.each([
    { stage: "setup", failOn: 1, expected: { repositorySetupMs: 10 } },
    { stage: "weekly read", failOn: 2, expected: { repositorySetupMs: 10, weeklyReadMs: 15 } },
  ])("records only attempted stages when $stage rejects", async ({ failOn, expected }) => {
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const { caller, execute } = makeCaller();
    execute.mockImplementation(async () => {
      await Promise.resolve();
      now += execute.mock.calls.length === 1 ? 10 : 15;
      if (execute.mock.calls.length === failOn) throw new Error("Synthetic read failure");
      return [];
    });
    const state: ProcedureTiming = {
      path: "climbing.volumeOverTime",
      startedAt: 0,
      isQuery: true,
    };
    await expect(
      activeProcedure.run(state, () => caller.volumeOverTime({ days: 30 })),
    ).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
    });
    expect(state.climbingVolumeOverTime).toEqual(expected);
  });
  it("accepts an all-time strengths range with an explicit end date", async () => {
    const lookup = vi
      .spyOn(ClimbingStrengthsRepository.prototype, "getObservations")
      .mockResolvedValue([]);
    const { caller } = makeCaller();
    await expect(caller.strengths({ days: null, endDate: "2025-02-05" })).resolves.toMatchObject({
      panels: [],
    });
    expect(lookup).toHaveBeenCalledWith(null, { days: null, endDate: "2025-02-05" }, "2025-02-05");
  });
  it.each([undefined, 1, 2] as const)(
    "negotiates the strengths panel vocabulary for response version %s",
    async (responseVersion) => {
      vi.spyOn(ClimbingStrengthsRepository.prototype, "getObservations").mockResolvedValue([
        observation({
          catalogueTraits: [
            {
              dimension: "style",
              value: "technical",
              source: {
                providerId: "openbeta",
                scope: "route",
                name: "Problem",
                url: "https://openbeta.io/climb/route",
              },
            },
          ],
        }),
      ]);
      const result = await makeCaller().caller.strengths({
        days: 30,
        ...(responseVersion === undefined ? {} : { responseVersion }),
      });
      expect(result.panels.filter((p) => p.dimension === "style")).toHaveLength(
        responseVersion === 2 ? 1 : 0,
      );
    },
  );
  it.each([true, false])(
    "calculates training with includeAreaMetadata=%s and reports pending source reads",
    async (includeAreaMetadata) => {
      const entry = observation();
      vi.spyOn(ClimbingStrengthsRepository.prototype, "getObservations").mockResolvedValue([entry]);
      const seed = {
        userId: "user-1",
        logEntryId: "log",
        providerId: "openbeta",
        externalId: "route",
        sourceUrl: null,
        name: "Problem",
        kind: "boulder",
        setting: "indoor",
        locations: [],
      };
      const context = {
        status: "ready",
        fetchedAt: null,
        expiresAt: null,
        error: null,
        sources: [
          {
            providerId: "openbeta",
            searchComplete: true,
            matches: [
              {
                confidence: "source",
                candidate: {
                  providerId: "openbeta",
                  externalId: "route",
                  url: "https://openbeta.io/climb/route",
                  name: "Problem",
                  kind: "boulder",
                  setting: "indoor",
                  grade: null,
                  angle: null,
                  tags: [],
                  locations: [
                    {
                      scope: "area",
                      externalId: "area",
                      name: "Wall",
                      coordinates: null,
                      context: {
                        url: "https://openbeta.io/area/area",
                        type: null,
                        sections: [],
                        tags: [
                          {
                            kind: "hold",
                            sourceKey: "crimp",
                            label: "Crimps",
                            category: null,
                            scope: "direct",
                            inheritedFrom: null,
                            count: null,
                          },
                        ],
                        statistics: [],
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      };
      enrichment.getContexts.mockResolvedValueOnce({
        seeds: new Map([["log", seed]]),
        contexts: new Map([["log", context]]),
        pending: true,
        errors: ["Catalogue source is unavailable; retry later."],
      });
      const result = await makeCaller().caller.strengths({
        days: 30,
        endDate: "2026-10-20",
        includeAreaMetadata,
      });
      expect(
        result.panels.find((p) => p.dimension === "hold_type")?.rows.map((r) => r.key),
      ).toEqual(includeAreaMetadata ? ["crimp"] : []);
      expect(result).toMatchObject({
        enrichmentPending: true,
        enrichmentErrors: ["Catalogue source is unavailable; retry later."],
      });
    },
  );
  it("builds strengths panels from owned repository observations with the selected period and filters", async () => {
    const example = {
      logEntryId: "send-log",
      activityId: groupId,
      name: "Corner",
      grade: "V4",
      date: "2025-02-05",
      providerId: "kaya",
      sourceName: "KAYA",
      sourceUrl: null,
      outcome: "sent" as const,
    };
    const sent: ClimbingStrengthsObservation = {
      identity: "corner",
      contextKey: "boulder-free-v",
      laneKey: "boulder-free",
      gradeSystem: "v_scale",
      contextLabel: "Bouldering · V scale",
      setting: "indoor",
      grade: "V4",
      gradeSortValue: 4,
      wallAngle: null,
      holdTypes: ["crimp"],
      tags: [
        {
          providerId: "kaya",
          sourceKey: "technical",
          label: "Technical",
          categoryKey: "6",
          categoryLabel: "Style",
        },
      ],
      outcome: "sent",
      example,
    };
    const lookup = vi
      .spyOn(ClimbingStrengthsRepository.prototype, "getObservations")
      .mockResolvedValue([
        sent,
        {
          ...sent,
          outcome: "not_sent",
          example: { ...example, logEntryId: "earlier-failure", outcome: "not_sent" },
        },
        {
          ...sent,
          identity: "project",
          outcome: "not_sent",
          example: { ...example, logEntryId: "project-log", name: "Project", outcome: "not_sent" },
        },
        {
          ...sent,
          identity: "unknown",
          outcome: null,
          example: { ...example, logEntryId: "unknown-log" },
        },
      ]);
    const { caller, execute } = makeCaller();
    const input = {
      days: 30,
      endDate: "2025-02-05",
      climbKind: "boulder" as const,
      setting: "indoor" as const,
    };
    const result = await caller.strengths(input);
    expect(lookup).toHaveBeenCalledExactlyOnceWith(
      30,
      { ...input, setting: ["indoor"] },
      input.endDate,
    );
    expect(execute).toHaveBeenCalledOnce();
    expect(result.coverage).toEqual({ unknownOutcomes: 1, missingGrades: 0, missingIdentity: 0 });
    expect(result.tagPanels?.[0]).toMatchObject({
      dimension: "tag",
      category: { providerId: "kaya", key: "6", label: "Style" },
      rows: [
        {
          label: "Technical",
          cells: [{ climbs: 3, sends: 1, unknownOutcomes: 1, successRate: 50 }],
        },
      ],
    });
    const panel = result.panels.find((panel) => panel.dimension === "hold_type");
    expect(panel?.progress.map(({ startDate, endDate }) => ({ startDate, endDate }))).toEqual([
      { startDate: "2025-01-07", endDate: "2025-01-31" },
      { startDate: "2025-02-01", endDate: "2025-02-05" },
    ]);
    expect(panel?.progress[0]?.rows[0]?.cells[0]).toMatchObject({ climbs: 0, successRate: null });
    expect(panel?.progress[1]?.rows[0]?.cells[0]).toMatchObject({
      climbs: 3,
      sends: 1,
      unknownOutcomes: 1,
      successRate: 50,
    });
    expect(panel).toMatchObject({
      contextKey: "boulder-free-v",
      setting: null,
      grades: [{ grade: "V4", sends: 1, climbs: 3, unknownOutcomes: 1, successRate: 50 }],
      rows: [
        {
          key: "crimp",
          cells: [
            {
              grade: "V4",
              sends: 1,
              climbs: 3,
              unknownOutcomes: 1,
              successRate: 50,
              sampleStatus: "limited",
              examples: [
                example,
                expect.objectContaining({ logEntryId: "project-log", outcome: "not_sent" }),
                expect.objectContaining({ outcome: null }),
              ],
            },
          ],
        },
      ],
    });
  });
  it.each([
    ["America/Los_Angeles", "2026-09-30"],
    ["Asia/Tokyo", "2026-10-01"],
  ])(
    "resolves the omitted strengths anchor in %s and forwards the same one-day window",
    async (timezone, endDate) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-01T02:00:00Z"));
      const lookup = vi
        .spyOn(ClimbingStrengthsRepository.prototype, "getObservations")
        .mockResolvedValue([
          {
            identity: "climb",
            contextKey: "boulder",
            laneKey: "boulder",
            gradeSystem: "v_scale",
            contextLabel: "Bouldering",
            setting: "indoor",
            grade: "V4",
            gradeSortValue: 4,
            wallAngle: null,
            holdTypes: ["crimp"],
            outcome: "not_sent",
            example: {
              logEntryId: "log",
              activityId: null,
              name: "Problem",
              grade: "V4",
              date: endDate,
              providerId: "kaya",
              sourceName: "KAYA",
              sourceUrl: null,
              outcome: "not_sent",
            },
          },
        ]);
      const caller = createCaller({
        db: { execute: vi.fn().mockResolvedValue([]) },
        userId: "user-1",
        timezone,
      });
      const result = await caller.strengths({ days: 1 });
      expect(lookup).toHaveBeenCalledExactlyOnceWith(1, { days: 1 }, endDate);
      expect(result.panels.find((panel) => panel.dimension === "hold_type")?.progress).toEqual([
        {
          startDate: endDate,
          endDate,
          rows: [
            {
              key: "crimp",
              cells: [
                {
                  grade: "V4",
                  sends: 0,
                  climbs: 1,
                  unknownOutcomes: 0,
                  successRate: 0,
                  sampleStatus: "limited",
                },
              ],
            },
          ],
        },
      ]);
    },
  );
  it("returns server-built map circles with canonical climb details", async () => {
    const { caller } = makeCallerWithResponses([
      [],
      [
        {
          id: "log",
          activity_id: groupId,
          session_date: "2026-10-01",
          climb_name: "Corner",
          title: null,
          provider_id: "openbeta",
          raw: null,
          climb_kind: "route",
          grade_system: "yds",
          grade: "5.10c",
          location: {
            coordinates: { latitude: 0, longitude: -122.25 },
            scope: "area",
            objectId: "area",
            providerId: "openbeta",
            name: "Crag",
          },
        },
      ],
    ]);
    const map = await caller.locationMap({ days: 30, setting: ["outdoor"] });
    expect(map.bounds).toEqual({ south: 0, north: 0, west: -122.25, east: -122.25 });
    expect(map.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          coordinates: { latitude: 0, longitude: -122.25 },
          count: 1,
          entries: [
            expect.objectContaining({
              id: "log",
              activityId: groupId,
              label: "Corner",
              grade: "5.10c",
            }),
          ],
        }),
      ]),
    );
  });
  it("reports map load errors and preserves the actionable database message", async () => {
    const error = new Error("Climbing database unavailable; retry after sync.");
    const execute = vi.fn().mockRejectedValue(error);
    const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });
    await expect(caller.locationMap({ days: 30 })).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: error.message,
    });
    expect(captureException).toHaveBeenCalledWith(error);
  });
  it("preserves legacy grade progression lanes alongside the combined V2 response", async () => {
    const { caller, execute } = makeCaller([
      {
        session_date: "2026-07-09",
        climb_kind: "route",
        attempt_scope: "climb",
        setting: "indoor",
        grade_system: "yds",
        grade: "5.10a",
        attempt_observations: [
          { ropeMethod: "lead", solo: true, usedAid: false, sends: 1, unknownOutcomes: 0 },
          { ropeMethod: "top_rope", solo: false, usedAid: false, sends: 1, unknownOutcomes: 0 },
        ],
      },
    ]);
    expect(await caller.gradeProgression({ days: 90 })).toMatchObject([
      {
        climbKind: "route",
        attemptScope: "climb",
        ropeMethod: "lead",
        solo: true,
        usedAid: false,
        gradeSystem: "yds",
        grades: [{ grade: "5.10a" }],
        settings: ["indoor"],
        periods: [
          {
            settings: [
              {
                setting: "indoor",
                sends: 1,
                climbingDays: 1,
                sendsPerDay: 1,
                segments: [
                  { grade: "5.10a", sends: 1, sendsPerDay: 1, stackStart: 0, stackEnd: 1 },
                ],
              },
            ],
          },
        ],
      },
      {
        ropeMethod: "top_rope",
        solo: false,
        periods: [{ settings: [{ sends: 1, climbingDays: 1 }] }],
      },
    ]);
    expect(await caller.gradeProgressionV2({ days: 90 })).toMatchObject({
      grades: [{ climbKind: "route", gradeSystem: "yds", grade: "5.10a" }],
      periods: [{ sends: 2, climbingDays: 1, sendsPerDay: 2 }],
    });
    expect(execute).toHaveBeenCalledTimes(4);
  });
  it("returns the Hangboarding summary contract", async () => {
    const { caller, execute, sensorStore } = makeCallerWithResponses([
      [
        {
          activity_ids: ["activity-1", "activity-2"],
          session_count: 2,
          total_duration_seconds: 1500,
          average_duration_seconds: 750,
          total_work_duration_seconds: 17,
          total_rest_duration_seconds: 103,
          work_interval_count: 2,
          latest_activity_id: "activity-2",
          latest_started_at: "2026-08-08T14:00:00.000Z",
          latest_plan_name: "Repeaters",
          latest_board_name: "Tension Board",
          latest_duration_seconds: 900,
        },
      ],
      [
        {
          date: "2026-08-07",
          session_count: 1,
          duration_seconds: 600,
          work_duration_seconds: 7,
          rest_duration_seconds: 53,
        },
        {
          date: "2026-08-08",
          session_count: 1,
          duration_seconds: 900,
          work_duration_seconds: 10,
          rest_duration_seconds: 50,
        },
      ],
    ]);

    vi.mocked(sensorStore.getActivitySummaries).mockResolvedValue([
      {
        activity_id: "activity-1",
        avg_hr: 125,
        max_hr: 150,
        avg_power: null,
        max_power: null,
        avg_speed: null,
        max_speed: null,
        avg_cadence: null,
        total_distance: null,
        elevation_gain_m: null,
        elevation_loss_m: null,
        sample_count: 100,
        centroid_lat: null,
        centroid_lng: null,
      },
    ]);
    await expect(caller.hangboardingSummary({ days: 30 })).resolves.toMatchObject({
      sessionCount: 2,
      totalDurationSeconds: 1500,
      averageDurationSeconds: 750,
      totalWorkDurationSeconds: 17,
      totalRestDurationSeconds: 103,
      workIntervalCount: 2,
      averageHeartRate: 125,
      peakHeartRate: 150,
      latestSession: expect.objectContaining({
        activityId: "activity-2",
        durationSeconds: 900,
      }),
      daily: expect.arrayContaining([
        expect.objectContaining({ date: "2026-08-07", durationSeconds: 600 }),
        expect.objectContaining({ date: "2026-08-08", durationSeconds: 900 }),
      ]),
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(sensorStore.getActivitySummaries).toHaveBeenCalledWith(["activity-1", "activity-2"]);
  });

  it("rejects malformed hangboarding summary output", async () => {
    const { caller } = makeCaller();
    const getSummary = vi
      .spyOn(HangboardingRepository.prototype, "getSummary")
      .mockResolvedValueOnce({
        averageDurationSeconds: null,
        averageHeartRate: null,
        daily: [],
        latestSession: null,
        peakHeartRate: null,
        sessionCount: 1,
        totalDurationSeconds: 600,
        totalRestDurationSeconds: null,
        totalWorkDurationSeconds: Number.NaN,
        workIntervalCount: null,
      });

    try {
      await expect(caller.hangboardingSummary({ days: 30 })).rejects.toMatchObject<
        Partial<TRPCError>
      >({
        code: "INTERNAL_SERVER_ERROR",
      });
    } finally {
      getSummary.mockRestore();
    }
  });
  it("returns empty projections when there is no climbing data", async () => {
    const { caller, execute } = makeCaller([]);

    await expect(caller.gradeProgression({ days: 90 })).resolves.toEqual([]);
    await expect(caller.gradeProgressionV2({ days: 90 })).resolves.toBeNull();
    await expect(caller.volumeByGrade({ days: 90 })).resolves.toEqual([]);
    await expect(caller.sessionSummary({ days: 90 })).resolves.toEqual([]);
    expect(execute).toHaveBeenCalledTimes(8);
    const demonstrated = await caller.demonstratedGrade({ endDate: "2026-11-21" });
    expect(demonstrated).toMatchObject({ startDate: "2026-08-22", endDate: "2026-11-21" });
    expect(demonstrated.cells.map(({ grades }) => grades)).toEqual(
      Array.from({ length: 8 }, () => []),
    );
  });

  it("returns a controlled error when climbing data cannot load", async () => {
    const databaseError = new Error("database unavailable");
    const execute = vi.fn().mockRejectedValue(databaseError);
    const caller = createCaller({
      db: { execute },
      userId: "user-1",
      timezone: "America/Los_Angeles",
    });

    await expect(caller.gradeProgression({ days: 90 })).rejects.toMatchObject<Partial<TRPCError>>({
      code: "INTERNAL_SERVER_ERROR",
      message: "database unavailable",
    });
    expect(captureException).toHaveBeenCalledWith(databaseError);
  });

  it("preserves semantic tRPC errors from climbing data helpers", async () => {
    const execute = vi
      .fn()
      .mockRejectedValue(new TRPCError({ code: "PRECONDITION_FAILED", message: "sync first" }));
    const caller = createCaller({
      db: { execute },
      userId: "user-1",
      timezone: "America/Los_Angeles",
    });

    await expect(caller.gradeProgression({ days: 90 })).rejects.toMatchObject<Partial<TRPCError>>({
      code: "PRECONDITION_FAILED",
      message: "sync first",
    });
  });

  it("returns finger-loading history from the training-log repository", async () => {
    const { caller, execute } = makeCaller([
      {
        activity_id: "activity-1",
        bodyweight_kg: 70,
        edge_size_mm: 20,
        exercise: "max_hang",
        external_load_kg: 10,
        grip_position: "half_crimp",
        hold_duration_seconds: 10,
        laterality: "both",
        notes: null,
        rest_interval_seconds: 180,
        rpe: 8,
        set_count: 5,
        started_at: "2026-07-29T12:00:00.000Z",
      },
    ]);

    await expect(caller.fingerLoadingHistory({ days: 30 })).resolves.toEqual([
      expect.objectContaining({
        activityId: "activity-1",
        effectiveLoadKg: 80,
        exercise: "max_hang",
      }),
    ]);
    expect(execute).toHaveBeenCalledOnce();
  });
});

describe("climbing catalogue context", () => {
  const id = "10000000-0000-4000-8000-000000000001";
  const missing = { status: "missing", sources: [], fetchedAt: null, expiresAt: null, error: null };
  it("reads the authorized disposable cache without wrapping its status in query caching", async () => {
    catalogue.read.mockResolvedValue(missing);
    const { caller } = makeCaller();
    expect(await caller.catalogueContext({ id })).toEqual(missing);
    expect(catalogue.read).toHaveBeenCalledWith(id);
  });
  it("returns the complete pending context after explicitly requesting refresh", async () => {
    const pending = { ...missing, status: "pending", expiresAt: "2026-10-27T12:00:00Z" };
    catalogue.requestRefresh.mockResolvedValue(pending);
    const { caller } = makeCaller();
    expect(await caller.refreshCatalogueContext({ id })).toEqual(pending);
    expect(catalogue.requestRefresh).toHaveBeenCalledWith(id);
  });
  it("preserves catalogue authorization failures", async () => {
    catalogue.read.mockRejectedValue(
      new TRPCError({ code: "NOT_FOUND", message: "Climbing log not found" }),
    );
    await expect(makeCaller().caller.catalogueContext({ id })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Climbing log not found",
    });
  });
  it("reports and surfaces queue errors", async () => {
    catalogue.requestRefresh.mockRejectedValue(
      new Error("Catalogue refresh could not be queued. Try again."),
    );
    await expect(makeCaller().caller.refreshCatalogueContext({ id })).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: "Catalogue refresh could not be queued. Try again.",
    });
    expect(captureException).toHaveBeenCalled();
  });
});
