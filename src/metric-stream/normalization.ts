import type { MetricStreamRowEvent } from "./events.ts";

interface MetricStreamChannelPolicy {
  include?: readonly string[];
  exclude?: readonly string[];
}

export function isMetricStreamChannelAdmitted(channel: string, policy: MetricStreamChannelPolicy) {
  return (policy.include?.includes(channel) ?? true) && !policy.exclude?.includes(channel);
}

function normalizePoint(point: string | null | undefined): string | null {
  if (!point) return null;

  const ewktMatch = /^SRID=4326;POINT\((-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)\)$/.exec(point);
  if (!ewktMatch) return point;

  const longitude = Number(ewktMatch[1]);
  const latitude = Number(ewktMatch[2]);
  return JSON.stringify({
    type: "Point",
    coordinates: [longitude, latitude],
  });
}

/** Shared raw-row normalization: fill nullable fields and map EWKT points once for every sink. */
export function normalizeMetricStreamRow(event: MetricStreamRowEvent) {
  return {
    ...event,
    externalId: event.externalId ?? null,
    deviceId: event.deviceId ?? null,
    activityId: event.activityId ?? null,
    scalar: event.scalar ?? null,
    vector: event.vector ?? null,
    point: normalizePoint(event.point),
    metadata: event.metadata ?? null,
  };
}
