import { z } from "zod";
import { extractCalendarDay, parseHealthDate } from "./dates.ts";

export interface HealthRecord {
  type: string;
  sourceName: string | null;
  unit: string | null;
  value: number;
  startDateCalendarDay?: string | null;
  startDate: Date;
  endDate: Date;
  creationDate: Date;
}

export function sourceCalendarDay(record: HealthRecord): string {
  return record.startDateCalendarDay ?? record.startDate.toISOString().slice(0, 10);
}

const validDay = z.iso.date();

// Date silently rolls impossible calendar days into the following month.
// Keep them invalid so preflight can reject fields used by the selected writer.
function parseQuantityDate(raw = "", day = extractCalendarDay(raw)): Date {
  if (day && !validDay.safeParse(day).success) return new Date(Number.NaN);
  return parseHealthDate(raw);
}

export function parseRecord(attrs: Record<string, string>): HealthRecord | null {
  const type = attrs.type;
  const value = parseFloat(attrs.value ?? "");
  if (!type || !Number.isFinite(value)) return null;

  const startDateCalendarDay = extractCalendarDay(attrs.startDate ?? "");
  return {
    type,
    sourceName: attrs.sourceName ?? null,
    unit: attrs.unit ?? null,
    value,
    startDateCalendarDay,
    startDate: parseQuantityDate(attrs.startDate, startDateCalendarDay),
    endDate: parseQuantityDate(attrs.endDate),
    creationDate: parseQuantityDate(attrs.creationDate),
  };
}

// Category records have string values (e.g., MindfulSession, SexualActivity)
export interface CategoryRecord {
  type: string;
  sourceName: string | null;
  sourceBundle: string | null;
  value: string | null;
  startDate: Date;
  endDate: Date;
  metadata: Record<string, string>;
}

export function parseCategoryRecord(attrs: Record<string, string>): CategoryRecord | null {
  const type = attrs.type;
  if (!type) return null;

  return {
    type,
    sourceName: attrs.sourceName ?? null,
    sourceBundle:
      attrs.sourceBundle ?? attrs.sourceBundleIdentifier ?? attrs.bundleIdentifier ?? null,
    value: attrs.value ?? null,
    startDate: parseHealthDate(attrs.startDate ?? ""),
    endDate: parseHealthDate(attrs.endDate ?? ""),
    metadata: {},
  };
}

export function normalizedCategoryMetadata(
  record: CategoryRecord,
): Record<string, string | number | boolean> {
  const metadata: Record<string, string | number | boolean> = { ...record.metadata };
  if (Object.hasOwn(record.metadata, "HKMenstrualCycleStart")) {
    delete metadata.HKMenstrualCycleStart;
    metadata.HKMetadataKeyMenstrualCycleStart = record.metadata.HKMenstrualCycleStart === "1";
  }
  return metadata;
}

export interface RouteLocation {
  date: Date;
  lat: number;
  lng: number;
  altitude?: number;
  horizontalAccuracy?: number;
  verticalAccuracy?: number;
  course?: number;
  speed?: number;
}

export function parseRouteLocation(attrs: Record<string, string>): RouteLocation | null {
  const lat = parseFloat(attrs.latitude ?? "");
  const lng = parseFloat(attrs.longitude ?? "");
  if (Number.isNaN(lat) || Number.isNaN(lng)) return null;

  const optNum = (key: string): number | undefined => {
    const parsed = parseFloat(attrs[key] ?? "");
    return Number.isNaN(parsed) ? undefined : parsed;
  };

  return {
    date: parseHealthDate(attrs.date ?? ""),
    lat,
    lng,
    altitude: optNum("altitude"),
    horizontalAccuracy: optNum("horizontalAccuracy"),
    verticalAccuracy: optNum("verticalAccuracy"),
    course: optNum("course"),
    speed: optNum("speed"),
  };
}
