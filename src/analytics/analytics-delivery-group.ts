import { z } from "zod";
import type { MetricStreamPosition } from "../metric-stream/transport-position.ts";

export interface AnalyticsDeliveryGroup {
  stream: Pick<MetricStreamPosition, "transport" | "epoch" | "topic" | "partition">;
  first: MetricStreamPosition;
  last: MetricStreamPosition;
  memberCount: number;
  positionsDigest: string;
}

export interface PersistedAnalyticsDeliveryGroup extends AnalyticsDeliveryGroup {
  ingestedAt: string;
  intentId: string;
}

export function analyticsDeliveryGroupIntentId(group: AnalyticsDeliveryGroup): string {
  return `source-group:${group.positionsDigest}`;
}

export function analyticsDeliveryGroupIngestionTimes(
  baseUtcMicroseconds: string,
  count: number,
): readonly string[] {
  z.object({
    baseUtcMicroseconds: z.iso.datetime({ precision: 6 }),
    count: z.number().int().min(1).max(500),
  }).parse({ baseUtcMicroseconds, count });
  const wholeSecond = Date.parse(`${baseUtcMicroseconds.slice(0, 19)}Z`);
  const base = BigInt(wholeSecond) * 1000n + BigInt(baseUtcMicroseconds.slice(20, 26));
  return Array.from({ length: count }, (_, ordinal) => {
    const microseconds = base + BigInt(ordinal);
    const fraction = ((microseconds % 1000000n) + 1000000n) % 1000000n;
    const second = new Date(Number((microseconds - fraction) / 1000n)).toISOString();
    const timestamp = `${second.slice(0, 19)}.${String(fraction).padStart(6, "0")}Z`;
    return z.object({ timestamp: z.iso.datetime({ precision: 6 }) }).parse({ timestamp }).timestamp;
  });
}
