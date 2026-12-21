import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import { routeMapPreview } from "../lib/map-preview.ts";
import { ActivityListRepository } from "./activity-list-repository.ts";
import { historyActivityListRowSchema } from "./activity-repository-schemas.ts";

function canonicalRow(row: Record<string, unknown>) {
  return {
    ...row,
    ...historyActivityListRowSchema.parse({
      canonical_type: "cycling",
      provider_type: "cycling",
      started_at: "2024-01-15T10:00:00.000Z",
      ended_at: null,
      name: null,
      provider_id: "test_provider",
      source_providers: [],
      avg_hr: null,
      max_hr: null,
      avg_power: null,
      distance_meters: null,
      total_count: 0,
      primary_canonical_type: null,
      timezone: null,
      start_utc_offset_minutes: null,
      end_utc_offset_minutes: null,
      local_time_source: "unknown",
      history_refresh_version: "1",
      active_member_activity_ids: [],
      ...row,
    }),
  };
}

const loggerMocks = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock("../logger.ts", () => ({ logger: { info: loggerMocks.info } }));
vi.mock("./activity-route-preview.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./activity-route-preview.ts")>()),
  getActivityMapReadiness: vi.fn().mockResolvedValue(new Map()),
}));

describe("ActivityListRepository", () => {
  const dialect = new PgDialect();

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
    overrides: {
      count?: number;
      queryResults?: Record<string, unknown>[][];
    } = {},
  ) {
    const execute = vi.fn().mockImplementation((query) => {
      const compiledQuery = dialect.sqlToQuery(query);
      if (compiledQuery.sql.includes("fitness.v_climbing_log_activity")) return Promise.resolve([]);
      if (compiledQuery.sql.includes("activity_device_observation")) return Promise.resolve([]);
      if (compiledQuery.sql.includes("count(*)::int AS activity_count")) {
        return Promise.resolve([{ activity_count: overrides.count ?? rows.length }]);
      }
      // PostgreSQL is only an ID authorization source for canonical serving.
      if (compiledQuery.sql.includes("membership_key")) {
        const ids =
          rows.length > 0
            ? rows.map((row) => String(row.id)).filter(Boolean)
            : ["00000000-0000-4000-8000-000000000001"];
        return Promise.resolve(ids.map((id) => ({ id, membership_key: `key-${id}` })));
      }
      return Promise.resolve([]);
    });
    // Typing the mock implementation gives `mock.calls` a precise tuple type,
    // so captured SQL/params can be asserted without unsafe `as` casts.
    const query = vi.fn(
      (
        _schema: unknown,
        sqlText: string,
        _params: Record<string, unknown> = {},
        _options?: { useMultipartParams?: boolean },
      ) => {
        if (sqlText.includes("count() AS activity_count")) {
          return Promise.resolve([{ activity_count: overrides.count ?? rows.length }]);
        }
        return Promise.resolve(rows.map(canonicalRow));
      },
    );
    for (const result of overrides.queryResults ?? []) {
      query.mockResolvedValueOnce(result.map(canonicalRow));
    }
    const sensorStore = {
      query,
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
    const repo = new ActivityListRepository({ execute }, "user-1", "UTC", undefined, sensorStore);
    return { repo, execute, sensorStore };
  }

  describe("list", () => {
    it("returns empty items when no data", async () => {
      const { repo } = makeRepository([]);
      const result = await repo.list({ days: 30, endDate: "2024-02-01", limit: 20, offset: 0 });
      expect(result.items).toEqual([]);
      expect(result.totalCount).toBe(0);
    });

    it("returns rows without summaries when the summary store has no data", async () => {
      const { repo } = makeRepository([
        {
          id: "abc-123",
          canonical_type: "cycling",
          provider_type: "road_cycling",
          started_at: "2024-01-15T10:00:00.000Z",
          ended_at: "2024-01-15T11:00:00.000Z",
          name: "Morning Ride",
          provider_id: "garmin",
          source_providers: ["garmin"],
          avg_hr: null,
          max_hr: null,
          avg_power: null,
          distance_meters: null,
          total_count: 1,
        },
      ]);
      const result = await repo.list({ days: 30, endDate: "2024-02-01", limit: 20, offset: 0 });
      expect(result.totalCount).toBe(1);
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toHaveProperty("id", "abc-123");
      expect(result.items[0]).toHaveProperty("distance_state", {
        status: "missing",
        reason: "Distance not recorded",
      });
    });

    it("returns items and totalCount", async () => {
      const { repo } = makeRepository([
        {
          id: "abc-123",
          canonical_type: "cycling",
          provider_type: "road_cycling",
          started_at: "2024-01-15T10:00:00.000Z",
          ended_at: "2024-01-15T11:00:00.000Z",
          name: "Morning Ride",
          provider_id: "garmin",
          source_providers: ["garmin"],
          avg_hr: 140,
          max_hr: 175,
          avg_power: 200,
          distance_meters: 30000,
          total_count: 5,
        },
      ]);
      const result = await repo.list({ days: 30, endDate: "2024-02-01", limit: 20, offset: 0 });
      expect(result.totalCount).toBe(5);
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).not.toHaveProperty("total_count");
      expect(result.items[0]).toHaveProperty("id", "abc-123");
      expect(result.items[0]).toHaveProperty("raw_type", "road_cycling");
    });

    it("serializes every unavailable sensor field as null while hydration is pending", async () => {
      const { repo } = makeRepository([
        {
          id: "pending-hydration",
          canonical_type: "cycling",
          provider_type: "indoor_cycling",
          started_at: "2024-01-15T10:00:00.000Z",
          ended_at: "2024-01-15T11:00:00.000Z",
          name: "Power Zone Ride",
          provider_id: "peloton",
          source_providers: ["peloton"],
          avg_hr: null,
          max_hr: null,
          avg_power: null,
          distance_meters: null,
          elevation_gain_m: null,
          total_count: 1,
        },
      ]);

      const result = await repo.list({ days: 30, endDate: "2024-02-01", limit: 20, offset: 0 });

      expect(result.items[0]).toMatchObject({
        avg_hr: null,
        max_hr: null,
        avg_power: null,
        max_power: null,
        avg_speed: null,
        max_speed: null,
        avg_cadence: null,
        total_distance: null,
        distance_meters: null,
        elevation_gain_m: null,
        elevation_loss_m: null,
        sample_count: null,
        location: null,
      });
    });

    it.each(["list", "search", "listRange"] as const)(
      "passes %s rows through summary enrichment",
      async (reader) => {
        const { repo, sensorStore } = makeRepository([
          {
            id: "stable-group-id",
            canonical_type: "running",
            started_at: "2024-01-15T10:00:00.000Z",
            ended_at: "2024-01-15T11:00:00.000Z",
            name: "Morning Run",
            provider_id: "strava",
            source_providers: ["strava"],
            member_activity_ids: ["clickhouse-row-id", "provider-row-id"],
            avg_hr: null,
            max_hr: null,
            avg_power: null,
            distance_meters: null,
            total_count: 1,
          },
        ]);
        sensorStore.getActivitySummaries.mockResolvedValueOnce([
          {
            activity_id: "stable-group-id",
            avg_hr: 145,
            max_hr: 171,
            avg_power: 220,
            max_power: 450,
            avg_speed: 8,
            max_speed: 13,
            avg_cadence: 82,
            total_distance: 5000,
            elevation_gain_m: 120,
            elevation_loss_m: 90,
            sample_count: 3600,
            centroid_lat: 37.7749,
            centroid_lng: -122.4194,
          },
        ]);

        const item =
          reader === "list"
            ? (await repo.list({ days: 30, endDate: "2024-02-01", limit: 20, offset: 0 })).items[0]
            : reader === "search"
              ? (await repo.search({ startDate: "2024-01-01", endDate: "2024-02-01" })).items[0]
              : (await repo.listRange("2024-01-01", "2024-02-01"))[0];

        expect(sensorStore.getActivitySummaries).toHaveBeenCalledExactlyOnceWith(
          ["stable-group-id"],
          {
            history: {
              userId: "user-1",
              entries: [{ id: "stable-group-id", refreshVersion: "1" }],
            },
          },
        );
        expect(item).toMatchObject({ max_speed: 13 });
        expect(item).toMatchObject({
          id: "stable-group-id",
          avg_hr: 145,
          distance_meters: 5000,
          elevation_gain_m: 120,
          elevation_state: { status: "available" },
          location: {
            kind: "recorded_gps",
            centroidLat: 37.7749,
            centroidLng: -122.4194,
            mapPreview: routeMapPreview([{ lat: 37.7749, lng: -122.4194 }]),
          },
        });
        expect(item).not.toHaveProperty("member_activity_ids");
      },
    );

    it("selects canonical members and display fields from the ClickHouse projection", async () => {
      const { repo, sensorStore } = makeRepository([]);
      await repo.list({ days: 30, endDate: "2024-02-01", limit: 20, offset: 0 });
      const canonicalQuery = sensorStore.query.mock.calls[0]?.[1];
      expect(canonicalQuery).toContain("analytics.deduped_activities");
      expect(canonicalQuery).toContain("activity.member_activity_ids AS member_activity_ids");
      expect(canonicalQuery).toContain("count() OVER () AS total_count");
    });

    it("applies the original UTC rolling lower bound only to canonical reads", async () => {
      const { repo, execute, sensorStore } = makeRepository([]);

      await repo.list({ days: 30, endDate: "2024-02-01", limit: 20, offset: 0 });

      const pgQuery = dialect.sqlToQuery(execute.mock.calls[0]?.[0]);
      expect(pgQuery.sql).not.toContain("a.started_at >");
      expect(pgQuery.sql).toContain("encode(");
      const canonicalQuery = sensorStore.query.mock.calls[0]?.[1];
      const canonicalParams = sensorStore.query.mock.calls[0]?.[2] ?? {};
      expect(canonicalQuery).toContain(
        "activity.started_at > parseDateTime64BestEffort({windowStart:String}, 6, 'UTC')",
      );
      expect(canonicalParams.windowStart).toBe("2024-01-02");
    });

    it("fences canonical rows by the live group membership fingerprint", async () => {
      const { repo, sensorStore } = makeRepository([]);

      await repo.list({ days: 30, endDate: "2024-02-01", limit: 20, offset: 0 });

      const canonicalQuery = sensorStore.query.mock.calls[0]?.[1];
      const canonicalParams = sensorStore.query.mock.calls[0]?.[2] ?? {};
      expect(canonicalQuery).toContain("lower(hex(SHA256(concat(");
      expect(canonicalQuery).toContain(
        "arraySort(member -> toString(member), activity.active_member_activity_ids)",
      );
      expect(canonicalQuery).toContain("activity.member_activity_ids AS member_activity_ids");
      expect(canonicalParams.membershipKeys).toEqual(["key-00000000-0000-4000-8000-000000000001"]);
    });

    it("emits explicit UTC timestamps and one UUID-text tie ordering", async () => {
      const { repo, sensorStore } = makeRepository([]);

      await repo.list({ days: 30, endDate: "2024-02-01", limit: 20, offset: 0 });

      const canonicalQuery = sensorStore.query.mock.calls[0]?.[1];
      expect(canonicalQuery).toContain("%Y-%m-%dT%H:%i:%s.%fZ");
      expect(canonicalQuery).toContain("ORDER BY sort_started_at DESC, id DESC");
      expect(canonicalQuery).not.toContain("ORDER BY activity.started_at");
    });

    it("omits selected-range lower-bound filters when days is null", async () => {
      const { repo, sensorStore } = makeRepository([]);

      await repo.list({ days: null, endDate: "2024-02-01", limit: 20, offset: 0 });

      const canonicalQuery = sensorStore.query.mock.calls[0]?.[1];
      expect(canonicalQuery).not.toContain("{windowStart:String}");
      expect(canonicalQuery).toContain("analytics.deduped_activities");
    });

    it("returns empty first pages without stale-view self-healing", async () => {
      const { repo, execute, sensorStore } = makeRepository([]);
      const result = await repo.list({ days: 30, endDate: "2024-02-01", limit: 20, offset: 0 });
      expect(result.totalCount).toBe(0);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(sensorStore.query).toHaveBeenCalledTimes(1);
    });

    it("skips staleness check on non-first pages", async () => {
      const { repo, execute, sensorStore } = makeRepository([]);
      await repo.list({ days: 30, endDate: "2024-02-01", limit: 20, offset: 20 });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(sensorStore.query).toHaveBeenCalledTimes(1);
    });

    it("builds the activityTypes filter in ClickHouse when provided", async () => {
      const { repo, sensorStore } = makeRepository([]);
      await repo.list({
        days: 30,
        endDate: "2024-02-01",
        limit: 20,
        offset: 20,
        activityTypes: ["cycling", "running"],
      });
      const canonicalQuery = sensorStore.query.mock.calls[0]?.[1];
      const canonicalParams = sensorStore.query.mock.calls[0]?.[2] ?? {};
      expect(canonicalQuery).toContain(
        "has({activityTypes:Array(String)}, activity.canonical_type)",
      );
      expect(canonicalParams.activityTypes).toEqual(["cycling", "running"]);
    });

    it("does not include an activityTypes filter when not provided", async () => {
      const { repo, sensorStore } = makeRepository([]);
      await repo.list({ days: 30, endDate: "2024-02-01", limit: 20, offset: 0 });
      const canonicalQuery = sensorStore.query.mock.calls[0]?.[1];
      expect(canonicalQuery).not.toContain("has({activityTypes:Array(String)}");
    });

    it("does not filter when activityTypes is an empty list", async () => {
      const { repo, sensorStore } = makeRepository([]);
      await repo.list({
        days: 30,
        endDate: "2024-02-01",
        limit: 20,
        offset: 0,
        activityTypes: [],
      });
      const canonicalQuery = sensorStore.query.mock.calls[0]?.[1];
      expect(canonicalQuery).not.toContain("has({activityTypes:Array(String)}");
    });

    it("extracts totalCount from single result row", async () => {
      const { repo } = makeRepository([
        {
          id: "abc-1",
          canonical_type: "running",
          started_at: "2024-01-15T10:00:00.000Z",
          ended_at: "2024-01-15T11:00:00.000Z",
          name: "Run",
          provider_id: "garmin",
          source_providers: ["garmin"],
          avg_hr: 140,
          max_hr: 175,
          avg_power: null,
          distance_meters: 10000,
          total_count: 1,
        },
      ]);
      const result = await repo.list({ days: 30, endDate: "2024-02-01", limit: 20, offset: 0 });
      expect(result.totalCount).toBe(1);
      expect(result.items).toHaveLength(1);
    });

    it("requires a ClickHouse store for history reads", async () => {
      const repo = new ActivityListRepository({ execute: vi.fn() }, "user-1", "UTC");
      await expect(
        repo.list({ days: 30, endDate: "2024-02-01", limit: 20, offset: 0 }),
      ).rejects.toThrow("Activity history requires a ClickHouse store");
    });
  });

  describe("search and listRange", () => {
    it.each([true, false])(
      "marks preparation on both result paths (compact %s)",
      async (compact) => {
        const { repo, sensorStore } = makeRepository(searchRows(1, [15]));
        const timing: import("./activity-list-repository.ts").ActivitySearchTiming = {};
        if (!compact) {
          sensorStore.getActivitySummaries.mockImplementationOnce(() => {
            expect(timing.prepareAt).toEqual(expect.any(Number));
            return Promise.resolve([]);
          });
        }
        await repo.search(
          { startDate: "2024-01-01", endDate: "2024-01-31", limit: 1, compact },
          timing,
        );
        expect(timing).toEqual({ prepareAt: expect.any(Number) });
        if (compact) {
          expect(sensorStore.getActivitySummaries).not.toHaveBeenCalled();
        } else {
          expect(sensorStore.getActivitySummaries).toHaveBeenCalledOnce();
        }
      },
    );
    it("marks both boundaries of the extra lookup", async () => {
      const { repo } = makeRepository([], { queryResults: [[], []] });
      const timing: import("./activity-list-repository.ts").ActivitySearchTiming = {};
      await expect(
        repo.search(
          {
            startDate: "2024-01-01",
            endDate: "2024-01-31",
            limit: 1,
            cursor: "00000000-0000-4000-8000-000000000099",
          },
          timing,
        ),
      ).rejects.toThrow("The cursor does not match");
      expect(timing).toEqual({
        prepareAt: expect.any(Number),
        validationAt: expect.any(Number),
        validatedAt: expect.any(Number),
      });
    });
    it("search returns the public distance state for a missing measurement", async () => {
      const { repo, sensorStore } = makeRepository([
        {
          id: "search-activity",
          canonical_type: "running",
          started_at: "2024-01-15T10:00:00.000Z",
          ended_at: "2024-01-15T11:00:00.000Z",
          name: "Morning Run",
          provider_id: "garmin",
          source_providers: ["garmin"],
          avg_hr: null,
          max_hr: null,
          avg_power: null,
          distance_meters: null,
          total_count: 1,
        },
      ]);

      const result = await repo.search({
        startDate: "2024-01-01",
        endDate: "2024-01-31",
        query: "Morning",
        limit: 20,
      });

      expect(result).toEqual({
        totalCount: 1,
        nextCursor: null,
        items: [
          expect.objectContaining({
            id: "search-activity",
            distance_meters: null,
            distance_state: {
              status: "missing",
              reason: "Distance not recorded",
            },
          }),
        ],
      });
      expect(result.items[0]).not.toHaveProperty("total_count");
      const canonicalParams = sensorStore.query.mock.calls[0]?.[2] ?? {};
      expect(canonicalParams.queryPattern).toBe("%Morning%");
      expect(canonicalParams.limit).toBe(21);
    });

    it("escapes wildcard characters in search text", async () => {
      const { repo, sensorStore } = makeRepository([]);
      await repo.search({
        startDate: "2024-01-01",
        endDate: "2024-01-31",
        query: "%_\\",
        limit: 20,
      });
      const canonicalParams = sensorStore.query.mock.calls[0]?.[2] ?? {};
      expect(canonicalParams.queryPattern).toBe("%\\%\\_\\\\%");
    });

    it("listRange preserves a recorded zero and emits an available distance state", async () => {
      const { repo, sensorStore } = makeRepository([
        {
          id: "zero-distance-activity",
          canonical_type: "strength",
          started_at: "2024-01-15T10:00:00.000Z",
          ended_at: "2024-01-15T11:00:00.000Z",
          name: "Strength Session",
          provider_id: "garmin",
          source_providers: ["garmin"],
          avg_hr: null,
          max_hr: null,
          avg_power: null,
          distance_meters: 0,
          elevation_gain_m: 0,
          total_count: 1,
        },
      ]);

      const result = await repo.listRange("2024-01-01", "2024-01-31", ["strength"]);

      expect(result).toEqual([
        expect.objectContaining({
          id: "zero-distance-activity",
          distance_meters: 0,
          distance_state: { status: "available" },
          elevation_gain_m: 0,
          elevation_state: { status: "available" },
        }),
      ]);
      expect(result[0]).not.toHaveProperty("total_count");
      const canonicalParams = sensorStore.query.mock.calls[0]?.[2] ?? {};
      expect(canonicalParams.activityTypes).toEqual(["strength"]);
    });

    it("does not add a type filter to listRange for an empty list", async () => {
      const { repo, sensorStore } = makeRepository([]);

      await repo.listRange("2024-01-01", "2024-01-31", []);

      const canonicalQuery = sensorStore.query.mock.calls[0]?.[1];
      expect(canonicalQuery).not.toContain("has({activityTypes:Array(String)}");
    });

    it("returns compact search results without hydrating summaries", async () => {
      const { repo, sensorStore } = makeRepository(searchRows(2, [15, 14]));
      const result = await repo.search({
        startDate: "2024-01-01",
        endDate: "2024-01-31",
        limit: 1,
        compact: true,
      });

      expect(result.items).toEqual([
        expect.objectContaining({
          id: "activity-1",
          location: null,
          distance_state: { status: "missing", reason: "Distance not recorded" },
        }),
      ]);
      expect(result.nextCursor).toBe("activity-1");
      expect(result.totalCount).toBe(2);
      expect(sensorStore.getActivitySummaries).not.toHaveBeenCalled();
      expect(sensorStore.query).toHaveBeenCalledTimes(1);
    });

    it("returns a null cursor when a search page exactly matches the limit", async () => {
      const { repo, sensorStore } = makeRepository(searchRows(2, [15, 14]));
      const result = await repo.search({
        startDate: "2024-01-01",
        endDate: "2024-01-31",
        limit: 2,
        compact: true,
      });

      expect(result.items.map((item) => item.id)).toEqual(["activity-1", "activity-2"]);
      expect(result.nextCursor).toBeNull();
      expect(result.totalCount).toBe(2);
      expect(sensorStore.query).toHaveBeenCalledTimes(1);
    });

    it("returns the original total for an exhausted page with a valid cursor", async () => {
      const fallback = withUnknownLocalTimeContext(
        searchRows(7, [15]).map((row) => ({ ...row, cursor_found: true })),
      );
      const { repo, execute, sensorStore } = makeRepository([], {
        queryResults: [[], fallback],
      });
      const cursor = "00000000-0000-0000-0000-000000000099";
      const result = await repo.search({
        startDate: "2024-01-01",
        endDate: "2024-01-31",
        limit: 20,
        compact: true,
        cursor,
        canonicalType: "running",
      });

      expect(result).toEqual({ items: [], totalCount: 7, nextCursor: null });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(sensorStore.query).toHaveBeenCalledTimes(2);
      const firstParams = sensorStore.query.mock.calls[0]?.[2] ?? {};
      const fallbackParams = sensorStore.query.mock.calls[1]?.[2] ?? {};
      expect(firstParams.cursor).toBe(cursor);
      expect(firstParams.canonicalType).toBe("running");
      expect(firstParams.limit).toBe(21);
      expect(fallbackParams.validateCursor).toBe(cursor);
      expect(fallbackParams.limit).toBe(1);
    });

    it.each([
      { fallback: [] },
      {
        fallback: withUnknownLocalTimeContext(
          searchRows(2, [15]).map((row) => ({ ...row, cursor_found: false })),
        ),
      },
    ])("reports a cursor that is no longer in the filtered range", async ({ fallback }) => {
      const { repo, execute } = makeRepository([], { queryResults: [[], fallback] });

      await expect(
        repo.search({
          startDate: "2024-01-01",
          endDate: "2024-01-31",
          limit: 2,
          compact: true,
          cursor: "00000000-0000-4000-8000-000000000099",
        }),
      ).rejects.toThrow("The cursor does not match this activity search");
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it("normalizes uppercase UUID cursors before comparing them", async () => {
      const { repo, sensorStore } = makeRepository(searchRows(2, [15, 14]));

      await repo.search({
        startDate: "2024-01-01",
        endDate: "2024-01-31",
        limit: 20,
        compact: true,
        cursor: "00000000-0000-4000-8000-0000000000AB",
      });

      const canonicalParams = sensorStore.query.mock.calls[0]?.[2] ?? {};
      expect(canonicalParams.cursor).toBe("00000000-0000-4000-8000-0000000000ab");
    });

    it("batches hydration for unbounded listRange reads", async () => {
      const rows = searchRows(
        1001,
        Array.from({ length: 1001 }, (_, index) => index + 1),
      );
      const { repo, sensorStore } = makeRepository(rows);

      const items = await repo.listRange("2024-01-01", "2024-12-31");

      expect(items).toHaveLength(1001);
      expect(sensorStore.getActivitySummaries).toHaveBeenCalledTimes(2);
      expect(sensorStore.getActivitySummaries.mock.calls[0]?.[0]).toHaveLength(1000);
      expect(sensorStore.getActivitySummaries.mock.calls[1]?.[0]).toHaveLength(1);
    });

    it("chunks large authorization sets into multipart array parameters", async () => {
      const rows = Array.from({ length: 1001 }, (_, index) => ({
        id: `activity-${index + 1}`,
        canonical_type: "running",
        started_at: "2024-01-15T10:00:00.000Z",
        ended_at: "2024-01-15T11:00:00.000Z",
        name: "Run",
        provider_id: "garmin",
        source_providers: ["garmin"],
        avg_hr: null,
        max_hr: null,
        avg_power: null,
        distance_meters: null,
        elevation_gain_m: null,
        total_count: 1001,
      }));
      const { repo, sensorStore } = makeRepository(rows);

      await repo.listRange("2024-01-01", "2024-12-31");

      const [queryCall] = sensorStore.query.mock.calls;
      const sqlText = queryCall?.[1] ?? "";
      const params = queryCall?.[2] ?? {};
      expect(sqlText).toContain("arrayConcat(");
      expect(sqlText).toContain("{activityIds0:Array(UUID)}");
      expect(sqlText).toContain("{activityIds1:Array(UUID)}");
      expect(params.activityIds0).toHaveLength(1000);
      expect(params.activityIds1).toHaveLength(1);
      expect(queryCall?.[3]).toEqual({ useMultipartParams: true });
    });
  });

  describe("countVisibleInWindow", () => {
    it("countVisibleInWindow counts rows in v_activity", async () => {
      const { repo, execute } = makeRepository([], { count: 4 });

      const count = await repo.countVisibleInWindow({ days: 30 });

      expect(count).toBe(4);
      const compiledQuery = dialect.sqlToQuery(execute.mock.calls[0]?.[0]);
      expect(compiledQuery.sql).toContain("FROM fitness.v_activity");
    });

    it("does not add a canonical type filter for an empty list", async () => {
      const { repo, execute } = makeRepository([], { count: 4 });

      await repo.countVisibleInWindow({ days: 30, activityTypes: [] });

      const compiledQuery = dialect.sqlToQuery(execute.mock.calls[0]?.[0]);
      expect(compiledQuery.sql).not.toContain("canonical_type IN");
    });

    it("countVisibleInWindow applies finite lower-bound filters", async () => {
      const { repo, execute } = makeRepository([], { count: 4 });

      await repo.countVisibleInWindow({ days: 30 });

      const compiledQuery = dialect.sqlToQuery(execute.mock.calls[0]?.[0]);
      expect(compiledQuery.sql).toContain(
        "started_at > CURRENT_TIMESTAMP - $2::int * INTERVAL '1 day'",
      );
      expect(compiledQuery.params).toEqual(expect.arrayContaining(["user-1", 30]));
    });

    it("countVisibleInWindow omits lower-bound filters for unbounded ranges", async () => {
      const { repo, execute } = makeRepository([], { count: 4 });

      await repo.countVisibleInWindow({
        days: null,
        activityTypes: ["cycling"],
        requireEndedAt: true,
        accessWindow: {
          kind: "limited",
          paid: false,
          reason: "trial",
          startDate: "2024-01-01",
          endDateExclusive: "2024-02-01",
        },
      });

      const compiledQuery = dialect.sqlToQuery(execute.mock.calls[0]?.[0]);
      expect(compiledQuery.sql).toContain("FROM fitness.v_activity");
      expect(compiledQuery.sql).not.toContain("CURRENT_TIMESTAMP -");
      expect(compiledQuery.sql).toContain("AND ended_at IS NOT NULL");
      expect(compiledQuery.sql).toContain("AND canonical_type IN");
      expect(compiledQuery.sql).toContain(
        "AND started_at >= (CAST($3::date AS timestamp without time zone) AT TIME ZONE $4)",
      );
      expect(compiledQuery.sql).toContain(
        "AND started_at < (CAST($5::date AS timestamp without time zone) AT TIME ZONE $6)",
      );
      expect(compiledQuery.params).toEqual([
        "user-1",
        "cycling",
        "2024-01-01",
        "UTC",
        "2024-02-01",
        "UTC",
      ]);
    });
  });
});

function searchRows(totalCount: number, days: number[]) {
  return days.map((day, index) => ({
    id: `activity-${index + 1}`,
    canonical_type: "running",
    started_at: `2024-01-${String(day).padStart(2, "0")}T10:00:00.000Z`,
    ended_at: `2024-01-${String(day).padStart(2, "0")}T11:00:00.000Z`,
    name: "Run",
    provider_id: "garmin",
    source_providers: ["garmin"],
    avg_hr: null,
    max_hr: null,
    avg_power: null,
    distance_meters: null,
    elevation_gain_m: null,
    total_count: totalCount,
  }));
}
