import { describe, expect, it, vi } from "vitest";
import { makeMockSensorStore } from "../routers/test-helpers.ts";
import {
  fetchDailySleepPerformanceNights,
  fetchSleepNights,
  listCanonicalSleepNights,
} from "./clickhouse-sleep-repository.ts";

describe("fetchDailySleepPerformanceNights", () => {
  it("reads daily sleep summary rows with full access params", async () => {
    const query = vi.fn().mockResolvedValue([
      {
        date: "2026-03-14",
        provider_id: "provider-a",
        source_name: "Apple Watch",
        source_providers: ["apple_health"],
        timezone: null,
        start_utc_offset_minutes: -420,
        end_utc_offset_minutes: -420,
        local_time_source: "provider_offset",
        started_at: "2026-03-13T22:00:00Z",
        ended_at: "2026-03-14T06:00:00Z",
        duration_minutes: 480,
        deep_minutes: 90,
        rem_minutes: 100,
        light_minutes: 260,
        awake_minutes: 30,
        efficiency_pct: 92,
        staging_available: true,
      },
    ]);

    const rows = await fetchDailySleepPerformanceNights({
      sensorStore: { query },
      userId: "user-1",
      endDate: "2026-03-15",
      days: 90,
      accessWindow: { kind: "full", paid: true, reason: "paid_grant" },
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]?.duration_minutes).toBe(480);
    expect(String(query.mock.calls[0]?.[1])).toContain("analytics.daily_sleep AS sleep FINAL");
    expect(String(query.mock.calls[0]?.[1])).toContain("AND sleep.is_deleted = 0");
    expect(String(query.mock.calls[0]?.[1])).not.toContain("accessStartDate");
    expect(query.mock.calls[0]?.[2]).toMatchObject({
      userId: "user-1",
      endDate: "2026-03-15",
      days: 90,
    });
  });

  it("passes limited access windows to the daily sleep query", async () => {
    const query = vi.fn().mockResolvedValue([]);

    await fetchDailySleepPerformanceNights({
      sensorStore: { query },
      userId: "user-1",
      endDate: "2026-03-15",
      days: 90,
      accessWindow: {
        kind: "limited",
        startDate: "2026-03-01",
        endDateExclusive: "2026-03-10",
      },
    });

    const queryText = String(query.mock.calls[0]?.[1]);
    expect(queryText).toContain("sleep.date >= toDate({accessStartDate:String})");
    expect(queryText).toContain("sleep.date < toDate({accessEndDateExclusive:String})");
    expect(query.mock.calls[0]?.[2]).toMatchObject({
      accessStartDate: "2026-03-01",
      accessEndDateExclusive: "2026-03-10",
    });
  });
});

describe("fetchSleepNights", () => {
  it("selects provenance fields from the stored daily sleep model", async () => {
    const query = vi.fn().mockResolvedValue([
      {
        date: "2026-03-14",
        provider_id: "whoop",
        source_name: "WHOOP 4.0",
        source_providers: ["whoop", "apple_health"],
        selected_session_id: "00000000-0000-4000-8000-000000001774",
        overlapping_sessions: [
          {
            session_id: "00000000-0000-4000-8000-000000001775",
            provider_id: "apple_health",
            source_name: "Apple Watch",
            source_providers: ["apple_health"],
            timezone: "America/Los_Angeles",
            start_utc_offset_minutes: -420,
            end_utc_offset_minutes: -420,
            local_time_source: "provider_timezone",
            started_at: "2026-03-13T23:30:00Z",
            ended_at: "2026-03-14T05:00:00Z",
            duration_minutes: 330,
          },
        ],
        started_at: "2026-03-13T22:00:00Z",
        ended_at: "2026-03-14T06:00:00Z",
        duration_minutes: 480,
        deep_minutes: 90,
        rem_minutes: 100,
        light_minutes: 260,
        awake_minutes: 30,
        efficiency_pct: 92,
        staging_available: true,
      },
    ]);

    const rows = await fetchSleepNights({
      sensorStore: { query },
      userId: "user-1",
      timezone: "UTC",
      endDate: "2026-03-15",
      days: 30,
    });

    const queryText = String(query.mock.calls[0]?.[1]);
    expect(queryText).toContain("analytics.daily_sleep AS sleep FINAL");
    expect(queryText).toContain("AND sleep.is_deleted = 0");
    expect(queryText).not.toContain("analytics.v_sleep");
    expect(queryText).toContain("source_name");
    expect(queryText).toContain("source_providers");
    expect(queryText).toContain("selected_session_id");
    expect(queryText).toContain("overlapping_sessions");
    expect(rows[0]).toMatchObject({
      provider_id: "whoop",
      source_name: "WHOOP 4.0",
      source_providers: ["whoop", "apple_health"],
      selected_session_id: "00000000-0000-4000-8000-000000001774",
      overlapping_sessions: [
        {
          session_id: "00000000-0000-4000-8000-000000001775",
          provider_id: "apple_health",
          source_name: "Apple Watch",
          source_providers: ["apple_health"],
          timezone: "America/Los_Angeles",
          start_utc_offset_minutes: -420,
          end_utc_offset_minutes: -420,
          local_time_source: "provider_timezone",
          started_at: "2026-03-13T23:30:00.000Z",
          ended_at: "2026-03-14T05:00:00.000Z",
          duration_minutes: 330,
        },
      ],
    });
  });

  it("defaults missing provenance fields to null and an empty list", async () => {
    const query = vi.fn().mockResolvedValue([
      {
        date: "2026-03-14",
        provider_id: "whoop",
        started_at: "2026-03-13T22:00:00Z",
        ended_at: "2026-03-14T06:00:00Z",
        duration_minutes: 480,
        deep_minutes: null,
        rem_minutes: null,
        light_minutes: null,
        awake_minutes: null,
        efficiency_pct: 92,
        staging_available: false,
      },
    ]);

    const rows = await fetchSleepNights({
      sensorStore: { query },
      userId: "user-1",
      timezone: "UTC",
      endDate: "2026-03-15",
      days: 30,
    });

    expect(rows[0]?.source_name).toBeNull();
    expect(rows[0]?.source_providers).toEqual([]);
    expect(rows[0]?.selected_session_id).toBeNull();
    expect(rows[0]?.overlapping_sessions).toEqual([]);
  });

  it("defaults null provenance fields to null and an empty list", async () => {
    const query = vi.fn().mockResolvedValue([
      {
        date: "2026-03-14",
        provider_id: "whoop",
        source_name: null,
        source_providers: null,
        started_at: "2026-03-13T22:00:00Z",
        ended_at: "2026-03-14T06:00:00Z",
        duration_minutes: 480,
        deep_minutes: null,
        rem_minutes: null,
        light_minutes: null,
        awake_minutes: null,
        efficiency_pct: 92,
        staging_available: false,
      },
    ]);

    const rows = await fetchSleepNights({
      sensorStore: { query },
      userId: "user-1",
      timezone: "UTC",
      endDate: "2026-03-15",
      days: 30,
    });

    expect(rows[0]?.source_name).toBeNull();
    expect(rows[0]?.source_providers).toEqual([]);
  });

  it("preserves ClickHouse empty nullable sleep values as null", async () => {
    const query = vi.fn().mockResolvedValue([
      {
        date: "2026-03-14",
        provider_id: "apple_health",
        started_at: "2026-03-13T22:00:00Z",
        ended_at: "2026-03-14T06:00:00Z",
        timezone: "",
        start_utc_offset_minutes: "",
        end_utc_offset_minutes: "",
        local_time_source: "unknown",
        duration_minutes: "",
        deep_minutes: "",
        rem_minutes: "",
        light_minutes: "",
        awake_minutes: "",
        efficiency_pct: "",
        staging_available: false,
      },
    ]);

    const rows = await fetchSleepNights({
      sensorStore: { query },
      userId: "user-1",
      timezone: "UTC",
      endDate: "2026-03-15",
      days: 30,
    });

    expect(rows[0]).toMatchObject({
      timezone: null,
      start_utc_offset_minutes: null,
      end_utc_offset_minutes: null,
      duration_minutes: null,
      deep_minutes: null,
      rem_minutes: null,
      light_minutes: null,
      awake_minutes: null,
      efficiency_pct: null,
    });
  });

  it("normalizes null nightly and nested overlap arrays", async () => {
    const baseRow = {
      date: "2026-03-14",
      provider_id: "whoop",
      started_at: "2026-03-13T22:00:00Z",
      ended_at: "2026-03-14T06:00:00Z",
      duration_minutes: 480,
      deep_minutes: null,
      rem_minutes: null,
      light_minutes: null,
      awake_minutes: null,
      efficiency_pct: 92,
      staging_available: false,
    };
    const query = vi
      .fn()
      .mockResolvedValueOnce([{ ...baseRow, overlapping_sessions: null }])
      .mockResolvedValueOnce([
        {
          ...baseRow,
          overlapping_sessions: [
            {
              session_id: "00000000-0000-4000-8000-000000001775",
              provider_id: "apple_health",
              source_providers: null,
              timezone: null,
              start_utc_offset_minutes: null,
              end_utc_offset_minutes: null,
              local_time_source: "unknown",
              started_at: new Date("2026-03-13T23:30:00Z"),
              ended_at: new Date("2026-03-14T05:00:00Z"),
              duration_minutes: null,
            },
          ],
        },
      ]);
    const input = {
      sensorStore: { query },
      userId: "user-1",
      timezone: "UTC",
      endDate: "2026-03-15",
      days: 30,
    } as const;

    const nullNightlyOverlaps = await fetchSleepNights(input);
    const nullNestedSources = await fetchSleepNights(input);

    expect(nullNightlyOverlaps[0]?.overlapping_sessions).toEqual([]);
    expect(nullNestedSources[0]?.overlapping_sessions).toEqual([
      expect.objectContaining({
        source_name: null,
        source_providers: [],
        started_at: "2026-03-13T23:30:00.000Z",
        ended_at: "2026-03-14T05:00:00.000Z",
      }),
    ]);
  });

  it("preserves full-history, ordering, limit, access, and query options", async () => {
    const query = vi.fn().mockResolvedValue([]);
    const queryOptions = { priority: "dashboard" as const };

    await fetchSleepNights({
      sensorStore: { query },
      userId: "user-1",
      timezone: "UTC",
      endDate: "2026-03-15",
      days: null,
      order: "desc",
      limit: 5,
      accessWindow: {
        kind: "limited",
        startDate: "2026-03-01",
        endDateExclusive: "2026-03-16",
      },
      queryOptions,
    });

    const queryText = String(query.mock.calls[0]?.[1]);
    expect(queryText).not.toContain("{days:UInt32}");
    expect(queryText).toContain("sleep.date >= toDate({accessStartDate:String})");
    expect(queryText).toContain("sleep.date < toDate({accessEndDateExclusive:String})");
    expect(queryText).toContain("ORDER BY sleep.date DESC");
    expect(queryText).toContain("LIMIT {limit:UInt32}");
    expect(query.mock.calls[0]?.[2]).toEqual({
      userId: "user-1",
      endDate: "2026-03-15",
      limit: 5,
      accessStartDate: "2026-03-01",
      accessEndDateExclusive: "2026-03-16",
    });
    expect(query.mock.calls[0]?.[3]).toBe(queryOptions);
  });
});

describe("listCanonicalSleepNights", () => {
  function episodeRow(overrides: Record<string, unknown> = {}) {
    return {
      selected_session_id: "primary",
      source_session_ids: ["primary", "alternate"],
      source_providers: ["whoop", "apple_health"],
      provider_id: "whoop",
      source_name: "WHOOP",
      started_at: "2026-04-10T22:00:00Z",
      ended_at: "2026-04-11T06:00:00Z",
      timezone: null,
      start_utc_offset_minutes: null,
      end_utc_offset_minutes: null,
      local_time_source: "unknown",
      is_nap: false,
      sleep_kind_recorded: true,
      duration_minutes: 480,
      efficiency_pct: 90,
      deep_minutes: 90,
      rem_minutes: 100,
      light_minutes: 250,
      awake_minutes: 40,
      staging_available: true,
      sleep_onset: null,
      source_members: [
        [
          "primary",
          "whoop",
          "WHOOP",
          null,
          null,
          null,
          "unknown",
          "2026-04-10T22:00:00Z",
          "2026-04-11T06:00:00Z",
          480,
        ],
        [
          "alternate",
          "apple_health",
          "Apple Watch",
          null,
          null,
          null,
          "unknown",
          "2026-04-10T23:30:00Z",
          "2026-04-11T05:00:00Z",
          330,
        ],
      ],
      ...overrides,
    };
  }

  it("keeps intersecting non-selected group members in overlapping_sessions", async () => {
    const sensorStore = makeMockSensorStore([episodeRow()]);
    const nights = await listCanonicalSleepNights({
      sensorStore,
      userId: "user-1",
      timezone: "UTC",
      endDate: "2026-04-10",
      days: 0,
    });

    expect(nights).toHaveLength(1);
    expect(nights[0]).toMatchObject({
      date: "2026-04-10",
      selected_session_id: "primary",
      duration_minutes: 480,
    });
    expect(nights[0]?.overlapping_sessions.map((session) => session.session_id)).toEqual([
      "alternate",
    ]);
    expect(nights[0]?.overlapping_sessions[0]).toMatchObject({
      provider_id: "apple_health",
      source_name: "Apple Watch",
      duration_minutes: 330,
      started_at: expect.stringContaining("2026-04-10T23:30:00"),
    });
  });

  it("drops invalid reversed intervals when choosing overlaps", async () => {
    const sensorStore = makeMockSensorStore([
      episodeRow({
        source_members: [
          [
            "primary",
            "whoop",
            "WHOOP",
            null,
            null,
            null,
            "unknown",
            "2026-04-10T22:00:00Z",
            "2026-04-11T06:00:00Z",
            480,
          ],
          [
            "reversed",
            "apple_health",
            "Apple Watch",
            null,
            null,
            null,
            "unknown",
            "2026-04-11T08:00:00Z",
            "2026-04-11T05:00:00Z",
            330,
          ],
        ],
      }),
    ]);
    const nights = await listCanonicalSleepNights({
      sensorStore,
      userId: "user-1",
      timezone: "UTC",
      endDate: "2026-04-10",
      days: 0,
    });

    expect(nights[0]?.overlapping_sessions).toEqual([]);
  });

  it("picks the longest duration then newest normalized start without a non-null assertion", async () => {
    const sensorStore = makeMockSensorStore([
      episodeRow({
        selected_session_id: "shortest",
        duration_minutes: 300,
        started_at: "2026-04-10T23:00:00Z",
      }),
      episodeRow({
        selected_session_id: "longest",
        duration_minutes: 500,
        started_at: "2026-04-10T21:00:00Z",
      }),
    ]);
    const nights = await listCanonicalSleepNights({
      sensorStore,
      userId: "user-1",
      timezone: "UTC",
      endDate: "2026-04-10",
      days: 0,
    });

    expect(nights[0]?.selected_session_id).toBe("longest");
  });
});
