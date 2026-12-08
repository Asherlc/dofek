import { performance } from "node:perf_hooks";
import { z } from "zod";
import { captureException } from "../lib/error-reporting.ts";

import {
  MAXIMUM_EXPANDED_ACTIVITY_IDS,
  MAXIMUM_EXPANSION_ITERATIONS,
} from "./activity-data-integrity-scope-policy.ts";

const MAXIMUM_UINT64 = (1n << 64n) - 1n;
const DEFAULT_CDC_READINESS_TIMEOUT_MS = 120_000;
const DEFAULT_CDC_READINESS_POLL_INTERVAL_MS = 2_000;
const postgresUuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "must be a UUID");
const clickHouseUtcDateTimeSchema = z.union([
  z.date(),
  z
    .string()
    .transform((value) =>
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)
        ? `${value.replace(" ", "T")}Z`
        : value,
    )
    .pipe(z.iso.datetime({ offset: true }))
    .transform((value) => new Date(value)),
]);

export const uint64StringSchema = z
  .union([z.string().regex(/^\d+$/), z.number().int().nonnegative().safe()])
  .transform((value) => String(value))
  .refine((value) => BigInt(value) <= MAXIMUM_UINT64, "refresh_version exceeds UInt64");

export const clickHouseSourceRowSchema = z
  .object({
    activity_id: postgresUuidSchema,
    provider_id: z.string().min(1),
    user_id: postgresUuidSchema,
    canonical_type: z.string().min(1),
    started_at: clickHouseUtcDateTimeSchema,
    ended_at: clickHouseUtcDateTimeSchema.nullable().optional(),
    timezone: z.string().nullable(),
    start_utc_offset_minutes: z.coerce.number().int().nullable(),
    end_utc_offset_minutes: z.coerce.number().int().nullable(),
    local_time_source: z.string().min(1),
    rejected_provider_timezone: z.string().nullable().optional(),
    rejected_provider_start_utc_offset_minutes: z.coerce.number().int().nullable().optional(),
    rejected_provider_end_utc_offset_minutes: z.coerce.number().int().nullable().optional(),
    refresh_version: uint64StringSchema,
    is_deleted: z.coerce.number().int().min(0).max(1),
  })
  .passthrough();

export const clickHouseGroupRowSchema = z
  .object({
    activity_id: postgresUuidSchema,
    group_id: z.string().nullable(),
    refresh_version: uint64StringSchema,
    is_deleted: z.coerce.number().int().min(0).max(1),
  })
  .passthrough();

export const clickHouseMatchRowSchema = z
  .object({
    activity_id: postgresUuidSchema,
    duplicate_activity_id: postgresUuidSchema,
    refresh_version: uint64StringSchema,
    is_deleted: z.coerce.number().int().min(0).max(1),
  })
  .passthrough();

export const clickHouseDerivedActivityRowSchema = z
  .object({
    activity_id: postgresUuidSchema,
    user_id: postgresUuidSchema,
    refresh_version: uint64StringSchema,
    is_deleted: z.coerce.number().int().min(0).max(1),
  })
  .passthrough();

export const clickHouseDedupedActivityRowSchema = clickHouseDerivedActivityRowSchema.extend({
  provider_id: z.string().min(1),
  canonical_type: z.string().min(1),
  member_activity_ids: z.array(postgresUuidSchema),
  origin_evidence: z.array(
    z.object({
      upstreamMemberActivityId: postgresUuidSchema,
      downstreamMemberActivityId: postgresUuidSchema,
      field: z.string(),
      value: z.string(),
    }),
  ),
});

export const clickHouseDerivedMemberRowSchema = clickHouseDerivedActivityRowSchema.extend({
  member_activity_id: postgresUuidSchema,
});

export const componentSchema = z.object({
  groupId: z.string(),
  memberActivityIds: z.array(postgresUuidSchema),
});

export type ClickHouseSourceRow = z.infer<typeof clickHouseSourceRowSchema>;
export type ClickHouseMatchRow = z.infer<typeof clickHouseMatchRowSchema>;
export type ClickHouseGroupRow = z.infer<typeof clickHouseGroupRowSchema>;
export type ClickHouseDerivedActivityRow = z.infer<typeof clickHouseDerivedActivityRowSchema>;
export type ClickHouseDedupedActivityRow = z.infer<typeof clickHouseDedupedActivityRowSchema>;
export type ClickHouseDerivedMemberRow = z.infer<typeof clickHouseDerivedMemberRowSchema>;

export interface ActivityIntegrityClickHouseClient {
  query(options: {
    query: string;
    format: "JSONEachRow";
    query_params?: Record<string, unknown>;
    clickhouse_settings?: Record<string, string | number | boolean>;
  }): Promise<{ json(): Promise<unknown> }>;
  insert?(options: {
    table: string;
    values: readonly object[];
    format: "JSONEachRow";
  }): Promise<unknown>;
}

export interface DerivedSnapshot {
  sourceRows: ClickHouseSourceRow[];
  matchRows: ClickHouseMatchRow[];
  groupRows: ClickHouseGroupRow[];
  dedupedRows: ClickHouseDedupedActivityRow[];
  memberRows: ClickHouseDerivedMemberRow[];
  sensorSampleRows: ClickHouseDerivedActivityRow[];
  sensorSummaryRows: ClickHouseDerivedActivityRow[];
  summaryRows: ClickHouseDerivedActivityRow[];
  components: Array<z.infer<typeof componentSchema>>;
  highestVersion: string;
  activityIds: string[];
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

export async function queryClickHouseRows<T extends object>(
  client: ActivityIntegrityClickHouseClient,
  schema: z.ZodType<T>,
  query: string,
  queryParams: Record<string, unknown>,
): Promise<T[]> {
  const response = await client.query({
    query,
    query_params: queryParams,
    format: "JSONEachRow",
    clickhouse_settings: {
      output_format_json_quote_64bit_integers: 1,
      date_time_output_format: "iso",
    },
  });
  return z.array(schema).parse(await response.json());
}

function buildComponents(groupRows: ClickHouseGroupRow[]) {
  const membersByGroup = new Map<string, string[]>();
  for (const row of groupRows) {
    if (row.is_deleted !== 0 || row.group_id == null) continue;
    const members = membersByGroup.get(row.group_id) ?? [];
    members.push(row.activity_id);
    membersByGroup.set(row.group_id, members);
  }
  return [...membersByGroup.entries()]
    .map(([groupId, memberActivityIds]) => ({
      groupId,
      memberActivityIds: unique(memberActivityIds).sort(),
    }))
    .sort((left, right) => left.groupId.localeCompare(right.groupId));
}

function maxVersion(rows: Array<{ refresh_version: string }>): string {
  let highest = 0n;
  for (const row of rows) {
    const version = BigInt(row.refresh_version);
    if (version > highest) highest = version;
  }
  return highest.toString();
}

export async function snapshotDerivedRows(
  client: ActivityIntegrityClickHouseClient,
  userId: string,
  selectedActivityIds: readonly string[],
  includeDeleted = false,
): Promise<DerivedSnapshot> {
  if (selectedActivityIds.length === 0) {
    return {
      sourceRows: [],
      matchRows: [],
      groupRows: [],
      dedupedRows: [],
      memberRows: [],
      sensorSampleRows: [],
      sensorSummaryRows: [],
      summaryRows: [],
      components: [],
      highestVersion: "0",
      activityIds: [],
    };
  }
  const selectedIds = unique(selectedActivityIds);
  const lifecycleFilter = includeDeleted ? "" : "AND selected_duplicate_groups.is_deleted = 0";
  const queryMatchRows = (activityIds: readonly string[]) =>
    queryClickHouseRows(
      client,
      clickHouseMatchRowSchema,
      `SELECT
  duplicate_matches.activity_id AS activity_id,
  duplicate_matches.duplicate_activity_id AS duplicate_activity_id,
  toString(duplicate_matches.refresh_version) AS refresh_version,
  duplicate_matches.is_deleted AS is_deleted
FROM analytics.activity_duplicate_matches AS duplicate_matches FINAL
INNER JOIN analytics.activity_source_records AS left_source FINAL
  ON left_source.activity_id = duplicate_matches.activity_id
  AND left_source.user_id = {userId:UUID}
  ${includeDeleted ? "" : "AND left_source.is_deleted = 0"}
INNER JOIN analytics.activity_source_records AS right_source FINAL
  ON right_source.activity_id = duplicate_matches.duplicate_activity_id
  AND right_source.user_id = {userId:UUID}
  ${includeDeleted ? "" : "AND right_source.is_deleted = 0"}
WHERE (
    duplicate_matches.activity_id IN {activityIds:Array(UUID)}
    OR duplicate_matches.duplicate_activity_id IN {activityIds:Array(UUID)}
  )
  ${includeDeleted ? "" : "AND duplicate_matches.is_deleted = 0"}
ORDER BY duplicate_matches.activity_id, duplicate_matches.duplicate_activity_id`,
      { userId, activityIds },
    );
  const queryGroupRows = (activityIds: readonly string[]) =>
    queryClickHouseRows(
      client,
      clickHouseGroupRowSchema,
      `WITH selected_groups AS (
  SELECT group_id
  FROM analytics.activity_duplicate_groups AS selected_duplicate_groups FINAL
  INNER JOIN analytics.activity_source_records AS selected_source FINAL
    ON selected_source.activity_id = selected_duplicate_groups.activity_id
    AND selected_source.user_id = {userId:UUID}
    ${includeDeleted ? "" : "AND selected_source.is_deleted = 0"}
  WHERE selected_duplicate_groups.activity_id IN {activityIds:Array(UUID)}
    ${lifecycleFilter}
)
SELECT
  duplicate_groups.activity_id AS activity_id,
  duplicate_groups.group_id AS group_id,
  toString(duplicate_groups.refresh_version) AS refresh_version,
  duplicate_groups.is_deleted AS is_deleted
FROM analytics.activity_duplicate_groups AS duplicate_groups FINAL
INNER JOIN analytics.activity_source_records AS source_records FINAL
  ON source_records.activity_id = duplicate_groups.activity_id
  AND source_records.user_id = {userId:UUID}
  ${includeDeleted ? "" : "AND source_records.is_deleted = 0"}
WHERE (
    duplicate_groups.activity_id IN {activityIds:Array(UUID)}
    OR duplicate_groups.group_id IN (SELECT group_id FROM selected_groups)
  )
  ${includeDeleted ? "" : "AND duplicate_groups.is_deleted = 0"}
ORDER BY duplicate_groups.activity_id`,
      { userId, activityIds },
    );

  let activityIds = selectedIds;
  let matchRows: ClickHouseMatchRow[] = [];
  let groupRows: ClickHouseGroupRow[] = [];
  for (let iteration = 0; ; iteration += 1) {
    if (iteration >= MAXIMUM_EXPANSION_ITERATIONS) {
      throw new Error(
        `activity integrity expansion did not reach a fixpoint within ${MAXIMUM_EXPANSION_ITERATIONS} iterations`,
      );
    }
    matchRows = await queryMatchRows(activityIds);
    groupRows = await queryGroupRows(activityIds);
    const expandedActivityIds = unique([
      ...activityIds,
      ...matchRows.flatMap((row) => [row.activity_id, row.duplicate_activity_id]),
      ...groupRows.map((row) => row.activity_id),
    ]);
    if (expandedActivityIds.length > MAXIMUM_EXPANDED_ACTIVITY_IDS) {
      throw new Error(
        `activity integrity expansion exceeded ${MAXIMUM_EXPANDED_ACTIVITY_IDS} activities`,
      );
    }
    if (expandedActivityIds.length === activityIds.length) break;
    activityIds = expandedActivityIds;
  }
  const dedupedRows = await queryClickHouseRows(
    client,
    clickHouseDedupedActivityRowSchema,
    `SELECT deduped.* REPLACE(toString(deduped.refresh_version) AS refresh_version)
FROM analytics.deduped_activities AS deduped FINAL
WHERE deduped.user_id = {userId:UUID}
  AND (
    deduped.activity_id IN {activityIds:Array(UUID)}
    OR hasAny(deduped.member_activity_ids, {activityIds:Array(UUID)})
  )
  ${includeDeleted ? "" : "AND deduped.is_deleted = 0"}
ORDER BY deduped.activity_id`,
    { userId, activityIds },
  );
  activityIds = unique([...activityIds, ...dedupedRows.flatMap((row) => row.member_activity_ids)]);
  const sourceRows = await queryClickHouseRows(
    client,
    clickHouseSourceRowSchema,
    `SELECT source_records.* REPLACE(
  toString(source_records.refresh_version) AS refresh_version
)
FROM analytics.activity_source_records AS source_records FINAL
WHERE source_records.user_id = {userId:UUID}
  AND source_records.activity_id IN {activityIds:Array(UUID)}
  ${includeDeleted ? "" : "AND source_records.is_deleted = 0"}
ORDER BY source_records.activity_id`,
    { userId, activityIds },
  );
  const canonicalActivityIds = unique([
    ...activityIds,
    ...dedupedRows.map((row) => row.activity_id),
  ]);
  const memberRows = await queryClickHouseRows(
    client,
    clickHouseDerivedMemberRowSchema,
    `SELECT members.* REPLACE(toString(members.refresh_version) AS refresh_version)
FROM analytics.deduped_activity_members AS members FINAL
WHERE members.user_id = {userId:UUID}
  AND (
    members.member_activity_id IN {activityIds:Array(UUID)}
    OR members.activity_id IN {canonicalActivityIds:Array(UUID)}
  )
  ${includeDeleted ? "" : "AND members.is_deleted = 0"}
ORDER BY members.member_activity_id`,
    { userId, activityIds, canonicalActivityIds },
  );
  const sensorSummaryRows = await queryClickHouseRows(
    client,
    clickHouseDerivedActivityRowSchema,
    `SELECT summary.* REPLACE(toString(summary.refresh_version) AS refresh_version)
FROM analytics.activity_sensor_summary_rows AS summary FINAL
WHERE summary.user_id = {userId:UUID}
  AND summary.activity_id IN {canonicalActivityIds:Array(UUID)}
  ${includeDeleted ? "" : "AND summary.is_deleted = 0"}
ORDER BY summary.activity_id`,
    { userId, canonicalActivityIds },
  );
  const sensorSampleRows = await queryClickHouseRows(
    client,
    clickHouseDerivedActivityRowSchema,
    `SELECT sample.* REPLACE(toString(sample.refresh_version) AS refresh_version)
FROM analytics.activity_sensor_sample AS sample FINAL
WHERE sample.user_id = {userId:UUID}
  AND sample.activity_id IN {canonicalActivityIds:Array(UUID)}
  ${includeDeleted ? "" : "AND sample.is_deleted = 0"}
ORDER BY sample.activity_id, sample.channel, sample.recorded_at`,
    { userId, canonicalActivityIds },
  );
  const summaryRows = await queryClickHouseRows(
    client,
    clickHouseDerivedActivityRowSchema,
    `SELECT summary.* REPLACE(toString(summary.refresh_version) AS refresh_version)
FROM analytics.activity_summary_rows AS summary FINAL
WHERE summary.user_id = {userId:UUID}
  AND summary.activity_id IN {canonicalActivityIds:Array(UUID)}
  ${includeDeleted ? "" : "AND summary.is_deleted = 0"}
ORDER BY summary.activity_id`,
    { userId, canonicalActivityIds },
  );
  return {
    sourceRows,
    matchRows,
    groupRows,
    dedupedRows,
    memberRows,
    sensorSampleRows,
    sensorSummaryRows,
    summaryRows,
    components: buildComponents(groupRows),
    highestVersion: maxVersion([
      ...sourceRows,
      ...matchRows,
      ...groupRows,
      ...dedupedRows,
      ...memberRows,
      ...sensorSampleRows,
      ...sensorSummaryRows,
      ...summaryRows,
    ]),
    activityIds,
  };
}

export async function snapshotDerivedRowsOrNull(
  client: ActivityIntegrityClickHouseClient,
  userId: string,
  selectedIds: readonly string[],
): Promise<DerivedSnapshot | null> {
  try {
    return await snapshotDerivedRows(client, userId, selectedIds);
  } catch (error) {
    captureException(error);
    return null;
  }
}

export function incompatibleMemberCount(snapshot: DerivedSnapshot): number {
  const sourceById = new Map(snapshot.sourceRows.map((row) => [row.activity_id, row]));
  const genericCanonicalTypes = new Set(["cardio", "other"]);
  const compatibleRecordingAppTypes = new Map([
    ["stretching", "yoga"],
    ["yoga", "stretching"],
  ]);
  let count = 0;
  for (const deduped of snapshot.dedupedRows) {
    const inferredCopyType = compatibleRecordingAppTypes.get(deduped.canonical_type);
    const inferredDownstreams =
      inferredCopyType === undefined
        ? []
        : deduped.origin_evidence.flatMap((evidence) => {
            if (evidence.field !== "recording_app_match") return [];
            if (!deduped.member_activity_ids.includes(evidence.upstreamMemberActivityId)) {
              return [];
            }
            if (!deduped.member_activity_ids.includes(evidence.downstreamMemberActivityId)) {
              return [];
            }
            const upstream = sourceById.get(evidence.upstreamMemberActivityId);
            const downstream = sourceById.get(evidence.downstreamMemberActivityId);
            if (!upstream || !downstream) return [];
            if (upstream.canonical_type !== deduped.canonical_type) return [];
            if (downstream.canonical_type !== inferredCopyType) return [];
            return [downstream];
          });
    for (const memberActivityId of deduped.member_activity_ids) {
      const member = sourceById.get(memberActivityId);
      if (!member) continue;
      const genericMemberSupportsSpecificRepresentative =
        genericCanonicalTypes.has(member.canonical_type) &&
        !genericCanonicalTypes.has(deduped.canonical_type);
      const memberMatchesInferredCopyType =
        inferredCopyType !== undefined &&
        member.canonical_type === inferredCopyType &&
        inferredDownstreams.some(
          (downstream) =>
            member.activity_id === downstream.activity_id ||
            (member.provider_id !== downstream.provider_id &&
              member.started_at.getTime() === downstream.started_at.getTime() &&
              member.ended_at != null &&
              downstream.ended_at != null &&
              member.ended_at.getTime() === downstream.ended_at.getTime()),
        );
      if (
        (member.canonical_type !== deduped.canonical_type &&
          !genericMemberSupportsSpecificRepresentative &&
          !memberMatchesInferredCopyType) ||
        (deduped.canonical_type === "other" && member.provider_id !== deduped.provider_id)
      ) {
        count += 1;
      }
    }
  }
  return count;
}

function memberSetKey(memberActivityIds: readonly string[]): string {
  return [...memberActivityIds].sort().join(",");
}

export function assertActivityIntegrityRebuild(
  before: DerivedSnapshot,
  after: DerivedSnapshot,
): void {
  const priorHighestVersion = BigInt(before.highestVersion);
  const models = [
    ["activity_source_records", after.sourceRows],
    ["activity_duplicate_matches", after.matchRows],
    ["activity_duplicate_groups", after.groupRows],
    ["deduped_activities", after.dedupedRows],
    ["deduped_activity_members", after.memberRows],
    ["activity_sensor_sample", after.sensorSampleRows],
    ["activity_sensor_summary_rows", after.sensorSummaryRows],
    ["activity_summary_rows", after.summaryRows],
  ] as const;
  for (const [model, rows] of models) {
    if (rows.some((row) => BigInt(row.refresh_version) <= priorHighestVersion)) {
      throw new Error(`activity integrity rebuild left stale ${model} rows`);
    }
  }

  const componentMemberSets = new Set(
    after.components.map((component) => memberSetKey(component.memberActivityIds)),
  );
  const canonicalMemberSets = new Set(
    after.dedupedRows.map((row) => memberSetKey(row.member_activity_ids)),
  );
  if (
    componentMemberSets.size !== canonicalMemberSets.size ||
    [...componentMemberSets].some((members) => !canonicalMemberSets.has(members))
  ) {
    throw new Error("activity integrity rebuild published inconsistent canonical components");
  }

  const expectedMembers = new Set(
    after.dedupedRows.flatMap((row) =>
      row.member_activity_ids.map((memberActivityId) => `${row.activity_id}:${memberActivityId}`),
    ),
  );
  const publishedMembers = new Set(
    after.memberRows.map((row) => `${row.activity_id}:${row.member_activity_id}`),
  );
  if (
    expectedMembers.size !== publishedMembers.size ||
    [...expectedMembers].some((member) => !publishedMembers.has(member))
  ) {
    throw new Error("activity integrity rebuild published inconsistent member mappings");
  }

  const canonicalIds = new Set(after.dedupedRows.map((row) => row.activity_id));
  if (
    [...after.sensorSampleRows, ...after.sensorSummaryRows, ...after.summaryRows].some(
      (row) => !canonicalIds.has(row.activity_id),
    )
  ) {
    throw new Error("activity integrity rebuild published a summary for a non-canonical activity");
  }
}

interface RepairedActivityLocalTime {
  id: string;
  startedAt?: string;
  endedAt?: string | null;
  repairedStartedAt?: string;
  repairedEndedAt?: string | null;
  repaired: {
    timezone: string | null;
    startUtcOffsetMinutes: number | null;
    endUtcOffsetMinutes: number | null;
    localTimeSource: string;
    rejectedProviderTimezone?: string | null;
    rejectedProviderStartUtcOffsetMinutes?: number | null;
    rejectedProviderEndUtcOffsetMinutes?: number | null;
  };
}

function postgresMirrorRowsMatchRepair(
  sourceRows: ClickHouseSourceRow[],
  repairedRows: readonly RepairedActivityLocalTime[],
): boolean {
  const sourcesById = new Map(sourceRows.map((row) => [row.activity_id, row]));
  return (
    sourceRowsMatchPostgres(sourceRows, repairedRows) &&
    repairedRows.every((row) => {
      const source = sourcesById.get(row.id);
      return (
        (source?.rejected_provider_timezone ?? null) ===
          (row.repaired.rejectedProviderTimezone ?? null) &&
        (source?.rejected_provider_start_utc_offset_minutes ?? null) ===
          (row.repaired.rejectedProviderStartUtcOffsetMinutes ?? null) &&
        (source?.rejected_provider_end_utc_offset_minutes ?? null) ===
          (row.repaired.rejectedProviderEndUtcOffsetMinutes ?? null)
      );
    })
  );
}

export function sourceRowsMatchPostgres(
  sourceRows: ClickHouseSourceRow[],
  repairedRows: readonly RepairedActivityLocalTime[],
): boolean {
  const sourcesById = new Map(sourceRows.map((row) => [row.activity_id, row]));
  return repairedRows.every((row) => {
    const source = sourcesById.get(row.id);
    return (
      source != null &&
      source.is_deleted === 0 &&
      (row.repairedStartedAt == null ||
        row.startedAt === row.repairedStartedAt ||
        source.started_at?.getTime() === new Date(row.repairedStartedAt).getTime()) &&
      (row.repairedEndedAt === undefined ||
        row.endedAt === row.repairedEndedAt ||
        (source.ended_at?.getTime() ?? null) ===
          (row.repairedEndedAt ? new Date(row.repairedEndedAt).getTime() : null)) &&
      source.timezone === row.repaired.timezone &&
      source.start_utc_offset_minutes === row.repaired.startUtcOffsetMinutes &&
      source.end_utc_offset_minutes === row.repaired.endUtcOffsetMinutes &&
      source.local_time_source === row.repaired.localTimeSource
    );
  });
}

interface CdcReadinessDependencies {
  cdcReadinessTimeoutMs?: number;
  cdcReadinessPollIntervalMs?: number;
  monotonicNow?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds));
}

export async function waitForPostgresMirror(
  clickHouse: ActivityIntegrityClickHouseClient,
  userId: string,
  changedRows: readonly RepairedActivityLocalTime[],
  dependencies: CdcReadinessDependencies,
): Promise<void> {
  const monotonicNow = dependencies.monotonicNow ?? (() => performance.now());
  const timeoutMs = dependencies.cdcReadinessTimeoutMs ?? DEFAULT_CDC_READINESS_TIMEOUT_MS;
  const pollIntervalMs =
    dependencies.cdcReadinessPollIntervalMs ?? DEFAULT_CDC_READINESS_POLL_INTERVAL_MS;
  const sleep = dependencies.sleep ?? defaultSleep;
  const deadline = monotonicNow() + timeoutMs;
  while (true) {
    const mirroredRows = await queryClickHouseRows(
      clickHouse,
      clickHouseSourceRowSchema,
      `SELECT
  activity.id AS activity_id,
  activity.provider_id AS provider_id,
  activity.user_id AS user_id,
  activity.canonical_type AS canonical_type,
  activity.started_at AS started_at,
  activity.ended_at AS ended_at,
  activity.timezone AS timezone,
  activity.start_utc_offset_minutes AS start_utc_offset_minutes,
  activity.end_utc_offset_minutes AS end_utc_offset_minutes,
  activity.local_time_source AS local_time_source,
  activity.rejected_provider_timezone AS rejected_provider_timezone,
  activity.rejected_provider_start_utc_offset_minutes AS rejected_provider_start_utc_offset_minutes,
  activity.rejected_provider_end_utc_offset_minutes AS rejected_provider_end_utc_offset_minutes,
  toString(toUInt64(toUnixTimestamp64Nano(activity._peerdb_synced_at))) AS refresh_version,
  toUInt8(activity._peerdb_is_deleted) AS is_deleted
FROM postgres_fitness.activity AS activity FINAL
WHERE activity.user_id = {userId:UUID}
  AND activity.id IN {activityIds:Array(UUID)}
ORDER BY activity.id`,
      { userId, activityIds: changedRows.map((row) => row.id) },
    );
    if (postgresMirrorRowsMatchRepair(mirroredRows, changedRows)) return;
    if (monotonicNow() >= deadline) {
      throw new Error(
        `PostgreSQL CDC mirror did not publish ${changedRows.length} repaired activities within ${timeoutMs}ms`,
      );
    }
    await sleep(pollIntervalMs);
  }
}
