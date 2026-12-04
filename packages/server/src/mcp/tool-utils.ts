import type { AccessWindow } from "../billing/entitlement.ts";
import { dateWindowStartString } from "../lib/date-window.ts";

export function assertDateRange(startDate: string, endDate: string): void {
  if (startDate > endDate) {
    throw new Error("start_date must be on or before end_date");
  }
}

/** Intersect an inclusive tool input with the account's accessible calendar dates. */
export function restrictHistoryRange(
  startDate: string,
  endDate: string,
  accessWindow?: AccessWindow,
): { start_date: string; end_date: string } {
  assertDateRange(startDate, endDate);
  if (accessWindow?.kind !== "limited") return { start_date: startDate, end_date: endDate };

  const lastAccessibleDate = dateWindowStartString(accessWindow.endDateExclusive, 1);
  const start = startDate < accessWindow.startDate ? accessWindow.startDate : startDate;
  const end = endDate > lastAccessibleDate ? lastAccessibleDate : endDate;
  if (start > end) throw new Error("The requested dates are outside your available history.");
  return { start_date: start, end_date: end };
}
