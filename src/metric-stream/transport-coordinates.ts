import {
  isMetricStreamBatchCompletedEvent,
  isMetricStreamDeletedEvent,
  type MetricStreamRedpandaEvent,
  type MetricStreamRowEvent,
} from "./events.ts";

export interface MotionTransportCoordinates {
  topic: string;
  partition: number;
  offset: string;
  timestamp: string | null;
}

interface MotionTransportBatchContext {
  topic: string;
  partition: number;
  eventOffsets: readonly string[];
  eventTransports?: readonly { timestamp: string | null }[];
}

function kafkaTimestampToIso(timestamp: string | null | undefined): string | null {
  if (!timestamp) return null;
  const milliseconds = Number(timestamp);
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return null;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// Transport provenance is keyed by event identity so that fence/generation
// filtering and flush splitting cannot shift coordinates onto the wrong row:
// filters preserve object references, and coordinates were bound by batch index.
export function bindMotionTransportCoordinates(
  events: readonly MetricStreamRedpandaEvent[],
  context: MotionTransportBatchContext | undefined,
): Map<MetricStreamRowEvent, MotionTransportCoordinates> {
  const transportByEvent = new Map<MetricStreamRowEvent, MotionTransportCoordinates>();
  if (!context) {
    return transportByEvent;
  }
  const { topic, partition, eventOffsets, eventTransports } = context;
  events.forEach((event, eventIndex) => {
    if (
      isMetricStreamDeletedEvent(event) ||
      isMetricStreamBatchCompletedEvent(event) ||
      event.channel !== "imu"
    ) {
      return;
    }
    const offset = eventOffsets[eventIndex];
    if (offset === undefined) {
      return;
    }
    transportByEvent.set(event, {
      topic,
      partition,
      offset,
      timestamp: eventTransports?.[eventIndex]?.timestamp ?? null,
    });
  });
  return transportByEvent;
}

export function motionTransportRowFields(transport: MotionTransportCoordinates | undefined) {
  return {
    kafka_topic: transport?.topic ?? null,
    kafka_partition: transport?.partition ?? null,
    kafka_offset: transport?.offset ?? null,
    kafka_recorded_at: kafkaTimestampToIso(transport?.timestamp),
  };
}
