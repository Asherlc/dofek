import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccessWindow } from "../billing/entitlement.ts";
import { activeProcedure, type ProcedureTiming, TrpcTiming } from "../trpc-timing.ts";
import { ActivityRepository, type ActivitySensorWindowRequests } from "./activity-repository.ts";
import { getActivityMapReadiness } from "./activity-route-preview.ts";
import { ActivitySensorRepository } from "./activity-sensor-repository.ts";

const loggerMocks = vi.hoisted(() => ({ info: vi.fn() }));

vi.mock("../logger.ts", () => ({ logger: { info: loggerMocks.info } }));
vi.mock("./activity-route-preview.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./activity-route-preview.ts")>()),
  getActivityMapReadiness: vi.fn().mockResolvedValue(new Map()),
}));

// ---------------------------------------------------------------------------
// Domain models
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

describe("ActivityRepository", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const dialect = new PgDialect();

  it("forwards search timing through compact empty results", async () => {
    const { repo } = makeRepositoryWithSensorStore([]);
    const timing = {};
    const result = await repo.search(
      { startDate: "2024-01-01", endDate: "2024-01-31", limit: 1, compact: true },
      timing,
    );

    expect(result).toEqual({ items: [], totalCount: 0, nextCursor: null });
    expect(timing).toEqual({ prepareAt: expect.any(Number) });
  });

  function withUnknownLocalTimeContext(rows: Record<string, unknown>[]) {
    return rows.map((row) =>
      "canonical_type" in row || "activity_type" in row
        ? {
            provider_type:
              typeof row.provider_type === "string"
                ? row.provider_type
                : typeof row.canonical_type === "string"
                  ? row.canonical_type
                  : row.activity_type,
            raw_type:
              typeof row.raw_type === "string"
                ? row.raw_type
                : typeof row.provider_type === "string"
                  ? row.provider_type
                  : typeof row.canonical_type === "string"
                    ? row.canonical_type
                    : row.activity_type,
            timezone: null,
            primary_activity_id: null,
            primary_canonical_type: null,
            primary_provider_id: null,
            primary_source_name: null,
            origin_candidate_member_ids: [],
            fit_recovery_error: false,
            start_utc_offset_minutes: null,
            end_utc_offset_minutes: null,
            local_time_source: "unknown",
            perceived_exertion: null,
            displayed_date:
              typeof row.displayed_date === "string" ? row.displayed_date : "2026-01-01",
            ...row,
          }
        : row,
    );
  }

  function makeRepository(
    rows: Record<string, unknown>[] = [],
    previewRows: Record<string, unknown>[] = [],
  ) {
    const execute = vi.fn().mockImplementation((query) => {
      const compiledQuery = dialect.sqlToQuery(query);
      if (compiledQuery.sql.includes("fitness.activity_recording_app_match"))
        return Promise.resolve(previewRows);
      if (compiledQuery.sql.includes("fitness.v_climbing_log_activity")) return Promise.resolve([]);
      if (compiledQuery.sql.includes("identity_candidates")) {
        const requestedId = compiledQuery.params[0];
        const resolvedGroupId = typeof rows[0]?.id === "string" ? rows[0].id : null;
        return Promise.resolve(
          resolvedGroupId && typeof requestedId === "string"
            ? [
                {
                  requested_id: requestedId,
                  resolved_group_id: resolvedGroupId,
                  resolution_kind: requestedId === resolvedGroupId ? "group" : "member",
                },
              ]
            : [],
        );
      }
      return Promise.resolve(withUnknownLocalTimeContext(rows));
    });
    const database = { execute };
    const repo = new ActivityRepository(database, "user-1", "UTC");
    return { repo, execute };
  }

  function makeRepositoryWithSensorStore(
    postgresRows: Record<string, unknown>[] = [],
    climbingLogSessions: Record<string, unknown>[] = [],
  ) {
    const execute = vi.fn().mockImplementation((query) => {
      const compiledQuery = dialect.sqlToQuery(query);
      if (compiledQuery.sql.includes("fitness.v_climbing_log_activity"))
        return Promise.resolve(climbingLogSessions);
      if (compiledQuery.sql.includes("activity_device_observation")) return Promise.resolve([]);
      if (compiledQuery.sql.includes("identity_candidates")) {
        const requestedId = compiledQuery.params.find(
          (parameter) => typeof parameter === "string" && parameter !== "user-1",
        );
        const row = postgresRows[0];
        const resolvedGroupId = typeof row?.id === "string" ? row.id : null;
        return Promise.resolve(
          resolvedGroupId && requestedId
            ? [
                {
                  requested_id: requestedId,
                  resolved_group_id: resolvedGroupId,
                  resolution_kind: requestedId === resolvedGroupId ? "group" : "member",
                },
              ]
            : [],
        );
      }
      return Promise.resolve(withUnknownLocalTimeContext(postgresRows));
    });
    const database = { execute };
    const sensorStore = {
      query: vi.fn().mockResolvedValue([]),
      getActivitySummaries: vi.fn().mockResolvedValue([]),
      getStream: vi.fn().mockResolvedValue([
        {
          recorded_at: "2024-01-15T10:00:00.000Z",
          heart_rate: 140,
          power: null,
          speed: null,
          cadence: null,
          altitude: null,
          lat: null,
          lng: null,
        },
      ]),
      getHeartRateZoneSeconds: vi.fn().mockResolvedValue([{ zone: 1, seconds: 4 }]),
      getPowerZoneSeconds: vi.fn().mockResolvedValue([{ zone: 1, seconds: 3 }]),
    };
    const repo = new ActivityRepository(database, "user-1", "UTC", undefined, sensorStore);
    return { repo, execute, sensorStore };
  }

  it("requires the stream and zone store before resolving an activity window", async () => {
    const { repo } = makeRepository([]);
    const findWindow = vi.spyOn(repo, "findSensorWindow");
    await expect(repo.getStream("missing-id", 100)).rejects.toThrow(
      "ClickHouse activity analytics store is required for activity streams",
    );
    await expect(repo.getHrZones("missing-id")).rejects.toThrow(
      "ClickHouse activity analytics store is required for heart-rate zones",
    );
    await expect(repo.getPowerZones("missing-id", 250)).rejects.toThrow(
      "ClickHouse activity analytics store is required for power zones",
    );
    expect(findWindow).not.toHaveBeenCalled();
  });

  it("returns NOT_FOUND independently for an invisible activity stream", async () => {
    const { repo, sensorStore } = makeRepositoryWithSensorStore([]);
    await expect(repo.getStream("missing-id", 100)).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Activity not found",
    });
    expect(sensorStore.getStream).not.toHaveBeenCalled();
  });

  it("returns NOT_FOUND independently for an invisible activity HR zone read", async () => {
    const { repo, sensorStore } = makeRepositoryWithSensorStore([]);
    await expect(repo.getHrZones("missing-id")).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Activity not found",
    });
    expect(sensorStore.getHeartRateZoneSeconds).not.toHaveBeenCalled();
  });

  it("returns NOT_FOUND independently for an invisible activity power zone read", async () => {
    const { repo, sensorStore } = makeRepositoryWithSensorStore([]);
    await expect(repo.getPowerZones("missing-id", 250)).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Activity not found",
    });
    expect(sensorStore.getPowerZoneSeconds).not.toHaveBeenCalled();
  });

  it("resolves hardware before failing for a missing metric-source store", async () => {
    const { repo } = makeRepository([]);
    const window = {
      activityId: "activity-id",
      userId: "user-1",
      startedAt: "2026-10-20T12:00:00.000Z",
      endedAt: "2026-10-20T13:00:00.000Z",
      providerType: null,
      memberActivityIds: ["activity-id"],
    };
    vi.spyOn(repo, "findSensorWindow").mockResolvedValue(window);
    const hardware = vi
      .spyOn(ActivitySensorRepository.prototype, "getHardware")
      .mockResolvedValue({ items: [], power: [] });
    await expect(repo.getMetricSources("activity-id")).rejects.toThrow(
      "ClickHouse activity analytics store is required for metric sources",
    );
    expect(hardware).toHaveBeenCalledExactlyOnceWith(window);
  });

  describe("findById", () => {
    it("returns null when not found", async () => {
      const { repo } = makeRepositoryWithSensorStore([]);
      const result = await repo.findById("nonexistent-id");
      expect(result).toBeNull();
    });

    it.each(["processing", "awaiting_summary", "unavailable"] as const)(
      "falls back to provider-absent activities with map readiness %s",
      async (status) => {
        const execute = vi
          .fn()
          .mockResolvedValueOnce([
            {
              requested_id: "tombstoned-id",
              resolved_group_id: "tombstoned-id",
              resolution_kind: "group",
            },
          ])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            {
              id: "tombstoned-id",
              primary_activity_id: null,
              primary_canonical_type: null,
              primary_provider_id: null,
              primary_source_name: null,
              origin_candidate_member_ids: [],
              canonical_type: "running",
              raw_type: "running",
              started_at: "2024-01-15T10:00:00.000Z",
              displayed_date: "2024-01-15",
              ended_at: "2024-01-15T10:45:00.000Z",
              timezone: null,
              start_utc_offset_minutes: null,
              end_utc_offset_minutes: null,
              local_time_source: "unknown",
              name: "Deleted Run",
              notes: null,
              perceived_exertion: null,
              provider_id: "strava",
              subsource: null,
              source_providers: ["strava"],
              origin_evidence: [],
              source_external_ids: [{ providerId: "strava", externalId: "123" }],
              member_activity_ids: ["tombstoned-id"],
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
              fit_recovery_error: false,
              provider_absent_at: "2024-01-16T08:00:00.000Z",
            },
          ]);
        const database = { execute };
        const sensorStore = {
          query: vi.fn().mockResolvedValue([]),
          getActivitySummaries: vi.fn().mockResolvedValue([]),
          getStream: vi.fn().mockResolvedValue([]),
          getHeartRateZoneSeconds: vi.fn().mockResolvedValue([]),
          getPowerZoneSeconds: vi.fn().mockResolvedValue([]),
        };
        const repo = new ActivityRepository(database, "user-1", "UTC", undefined, sensorStore);
        vi.mocked(getActivityMapReadiness).mockResolvedValueOnce(
          new Map([["tombstoned-id", status]]),
        );

        const result = await repo.findById("tombstoned-id");

        expect(result).toMatchObject({
          id: "tombstoned-id",
          provider_id: "strava",
          provider_absent_at: "2024-01-16T08:00:00.000Z",
          location: status === "processing" ? { kind: "processing" } : null,
        });
        expect(sensorStore.getActivitySummaries).toHaveBeenCalledExactlyOnceWith(
          ["tombstoned-id"],
          {},
        );
        const fallbackQuery = dialect.sqlToQuery(execute.mock.calls[2]?.[0]);
        expect(fallbackQuery.sql).toContain("provider_absent_at IS NOT NULL");
        expect(fallbackQuery.sql).toContain("a.deleted_at IS NULL");
        expect(fallbackQuery.sql).toContain("LEFT JOIN fitness.provider_priority");
        expect(fallbackQuery.sql).toContain("LEFT JOIN LATERAL");
        expect(fallbackQuery.sql).toContain("s.set_type = 'working'");
        expect(fallbackQuery.sql).toContain("s.weight_kg IS NOT NULL");
        expect(fallbackQuery.sql).toContain("COUNT(*) AS set_count");
        expect(fallbackQuery.sql).toContain("COUNT(DISTINCT s.exercise_id) AS exercise_count");
        expect(fallbackQuery.sql).toContain("a.canonical_type NOT IN");
        expect(fallbackQuery.sql).toContain("NULLIF(LOWER(TRIM(a.provider_type)), '')");
        expect(fallbackQuery.sql).toContain("COALESCE(dp.priority, pp.priority, 100)");
        expect(fallbackQuery.sql).toContain("a.id ASC");
        expect(fallbackQuery.sql).not.toContain("ORDER BY (a.id =");
        const fallbackOrder = fallbackQuery.sql.slice(fallbackQuery.sql.indexOf("ORDER BY"));
        expect(fallbackOrder.indexOf("payload.complete_working_set_count DESC")).toBeLessThan(
          fallbackOrder.indexOf("payload.set_count DESC"),
        );
        expect(fallbackOrder.indexOf("payload.set_count DESC")).toBeLessThan(
          fallbackOrder.indexOf("payload.exercise_count DESC"),
        );
        expect(fallbackOrder.indexOf("payload.exercise_count DESC")).toBeLessThan(
          fallbackOrder.indexOf("a.canonical_type NOT IN"),
        );
      },
    );

    it("returns a row without summaries when no sensor store is configured", async () => {
      const { repo } = makeRepository([
        {
          id: "abc-123",
          canonical_type: "running",
          started_at: "2024-01-15T10:00:00.000Z",
          ended_at: "2024-01-15T10:45:00.000Z",
          name: "Morning Run",
          notes: "",
          perceived_exertion: null,
          provider_id: "garmin",
          subsource: "Garmin Connect",
          source_providers: ["garmin"],
          origin_evidence: [],
          source_external_ids: [{ providerId: "garmin", externalId: "activity-1" }],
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
          provider_absent_at: null,
        },
      ]);
      const result = await repo.findById("abc-123");
      expect(result).not.toBeNull();
      expect(result).toHaveProperty("id", "abc-123");
    });

    it("returns activity row when found", async () => {
      const { repo, sensorStore } = makeRepositoryWithSensorStore([
        {
          id: "abc-123",
          canonical_type: "running",
          started_at: "2024-01-15T10:00:00.000Z",
          ended_at: "2024-01-15T10:45:00.000Z",
          name: "Easy Run",
          notes: "Felt good",
          perceived_exertion: 7,
          provider_id: "garmin",
          subsource: "Strong",
          source_providers: ["garmin"],
          origin_evidence: [],
          source_external_ids: [{ providerId: "garmin", externalId: "ext-1" }],
          avg_hr: 135,
          max_hr: 160,
          avg_power: null,
          max_power: null,
          avg_speed: 3.5,
          max_speed: 4.2,
          avg_cadence: 170,
          total_distance: 8000,
          elevation_gain_m: 50,
          elevation_loss_m: 45,
          sample_count: 2700,
        },
      ]);
      const result = await repo.findById("abc-123");
      expect(result).not.toBeNull();
      expect(result?.id).toBe("abc-123");
      expect(result?.canonical_type).toBe("running");
      expect(result?.name).toBe("Easy Run");
      expect(result?.subsource).toBe("Strong");
      expect(result?.perceived_exertion).toBe(7);
      expect(sensorStore.getActivitySummaries).toHaveBeenCalledExactlyOnceWith(["abc-123"], {
        includeRunningForm: true,
      });
    });

    it("keeps member activity aliases internal", async () => {
      const { repo } = makeRepositoryWithSensorStore([
        {
          id: "canonical-id",
          canonical_type: "running",
          started_at: "2024-01-15T10:00:00.000Z",
          ended_at: "2024-01-15T10:45:00.000Z",
          name: "Easy Run",
          notes: null,
          perceived_exertion: null,
          provider_id: "garmin",
          subsource: "Garmin Connect",
          source_providers: ["garmin", "strava"],
          origin_evidence: [],
          source_external_ids: [{ providerId: "garmin", externalId: "ext-1" }],
          member_activity_ids: ["canonical-id", "provider-id"],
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
      ]);

      const result = await repo.findById("provider-id");

      expect(result).not.toHaveProperty("member_activity_ids");
    });

    it("resolves identity once before loading a canonical view match", async () => {
      const { repo, execute } = makeRepositoryWithSensorStore([
        {
          id: "some-id",
          canonical_type: "running",
          started_at: "2024-01-15T10:00:00.000Z",
          ended_at: "2024-01-15T10:45:00.000Z",
          name: "Morning Run",
          notes: "",
          perceived_exertion: null,
          provider_id: "garmin",
          subsource: "Garmin Connect",
          source_providers: ["garmin"],
          origin_evidence: [],
          source_external_ids: [{ providerId: "garmin", externalId: "activity-1" }],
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
          provider_absent_at: null,
        },
      ]);
      await repo.findById("some-id");
      expect(execute).toHaveBeenCalledTimes(2);
    });

    it("resolves direct groups, members, and merge aliases in one user-scoped query", async () => {
      const { repo, execute } = makeRepositoryWithSensorStore([]);
      await repo.findById("member-id");
      const sqlObject = execute.mock.calls[0]?.[0];
      const compiledQuery = dialect.sqlToQuery(sqlObject);
      expect(compiledQuery.sql).toContain("identity_candidates");
      expect(compiledQuery.sql).toContain("FROM fitness.activity_group");
      expect(compiledQuery.sql).toContain("FROM fitness.activity");
      expect(compiledQuery.sql).toContain("FROM fitness.activity_group_alias");
      expect(compiledQuery.sql).toContain("resolution_kind");
      expect(compiledQuery.sql).not.toContain("ANY(a.member_activity_ids)");
      expect(compiledQuery.params).toEqual(expect.arrayContaining(["member-id"]));
    });

    it("reuses one resolution when downstream hydration receives the stable group id", async () => {
      loggerMocks.info.mockClear();
      const { repo, execute } = makeRepositoryWithSensorStore([
        {
          id: "stable-group-id",
          canonical_type: "running",
          started_at: "2024-01-15T10:00:00.000Z",
          ended_at: "2024-01-15T11:00:00.000Z",
          name: "Easy Run",
          notes: null,
          perceived_exertion: null,
          provider_id: "garmin",
          subsource: null,
          source_providers: ["garmin"],
          origin_evidence: [],
          source_external_ids: [],
          member_activity_ids: ["member-id"],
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
          provider_absent_at: null,
          user_id: "user-1",
        },
      ]);

      const activity = await repo.findById("member-id");
      const canonicalActivity = await repo.findById(activity?.id ?? "missing");

      const resolutionQueryCount = execute.mock.calls.filter(([query]) =>
        dialect.sqlToQuery(query).sql.includes("identity_candidates"),
      ).length;
      expect(resolutionQueryCount).toBe(1);
      expect(activity).toMatchObject({
        id: "stable-group-id",
        resolved_from: "member-id",
      });
      expect(canonicalActivity).not.toHaveProperty("resolved_from");
      const canonicalLookup = dialect.sqlToQuery(execute.mock.calls[2]?.[0]);
      expect(canonicalLookup.params).toContain("stable-group-id");
      expect(loggerMocks.info).toHaveBeenCalledWith("activity.id_resolved", {
        requestedActivityId: "member-id",
        resolvedGroupId: "stable-group-id",
        resolutionKind: "member",
      });
    });
  });

  describe("findSensorWindow", () => {
    it("returns the canonical window for a visible member id", async () => {
      const { repo, execute } = makeRepository([
        {
          id: "canonical-id",
          user_id: "user-1",
          started_at: "2024-01-15T10:00:00.000Z",
          ended_at: "2024-01-15T11:00:00.000Z",
          provider_type: null,
          member_activity_ids: ["canonical-id", "member-id"],
        },
      ]);

      await expect(repo.findSensorWindow("member-id")).resolves.toEqual({
        activityId: "canonical-id",
        userId: "user-1",
        startedAt: "2024-01-15T10:00:00.000Z",
        endedAt: "2024-01-15T11:00:00.000Z",
        providerType: null,
        memberActivityIds: ["canonical-id", "member-id"],
      });
      const resolutionQuery = dialect.sqlToQuery(execute.mock.calls[0]?.[0]);
      expect(resolutionQuery.sql).toContain("identity_candidates");
      expect(resolutionQuery.params).toEqual(expect.arrayContaining(["member-id", "user-1"]));
      const windowQuery = dialect.sqlToQuery(execute.mock.calls[1]?.[0]);
      expect(windowQuery.sql).toContain("WHERE a.id =");
      expect(windowQuery.params).toEqual(expect.arrayContaining(["canonical-id", "user-1"]));
    });
  });

  describe("shared sensor window requests", () => {
    const limitedAccess: AccessWindow = {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: "2024-01-01",
      endDateExclusive: "2024-02-01",
    };

    function makeSharedRepository(
      execute: ReturnType<typeof vi.fn>,
      requests?: ActivitySensorWindowRequests,
      options: { userId?: string; timezone?: string; accessWindow?: AccessWindow } = {},
    ) {
      return new ActivityRepository(
        { execute },
        options.userId ?? "user-1",
        options.timezone ?? "UTC",
        options.accessWindow,
        undefined,
        requests,
      );
    }

    const resolution = {
      requested_id: "member-id",
      resolved_group_id: "group-id",
      resolution_kind: "member",
    };
    const windowRow = {
      id: "group-id",
      user_id: "user-1",
      started_at: "2024-01-15T10:00:00.000Z",
      ended_at: "2024-01-15T11:00:00.000Z",
      member_activity_ids: ["member-a", "member-b"],
      provider_type: "cycling",
    };
    const windowCases = [
      { label: "present", rows: [windowRow], expected: windowRow.member_activity_ids },
      { label: "missing", rows: [], expected: null },
    ] as const;
    const windowTimingPaths = ["activity.route", "activity.metricSources"] as const;

    function makeDelayedWindow(resolutionDelay: number, windowDelay: number) {
      return vi
        .fn()
        .mockImplementationOnce(async () => {
          await new Promise((resolve) => setTimeout(resolve, resolutionDelay));
          return [resolution];
        })
        .mockImplementationOnce(async () => {
          await new Promise((resolve) => setTimeout(resolve, windowDelay));
          return [windowRow];
        });
    }

    it.each(windowTimingPaths)(
      "measures resolution and owned window separately for %s",
      async (path) => {
        vi.useFakeTimers();
        const execute = makeDelayedWindow(6, 20);
        const requests: ActivitySensorWindowRequests = new Map();
        const state: ProcedureTiming = {
          path,
          startedAt: Date.now(),
          isQuery: true,
        };
        const pending = activeProcedure.run(state, () =>
          makeSharedRepository(execute, requests).findSensorWindow("member-id"),
        );

        await vi.advanceTimersByTimeAsync(6);
        await vi.advanceTimersByTimeAsync(20);
        await pending;

        expect(
          path === "activity.route" ? state.activityRoute : state.activityMetricSources,
        ).toEqual({
          identityResolutionMs: 6,
          sensorWindowMs: 20,
        });
        expect(execute).toHaveBeenCalledTimes(2);
      },
    );

    it("does not serialize the requested activity ID into metric-source timing", async () => {
      loggerMocks.info.mockClear();
      const requestedActivityId = "synthetic-private-activity-id";
      const timing = new TrpcTiming();
      const state: ProcedureTiming = {
        path: "activity.metricSources",
        startedAt: Date.now(),
        isQuery: true,
        timing,
      };
      const execute = vi
        .fn()
        .mockResolvedValueOnce([resolution])
        .mockResolvedValueOnce([windowRow]);
      timing.procedureStarted(state);
      await activeProcedure.run(state, () =>
        makeSharedRepository(execute, new Map()).findSensorWindow(requestedActivityId),
      );
      timing.recordProcedure(state, true);
      timing.finish(state.startedAt, 150);

      const event = loggerMocks.info.mock.calls.find(([name]) => name === "trpc.slow_request")?.[1];
      expect(event).toBeDefined();
      const procedures = JSON.parse(String(event?.procedures));
      expect(procedures[0].activityMetricSources).toMatchObject({
        identityResolutionMs: expect.any(Number),
        sensorWindowMs: expect.any(Number),
      });
      expect(JSON.stringify(procedures)).not.toContain(requestedActivityId);
    });

    it.each(windowTimingPaths)(
      "measures remaining caller-relative wait when %s joins an in-flight window",
      async (path) => {
        vi.useFakeTimers();
        const execute = makeDelayedWindow(6, 20);
        const requests: ActivitySensorWindowRequests = new Map();
        const repository = makeSharedRepository(execute, requests);
        const ownerState: ProcedureTiming = {
          path: "activity.route",
          startedAt: Date.now(),
          isQuery: true,
        };
        const owner = activeProcedure.run(ownerState, () =>
          repository.findSensorWindow("member-id"),
        );
        await vi.advanceTimersByTimeAsync(6);
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(4);
        const joinedState: ProcedureTiming = {
          path,
          startedAt: Date.now(),
          isQuery: true,
        };
        const joined = activeProcedure.run(joinedState, () =>
          repository.findSensorWindow("member-id"),
        );
        await vi.advanceTimersByTimeAsync(16);
        await Promise.all([owner, joined]);

        expect(ownerState.activityRoute).toEqual({ identityResolutionMs: 6, sensorWindowMs: 20 });
        expect(
          path === "activity.route" ? joinedState.activityRoute : joinedState.activityMetricSources,
        ).toEqual({ sensorWindowMs: 16, joinedWindow: true });
        expect(execute).toHaveBeenCalledTimes(2);
      },
    );

    it.each(windowTimingPaths)(
      "records remaining identity and window waits when %s joins before window read",
      async (path) => {
        vi.useFakeTimers();
        const execute = makeDelayedWindow(6, 20);
        const requests: ActivitySensorWindowRequests = new Map();
        const repository = makeSharedRepository(execute, requests);
        const owner = repository.findSensorWindow("member-id");
        await vi.advanceTimersByTimeAsync(2);
        const state: ProcedureTiming = {
          path,
          startedAt: Date.now(),
          isQuery: true,
        };
        const joined = activeProcedure.run(state, () => repository.findSensorWindow("member-id"));
        await vi.advanceTimersByTimeAsync(24);
        await Promise.all([owner, joined]);

        expect(
          path === "activity.route" ? state.activityRoute : state.activityMetricSources,
        ).toEqual({
          identityResolutionMs: 4,
          sensorWindowMs: 20,
          joinedWindow: true,
        });
        expect(execute).toHaveBeenCalledTimes(2);
      },
    );

    it.each(windowTimingPaths)(
      "preserves %s window errors and clears shared request after timing",
      async (path) => {
        vi.useFakeTimers();
        const failure = new Error("synthetic window failure");
        const execute = vi.fn().mockResolvedValueOnce([resolution]).mockRejectedValueOnce(failure);
        const requests: ActivitySensorWindowRequests = new Map();
        const state: ProcedureTiming = {
          path,
          startedAt: Date.now(),
          isQuery: true,
        };
        await expect(
          activeProcedure.run(state, () =>
            makeSharedRepository(execute, requests).findSensorWindow("member-id"),
          ),
        ).rejects.toBe(failure);
        expect(
          path === "activity.route" ? state.activityRoute : state.activityMetricSources,
        ).toEqual({
          identityResolutionMs: expect.any(Number),
          sensorWindowMs: expect.any(Number),
        });
        expect(requests.size).toBe(0);
        expect(execute).toHaveBeenCalledTimes(2);
      },
    );

    it("records only identity wait for absent and failed resolutions", async () => {
      vi.useFakeTimers();
      const failure = new Error("synthetic identity failure");
      const absentExecute = vi.fn().mockResolvedValue([]);
      const absentRequests: ActivitySensorWindowRequests = new Map();
      const absentState: ProcedureTiming = {
        path: "activity.route",
        startedAt: Date.now(),
        isQuery: true,
      };
      await expect(
        activeProcedure.run(absentState, () =>
          makeSharedRepository(absentExecute, absentRequests).findSensorWindow("member-id"),
        ),
      ).resolves.toBeNull();
      expect(absentState.activityRoute).toEqual({ identityResolutionMs: 0 });
      expect(absentRequests.size).toBe(0);

      const failedExecute = vi.fn().mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 6));
        throw failure;
      });
      const failedRequests: ActivitySensorWindowRequests = new Map();
      const failedState: ProcedureTiming = {
        path: "activity.route",
        startedAt: Date.now(),
        isQuery: true,
      };
      const failed = activeProcedure.run(failedState, () =>
        makeSharedRepository(failedExecute, failedRequests).findSensorWindow("member-id"),
      );
      const failedExpectation = expect(failed).rejects.toBe(failure);
      await vi.advanceTimersByTimeAsync(6);
      await failedExpectation;
      expect(failedState.activityRoute).toEqual({ identityResolutionMs: 6 });
      expect(failedRequests.size).toBe(0);
    });

    it.each(windowCases)("shares a $label window", async ({ rows, expected }) => {
      const execute = vi
        .fn()
        .mockResolvedValueOnce([resolution])
        .mockResolvedValueOnce([...rows]);
      const requests: ActivitySensorWindowRequests = new Map();

      const [memberIds, sensorWindow] = await Promise.all([
        makeSharedRepository(execute, requests).getActivityMemberIds("member-id"),
        makeSharedRepository(execute, requests).findSensorWindow("member-id"),
      ]);

      expect(memberIds).toEqual(expected);
      expect(sensorWindow?.memberActivityIds ?? null).toEqual(expected);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(requests.size).toBe(0);
    });

    it.each(windowCases)("falls back to a $label window", async ({ rows, expected }) => {
      const execute = vi
        .fn()
        .mockResolvedValueOnce([resolution])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([...rows]);
      const requests: ActivitySensorWindowRequests = new Map();

      await expect(
        makeSharedRepository(execute, requests).getActivityMemberIds("member-id"),
      ).resolves.toEqual(expected);
      expect(execute).toHaveBeenCalledTimes(3);
      expect(requests.size).toBe(0);
    });

    it("keeps a pending member lookup shared while the sensor window completes", async () => {
      const simpleEntered = Promise.withResolvers<void>();
      const simpleResult = Promise.withResolvers<Array<{ member_activity_ids: string[] }>>();
      const execute = vi
        .fn()
        .mockResolvedValueOnce([resolution])
        .mockImplementationOnce(() => {
          simpleEntered.resolve();
          return simpleResult.promise;
        })
        .mockResolvedValueOnce([windowRow]);
      const requests: ActivitySensorWindowRequests = new Map();
      const memberRepository = makeSharedRepository(execute, requests);
      const memberPromise = memberRepository.getActivityMemberIds("member-id");
      await simpleEntered.promise;

      const sensorRepository = makeSharedRepository(execute, requests);
      const sensorWindow = await sensorRepository.findSensorWindow("member-id");
      expect(sensorWindow?.memberActivityIds).toEqual(windowRow.member_activity_ids);
      expect(requests.size).toBe(1);
      const anotherMemberPromise = makeSharedRepository(execute, requests).getActivityMemberIds(
        "member-id",
      );
      expect(execute).toHaveBeenCalledTimes(3);

      simpleResult.resolve([{ member_activity_ids: windowRow.member_activity_ids }]);
      await expect(memberPromise).resolves.toEqual(windowRow.member_activity_ids);
      await expect(anotherMemberPromise).resolves.toEqual(windowRow.member_activity_ids);
      expect(execute).toHaveBeenCalledTimes(3);
      expect(requests.size).toBe(0);
    });

    it("shares concurrent membership-only requests and cleans up", async () => {
      const execute = vi
        .fn()
        .mockResolvedValueOnce([resolution])
        .mockResolvedValueOnce([{ member_activity_ids: ["member-a", "member-b"] }]);
      const requests: ActivitySensorWindowRequests = new Map();

      const results = await Promise.all([
        makeSharedRepository(execute, requests).getActivityMemberIds("member-id"),
        makeSharedRepository(execute, requests).getActivityMemberIds("member-id"),
      ]);

      expect(results).toEqual([
        ["member-a", "member-b"],
        ["member-a", "member-b"],
      ]);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(requests.size).toBe(0);
    });

    it("shares membership read failures and retries after cleanup", async () => {
      const failure = new Error("synthetic membership failure");
      const execute = vi
        .fn()
        .mockResolvedValueOnce([resolution])
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce([{ member_activity_ids: ["member-a", "member-b"] }]);
      const requests: ActivitySensorWindowRequests = new Map();
      const repository = makeSharedRepository(execute, requests);

      const settled = await Promise.allSettled([
        repository.getActivityMemberIds("member-id"),
        makeSharedRepository(execute, requests).getActivityMemberIds("member-id"),
      ]);

      expect(settled).toEqual([
        { status: "rejected", reason: failure },
        { status: "rejected", reason: failure },
      ]);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(requests.size).toBe(0);

      await expect(repository.getActivityMemberIds("member-id")).resolves.toEqual([
        "member-a",
        "member-b",
      ]);
      expect(execute).toHaveBeenCalledTimes(3);
      expect(requests.size).toBe(0);
    });

    it("shares one in-flight lookup for identical concurrent consumers in one request", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const requests: ActivitySensorWindowRequests = new Map();

      const results = await Promise.all([
        makeSharedRepository(execute, requests).findSensorWindow("member-id"),
        makeSharedRepository(execute, requests).findSensorWindow("member-id"),
        makeSharedRepository(execute, requests).getActivityMemberIds("member-id"),
        makeSharedRepository(execute, requests).findSensorWindow("member-id"),
      ]);

      expect(results).toEqual([null, null, null, null]);
      expect(execute).toHaveBeenCalledOnce();
      expect(requests.size).toBe(0);

      await expect(
        makeSharedRepository(execute, requests).findSensorWindow("member-id"),
      ).resolves.toBeNull();
      expect(execute).toHaveBeenCalledTimes(2);
      expect(requests.size).toBe(0);
    });

    it("does not share across separate request maps", async () => {
      const execute = vi.fn().mockResolvedValue([]);

      const results = await Promise.all([
        makeSharedRepository(execute, new Map()).findSensorWindow("member-id"),
        makeSharedRepository(execute, new Map()).findSensorWindow("member-id"),
      ]);

      expect(results).toEqual([null, null]);
      expect(execute).toHaveBeenCalledTimes(2);
    });

    it("does not conflate distinct requested ids", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const requests: ActivitySensorWindowRequests = new Map();

      const results = await Promise.all([
        makeSharedRepository(execute, requests).findSensorWindow("member-id"),
        makeSharedRepository(execute, requests).findSensorWindow("alias-id"),
      ]);

      expect(results).toEqual([null, null]);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(requests.size).toBe(0);
    });

    it("does not share across users, timezones, or access windows sharing one map", async () => {
      const execute = vi.fn().mockResolvedValue([]);
      const requests: ActivitySensorWindowRequests = new Map();

      const results = await Promise.all([
        makeSharedRepository(execute, requests, { userId: "user-1" }).findSensorWindow("member-id"),
        makeSharedRepository(execute, requests, { userId: "user-2" }).findSensorWindow("member-id"),
        makeSharedRepository(execute, requests, { timezone: "Europe/Berlin" }).findSensorWindow(
          "member-id",
        ),
        makeSharedRepository(execute, requests, {
          accessWindow: limitedAccess,
        }).findSensorWindow("member-id"),
      ]);

      expect(results).toEqual([null, null, null, null]);
      expect(execute).toHaveBeenCalledTimes(4);
      expect(requests.size).toBe(0);
    });

    it("propagates a shared failure to all waiters and retries after cleanup", async () => {
      const failure = new Error("synthetic lookup failure");
      const execute = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue([]);
      const requests: ActivitySensorWindowRequests = new Map();
      const repos = [0, 1, 2, 3].map(() => makeSharedRepository(execute, requests));

      const settled = await Promise.allSettled(
        repos.map((repo) => repo.findSensorWindow("member-id")),
      );

      expect(settled.map((result) => result.status)).toEqual([
        "rejected",
        "rejected",
        "rejected",
        "rejected",
      ]);
      for (const result of settled) {
        if (result.status === "rejected") expect(result.reason).toBe(failure);
      }
      expect(execute).toHaveBeenCalledOnce();
      expect(requests.size).toBe(0);

      await expect(
        makeSharedRepository(execute, requests).findSensorWindow("member-id"),
      ).resolves.toBeNull();
      expect(execute).toHaveBeenCalledTimes(2);
      expect(requests.size).toBe(0);
    });
  });

  describe("sensor repository delegation", () => {
    const row = {
      id: "canonical-id",
      user_id: "user-1",
      started_at: "2024-01-15T10:00:00.000Z",
      ended_at: "2024-01-15T11:00:00.000Z",
      provider_type: null,
      member_activity_ids: ["member-id"],
      primary_activity_id: null,
      primary_provider_id: null,
      primary_source_name: null,
      origin_candidate_member_ids: [],
      origin_evidence: [],
      source_external_ids: [],
      absent_source_external_ids: [],
    };
    const window = {
      activityId: row.id,
      userId: row.user_id,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      providerType: null,
      memberActivityIds: row.member_activity_ids,
    };

    it("forwards nonempty stream selection with the resolved activity window", async () => {
      const { repo, sensorStore } = makeRepositoryWithSensorStore([row]);
      const sources = { heartRate: "whoop", power: "garmin" };

      await repo.getStream("member-id", 100, sources);

      expect(sensorStore.getStream).toHaveBeenCalledExactlyOnceWith(window, 100, sources);
    });

    it("preserves the two-argument stream call for an empty selection", async () => {
      const { repo, sensorStore } = makeRepositoryWithSensorStore([row]);

      await repo.getStream("member-id", 100, {});

      expect(sensorStore.getStream).toHaveBeenCalledExactlyOnceWith(window, 100);
    });

    it("resolves hardware before forwarding metric-source version and window", async () => {
      const { repo, sensorStore } = makeRepositoryWithSensorStore([row]);
      const hardwareResult = { items: [], power: [] };
      const hardware = vi
        .spyOn(ActivitySensorRepository.prototype, "getHardware")
        .mockResolvedValue(hardwareResult);
      const metricSources = vi
        .spyOn(ActivitySensorRepository.prototype, "getMetricSources")
        .mockResolvedValue([]);

      await repo.getMetricSources("member-id", 2);

      expect(hardware).toHaveBeenCalledExactlyOnceWith(window);
      expect(metricSources).toHaveBeenCalledExactlyOnceWith(sensorStore, window, hardwareResult, 2);
    });

    it.each([1, 2] as const)(
      "measures V%d hardware wait but not later metric-source work",
      async (version) => {
        vi.useFakeTimers();
        const { repo } = makeRepositoryWithSensorStore([row]);
        const hardwareResult = { items: [], power: [] };
        vi.spyOn(ActivitySensorRepository.prototype, "getHardware").mockImplementation(async () => {
          vi.advanceTimersByTime(11);
          return hardwareResult;
        });
        vi.spyOn(ActivitySensorRepository.prototype, "getMetricSources").mockImplementation(
          async () => {
            vi.advanceTimersByTime(47);
            return [];
          },
        );
        const state: ProcedureTiming = {
          path: "activity.metricSources",
          startedAt: Date.now(),
          isQuery: true,
        };
        const pending = activeProcedure.run(state, () =>
          repo.getMetricSources("member-id", version),
        );
        await pending;
        expect(state.activityMetricSources).toEqual({
          identityResolutionMs: 0,
          sensorWindowMs: 0,
          hardwareMs: 11,
        });
      },
    );

    it("records failed hardware wait and propagates its original error", async () => {
      vi.useFakeTimers();
      const { repo } = makeRepositoryWithSensorStore([row]);
      const failure = new Error("synthetic private hardware error");
      vi.spyOn(ActivitySensorRepository.prototype, "getHardware").mockImplementation(async () => {
        vi.advanceTimersByTime(11);
        throw failure;
      });
      const state: ProcedureTiming = {
        path: "activity.metricSources",
        startedAt: Date.now(),
        isQuery: true,
      };
      const pending = activeProcedure.run(state, () => repo.getMetricSources("member-id", 2));
      await expect(pending).rejects.toBe(failure);
      expect(state.activityMetricSources).toEqual({
        identityResolutionMs: 0,
        sensorWindowMs: 0,
        hardwareMs: 11,
      });
    });

    it("rejects a missing metric-source window before sensor-source reads", async () => {
      const { repo, sensorStore } = makeRepositoryWithSensorStore([]);

      await expect(repo.getMetricSources("missing-id")).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "Activity not found",
      });

      expect(sensorStore.query).not.toHaveBeenCalled();
    });

    it("forwards hardware reads with the resolved activity window", async () => {
      const { repo } = makeRepositoryWithSensorStore([row]);
      const hardware = vi
        .spyOn(ActivitySensorRepository.prototype, "getHardware")
        .mockResolvedValue({ items: [], power: [] });

      await repo.getHardware("member-id");

      expect(hardware).toHaveBeenCalledExactlyOnceWith(window);
    });

    it("forwards selected HR source IDs with the resolved window", async () => {
      const { repo, sensorStore } = makeRepositoryWithSensorStore([row]);
      const getZones = vi
        .spyOn(ActivitySensorRepository.prototype, "getHrZones")
        .mockResolvedValue([]);

      await repo.getHrZones("member-id", "whoop");

      expect(getZones).toHaveBeenCalledExactlyOnceWith(sensorStore, window, "whoop");
    });

    it("forwards power FTP and source ID with the resolved window", async () => {
      const { repo, sensorStore } = makeRepositoryWithSensorStore([row]);
      const getZones = vi
        .spyOn(ActivitySensorRepository.prototype, "getPowerZones")
        .mockResolvedValue([]);

      await repo.getPowerZones("member-id", 275, "garmin");

      expect(getZones).toHaveBeenCalledExactlyOnceWith(sensorStore, window, 275, "garmin");
    });
  });
  describe("delete", () => {
    it("calls execute", async () => {
      const { repo, execute } = makeRepository([{ member_activity_id: "activity-id" }]);
      await repo.delete("activity-id");
      expect(execute).toHaveBeenCalledTimes(4);
    });

    it("deletes every raw member returned for a selected activity group", async () => {
      const { repo, execute } = makeRepository([{ member_activity_id: "activity-id" }]);

      await repo.delete("activity-id");

      const selectQuery = dialect.sqlToQuery(execute.mock.calls[0]?.[0]);
      expect(selectQuery.sql).toContain("FROM fitness.v_activity a");
      expect(selectQuery.sql).toContain("CROSS JOIN LATERAL UNNEST(a.member_activity_ids)");
      expect(selectQuery.sql).toContain("a.id IN");
      expect(selectQuery.sql).toContain("a.member_activity_ids && ARRAY[");
      expect(selectQuery.sql).toContain("FROM fitness.activity_group_alias selected_alias");
      expect(selectQuery.params.filter((parameter) => parameter === "activity-id")).toHaveLength(3);

      const sqlObject = execute.mock.calls[2]?.[0];
      const compiledQuery = dialect.sqlToQuery(sqlObject);
      expect(compiledQuery.sql).toContain("UPDATE fitness.activity");
      expect(compiledQuery.sql).toContain("SET deleted_at = NOW()");
      expect(compiledQuery.sql).not.toContain("fitness.v_activity");
      expect(compiledQuery.sql).toContain("id IN");
      expect(compiledQuery.params).toEqual(expect.arrayContaining(["activity-id", "user-1"]));
    });

    it("bulkDelete skips SQL when no activity ids are provided", async () => {
      const { repo, execute } = makeRepository([]);

      await expect(repo.bulkDelete([])).resolves.toEqual({
        deletedCount: 0,
        memberActivityIds: [],
      });

      expect(execute).not.toHaveBeenCalled();
    });

    it("skips the source update when selected activities resolve to no members", async () => {
      const { repo, execute } = makeRepository([]);

      await expect(repo.bulkDelete(["unresolved-id"])).resolves.toEqual({
        deletedCount: 1,
        memberActivityIds: [],
      });

      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("bulkDelete deduplicates selected activity ids and deletes every member activity in matching deduped groups", async () => {
      const { repo, execute } = makeRepository([
        { member_activity_id: "activity-id" },
        { member_activity_id: "other-id" },
      ]);

      await expect(repo.bulkDelete(["activity-id", "activity-id", "other-id"])).resolves.toEqual({
        deletedCount: 2,
        memberActivityIds: ["activity-id", "other-id"],
      });

      const sqlObject = execute.mock.calls[2]?.[0];
      const compiledQuery = dialect.sqlToQuery(sqlObject);
      expect(compiledQuery.sql).toContain("UPDATE fitness.activity");
      expect(compiledQuery.sql).toContain("SET deleted_at = NOW()");
      expect(compiledQuery.sql).not.toContain("fitness.v_activity");
      expect(
        dialect
          .sqlToQuery(execute.mock.calls[0]?.[0])
          .params.filter((parameter) => parameter === "activity-id"),
      ).toHaveLength(3);
      expect(
        dialect
          .sqlToQuery(execute.mock.calls[0]?.[0])
          .params.filter((parameter) => parameter === "other-id"),
      ).toHaveLength(3);
      expect(compiledQuery.params).toEqual(
        expect.arrayContaining(["activity-id", "other-id", "user-1"]),
      );
    });

    it("mergeActivities retains the earliest group and aliases every retired group", async () => {
      const laterId = "00000000-0000-4000-8000-000000000001";
      const earlierId = "00000000-0000-4000-8000-000000000002";
      const { repo, execute } = makeRepository([
        {
          id: laterId,
          canonical_type: "cycling",
          started_at: "2026-09-02T08:00:00Z",
          confirmed_recording_activity_id: null,
          manual_merge_canonical_type: null,
        },
        {
          id: earlierId,
          canonical_type: "cycling",
          started_at: "2026-09-01T08:00:00Z",
          confirmed_recording_activity_id: null,
          manual_merge_canonical_type: null,
        },
      ]);
      const mark = vi.fn();

      await expect(repo.mergeActivities([laterId, earlierId], undefined, mark)).resolves.toEqual({
        groupId: earlierId,
        memberActivityIds: [laterId, earlierId],
        affectedGroupIds: [laterId, earlierId],
      });
      expect(mark.mock.calls.map(([stage]) => stage)).toEqual([
        "groupLockMs",
        "visibleSelectionMs",
        "decisionMs",
        "membersMs",
        "writesMs",
        "aliasesMs",
      ]);

      const calls = execute.mock.calls.map(([query]) => dialect.sqlToQuery(query));
      expect(
        calls.find((call) => call.sql.includes("SELECT id::text AS id, canonical_type"))?.params,
      ).toEqual(expect.arrayContaining([laterId, earlierId, "user-1"]));
      expect(
        calls.find((call) => call.sql.includes("FROM fitness.activity WHERE user_id"))?.params,
      ).toEqual(expect.arrayContaining([laterId, earlierId, "user-1"]));
      expect(
        calls.find((call) => call.sql.includes("UPDATE fitness.activity SET group_id"))?.params,
      ).toEqual(expect.arrayContaining([earlierId, laterId, "user-1"]));
      expect(
        calls.find((call) => call.sql.includes("UPDATE fitness.activity_group SET manual_merge"))
          ?.params,
      ).toEqual(expect.arrayContaining([earlierId, "user-1"]));
      expect(
        calls.filter((call) =>
          call.sql.includes("UPDATE fitness.activity_group_alias SET group_id"),
        ),
      ).toHaveLength(1);
      expect(
        calls.find((call) => call.sql.includes("UPDATE fitness.activity_group_alias SET group_id"))
          ?.params,
      ).toEqual([earlierId, "user-1", laterId]);
      const aliasInserts = calls.filter((call) =>
        call.sql.includes("INSERT INTO fitness.activity_group_alias (alias_id"),
      );
      expect(aliasInserts).toHaveLength(1);
      expect(aliasInserts[0]?.params).toEqual([laterId, earlierId, "user-1"]);
    });

    it("mergeActivities rejects selections containing hidden activities before writing", async () => {
      const onlyVisibleId = "00000000-0000-4000-8000-000000000001";
      const hiddenId = "00000000-0000-4000-8000-000000000002";
      const { repo, execute } = makeRepository([
        { id: onlyVisibleId, canonical_type: "cycling", started_at: "2026-09-01T08:00:00Z" },
      ]);

      await expect(repo.mergeActivities([onlyVisibleId, hiddenId])).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: expect.stringContaining("no longer visible"),
      });
      expect(execute).toHaveBeenCalledTimes(2);
    });

    it("mergeActivities rejects fewer than two distinct normalized IDs before locking or querying", async () => {
      const id = "00000000-0000-4000-8000-00000000000a";
      const { repo, execute } = makeRepository([
        { id, canonical_type: "cycling", started_at: "2026-09-01T08:00:00Z" },
      ]);

      await expect(
        repo.mergeActivities([id.toUpperCase(), id.toLowerCase()]),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Select at least two activities to merge.",
      });
      await expect(repo.mergeActivities([id.toUpperCase()])).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Select at least two activities to merge.",
      });
      expect(execute).not.toHaveBeenCalled();
    });

    it("mergeActivities rejects selections with different canonical types before writing", async () => {
      const firstId = "00000000-0000-4000-8000-000000000001";
      const secondId = "00000000-0000-4000-8000-000000000002";
      const { repo, execute } = makeRepository([
        { id: firstId, canonical_type: "cycling", started_at: "2026-09-01T08:00:00Z" },
        { id: secondId, canonical_type: "running", started_at: "2026-09-02T08:00:00Z" },
      ]);

      await expect(repo.mergeActivities([firstId, secondId])).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "Selected activities must have the same type.",
      });
      expect(execute).toHaveBeenCalledTimes(3);
    });

    it("mergeActivities rejects a supplied original for an ordinary same-type merge", async () => {
      const firstId = "00000000-0000-4000-8000-000000000001";
      const secondId = "00000000-0000-4000-8000-000000000002";
      const { repo, execute } = makeRepository([
        { id: firstId, canonical_type: "cycling", started_at: "2026-09-01T08:00:00Z" },
        { id: secondId, canonical_type: "cycling", started_at: "2026-09-02T08:00:00Z" },
      ]);

      await expect(
        repo.mergeActivities([firstId, secondId], "00000000-0000-4000-8000-000000000099"),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message:
          "The confirmed original no longer applies. Refresh the activity list and try again.",
      });
      expect(execute).toHaveBeenCalledTimes(2);
    });

    it("mergeActivities retains the confirmed original group for an eligible mixed pair", async () => {
      const recordingId = "00000000-0000-4000-8000-000000000001";
      const importedId = "00000000-0000-4000-8000-000000000002";
      const originalActivityId = "00000000-0000-4000-8000-000000000003";
      const { repo, execute } = makeRepository(
        [
          { id: recordingId, canonical_type: "stretching", started_at: "2026-09-01T08:01:13Z" },
          { id: importedId, canonical_type: "yoga", started_at: "2026-09-01T08:00:00Z" },
        ],
        [
          {
            original_group_id: recordingId,
            original_activity_id: originalActivityId,
            source_name: "recorder",
            activity_type: "stretching",
            covers_selection: true,
          },
        ],
      );
      const mark = vi.fn();

      await expect(
        repo.mergeActivities([importedId, recordingId], originalActivityId, mark),
      ).resolves.toMatchObject({ groupId: recordingId });
      expect(mark.mock.calls.map(([stage]) => stage)).toEqual([
        "groupLockMs",
        "visibleSelectionMs",
        "decisionMs",
        "membersMs",
        "writesMs",
        "aliasesMs",
      ]);
      expect(
        execute.mock.calls
          .map(([query]) => dialect.sqlToQuery(query).sql)
          .some((sqlText) => sqlText.includes("fitness.activity_recording_app_match")),
      ).toBe(true);
    });

    it("mergeActivities rejects an eligible mixed pair without a confirmed original", async () => {
      const recordingId = "00000000-0000-4000-8000-000000000001";
      const importedId = "00000000-0000-4000-8000-000000000002";
      const previewRows = [
        {
          original_group_id: recordingId,
          original_activity_id: "00000000-0000-4000-8000-000000000003",
          source_name: "recorder",
          activity_type: "stretching",
          covers_selection: true,
        },
      ];
      const { repo, execute } = makeRepository(
        [
          { id: recordingId, canonical_type: "stretching", started_at: "2026-09-01T08:01:13Z" },
          { id: importedId, canonical_type: "yoga", started_at: "2026-09-01T08:00:00Z" },
        ],
        previewRows,
      );

      await expect(repo.mergeActivities([recordingId, importedId])).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "Confirm the original activity before merging these types.",
      });
      await expect(
        repo.mergeActivities([recordingId, importedId], "00000000-0000-4000-8000-000000000099"),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "Confirm the original activity before merging these types.",
      });
      expect(
        execute.mock.calls
          .map(([query]) => dialect.sqlToQuery(query).sql)
          .filter((sqlText) => sqlText.includes("UPDATE fitness.activity SET group_id")),
      ).toHaveLength(0);
    });

    it("findMergePreview returns null without querying unless exactly two distinct IDs are selected", async () => {
      const firstId = "00000000-0000-4000-8000-000000000001";
      const secondId = "00000000-0000-4000-8000-000000000002";
      const thirdId = "00000000-0000-4000-8000-000000000003";
      const { repo, execute } = makeRepository([], []);

      await expect(repo.findMergePreview([])).resolves.toBeNull();
      await expect(repo.findMergePreview([firstId])).resolves.toBeNull();
      await expect(repo.findMergePreview([firstId, firstId])).resolves.toBeNull();
      await expect(repo.findMergePreview([firstId, secondId, thirdId])).resolves.toBeNull();

      expect(execute).not.toHaveBeenCalled();
    });

    it("findMergePreview maps the sole preview row with both selected IDs bound", async () => {
      const firstId = "00000000-0000-4000-8000-000000000001";
      const secondId = "00000000-0000-4000-8000-000000000002";
      const originalActivityId = "00000000-0000-4000-8000-000000000003";
      const { repo, execute } = makeRepository(
        [],
        [
          {
            original_group_id: firstId,
            original_activity_id: originalActivityId,
            source_name: "recorder",
            activity_type: "stretching",
            covers_selection: true,
          },
        ],
      );

      await expect(repo.findMergePreview([firstId, secondId])).resolves.toEqual({
        originalGroupId: firstId,
        originalActivityId,
        sourceName: "recorder",
        activityType: "stretching",
      });

      expect(execute).toHaveBeenCalledTimes(1);
      const compiled = dialect.sqlToQuery(execute.mock.calls[0]?.[0]);
      expect(compiled.sql).toContain("fitness.v_activity_group");
      expect(compiled.sql).toContain("fitness.activity_recording_app_match");
      expect(compiled.params).toEqual(expect.arrayContaining([firstId, secondId, "user-1"]));
    });

    it("findMergePreview requires every selected group to fit within the matched pair bounds", async () => {
      const { repo, execute } = makeRepository([], []);

      await repo.findMergePreview([
        "00000000-0000-4000-8000-000000000001",
        "00000000-0000-4000-8000-000000000002",
      ]);

      const compiled = dialect.sqlToQuery(execute.mock.calls[0]?.[0]);
      // One aggregate over both selected groups (not per-group bounds), with
      // the null-ended member protected by the later started_at.
      expect(compiled.sql).toContain("selection_bounds AS");
      expect(compiled.sql).toContain("MIN(started_at)");
      expect(compiled.sql).toContain("GREATEST(");
      expect(compiled.sql).toContain("MAX(started_at)");
      expect(compiled.sql).toContain("MAX(ended_at)");
      expect(compiled.sql).not.toContain("group_bounds");
      expect(compiled.sql).not.toContain("recording_group_id");
      expect(compiled.sql).not.toContain("imported_group_id");
      // Coverage is returned separately; attribution stays LIMIT 2 over the
      // attributed pairs, so a second non-covering pair cannot be hidden.
      expect(compiled.sql).toContain("AS covers_selection");
      expect(compiled.sql).toContain("LIMIT 2");
      expect(compiled.sql.indexOf("AS covers_selection")).toBeLessThan(
        compiled.sql.indexOf("LIMIT 2"),
      );
    });

    it("findMergePreview normalizes uppercase selected IDs", async () => {
      const firstId = "00000000-0000-4000-8000-00000000000a";
      const secondId = "00000000-0000-4000-8000-00000000000b";
      const originalActivityId = "00000000-0000-4000-8000-00000000000c";
      const { repo, execute } = makeRepository(
        [],
        [
          {
            original_group_id: firstId,
            original_activity_id: originalActivityId,
            source_name: "recorder",
            activity_type: "stretching",
            covers_selection: true,
          },
        ],
      );

      await expect(
        repo.findMergePreview([firstId.toUpperCase(), secondId.toUpperCase()]),
      ).resolves.toEqual({
        originalGroupId: firstId,
        originalActivityId,
        sourceName: "recorder",
        activityType: "stretching",
      });

      const compiled = dialect.sqlToQuery(execute.mock.calls[0]?.[0]);
      expect(compiled.params).toEqual(expect.arrayContaining([firstId, secondId, "user-1"]));
      expect(compiled.params).not.toContain(firstId.toUpperCase());
      expect(compiled.params).not.toContain(secondId.toUpperCase());
    });

    it("findMergePreview returns null when no pair matches", async () => {
      const { repo } = makeRepository([], []);

      await expect(
        repo.findMergePreview([
          "00000000-0000-4000-8000-000000000001",
          "00000000-0000-4000-8000-000000000002",
        ]),
      ).resolves.toBeNull();
    });

    it("findMergePreview returns null when the preview is ambiguous", async () => {
      const firstId = "00000000-0000-4000-8000-000000000001";
      const secondId = "00000000-0000-4000-8000-000000000002";
      const previewRow = {
        original_group_id: firstId,
        original_activity_id: "00000000-0000-4000-8000-000000000003",
        source_name: "recorder",
        activity_type: "stretching",
        covers_selection: true,
      };
      const { repo } = makeRepository([], [previewRow, previewRow]);

      await expect(repo.findMergePreview([firstId, secondId])).resolves.toBeNull();
    });

    it("findMergePreview returns null when the sole pair does not cover the selection", async () => {
      const firstId = "00000000-0000-4000-8000-000000000001";
      const secondId = "00000000-0000-4000-8000-000000000002";
      const { repo } = makeRepository(
        [],
        [
          {
            original_group_id: firstId,
            original_activity_id: "00000000-0000-4000-8000-000000000003",
            source_name: "recorder",
            activity_type: "stretching",
            covers_selection: false,
          },
        ],
      );

      await expect(repo.findMergePreview([firstId, secondId])).resolves.toBeNull();
    });

    it("mergeActivities retains the confirmed original group even when it is the second selected row", async () => {
      const recordingId = "00000000-0000-4000-8000-000000000001";
      const importedId = "00000000-0000-4000-8000-000000000002";
      const originalActivityId = "00000000-0000-4000-8000-000000000003";
      const { repo, execute } = makeRepository(
        [
          { id: importedId, canonical_type: "yoga", started_at: "2026-09-01T08:00:00Z" },
          { id: recordingId, canonical_type: "stretching", started_at: "2026-09-01T08:01:13Z" },
        ],
        [
          {
            original_group_id: recordingId,
            original_activity_id: originalActivityId,
            source_name: "recorder",
            activity_type: "stretching",
            covers_selection: true,
          },
        ],
      );

      await expect(
        repo.mergeActivities([importedId, recordingId], originalActivityId),
      ).resolves.toMatchObject({ groupId: recordingId });

      const calls = execute.mock.calls.map(([query]) => dialect.sqlToQuery(query));
      const groupUpdate = calls.find((call) =>
        call.sql.includes("UPDATE fitness.activity_group SET manual_merge"),
      );
      expect(groupUpdate?.sql).toContain("confirmed_recording_activity_id =");
      expect(groupUpdate?.sql).toContain("manual_merge_canonical_type = NULL");
      expect(groupUpdate?.params).toEqual([originalActivityId, "user-1", recordingId]);
      const memberUpdate = calls.find((call) =>
        call.sql.includes("UPDATE fitness.activity SET group_id"),
      );
      expect(memberUpdate?.params).toEqual(
        expect.arrayContaining([recordingId, importedId, "user-1"]),
      );
    });

    it("mergeActivities rejects a mixed pair whose preview original group is not selected", async () => {
      const recordingId = "00000000-0000-4000-8000-000000000001";
      const importedId = "00000000-0000-4000-8000-000000000002";
      const unselectedGroupId = "00000000-0000-4000-8000-000000000004";
      const originalActivityId = "00000000-0000-4000-8000-000000000003";
      const { repo, execute } = makeRepository(
        [
          { id: recordingId, canonical_type: "stretching", started_at: "2026-09-01T08:01:13Z" },
          { id: importedId, canonical_type: "yoga", started_at: "2026-09-01T08:00:00Z" },
        ],
        [
          {
            original_group_id: unselectedGroupId,
            original_activity_id: originalActivityId,
            source_name: "recorder",
            activity_type: "stretching",
            covers_selection: true,
          },
        ],
      );

      await expect(
        repo.mergeActivities([recordingId, importedId], originalActivityId),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "Confirm the original activity before merging these types.",
      });
      expect(
        execute.mock.calls
          .map(([query]) => dialect.sqlToQuery(query).sql)
          .filter((sqlText) => sqlText.includes("UPDATE fitness.activity SET group_id")),
      ).toHaveLength(0);
    });

    it("mergeActivities accepts an uppercase confirmed original", async () => {
      const recordingId = "00000000-0000-4000-8000-00000000000a";
      const importedId = "00000000-0000-4000-8000-00000000000b";
      const originalActivityId = "00000000-0000-4000-8000-00000000000c";
      const { repo, execute } = makeRepository(
        [
          { id: importedId, canonical_type: "yoga", started_at: "2026-09-01T08:00:00Z" },
          { id: recordingId, canonical_type: "stretching", started_at: "2026-09-01T08:01:13Z" },
        ],
        [
          {
            original_group_id: recordingId,
            original_activity_id: originalActivityId,
            source_name: "recorder",
            activity_type: "stretching",
            covers_selection: true,
          },
        ],
      );

      await expect(
        repo.mergeActivities(
          [importedId.toUpperCase(), recordingId.toUpperCase()],
          originalActivityId.toUpperCase(),
        ),
      ).resolves.toMatchObject({ groupId: recordingId });

      const calls = execute.mock.calls.map(([query]) => dialect.sqlToQuery(query));
      const groupUpdate = calls.find((call) =>
        call.sql.includes("UPDATE fitness.activity_group SET manual_merge"),
      );
      expect(groupUpdate?.params).toEqual([originalActivityId, "user-1", recordingId]);
    });

    it("mergeActivities reports a stale confirmed original when no preview applies", async () => {
      const recordingId = "00000000-0000-4000-8000-000000000001";
      const importedId = "00000000-0000-4000-8000-000000000002";
      const { repo, execute } = makeRepository(
        [
          { id: recordingId, canonical_type: "stretching", started_at: "2026-09-01T08:01:13Z" },
          { id: importedId, canonical_type: "yoga", started_at: "2026-09-01T08:00:00Z" },
        ],
        [],
      );

      await expect(
        repo.mergeActivities([recordingId, importedId], "00000000-0000-4000-8000-000000000099"),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message:
          "The confirmed original no longer applies. Refresh the activity list and try again.",
      });
      await expect(repo.mergeActivities([recordingId, importedId])).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "Selected activities must have the same type.",
      });
      expect(
        execute.mock.calls
          .map(([query]) => dialect.sqlToQuery(query).sql)
          .filter((sqlText) => sqlText.includes("UPDATE fitness.activity SET group_id")),
      ).toHaveLength(0);
    });

    async function mergeSameTypeWithStoredDecisions(
      decisions: {
        confirmed_recording_activity_id: string | null;
        manual_merge_canonical_type: string | null;
      }[],
      effectiveDecisions?: typeof decisions,
    ) {
      const laterId = "00000000-0000-4000-8000-000000000001";
      const earlierId = "00000000-0000-4000-8000-000000000002";
      const selectedRows = [
        {
          id: laterId,
          canonical_type: "cycling",
          started_at: "2026-09-02T08:00:00Z",
          ...decisions[0],
        },
        {
          id: earlierId,
          canonical_type: "cycling",
          started_at: "2026-09-01T08:00:00Z",
          ...decisions[1],
        },
      ];
      // The decisions query reads the effective confirmed original from
      // v_activity_group but the manual type from raw activity_group, so
      // route it separately from the selected rows when a test needs the
      // effective and raw values to differ.
      const execute = vi.fn().mockImplementation((query) => {
        const compiledQuery = dialect.sqlToQuery(query);
        if (compiledQuery.sql.includes("effective_group.confirmed_recording_activity_id"))
          return Promise.resolve(effectiveDecisions ?? withUnknownLocalTimeContext(selectedRows));
        return Promise.resolve(withUnknownLocalTimeContext(selectedRows));
      });
      const repo = new ActivityRepository({ execute }, "user-1", "UTC");

      const result = await repo.mergeActivities([laterId, earlierId]);
      const calls = execute.mock.calls.map(([query]) => dialect.sqlToQuery(query));
      return {
        result,
        earlierId,
        laterId,
        decisionsQuery: calls.find((call) =>
          call.sql.includes("manual_merge_canonical_type::text"),
        ),
        groupUpdate: calls.find((call) =>
          call.sql.includes("UPDATE fitness.activity_group SET manual_merge"),
        ),
      };
    }

    it("mergeActivities persists no manual type for a same-type span merge without a stored decision", async () => {
      const { result, earlierId, laterId, decisionsQuery, groupUpdate } =
        await mergeSameTypeWithStoredDecisions([
          { confirmed_recording_activity_id: null, manual_merge_canonical_type: null },
          { confirmed_recording_activity_id: null, manual_merge_canonical_type: null },
        ]);

      expect(result.groupId).toBe(earlierId);
      expect(decisionsQuery?.params).toEqual(
        expect.arrayContaining([laterId, earlierId, "user-1"]),
      );
      expect(groupUpdate?.sql).toContain("confirmed_recording_activity_id = NULL");
      expect(groupUpdate?.sql).toContain("::fitness.canonical_activity_type");
      expect(groupUpdate?.params).toEqual([null, "user-1", earlierId]);
    });

    it("mergeActivities persists the retained type when a selected group has a manual type", async () => {
      const { result, earlierId, laterId, decisionsQuery, groupUpdate } =
        await mergeSameTypeWithStoredDecisions([
          { confirmed_recording_activity_id: null, manual_merge_canonical_type: "cycling" },
          { confirmed_recording_activity_id: null, manual_merge_canonical_type: null },
        ]);

      expect(result.groupId).toBe(earlierId);
      expect(decisionsQuery?.params).toEqual(
        expect.arrayContaining([laterId, earlierId, "user-1"]),
      );
      expect(groupUpdate?.sql).toContain("confirmed_recording_activity_id = NULL");
      expect(groupUpdate?.sql).toContain("::fitness.canonical_activity_type");
      expect(groupUpdate?.params).toEqual(["cycling", "user-1", earlierId]);
    });

    it("mergeActivities pins the retained type only when the effective confirmed original exists", async () => {
      const noStoredDecision = {
        confirmed_recording_activity_id: null,
        manual_merge_canonical_type: null,
      };
      // Raw stored decisions are empty, but the effective view row carries a
      // confirmed original, so the retained type is persisted as manual.
      const active = await mergeSameTypeWithStoredDecisions(
        [noStoredDecision, noStoredDecision],
        [
          {
            confirmed_recording_activity_id: "00000000-0000-4000-8000-000000000099",
            manual_merge_canonical_type: null,
          },
          noStoredDecision,
        ],
      );

      expect(active.result.groupId).toBe(active.earlierId);
      expect(active.decisionsQuery?.sql).toContain(
        "LEFT JOIN fitness.v_activity_group AS effective_group",
      );
      expect(active.decisionsQuery?.sql).toContain(
        "effective_group.confirmed_recording_activity_id",
      );
      expect(active.groupUpdate?.sql).toContain("::fitness.canonical_activity_type");
      expect(active.groupUpdate?.params).toEqual(["cycling", "user-1", active.earlierId]);

      // A raw stored confirmation the view no longer projects (inactive)
      // must not pin the type; the real-PostgreSQL case covers this shape too.
      const inactive = await mergeSameTypeWithStoredDecisions(
        [
          {
            confirmed_recording_activity_id: "00000000-0000-4000-8000-000000000099",
            manual_merge_canonical_type: null,
          },
          noStoredDecision,
        ],
        [noStoredDecision, noStoredDecision],
      );

      expect(inactive.groupUpdate?.params).toEqual([null, "user-1", inactive.earlierId]);
    });

    it("restoreProviderAbsent skips SQL when no activity ids are provided", async () => {
      const { repo, execute } = makeRepository([]);

      await expect(repo.restoreProviderAbsent([])).resolves.toEqual({
        restoredCount: 0,
        memberActivityIds: [],
      });

      expect(execute).not.toHaveBeenCalled();
    });

    it("restoreProviderAbsent deduplicates activity ids and clears provider tombstones", async () => {
      const { repo, execute } = makeRepository([{ id: "activity-id" }, { id: "other-id" }]);

      await expect(
        repo.restoreProviderAbsent(["activity-id", "activity-id", "other-id"]),
      ).resolves.toEqual({ restoredCount: 2, memberActivityIds: ["activity-id", "other-id"] });

      const sqlObject = execute.mock.calls[0]?.[0];
      const compiledQuery = dialect.sqlToQuery(sqlObject);
      expect(compiledQuery.sql).toContain("UPDATE fitness.activity");
      expect(compiledQuery.sql).toContain("provider_absent_at = NULL");
      expect(compiledQuery.sql).toContain("id IN");
      expect(compiledQuery.params).toEqual(
        expect.arrayContaining(["activity-id", "other-id", "user-1"]),
      );
    });
  });
});
