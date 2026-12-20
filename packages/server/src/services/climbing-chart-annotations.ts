import type { ClimbingChartAnnotation } from "@dofek/training/climbing-chart";
import { climbingLogEntryName } from "@dofek/training/climbing-log";
import { z } from "zod";
import type { ClimbingLogEntryDetail } from "../contracts/climbing-log-contracts.ts";

const kayaTimingSchema = z.object({ date: z.string().trim() });
const kilterTimingSchema = z.object({ createdAt: z.string().trim() });
const boardSeshTimingSchema = z.object({ climbedAt: z.string().trim() });
const preciseInstantSchema = z.iso.datetime({ offset: true });
const exportedInstantPattern =
  /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{2} \d{4} \d{2}:\d{2}:\d{2} GMT[+-](?:[01]\d|2[0-3])[0-5]\d(?: \([^)]*\))?$/;

export function fitClimbOrdinal(log: Pick<ClimbingLogEntryDetail, "externalId">): number | null {
  const match = /^fit:climb:([0-9a-f-]{36}):([1-9]\d*)$/i.exec(log.externalId ?? "");
  if (!match || !z.guid().safeParse(match[1]).success) return null;
  const ordinal = Number(match[2]);
  return Number.isSafeInteger(ordinal) ? ordinal : null;
}

/** Source ascent/log instants qualify, never session starts or ingestion times. */
export function climbingChartAnnotations(log: ClimbingLogEntryDetail): ClimbingChartAnnotation[] {
  if (fitClimbOrdinal(log) !== null) {
    const timing = z
      .object({ start_time: preciseInstantSchema, end_time: preciseInstantSchema })
      .safeParse(log.raw);
    if (!timing.success) return [];
    const start = Date.parse(timing.data.start_time);
    const end = Date.parse(timing.data.end_time);
    if (end < start) return [];
    const name = climbingLogEntryName(log);
    return [
      {
        id: log.id,
        label: log.displayGrade ? `${name} · ${log.displayGrade}` : name,
        startedAt: new Date(start).toISOString(),
        endedAt: new Date(end).toISOString(),
      },
    ];
  }
  const isAscent = log.providerId === "kaya" && log.externalId?.startsWith("kaya:ascent:");
  const isExport = log.providerId === "kaya-export" && log.externalId?.startsWith("kaya:entry:");
  const isKilter = log.providerId === "kilter" && log.externalId?.startsWith("kilter:log:");
  const isBoardSesh =
    log.providerId === "boardsesh" && log.externalId?.startsWith("boardsesh:tick:");
  if (!isAscent && !isExport && !isKilter && !isBoardSesh) return [];
  const timing = (
    isBoardSesh ? boardSeshTimingSchema : isKilter ? kilterTimingSchema : kayaTimingSchema
  ).safeParse(log.raw);
  if (!timing.success) return [];
  let date =
    "climbedAt" in timing.data
      ? timing.data.climbedAt
      : "createdAt" in timing.data
        ? timing.data.createdAt
        : timing.data.date;
  if (isBoardSesh) {
    // BoardSesh stores climbed_at as a UTC timestamp without a zone.
    date = date.replace(" ", "T");
    if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(date)) date = `${date}Z`;
  }
  if (
    !preciseInstantSchema.safeParse(date).success &&
    !(isExport && exportedInstantPattern.test(date))
  )
    return [];
  const timestamp = Date.parse(date);
  if (!Number.isFinite(timestamp)) return [];
  const name = climbingLogEntryName(log);
  return [
    {
      id: log.id,
      label: log.displayGrade ? `${name} · ${log.displayGrade}` : name,
      startedAt: new Date(timestamp).toISOString(),
      endedAt: null,
    },
  ];
}
