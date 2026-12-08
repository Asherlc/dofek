import { createHash } from "node:crypto";
import { WHOOP_IMU_PACKET_CHANNEL } from "@dofek/providers/whoop-sensors";
import { z } from "zod";
import { captureException } from "../lib/error-reporting.ts";
import {
  ACCOUNT_ERASURE_FENCE_TABLE,
  ACCOUNT_ERASURE_OPERATION_FENCE_TABLE,
  METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE,
  METRIC_STREAM_DELETE_SCOPE_TABLE,
  METRIC_STREAM_PROCESSING_ACKNOWLEDGEMENT_TABLE,
  METRIC_STREAM_TABLE,
  type MetricStreamTargetTable,
  MOTION_SAMPLE_EVIDENCE_TABLE,
  metricStreamTargetTables,
  PROVIDER_DATA_GENERATION_TABLE,
} from "./clickhouse-table.ts";
import {
  getMotionDeviceType,
  isMetricStreamBatchCompletedEvent,
  isMetricStreamDeletedEvent,
  type MetricStreamBatchCompletedEventV1,
  type MetricStreamDeletedEventV3,
  type MetricStreamDeleteScope,
  type MetricStreamRedpandaEvent,
  type MetricStreamRowEvent,
} from "./events.ts";
import type { MetricStreamConsumerBatchContext } from "./redpanda-consumer.ts";

export interface ClickHouseMetricStreamInsertClient {
  command?(options: {
    query: string;
    query_params?: Record<string, unknown>;
    clickhouse_settings?: Record<string, string | number | boolean>;
  }): Promise<unknown>;
  query?(options: {
    query: string;
    query_params?: Record<string, unknown>;
    format: "JSONEachRow";
    clickhouse_settings?: Record<string, string | number | boolean>;
  }): Promise<{ json(): Promise<unknown> }>;
  insert(options: {
    table: MetricStreamTargetTable;
    values: readonly ClickHouseMetricStreamRow[];
    format: "JSONEachRow";
    clickhouse_settings?: Record<string, string | number | boolean>;
  }): Promise<unknown>;
}

export interface ClickHouseMetricStreamRow {
  recorded_at: string;
  user_id: string;
  provider_id: string;
  generation: number;
  external_id: string | null;
  device_id: string | null;
  source_type: string;
  channel: string;
  activity_id: string | null;
  scalar: number | null;
  vector: number[];
  point: string | null;
  metadata: string;
  id: string;
  ingested_at: string;
  is_deleted: 0 | 1;
  version: number | string;
  kafka_topic?: string | null;
  kafka_partition?: number | null;
  kafka_offset?: string | null;
  kafka_recorded_at?: string | null;
}

interface MotionTransportCoordinates {
  topic: string;
  partition: number;
  offset: string;
  timestamp: string | null;
}

function kafkaTimestampToIso(timestamp: string | null | undefined): string | null {
  if (!timestamp) return null;
  const milliseconds = Number(timestamp);
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return null;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const MAX_METRIC_STREAM_ROWS_PER_WRITE = 1_000;
const METRIC_STREAM_HEARTBEAT_INTERVAL_MS = 3_000;

function metricStreamTableForChannel(channel: string): MetricStreamTargetTable {
  return channel === "imu" ? MOTION_SAMPLE_EVIDENCE_TABLE : METRIC_STREAM_TABLE;
}

function normalizePointForClickHouse(point: string | null | undefined): string | null {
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

export function mapMetricStreamEventToClickHouseRow(
  event: MetricStreamRowEvent,
): ClickHouseMetricStreamRow {
  return {
    recorded_at: event.recordedAt,
    user_id: event.userId,
    provider_id: event.providerId,
    generation: event.generation,
    external_id: event.externalId ?? null,
    device_id: event.deviceId ?? null,
    source_type: event.sourceType,
    channel: event.channel,
    activity_id: event.activityId ?? null,
    scalar: event.scalar ?? null,
    vector: event.vector ?? [],
    point: normalizePointForClickHouse(event.point),
    metadata: JSON.stringify(event.metadata ?? null),
    id: event.id,
    ingested_at: new Date().toISOString(),
    is_deleted: 0,
    version: event.version === 1 ? 0 : (BigInt(event.operationRevision) * 2n + 1n).toString(),
  };
}

function mapMotionSampleEvidenceRow(
  event: MetricStreamRowEvent,
  transport?: MotionTransportCoordinates,
): ClickHouseMetricStreamRow {
  const { metadata } = event;
  const reportedDeviceType =
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? metadata.motionDeviceType
      : undefined;
  const motionDeviceType = getMotionDeviceType(reportedDeviceType);
  return {
    ...mapMetricStreamEventToClickHouseRow({
      ...event,
      scalar: null,
      vector: null,
      point: null,
      metadata: motionDeviceType ? { motionDeviceType } : null,
    }),
    point: "",
    kafka_topic: transport?.topic ?? null,
    kafka_partition: transport?.partition ?? null,
    kafka_offset: transport?.offset ?? null,
    kafka_recorded_at: kafkaTimestampToIso(transport?.timestamp),
  };
}

export async function keepMetricStreamHeartbeatAlive<T>(
  context: MetricStreamConsumerBatchContext | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  if (!context) {
    return operation();
  }

  let heartbeatFailure: unknown;
  let heartbeatInFlight: Promise<void> | undefined;
  const heartbeat = (): void => {
    if (heartbeatInFlight || heartbeatFailure) {
      return;
    }
    heartbeatInFlight = context
      .heartbeat()
      .catch((error: unknown) => {
        heartbeatFailure = error;
        captureException(error, {
          tags: {
            metricStreamConsumer: "clickhouse-sink",
            metricStreamFailure: "heartbeat",
          },
        });
      })
      .finally(() => {
        heartbeatInFlight = undefined;
      });
  };
  const timer = setInterval(heartbeat, METRIC_STREAM_HEARTBEAT_INTERVAL_MS);
  const stopHeartbeat = async (): Promise<void> => {
    clearInterval(timer);
    await heartbeatInFlight;
  };

  try {
    const result = await operation();
    await stopHeartbeat();
    if (heartbeatFailure) {
      throw heartbeatFailure;
    }
    return result;
  } catch (error) {
    await stopHeartbeat();
    throw error;
  }
}

const providerDataGenerationRowsSchema = z.array(
  z.object({
    generation: z.coerce.number().int().nonnegative(),
    provider_id: z.string().min(1),
    user_id: z.uuid(),
  }),
);
const deletionAcknowledgementRowsSchema = z.array(z.object({ event_id: z.uuid() }));
const deletionAcknowledgementCountRowsSchema = z.array(
  z.object({ acknowledgement_count: z.coerce.number().int().nonnegative() }),
);
const accountErasureFenceRowsSchema = z.array(z.object({ user_hash: z.string().length(64) }));
const accountErasureOperationFenceRowsSchema = z.array(
  z.object({ operation_hash: z.string().length(64) }),
);

function providerGenerationKey(userId: string, providerId: string): string {
  return `${userId}\0${providerId}`;
}

export async function getMetricStreamDeletionAcknowledgements(
  client: Pick<ClickHouseMetricStreamInsertClient, "query">,
  eventIds: readonly string[],
): Promise<Set<string>> {
  const acknowledgedIds = new Set<string>();
  if (!client.query) return acknowledgedIds;
  for (
    let offset = 0;
    offset < eventIds.length;
    offset += MAX_METRIC_STREAM_DELETE_SCOPES_PER_WRITE
  ) {
    const result = await client.query({
      query: `SELECT event_id
        FROM ${METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE}
        WHERE event_id IN {event_ids:Array(UUID)}`,
      query_params: {
        event_ids: eventIds.slice(offset, offset + MAX_METRIC_STREAM_DELETE_SCOPES_PER_WRITE),
      },
      format: "JSONEachRow",
    });
    for (const { event_id: eventId } of deletionAcknowledgementRowsSchema.parse(
      await result.json(),
    )) {
      acknowledgedIds.add(eventId.toLowerCase());
    }
  }
  return acknowledgedIds;
}

async function isMetricStreamDeletionAcknowledged(
  client: ClickHouseMetricStreamInsertClient,
  eventId: string,
): Promise<boolean> {
  if (!client.query) return false;
  const result = await client.query({
    query: `SELECT 1 AS acknowledgement_count
      FROM ${METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE}
      WHERE event_id = {event_id:UUID}
      LIMIT 1`,
    query_params: { event_id: eventId },
    format: "JSONEachRow",
  });
  return deletionAcknowledgementCountRowsSchema
    .parse(await result.json())
    .some((row) => row.acknowledgement_count > 0);
}

async function filterEventsByProviderGeneration(
  client: ClickHouseMetricStreamInsertClient,
  events: readonly MetricStreamRowEvent[],
): Promise<MetricStreamRowEvent[]> {
  if (events.length === 0) return [];
  if (!client.query) {
    throw new Error("ClickHouse metric-stream ingestion requires a query-capable client");
  }

  const providerScopes = new Map<string, { providerId: string; userId: string }>();
  for (const event of events) {
    providerScopes.set(providerGenerationKey(event.userId, event.providerId), {
      providerId: event.providerId,
      userId: event.userId,
    });
  }

  const queryParams: Record<string, unknown> = {};
  const predicates = [...providerScopes.values()].map((scope, index) => {
    queryParams[`user_id_${index}`] = scope.userId;
    queryParams[`provider_id_${index}`] = scope.providerId;
    return `(user_id = {user_id_${index}:UUID} AND provider_id = {provider_id_${index}:String})`;
  });
  const result = await client.query({
    query: `SELECT user_id, provider_id, max(generation) AS generation
      FROM ${PROVIDER_DATA_GENERATION_TABLE}
      WHERE ${predicates.join(" OR ")}
      GROUP BY user_id, provider_id`,
    query_params: queryParams,
    format: "JSONEachRow",
  });
  const activeGenerations = new Map<string, number>();
  for (const row of providerDataGenerationRowsSchema.parse(await result.json())) {
    activeGenerations.set(providerGenerationKey(row.user_id, row.provider_id), row.generation);
  }

  return events.filter(
    (event) =>
      event.generation >=
      (activeGenerations.get(providerGenerationKey(event.userId, event.providerId)) ?? 0),
  );
}

async function filterEventsByAccountErasureFence(
  client: ClickHouseMetricStreamInsertClient,
  events: readonly MetricStreamRowEvent[],
): Promise<MetricStreamRowEvent[]> {
  if (events.length === 0) return [];
  if (!client.query) {
    throw new Error("ClickHouse metric-stream ingestion requires a query-capable client");
  }
  const userHashes = new Map<string, string>();
  for (const event of events) {
    userHashes.set(event.userId, createHash("sha256").update(event.userId).digest("hex"));
  }
  const result = await client.query({
    query: `SELECT user_hash
      FROM ${ACCOUNT_ERASURE_FENCE_TABLE} FINAL
      WHERE user_hash IN {user_hashes:Array(String)}`,
    query_params: {
      user_hashes: [...userHashes.values()],
    },
    format: "JSONEachRow",
  });
  const erasedUserHashes = new Set(
    accountErasureFenceRowsSchema.parse(await result.json()).map((row) => row.user_hash),
  );
  return events.filter((event) => !erasedUserHashes.has(userHashes.get(event.userId) ?? ""));
}

async function isOperationAccountErasureFenced(
  client: ClickHouseMetricStreamInsertClient,
  operationId: string,
): Promise<boolean> {
  if (!client.query) {
    throw new Error(
      "ClickHouse metric-stream processing acknowledgement requires a query-capable client",
    );
  }
  const operationHash = createHash("sha256").update(operationId).digest("hex");
  const result = await client.query({
    query: `SELECT operation_hash
      FROM ${ACCOUNT_ERASURE_OPERATION_FENCE_TABLE} FINAL
      WHERE operation_hash = {operation_hash:FixedString(64)}
      LIMIT 1`,
    query_params: { operation_hash: operationHash },
    format: "JSONEachRow",
    clickhouse_settings: { log_queries: 0 },
  });
  return accountErasureOperationFenceRowsSchema.parse(await result.json()).length > 0;
}

async function tombstoneMetricStreamIds(
  client: ClickHouseMetricStreamInsertClient,
  table: MetricStreamTargetTable,
  rowIds: readonly string[],
): Promise<void> {
  if (rowIds.length === 0) return;
  if (!client.command) {
    throw new Error(
      "ClickHouse metric-stream generation fencing requires a command-capable client",
    );
  }
  await client.command({
    query: `INSERT INTO ${table} (
        id, activity_id, user_id, recorded_at, channel, provider_id, external_id,
        device_id, source_type, scalar, vector, point, metadata, ingested_at,
        is_deleted, version, generation
      )
      SELECT
        id,
        latest_row.1 AS activity_id,
        latest_row.2 AS user_id,
        latest_row.3 AS recorded_at,
        latest_row.4 AS channel,
        latest_row.5 AS provider_id,
        latest_row.6 AS external_id,
        latest_row.7 AS device_id,
        latest_row.8 AS source_type,
        latest_row.9 AS scalar,
        latest_row.10 AS vector,
        latest_row.11 AS point,
        latest_row.12 AS metadata,
        now64(9) AS ingested_at,
        1 AS is_deleted,
        latest_row.15 + 1 AS version,
        latest_row.13 AS generation
      FROM (
        SELECT
          id,
          argMax(
            tuple(
              activity_id,
              user_id,
              recorded_at,
              channel,
              provider_id,
              external_id,
              device_id,
              source_type,
              scalar,
              vector,
              point,
              metadata,
              generation,
              is_deleted,
              version
            ),
            tuple(version, ingested_at)
          ) AS latest_row
        FROM ${table}
        WHERE id IN {row_ids:Array(UUID)}
        GROUP BY id
      )
      WHERE latest_row.14 = 0`,
    query_params: {
      row_ids: rowIds,
    },
  });
}

async function insertMetricStreamRows(
  client: ClickHouseMetricStreamInsertClient,
  table: MetricStreamTargetTable,
  rows: readonly ClickHouseMetricStreamRow[],
): Promise<void> {
  if (rows.length === 0) return;
  await client.insert({
    table,
    values: rows,
    format: "JSONEachRow",
    // recorded_at / ingested_at are ISO-8601 strings with a trailing Z;
    // ClickHouse only accepts that offset format with best_effort datetime parsing.
    clickhouse_settings: { date_time_input_format: "best_effort" },
  });
}

interface ClickHouseDeleteScopeColumnExpressions {
  activityId: string;
  channel: string;
  externalId: string;
  providerId: string;
  recordedAt: string;
  userId: string;
}

const candidateDeleteScopeColumns = {
  activityId: "candidate_row.activity_id",
  channel: "candidate_row.channel",
  externalId: "candidate_row.external_id",
  providerId: "candidate_row.provider_id",
  recordedAt: "candidate_row.recorded_at",
  userId: "candidate_row.user_id",
} satisfies ClickHouseDeleteScopeColumnExpressions;

const latestDeleteScopeColumns = {
  activityId: "latest_row.1",
  channel: "latest_row.4",
  externalId: "latest_row.6",
  providerId: "latest_row.5",
  recordedAt: "latest_row.3",
  userId: "latest_row.2",
} satisfies ClickHouseDeleteScopeColumnExpressions;

function clickHouseDeleteScopeConditions(
  scope: MetricStreamDeleteScope,
  queryParams: Record<string, unknown>,
  columns: ClickHouseDeleteScopeColumnExpressions,
  parameterSuffix = "",
): string[] {
  const conditions: string[] = [];
  const parameterName = (name: string) => `${name}${parameterSuffix}`;
  if (scope.userId) {
    queryParams[parameterName("user_id")] = scope.userId;
    conditions.push(`${columns.userId} = {${parameterName("user_id")}:UUID}`);
  }
  if (scope.providerId) {
    queryParams[parameterName("provider_id")] = scope.providerId;
    conditions.push(`${columns.providerId} = {${parameterName("provider_id")}:String}`);
  }
  if (scope.externalId === null) {
    conditions.push(`${columns.externalId} IS NULL`);
  } else if (scope.externalId !== undefined) {
    queryParams[parameterName("external_id")] = scope.externalId;
    conditions.push(`${columns.externalId} = {${parameterName("external_id")}:String}`);
  }
  if (scope.channel) {
    queryParams[parameterName("channel")] = scope.channel;
    conditions.push(`${columns.channel} = {${parameterName("channel")}:String}`);
  }
  if (scope.activityId) {
    queryParams[parameterName("activity_id")] = scope.activityId;
    conditions.push(`${columns.activityId} = {${parameterName("activity_id")}:UUID}`);
  }
  if (scope.recordedAtStart) {
    queryParams[parameterName("recorded_at_start")] = scope.recordedAtStart;
    conditions.push(
      `${columns.recordedAt} >= parseDateTime64BestEffort({${parameterName("recorded_at_start")}:String})`,
    );
  }
  if (scope.recordedAtEnd) {
    queryParams[parameterName("recorded_at_end")] = scope.recordedAtEnd;
    conditions.push(
      `${columns.recordedAt} < parseDateTime64BestEffort({${parameterName("recorded_at_end")}:String})`,
    );
  }
  if (conditions.length === 0) {
    throw new Error("Metric stream delete scope produced no ClickHouse conditions");
  }
  return conditions;
}

interface MetricStreamDeleteCommand {
  eventId?: string;
  operationRevision?: string;
  scope: MetricStreamDeleteScope;
}

// Each scope can add seven HTTP parameters. Keep requests below ClickHouse's
// default 1,000-field limit, including the revision and client settings.
const MAX_METRIC_STREAM_DELETE_SCOPES_PER_WRITE = 100;

async function readNewerDeleteScopeVersions(
  client: ClickHouseMetricStreamInsertClient,
  incomingRows: readonly ClickHouseMetricStreamRow[],
): Promise<Map<number, string>> {
  if (incomingRows.length === 0) return new Map();
  if (!client.query)
    throw new Error("ClickHouse metric-stream ingestion requires a query-capable client");
  const result = await client.query({
    query: `SELECT row.row_index AS row_index, toString(max(scope.operation_revision * 2)) AS version
      FROM (
        SELECT event.1 AS row_index, event.2 AS user_id, event.3 AS provider_id,
          event.4 AS activity_id, event.5 AS channel, event.6 AS external_id,
          parseDateTime64BestEffort(event.7, 6) AS recorded_at, toUInt64(event.8) AS version
        FROM (SELECT arrayJoin(arrayZip(
          {row_indexes:Array(UInt16)}, {row_user_ids:Array(UUID)},
          {provider_ids:Array(String)}, {activity_ids:Array(Nullable(UUID))},
          {channels:Array(String)}, {external_ids:Array(Nullable(String))},
          {recorded_ats:Array(String)}, {versions:Array(String)}
        )) AS event)
      ) AS row
      CROSS JOIN (SELECT * FROM ${METRIC_STREAM_DELETE_SCOPE_TABLE} FINAL
        WHERE (user_id IS NULL OR user_id IN {user_ids:Array(UUID)})
          AND operation_revision * 2 > arrayMin(arrayMap(
            row_version -> toUInt64(row_version), {versions:Array(String)}
          ))) AS scope
      WHERE (scope.user_id IS NULL OR scope.user_id = row.user_id)
        AND (scope.provider_id IS NULL OR scope.provider_id = row.provider_id)
        AND (scope.activity_id IS NULL OR scope.activity_id = row.activity_id)
        AND (scope.channel IS NULL OR scope.channel = row.channel)
        AND (scope.external_id_set = 0 OR isNotDistinctFrom(scope.external_id, row.external_id))
        AND (scope.recorded_at_start IS NULL OR row.recorded_at >= scope.recorded_at_start)
        AND (scope.recorded_at_end IS NULL OR row.recorded_at < scope.recorded_at_end)
        AND row.version < scope.operation_revision * 2
      GROUP BY row.row_index`,
    query_params: {
      row_indexes: incomingRows.map((_row, index) => index),
      row_user_ids: incomingRows.map((row) => row.user_id),
      provider_ids: incomingRows.map((row) => row.provider_id),
      activity_ids: incomingRows.map((row) => row.activity_id),
      channels: incomingRows.map((row) => row.channel),
      external_ids: incomingRows.map((row) => row.external_id),
      recorded_ats: incomingRows.map((row) => row.recorded_at),
      versions: incomingRows.map((row) => String(row.version)),
      user_ids: [...new Set(incomingRows.map((row) => row.user_id))],
    },
    format: "JSONEachRow",
  });
  return new Map(
    z
      .array(
        z.object({ row_index: z.number().int().nonnegative(), version: z.string().regex(/^\d+$/) }),
      )
      .parse(await result.json())
      .map((row) => [row.row_index, row.version]),
  );
}

async function tombstoneRowsWithNewerDeleteScopes(
  client: ClickHouseMetricStreamInsertClient,
  table: MetricStreamTargetTable,
  incomingRows: readonly ClickHouseMetricStreamRow[],
): Promise<void> {
  // Live inserts precede this read, and scope persistence precedes the delete
  // scan. Concurrent sinks therefore cannot both miss an overlapping write.
  const guards = await readNewerDeleteScopeVersions(client, incomingRows);
  const rows = incomingRows.flatMap((row, index) => {
    const version = guards.get(index);
    return version && BigInt(row.version) < BigInt(version)
      ? [{ ...row, is_deleted: 1 as const, version }]
      : [];
  });
  await insertMetricStreamRows(client, table, rows);
}

function buildMetricStreamScopeTombstone(
  table: MetricStreamTargetTable,
  deletes: readonly MetricStreamDeleteCommand[],
  operationRevision: string | undefined,
): { query: string; query_params: Record<string, unknown> } {
  const queryParams: Record<string, unknown> = {};
  const replacementVersionExpression = operationRevision
    ? "{replacement_version:UInt64}"
    : "latest_row.15 + 1";
  if (operationRevision) {
    queryParams.replacement_version = (BigInt(operationRevision) * 2n).toString();
  }
  const isBatch = deletes.length > 1;
  const candidatePredicates = deletes.map((event, index) =>
    clickHouseDeleteScopeConditions(
      event.scope,
      queryParams,
      candidateDeleteScopeColumns,
      isBatch ? `_${index}` : "",
    ),
  );
  const latestPredicates = deletes.map((event, index) =>
    clickHouseDeleteScopeConditions(
      event.scope,
      queryParams,
      latestDeleteScopeColumns,
      isBatch ? `_${index}` : "",
    ),
  );
  // IDs bind user/provider/time. Resolve candidate tuples in one scan, then
  // recheck mutable scope fields against each identity's complete latest row.
  const scopedCandidates = `SELECT candidate_row.id AS id, candidate_row.user_id AS user_id,
            candidate_row.provider_id AS provider_id, candidate_row.recorded_at AS recorded_at
          FROM ${table} AS candidate_row
          WHERE ${candidatePredicates
            .map((conditions) => `(${conditions.join(" AND ")})`)
            .join(" OR ")}
          GROUP BY candidate_row.id, candidate_row.user_id,
            candidate_row.provider_id, candidate_row.recorded_at`;
  const latestScopePredicate = latestPredicates
    .map((conditions) => `(${conditions.join(" AND ")})`)
    .join(" OR ");

  return {
    query: `INSERT INTO ${table} (
        id, activity_id, user_id, recorded_at, channel, provider_id, external_id,
        device_id, source_type, scalar, vector, point, metadata, ingested_at,
        is_deleted, version, generation
      )
      SELECT
        id,
        latest_row.1 AS activity_id,
        latest_row.2 AS user_id,
        latest_row.3 AS recorded_at,
        latest_row.4 AS channel,
        latest_row.5 AS provider_id,
        latest_row.6 AS external_id,
        latest_row.7 AS device_id,
        latest_row.8 AS source_type,
        latest_row.9 AS scalar,
        latest_row.10 AS vector,
        latest_row.11 AS point,
        latest_row.12 AS metadata,
        now64(9) AS ingested_at,
        1 AS is_deleted,
        ${replacementVersionExpression} AS version,
        latest_row.13 AS generation
      FROM (
        SELECT
          metric_stream_row.id AS id,
          argMax(
            tuple(
              metric_stream_row.activity_id,
              metric_stream_row.user_id,
              metric_stream_row.recorded_at,
              metric_stream_row.channel,
              metric_stream_row.provider_id,
              metric_stream_row.external_id,
              metric_stream_row.device_id,
              metric_stream_row.source_type,
              metric_stream_row.scalar,
              metric_stream_row.vector,
              metric_stream_row.point,
              metric_stream_row.metadata,
              metric_stream_row.generation,
              metric_stream_row.is_deleted,
              metric_stream_row.version
            ),
            tuple(metric_stream_row.version, metric_stream_row.ingested_at)
          ) AS latest_row
        FROM ${table} AS metric_stream_row
        WHERE (metric_stream_row.id, metric_stream_row.user_id,
            metric_stream_row.provider_id, metric_stream_row.recorded_at) IN (
            SELECT id, user_id, provider_id, recorded_at FROM (
              ${scopedCandidates}
            )
          )
        GROUP BY metric_stream_row.id
      )
      WHERE (${latestScopePredicate})
        AND latest_row.14 = 0
        AND lower(hex(SHA256(toString(latest_row.2)))) NOT IN (
          SELECT user_hash
          FROM ${ACCOUNT_ERASURE_FENCE_TABLE} FINAL
        )`,
    query_params: queryParams,
  };
}

async function markMetricStreamDeleteCommandsInClickHouse(
  client: Pick<ClickHouseMetricStreamInsertClient, "command">,
  deletes: readonly MetricStreamDeleteCommand[],
): Promise<void> {
  if (deletes.length === 0) return;
  if (!client.command) {
    throw new Error("ClickHouse metric-stream deletion requires a command-capable client");
  }
  const operationRevision = deletes[0]?.operationRevision;
  if (deletes.some((event) => event.operationRevision !== operationRevision)) {
    throw new Error("ClickHouse metric-stream deletion batch requires one operation revision");
  }
  if (deletes.length > MAX_METRIC_STREAM_DELETE_SCOPES_PER_WRITE) {
    for (
      let offset = 0;
      offset < deletes.length;
      offset += MAX_METRIC_STREAM_DELETE_SCOPES_PER_WRITE
    ) {
      await markMetricStreamDeleteCommandsInClickHouse(
        client,
        deletes.slice(offset, offset + MAX_METRIC_STREAM_DELETE_SCOPES_PER_WRITE),
      );
    }
    return;
  }
  const tombstones = metricStreamTargetTables.flatMap((table) => {
    const eligibleDeletes = deletes.filter(
      // Activity-scoped IMU vectors and narrow motion evidence can contain the same event.
      ({ scope }) => table === METRIC_STREAM_TABLE || !scope.channel || scope.channel === "imu",
    );
    return eligibleDeletes.length
      ? [buildMetricStreamScopeTombstone(table, eligibleDeletes, operationRevision)]
      : [];
  });
  if (operationRevision) {
    const scopes = deletes.map(({ scope }) => ({
      user_id: scope.userId ?? null,
      provider_id: scope.providerId ?? null,
      activity_id: scope.activityId ?? null,
      channel: scope.channel ?? null,
      external_id: scope.externalId ?? null,
      external_id_set: scope.externalId === undefined ? 0 : 1,
      recorded_at_start: scope.recordedAtStart ?? null,
      recorded_at_end: scope.recordedAtEnd ?? null,
      operation_revision: operationRevision,
    }));
    await client.command({
      query: `INSERT INTO ${METRIC_STREAM_DELETE_SCOPE_TABLE} FORMAT JSONEachRow\n${scopes.map((scope) => JSON.stringify(scope)).join("\n")}`,
      clickhouse_settings: { date_time_input_format: "best_effort" },
    });
  }
  for (const tombstone of tombstones) await client.command(tombstone);
  const acknowledgementRows = deletes
    .flatMap(({ eventId }) => (eventId ? [{ event_id: eventId }] : []))
    .map((row) => JSON.stringify(row));
  if (acknowledgementRows.length > 0) {
    await client.command({
      query: `INSERT INTO ${METRIC_STREAM_DELETE_ACKNOWLEDGEMENT_TABLE} (event_id)
        FORMAT JSONEachRow\n${acknowledgementRows.join("\n")}`,
    });
  }
}

export async function markMetricStreamScopesDeletedInClickHouse(
  client: Pick<ClickHouseMetricStreamInsertClient, "command">,
  events: readonly MetricStreamDeletedEventV3[],
): Promise<void> {
  await markMetricStreamDeleteCommandsInClickHouse(client, events);
}

export async function markMetricStreamScopeDeletedInClickHouse(
  client: ClickHouseMetricStreamInsertClient,
  scope: MetricStreamDeleteScope,
  eventId?: string,
  operationRevision?: string,
): Promise<void> {
  await markMetricStreamDeleteCommandsInClickHouse(client, [{ scope, eventId, operationRevision }]);
}

export async function applyMetricStreamEventsToClickHouse(
  client: ClickHouseMetricStreamInsertClient,
  events: readonly MetricStreamRedpandaEvent[],
  context?: MetricStreamConsumerBatchContext,
  activityImu?: {
    select(events: readonly MetricStreamRowEvent[]): Promise<ReadonlySet<MetricStreamRowEvent>>;
    archiveInserts?: ReadonlySet<MetricStreamRowEvent>;
  },
): Promise<number> {
  let inserted = 0;
  let rowBuffer: MetricStreamRowEvent[] = [];
  // Transport provenance is keyed by event identity so that fence/generation
  // filtering and flush splitting cannot shift coordinates onto the wrong row:
  // filters preserve object references, and coordinates were bound by batch index.
  const transportByEvent = new Map<MetricStreamRowEvent, MotionTransportCoordinates>();
  if (context) {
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
  }
  const heartbeat = async (): Promise<void> => {
    if (context) {
      await context.heartbeat();
    }
  };
  const flushRows = async () => {
    if (rowBuffer.length > 0) {
      await keepMetricStreamHeartbeatAlive(context, async () => {
        const archiveInserts = activityImu?.archiveInserts;
        const accountActiveEvents = await filterEventsByAccountErasureFence(client, rowBuffer);
        const activeEvents = archiveInserts
          ? await filterEventsByProviderGeneration(client, accountActiveEvents)
          : accountActiveEvents;
        const scopedImu = await activityImu?.select(activeEvents);
        for (const table of metricStreamTargetTables) {
          // Scoped archive imports restore replay vectors only.
          if (archiveInserts && table === MOTION_SAMPLE_EVIDENCE_TABLE) continue;
          const targetEvents = activeEvents.filter(
            (event) =>
              metricStreamTableForChannel(event.channel) === table ||
              (table === METRIC_STREAM_TABLE && scopedImu?.has(event)),
          );
          if (targetEvents.length === 0) continue;
          const mapRow = (event: MetricStreamRowEvent): ClickHouseMetricStreamRow =>
            table === METRIC_STREAM_TABLE
              ? mapMetricStreamEventToClickHouseRow(event)
              : mapMotionSampleEvidenceRow(event, transportByEvent.get(event));
          const rows = targetEvents.map(mapRow);
          let rowsToInsert = archiveInserts
            ? targetEvents.filter((event) => archiveInserts.has(event)).map(mapRow)
            : rows;
          if (archiveInserts) {
            // Check fences before publishing an archived vector. A terminal
            // error after insertion may leave an equal-version serving row.
            const deleted = await readNewerDeleteScopeVersions(client, rowsToInsert);
            rowsToInsert = rowsToInsert.filter((_row, index) => !deleted.has(index));
          }
          await insertMetricStreamRows(client, table, rowsToInsert);
          await tombstoneRowsWithNewerDeleteScopes(client, table, rows);
          const currentGenerationEvents = await filterEventsByProviderGeneration(
            client,
            targetEvents,
          );
          const currentEventIds = new Set(currentGenerationEvents.map((event) => event.id));
          const staleEventIds = [
            ...new Set(
              targetEvents
                .filter((event) => !currentEventIds.has(event.id))
                .map((event) => event.id),
            ),
          ];
          await tombstoneMetricStreamIds(client, table, staleEventIds);
          if (table === METRIC_STREAM_TABLE) {
            inserted += archiveInserts
              ? rowsToInsert.filter((row) => currentEventIds.has(row.id)).length
              : currentGenerationEvents.length;
          }
        }
        rowBuffer = [];
      });
      await heartbeat();
    }
  };

  const acknowledgeProcessingBatch = async (
    event: MetricStreamBatchCompletedEventV1,
    eventIndex: number,
  ): Promise<void> => {
    if (!context) {
      throw new Error("metric-stream processing marker requires Kafka batch context");
    }
    const markerOffset = context.eventOffsets[eventIndex];
    if (markerOffset === undefined) {
      throw new Error("metric-stream processing marker is missing its Kafka offset");
    }
    if (!client.command) {
      throw new Error(
        "ClickHouse metric-stream processing acknowledgement requires a command-capable client",
      );
    }
    if (await isOperationAccountErasureFenced(client, event.operationId)) {
      return;
    }
    await client.command({
      query: `INSERT INTO ${METRIC_STREAM_PROCESSING_ACKNOWLEDGEMENT_TABLE} (
          operation_id,
          batch_id,
          dataset_keys,
          expected_event_count,
          topic,
          topic_partition,
          marker_offset
        ) VALUES (
          {operation_id:UUID},
          {batch_id:String},
          {dataset_keys:Array(String)},
          {expected_event_count:UInt64},
          {topic:String},
          {partition:Int32},
          {marker_offset:UInt64}
        )`,
      query_params: {
        operation_id: event.operationId,
        batch_id: event.batchId,
        dataset_keys: event.datasetKeys,
        expected_event_count: event.expectedEventCount,
        topic: context.topic,
        partition: context.partition,
        marker_offset: markerOffset,
      },
    });
  };

  let eventIndex = 0;
  while (eventIndex < events.length) {
    const event = events[eventIndex];
    if (!event) {
      break;
    }
    if (isMetricStreamBatchCompletedEvent(event)) {
      await flushRows();
      await heartbeat();
      await keepMetricStreamHeartbeatAlive(context, () =>
        acknowledgeProcessingBatch(event, eventIndex),
      );
      await heartbeat();
      eventIndex += 1;
      continue;
    }
    if (isMetricStreamDeletedEvent(event)) {
      await flushRows();
      await heartbeat();
      if ("operationRevision" in event) {
        const deleteRun: MetricStreamDeletedEventV3[] = [];
        let nextEventIndex = eventIndex;
        while (nextEventIndex < events.length) {
          const candidate = events[nextEventIndex];
          if (
            !candidate ||
            !isMetricStreamDeletedEvent(candidate) ||
            !("operationRevision" in candidate) ||
            candidate.operationRevision !== event.operationRevision
          ) {
            break;
          }
          deleteRun.push(candidate);
          nextEventIndex += 1;
        }
        const acknowledgedIds = await keepMetricStreamHeartbeatAlive(context, () =>
          getMetricStreamDeletionAcknowledgements(
            client,
            deleteRun.map((deleteEvent) => deleteEvent.eventId),
          ),
        );
        const unacknowledgedDeletes = deleteRun.filter(
          ({ eventId }) => !acknowledgedIds.has(eventId.toLowerCase()),
        );
        await heartbeat();
        await keepMetricStreamHeartbeatAlive(context, () =>
          markMetricStreamScopesDeletedInClickHouse(client, unacknowledgedDeletes),
        );
        await heartbeat();
        eventIndex = nextEventIndex;
        continue;
      }
      if (
        "eventId" in event &&
        (await keepMetricStreamHeartbeatAlive(context, () =>
          isMetricStreamDeletionAcknowledged(client, event.eventId),
        ))
      ) {
        await heartbeat();
        eventIndex += 1;
        continue;
      }
      await keepMetricStreamHeartbeatAlive(context, () =>
        markMetricStreamScopeDeletedInClickHouse(
          client,
          event.scope,
          "eventId" in event ? event.eventId : undefined,
          undefined,
        ),
      );
      await heartbeat();
      eventIndex += 1;
      continue;
    }
    if (event.channel !== WHOOP_IMU_PACKET_CHANNEL) {
      rowBuffer.push(event);
      if (rowBuffer.length >= MAX_METRIC_STREAM_ROWS_PER_WRITE) {
        await flushRows();
      }
    }
    eventIndex += 1;
  }

  await flushRows();
  return inserted;
}
