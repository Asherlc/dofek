import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  type AccessWindow,
  clickHouseAccessParams,
  clickHouseAccessPredicate,
} from "../billing/entitlement.ts";
import type { ActivityLocation } from "../contracts/activity-location.ts";
import { BaseRepository } from "../lib/base-repository.ts";
import {
  dateWindowEndExclusiveString,
  dateWindowStartString,
  postgresCurrentTimestampRangeLowerBound,
  type RangeDays,
} from "../lib/date-window.ts";
import { activityMeasurementState } from "../services/activity-data-state.ts";
import { historyActivityListRowSchema } from "./activity-repository-schemas.ts";
import type {
  ActivitySensorQueryOptions,
  ActivitySensorReadStore,
} from "./activity-sensor-types.ts";
import { type HistoryPreviewRow, withActivitySummaries } from "./activity-summary-enrichment.ts";
import { ActivityVisibilityRepository } from "./activity-visibility-repository.ts";

export type ActivityListItem = Record<string, unknown> & {
  location: ActivityLocation | null;
  primary_canonical_type: string | null;
};

export interface ListInput {
  days: RangeDays;
  endDate: string;
  limit: number;
  offset: number;
  activityTypes?: string[];
}

export interface SearchInput {
  startDate: string;
  endDate: string;
  query?: string;
  limit: number;
  cursor?: string;
  compact?: boolean;
  provider?: string;
  canonicalType?: string;
}

export interface ActivitySearchTiming {
  repositoryAt?: number;
  prepareAt?: number;
  validationAt?: number;
  validatedAt?: number;
}

export interface CountVisibleInWindowInput {
  days: RangeDays;
  activityTypes?: string[];
  requireEndedAt?: boolean;
  accessWindow?: AccessWindow;
}

interface CanonicalRangeOptions {
  sensorStore: ActivitySensorReadStore;
  authorized: { ids: string[]; keys: string[] };
  startDate: string;
  endDate: string;
  activityTypes?: string[];
  queryPattern?: string | null;
  limit?: number;
  cursor?: string;
  validateCursor?: string;
  provider?: string;
  canonicalType?: string;
}

const canonicalRowSchema = historyActivityListRowSchema.extend({
  cursor_found: z.coerce.boolean().optional(),
});

/** One canonical projection supplies every display field for list, search, and range. */
const canonicalActivityColumns = `
  toString(activity.activity_id) AS id,
  activity.canonical_type AS canonical_type,
  activity.primary_canonical_type AS primary_canonical_type,
  activity.provider_type AS provider_type,
  activity.modality AS modality,
  formatDateTime(activity.started_at, '%Y-%m-%dT%H:%i:%s.%fZ', 'UTC') AS started_at,
  if(activity.ended_at IS NULL, CAST(NULL, 'Nullable(String)'),
     formatDateTime(activity.ended_at, '%Y-%m-%dT%H:%i:%s.%fZ', 'UTC')) AS ended_at,
  activity.name AS name,
  activity.provider_id AS provider_id,
  activity.timezone AS timezone,
  activity.start_utc_offset_minutes AS start_utc_offset_minutes,
  activity.end_utc_offset_minutes AS end_utc_offset_minutes,
  activity.local_time_source AS local_time_source,
  activity.source_providers AS source_providers,
  activity.member_activity_ids AS member_activity_ids,
  activity.active_member_activity_ids AS active_member_activity_ids,
  toString(activity.refresh_version) AS history_refresh_version,
  CAST(NULL, 'Nullable(Float64)') AS avg_hr,
  CAST(NULL, 'Nullable(Float64)') AS max_hr,
  CAST(NULL, 'Nullable(Float64)') AS avg_power,
  CAST(NULL, 'Nullable(Float64)') AS distance_meters,
  CAST(NULL, 'Nullable(Float64)') AS elevation_gain_m,
  activity.started_at AS sort_started_at,
  count() OVER () AS total_count
`;

const queryParamChunkSize = 1_000;

/** Fixed-width fingerprint of the live group and its lexically sorted members. */
const clickHouseMembershipKey = `lower(hex(SHA256(concat(
  lower(toString(activity.activity_id)), ':',
  arrayStringConcat(arraySort(member -> toString(member), activity.active_member_activity_ids), ',')
))))`;

interface ChunkedInFilter {
  filter: string;
  params: Record<string, unknown>;
  useMultipart: boolean;
}

/**
 * A single large array parameter exceeds ClickHouse's form-field limit, even
 * over multipart. Keep one query and pack large sets into sub-1,000-element
 * parameters combined with arrayConcat, sent multipart.
 */
function chunkedInFilter(
  values: readonly string[],
  expression: string,
  paramName: string,
  type: "UUID" | "String" = "UUID",
): ChunkedInFilter {
  if (values.length <= queryParamChunkSize) {
    return {
      filter: `AND ${expression} IN {${paramName}:Array(${type})}`,
      params: { [paramName]: [...values] },
      useMultipart: false,
    };
  }
  const params: Record<string, unknown> = {};
  const chunks: string[] = [];
  for (let index = 0; index < values.length; index += queryParamChunkSize) {
    const name = `${paramName}${chunks.length}`;
    params[name] = values.slice(index, index + queryParamChunkSize);
    chunks.push(`{${name}:Array(${type})}`);
  }
  return {
    filter: `AND ${expression} IN arrayConcat(${chunks.join(", ")})`,
    params,
    useMultipart: true,
  };
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Canonical serving compares lowercase UUID text; accept uppercase input cursors. */
function normalizeUuidCursor(cursor: string | undefined): string | undefined {
  return cursor && uuidPattern.test(cursor) ? cursor.toLowerCase() : cursor;
}

/** Canonical display facts for activity history, bounded by PostgreSQL authorization IDs. */
export class ActivityListRepository extends BaseRepository {
  readonly #sensorStore?: ActivitySensorReadStore;
  readonly #visibility: ActivityVisibilityRepository;

  constructor(
    db: Pick<import("dofek/db").Database, "execute">,
    userId: string,
    timezone: string,
    accessWindow: AccessWindow,
    sensorStore?: ActivitySensorReadStore,
  ) {
    super(db, userId, timezone, accessWindow);
    this.#sensorStore = sensorStore;
    this.#visibility = new ActivityVisibilityRepository(db, userId, timezone, accessWindow);
  }

  #requireSensorStore(): ActivitySensorReadStore {
    if (!this.#sensorStore) throw new Error("Activity history requires a ClickHouse store");
    return this.#sensorStore;
  }

  async countVisibleInWindow(input: CountVisibleInWindowInput): Promise<number> {
    const activityTypePredicate =
      input.activityTypes && input.activityTypes.length > 0
        ? sql`AND canonical_type IN (${sql.join(
            input.activityTypes.map((activityType) => sql`${activityType}`),
            sql`, `,
          )})`
        : sql``;
    const endedAtPredicate = input.requireEndedAt ? sql`AND ended_at IS NOT NULL` : sql``;
    const accessWindow = input.accessWindow ?? this.accessWindow;
    const accessWindowPredicate = this.timestampAccessPredicate(sql`started_at`, accessWindow);
    const dateWindowPredicate = postgresCurrentTimestampRangeLowerBound(
      input.days,
      sql`started_at`,
    );
    const rows = await this.query(
      z.object({ activity_count: z.coerce.number() }),
      sql`SELECT count(*)::int AS activity_count
          FROM fitness.v_activity
          WHERE user_id = ${this.userId}::uuid
            ${dateWindowPredicate}
            ${endedAtPredicate}
            ${activityTypePredicate}
            ${accessWindowPredicate}`,
    );
    return rows[0]?.activity_count ?? 0;
  }

  #hydrateHistoryRows<
    TRow extends HistoryPreviewRow & {
      member_activity_ids: string[];
      provider_absent_at?: string | null;
    },
  >(rows: TRow[]) {
    return withActivitySummaries(rows, this.#sensorStore, this.userId, { historyScope: true });
  }

  async list(input: ListInput): Promise<{ items: ActivityListItem[]; totalCount: number }> {
    const rows = await this.#canonicalListRows(input);
    const hydratedRows = await this.#hydrateHistoryRows(rows);
    const totalCount = hydratedRows.length > 0 ? (hydratedRows[0]?.total_count ?? 0) : 0;
    return { items: hydratedRows.map((row) => this.#toListItem(row)), totalCount };
  }

  async search(input: SearchInput, timing?: ActivitySearchTiming) {
    const escapedQuery = input.query?.replace(/[%_\\]/g, (character) => `\\${character}`);
    const queryPattern = escapedQuery ? `%${escapedQuery}%` : null;
    const normalizedCursor = normalizeUuidCursor(input.cursor);
    const options = {
      sensorStore: this.#requireSensorStore(),
      authorized: await this.#authorizedRows(),
      startDate: input.startDate,
      endDate: input.endDate,
      queryPattern,
      limit: input.limit + 1,
      cursor: normalizedCursor,
      provider: input.provider,
      canonicalType: input.canonicalType,
    };
    const rows = await this.#exactRangeRows(options);
    if (timing) timing.prepareAt = performance.now();
    const page = rows.slice(0, input.limit);
    const hydratedRows = input.compact
      ? page.map((row) => ({ ...row, location: null }))
      : await this.#hydrateHistoryRows(page);
    let totalCount = rows[0]?.total_count ?? 0;
    if (rows.length === 0 && input.cursor) {
      if (timing) timing.validationAt = performance.now();
      const [first] = await this.#exactRangeRows({
        ...options,
        cursor: undefined,
        validateCursor: normalizedCursor,
        limit: 1,
      });
      if (timing) timing.validatedAt = performance.now();
      if (!first?.cursor_found) {
        throw new Error("The cursor does not match this activity search. Restart paging.");
      }
      totalCount = first.total_count;
    }
    return {
      items: hydratedRows.map((row) => this.#toListItem(row)),
      totalCount,
      nextCursor: rows.length > input.limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  async listRange(
    startDate: string,
    endDate: string,
    activityTypes?: string[],
  ): Promise<ActivityListItem[]> {
    const rows = await this.#exactRangeRows({
      sensorStore: this.#requireSensorStore(),
      authorized: await this.#authorizedRows(),
      startDate,
      endDate,
      activityTypes,
    });
    const items: ActivityListItem[] = [];
    // Unbounded ranges can exceed ClickHouse's array-parameter field limit during
    // summary and route hydration, so keep the same bounded request width there.
    for (let index = 0; index < rows.length; index += queryParamChunkSize) {
      const hydratedRows = await this.#hydrateHistoryRows(
        rows.slice(index, index + queryParamChunkSize),
      );
      items.push(...hydratedRows.map((row) => this.#toListItem(row)));
    }
    return items;
  }

  #toListItem<
    TRow extends {
      distance_meters: number | null;
      elevation_gain_m: number | null;
      provider_type: string;
      primary_canonical_type: string | null;
      total_count?: number;
      member_activity_ids?: string[];
      active_member_activity_ids?: string[];
      history_refresh_version?: string | null;
      location: ActivityLocation | null;
    },
  >(row: TRow): ActivityListItem {
    const {
      total_count: _totalCount,
      member_activity_ids: _memberActivityIds,
      active_member_activity_ids: _activeMemberActivityIds,
      history_refresh_version: _historyRefreshVersion,
      ...rest
    } = row;
    return {
      avg_hr: null,
      max_hr: null,
      avg_power: null,
      max_power: null,
      avg_speed: null,
      max_speed: null,
      avg_cadence: null,
      total_distance: null,
      elevation_loss_m: null,
      sample_count: null,
      ...rest,
      raw_type: row.provider_type,
      distance_state: activityMeasurementState("Distance", row.distance_meters),
      elevation_state: activityMeasurementState("Elevation gain", row.elevation_gain_m),
    };
  }

  /** PostgreSQL authorizes user, entitlement and current group membership only. */
  async #authorizedRows() {
    const rows = await this.#visibility.listVisibleActivityIdsWithMembershipKeys(this.accessWindow);
    return {
      ids: rows.map((row) => row.id),
      keys: rows.map((row) => row.membershipKey),
    };
  }

  async #exactRangeRows({
    sensorStore,
    authorized,
    startDate,
    endDate,
    activityTypes,
    queryPattern,
    limit,
    cursor,
    validateCursor,
    provider,
    canonicalType,
  }: CanonicalRangeOptions) {
    const endDateExclusive = dateWindowEndExclusiveString(endDate);
    if (authorized.ids.length === 0 && !validateCursor) return [];

    const idFilter = chunkedInFilter(authorized.ids, "activity.activity_id", "activityIds", "UUID");
    const membershipFilter = chunkedInFilter(
      authorized.keys,
      clickHouseMembershipKey,
      "membershipKeys",
      "String",
    );
    const normalizedCursor = normalizeUuidCursor(cursor);
    const normalizedValidateCursor = normalizeUuidCursor(validateCursor);
    const typeFilter = activityTypes?.length
      ? "AND has({activityTypes:Array(String)}, activity.canonical_type)"
      : "";
    const queryFilter = queryPattern
      ? `AND (ilike(activity.name, {queryPattern:String})
             OR ilike(activity.canonical_type, {queryPattern:String}))`
      : "";
    const providerFilter = provider ? "AND has(activity.source_providers, {provider:String})" : "";
    const canonicalTypeFilter = canonicalType
      ? "AND activity.canonical_type = {canonicalType:String}"
      : "";
    // ClickHouse expands CTEs inline, so the outer alias must differ from the inner table alias.
    const cursorFilter = normalizedCursor
      ? `WHERE (sort_started_at, id) < (
           SELECT tuple(sort_started_at, id) FROM filtered_activities
           WHERE id = {cursor:String} LIMIT 1
         )`
      : "";
    const cursorEvidence = normalizedValidateCursor
      ? `(SELECT count() > 0 FROM filtered_activities WHERE id = {validateCursor:String}) AS cursor_found,`
      : "";
    const limitClause = limit == null ? "" : "LIMIT {limit:UInt32}";
    const options: ActivitySensorQueryOptions | undefined =
      idFilter.useMultipart || membershipFilter.useMultipart
        ? { useMultipartParams: true }
        : undefined;
    return sensorStore.query(
      canonicalRowSchema,
      `WITH filtered_activities AS (
         SELECT
           ${canonicalActivityColumns}
         FROM analytics.deduped_activities AS activity FINAL
         WHERE activity.user_id = {userId:UUID}
           ${idFilter.filter}
           ${membershipFilter.filter}
           AND activity.is_deleted = 0
           AND activity.started_at >= parseDateTime64BestEffort({startDate:String}, 6, {timezone:String})
           AND activity.started_at < parseDateTime64BestEffort({endDateExclusive:String}, 6, {timezone:String})
           ${typeFilter}
           ${queryFilter}
           ${providerFilter}
           ${canonicalTypeFilter}
           ${clickHouseAccessPredicate(this.accessWindow, "activity.started_at")}
       )
       SELECT ${cursorEvidence} *
       FROM filtered_activities
       ${cursorFilter}
       ORDER BY sort_started_at DESC, id DESC
       ${limitClause}`,
      {
        userId: this.userId,
        timezone: this.timezone,
        startDate,
        endDateExclusive,
        ...idFilter.params,
        ...membershipFilter.params,
        ...(activityTypes?.length ? { activityTypes } : {}),
        ...(queryPattern ? { queryPattern } : {}),
        ...(provider ? { provider } : {}),
        ...(canonicalType ? { canonicalType } : {}),
        ...(normalizedCursor ? { cursor: normalizedCursor } : {}),
        ...(normalizedValidateCursor ? { validateCursor: normalizedValidateCursor } : {}),
        ...(limit == null ? {} : { limit }),
        ...clickHouseAccessParams(this.accessWindow, this.timezone),
      },
      options,
    );
  }

  async #canonicalListRows(input: ListInput) {
    const sensorStore = this.#requireSensorStore();
    // Keep the original rolling lower bound: UTC midnight of (endDate - days).
    // PostgreSQL authorizes identity only; ClickHouse applies the time window.
    const windowStart =
      input.days === null ? undefined : dateWindowStartString(input.endDate, input.days);
    const authorized = await this.#authorizedRows();
    if (authorized.ids.length === 0) return [];

    const idFilter = chunkedInFilter(authorized.ids, "activity.activity_id", "activityIds", "UUID");
    const membershipFilter = chunkedInFilter(
      authorized.keys,
      clickHouseMembershipKey,
      "membershipKeys",
      "String",
    );
    const options: ActivitySensorQueryOptions | undefined =
      idFilter.useMultipart || membershipFilter.useMultipart
        ? { useMultipartParams: true }
        : undefined;
    return sensorStore.query(
      historyActivityListRowSchema,
      `SELECT
         ${canonicalActivityColumns}
       FROM analytics.deduped_activities AS activity FINAL
       WHERE activity.user_id = {userId:UUID}
         ${idFilter.filter}
         ${membershipFilter.filter}
         AND activity.is_deleted = 0
         ${
           windowStart
             ? "AND activity.started_at > parseDateTime64BestEffort({windowStart:String}, 6, 'UTC')"
             : ""
}
         ${
           input.activityTypes?.length
             ? "AND has({activityTypes:Array(String)}, activity.canonical_type)"
             : ""
}
         ${clickHouseAccessPredicate(this.accessWindow, "activity.started_at")}
       ORDER BY sort_started_at DESC, id DESC
       LIMIT {limit:UInt32} OFFSET {offset:UInt32}`,
      {
        userId: this.userId,
        ...idFilter.params,
        ...membershipFilter.params,
        ...(windowStart ? { windowStart } : {}),
        ...(input.activityTypes?.length ? { activityTypes: input.activityTypes } : {}),
        limit: input.limit,
        offset: input.offset,
        ...clickHouseAccessParams(this.accessWindow, this.timezone),
      },
      options,
    );
  }
}
