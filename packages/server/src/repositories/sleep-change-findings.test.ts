import { shiftDateYmd } from "@dofek/format/format";
import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import type { AccessWindow } from "../billing/entitlement.ts";
import type { ActivitySensorStore } from "./activity-repository.ts";
import { loadSleepChangeFindings, sleepChangeFindingSchema } from "./sleep-change-findings.ts";

const today = "2026-04-18";
const recentStart = "2026-04-12";
const baselineStart = "2026-03-15";
const baselineEnd = "2026-04-11";
const now = new Date("2026-04-18T12:00:00.000Z");
const timezone = "UTC";
const fullAccess: AccessWindow = { kind: "full", paid: true, reason: "paid_grant" };
const allOffsets = Array.from({ length: 35 }, (_, index) => index - 34);

interface RowOverrides {
  duration?: number | null;
  onset?: number | null;
  wake?: number | null;
  provider?: string;
  onsetDuration?: number | null;
  includeOnset?: boolean;
  hasEnded?: boolean;
  nap?: boolean;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function timestampFor(date: string, minutesOfDay: number): string {
  const seconds = ((Math.round(minutesOfDay * 60) % 86400) + 86400) % 86400;
  return `${date}T${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}.000Z`;
}

function onsetTimestampFor(wakeDate: string, minutesOfDay: number): string {
  return timestampFor(minutesOfDay >= 720 ? shiftDateYmd(wakeDate, -1) : wakeDate, minutesOfDay);
}

function rawRow(wakeDate: string, overrides: RowOverrides = {}) {
  const provider = overrides.provider ?? "oura";
  const hasEnded = overrides.hasEnded ?? true;
  const sessionId = `session-${wakeDate}`;
  const duration = overrides.duration === undefined ? 420 : overrides.duration;
  const onset = overrides.onset === undefined ? 1380 : overrides.onset;
  const wake = overrides.wake === undefined ? 420 : overrides.wake;
  return {
    selected_session_id: sessionId,
    source_session_ids: [`raw-${wakeDate}`],
    source_providers: [provider],
    source_members: [],
    provider_id: provider,
    source_name: "Test source",
    started_at: hasEnded
      ? timestampFor(shiftDateYmd(wakeDate, -1), 1200)
      : timestampFor(wakeDate, 60),
    ended_at: hasEnded ? timestampFor(wakeDate, wake) : null,
    timezone,
    start_utc_offset_minutes: 0,
    end_utc_offset_minutes: 0,
    local_time_source: "provider_timezone",
    is_nap: overrides.nap ?? false,
    sleep_kind_recorded: true,
    duration_minutes: duration,
    efficiency_pct: null,
    deep_minutes: null,
    rem_minutes: null,
    light_minutes: null,
    awake_minutes: null,
    staging_available: false,
    sleep_onset:
      overrides.includeOnset === false || onset === null
        ? null
        : [
            onsetTimestampFor(wakeDate, onset),
            "provider_detected",
            `raw-${wakeDate}`,
            provider,
            overrides.onsetDuration === undefined ? duration : overrides.onsetDuration,
          ],
  };
}

function rowsFor(
  offsets: readonly number[],
  overridesByOffset: Record<number, RowOverrides> = {},
  extraRows: unknown[] = [],
) {
  return [
    ...offsets.map((offset) =>
      rawRow(shiftDateYmd(today, offset), {
        duration: offset >= -6 ? 480 : 420,
        onset: offset >= -6 ? 1410 : 1380,
        wake: offset >= -6 ? 450 : 420,
        onsetDuration: offset >= -6 ? 480 : 420,
        ...overridesByOffset[offset],
      }),
    ),
    ...extraRows,
  ];
}

function storeFor(rawRows: unknown[]) {
  const query = vi.fn(
    async <TSchema extends z.ZodType>(schema: TSchema): Promise<z.infer<TSchema>[]> =>
      rawRows.map((row) => schema.parse(row)),
  );
  const store: Pick<ActivitySensorStore, "query"> = { query };
  return { store, query };
}

function findingsFor(rawRows: unknown[], accessWindow: AccessWindow = fullAccess) {
  const { store, query } = storeFor(rawRows);
  return {
    findings: loadSleepChangeFindings({
      sensorStore: store,
      userId: "user-1",
      timezone,
      accessWindow,
      now,
    }),
    query,
  };
}

function window(period: "recent" | "baseline", value: number, nights: number) {
  return period === "recent"
    ? { startDate: recentStart, endDate: today, value, nights }
    : { startDate: baselineStart, endDate: baselineEnd, value, nights };
}

describe("loadSleepChangeFindings", () => {
  it("returns the three validated findings with fixed 35-day windows", async () => {
    const { findings } = findingsFor(rowsFor(allOffsets));
    const parsed = sleepChangeFindingSchema.array().parse(await findings);

    expect(parsed).toEqual([
      {
        id: "sleep_duration",
        category: "sleep",
        kind: "sleep_duration",
        evidence: {
          recent: window("recent", 480, 7),
          baseline: window("baseline", 420, 28),
          changeMinutes: 60,
        },
      },
      {
        id: "sleep_onset",
        category: "sleep",
        kind: "sleep_onset",
        evidence: {
          recent: window("recent", 1410, 7),
          baseline: window("baseline", 1380, 28),
          changeMinutes: 30,
        },
      },
      {
        id: "sleep_wake_time",
        category: "sleep",
        kind: "sleep_wake_time",
        evidence: {
          recent: window("recent", 450, 7),
          baseline: window("baseline", 420, 28),
          changeMinutes: 30,
        },
      },
    ]);
  });

  it("returns no finding when recent and baseline medians match", async () => {
    const { findings } = findingsFor(
      rowsFor(
        allOffsets,
        Object.fromEntries(
          allOffsets.map((offset) => [
            offset,
            { duration: 420, onset: 1380, wake: 420, onsetDuration: 420 },
          ]),
        ),
      ),
    );
    expect(await findings).toEqual([]);
  });

  it("qualifies exactly 30 minutes but not 29", async () => {
    const atThreshold = Object.fromEntries(
      allOffsets.map((offset) => [
        offset,
        {
          duration: offset >= -6 ? 450 : 420,
          onset: 1380,
          wake: 420,
          onsetDuration: offset >= -6 ? 450 : 420,
        },
      ]),
    );
    expect(await await findingsFor(rowsFor(allOffsets, atThreshold)).findings).toMatchObject([
      { kind: "sleep_duration", evidence: { changeMinutes: 30 } },
    ]);

    const belowThreshold = Object.fromEntries(
      allOffsets.map((offset) => [
        offset,
        {
          duration: offset >= -6 ? 449 : 420,
          onset: 1380,
          wake: 420,
          onsetDuration: offset >= -6 ? 449 : 420,
        },
      ]),
    );
    expect(await await findingsFor(rowsFor(allOffsets, belowThreshold)).findings).toEqual([]);
  });

  it("reports both directions with signed changes", async () => {
    const shorterEarlier = Object.fromEntries(
      allOffsets.map((offset) => [
        offset,
        {
          duration: offset >= -6 ? 360 : 420,
          onset: offset >= -6 ? 1335 : 1380,
          wake: 420,
          onsetDuration: offset >= -6 ? 360 : 420,
        },
      ]),
    );
    const findings = await await findingsFor(rowsFor(allOffsets, shorterEarlier)).findings;
    expect(findings.map((finding) => finding.evidence.changeMinutes)).toEqual([-60, -45]);
  });

  it("compares clock times circularly across midnight", async () => {
    const wrapped = Object.fromEntries(
      allOffsets.map((offset) => [
        offset,
        {
          duration: 420,
          onset: offset >= -6 ? 15 : 1425,
          wake: offset >= -6 ? 20 : 1430,
          onsetDuration: 420,
        },
      ]),
    );
    const findings = await await findingsFor(rowsFor(allOffsets, wrapped)).findings;
    expect(findings.map((finding) => finding.kind)).toEqual(["sleep_onset", "sleep_wake_time"]);
    expect(findings.map((finding) => finding.evidence.changeMinutes)).toEqual([30, 30]);
    expect(findings.map((finding) => finding.evidence.recent.value)).toEqual([15, 20]);
    expect(findings.map((finding) => finding.evidence.baseline.value)).toEqual([1425, 1430]);
  });

  it("wraps an inverse midnight onset shift to a negative change", async () => {
    const inverseWrap = Object.fromEntries(
      allOffsets.map((offset) => [
        offset,
        {
          duration: 420,
          onset: offset >= -6 ? 1425 : 15,
          wake: 420,
          onsetDuration: 420,
        },
      ]),
    );
    const findings = await findingsFor(rowsFor(allOffsets, inverseWrap)).findings;

    expect(findings).toEqual([
      {
        id: "sleep_onset",
        category: "sleep",
        kind: "sleep_onset",
        evidence: {
          recent: window("recent", 1425, 7),
          baseline: window("baseline", 15, 28),
          changeMinutes: -30,
        },
      },
    ]);
  });

  it("keeps the earliest start among non-overlapping equal-elapsed episodes regardless of input order", async () => {
    const baselineOffsets = allOffsets.filter((value) => value < -6);
    const baselineRows = rowsFor(
      baselineOffsets,
      Object.fromEntries(
        baselineOffsets.map((offset) => [
          offset,
          { duration: 240, wake: 150, includeOnset: false },
        ]),
      ),
    );
    const competing: unknown[] = [];
    for (const offset of allOffsets.filter((value) => value >= -6)) {
      const wakeDate = shiftDateYmd(today, offset);
      // 22:30–02:30 and 03:30–07:30 are equal elapsed episodes that do not
      // overlap, so the reconciled reader keeps both as distinct candidates.
      const earlier = {
        ...rawRow(wakeDate, { duration: 180, wake: 150, includeOnset: false }),
        selected_session_id: `z-earlier-${wakeDate}`,
        source_session_ids: [`raw-z-earlier-${wakeDate}`],
        started_at: timestampFor(shiftDateYmd(wakeDate, -1), 1350),
        ended_at: timestampFor(wakeDate, 150),
      };
      const later = {
        ...rawRow(wakeDate, { duration: 120, wake: 450, includeOnset: false }),
        selected_session_id: `a-later-${wakeDate}`,
        source_session_ids: [`raw-a-later-${wakeDate}`],
        started_at: timestampFor(wakeDate, 210),
        ended_at: timestampFor(wakeDate, 450),
      };
      competing.push(earlier, later);
    }

    for (const extras of [competing, [...competing].reverse()]) {
      const findings = await findingsFor([...baselineRows, ...extras]).findings;
      expect(findings).toEqual([
        {
          id: "sleep_duration",
          category: "sleep",
          kind: "sleep_duration",
          evidence: {
            recent: window("recent", 180, 7),
            baseline: window("baseline", 240, 28),
            changeMinutes: -60,
          },
        },
      ]);
    }
  });

  it("keeps a stable circular median when baseline times straddle midnight", async () => {
    const straddling = Object.fromEntries(
      allOffsets.map((offset) => [
        offset,
        {
          duration: 420,
          onset: offset >= -6 ? 30 : offset % 2 === 0 ? 1435 : 5,
          wake: 420,
          onsetDuration: 420,
        },
      ]),
    );
    const findings = await await findingsFor(rowsFor(allOffsets, straddling)).findings;
    expect(findings).toMatchObject([
      {
        kind: "sleep_onset",
        evidence: {
          recent: window("recent", 30, 7),
          baseline: window("baseline", 0, 28),
          changeMinutes: 30,
        },
      },
    ]);
  });

  it("withholds duration when too few nights have time-asleep evidence", async () => {
    const overrides: Record<number, RowOverrides> = {};
    for (const offset of [-6, -5, -4, -3, -2]) {
      overrides[offset] = { provider: "apple_health", onsetDuration: null };
    }
    const findings = await await findingsFor(rowsFor(allOffsets, overrides)).findings;
    expect(findings.map((finding) => finding.kind)).toEqual(["sleep_onset", "sleep_wake_time"]);
  });

  it("does not fall back to provider time asleep when onset evidence exists but has no duration", async () => {
    const overrides: Record<number, RowOverrides> = {};
    for (const offset of [-6, -5, -4, -3, -2]) {
      // Oura would supply a known fallback, but the evidence object is present with a null
      // duration, so the canonical policy uses the evidence member's duration: none.
      overrides[offset] = { provider: "oura", onsetDuration: null };
    }
    const findings = await await findingsFor(rowsFor(allOffsets, overrides)).findings;
    expect(findings.map((finding) => finding.kind)).toEqual(["sleep_onset", "sleep_wake_time"]);
  });

  it("withholds onset when no baseline episode has recorded onset evidence", async () => {
    const overrides: Record<number, RowOverrides> = {};
    for (const offset of allOffsets.filter((value) => value < -6)) {
      overrides[offset] = { includeOnset: false };
    }
    const findings = await await findingsFor(rowsFor(allOffsets, overrides)).findings;
    expect(findings.map((finding) => finding.kind)).toEqual(["sleep_duration", "sleep_wake_time"]);
  });

  it("withholds all findings when too few episodes are complete", async () => {
    const overrides: Record<number, RowOverrides> = {};
    for (const offset of [-6, -5, -4, -3, -2, -1]) {
      overrides[offset] = { hasEnded: false };
    }
    const findings = await await findingsFor(rowsFor(allOffsets, overrides)).findings;
    expect(findings).toEqual([]);
  });

  it("withholds all findings when access does not cover the full comparison", async () => {
    const limited: AccessWindow = {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: recentStart,
      endDateExclusive: shiftDateYmd(today, 1),
    };
    const { findings, query } = findingsFor(rowsFor(allOffsets), limited);
    expect(await findings).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it("binds limited access when the full comparison is permitted", async () => {
    const limited: AccessWindow = {
      kind: "limited",
      paid: false,
      reason: "free_recent_week",
      startDate: baselineStart,
      endDateExclusive: shiftDateYmd(today, 1),
    };
    const { findings, query } = findingsFor(rowsFor(allOffsets), limited);
    expect(await findings).toHaveLength(3);
    expect(query.mock.calls[0]?.[2]).toMatchObject({
      accessStartDate: baselineStart,
      accessEndDate: today,
      analysisTimezone: timezone,
    });
  });

  it("uses one completed non-nap canonical episode per wake date", async () => {
    const wakeDate = shiftDateYmd(today, -1);
    const nap = rawRow(wakeDate, { duration: 900, onsetDuration: 900, nap: true });
    const shorter = {
      ...rawRow(wakeDate, { duration: 300, onsetDuration: 300 }),
      selected_session_id: "shorter",
    };
    const { findings } = findingsFor(rowsFor(allOffsets, {}, [nap, shorter]));
    const durationFinding = (await findings).find((finding) => finding.kind === "sleep_duration");
    expect(durationFinding?.evidence.recent.value).toBe(480);
  });

  it("uses onset-member time asleep and the known provider fallback", async () => {
    const overrides: Record<number, RowOverrides> = {};
    for (const offset of allOffsets.filter((value) => value >= -6)) {
      overrides[offset] = {
        provider: "apple_health",
        duration: 600,
        onsetDuration: 480,
        wake: 420,
      };
    }
    for (const offset of allOffsets.filter((value) => value < -6)) {
      overrides[offset] = { provider: "oura", includeOnset: false, duration: 420 };
    }
    const findings = await await findingsFor(rowsFor(allOffsets, overrides)).findings;
    expect(findings).toMatchObject([
      {
        kind: "sleep_duration",
        evidence: {
          recent: window("recent", 480, 7),
          baseline: window("baseline", 420, 28),
          changeMinutes: 60,
        },
      },
    ]);
  });

  it("excludes an episode ending after the evaluation instant for every metric", async () => {
    const futureEnded = {
      ...rawRow(today, { duration: null, includeOnset: false }),
      started_at: `${shiftDateYmd(today, -1)}T20:00:00.000Z`,
      ended_at: `${today}T23:00:00.000Z`,
    };
    const findings = await await findingsFor(rowsFor(allOffsets, {}, [futureEnded])).findings;
    expect(
      findings.map((finding) => [
        finding.kind,
        finding.evidence.recent.nights,
        finding.evidence.changeMinutes,
      ]),
    ).toEqual([
      ["sleep_duration", 7, 60],
      ["sleep_onset", 7, 30],
      ["sleep_wake_time", 7, 30],
    ]);
  });

  it("rejects zero and negative duration evidence", async () => {
    const recentOffsets = allOffsets.filter((offset) => offset >= -6);
    const invalid: Array<{
      overrides: Record<number, RowOverrides>;
      expected: string[];
    }> = [
      {
        overrides: Object.fromEntries(
          recentOffsets.map((offset) => [offset, { onsetDuration: 0 }]),
        ),
        expected: ["sleep_onset", "sleep_wake_time"],
      },
      {
        overrides: Object.fromEntries(
          recentOffsets.map((offset) => [offset, { onsetDuration: -1 }]),
        ),
        expected: ["sleep_onset", "sleep_wake_time"],
      },
      {
        overrides: Object.fromEntries(
          recentOffsets.map((offset) => [offset, { includeOnset: false, duration: 0 }]),
        ),
        expected: ["sleep_wake_time"],
      },
    ];
    for (const { overrides, expected } of invalid) {
      const findings = await await findingsFor(rowsFor(allOffsets, overrides)).findings;
      expect(findings.map((finding) => finding.kind)).toEqual(expected);
    }
  });

  it("compares clock changes in seconds so 29m59s does not qualify", async () => {
    const below = Object.fromEntries(
      allOffsets.map((offset) => [
        offset,
        { duration: 420, onset: offset >= -6 ? 0 : 1410 + 1 / 60, wake: 420, onsetDuration: 420 },
      ]),
    );
    expect(await await findingsFor(rowsFor(allOffsets, below)).findings).toEqual([]);

    const atThreshold = Object.fromEntries(
      allOffsets.map((offset) => [
        offset,
        { duration: 420, onset: offset >= -6 ? 0 : 1410, wake: 420, onsetDuration: 420 },
      ]),
    );
    const findings = await await findingsFor(rowsFor(allOffsets, atThreshold)).findings;
    expect(findings).toMatchObject([
      {
        kind: "sleep_onset",
        evidence: {
          recent: window("recent", 0, 7),
          baseline: window("baseline", 1410, 28),
          changeMinutes: 30,
        },
      },
    ]);
    expect(findings[0]?.evidence.recent.value).toBeGreaterThanOrEqual(0);
    expect(findings[0]?.evidence.baseline.value).toBeLessThan(1440);
  });

  it("retains unrounded comparison values and deltas", async () => {
    const overrides = Object.fromEntries(
      allOffsets.map((offset) => {
        const duration = offset >= -6 ? 480 : offset % 2 === 0 ? 420 : 421;
        return [offset, { duration, onsetDuration: duration }];
      }),
    );
    const findings = await await findingsFor(rowsFor(allOffsets, overrides)).findings;
    const durationFinding = findings.find((finding) => finding.kind === "sleep_duration");
    expect(durationFinding?.evidence.recent.value).toBe(480);
    expect(durationFinding?.evidence.baseline.value).toBe(420.5);
    expect(durationFinding?.evidence.changeMinutes).toBe(59.5);
  });

  it("validates window dates with ISO-date fields", () => {
    const finding = {
      id: "sleep_duration",
      category: "sleep",
      kind: "sleep_duration",
      evidence: {
        recent: window("recent", 480, 7),
        baseline: window("baseline", 420, 28),
        changeMinutes: 60,
      },
    };
    expect(sleepChangeFindingSchema.safeParse(finding).success).toBe(true);
    expect(
      sleepChangeFindingSchema.safeParse({
        ...finding,
        evidence: {
          ...finding.evidence,
          recent: { ...finding.evidence.recent, startDate: "04/12/2026" },
        },
      }).success,
    ).toBe(false);
  });

  it("ranks canonical episodes by elapsed duration with a deterministic tie", async () => {
    const affectedOffsets = [-6, -5, -4, -3];
    const longerReportedShorterElapsed = affectedOffsets.map((offset) => {
      const date = shiftDateYmd(today, offset);
      return {
        ...rawRow(date, { duration: 900, onsetDuration: 900, wake: 360 }),
        selected_session_id: "aaa-shorter-elapsed",
      };
    });
    const durationFinding = (
      await await findingsFor(rowsFor(allOffsets, {}, longerReportedShorterElapsed)).findings
    ).find((finding) => finding.kind === "sleep_duration");
    expect(durationFinding?.evidence.recent.value).toBe(480);

    const tiedOffsets = [-6, -5, -4, -3];
    const tiedRows = tiedOffsets.flatMap((offset) => {
      const date = shiftDateYmd(today, offset);
      return [
        {
          ...rawRow(date, { duration: 600, onsetDuration: 600, wake: 450 }),
          selected_session_id: "aaa-tie",
        },
        {
          ...rawRow(date, { duration: 900, onsetDuration: 900, wake: 450 }),
          selected_session_id: "zzz-tie",
        },
      ];
    });
    const tiedFinding = (await await findingsFor(rowsFor(allOffsets, {}, tiedRows)).findings).find(
      (finding) => finding.kind === "sleep_duration",
    );
    expect(tiedFinding?.evidence.recent.value).toBe(600);
  });
});
