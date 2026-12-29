import { sql } from "drizzle-orm";
import { z } from "zod";
import type { AccessWindow } from "../billing/entitlement.ts";
import { BaseRepository } from "../lib/base-repository.ts";
import { postgresActivityCalendarDate } from "./activity-local-date.ts";

function readActivityId(row: unknown): string {
  if (typeof row === "object" && row !== null && "id" in row) {
    const { id } = row;
    if (typeof id === "string") return id;
  }
  throw new Error("Activity row is missing a string id");
}

/** Resolves activity IDs against the current visible view and entitlement window. */
export class ActivityVisibilityRepository extends BaseRepository {
  /** Returns members only when every canonical member is visible and in bounds. */
  async trySimpleMemberIds(groupId: string): Promise<string[] | null> {
    const rows = await this.query(
      z.object({ member_activity_ids: z.array(z.string()) }),
      sql`SELECT array_agg(id::text ORDER BY id) AS member_activity_ids
          FROM fitness.activity
          WHERE user_id = ${this.userId}::uuid
            AND group_id = ${groupId}::uuid
            AND deleted_at IS NULL
          GROUP BY group_id
          HAVING bool_and(
            provider_absent_at IS NULL
            AND raw -> 'metadata' ->> 'HKMetadataKeySyncIdentifier' IS NULL
            ${this.timestampAccessPredicate(sql`started_at`)}
          )`,
    );
    // With no provider tombstones or revisions, every possible canonical start
    // is one of these member starts, so proving all are in bounds is sufficient.
    return rows[0]?.member_activity_ids ?? null;
  }

  async resolveVisibleActivityIds(activityIds: readonly string[]): Promise<Set<string>> {
    const uniqueActivityIds = [...new Set(activityIds)];
    if (uniqueActivityIds.length === 0) return new Set();

    const activityIdFilter = sql.join(
      uniqueActivityIds.map((activityId) => sql`${activityId}::uuid`),
      sql`, `,
    );
    const rows = await this.query(
      z.object({ id: z.string() }),
      sql`SELECT id::text AS id
          FROM fitness.v_activity_group
          WHERE user_id = ${this.userId}::uuid
            AND id IN (${activityIdFilter})
            ${this.timestampAccessPredicate(sql`started_at`)}`,
    );
    return new Set(rows.map((row) => row.id));
  }

  async listVisibleActivityIdsSince(localDate: string): Promise<string[]> {
    return this.#listVisibleActivityIdsInRange(localDate);
  }

  async listVisibleActivityIdsInRange(
    localStartDate: string,
    localEndDateExclusive: string,
  ): Promise<string[]> {
    return this.#listVisibleActivityIdsInRange(localStartDate, localEndDateExclusive);
  }

  async filterToVisibleActivities<T extends { id: string }>(rows: readonly T[]): Promise<T[]>;
  async filterToVisibleActivities<T>(
    rows: readonly T[],
    getActivityId: (row: T) => string,
  ): Promise<T[]>;
  async filterToVisibleActivities<T>(
    rows: readonly T[],
    getActivityId?: (row: T) => string,
  ): Promise<T[]>;
  async filterToVisibleActivities<T>(
    rows: readonly T[],
    getActivityId?: (row: T) => string,
  ): Promise<T[]> {
    const getId = getActivityId ?? ((row: T) => readActivityId(row));
    const visibleActivityIds = await this.resolveVisibleActivityIds(rows.map(getId));
    return rows.filter((row) => visibleActivityIds.has(getId(row)));
  }

  async filterToVisibleCanonicalActivities<T extends { id: string }>(
    rows: readonly T[],
  ): Promise<T[]> {
    const uniqueActivityIds = [...new Set(rows.map(readActivityId))];
    if (uniqueActivityIds.length === 0) return [];

    const activityIdFilter = sql.join(
      uniqueActivityIds.map((activityId) => sql`${activityId}::uuid`),
      sql`, `,
    );
    const visibleRows = await this.query(
      z.object({ id: z.string() }),
      sql`SELECT a.id::text AS id
          FROM fitness.v_activity_group a
          WHERE a.user_id = ${this.userId}::uuid
            AND a.id IN (${activityIdFilter})
            ${this.dateAccessPredicate(postgresActivityCalendarDate(sql`a`, this.timezone))}`,
    );
    const visibleActivityIds = new Set(visibleRows.map((row) => row.id));
    return rows.filter((row) => visibleActivityIds.has(row.id));
  }

  /**
   * Authorization-only lookup for canonical serving. PostgreSQL owns user and
   * entitlement scope and the current group membership; ClickHouse owns the
   * requested history range and display facts. The fixed-width key fingerprints
   * the live group and its lexically sorted members so a stale canonical row
   * that still lists a removed member cannot expose that member's metadata.
   */
  async listVisibleActivityIdsWithMembershipKeys(
    accessWindow: AccessWindow = this.accessWindow,
  ): Promise<Array<{ id: string; membershipKey: string }>> {
    const rows = await this.query(
      z.object({ id: z.string(), membership_key: z.string() }),
      sql`SELECT
            a.id::text AS id,
            encode(
              sha256(
                convert_to(
                  lower(a.id::text) || ':' || coalesce((
                    SELECT string_agg(member::text, ',' ORDER BY member::text)
                    FROM unnest(a.member_activity_ids) AS member
                    INNER JOIN fitness.activity AS live
                      ON live.id = member
                     AND live.user_id = a.user_id
                    WHERE live.deleted_at IS NULL
                      AND live.provider_absent_at IS NULL
                  ), ''),
                  'UTF8'
                )
              ),
              'hex'
            ) AS membership_key
          -- ClickHouse determines requested dates, so Postgres authorizes all history.
          FROM fitness.activity_groups_in_window(
            ${this.userId}::uuid,
            '-infinity'::date,
            'infinity'::date
          ) a
          WHERE a.user_id = ${this.userId}::uuid
            ${this.timestampAccessPredicate(sql`a.started_at`, accessWindow)}`,
    );
    return rows.map((row) => ({ id: row.id, membershipKey: row.membership_key }));
  }

  async #listVisibleActivityIdsInRange(
    localStartDate: string,
    localEndDateExclusive?: string,
  ): Promise<string[]> {
    const activityDate = postgresActivityCalendarDate(sql`a`, this.timezone);
    const endDatePredicate = localEndDateExclusive
      ? sql`AND ${activityDate} < ${localEndDateExclusive}::date`
      : sql``;
    const rows = await this.query(
      z.object({ id: z.string() }),
      sql`SELECT a.id::text AS id
          FROM fitness.v_activity_group a
          WHERE a.user_id = ${this.userId}::uuid
            AND ${activityDate} >= ${localStartDate}::date
            ${endDatePredicate}
            ${this.dateAccessPredicate(activityDate)}
          ORDER BY a.started_at DESC`,
    );
    return rows.map((row) => row.id);
  }
}
