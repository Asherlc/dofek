import { buildSleepEpisodeAnalysisSelectSql } from "dofek/db/clickhouse-sleep-episodes";
import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { makeMockSensorStore } from "../routers/test-helpers.ts";
import {
  analysisLocalClock,
  analysisTimezoneSchema,
  listSleepEpisodes,
  utcMicros,
} from "./sleep-episode-analysis.ts";

function row(overrides: Record<string, unknown> = {}) {
  return {
    selected_session_id: "sleep-1",
    source_session_ids: ["raw-1"],
    source_providers: ["oura"],
    provider_id: "oura",
    source_name: "Oura Ring",
    started_at: "2026-03-10T05:00:00.000Z",
    ended_at: "2026-03-10T12:30:00.000Z",
    timezone: "America/New_York",
    start_utc_offset_minutes: -300,
    end_utc_offset_minutes: -240,
    local_time_source: "provider_timezone",
    is_nap: false,
    sleep_kind_recorded: true,
    duration_minutes: 450,
    efficiency_pct: 91,
    deep_minutes: 90,
    rem_minutes: 110,
    light_minutes: 210,
    awake_minutes: 40,
    staging_available: true,
    sleep_onset: null,
    ...overrides,
  };
}

/** Runs the production Zod schema over genuine SQL-shaped rows instead of bypassing parsing. */
function makeSchemaParsingStore(rawRows: unknown[]) {
  return {
    async query<TSchema extends z.ZodType>(schema: TSchema): Promise<z.infer<TSchema>[]> {
      return rawRows.map((raw) => schema.parse(raw));
    },
  };
}

describe("analysisTimezoneSchema", () => {
  it("accepts IANA zones and rejects offsets/invalid zones", () => {
    expect(analysisTimezoneSchema.parse("America/Los_Angeles")).toBe("America/Los_Angeles");
    expect(() => analysisTimezoneSchema.parse("+02:00")).toThrow();
    expect(() => analysisTimezoneSchema.parse("Mars/Olympus")).toThrow();
  });
});

describe("analysisLocalClock", () => {
  it("formats in the provided IANA timezone", () => {
    expect(analysisLocalClock("2026-03-10T05:00:00.000Z", "America/New_York")).toEqual({
      date: "2026-03-10",
      time: "01:00:00",
    });
  });

  it("formats shifted instants in UTC when an offset is supplied", () => {
    expect(analysisLocalClock("2026-03-10T05:00:00.000Z", "ignored", -300)).toEqual({
      date: "2026-03-10",
      time: "00:00:00",
    });
  });
});

describe("utcMicros", () => {
  it("adds only sub-millisecond digits so Date.parse milliseconds are not double-counted", () => {
    const wholeSecond = "2026-04-10T22:00:00Z";
    expect(utcMicros("2026-04-10T22:00:00.123456Z") - utcMicros(wholeSecond)).toBe(123456);
    expect(utcMicros("2026-04-10T22:00:00.000001Z") - utcMicros(wholeSecond)).toBe(1);
  });

  it("orders timestamps finer than a millisecond", () => {
    expect(utcMicros("2026-04-10T22:00:00Z")).toBeLessThan(
      utcMicros("2026-04-10T22:00:00.000001Z"),
    );
  });
});

describe("listSleepEpisodes", () => {
  it("queries with bindings and defaults providers/includeNaps", async () => {
    const store = makeMockSensorStore([row()]);
    const episodes = await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-03-09",
      endDate: "2026-03-11",
      profileTimezone: "UTC",
    });

    expect(store.query).toHaveBeenCalledOnce();
    const [schema, sqlText, params] = vi.mocked(store.query).mock.calls[0] ?? [];
    expect(schema).toBeDefined();
    expect(sqlText).toContain("FROM (");
    expect(sqlText).toContain("WHERE {includeNaps:Bool} OR NOT is_nap");
    expect(sqlText).toContain("SETTINGS enable_materialized_cte = 1");
    expect(params).toEqual({
      userId: "user-1",
      startDate: "2026-03-09",
      endDate: "2026-03-11",
      providers: [],
      includeNaps: false,
    });
    expect(episodes).toHaveLength(1);
  });

  it("binds access scope and analyzes in the access timezone when access is given", async () => {
    const store = makeMockSensorStore([]);
    await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-03-09",
      endDate: "2026-03-11",
      profileTimezone: "UTC",
      access: {
        startDate: "2026-03-01",
        endDate: "2026-03-31",
        timezone: "Asia/Tokyo",
      },
    });
    const [, , params] = vi.mocked(store.query).mock.calls[0] ?? [];
    expect(params).toEqual({
      userId: "user-1",
      startDate: "2026-03-09",
      endDate: "2026-03-11",
      providers: [],
      includeNaps: false,
      analysisTimezone: "Asia/Tokyo",
      accessStartDate: "2026-03-01",
      accessEndDate: "2026-03-31",
    });
  });

  it("maps episodes using the access timezone over the input timezone", async () => {
    const store = makeMockSensorStore([row({ timezone: null, local_time_source: "unknown" })]);
    const [episode] = await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-03-10",
      endDate: "2026-03-11",
      profileTimezone: "UTC",
      alignToProfileTimezone: true,
      access: {
        startDate: "2026-03-01",
        endDate: "2026-03-31",
        timezone: "Asia/Tokyo",
      },
    });
    expect(episode?.timing.display_timezone).toBe("Asia/Tokyo");
    expect(episode?.timing.local_start_date).toBe("2026-03-10");
  });

  it("scopes access reads without changing the canonical summary ranking", async () => {
    const base = {
      userId: "u",
      startDate: "2026-03-09",
      endDate: "2026-03-11",
      profileTimezone: "UTC",
    };
    const without = makeMockSensorStore([]);
    await listSleepEpisodes(without, base);
    const withAccess = makeMockSensorStore([]);
    await listSleepEpisodes(withAccess, {
      ...base,
      access: { startDate: "2026-03-01", endDate: "2026-03-31", timezone: "UTC" },
    });
    const sqlOf = (store: typeof without) => String(vi.mocked(store.query).mock.calls[0]?.[1]);
    const ordinarySql = buildSleepEpisodeAnalysisSelectSql(false);
    const accessSql = buildSleepEpisodeAnalysisSelectSql(true);
    expect(ordinarySql).not.toBe(accessSql);
    expect(accessSql).toContain("BETWEEN {accessStartDate:String} AND {accessEndDate:String}");
    expect(sqlOf(without)).toContain(ordinarySql);
    expect(sqlOf(withAccess)).toContain(accessSql);
    for (const sql of [ordinarySql, accessSql]) {
      expect(sql).toContain("ORDER BY ranked.priority ASC, toString(ranked.id) ASC");
      expect(sql).not.toContain("ranked.provider_id = 'polar' AND ranked.ended_at");
    }
  });

  it("keeps ordinary bounded and all-time SQL unchanged when the whole-island flag is off", () => {
    const bounded = buildSleepEpisodeAnalysisSelectSql(false, true, false, false);
    const allTime = buildSleepEpisodeAnalysisSelectSql(false, false, false, false);

    for (const sql of [bounded, allTime]) {
      expect(sql).not.toContain("ifNull(started_at >= (");
      expect(sql).not.toContain("addHours(toDateTime({startDate:String}");
      expect(sql).toContain("FROM ranked_islands AS left_sleep");
      expect(sql).toMatch(/FROM ranked_islands\s+GROUP BY island/);
    }
    expect(bounded).toContain(
      "coalesce(ended_at, started_at) >= subtractDays(toDateTime({startDate:String}, 'UTC'), 2)",
    );
    expect(allTime).not.toContain("subtractDays(toDateTime({startDate:String}");
  });

  it("bounds a chart read by the last whole island that reaches its first day", () => {
    const sql = buildSleepEpisodeAnalysisSelectSql(false, true, true, true);

    expect(sql).toContain("ifNull(started_at >= (");
    expect(sql).toContain("started_at <= addHours(toDateTime({startDate:String}, 'UTC'), 6)");
    expect(sql).toContain("previous_effective_end");
    expect(sql).toContain("ORDER BY started_at, toString(id)");
    expect(sql).toContain("ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING");
    expect(sql).not.toContain("subtractDays(toDateTime({startDate:String}, 'UTC'), 2)");
    expect(sql).not.toContain("WHERE island IN (");
    expect(sql).toContain("FROM ranked_islands AS left_sleep");
    expect(sql).toContain("INNER JOIN ranked_islands AS right_sleep");
    expect(sql).toMatch(/FROM ranked_islands\s+GROUP BY island/);
  });

  it("ignores the whole-island flag when there is no lower bound", async () => {
    const store = makeMockSensorStore([]);
    await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: null,
      endDate: "2026-03-11",
      profileTimezone: "UTC",
      keepWholeIslands: true,
    });

    const sql = String(vi.mocked(store.query).mock.calls[0]?.[1]);
    expect(sql).not.toContain("ifNull(started_at >= (");
    expect(sql).not.toContain("addHours(toDateTime({startDate:String}");
  });

  it("applies the chart entitlement to the whole-island candidate scan too", () => {
    const sql = buildSleepEpisodeAnalysisSelectSql(true, true, true, true);

    expect(sql.match(/toDate\(started_at - INTERVAL 6 HOUR\)/g)).toHaveLength(2);
    expect(
      sql.match(
        /BETWEEN toDate\(\{accessStartDate:String\}\) AND toDate\(\{accessEndDate:String\}\)/g,
      ),
    ).toHaveLength(2);
  });

  it("ignores the whole-island flag when the date basis is not chart", async () => {
    const store = makeMockSensorStore([]);
    await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-03-01",
      endDate: "2026-03-11",
      profileTimezone: "UTC",
      keepWholeIslands: true,
    });

    const sql = String(vi.mocked(store.query).mock.calls[0]?.[1]);
    expect(sql).not.toContain("ifNull(started_at >= (");
    expect(sql).toContain(
      "coalesce(ended_at, started_at) >= subtractDays(toDateTime({startDate:String}, 'UTC'), 2)",
    );
  });

  it("passes copied provider bindings and explicit nap inclusion", async () => {
    const providers = ["oura", "apple"];
    const store = makeMockSensorStore([]);
    await listSleepEpisodes(store, {
      userId: "user-2",
      startDate: "2026-03-01",
      endDate: "2026-03-31",
      profileTimezone: "UTC",
      providers,
      includeNaps: true,
    });
    const params = vi.mocked(store.query).mock.calls[0]?.[2];
    expect(params).toMatchObject({ providers: ["oura", "apple"], includeNaps: true });
    expect(params?.providers).not.toBe(providers);
  });

  it("uses caller timezone provenance and ignores source timezone/offsets", async () => {
    const store = makeMockSensorStore([
      row({
        started_at: "2026-03-10T05:00:00.000Z",
        ended_at: "2026-03-10T13:00:00.000Z",
        timezone: "America/Chicago",
        local_time_source: "provider_offset",
        start_utc_offset_minutes: -360,
        end_utc_offset_minutes: -360,
      }),
    ]);
    const [episode] = await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-03-09",
      endDate: "2026-03-10",
      profileTimezone: "UTC",
      analysisTimezone: "America/New_York",
      alignToProfileTimezone: true,
    });
    expect(episode?.timing.timezone_source).toBe("caller");
    expect(episode?.timing.display_timezone).toBe("America/New_York");
    expect(episode?.timing.local_start_time).toBe("01:00:00");
    expect(episode?.timing.local_wake_time).toBe("09:00:00");
    expect(episode?.timing.local_time_context).toEqual({
      timezone: "America/Chicago",
      startUtcOffsetMinutes: -360,
      endUtcOffsetMinutes: -360,
      source: "provider_offset",
    });
  });

  it("uses source named timezone provenance when available", async () => {
    const store = makeMockSensorStore([
      row({
        timezone: "America/Los_Angeles",
        local_time_source: "provider_timezone",
        started_at: "2026-03-10T08:00:00.000Z",
        ended_at: "2026-03-10T15:00:00.000Z",
      }),
    ]);
    const [episode] = await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-03-09",
      endDate: "2026-03-10",
      profileTimezone: "UTC",
    });
    expect(episode?.timing.timezone_source).toBe("source");
    expect(episode?.timing.display_timezone).toBe("America/Los_Angeles");
    expect(episode?.timing.local_start_date).toBe("2026-03-10");
    expect(episode?.timing.local_start_time).toBe("01:00:00");
    expect(episode?.date).toBe("2026-03-10");
  });

  it("uses provider/device offsets when no named source timezone is available", async () => {
    const store = makeMockSensorStore([
      row({
        selected_session_id: "provider-offset",
        timezone: null,
        local_time_source: "provider_offset",
        start_utc_offset_minutes: 330,
        end_utc_offset_minutes: 330,
        started_at: "2026-03-10T18:30:00.000Z",
        ended_at: "2026-03-11T03:30:00.000Z",
      }),
      row({
        selected_session_id: "device-offset-open",
        timezone: null,
        local_time_source: "device_offset",
        start_utc_offset_minutes: -480,
        end_utc_offset_minutes: null,
        started_at: "2026-03-10T10:00:00.000Z",
        ended_at: null,
        duration_minutes: null,
        efficiency_pct: null,
        deep_minutes: null,
        rem_minutes: null,
        light_minutes: null,
        awake_minutes: null,
        staging_available: false,
      }),
    ]);
    const episodes = await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-03-10",
      endDate: "2026-03-11",
      profileTimezone: "UTC",
    });

    expect(episodes).toHaveLength(2);
    const byId = new Map(episodes.map((episode) => [episode.timing.selected_session_id, episode]));
    expect(byId.get("provider-offset")).toMatchObject({
      date: "2026-03-11",
      timing: {
        timezone_source: "source",
        display_timezone: null,
        local_start_date: "2026-03-11",
        local_start_time: "00:00:00",
        local_wake_date: "2026-03-11",
        local_wake_time: "09:00:00",
        elapsed_minutes: 540,
      },
    });
    expect(byId.get("device-offset-open")).toMatchObject({
      date: "2026-03-10",
      timing: {
        timezone_source: "source",
        display_timezone: null,
        local_start_date: "2026-03-10",
        local_start_time: "02:00:00",
        local_wake_date: null,
        local_wake_time: null,
        ended_at: null,
        elapsed_minutes: null,
      },
    });
  });

  it("falls back to profile timezone for unknown source, alignment, or unusable offsets", async () => {
    const store = makeMockSensorStore([
      row({
        selected_session_id: "unknown",
        timezone: "America/Chicago",
        local_time_source: "unknown",
        started_at: "2026-03-10T05:00:00.000Z",
        ended_at: "2026-03-10T12:00:00.000Z",
      }),
      row({
        selected_session_id: "aligned",
        timezone: "America/Los_Angeles",
        local_time_source: "provider_timezone",
        started_at: "2026-03-10T08:00:00.000Z",
        ended_at: "2026-03-10T15:00:00.000Z",
      }),
      row({
        selected_session_id: "missing-offset",
        timezone: null,
        local_time_source: "provider_offset",
        start_utc_offset_minutes: 330,
        end_utc_offset_minutes: null,
        started_at: "2026-03-10T18:30:00.000Z",
        ended_at: "2026-03-11T03:30:00.000Z",
      }),
    ]);
    const episodes = await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-03-10",
      endDate: "2026-03-11",
      profileTimezone: "America/New_York",
      alignToProfileTimezone: true,
    });

    const byId = new Map(episodes.map((episode) => [episode.timing.selected_session_id, episode]));
    expect(byId.get("unknown")?.timing).toMatchObject({
      timezone_source: "profile",
      display_timezone: "America/New_York",
      local_start_time: "01:00:00",
    });
    expect(byId.get("aligned")?.timing).toMatchObject({
      timezone_source: "profile",
      display_timezone: "America/New_York",
      local_start_time: "04:00:00",
    });
    expect(byId.get("missing-offset")?.timing).toMatchObject({
      timezone_source: "profile",
      display_timezone: "America/New_York",
      local_start_date: "2026-03-10",
      local_start_time: "14:30:00",
      local_wake_date: "2026-03-10",
      local_wake_time: "23:30:00",
    });
  });

  it("filters by computed local date range, sorts stably, and handles DST boundaries", async () => {
    const store = makeMockSensorStore([
      row({
        selected_session_id: "out-of-range",
        timezone: "America/New_York",
        local_time_source: "provider_timezone",
        started_at: "2026-03-08T02:00:00.000Z",
        ended_at: "2026-03-08T03:00:00.000Z",
      }),
      row({
        selected_session_id: "dst-fall-b",
        started_at: "2026-11-01T05:30:00.000Z",
        ended_at: "2026-11-01T12:30:00.000Z",
        timezone: "America/New_York",
        local_time_source: "provider_timezone",
      }),
      row({
        selected_session_id: "dst-fall-a",
        started_at: "2026-11-01T05:30:00.000Z",
        ended_at: "2026-11-01T12:30:00.000Z",
        timezone: "America/New_York",
        local_time_source: "provider_timezone",
      }),
      row({
        selected_session_id: "dst-spring",
        started_at: "2026-03-08T04:30:00.000Z",
        ended_at: "2026-03-08T11:30:00.000Z",
        timezone: "America/New_York",
        local_time_source: "provider_timezone",
      }),
    ]);

    const episodes = await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-03-08",
      endDate: "2026-11-01",
      profileTimezone: "UTC",
    });

    expect(episodes.map((episode) => episode.timing.selected_session_id)).toEqual([
      "dst-spring",
      "dst-fall-a",
      "dst-fall-b",
    ]);
    expect(episodes[0]).toMatchObject({
      date: "2026-03-08",
      timing: {
        local_start_date: "2026-03-07",
        local_start_time: "23:30:00",
        local_wake_date: "2026-03-08",
        local_wake_time: "07:30:00",
      },
    });
    expect(episodes[1]).toMatchObject({
      date: "2026-11-01",
      timing: {
        local_start_time: "01:30:00",
        local_wake_time: "07:30:00",
      },
    });
  });

  it("maps naps and treats non-positive elapsed duration as unavailable", async () => {
    const store = makeMockSensorStore([
      row({
        selected_session_id: "nap",
        is_nap: true,
        sleep_kind_recorded: false,
        started_at: "2026-03-10T18:00:00.000Z",
        ended_at: "2026-03-10T18:20:00.000Z",
        duration_minutes: 20,
      }),
      row({
        selected_session_id: "zero-elapsed",
        started_at: "2026-03-10T20:00:00.000Z",
        ended_at: "2026-03-10T20:00:00.000Z",
        duration_minutes: 0,
      }),
    ]);
    const episodes = await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-03-10",
      endDate: "2026-03-10",
      profileTimezone: "UTC",
      includeNaps: true,
    });

    expect(vi.mocked(store.query).mock.calls[0]?.[2]).toMatchObject({ includeNaps: true });
    expect(
      episodes.find((episode) => episode.timing.selected_session_id === "nap")?.timing,
    ).toMatchObject({
      is_nap: true,
      sleep_kind_recorded: false,
      elapsed_minutes: 20,
    });
    expect(
      episodes.find((episode) => episode.timing.selected_session_id === "zero-elapsed")?.timing
        .elapsed_minutes,
    ).toBeNull();
  });

  it("scopes chart callers to permitted chart days while keeping the padded requested range", async () => {
    const store = makeMockSensorStore([]);
    await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-04-10",
      endDate: "2026-04-16",
      profileTimezone: "UTC",
      dateBasis: "chart",
      access: { startDate: "2026-04-10", endDate: "2026-04-16", timezone: "UTC" },
    });

    const sql = String(vi.mocked(store.query).mock.calls[0]?.[1]);
    expect(sql).toContain("toDate(started_at - INTERVAL 6 HOUR)");
    expect(sql).not.toContain("formatDateTime(coalesce(ended_at, started_at), '%F'");
    // The requested range must stay as padded membership so a pair that crosses
    // the UTC-06 chart boundary is still reconciled together.
    expect(sql).toContain("started_at < addDays(toDateTime({endDate:String}, 'UTC'), 2)");
    expect(sql).toContain(
      "coalesce(ended_at, started_at) >= subtractDays(toDateTime({startDate:String}, 'UTC'), 2)",
    );
  });

  it("keeps wake-date authorization for workout and MCP readers", async () => {
    const store = makeMockSensorStore([]);
    await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-04-10",
      endDate: "2026-04-16",
      profileTimezone: "UTC",
      access: { startDate: "2026-04-10", endDate: "2026-04-16", timezone: "UTC" },
    });

    const sql = String(vi.mocked(store.query).mock.calls[0]?.[1]);
    expect(sql).toContain(
      "formatDateTime(coalesce(ended_at, started_at), '%F', {analysisTimezone:String})",
    );
    expect(sql).not.toContain("toDate(started_at - INTERVAL 6 HOUR)");
  });

  it("filters chart episodes by the selected episode chart date after reconciliation", async () => {
    const store = makeMockSensorStore([
      row({
        selected_session_id: "before-window",
        started_at: "2026-04-09T23:00:00.000Z",
        ended_at: "2026-04-10T07:00:00.000Z",
      }),
      row({
        selected_session_id: "inside-window",
        started_at: "2026-04-16T23:00:00.000Z",
        ended_at: "2026-04-17T07:00:00.000Z",
      }),
    ]);
    const episodes = await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-04-10",
      endDate: "2026-04-16",
      profileTimezone: "UTC",
      dateBasis: "chart",
    });

    expect(episodes.map((episode) => episode.timing.selected_session_id)).toEqual([
      "inside-window",
    ]);
  });

  it("orders starts by normalized UTC precision instead of raw fractional strings", async () => {
    const store = makeMockSensorStore([
      row({
        selected_session_id: "sub-ms-later",
        started_at: "2026-04-10T22:00:00.000001Z",
        ended_at: "2026-04-10T23:30:00Z",
      }),
      row({
        selected_session_id: "whole-second",
        started_at: "2026-04-10T22:00:00Z",
        ended_at: "2026-04-10T23:30:00Z",
      }),
    ]);
    const episodes = await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-04-10",
      endDate: "2026-04-10",
      profileTimezone: "UTC",
    });

    expect(episodes.map((episode) => episode.timing.selected_session_id)).toEqual([
      "whole-second",
      "sub-ms-later",
    ]);
  });

  it.each([
    { name: "Oura positive duration", providerId: "oura", durationMinutes: 450, expected: 450 },
    { name: "Polar positive duration", providerId: "polar", durationMinutes: 420, expected: 420 },
    { name: "Oura zero duration", providerId: "oura", durationMinutes: 0, expected: 0 },
    { name: "Polar zero duration", providerId: "polar", durationMinutes: 0, expected: 0 },
    { name: "Oura null duration", providerId: "oura", durationMinutes: null, expected: null },
    { name: "Polar negative duration", providerId: "polar", durationMinutes: -15, expected: null },
    {
      name: "Apple Health positive duration",
      providerId: "apple_health",
      durationMinutes: 450,
      expected: null,
    },
  ])(
    "resolves known time asleep from $name independently of elapsed time",
    async ({ providerId, durationMinutes, expected }) => {
      const startedAt = "2026-03-10T05:00:00.000Z";
      const selectedSessionId = "sleep-1";
      const store = makeMockSensorStore([
        row({
          provider_id: providerId,
          selected_session_id: selectedSessionId,
          source_providers: [providerId],
          duration_minutes: durationMinutes,
          started_at: startedAt,
          ended_at: "2026-03-10T13:00:00.000Z",
          is_nap: false,
          sleep_kind_recorded: true,
          sleep_onset:
            providerId === "polar"
              ? [startedAt, "provider_detected", selectedSessionId, providerId, expected]
              : null,
        }),
      ]);
      const [episode] = await listSleepEpisodes(store, {
        userId: "user-1",
        startDate: "2026-03-10",
        endDate: "2026-03-10",
        profileTimezone: "UTC",
      });
      expect(episode?.knownTimeAsleepMinutes).toBe(expected);
      expect(episode?.timing.elapsed_minutes).toBe(480);
    },
  );

  it.each([
    { name: "an all-null tuple", tuple: [null, null, null, null, null] },
    { name: "a missing timestamp", tuple: [null, "first_asleep_stage", "whoop-1", "whoop", 420] },
    {
      name: "a missing method",
      tuple: ["2026-03-10T05:15:00.000Z", null, "whoop-1", "whoop", 420],
    },
    {
      name: "a missing source session",
      tuple: ["2026-03-10T05:15:00.000Z", "first_asleep_stage", null, "whoop", 420],
    },
    {
      name: "a missing source provider",
      tuple: ["2026-03-10T05:15:00.000Z", "first_asleep_stage", "whoop-1", null, 420],
    },
  ])(
    "withholds onset evidence for $name from a malformed adapter without inventing a stage",
    async ({ tuple }) => {
      const store = makeMockSensorStore([row({ sleep_onset: tuple })]);
      const [episode] = await listSleepEpisodes(store, {
        userId: "user-1",
        startDate: "2026-03-10",
        endDate: "2026-03-10",
        profileTimezone: "UTC",
      });
      expect(episode?.timing.sleep_onset).toBeNull();
    },
  );

  it("assigns chart dates at the 06:00 UTC cutoff and selects chart-reader dates from them", async () => {
    const store = makeMockSensorStore([
      row({
        selected_session_id: "before-cutoff",
        started_at: "2026-04-10T05:59:59.999999Z",
        ended_at: "2026-04-10T11:30:00.000Z",
      }),
      row({
        selected_session_id: "at-cutoff",
        started_at: "2026-04-10T06:00:00.000Z",
        ended_at: "2026-04-10T13:30:00.000Z",
      }),
    ]);
    const episodes = await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-04-10",
      endDate: "2026-04-10",
      profileTimezone: "UTC",
      dateBasis: "chart",
    });
    expect(
      episodes.map((episode) => [episode.timing.selected_session_id, episode.chartDate]),
    ).toEqual([["at-cutoff", "2026-04-10"]]);
  });

  it("keeps onset provenance and the known-time-asleep fallback distinct across source members", async () => {
    const store = makeSchemaParsingStore([
      {
        ...row({
          selected_session_id: "raw-a",
          provider_id: "oura",
          duration_minutes: 450,
          source_session_ids: ["raw-a", "raw-b"],
          source_providers: ["oura", "whoop"],
          sleep_onset: ["2026-03-10T05:15:00.000Z", "first_asleep_stage", "raw-b", "whoop", 420],
        }),
        source_members: [
          [
            "raw-a",
            "oura",
            "Oura Ring",
            "America/New_York",
            -300,
            -240,
            "provider_timezone",
            "2026-03-10T05:00:00.000Z",
            "2026-03-10T12:30:00.000Z",
            450,
          ],
          [
            "raw-b",
            "whoop",
            "WHOOP",
            null,
            null,
            null,
            "unknown",
            "2026-03-10T05:10:00.000Z",
            "2026-03-10T12:20:00.000Z",
            420,
          ],
        ],
      },
    ]);
    const [episode] = await listSleepEpisodes(store, {
      userId: "user-1",
      startDate: "2026-03-10",
      endDate: "2026-03-10",
      profileTimezone: "UTC",
    });
    expect(episode?.members).toEqual([
      {
        session_id: "raw-a",
        provider_id: "oura",
        source_name: "Oura Ring",
        timezone: "America/New_York",
        start_utc_offset_minutes: -300,
        end_utc_offset_minutes: -240,
        local_time_source: "provider_timezone",
        started_at: "2026-03-10T05:00:00.000Z",
        ended_at: "2026-03-10T12:30:00.000Z",
        duration_minutes: 450,
      },
      {
        session_id: "raw-b",
        provider_id: "whoop",
        source_name: "WHOOP",
        timezone: null,
        start_utc_offset_minutes: null,
        end_utc_offset_minutes: null,
        local_time_source: "unknown",
        started_at: "2026-03-10T05:10:00.000Z",
        ended_at: "2026-03-10T12:20:00.000Z",
        duration_minutes: 420,
      },
    ]);
    expect(episode?.timing.sleep_onset).toEqual({
      timestamp: "2026-03-10T05:15:00.000Z",
      method: "first_asleep_stage",
      source_session_id: "raw-b",
      source_provider: "whoop",
      duration_minutes: 420,
    });
    expect(episode?.knownTimeAsleepMinutes).toBe(450);
  });
});
