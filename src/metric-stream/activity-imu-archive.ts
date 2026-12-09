import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { z } from "zod";
import { readMetricStreamArchiveLines } from "./archive-lines.ts";
import {
  type ClickHouseMetricStreamInsertClient,
  getMetricStreamDeletionAcknowledgements,
} from "./clickhouse-sink.ts";
import { METRIC_STREAM_TABLE } from "./clickhouse-table.ts";
import {
  isMetricStreamBatchCompletedEvent,
  isMetricStreamDeletedEvent,
  type MetricStreamEventV2,
  metricStreamRedpandaEventSchema,
} from "./events.ts";

const maximumArchiveObjectBytes = 32 * 1024 * 1024;
const maximumArchiveLineBytes = 900_000;
const storedVersionsSchema = z.array(
  z.object({ id: z.uuid(), version: z.string().regex(/^\d+$/), activity_id: z.uuid().nullable() }),
);

export async function readActivityImuArchive(
  body: Readable,
  userId: string,
  signal?: AbortSignal,
): Promise<{ samples: MetricStreamEventV2[]; deleteIds: string[] }> {
  const samples = new Map<string, MetricStreamEventV2>();
  const deleteIds: string[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: true });
  await pipeline(
    body,
    createGunzip(),
    async (source) => {
      let scannedBytes = 0;
      for await (const { payload, terminated } of readMetricStreamArchiveLines(
        source,
        maximumArchiveLineBytes,
      )) {
        scannedBytes += payload.length + Number(terminated);
        if (scannedBytes > maximumArchiveObjectBytes) {
          throw new Error("The expanded IMU archive object exceeds the 32 MiB limit");
        }
        const event = metricStreamRedpandaEventSchema.parse(JSON.parse(decoder.decode(payload)));
        if (isMetricStreamDeletedEvent(event)) {
          const { userId: deleteUserId, channel } = event.scope;
          if ((!deleteUserId || deleteUserId === userId) && (!channel || channel === "imu")) {
            if (!("operationRevision" in event)) {
              throw new Error(
                "Archived IMU deletes without write revisions require legacy reconciliation",
              );
            }
            deleteIds.push(event.eventId);
          }
          continue;
        }
        if (
          isMetricStreamBatchCompletedEvent(event) ||
          event.userId !== userId ||
          event.channel !== "imu"
        ) {
          continue;
        }
        if (event.version === 1) {
          throw new Error(
            "Archived IMU without a write revision requires legacy deletion reconciliation",
          );
        }
        const previous = samples.get(event.id);
        if (!previous || BigInt(event.operationRevision) >= BigInt(previous.operationRevision)) {
          samples.set(event.id, event);
        }
      }
    },
    { signal },
  );
  return { samples: [...samples.values()], deleteIds };
}

export async function requireArchivedImuDeletesApplied(
  client: Pick<ClickHouseMetricStreamInsertClient, "query">,
  deleteIds: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  const acknowledged = await getMetricStreamDeletionAcknowledgements(client, deleteIds, signal);
  if (deleteIds.some((id) => !acknowledged.has(id.toLowerCase()))) {
    throw new Error("Wait for the metric stream sink to apply archived IMU deletes before replay");
  }
}

/** Preserve current rows, including rows already inserted by a partial archive replay. */
export async function planArchivedImuBatch(
  query: NonNullable<ClickHouseMetricStreamInsertClient["query"]>,
  userId: string,
  eligible: ReadonlySet<MetricStreamEventV2>,
): Promise<{ reconcile: MetricStreamEventV2[]; inserts: Set<MetricStreamEventV2> }> {
  const reconcile: MetricStreamEventV2[] = [];
  const inserts = new Set<MetricStreamEventV2>();
  if (eligible.size === 0) return { reconcile, inserts };
  const events = [...eligible];
  const result = await query({
    query: `WITH arrayMap(
        stamp -> parseDateTime64BestEffort(stamp, 6, 'UTC'), {recordedTimes:Array(String)}
      ) AS times
      SELECT sample.id AS id, toString(max(sample.version)) AS version,
        tupleElement(argMax(tuple(sample.activity_id), tuple(sample.version, sample.ingested_at)), 1) AS activity_id
      FROM ${METRIC_STREAM_TABLE} AS sample
      WHERE sample.user_id = {userId:UUID} AND sample.channel = 'imu'
        AND sample.id IN {ids:Array(UUID)}
        AND sample.recorded_at BETWEEN arrayMin(times) AND arrayMax(times)
      GROUP BY sample.id`,
    query_params: {
      userId,
      ids: events.map((event) => event.id),
      recordedTimes: events.map((event) => event.recordedAt),
    },
    format: "JSONEachRow",
  });
  const stored = new Map(
    storedVersionsSchema.parse(await result.json()).map((row) => [row.id, row]),
  );
  for (const event of events) {
    const existing = stored.get(event.id);
    const version = BigInt(event.operationRevision) * 2n + 1n;
    if (!existing || version > BigInt(existing.version)) {
      inserts.add(event);
      reconcile.push(event);
    } else if (
      version === BigInt(existing.version) &&
      existing.activity_id === (event.activityId ?? null)
    ) {
      reconcile.push(event);
    }
  }
  return { reconcile, inserts };
}
