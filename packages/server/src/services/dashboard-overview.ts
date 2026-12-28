import type { SummaryDateContext } from "@dofek/format/summary-date-context";
import { z } from "zod";
import { dateStringSchema } from "../lib/typed-sql.ts";
import type { ActivitySensorStore } from "../repositories/activity-repository.ts";

type DashboardAccessWindow =
  | { kind: "full" }
  | { kind: "limited"; startDate: string; endDateExclusive: string };

interface LoadDashboardOverviewInput {
  accessWindow: DashboardAccessWindow;
  endDate: string;
  sensorStore: ActivitySensorStore;
  timezone?: string;
  userId: string;
}

export interface DashboardOverviewResult {
  summaryDateContext: SummaryDateContext;
  sleep: {
    lastNight: {
      date: string;
      durationMinutes: number;
      deepPct: number | null;
      remPct: number | null;
      lightPct: number | null;
      awakePct: number | null;
      stagingAvailable: boolean;
    } | null;
  } | null;
  anomalies: null;
  latestDate: string | null;
}

const sleepSummaryRowSchema = z.object({
  date: dateStringSchema,
  duration_minutes: z.coerce.number().nullable(),
  deep_minutes: z.coerce.number().nullable(),
  rem_minutes: z.coerce.number().nullable(),
  light_minutes: z.coerce.number().nullable(),
  awake_minutes: z.coerce.number().nullable(),
  staging_available: z.boolean(),
});

export function isRecent(dateString: string, anchorDateString: string): boolean {
  const date = new Date(`${dateString}T12:00:00Z`);
  const anchor = new Date(`${anchorDateString}T12:00:00Z`);
  const diffDays = Math.round((anchor.getTime() - date.getTime()) / (1000 * 60 * 60 * 24));
  return diffDays >= 0 && diffDays <= 1;
}

function accessWindowDateClause(accessWindow: DashboardAccessWindow, dateColumn: string): string {
  return accessWindow.kind === "limited"
    ? `AND ${dateColumn} >= toDate({accessStartDate:String})
            AND ${dateColumn} < toDate({accessEndDateExclusive:String})`
    : "";
}

function accessWindowDateParams(accessWindow: DashboardAccessWindow): Record<string, string> {
  return accessWindow.kind === "limited"
    ? {
        accessStartDate: accessWindow.startDate,
        accessEndDateExclusive: accessWindow.endDateExclusive,
      }
    : {};
}

export async function loadDashboardOverview({
  accessWindow,
  endDate,
  sensorStore,
  timezone = "UTC",
  userId,
}: LoadDashboardOverviewInput): Promise<DashboardOverviewResult> {
  const dashboardDays = 90;
  const dateParams = accessWindowDateParams(accessWindow);
  const dashboardSleepRows = await sensorStore.query(
    sleepSummaryRowSchema,
    `SELECT
            toString(date) AS date,
            duration_minutes,
            deep_minutes,
            rem_minutes,
            light_minutes,
            awake_minutes,
            staging_available
          FROM analytics.daily_sleep AS sleep FINAL
          WHERE sleep.user_id = {userId:UUID}
            AND sleep.is_deleted = 0
            AND sleep.date > toDate({endDate:String}) - {days:UInt32}
            AND sleep.date <= toDate({endDate:String})
            ${accessWindowDateClause(accessWindow, "sleep.date")}
          ORDER BY sleep.date ASC
          -- FINAL leaves one row per user/date, so the newest two dates suffice even when duration is null.
          LIMIT -2`,
    { userId, endDate, days: dashboardDays, ...dateParams },
    { priority: "dashboard" },
  );
  const newestFirstSleepRows = [...dashboardSleepRows].reverse();
  const lastNightRow = newestFirstSleepRows.find(
    (row) => isRecent(row.date, endDate) && row.duration_minutes != null,
  );
  const durationMinutes = lastNightRow?.duration_minutes;
  function stagePercent(minutes: number | null) {
    return lastNightRow?.staging_available && durationMinutes != null && durationMinutes > 0
      ? ((minutes ?? 0) / durationMinutes) * 100
      : null;
  }
  const lastNight =
    lastNightRow && durationMinutes != null
      ? {
          date: lastNightRow.date,
          durationMinutes,
          deepPct: stagePercent(lastNightRow.deep_minutes),
          remPct: stagePercent(lastNightRow.rem_minutes),
          lightPct: stagePercent(lastNightRow.light_minutes),
          awakePct: stagePercent(lastNightRow.awake_minutes),
          stagingAvailable: lastNightRow.staging_available,
        }
      : null;
  return {
    summaryDateContext: { effectiveDate: endDate, timezone },
    sleep: {
      lastNight,
    },
    anomalies: null,
    latestDate: dashboardSleepRows.at(-1)?.date ?? null,
  };
}
