import { mapHrZones } from "@dofek/zones/zones";
import { TRPCError } from "@trpc/server";
import { queryCache } from "dofek/lib/cache";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ActivityRow } from "../models/activity.ts";
import { Activity } from "../models/activity.ts";
import { ActivityRepository } from "../repositories/activity-repository.ts";
import {
  CyclingThresholdRepository,
  cyclingThresholdEvidenceFromMetrics,
} from "../repositories/cycling-threshold-repository.ts";
import { ExerciseWithSets, StrengthRepository } from "../repositories/strength-repository.ts";
import { activeProcedure, type ProcedureTiming } from "../trpc-timing.ts";
import { createTestCallerFactory, makeTestCaller } from "./test-helpers.ts";

const { mockInvalidateUserQueryDomains } = vi.hoisted(() => ({
  mockInvalidateUserQueryDomains: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("dofek/lib/cache", () => ({
  invalidateUserQueryDomains: mockInvalidateUserQueryDomains,
  queryCache: {
    invalidateByPrefix: vi.fn().mockResolvedValue(undefined),
  },
}));

const mockEnqueueActivityDeleteAnalyticsRefresh = vi.fn().mockResolvedValue(undefined);
const mockEnqueueActivityRestoreAnalyticsRefresh = vi.fn().mockResolvedValue("restore-job-default");
const mockGetRestoreJob = vi.fn();
const mockEnqueueActivityRecomputeAnalyticsRefresh = vi.fn().mockResolvedValue(undefined);
const mockWithUserWriteFence = vi.fn();

vi.mock("dofek/db/account-erasure", () => ({
  withAccountErasureUserWriteFence: (...args: unknown[]) => mockWithUserWriteFence(...args),
}));

vi.mock("dofek/jobs/queues", () => ({
  getActivityDeleteAnalyticsQueue: () => ({ getJob: mockGetRestoreJob }),
  enqueueActivityDeleteAnalyticsRefresh: (...args: unknown[]) =>
    mockEnqueueActivityDeleteAnalyticsRefresh(...args),
  enqueueActivityRestoreAnalyticsRefresh: (...args: unknown[]) =>
    mockEnqueueActivityRestoreAnalyticsRefresh(...args),
  enqueueActivityRecomputeAnalyticsRefresh: (...args: unknown[]) =>
    mockEnqueueActivityRecomputeAnalyticsRefresh(...args),
}));

// Mock tRPC infrastructure
vi.mock("../trpc.ts", async () => {
  const { initTRPC } = await import("@trpc/server");
  const trpc = initTRPC
    .context<{
      db: unknown;
      sensorStore?: unknown;
      userId: string | null;
      timezone: string;
      accessWindow?: import("../billing/entitlement.ts").AccessWindow;
    }>()
    .create();
  return {
    router: trpc.router,
    protectedProcedure: trpc.procedure,
    cachedProtectedQuery: () => trpc.procedure,
    CacheTTL: { SHORT: 120_000, MEDIUM: 600_000, LONG: 3_600_000 },
  };
});

vi.mock("../lib/typed-sql.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../lib/typed-sql.ts")>();
  return {
    ...original,
    executeWithSchema: vi.fn(
      async (
        db: { execute: (q: unknown) => Promise<unknown[]> },
        _schema: unknown,
        query: unknown,
      ) => db.execute(query),
    ),
  };
});

vi.mock("@sentry/node", () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
}));

vi.mock("../logger.ts", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("./sync-helpers.ts", () => ({
  ensureProvidersRegistered: vi.fn(async () => {}),
}));

vi.mock("dofek/db/dedup", async (importOriginal) => {
  const original = await importOriginal<typeof import("dofek/db/dedup")>();
  return { ...original };
});

vi.mock("dofek/providers/registry", () => ({
  getProvider: vi.fn((id: string) => {
    const providers: Record<string, { name: string; activityUrl: (externalId: string) => string }> =
      {
        strava: {
          name: "Strava",
          activityUrl: (externalId: string) => `https://www.strava.com/activities/${externalId}`,
        },
        wahoo: {
          name: "Wahoo",
          activityUrl: (externalId: string) =>
            `https://systm.wahoofitness.com/history/activity-details/${externalId}`,
        },
        garmin: {
          name: "Garmin",
          activityUrl: (externalId: string) =>
            `https://connect.garmin.com/modern/activity/${externalId}`,
        },
      };
    return providers[id];
  }),
}));

beforeEach(() => {
  mockWithUserWriteFence.mockImplementation(
    async (
      database: unknown,
      _userId: string,
      operation: (transaction: unknown) => Promise<unknown>,
      onTransactionStart?: () => void,
    ) => {
      onTransactionStart?.();
      return operation(database);
    },
  );
});

import { activityRouter } from "./activity.ts";

const createCaller = createTestCallerFactory(activityRouter);

function makeCaller(
  rows: Record<string, unknown>[] = [],
  sensorStore: unknown = makeCanonicalSensorStoreStub(rows),
) {
  return makeTestCaller(createCaller, [rows], (db) => ({
    db,
    sensorStore,
    userId: "user-1",
    timezone: "UTC",
  })).caller;
}

function makeResolvedCaller(
  rows: Record<string, unknown>[],
  sensorStore: unknown = makeSensorStoreStub(),
  requestedId = "00000000-0000-0000-0000-000000000001",
  climbingLogSessions: Record<string, unknown>[] = [],
) {
  const resolvedGroupId = typeof rows[0]?.id === "string" ? rows[0].id : requestedId;
  return makeTestCaller(
    createCaller,
    [
      rows.length > 0
        ? [
            {
              requested_id: requestedId,
              resolved_group_id: resolvedGroupId,
              resolution_kind: requestedId === resolvedGroupId ? "group" : "member",
            },
          ]
        : [],
      rows,
      climbingLogSessions,
    ],
    (db) => ({ db, sensorStore, userId: "user-1", timezone: "UTC" }),
  ).caller;
}

function makeCallerWithoutSensorStore(rows: Record<string, unknown>[] = []) {
  return makeTestCaller(createCaller, [rows], (db) => ({ db, userId: "user-1", timezone: "UTC" }))
    .caller;
}

function makeSensorStoreStub(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    query: vi.fn().mockResolvedValue([]),
    getActivitySummaries: vi.fn().mockResolvedValue([]),
    getStream: vi.fn().mockResolvedValue([]),
    getHeartRateZoneSeconds: vi.fn().mockResolvedValue([]),
    getPowerZoneSeconds: vi.fn().mockResolvedValue([]),
    getPowerCurveSamples: vi.fn().mockResolvedValue([]),
    getNormalizedPowerSamples: vi.fn().mockResolvedValue([]),
    getVo2MaxEstimates: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
}

/** Canonical history reads take display rows from ClickHouse, not from PostgreSQL. */
function makeCanonicalSensorStoreStub(rows: Record<string, unknown>[] = []) {
  return makeSensorStoreStub({
    query: vi
      .fn()
      .mockImplementation((_schema: unknown, sqlText: string) =>
        sqlText.includes("count() AS activity_count")
          ? Promise.resolve([{ activity_count: rows[0]?.total_count ?? rows.length }])
          : Promise.resolve(rows),
      ),
  });
}

function makeActivityRow(overrides: Partial<ActivityRow>): ActivityRow {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    canonical_type: "cycling",
    primary_canonical_type: null,
    displayed_date: "2026-04-01",
    started_at: "2026-04-01T10:00:00Z",
    ended_at: "2026-04-01T11:00:00Z",
    name: "Ride",
    notes: null,
    perceived_exertion: null,
    primary_activity_id: "00000000-0000-4000-8000-000000000001",
    primary_provider_id: "wahoo",
    primary_source_name: null,
    origin_candidate_member_ids: [],
    provider_id: "wahoo",
    source_providers: ["wahoo"],
    origin_evidence: [],
    source_external_ids: null,
    avg_hr: null,
    max_hr: null,
    avg_power: 220,
    max_power: 340,
    avg_speed: null,
    max_speed: null,
    avg_cadence: null,
    total_distance: null,
    elevation_gain_m: null,
    elevation_loss_m: null,
    sample_count: null,
    ...overrides,
  };
}

describe("activityRouter", () => {
  describe("metric source response versions", () => {
    it.each([undefined, 1, 2] as const)(
      "serves the supported attribution contract for version %s",
      async (responseVersion) => {
        const id = "00000000-0000-4000-8000-000000000001";
        const whoopId = "00000000-0000-4000-8000-000000000002";
        const pelotonId = "00000000-0000-4000-8000-000000000003";
        const row = {
          id,
          user_id: "user-1",
          started_at: "2026-04-01T10:00:00Z",
          ended_at: "2026-04-01T11:00:00Z",
          member_activity_ids: [whoopId, pelotonId],
          primary_activity_id: whoopId,
          primary_provider_id: "whoop",
          primary_source_name: null,
          origin_candidate_member_ids: [],
          absent_source_external_ids: [],
          source_external_ids: [
            {
              memberActivityId: whoopId,
              providerId: "whoop",
              externalId: "original",
              subsource: null,
            },
            {
              memberActivityId: pelotonId,
              providerId: "peloton",
              externalId: "copy",
              subsource: null,
            },
          ],
          origin_evidence: [
            {
              upstreamMemberActivityId: whoopId,
              downstreamMemberActivityId: pelotonId,
              field: "external_id",
              value: "original",
            },
          ],
        };
        const sensorStore = makeSensorStoreStub({
          query: vi.fn().mockResolvedValue([
            {
              channel: "heart_rate",
              provider_id: "peloton",
              device_id: null,
              source_id: "peloton",
              activity_ids: [pelotonId],
              sample_count: 500,
            },
          ]),
        });
        const { caller } = makeTestCaller(
          createCaller,
          [
            [{ requested_id: id, resolved_group_id: id, resolution_kind: "group" }],
            [row],
            [],
            [row],
          ],
          (db) => ({ db, sensorStore, userId: "user-1", timezone: "UTC" }),
        );
        const result = await caller.metricSources({
          id,
          ...(responseVersion === undefined ? {} : { responseVersion }),
        });
        expect(result[0]?.sources[0]).toMatchObject(
          responseVersion === 2
            ? {
                id: "peloton",
                label: "WHOOP via Peloton",
                presentation: {
                  providerId: "whoop",
                  attribution: { kind: "provider", providerId: "peloton" },
                },
              }
            : {
                id: "peloton",
                label: "Peloton",
                presentation: { providerId: "peloton", attribution: null },
              },
        );
      },
    );
  });
  describe("powerWork", () => {
    it("returns work for the selected source after resolving a provider member to its canonical ride", async () => {
      const id = "00000000-0000-4000-8000-000000000010";
      const canonicalId = "00000000-0000-4000-8000-000000000020";
      const resolution = {
        requested_id: id,
        resolved_group_id: canonicalId,
        resolution_kind: "member",
      };
      const ride = makeActivityRow({ id: canonicalId, ended_at: "2026-04-01T10:00:02Z" });
      const sensorStore = makeSensorStoreStub({
        query: vi.fn(async (_schema: unknown, _sql: string, params?: Record<string, unknown>) =>
          params?.powerSourceId === "wahoo" && params?.activityId === canonicalId
            ? [
                { elapsed_seconds: 0, power: 200 },
                { elapsed_seconds: 1, power: 300 },
              ]
            : [],
        ),
      });
      const { caller } = makeTestCaller(
        createCaller,
        [
          [resolution],
          [{ ...ride, member_activity_ids: [id] }],
          [{ ...ride, user_id: "user-1", member_activity_ids: [id] }],
        ],
        (db) => ({ db, sensorStore, userId: "user-1", timezone: "UTC" }),
      );

      expect(await caller.powerWork({ id, powerSourceId: "wahoo" })).toEqual({
        workKilojoules: 0.5,
        coverage: { coveredSeconds: 2, coveragePct: 100 },
      });
    });

    it("rejects inaccessible activities", async () => {
      await expect(
        makeCaller([]).powerWork({ id: "734b5d3e-df2b-4ee0-888e-55ea539d913a" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Activity not found" });
    });

    it("returns unavailable work for activities other than cycling", async () => {
      const id = "00000000-0000-0000-0000-000000000001";
      const caller = makeResolvedCaller([
        { ...makeActivityRow({ canonical_type: "running" }), member_activity_ids: [id] },
      ]);
      expect(await caller.powerWork({ id })).toEqual({
        workKilojoules: null,
        coverage: { coveredSeconds: 0, coveragePct: 0 },
      });
    });

    it("explains how to restore a missing required analytics store", async () => {
      await expect(
        makeCallerWithoutSensorStore().powerWork({
          id: "734b5d3e-df2b-4ee0-888e-55ea539d913a",
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message:
          "ClickHouse activity analytics store is required for energy output. Set CLICKHOUSE_URL and retry.",
      });
    });
  });
  describe("hardware", () => {
    it("returns the normalized hardware contract through owned activity resolution", async () => {
      const id = "734b5d3e-df2b-4ee0-888e-55ea539d913a";
      const { caller } = makeTestCaller(
        createCaller,
        [
          [{ requested_id: id, resolved_group_id: id, resolution_kind: "member" }],
          [
            {
              id,
              user_id: "user-1",
              started_at: "2026-10-20T12:00:00.000Z",
              ended_at: "2026-10-20T13:00:00.000Z",
              member_activity_ids: [id],
            },
          ],
          [
            {
              activityId: id,
              providerId: "strava",
              sourceName: null,
              raw: { device_name: "Edge 530", device_watts: false },
              observations: [],
            },
          ],
        ],
        (db) => ({ db, sensorStore: makeSensorStoreStub(), userId: "user-1", timezone: "UTC" }),
      );
      const result = await caller.hardware({ id });
      expect(result.items[0]).toMatchObject({
        activityId: id,
        providerId: "strava",
        role: "recorder",
        label: "Edge 530",
      });
      expect(result.power[0]).toMatchObject({ kind: "estimated" });
    });
    it("rejects unresolved activity IDs with the existing actionable error", async () => {
      await expect(
        makeCaller([]).hardware({ id: "734b5d3e-df2b-4ee0-888e-55ea539d913a" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Activity not found" });
    });
  });
  describe("hangboardDetails", () => {
    it("returns the Hangboarding detail contract", async () => {
      const caller = makeCaller([
        {
          activity_id: "activity-1",
          canonical_type: "hangboard",
          plan_name: "7/3 Repeaters",
          session_id: "session-1",
          board_id: "board-1",
          board_name: "Tension Board",
          segments_error: null,
          activity_duration_seconds: 300,
          interval_id: "interval-1",
          interval_index: 0,
          label: "Step 1: 19 mm edge",
          interval_type: "work",
          interval_started_at: "2026-08-07T14:00:00.000Z",
          interval_ended_at: "2026-08-07T14:00:07.000Z",
          duration_seconds: 7,
        },
      ]);

      await expect(
        caller.hangboardDetails({ id: "734b5d3e-df2b-4ee0-888e-55ea539d913a" }),
      ).resolves.toEqual({
        planName: "7/3 Repeaters",
        boardName: "Tension Board",
        segmentsError: null,
        summary: {
          durationSeconds: 300,
          workIntervalCount: 1,
          totalWorkDurationSeconds: 7,
          totalRestDurationSeconds: null,
          exercises: [{ label: "19 mm edge", workIntervalCount: 1, workDurationSeconds: 7 }],
        },
      });
    });

    it("returns an actionable not-found error for a non-Hangboarding activity", async () => {
      const caller = makeCaller([]);

      await expect(
        caller.hangboardDetails({ id: "734b5d3e-df2b-4ee0-888e-55ea539d913a" }),
      ).rejects.toMatchObject<Partial<TRPCError>>({
        code: "NOT_FOUND",
        message: "Hangboarding details not found",
      });
    });
  });

  describe("list", () => {
    it("returns paginated items with totalCount", async () => {
      const rows = [
        {
          id: "a1",
          started_at: "2024-01-01 10:00:00+00",
          ended_at: "2024-01-01 11:00:00+00",
          canonical_type: "cycling",
          name: "Morning Ride",
          primary_activity_id: "00000000-0000-4000-8000-000000000001",
          primary_provider_id: "wahoo",
          primary_source_name: null,
          origin_candidate_member_ids: [],
          provider_id: "wahoo",
          source_providers: ["wahoo"],
          member_activity_ids: ["a1"],
          active_member_activity_ids: ["a1"],
          history_refresh_version: "1",
          avg_hr: 150,
          max_hr: 180,
          avg_power: 200,
          total_distance: 30000,
          distance_meters: 30000,
          total_count: 5,
        },
      ];
      const caller = makeCaller(rows);
      const result = await caller.list({ days: 30, limit: 20, offset: 0 });
      expect(result.totalCount).toBe(5);
      expect(result.items).toHaveLength(1);
      const item = result.items[0];
      expect(item).not.toHaveProperty("total_count");
      expect(item).toMatchObject({
        id: "a1",
        started_at: "2024-01-01 10:00:00+00",
        canonical_type: "cycling",
        avg_hr: 150,
        max_hr: 180,
        avg_power: 200,
        distance_meters: 30000,
      });
    });

    it("returns stats from the activity summary read model", async () => {
      const rows = [
        {
          id: "a1",
          started_at: "2024-01-15 14:30:00+00",
          ended_at: "2024-01-15 15:15:00+00",
          canonical_type: "running",
          name: "Easy Run",
          provider_id: "apple_health",
          source_providers: ["apple_health"],
          member_activity_ids: ["a1"],
          active_member_activity_ids: ["a1"],
          history_refresh_version: "1",
          avg_hr: null,
          max_hr: null,
          avg_power: null,
          total_distance: null,
          distance_meters: null,
          total_count: 1,
        },
      ];
      const sensorStore = makeCanonicalSensorStoreStub(rows);
      vi.mocked(sensorStore.getActivitySummaries).mockResolvedValue([
        {
          activity_id: "a1",
          avg_hr: 142,
          max_hr: 165,
          avg_power: null,
          max_power: null,
          avg_speed: null,
          max_speed: null,
          avg_cadence: null,
          total_distance: 5200,
          elevation_gain_m: null,
          elevation_loss_m: null,
          sample_count: 100,
          centroid_lat: null,
          centroid_lng: null,
        },
      ]);
      const caller = makeCaller(rows, sensorStore);
      const result = await caller.list({ days: 30, limit: 20, offset: 0 });
      const item = result.items[0];
      expect(sensorStore.getActivitySummaries).toHaveBeenCalledWith(["a1"], {
        history: { userId: "user-1", entries: [{ id: "a1", refreshVersion: "1" }] },
      });
      expect(item).toMatchObject({
        avg_hr: 142,
        max_hr: 165,
        avg_power: null,
        distance_meters: 5200,
      });
    });

    it("returns empty items and zero totalCount when no activities", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const caller = createCaller({
        db: { execute },
        sensorStore: makeSensorStoreStub(),
        userId: "user-1",
        timezone: "UTC",
      });
      const result = await caller.list({ days: 30 });
      expect(result).toEqual({ items: [], totalCount: 0 });
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it.each([
      { query: "hill" },
      { title: "hill" },
      { location: { kind: "name", name: "Boulder" } },
    ])("rejects retired search filters on activity.list: %j", async (legacyFilter) => {
      const caller = createCaller({
        db: { execute: vi.fn() },
        sensorStore: makeSensorStoreStub(),
        userId: "user-1",
        timezone: "UTC",
      });
      const legacyInput = { days: 30, ...legacyFilter };
      await expect(caller.list(legacyInput)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("returns empty when the activity read model has no data", async () => {
      const execute = vi.fn().mockResolvedValueOnce([]);
      const caller = createCaller({
        db: { execute },
        sensorStore: makeSensorStoreStub(),
        userId: "user-1",
        timezone: "UTC",
      });
      const result = await caller.list({ days: 30 });
      expect(result).toEqual({ items: [], totalCount: 0 });
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("skips stale view check on non-first pages", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const caller = createCaller({
        db: { execute },
        sensorStore: makeSensorStoreStub(),
        userId: "user-1",
        timezone: "UTC",
      });
      const result = await caller.list({ days: 30, limit: 20, offset: 20 });
      expect(result).toEqual({ items: [], totalCount: 0 });
      // Only the list query — no base table check on offset > 0
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("throws PRECONDITION_FAILED when activity view is missing", async () => {
      const missingViewError = Object.assign(
        new Error('relation "fitness.v_activity" does not exist'),
        { code: "42P01" },
      );
      const execute = vi.fn().mockRejectedValue(missingViewError);
      const caller = createCaller({
        db: { execute },
        sensorStore: makeSensorStoreStub(),
        userId: "user-1",
        timezone: "UTC",
      });
      await expect(caller.list({ days: 30 })).rejects.toThrow(TRPCError);
      await expect(caller.list({ days: 30 })).rejects.toThrow(
        "Activity data is unavailable because the activity view is missing. Run migrations and retry.",
      );
    });

    it("re-throws non-relation errors from list", async () => {
      const execute = vi.fn().mockRejectedValue(new Error("connection refused"));
      const caller = createCaller({
        db: { execute },
        sensorStore: makeSensorStoreStub(),
        userId: "user-1",
        timezone: "UTC",
      });
      await expect(caller.list({ days: 30 })).rejects.toThrow("connection refused");
    });

    it("uses default limit of 20 and offset of 0", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const caller = createCaller({
        db: { execute },
        sensorStore: makeSensorStoreStub(),
        userId: "user-1",
        timezone: "UTC",
      });
      await caller.list({ days: 30 });
      expect(execute).toHaveBeenCalledTimes(1);
    });
  });

  describe("byId", () => {
    it("hydrates source sessions for the canonical activity ID", async () => {
      const activityId = "30000000-0000-4000-8000-000000000001";
      const session = {
        activityId,
        id: "40000000-0000-4000-8000-000000000001",
        providerId: "kilter",
        memberActivityIds: ["50000000-0000-4000-8000-000000000001"],
        firstLoggedAt: "2026-11-09T18:00:00.000Z",
        lastLoggedAt: "2026-11-09T18:04:00.000Z",
      };
      const row = {
        id: activityId,
        canonical_type: "climbing",
        started_at: "2026-11-09T18:00:00.000Z",
        ended_at: null,
        name: "Kilter Board",
        notes: null,
        primary_activity_id: "50000000-0000-4000-8000-000000000001",
        primary_provider_id: "kilter",
        primary_source_name: "Kilter Board",
        origin_candidate_member_ids: [],
        provider_id: "kilter",
        subsource: null,
        source_providers: ["kilter"],
        member_activity_ids: ["50000000-0000-4000-8000-000000000001"],
        origin_evidence: [],
        source_external_ids: [],
        avg_hr: null,
        max_hr: null,
        avg_power: null,
        max_power: null,
        avg_speed: null,
        max_speed: null,
        avg_cadence: null,
        total_distance: null,
        elevation_gain_m: null,
        elevation_loss_m: null,
        sample_count: null,
      };
      const caller = makeResolvedCaller([row], makeSensorStoreStub(), activityId, [session]);

      const result = await caller.byId({ id: activityId });

      expect(result.climbingLogSessions).toEqual([
        expect.objectContaining({ id: session.id, providerId: "kilter" }),
      ]);
    });

    it("returns mapped activity detail with source links", async () => {
      const row = {
        id: "abc-123",
        canonical_type: "cycling",
        started_at: "2024-01-01T10:00:00Z",
        ended_at: "2024-01-01T11:00:00Z",
        name: "Morning Ride",
        notes: null,
        primary_activity_id: "00000000-0000-4000-8000-000000000001",
        primary_provider_id: "wahoo",
        primary_source_name: null,
        origin_candidate_member_ids: [],
        provider_id: "wahoo",
        subsource: null,
        source_providers: ["strava", "wahoo"],
        member_activity_ids: ["abc-123"],
        origin_evidence: [],
        source_external_ids: [
          { providerId: "strava", externalId: "99999" },
          { providerId: "wahoo", externalId: "42" },
        ],
        avg_hr: 150,
        max_hr: 180,
        avg_power: 200,
        max_power: 350,
        avg_speed: 8.5,
        max_speed: 12.0,
        avg_cadence: 85,
        total_distance: 30000,
        elevation_gain_m: 300,
        elevation_loss_m: 280,
        sample_count: 3600,
      };
      const caller = makeResolvedCaller([row]);
      const result = await caller.byId({ id: "00000000-0000-0000-0000-000000000001" });

      expect(result.id).toBe("abc-123");
      expect(result.activityType).toBe("cycling");
      expect(result.avgHr).toBe(150);
      expect(result.maxPower).toBe(350);
      expect(result.elevationGain).toBe(300);
      expect(result.subsource).toBeNull();
      expect(result.sourceLinks).toEqual([
        {
          providerId: "strava",
          externalId: "99999",
          subsource: null,
          label: "Strava",
          url: "https://www.strava.com/activities/99999",
          providerAbsentAt: null,
        },
        {
          providerId: "wahoo",
          externalId: "42",
          subsource: null,
          label: "Wahoo",
          url: "https://systm.wahoofitness.com/history/activity-details/42",
          providerAbsentAt: null,
        },
      ]);
    });

    it("throws NOT_FOUND when activity does not exist", async () => {
      const caller = makeCaller([]);
      await expect(caller.byId({ id: "00000000-0000-0000-0000-000000000001" })).rejects.toThrow(
        TRPCError,
      );
    });

    it("handles null optional fields", async () => {
      const row = {
        id: "abc-123",
        canonical_type: "running",
        started_at: "2024-01-01",
        ended_at: null,
        name: null,
        notes: null,
        primary_activity_id: null,
        primary_provider_id: null,
        primary_source_name: null,
        origin_candidate_member_ids: [],
        provider_id: "manual",
        subsource: null,
        source_providers: null,
        member_activity_ids: ["abc-123"],
        origin_evidence: [],
        source_external_ids: null,
        avg_hr: null,
        max_hr: null,
        avg_power: null,
        max_power: null,
        avg_speed: null,
        max_speed: null,
        avg_cadence: null,
        total_distance: null,
        elevation_gain_m: null,
        elevation_loss_m: null,
        sample_count: null,
      };
      const caller = makeResolvedCaller([row]);
      const result = await caller.byId({ id: "00000000-0000-0000-0000-000000000001" });

      expect(result.endedAt).toBeNull();
      expect(result.name).toBeNull();
      expect(result.avgHr).toBeNull();
      expect(result.sourceProviders).toEqual([]);
      expect(result.sourceLinks).toEqual([]);
    });
  });

  describe("heartRateContext", () => {
    it("selects the default HR source rather than another metric's default", async () => {
      const metricSources = vi
        .spyOn(ActivityRepository.prototype, "getMetricSources")
        .mockResolvedValue([
          {
            key: "power",
            label: "Power",
            defaultSourceId: "power-device",
            sources: [{ id: "power-device", label: "Power device" }],
          },
          {
            key: "heartRate",
            label: "Heart Rate",
            defaultSourceId: "whoop",
            sources: [{ id: "whoop", label: "WHOOP" }],
          },
        ]);
      try {
        const store = makeSensorStoreStub({
          getStream: vi.fn().mockImplementation(async (_window, _maxPoints, sources) => [
            {
              recorded_at: "2026-04-01T09:55:00.000Z",
              heart_rate: sources.heartRate === "whoop" ? 91 : 192,
            },
          ]),
        });
        const caller = makeResolvedCaller(
          [
            {
              ...makeActivityRow({}),
              user_id: "user-1",
              member_activity_ids: ["00000000-0000-0000-0000-000000000001"],
            },
          ],
          store,
        );
        const result = await caller.heartRateContext({
          id: "00000000-0000-0000-0000-000000000001",
        });
        expect(result.points).toEqual([{ recordedAt: "2026-04-01T09:55:00.000Z", value: 91 }]);
      } finally {
        metricSources.mockRestore();
      }
    });
    it("returns an empty context when the activity has no HR source", async () => {
      const metricSources = vi
        .spyOn(ActivityRepository.prototype, "getMetricSources")
        .mockResolvedValue([
          {
            key: "power",
            label: "Power",
            defaultSourceId: "power-device",
            sources: [{ id: "power-device", label: "Power device" }],
          },
        ]);
      try {
        const caller = makeResolvedCaller([
          {
            ...makeActivityRow({}),
            user_id: "user-1",
            member_activity_ids: ["00000000-0000-0000-0000-000000000001"],
          },
        ]);
        expect(
          await caller.heartRateContext({ id: "00000000-0000-0000-0000-000000000001" }),
        ).toEqual({
          window: { startedAt: "2026-04-01T09:55:00.000Z", endedAt: "2026-04-01T11:05:00.000Z" },
          points: [],
        });
      } finally {
        metricSources.mockRestore();
      }
    });
    it("requires the sensor store", async () => {
      await expect(
        makeCallerWithoutSensorStore().heartRateContext({
          id: "00000000-0000-0000-0000-000000000001",
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    });
    it("does not query sensor samples for an inaccessible activity", async () => {
      const store = makeSensorStoreStub();
      await expect(
        makeResolvedCaller([], store).heartRateContext({
          id: "00000000-0000-0000-0000-000000000001",
          heartRateSourceId: "whoop",
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(store.getStream).not.toHaveBeenCalled();
    });
    it("returns a separate padded window without changing activity-scoped stream requests", async () => {
      const store = makeSensorStoreStub({
        getStream: vi
          .fn()
          .mockResolvedValue([{ recorded_at: "2026-04-01T09:55:00.000Z", heart_rate: 91 }]),
      });
      const caller = makeResolvedCaller(
        [
          {
            ...makeActivityRow({}),
            user_id: "user-1",
            member_activity_ids: ["00000000-0000-0000-0000-000000000001"],
          },
        ],
        store,
      );
      const result = await caller.heartRateContext({
        id: "00000000-0000-0000-0000-000000000001",
        heartRateSourceId: "whoop",
      });
      expect(result).toEqual({
        window: { startedAt: "2026-04-01T09:55:00.000Z", endedAt: "2026-04-01T11:05:00.000Z" },
        points: [{ recordedAt: "2026-04-01T09:55:00.000Z", value: 91 }],
      });
    });
  });

  describe("stream", () => {
    it("throws PRECONDITION_FAILED when analytics store is not configured", async () => {
      const caller = makeCallerWithoutSensorStore();

      await expect(caller.stream({ id: "00000000-0000-0000-0000-000000000001" })).rejects.toThrow(
        "ClickHouse activity analytics store is required for activity streams",
      );
    });

    it("uses the configured sensor store for stream points", async () => {
      const postgresExecute = vi.fn().mockResolvedValue([]);
      const sensorStore = {
        query: vi.fn().mockResolvedValue([{ date: "2024-01-01", resting_hr: 55 }]),
        getActivitySummaries: vi.fn().mockResolvedValue([]),
        getStream: vi.fn().mockResolvedValue([
          {
            recorded_at: "2024-01-01T10:00:00Z",
            heart_rate: 150,
            power: null,
            speed: null,
            cadence: null,
            altitude: null,
            lat: null,
            lng: null,
          },
        ]),
        getHeartRateZoneSeconds: vi.fn(),
        getPowerZoneSeconds: vi.fn(),
      };
      const caller = createCaller({
        db: {
          execute: postgresExecute
            .mockResolvedValueOnce([
              {
                requested_id: "00000000-0000-0000-0000-000000000001",
                resolved_group_id: "00000000-0000-0000-0000-000000000001",
                resolution_kind: "group",
              },
            ])
            .mockResolvedValueOnce([
              {
                id: "00000000-0000-0000-0000-000000000001",
                user_id: "user-1",
                started_at: "2024-01-01T10:00:00Z",
                ended_at: "2024-01-01T11:00:00Z",
                member_activity_ids: ["00000000-0000-0000-0000-000000000001"],
              },
            ]),
        },
        sensorStore,
        userId: "user-1",
        timezone: "UTC",
      });

      const result = await caller.stream({
        id: "00000000-0000-0000-0000-000000000001",
      });

      expect(result).toHaveLength(1);
      expect(postgresExecute).toHaveBeenCalledTimes(2);
      expect(sensorStore.getStream).toHaveBeenCalledTimes(1);
    });

    it("returns mapped stream points", async () => {
      const sensorStore = {
        query: vi.fn().mockResolvedValue([{ date: "2024-01-01", resting_hr: 55 }]),
        getActivitySummaries: vi.fn().mockResolvedValue([]),
        getStream: vi.fn().mockResolvedValue([
          {
            recorded_at: "2024-01-01T10:00:00Z",
            heart_rate: 150,
            power: 200,
            speed: 8.5,
            cadence: 85,
            altitude: 100,
            lat: 40.7128,
            lng: -74.006,
          },
        ]),
        getHeartRateZoneSeconds: vi.fn(),
        getPowerZoneSeconds: vi.fn(),
      };
      const caller = createCaller({
        db: {
          execute: vi
            .fn()
            .mockResolvedValueOnce([
              {
                requested_id: "00000000-0000-0000-0000-000000000001",
                resolved_group_id: "00000000-0000-0000-0000-000000000001",
                resolution_kind: "group",
              },
            ])
            .mockResolvedValueOnce([
              {
                id: "00000000-0000-0000-0000-000000000001",
                user_id: "user-1",
                started_at: "2024-01-01T10:00:00Z",
                ended_at: "2024-01-01T11:00:00Z",
                member_activity_ids: ["00000000-0000-0000-0000-000000000001"],
              },
            ]),
        },
        sensorStore,
        userId: "user-1",
        timezone: "UTC",
      });
      const result = await caller.stream({
        id: "00000000-0000-0000-0000-000000000001",
      });

      expect(result).toHaveLength(1);
      expect(result[0]?.recordedAt).toBe("2024-01-01T10:00:00.000Z");
      expect(result[0]?.heartRate).toBe(150);
      expect(result[0]?.power).toBe(200);
    });

    it("handles null values in stream points", async () => {
      const sensorStore = {
        getActivitySummaries: vi.fn().mockResolvedValue([]),
        getStream: vi.fn().mockResolvedValue([
          {
            recorded_at: "2024-01-01T10:00:00Z",
            heart_rate: null,
            power: null,
            speed: null,
            cadence: null,
            altitude: null,
            lat: null,
            lng: null,
          },
        ]),
        getHeartRateZoneSeconds: vi.fn(),
        getPowerZoneSeconds: vi.fn(),
      };
      const caller = createCaller({
        db: {
          execute: vi
            .fn()
            .mockResolvedValueOnce([
              {
                requested_id: "00000000-0000-0000-0000-000000000001",
                resolved_group_id: "00000000-0000-0000-0000-000000000001",
                resolution_kind: "group",
              },
            ])
            .mockResolvedValueOnce([
              {
                id: "00000000-0000-0000-0000-000000000001",
                user_id: "user-1",
                started_at: "2024-01-01T10:00:00Z",
                ended_at: "2024-01-01T11:00:00Z",
                member_activity_ids: ["00000000-0000-0000-0000-000000000001"],
              },
            ]),
        },
        sensorStore,
        userId: "user-1",
        timezone: "UTC",
      });
      const result = await caller.stream({
        id: "00000000-0000-0000-0000-000000000001",
      });

      expect(result[0]?.heartRate).toBeNull();
      expect(result[0]?.power).toBeNull();
    });

    it.each([
      ["missing", "00000000-0000-4000-8000-000000000091"],
      ["owned by another user", "00000000-0000-4000-8000-000000000092"],
    ])("returns the same NOT_FOUND error for an activity that is %s", async (_case, id) => {
      const caller = createCaller({
        db: { execute: vi.fn().mockResolvedValue([]) },
        sensorStore: makeSensorStoreStub(),
        userId: "user-1",
        timezone: "UTC",
      });

      await expect(caller.stream({ id })).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "Activity not found",
      });
    });
  });

  describe("route", () => {
    it("requires the activity analytics store", async () => {
      const caller = createCaller({
        db: { execute: vi.fn() },
        userId: "user-1",
        timezone: "UTC",
      });

      await expect(
        caller.route({ id: "00000000-0000-0000-0000-000000000001" }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message:
          "ClickHouse activity analytics store is required for activity routes. Set CLICKHOUSE_URL and retry.",
      });
    });

    it("does not expose a route for an activity outside the user's visible activities", async () => {
      const query = vi.fn();
      const caller = createCaller({
        db: { execute: vi.fn().mockResolvedValue([]) },
        sensorStore: makeSensorStoreStub({ query }),
        userId: "user-1",
        timezone: "UTC",
      });

      await expect(
        caller.route({ id: "00000000-0000-0000-0000-000000000001" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Activity not found" });
      expect(query).not.toHaveBeenCalled();
    });

    it("keeps partial GPS coordinates out of an activity route response", async () => {
      const activityId = "00000000-0000-0000-0000-000000000001";
      const sensorStore = makeSensorStoreStub({
        query: vi.fn().mockResolvedValue([{ is_processing: 1, gps_count: 1 }]),
      });
      const caller = createCaller({
        db: {
          execute: vi
            .fn()
            .mockResolvedValueOnce([
              {
                requested_id: activityId,
                resolved_group_id: activityId,
                resolution_kind: "group",
              },
            ])
            .mockResolvedValueOnce([
              {
                id: activityId,
                user_id: "user-1",
                started_at: "2026-07-01T12:00:00Z",
                ended_at: "2026-07-01T13:00:00Z",
                member_activity_ids: [activityId],
              },
            ]),
        },
        sensorStore,
        userId: "user-1",
        timezone: "UTC",
      });

      await expect(caller.route({ id: activityId })).resolves.toEqual({ status: "processing" });
    });
  });

  describe("delete", () => {
    beforeEach(() => {
      mockEnqueueActivityDeleteAnalyticsRefresh.mockClear();
      vi.mocked(queryCache.invalidateByPrefix).mockClear();
    });

    it("calls DELETE with correct activity id and user_id", async () => {
      const execute = vi
        .fn()
        .mockResolvedValueOnce([{ member_activity_id: "00000000-0000-0000-0000-000000000001" }])
        .mockResolvedValueOnce([]);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });
      const result = await caller.delete({
        id: "00000000-0000-0000-0000-000000000001",
      });
      expect(result).toEqual({ success: true });
      expect(execute).toHaveBeenCalledTimes(4);
    });

    it("invalidates activity, calendar, and climbing map caches after delete", async () => {
      const execute = vi
        .fn()
        .mockResolvedValueOnce([{ member_activity_id: "00000000-0000-0000-0000-000000000001" }])
        .mockResolvedValueOnce([]);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      await caller.delete({
        id: "00000000-0000-0000-0000-000000000001",
      });

      expect(queryCache.invalidateByPrefix).toHaveBeenCalledWith("user-1:activity.");
      expect(queryCache.invalidateByPrefix).toHaveBeenCalledWith("user-1:calendar.");
      expect(queryCache.invalidateByPrefix).toHaveBeenCalledWith("user-1:climbing.locationMap:");
    });

    it("enqueues an activity analytics refresh after delete", async () => {
      const execute = vi
        .fn()
        .mockResolvedValueOnce([
          { member_activity_id: "00000000-0000-0000-0000-000000000001" },
          { member_activity_id: "00000000-0000-0000-0000-000000000002" },
        ])
        .mockResolvedValueOnce([]);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      await caller.delete({
        id: "00000000-0000-0000-0000-000000000001",
      });

      expect(mockEnqueueActivityDeleteAnalyticsRefresh).toHaveBeenCalledWith("user-1", [
        "00000000-0000-0000-0000-000000000001",
        "00000000-0000-0000-0000-000000000002",
      ]);
    });

    it("reports analytics enqueue failures to Sentry without failing delete", async () => {
      const Sentry = await import("@sentry/node");
      vi.mocked(Sentry.captureException).mockClear();
      const enqueueError = new Error("redis unavailable");
      mockEnqueueActivityDeleteAnalyticsRefresh.mockRejectedValueOnce(enqueueError);
      const execute = vi
        .fn()
        .mockResolvedValueOnce([{ member_activity_id: "00000000-0000-0000-0000-000000000001" }])
        .mockResolvedValueOnce([]);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      await expect(
        caller.delete({
          id: "00000000-0000-0000-0000-000000000001",
        }),
      ).resolves.toEqual({ success: true });

      expect(Sentry.captureException).toHaveBeenCalledWith(enqueueError, {
        tags: { phase: "activity-delete-analytics-enqueue" },
        extra: { userId: "user-1", activityCount: 1 },
      });
    });

    it("throws PRECONDITION_FAILED when activity views are missing", async () => {
      const execute = vi.fn().mockRejectedValue(
        Object.assign(new Error('relation "fitness.v_activity" does not exist'), {
          code: "42P01",
        }),
      );
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      await expect(
        caller.delete({
          id: "00000000-0000-0000-0000-000000000001",
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message:
          "Activity data is unavailable because the activity view is missing. Run migrations and retry.",
      });
    });

    it("bulkDelete returns the deduplicated selected count", async () => {
      const execute = vi
        .fn()
        .mockResolvedValueOnce([
          { member_activity_id: "00000000-0000-0000-0000-000000000001" },
          { member_activity_id: "00000000-0000-0000-0000-000000000002" },
        ])
        .mockResolvedValueOnce([]);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      const result = await caller.bulkDelete({
        ids: [
          "00000000-0000-0000-0000-000000000001",
          "00000000-0000-0000-0000-000000000001",
          "00000000-0000-0000-0000-000000000002",
        ],
      });

      expect(result).toEqual({ success: true, deletedCount: 2 });
      expect(execute).toHaveBeenCalledTimes(4);
      expect(mockEnqueueActivityDeleteAnalyticsRefresh).toHaveBeenCalledWith("user-1", [
        "00000000-0000-0000-0000-000000000001",
        "00000000-0000-0000-0000-000000000002",
      ]);
    });

    it("merge schedules refreshes for source members and group IDs and invalidates activity caches", async () => {
      const { logger } = await import("../logger.ts");
      vi.mocked(logger.info).mockClear();
      mockEnqueueActivityRecomputeAnalyticsRefresh.mockClear();
      mockWithUserWriteFence.mockImplementationOnce(
        async (
          db: unknown,
          _userId: string,
          operation: (transaction: unknown) => Promise<unknown>,
          onTransactionStart?: () => void,
        ) => {
          vi.advanceTimersByTime(15);
          onTransactionStart?.();
          vi.advanceTimersByTime(25);
          const result = await operation(db);
          vi.advanceTimersByTime(35);
          return result;
        },
      );
      mockEnqueueActivityRecomputeAnalyticsRefresh.mockImplementationOnce(async () => {
        vi.advanceTimersByTime(150);
        return "merge-job-1";
      });
      vi.mocked(queryCache.invalidateByPrefix).mockClear();
      const groupIds = [
        "00000000-0000-0000-0000-000000000001",
        "00000000-0000-0000-0000-000000000002",
      ];
      const delayedResult =
        <T>(milliseconds: number, rows: T[]) =>
        async () => {
          vi.advanceTimersByTime(milliseconds);
          return rows;
        };
      const execute = vi
        .fn()
        .mockImplementationOnce(delayedResult(5, []))
        .mockImplementationOnce(
          delayedResult(
            7,
            groupIds.map((id) => ({
              id,
              canonical_type: "cycling",
              started_at: "2026-09-20T08:00:00Z",
            })),
          ),
        )
        .mockImplementationOnce(
          delayedResult(
            11,
            groupIds.map(() => ({
              confirmed_recording_activity_id: null,
              manual_merge_canonical_type: null,
            })),
          ),
        )
        .mockImplementationOnce(delayedResult(13, [{ id: "member-a" }, { id: "member-b" }]))
        .mockImplementationOnce(delayedResult(17, []))
        .mockImplementationOnce(delayedResult(19, []))
        .mockImplementationOnce(delayedResult(23, []))
        .mockImplementationOnce(delayedResult(29, []))
        .mockResolvedValue([]);
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        vi.advanceTimersByTime(100);
        await expect(caller.merge({ ids: groupIds })).resolves.toEqual({
          success: true,
          groupId: groupIds[0],
          analyticsJobId: "merge-job-1",
        });

        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }

      expect(mockEnqueueActivityRecomputeAnalyticsRefresh).toHaveBeenCalledWith("user-1", [
        "member-a",
        "member-b",
        ...groupIds,
      ]);
      expect(queryCache.invalidateByPrefix).toHaveBeenCalledWith("user-1:activity.");
      expect(queryCache.invalidateByPrefix).toHaveBeenCalledWith("user-1:calendar.");
      expect(
        vi.mocked(queryCache.invalidateByPrefix).mock.invocationCallOrder[0] ??
          Number.POSITIVE_INFINITY,
      ).toBeLessThan(
        mockEnqueueActivityRecomputeAnalyticsRefresh.mock.invocationCallOrder[0] ??
          Number.NEGATIVE_INFINITY,
      );
      expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
        [
          "activity.merge.timing",
          {
            transactionEntryMs: 15,
            fenceMs: 25,
            groupLockMs: 5,
            visibleSelectionMs: 7,
            decisionMs: 11,
            membersMs: 13,
            writesMs: 36,
            aliasesMs: 52,
            completionMs: 35,
            transactionMs: 199,
            refreshSchedulingMs: 150,
          },
        ],
      ]);
    });

    it("returns success with null analyticsJobId when post-merge analytics enqueue fails after caches are invalidated", async () => {
      const Sentry = await import("@sentry/node");
      vi.mocked(Sentry.captureException).mockClear();
      mockEnqueueActivityRecomputeAnalyticsRefresh.mockClear();
      vi.mocked(queryCache.invalidateByPrefix).mockClear();
      const enqueueError = new Error("redis unavailable");
      mockEnqueueActivityRecomputeAnalyticsRefresh.mockRejectedValueOnce(enqueueError);
      const groupIds = [
        "00000000-0000-0000-0000-000000000001",
        "00000000-0000-0000-0000-000000000002",
      ];
      const execute = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(
          groupIds.map((id) => ({
            id,
            canonical_type: "cycling",
            started_at: "2026-09-20T08:00:00Z",
          })),
        )
        .mockResolvedValueOnce(
          groupIds.map(() => ({
            confirmed_recording_activity_id: null,
            manual_merge_canonical_type: null,
          })),
        )
        .mockResolvedValueOnce([{ id: "member-a" }, { id: "member-b" }])
        .mockResolvedValue([]);
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });

      await expect(caller.merge({ ids: groupIds })).resolves.toEqual({
        success: true,
        groupId: groupIds[0],
        analyticsJobId: null,
      });

      expect(mockEnqueueActivityRecomputeAnalyticsRefresh).toHaveBeenCalledWith("user-1", [
        "member-a",
        "member-b",
        ...groupIds,
      ]);
      expect(queryCache.invalidateByPrefix).toHaveBeenCalledWith("user-1:activity.");
      expect(queryCache.invalidateByPrefix).toHaveBeenCalledWith("user-1:calendar.");
      expect(
        vi.mocked(queryCache.invalidateByPrefix).mock.invocationCallOrder[0] ??
          Number.POSITIVE_INFINITY,
      ).toBeLessThan(
        mockEnqueueActivityRecomputeAnalyticsRefresh.mock.invocationCallOrder[0] ??
          Number.NEGATIVE_INFINITY,
      );
      expect(Sentry.captureException).toHaveBeenCalledWith(enqueueError, {
        tags: { phase: "activity-merge-analytics-enqueue" },
        extra: { userId: "user-1", activityCount: 4 },
      });
    });

    it("returns the committed merge with null analyticsJobId when cache invalidation does not settle within five seconds", async () => {
      const { logger } = await import("../logger.ts");
      const Sentry = await import("@sentry/node");
      vi.mocked(logger.info).mockClear();
      vi.mocked(Sentry.captureException).mockClear();
      mockEnqueueActivityRecomputeAnalyticsRefresh.mockClear();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        let releaseInvalidation!: () => void;
        vi.mocked(queryCache.invalidateByPrefix).mockClear();
        vi.mocked(queryCache.invalidateByPrefix).mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              releaseInvalidation = () => resolve();
            }),
        );
        const groupIds = [
          "00000000-0000-0000-0000-000000000001",
          "00000000-0000-0000-0000-000000000002",
        ];
        const execute = vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce(
            groupIds.map((id) => ({
              id,
              canonical_type: "cycling",
              started_at: "2026-09-20T08:00:00Z",
            })),
          )
          .mockResolvedValueOnce(
            groupIds.map(() => ({
              confirmed_recording_activity_id: null,
              manual_merge_canonical_type: null,
            })),
          )
          .mockResolvedValueOnce([{ id: "member-a" }, { id: "member-b" }])
          .mockResolvedValue([]);
        const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });
        let mergeResult:
          | { analyticsJobId: string | null; groupId: string; success: true }
          | undefined;
        void caller.merge({ ids: groupIds }).then((result) => {
          mergeResult = result;
        });

        await vi.advanceTimersByTimeAsync(5_000);

        expect(mergeResult).toEqual({
          success: true,
          groupId: groupIds[0],
          analyticsJobId: null,
        });
        expect(mockEnqueueActivityRecomputeAnalyticsRefresh).not.toHaveBeenCalled();
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(Sentry.captureException).toHaveBeenCalledWith(
          expect.objectContaining({
            message: "Activity merge analytics refresh scheduling timed out after 5000ms",
          }),
          {
            tags: { phase: "activity-merge-analytics-enqueue" },
            extra: { userId: "user-1", activityCount: 4 },
          },
        );
        expect(vi.mocked(logger.info).mock.calls).toStrictEqual([
          [
            "activity.merge.timing",
            {
              transactionEntryMs: 0,
              fenceMs: 0,
              groupLockMs: 0,
              visibleSelectionMs: 0,
              decisionMs: 0,
              membersMs: 0,
              writesMs: 0,
              aliasesMs: 0,
              completionMs: 0,
              transactionMs: 0,
              refreshSchedulingMs: 5000,
            },
          ],
        ]);

        releaseInvalidation();
        await vi.advanceTimersByTimeAsync(0);

        expect(mockEnqueueActivityRecomputeAnalyticsRefresh).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("returns the committed merge with null analyticsJobId when analytics enqueue does not settle within five seconds", async () => {
      const Sentry = await import("@sentry/node");
      vi.mocked(Sentry.captureException).mockClear();
      mockEnqueueActivityRecomputeAnalyticsRefresh.mockClear();
      mockEnqueueActivityRecomputeAnalyticsRefresh.mockImplementationOnce(
        () => new Promise<string>(() => {}),
      );
      vi.mocked(queryCache.invalidateByPrefix).mockClear();
      vi.useFakeTimers();
      try {
        const groupIds = [
          "00000000-0000-0000-0000-000000000001",
          "00000000-0000-0000-0000-000000000002",
        ];
        const execute = vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce(
            groupIds.map((id) => ({
              id,
              canonical_type: "cycling",
              started_at: "2026-09-20T08:00:00Z",
            })),
          )
          .mockResolvedValueOnce(
            groupIds.map(() => ({
              confirmed_recording_activity_id: null,
              manual_merge_canonical_type: null,
            })),
          )
          .mockResolvedValueOnce([{ id: "member-a" }, { id: "member-b" }])
          .mockResolvedValue([]);
        const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });
        let mergeResult:
          | { analyticsJobId: string | null; groupId: string; success: true }
          | undefined;
        void caller.merge({ ids: groupIds }).then((result) => {
          mergeResult = result;
        });

        await vi.advanceTimersByTimeAsync(5_000);

        expect(mergeResult).toEqual({
          success: true,
          groupId: groupIds[0],
          analyticsJobId: null,
        });
        expect(queryCache.invalidateByPrefix).toHaveBeenCalledWith("user-1:activity.");
        expect(mockEnqueueActivityRecomputeAnalyticsRefresh).toHaveBeenCalledWith("user-1", [
          "member-a",
          "member-b",
          ...groupIds,
        ]);
        expect(
          vi.mocked(queryCache.invalidateByPrefix).mock.invocationCallOrder[0] ??
            Number.POSITIVE_INFINITY,
        ).toBeLessThan(
          mockEnqueueActivityRecomputeAnalyticsRefresh.mock.invocationCallOrder[0] ??
            Number.NEGATIVE_INFINITY,
        );
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(Sentry.captureException).toHaveBeenCalledWith(
          expect.objectContaining({
            message: "Activity merge analytics refresh scheduling timed out after 5000ms",
          }),
          {
            tags: { phase: "activity-merge-analytics-enqueue" },
            extra: { userId: "user-1", activityCount: 4 },
          },
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("merge rejects when the analytics job ID violates the output contract", async () => {
      mockEnqueueActivityRecomputeAnalyticsRefresh.mockClear();
      mockEnqueueActivityRecomputeAnalyticsRefresh.mockResolvedValueOnce(123);
      const groupIds = [
        "00000000-0000-0000-0000-000000000001",
        "00000000-0000-0000-0000-000000000002",
      ];
      const execute = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(
          groupIds.map((id) => ({
            id,
            canonical_type: "cycling",
            started_at: "2026-09-20T08:00:00Z",
          })),
        )
        .mockResolvedValueOnce(
          groupIds.map(() => ({
            confirmed_recording_activity_id: null,
            manual_merge_canonical_type: null,
          })),
        )
        .mockResolvedValueOnce([{ id: "member-a" }, { id: "member-b" }])
        .mockResolvedValue([]);
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });

      await expect(caller.merge({ ids: groupIds })).rejects.toMatchObject({
        code: "INTERNAL_SERVER_ERROR",
      });
    });

    it("merge rejects when the retained group ID violates the output contract", async () => {
      mockEnqueueActivityRecomputeAnalyticsRefresh.mockClear();
      mockEnqueueActivityRecomputeAnalyticsRefresh.mockResolvedValueOnce("merge-job-1");
      const groupIds = [
        "00000000-0000-0000-0000-000000000001",
        "00000000-0000-0000-0000-000000000002",
      ];
      const execute = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { id: "not-a-guid", canonical_type: "cycling", started_at: "2026-09-20T08:00:00Z" },
          { id: groupIds[1], canonical_type: "cycling", started_at: "2026-09-20T09:00:00Z" },
        ])
        .mockResolvedValueOnce(
          groupIds.map(() => ({
            confirmed_recording_activity_id: null,
            manual_merge_canonical_type: null,
          })),
        )
        .mockResolvedValueOnce([{ id: "member-a" }, { id: "member-b" }])
        .mockResolvedValue([]);
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });

      await expect(caller.merge({ ids: groupIds })).rejects.toMatchObject({
        code: "INTERNAL_SERVER_ERROR",
      });
    });

    it("merge rejects duplicate activity IDs before querying the database", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });
      const id = "00000000-0000-0000-0000-000000000001";

      await expect(caller.merge({ ids: [id, id] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(execute).not.toHaveBeenCalled();
    });

    it("merge rejects case-variant duplicate activity IDs before querying the database", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });
      const id = "00000000-0000-4000-8000-00000000000a";

      await expect(
        caller.merge({ ids: [id.toUpperCase(), id.toLowerCase()] }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(execute).not.toHaveBeenCalled();
    });

    it("merge accepts uppercase distinct activity IDs and queries with lowercase IDs", async () => {
      mockEnqueueActivityRecomputeAnalyticsRefresh.mockClear();
      mockEnqueueActivityRecomputeAnalyticsRefresh.mockResolvedValueOnce("merge-job-1");
      const groupIds = [
        "00000000-0000-4000-8000-00000000000a",
        "00000000-0000-4000-8000-00000000000b",
      ];
      const execute = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(
          groupIds.map((id) => ({
            id,
            canonical_type: "cycling",
            started_at: "2026-09-20T08:00:00Z",
          })),
        )
        .mockResolvedValueOnce(
          groupIds.map(() => ({
            confirmed_recording_activity_id: null,
            manual_merge_canonical_type: null,
          })),
        )
        .mockResolvedValueOnce([{ id: "member-a" }, { id: "member-b" }])
        .mockResolvedValue([]);
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });

      await expect(
        caller.merge({ ids: groupIds.map((id) => id.toUpperCase()) }),
      ).resolves.toMatchObject({ success: true, groupId: groupIds[0] });

      const compiledParams = execute.mock.calls.flatMap(
        ([query]) => new PgDialect().sqlToQuery(query).params,
      );
      expect(compiledParams).toContain(groupIds[0]);
      expect(compiledParams).toContain(groupIds[1]);
      expect(compiledParams).not.toContain(groupIds[0]?.toUpperCase());
      expect(compiledParams).not.toContain(groupIds[1]?.toUpperCase());
    });

    it("merge reports an actionable error when the activity view is missing", async () => {
      const execute = vi.fn().mockRejectedValue(
        Object.assign(new Error('relation "fitness.v_activity" does not exist'), {
          code: "42P01",
        }),
      );
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });

      await expect(
        caller.merge({
          ids: ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"],
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message:
          "Activity data is unavailable because the activity view is missing. Run migrations and retry.",
      });
    });

    it("invalidates activity, calendar, and climbing map caches after bulkDelete", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      await caller.bulkDelete({
        ids: ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"],
      });

      expect(queryCache.invalidateByPrefix).toHaveBeenCalledWith("user-1:activity.");
      expect(queryCache.invalidateByPrefix).toHaveBeenCalledWith("user-1:calendar.");
      expect(queryCache.invalidateByPrefix).toHaveBeenCalledWith("user-1:climbing.locationMap:");
    });

    it("reports analytics enqueue failures to Sentry without failing bulkDelete", async () => {
      const Sentry = await import("@sentry/node");
      vi.mocked(Sentry.captureException).mockClear();
      const enqueueError = new Error("queue unavailable");
      mockEnqueueActivityDeleteAnalyticsRefresh.mockRejectedValueOnce(enqueueError);
      const execute = vi
        .fn()
        .mockResolvedValueOnce([
          { member_activity_id: "00000000-0000-0000-0000-000000000001" },
          { member_activity_id: "00000000-0000-0000-0000-000000000002" },
        ])
        .mockResolvedValueOnce([]);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      await expect(
        caller.bulkDelete({
          ids: ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"],
        }),
      ).resolves.toEqual({ success: true, deletedCount: 2 });

      expect(Sentry.captureException).toHaveBeenCalledWith(enqueueError, {
        tags: { phase: "activity-delete-analytics-enqueue" },
        extra: { userId: "user-1", activityCount: 2 },
      });
    });

    it("bulkDelete rejects oversized selections before querying the database", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      await expect(
        caller.bulkDelete({
          ids: Array.from(
            { length: 501 },
            (_, index) => `00000000-0000-0000-0000-${String(index + 1).padStart(12, "0")}`,
          ),
        }),
      ).rejects.toThrow();
      expect(execute).not.toHaveBeenCalled();
    });

    it("bulkDelete throws PRECONDITION_FAILED when activity views are missing", async () => {
      const execute = vi.fn().mockRejectedValue(
        Object.assign(new Error('relation "fitness.v_activity" does not exist'), {
          code: "42P01",
        }),
      );
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      await expect(
        caller.bulkDelete({
          ids: ["00000000-0000-0000-0000-000000000001"],
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message:
          "Activity data is unavailable because the activity view is missing. Run migrations and retry.",
      });
    });
  });

  describe("mergePreview", () => {
    const firstId = "00000000-0000-4000-8000-000000000001";
    const secondId = "00000000-0000-4000-8000-000000000002";
    const originalActivityId = "00000000-0000-4000-8000-000000000003";

    it("returns the scoped preview for an exact two-ID selection", async () => {
      const execute = vi.fn().mockResolvedValueOnce([
        {
          original_group_id: firstId,
          original_activity_id: originalActivityId,
          source_name: "recorder",
          activity_type: "yoga",
          covers_selection: true,
        },
      ]);
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });

      await expect(caller.mergePreview({ ids: [firstId, secondId] })).resolves.toEqual({
        originalGroupId: firstId,
        originalActivityId,
        sourceName: "recorder",
        activityType: "yoga",
      });

      expect(execute).toHaveBeenCalledTimes(1);
      const compiled = new PgDialect().sqlToQuery(execute.mock.calls[0]?.[0]);
      expect(compiled.sql).toContain("fitness.v_activity_group");
      expect(compiled.params).toEqual(expect.arrayContaining([firstId, secondId, "user-1"]));
    });

    it("returns null when no preview pair matches", async () => {
      const execute = vi.fn().mockResolvedValueOnce([]);
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });

      await expect(caller.mergePreview({ ids: [firstId, secondId] })).resolves.toBeNull();
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("rejects duplicate activity IDs before querying the database", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });

      await expect(caller.mergePreview({ ids: [firstId, firstId] })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(execute).not.toHaveBeenCalled();
    });

    it("rejects case-variant duplicate activity IDs before querying the database", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });
      const id = "00000000-0000-4000-8000-00000000000a";

      await expect(
        caller.mergePreview({ ids: [id.toUpperCase(), id.toLowerCase()] }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(execute).not.toHaveBeenCalled();
    });

    it("maps a missing activity view to PRECONDITION_FAILED", async () => {
      const execute = vi.fn().mockRejectedValue(
        Object.assign(new Error('relation "fitness.v_activity_group" does not exist'), {
          code: "42P01",
        }),
      );
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });

      await expect(caller.mergePreview({ ids: [firstId, secondId] })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message:
          "Activity data is unavailable because the activity view is missing. Run migrations and retry.",
      });
    });

    it("maps a Drizzle-wrapped missing activity view to PRECONDITION_FAILED", async () => {
      const wrapped = new DrizzleQueryError(
        "SELECT ... FROM fitness.v_activity_group",
        [firstId, secondId],
        Object.assign(new Error('relation "fitness.v_activity_group" does not exist'), {
          code: "42P01",
        }),
      );
      const execute = vi.fn().mockRejectedValue(wrapped);
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });

      await expect(caller.mergePreview({ ids: [firstId, secondId] })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message:
          "Activity data is unavailable because the activity view is missing. Run migrations and retry.",
      });
    });

    it("propagates unexpected errors unchanged", async () => {
      const execute = vi.fn().mockRejectedValue(new Error("connection refused"));
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });

      await expect(caller.mergePreview({ ids: [firstId, secondId] })).rejects.toThrow(
        "connection refused",
      );
    });

    it("propagates Drizzle-wrapped unexpected errors unchanged", async () => {
      const wrapped = new DrizzleQueryError(
        "SELECT ... FROM fitness.v_activity_group",
        [firstId, secondId],
        Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }),
      );
      const execute = vi.fn().mockRejectedValue(wrapped);
      const caller = createCaller({ db: { execute }, userId: "user-1", timezone: "UTC" });

      const caught: unknown = await caller
        .mergePreview({ ids: [firstId, secondId] })
        .catch((error: unknown) => error);
      expect(caught).toBeInstanceOf(TRPCError);
      expect(caught).toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
      if (!(caught instanceof TRPCError)) throw new Error("expected a TRPCError");
      expect(caught.cause).toBe(wrapped);
    });
  });

  describe("recompute", () => {
    beforeEach(() => {
      mockEnqueueActivityRecomputeAnalyticsRefresh.mockClear();
    });

    it("enqueues recompute for all grouped member activities and invalidates caches", async () => {
      const execute = vi
        .fn()
        .mockResolvedValueOnce([
          {
            requested_id: "00000000-0000-0000-0000-000000000001",
            resolved_group_id: "00000000-0000-0000-0000-000000000001",
            resolution_kind: "group",
          },
        ])
        .mockResolvedValueOnce([
          {
            id: "00000000-0000-0000-0000-000000000001",
            user_id: "user-1",
            started_at: "2026-04-01T10:00:00Z",
            ended_at: "2026-04-01T11:00:00Z",
            member_activity_ids: [
              "00000000-0000-0000-0000-000000000001",
              "00000000-0000-0000-0000-000000000002",
            ],
          },
        ]);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      mockEnqueueActivityRecomputeAnalyticsRefresh.mockResolvedValueOnce("recompute-job-1");

      await expect(
        caller.recompute({ id: "00000000-0000-0000-0000-000000000001" }),
      ).resolves.toEqual({ success: true, analyticsJobId: "recompute-job-1" });

      expect(mockEnqueueActivityRecomputeAnalyticsRefresh).toHaveBeenCalledWith("user-1", [
        "00000000-0000-0000-0000-000000000001",
        "00000000-0000-0000-0000-000000000002",
      ]);
      expect(queryCache.invalidateByPrefix).toHaveBeenCalledWith("user-1:activity.");
      expect(queryCache.invalidateByPrefix).toHaveBeenCalledWith("user-1:calendar.");
    });

    it("throws NOT_FOUND when recomputing a missing activity", async () => {
      const caller = makeCaller([]);

      await expect(
        caller.recompute({ id: "00000000-0000-0000-0000-000000000001" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Activity not found" });
    });

    it("throws PRECONDITION_FAILED when activity views are missing", async () => {
      const execute = vi.fn().mockRejectedValue(
        Object.assign(new Error('relation "fitness.v_activity" does not exist'), {
          code: "42P01",
        }),
      );
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      await expect(
        caller.recompute({ id: "00000000-0000-0000-0000-000000000001" }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message:
          "Activity data is unavailable because the activity view is missing. Run migrations and retry.",
      });
    });
  });

  describe("restoreProviderAbsent", () => {
    it("returns the analytics job handle for completion tracking", async () => {
      mockEnqueueActivityRestoreAnalyticsRefresh.mockResolvedValueOnce("restore-job-1");
      const caller = makeCaller([{ id: "00000000-0000-0000-0000-000000000001" }]);
      await expect(
        caller.restoreProviderAbsent({ ids: ["00000000-0000-0000-0000-000000000001"] }),
      ).resolves.toMatchObject({ analyticsJobId: "restore-job-1" });
    });

    it("restores hidden activities and returns the restored count", async () => {
      const execute = vi
        .fn()
        .mockResolvedValue([
          { id: "00000000-0000-0000-0000-000000000001" },
          { id: "00000000-0000-0000-0000-000000000002" },
        ]);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      await expect(
        caller.restoreProviderAbsent({
          ids: ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"],
        }),
      ).resolves.toMatchObject({ success: true, restoredCount: 2 });
    });

    it("invalidates activity and calendar caches after restore", async () => {
      const execute = vi.fn().mockResolvedValue([{ id: "00000000-0000-0000-0000-000000000001" }]);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      await caller.restoreProviderAbsent({
        ids: ["00000000-0000-0000-0000-000000000001"],
      });

      expect(queryCache.invalidateByPrefix).toHaveBeenCalledWith("user-1:activity.");
      expect(queryCache.invalidateByPrefix).toHaveBeenCalledWith("user-1:calendar.");
    });

    it("enqueues every restored member rather than the requested group alias", async () => {
      const execute = vi
        .fn()
        .mockResolvedValue([
          { id: "00000000-0000-0000-0000-000000000001" },
          { id: "00000000-0000-0000-0000-000000000002" },
        ]);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      await caller.restoreProviderAbsent({
        ids: ["00000000-0000-0000-0000-000000000099"],
      });

      expect(mockEnqueueActivityRestoreAnalyticsRefresh).toHaveBeenCalledWith("user-1", [
        "00000000-0000-0000-0000-000000000001",
        "00000000-0000-0000-0000-000000000002",
      ]);
    });

    it("reports restore analytics enqueue failures to Sentry without failing restore", async () => {
      const Sentry = await import("@sentry/node");
      vi.mocked(Sentry.captureException).mockClear();
      const enqueueError = new Error("redis unavailable");
      mockEnqueueActivityRestoreAnalyticsRefresh.mockRejectedValueOnce(enqueueError);
      const execute = vi.fn().mockResolvedValue([{ id: "00000000-0000-0000-0000-000000000001" }]);
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      await expect(
        caller.restoreProviderAbsent({
          ids: ["00000000-0000-0000-0000-000000000001"],
        }),
      ).resolves.toMatchObject({
        success: true,
        restoredCount: 1,
        analyticsJobId: null,
        analyticsError:
          "Activity restored, but refreshing charts could not start. Use Recompute to retry.",
      });

      expect(Sentry.captureException).toHaveBeenCalledWith(enqueueError, {
        tags: { phase: "activity-restore-analytics-enqueue" },
        extra: { userId: "user-1", activityCount: 1 },
      });
    });

    it("throws PRECONDITION_FAILED when activity views are missing", async () => {
      const execute = vi.fn().mockRejectedValue(
        Object.assign(new Error('relation "fitness.v_activity" does not exist'), {
          code: "42P01",
        }),
      );
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      await expect(
        caller.restoreProviderAbsent({
          ids: ["00000000-0000-0000-0000-000000000001"],
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message:
          "Activity data is unavailable because the activity view is missing. Run migrations and retry.",
      });
    });

    it("re-throws non-relation errors from restore", async () => {
      const execute = vi.fn().mockRejectedValue(new Error("connection refused"));
      const caller = createCaller({
        db: { execute },
        userId: "user-1",
        timezone: "UTC",
      });

      await expect(
        caller.restoreProviderAbsent({
          ids: ["00000000-0000-0000-0000-000000000001"],
        }),
      ).rejects.toThrow("connection refused");
    });
  });

  describe("restoreStatus", () => {
    it.each(["waiting", "active", "delayed", "completed", "failed"])(
      "reports %s restore state",
      async (state) => {
        mockGetRestoreJob.mockResolvedValueOnce({
          data: { userId: "user-1", type: "activity-restore-analytics-refresh" },
          getState: vi.fn().mockResolvedValue(state),
        });
        const result = await makeCaller().restoreStatus({ jobId: "restore-job-1" });
        expect(result.status).toBe(state === "completed" || state === "failed" ? state : "pending");
        if (state === "failed") expect(result.error).toContain("Recompute");
        expect(mockGetRestoreJob).toHaveBeenCalledWith("restore-job-1");
      },
    );

    it.each([
      undefined,
      { data: { userId: "other-user", type: "activity-restore-analytics-refresh" } },
      { data: { userId: "user-1", type: "activity-delete-analytics-refresh" } },
    ])("rejects missing, foreign, and unrelated jobs", async (job) => {
      mockGetRestoreJob.mockResolvedValueOnce(job);
      await expect(makeCaller().restoreStatus({ jobId: "restore-job-1" })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    });
  });

  describe("recomputeStatus", () => {
    it.each(["waiting", "active", "delayed", "completed", "failed"])(
      "reports %s recompute state",
      async (state) => {
        mockGetRestoreJob.mockResolvedValueOnce({
          data: { userId: "user-1", type: "activity-recompute-analytics-refresh" },
          getState: vi.fn().mockResolvedValue(state),
        });
        const result = await makeCaller().recomputeStatus({ jobId: "recompute-job-1" });
        expect(result).toEqual({
          status: state === "completed" || state === "failed" ? state : "pending",
          error:
            state === "failed"
              ? "Recomputing this activity failed. Use Recompute to try again."
              : null,
        });
        expect(mockGetRestoreJob).toHaveBeenCalledWith("recompute-job-1");
      },
    );

    it.each([
      undefined,
      {
        data: { userId: "other-user", type: "activity-recompute-analytics-refresh" },
        getState: vi.fn().mockResolvedValue("completed"),
      },
      {
        data: { userId: "user-1", type: "activity-restore-analytics-refresh" },
        getState: vi.fn().mockResolvedValue("completed"),
      },
      {
        data: { userId: "user-1", type: "activity-recompute-analytics-refresh" },
        getState: vi.fn().mockResolvedValue("unknown"),
      },
    ])("rejects missing, foreign, unrelated, and unknown jobs", async (job) => {
      mockGetRestoreJob.mockResolvedValueOnce(job);
      await expect(
        makeCaller().recomputeStatus({ jobId: "recompute-job-1" }),
      ).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "Recompute status is unavailable. Reload the activity to check its metrics.",
      });
    });
  });

  describe("strengthExercises", () => {
    it("hydrates non-representative Strong member requests from the resolved stable group", async () => {
      const getExercisesForActivitySpy = vi
        .spyOn(StrengthRepository.prototype, "getExercisesForActivity")
        .mockResolvedValue([
          new ExerciseWithSets(0, "Deadlift", "BARBELL", ["BACK"], "STRENGTH", [
            {
              durationSeconds: null,
              notes: null,
              reps: 5,
              rpe: 8,
              setIndex: 0,
              setType: "working",
              weightKg: 100,
            },
          ]),
        ]);
      const requestedStrongMemberId = "00000000-0000-0000-0000-000000000001";
      const stableGroupId = "00000000-0000-0000-0000-000000000002";

      const caller = makeResolvedCaller(
        [
          {
            ...makeActivityRow({
              id: stableGroupId,
              resolved_from: requestedStrongMemberId,
            }),
            member_activity_ids: [requestedStrongMemberId],
          },
        ],
        undefined,
        requestedStrongMemberId,
      );
      const result = await caller.strengthExercises({ id: requestedStrongMemberId });

      expect(result).toEqual([
        expect.objectContaining({
          exerciseName: "Deadlift",
          sets: [expect.objectContaining({ reps: 5, weightKg: 100 })],
        }),
      ]);
      expect(getExercisesForActivitySpy).toHaveBeenCalledWith(stableGroupId);
      getExercisesForActivitySpy.mockRestore();
    });
  });

  describe("access window gating", () => {
    it("list passes accessWindow to repository (limited window returns empty)", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const caller = createCaller({
        db: { execute },
        sensorStore: makeSensorStoreStub(),
        userId: "user-1",
        timezone: "UTC",
        accessWindow: {
          kind: "limited",
          paid: false,
          reason: "free_recent_week",
          startDate: "2026-04-10",
          endDateExclusive: "2026-04-17",
        },
      });
      const result = await caller.list({ days: 30 });
      expect(result).toEqual({ items: [], totalCount: 0 });
    });

    it("byId returns NOT_FOUND when activity is outside limited access window", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const caller = createCaller({
        db: { execute },
        sensorStore: makeSensorStoreStub(),
        userId: "user-1",
        timezone: "UTC",
        accessWindow: {
          kind: "limited",
          paid: false,
          reason: "free_recent_week",
          startDate: "2026-04-10",
          endDateExclusive: "2026-04-17",
        },
      });
      await expect(caller.byId({ id: "00000000-0000-0000-0000-000000000001" })).rejects.toThrow(
        TRPCError,
      );
    });

    it("stream returns NOT_FOUND when activity is outside limited access window", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const caller = createCaller({
        db: { execute },
        sensorStore: makeSensorStoreStub(),
        userId: "user-1",
        timezone: "UTC",
        accessWindow: {
          kind: "limited",
          paid: false,
          reason: "free_recent_week",
          startDate: "2026-04-10",
          endDateExclusive: "2026-04-17",
        },
      });
      await expect(
        caller.stream({ id: "00000000-0000-0000-0000-000000000001" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Activity not found" });
    });
  });

  describe("hrZones", () => {
    it("throws PRECONDITION_FAILED when analytics store is not configured", async () => {
      const caller = makeCallerWithoutSensorStore();

      await expect(caller.hrZones({ id: "00000000-0000-0000-0000-000000000001" })).rejects.toThrow(
        "ClickHouse activity analytics store is required for heart-rate zones",
      );
    });

    it("returns zone 0 plus 5 training zones with labels", async () => {
      const sensorStore = {
        query: vi.fn().mockResolvedValue([{ date: "2024-01-01", resting_hr: 55 }]),
        getActivitySummaries: vi.fn().mockResolvedValue([]),
        getStream: vi.fn(),
        getHeartRateZoneSeconds: vi.fn().mockResolvedValue([
          { zone: 0, seconds: 300 },
          { zone: 1, seconds: 600 },
          { zone: 2, seconds: 1200 },
          { zone: 3, seconds: 900 },
          { zone: 4, seconds: 300 },
          { zone: 5, seconds: 60 },
        ]),
        getPowerZoneSeconds: vi.fn(),
      };
      const caller = createCaller({
        db: {
          execute: vi
            .fn()
            .mockResolvedValueOnce([
              {
                requested_id: "00000000-0000-0000-0000-000000000001",
                resolved_group_id: "00000000-0000-0000-0000-000000000001",
                resolution_kind: "group",
              },
            ])
            .mockResolvedValueOnce([
              {
                id: "00000000-0000-0000-0000-000000000001",
                user_id: "user-1",
                started_at: "2024-01-01T10:00:00Z",
                ended_at: "2024-01-01T11:00:00Z",
                member_activity_ids: ["00000000-0000-0000-0000-000000000001"],
              },
            ]),
        },
        sensorStore,
        userId: "user-1",
        timezone: "UTC",
      });
      const result = await caller.hrZones({
        id: "00000000-0000-0000-0000-000000000001",
      });

      expect(result).toHaveLength(6);
      expect(result[0]).toEqual({
        zone: 0,
        label: "Below Zone 1",
        minPct: 0,
        maxPct: 50,
        seconds: 300,
        percent: 8.9,
      });
      expect(result[1]).toEqual({
        zone: 1,
        label: "Recovery",
        minPct: 50,
        maxPct: 60,
        seconds: 600,
        percent: 17.9,
      });
      expect(result[5]).toMatchObject({ zone: 5, label: "VO2max" });
      expect(sensorStore.getHeartRateZoneSeconds).toHaveBeenCalledWith({
        activityId: "00000000-0000-0000-0000-000000000001",
        userId: "user-1",
        startedAt: "2024-01-01T10:00:00Z",
        endedAt: "2024-01-01T11:00:00Z",
        memberActivityIds: ["00000000-0000-0000-0000-000000000001"],
      });
    });

    it("defaults missing zones to 0 seconds", async () => {
      const sensorStore = {
        query: vi.fn().mockResolvedValue([{ date: "2024-01-01", resting_hr: 55 }]),
        getActivitySummaries: vi.fn().mockResolvedValue([]),
        getStream: vi.fn(),
        getHeartRateZoneSeconds: vi.fn().mockResolvedValue([{ zone: 2, seconds: 500 }]),
        getPowerZoneSeconds: vi.fn(),
      };
      const caller = createCaller({
        db: {
          execute: vi
            .fn()
            .mockResolvedValueOnce([
              {
                requested_id: "00000000-0000-0000-0000-000000000001",
                resolved_group_id: "00000000-0000-0000-0000-000000000001",
                resolution_kind: "group",
              },
            ])
            .mockResolvedValueOnce([
              {
                id: "00000000-0000-0000-0000-000000000001",
                user_id: "user-1",
                started_at: "2024-01-01T10:00:00Z",
                ended_at: "2024-01-01T11:00:00Z",
                member_activity_ids: ["00000000-0000-0000-0000-000000000001"],
              },
            ]),
        },
        sensorStore,
        userId: "user-1",
        timezone: "UTC",
      });
      const result = await caller.hrZones({
        id: "00000000-0000-0000-0000-000000000001",
      });

      expect(result[0]?.seconds).toBe(0);
      expect(result[1]?.seconds).toBe(0);
      expect(result[2]?.seconds).toBe(500);
      expect(result[3]?.seconds).toBe(0);
      expect(sensorStore.getHeartRateZoneSeconds).toHaveBeenCalledWith({
        activityId: "00000000-0000-0000-0000-000000000001",
        userId: "user-1",
        startedAt: "2024-01-01T10:00:00Z",
        endedAt: "2024-01-01T11:00:00Z",
        memberActivityIds: ["00000000-0000-0000-0000-000000000001"],
      });
    });
  });

  describe("powerZones", () => {
    it("measures all real power-zone phases through the caller", async () => {
      onTestFinished(() => {
        vi.restoreAllMocks();
      });
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const activity = makeActivityRow({
        canonical_type: "cycling",
        avg_power: 210,
        max_power: 360,
      });
      vi.spyOn(ActivityRepository.prototype, "findById").mockImplementation(async () => {
        now += 11;
        return activity;
      });
      vi.spyOn(ActivityRepository.prototype, "findSensorWindow").mockImplementation(async () => {
        now += 40;
        return {
          activityId: activity.id,
          userId: "user-1",
          startedAt: activity.started_at,
          endedAt: activity.ended_at,
          memberActivityIds: [activity.id],
          providerType: null,
        };
      });
      const metricsRow = {
        requested_id: activity.id,
        activity_id: activity.id,
        started_at: activity.started_at,
        ended_at: activity.ended_at,
        activity_date: activity.displayed_date,
        canonical_type: "cycling",
        ftp: 265,
        threshold_effective_from: "2025-12-01",
        threshold_source_record_id: "00000000-0000-4000-8000-000000000002",
      };
      const execute = vi.fn(async () => {
        now += 20;
        return [metricsRow];
      });
      const sensorStore = makeSensorStoreStub({
        query: vi.fn(async () => {
          now += 30;
          return [{ activity_id: activity.id, normalized_power: 240, power_sample_count: 60 }];
        }),
        getPowerZoneSeconds: vi.fn().mockImplementation(async () => {
          now += 50;
          return [];
        }),
      });
      const caller = createCaller({
        db: { execute, transaction: vi.fn() },
        sensorStore,
        userId: "user-1",
        timezone: "UTC",
      });
      const state: ProcedureTiming = {
        path: "activity.powerZones",
        startedAt: Date.now(),
        isQuery: true,
      };

      await activeProcedure.run(state, () => caller.powerZones({ id: activity.id }));

      expect(state.activityPowerZones).toEqual({
        activityLookupMs: 11,
        thresholdActivityMs: 20,
        normalizedPowerMs: 30,
        activityWindowMs: 40,
        zoneReadMs: 50,
      });
      expect(execute).toHaveBeenCalledOnce();
      expect(sensorStore.query).toHaveBeenCalledOnce();
      expect(sensorStore.getPowerZoneSeconds).toHaveBeenCalledOnce();

      vi.mocked(sensorStore.getPowerZoneSeconds).mockImplementationOnce(async () => {
        now += 17;
        throw new Error("synthetic zone read failure");
      });
      const failedState: ProcedureTiming = { ...state, activityPowerZones: undefined };
      await expect(
        activeProcedure.run(failedState, () => caller.powerZones({ id: activity.id })),
      ).rejects.toThrow("synthetic zone read failure");
      expect(failedState.activityPowerZones).toMatchObject({
        activityLookupMs: 11,
        thresholdActivityMs: 20,
        normalizedPowerMs: 30,
        activityWindowMs: 40,
        zoneReadMs: 17,
      });

      execute.mockImplementationOnce(async () => {
        now += 20;
        return [];
      });
      const skippedState: ProcedureTiming = { ...state, activityPowerZones: undefined };
      await activeProcedure.run(skippedState, () => caller.powerZones({ id: activity.id }));
      expect(skippedState.activityPowerZones).toEqual({
        activityLookupMs: 11,
        thresholdActivityMs: 20,
      });
    });

    it("returns null for non-cycling activities even when analytics store is missing", async () => {
      const findByIdSpy = vi
        .spyOn(ActivityRepository.prototype, "findById")
        .mockResolvedValue(
          makeActivityRow({ canonical_type: "running", avg_power: null, max_power: null }),
        );
      const powerMetricsSpy = vi.spyOn(CyclingThresholdRepository.prototype, "getForActivities");
      const getPowerZonesSpy = vi.spyOn(ActivityRepository.prototype, "getPowerZones");

      const caller = makeCallerWithoutSensorStore();
      const result = await caller.powerZones({ id: "00000000-0000-0000-0000-000000000001" });

      expect(result).toBeNull();
      expect(powerMetricsSpy).not.toHaveBeenCalled();
      expect(getPowerZonesSpy).not.toHaveBeenCalled();

      findByIdSpy.mockRestore();
      powerMetricsSpy.mockRestore();
      getPowerZonesSpy.mockRestore();
    });

    it("returns null for cycling activities without power data even when analytics store is missing", async () => {
      const findByIdSpy = vi
        .spyOn(ActivityRepository.prototype, "findById")
        .mockResolvedValue(makeActivityRow({ avg_power: null, max_power: null }));
      const powerMetricsSpy = vi.spyOn(CyclingThresholdRepository.prototype, "getForActivities");
      const getPowerZonesSpy = vi.spyOn(ActivityRepository.prototype, "getPowerZones");

      const caller = makeCallerWithoutSensorStore();
      const result = await caller.powerZones({ id: "00000000-0000-0000-0000-000000000001" });

      expect(result).toBeNull();
      expect(powerMetricsSpy).not.toHaveBeenCalled();
      expect(getPowerZonesSpy).not.toHaveBeenCalled();

      findByIdSpy.mockRestore();
      powerMetricsSpy.mockRestore();
      getPowerZonesSpy.mockRestore();
    });

    it("throws PRECONDITION_FAILED for cycling activities when analytics store is missing", async () => {
      const findByIdSpy = vi
        .spyOn(ActivityRepository.prototype, "findById")
        .mockResolvedValue(
          makeActivityRow({ canonical_type: "cycling", avg_power: 210, max_power: 340 }),
        );
      const caller = makeCallerWithoutSensorStore();

      await expect(
        caller.powerZones({ id: "00000000-0000-0000-0000-000000000001" }),
      ).rejects.toThrow("ClickHouse activity analytics store is required for power analysis");

      findByIdSpy.mockRestore();
    });

    it.each([
      {
        powerSourceId: undefined,
        powerTss: 82,
        normalizedPower: 240,
        zones: [
          { zone: 1, label: "Active Recovery", minPct: 0, maxPct: 55, seconds: 60, percent: 33.3 },
          { zone: 2, label: "Endurance", minPct: 55, maxPct: 75, seconds: 120, percent: 66.7 },
        ],
      },
      {
        powerSourceId: "wahoo",
        powerTss: 82,
        normalizedPower: 240,
        zones: [
          { zone: 1, label: "Active Recovery", minPct: 0, maxPct: 55, seconds: 60, percent: 33.3 },
          { zone: 2, label: "Endurance", minPct: 55, maxPct: 75, seconds: 120, percent: 66.7 },
        ],
      },
      {
        powerSourceId: undefined,
        powerTss: 0,
        normalizedPower: 0,
        zones: [],
      },
    ])(
      "returns zones ftp and training stress $powerTss for power source $powerSourceId",
      async ({ powerSourceId, powerTss, normalizedPower, zones }) => {
        const findByIdSpy = vi
          .spyOn(ActivityRepository.prototype, "findById")
          .mockResolvedValue(
            makeActivityRow({ canonical_type: "cycling", avg_power: 210, max_power: 360 }),
          );
        const metrics = {
          activity_id: "00000000-0000-0000-0000-000000000001",
          started_at: "2026-01-01T12:00:00.000000Z",
          activity_date: "2026-01-01",
          canonical_type: "cycling",
          ended_at: "2026-01-01T13:00:00.000000Z",
          normalized_power: normalizedPower,
          power_sample_count: 60,
          ftp: 265,
          intensity_factor: normalizedPower / 265,
          power_tss: powerTss,
          threshold: {
            value: 265,
            unit: "watt" as const,
            effective_from: "2025-12-01",
            source_record_id: "00000000-0000-4000-8000-000000000002",
            kind: "configured" as const,
          },
        };
        const powerMetricsSpy = vi
          .spyOn(CyclingThresholdRepository.prototype, "getForActivities")
          .mockResolvedValue(new Map([[metrics.activity_id, metrics]]));
        const getPowerZonesSpy = vi
          .spyOn(ActivityRepository.prototype, "getPowerZones")
          .mockResolvedValue(zones);

        const caller = makeCaller([], {
          getPowerCurveSamples: vi.fn(),
          getNormalizedPowerSamples: vi.fn(),
        });
        const result = await caller.powerZones({
          id: "00000000-0000-0000-0000-000000000001",
          powerSourceId,
        });

        expect(powerMetricsSpy).toHaveBeenCalledWith([metrics.activity_id]);
        expect(getPowerZonesSpy).toHaveBeenCalledWith(
          "00000000-0000-0000-0000-000000000001",
          265,
          powerSourceId,
        );
        expect(result).toEqual({
          activityDate: "2026-01-01",
          zones,
          ftp: 265,
          trainingStressScore: powerTss,
          thresholdEvidence: cyclingThresholdEvidenceFromMetrics(metrics),
        });

        findByIdSpy.mockRestore();
        powerMetricsSpy.mockRestore();
        getPowerZonesSpy.mockRestore();
      },
    );

    it("returns a specific unavailable threshold while retaining the activity response", async () => {
      const findByIdSpy = vi
        .spyOn(ActivityRepository.prototype, "findById")
        .mockResolvedValue(
          makeActivityRow({ canonical_type: "cycling", avg_power: 210, max_power: 360 }),
        );
      const metricsSpy = vi
        .spyOn(CyclingThresholdRepository.prototype, "getForActivities")
        .mockResolvedValue(new Map());
      const caller = makeCaller([], {
        getPowerCurveSamples: vi.fn(),
        getNormalizedPowerSamples: vi.fn(),
      });
      const result = await caller.powerZones({ id: "00000000-0000-0000-0000-000000000001" });
      expect(result).toEqual({
        activityDate: "2026-04-01",
        zones: [],
        ftp: null,
        trainingStressScore: null,
        thresholdEvidence: cyclingThresholdEvidenceFromMetrics(null),
      });
      expect(result?.thresholdEvidence.unavailable_reason).toBeTruthy();
      findByIdSpy.mockRestore();
      metricsSpy.mockRestore();
    });

    it("throws NOT_FOUND when activity does not exist", async () => {
      const findByIdSpy = vi
        .spyOn(ActivityRepository.prototype, "findById")
        .mockResolvedValue(null);
      const caller = makeCallerWithoutSensorStore();

      await expect(
        caller.powerZones({ id: "00000000-0000-0000-0000-000000000001" }),
      ).rejects.toThrow("Activity not found");

      findByIdSpy.mockRestore();
    });
  });
});

describe("Activity model (via router integration)", () => {
  const mockLookup = (id: string) => {
    const providers: Record<string, { name: string; activityUrl: (externalId: string) => string }> =
      {
        strava: {
          name: "Strava",
          activityUrl: (externalId: string) => `https://www.strava.com/activities/${externalId}`,
        },
        wahoo: {
          name: "Wahoo",
          activityUrl: (externalId: string) =>
            `https://systm.wahoofitness.com/history/activity-details/${externalId}`,
        },
      };
    return providers[id];
  };

  const fullRow = {
    id: "abc-123",
    canonical_type: "cycling",
    started_at: "2026-03-01T10:00:00+00:00",
    ended_at: "2026-03-01T11:30:00+00:00",
    name: "Morning Ride",
    notes: "Felt good",
    primary_activity_id: "00000000-0000-4000-8000-000000000001",
    primary_provider_id: "wahoo",
    primary_source_name: null,
    origin_candidate_member_ids: [],
    provider_id: "wahoo",
    source_providers: ["wahoo", "strava"],
    origin_evidence: [],
    source_external_ids: [
      { providerId: "strava", externalId: "99999" },
      { providerId: "wahoo", externalId: "42" },
    ],
    avg_hr: 145,
    max_hr: 175,
    avg_power: 220,
    max_power: 450,
    avg_speed: 8.5,
    max_speed: 15.2,
    avg_cadence: 85,
    total_distance: 42000,
    elevation_gain_m: 350,
    elevation_loss_m: 340,
    sample_count: 5400,
  };

  it("toDetail() maps all fields correctly", () => {
    const activity = new Activity(fullRow, mockLookup);
    const detail = activity.toDetail();
    expect(detail.id).toBe("abc-123");
    expect(detail.activityType).toBe("cycling");
    expect(detail.startedAt).toBe("2026-03-01T10:00:00+00:00");
    expect(detail.endedAt).toBe("2026-03-01T11:30:00+00:00");
    expect(detail.name).toBe("Morning Ride");
    expect(detail.notes).toBe("Felt good");
    expect(detail.providerId).toBe("wahoo");
    expect(detail.sourceProviders).toEqual(["strava", "wahoo"]);
    expect(detail.sourceLinks).toHaveLength(2);
    expect(detail.sourceLinks[0]?.label).toBe("Strava");
    expect(detail.sourceDecision).toEqual({
      origin: {
        status: "resolved",
        memberActivityId: fullRow.primary_activity_id,
        providerId: "wahoo",
        sourceName: null,
      },
      sourceCount: 2,
      primarySourceLabel: "Wahoo",
      explanation:
        "Wahoo is the closest available record to the original recording. Individual details may come from other matched sources.",
    });
    expect(detail.avgHr).toBe(145);
    expect(detail.maxHr).toBe(175);
    expect(detail.avgPower).toBe(220);
    expect(detail.maxPower).toBe(450);
    expect(detail.avgSpeed).toBe(8.5);
    expect(detail.maxSpeed).toBe(15.2);
    expect(detail.avgCadence).toBe(85);
    expect(detail.totalDistance).toBe(42000);
    expect(detail.elevationGain).toBe(350);
    expect(detail.elevationLoss).toBe(340);
    expect(detail.sampleCount).toBe(5400);
  });

  it("toDetail() returns null for all nullable fields when null", () => {
    const activity = new Activity(
      {
        ...fullRow,
        ended_at: null,
        name: null,
        notes: null,
        source_external_ids: null,
        avg_hr: null,
        max_hr: null,
        avg_power: null,
        max_power: null,
        avg_speed: null,
        max_speed: null,
        avg_cadence: null,
        total_distance: null,
        elevation_gain_m: null,
        elevation_loss_m: null,
        sample_count: null,
      },
      mockLookup,
    );
    const detail = activity.toDetail();
    expect(detail.endedAt).toBeNull();
    expect(detail.name).toBeNull();
    expect(detail.notes).toBeNull();
    expect(detail.sourceLinks).toEqual([]);
    expect(detail.avgHr).toBeNull();
    expect(detail.maxHr).toBeNull();
    expect(detail.avgPower).toBeNull();
    expect(detail.maxPower).toBeNull();
    expect(detail.avgSpeed).toBeNull();
    expect(detail.maxSpeed).toBeNull();
    expect(detail.avgCadence).toBeNull();
    expect(detail.totalDistance).toBeNull();
    expect(detail.elevationGain).toBeNull();
    expect(detail.elevationLoss).toBeNull();
    expect(detail.sampleCount).toBeNull();
  });
});

describe("mapHrZones", () => {
  it("maps zone 0 plus all 5 training zones with correct labels and ranges", () => {
    const rows = [
      { zone: 0, seconds: 120 },
      { zone: 1, seconds: 120 },
      { zone: 2, seconds: 600 },
      { zone: 3, seconds: 900 },
      { zone: 4, seconds: 300 },
      { zone: 5, seconds: 60 },
    ];
    const result = mapHrZones(rows);
    expect(result).toEqual([
      { zone: 0, label: "Below Zone 1", minPct: 0, maxPct: 50, seconds: 120, percent: 5.7 },
      { zone: 1, label: "Recovery", minPct: 50, maxPct: 60, seconds: 120, percent: 5.7 },
      { zone: 2, label: "Aerobic", minPct: 60, maxPct: 70, seconds: 600, percent: 28.6 },
      { zone: 3, label: "Tempo", minPct: 70, maxPct: 80, seconds: 900, percent: 42.9 },
      { zone: 4, label: "Threshold", minPct: 80, maxPct: 90, seconds: 300, percent: 14.3 },
      { zone: 5, label: "VO2max", minPct: 90, maxPct: 100, seconds: 60, percent: 2.9 },
    ]);
  });

  it("defaults to 0 for missing zones", () => {
    const result = mapHrZones([{ zone: 3, seconds: 500 }]);
    expect(result[0]?.seconds).toBe(0);
    expect(result[1]?.seconds).toBe(0);
    expect(result[2]?.seconds).toBe(0);
    expect(result[3]?.seconds).toBe(500);
    expect(result[4]?.seconds).toBe(0);
    expect(result[5]?.seconds).toBe(0);
    expect(result.find((zone) => zone.zone === 3)?.seconds).toBe(500);
  });

  it("returns all zeros for empty input", () => {
    const result = mapHrZones([]);
    expect(result).toHaveLength(6);
    for (const zone of result) {
      expect(zone.seconds).toBe(0);
    }
  });
});

vi.mock("dofek/activity-images/storage", () => ({
  createActivityImageUrl: vi.fn(async () => "https://private.test/signed"),
  readActivityImageObject: vi.fn(async () => new Uint8Array()),
}));
vi.mock("../repositories/activity-images-repository.ts", async (original) => ({
  ...(await original<typeof import("../repositories/activity-images-repository.ts")>()),
  listActivityImages: vi.fn(),
}));

it("serves signed images only for the caller's resolved activity members", async () => {
  const { listActivityImages } = await import("../repositories/activity-images-repository.ts");
  const { createActivityImageUrl } = await import("dofek/activity-images/storage");
  const id = "10000000-0000-4000-8000-000000000001";
  const members = vi
    .spyOn(ActivityRepository.prototype, "getActivityMemberIds")
    .mockResolvedValue([id]);
  vi.mocked(listActivityImages).mockResolvedValue({
    images: [
      {
        id: "object",
        objectKey: "images/owner/hash",
        width: 10,
        height: 20,
        mimeType: "image/png",
        sizeBytes: 50,
        sources: [],
      },
    ],
    coverage: [],
    acquisition: [],
  });
  const result = await makeCaller().images({ id });
  expect(members).toHaveBeenCalledWith(id);
  expect(listActivityImages).toHaveBeenCalledWith(expect.anything(), {
    userId: "user-1",
    memberActivityIds: [id],
  });
  expect(createActivityImageUrl).toHaveBeenCalledWith("images/owner/hash");
  expect(result.images[0]?.url).toBe("https://private.test/signed");
  expect(result.images[0]).not.toHaveProperty("objectKey");
  members.mockRestore();
});
