import { createHash } from "node:crypto";
import type { MetricStreamPosition } from "../metric-stream/transport-position.ts";
import type { AnalyticsDeliveryGroup } from "./analytics-delivery-group.ts";

export function analyticsDeliveryGroupFixture(
  positions: readonly [MetricStreamPosition, ...MetricStreamPosition[]],
): AnalyticsDeliveryGroup {
  const [first] = positions;
  const { transport, epoch, topic, partition } = first;
  const identity = [
    [transport, epoch, topic, partition],
    ...positions.map(({ offset }) => [offset]),
  ];
  return {
    stream: { transport, epoch, topic, partition },
    first,
    last: positions.at(-1) ?? first,
    memberCount: positions.length,
    positionsDigest: createHash("sha256").update(JSON.stringify(identity)).digest("hex"),
  };
}
