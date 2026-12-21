import { catalogueAreasAreNearby } from "@dofek/climbing-catalogue/matching";
import type { ClimbingChartAnnotation } from "@dofek/training/climbing-chart";
import {
  type ClimbingGradePreference,
  DEFAULT_CLIMBING_GRADE_PREFERENCE,
} from "@dofek/training/climbing-grades";
import {
  type Area,
  areaSchema,
  type ClimbingAttempt,
  climbingAttemptSchema,
  climbingLogEntryAreaPath,
  climbingLogEntrySchema,
} from "@dofek/training/climbing-log";
import type { ClimbingMapLocation } from "@dofek/training/climbing-map";
import { recordedClimbingTags } from "dofek/climbing-tags";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import {
  type ClimbingLogActivitySession,
  type ClimbingLogEntryDetail,
  type ClimbingPitchResult,
  climbingLogActivitySessionSchema,
  climbingLogClimbDetailSchema,
  climbingLogEntryDetailSchema,
} from "../contracts/climbing-log-contracts.ts";
import { BaseRepository } from "../lib/base-repository.ts";
import { timestampStringSchema } from "../lib/typed-sql.ts";
import {
  climbingChartAnnotations,
  fitClimbOrdinal,
} from "../services/climbing-chart-annotations.ts";
import {
  climbingSourceSession,
  resolveClimbingLocations,
} from "../services/climbing-location-resolution.ts";
import { postgresActivityCalendarDate } from "./activity-local-date.ts";
import { boardseshGradeDisplay } from "./boardsesh-grade-display.ts";
import { displayGradeComponents, selectRockClimbingGrade } from "./climbing-grade-display.ts";
import { climbingSourceLinks } from "./climbing-source-links.ts";

type HydratedLogEntry = ClimbingLogEntryDetail & {
  tags: ReturnType<typeof recordedClimbingTags>;
  chartAnnotations: ClimbingChartAnnotation[];
};

const databaseRowSchema = z.object({
  log: climbingLogEntrySchema.extend({
    createdAt: timestampStringSchema,
    providerAbsentAt: timestampStringSchema.nullable(),
  }),
  climb: climbingLogClimbDetailSchema.nullable(),
  areaPath: z.array(areaSchema),
  logAreaId: z.guid().nullable(),
  freeSend: z.boolean().nullable(),
  attempts: z.array(
    z
      .object({ ...climbingAttemptSchema.shape, createdAt: timestampStringSchema })
      .pipe(climbingAttemptSchema),
  ),
});

const mapPinRowSchema = z.object({
  activityId: z.guid(),
  providerId: z.string(),
  externalId: z.string().nullable(),
  sourceSession: z.json(),
  climb: climbingLogClimbDetailSchema
    .pick({ coordinates: true, id: true, name: true, providerId: true, setting: true })
    .nullable(),
  areaPath: z.array(areaSchema),
  logAreaId: z.guid().nullable(),
});
type MapPinCandidate = z.infer<typeof mapPinRowSchema> & {
  mapLocation: ClimbingMapLocation | null;
};
function climbingDetailRaw(
  log: Pick<ClimbingLogEntryDetail, "providerId" | "externalId" | "raw">,
): ClimbingLogEntryDetail["raw"] {
  const raw = log.raw;
  if (
    log.providerId !== "kaya" ||
    !log.externalId?.startsWith("kaya:ascent:") ||
    raw === null ||
    typeof raw !== "object" ||
    Array.isArray(raw)
  )
    return raw;
  return Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "photo"));
}

function mapLocation(
  climb: z.infer<typeof mapPinRowSchema>["climb"],
  areaPath: z.infer<typeof areaSchema>[],
  logAreaId: string | null,
): ClimbingLogEntryDetail["mapLocation"] {
  if (logAreaId === null && climb?.coordinates)
    return {
      coordinates: climb.coordinates,
      scope: "climb",
      objectId: climb.id,
      providerId: climb.providerId,
      name: climb.name,
    };
  const area = areaPath
    .slice()
    .reverse()
    .find((area) => area.coordinates !== null);
  return area?.coordinates
    ? {
        coordinates: area.coordinates,
        scope: "area",
        objectId: area.id,
        providerId: area.providerId,
        name: area.name,
      }
    : null;
}
function recordedOutcome(
  attempts: readonly ClimbingAttempt[],
): ClimbingLogEntryDetail["recordedClimbOutcome"] {
  if (attempts.some((attempt) => attempt.outcome === "completed")) return "completed";
  return attempts.length && attempts.every((attempt) => attempt.outcome === "failed")
    ? "failed"
    : null;
}
function splitDetails(log: ClimbingLogEntryDetail): ClimbingLogEntryDetail["splitDetails"] {
  if (fitClimbOrdinal(log) === null) return undefined;
  const raw = z
    .object({
      total_timer_time: z.number().nonnegative().nullish().catch(null),
      num_falls: z.number().int().nonnegative().nullish().catch(null),
      climb_send: z
        .union([z.literal(0), z.literal(1)])
        .nullish()
        .catch(null),
    })
    .safeParse(log.raw);
  const fields = raw.success ? raw.data : undefined;
  const send = fields?.climb_send;
  const outcome = log.recordedClimbOutcome;
  return {
    activeSeconds: fields?.total_timer_time ?? null,
    falls: fields?.num_falls ?? null,
    outcome:
      outcome === "completed" && send !== 0
        ? send === 1
          ? "Sent"
          : "Completed"
        : outcome === "failed" && send !== 1
          ? "Attempted"
          : null,
  };
}

function resultLabels(
  log: z.infer<typeof databaseRowSchema>,
  attempt: ClimbingAttempt,
): ClimbingLogEntryDetail["attempts"][number]["rockResultLabels"] {
  if (fitClimbOrdinal(log.log) !== null) return [];
  const kind = log.climb?.kind;
  if (
    log.log.discipline !== "rock_climbing" ||
    (kind !== "route" && kind !== "boulder") ||
    attempt.outcome !== "completed" ||
    attempt.fellOrHung !== false ||
    attempt.usedAid !== false ||
    (kind === "boulder" && attempt.dabbed !== false)
  )
    return [];
  const labels: ClimbingLogEntryDetail["attempts"][number]["rockResultLabels"] = ["sent"];
  if (
    attempt.attemptIndex === 1 &&
    attempt.hadCompletedBefore !== true &&
    attempt.priorFailedAttemptsGroundUp !== true
  ) {
    if (attempt.receivedBeta === false) labels.push("Onsight");
    if (attempt.receivedBeta === true) labels.push("Flash");
  }
  if (kind === "route" && attempt.ropeMethod === "lead" && attempt.usedPreplacedProtection === true)
    labels.push("Pinkpoint");
  return labels;
}
function normalizeClimbIdentity(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}
function identity(log: ClimbingLogEntryDetail): string | null {
  if (!log.climb?.name || !log.climb.areaPath.length || !log.displayGrade) return null;
  const normalized = normalizeClimbIdentity;
  const targets = [
    ...new Set(
      log.attempts.map((attempt) =>
        JSON.stringify([
          attempt.scope,
          attempt.pitchId === null
            ? null
            : (log.climb?.pitches.find((pitch) => pitch.id === attempt.pitchId)?.number ?? null),
          attempt.ropeMethod,
          attempt.solo,
          attempt.protectionUsed?.slice().sort() ?? null,
        ]),
      ),
    ),
  ].sort();
  return JSON.stringify([
    log.climb.kind,
    normalized(log.displayGrade),
    normalized(log.climb.name),
    log.climb.areaPath.map((area) => normalized(area.name)),
    climbingLogEntryAreaPath(log).map((area) => normalized(area.name)),
    log.climb.setting === "indoor" ? ["indoor", log.areaGroupId ?? null] : null,
    targets,
  ]);
}
function kayaFailedSessionSource(log: ClimbingLogEntryDetail): string | null {
  if (
    log.providerId !== "kaya" ||
    log.providerAbsentAt !== null ||
    !log.externalId?.startsWith("kaya:ascent:")
  )
    return null;
  const source = z
    .object({
      session_id: z.string(),
      attempts: z.null(),
      ascent_type: z.object({ name: z.string() }),
    })
    .safeParse(log.raw);
  if (
    !source.success ||
    !log.climb?.externalId ||
    !["redpoint", "send", "repeat"].includes(source.data.ascent_type.name.trim().toLowerCase())
  )
    return null;
  return `kaya:session:${source.data.session_id}:attempted:${source.data.session_id}_${log.climb.externalId}`;
}

/** Join observed failures to an uncounted send without assigning attempt order. */
function combineKayaSessionAttempts(logs: HydratedLogEntry[]): HydratedLogEntry[] {
  const combined = new Map<string, HydratedLogEntry>();
  const consumed = new Set<string>();
  for (const log of logs) {
    const sourceId = kayaFailedSessionSource(log);
    if (
      sourceId === null ||
      logs.filter((candidate) => kayaFailedSessionSource(candidate) === sourceId).length !== 1
    )
      continue;
    const failed = logs.find(
      (candidate) => candidate.providerId === "kaya" && candidate.externalId === sourceId,
    );
    if (
      !failed ||
      !z.object({ attempts: z.number().int().positive() }).safeParse(failed.raw).success ||
      failed.climbId !== log.climbId ||
      failed.activityId !== log.activityId ||
      !failed.attempts.length ||
      !failed.attempts.every((attempt) => attempt.scope === "climb" && attempt.outcome === "failed")
    )
      continue;
    const attempts = [...log.attempts, ...failed.attempts];
    combined.set(log.id, {
      ...log,
      attempts,
      recordedClimbAttemptCount: attempts.filter((attempt) => attempt.scope === "climb").length,
      recordedClimbOutcome: recordedOutcome(attempts),
      chartAnnotations: [...log.chartAnnotations, ...failed.chartAnnotations],
    });
    consumed.add(failed.id);
  }
  return logs.filter((log) => !consumed.has(log.id)).map((log) => combined.get(log.id) ?? log);
}
function consolidate(logs: HydratedLogEntry[]): HydratedLogEntry[] {
  const output: HydratedLogEntry[] = [];
  const groups = new Map<
    string,
    { log: HydratedLogEntry; providers: Set<string>; sources: Set<string>; areaPins: Area[] }[]
  >();
  const completeness = (log: ClimbingLogEntryDetail) => [
    Number(log.recordedClimbOutcome !== null),
    log.attempts.reduce(
      (total, attempt) => total + Object.values(attempt).filter((value) => value !== null).length,
      0,
    ),
    log.attempts.length,
  ];
  for (const log of combineKayaSessionAttempts(logs)) {
    const key = identity(log);
    if (key === null) {
      output.push(log);
      continue;
    }
    const candidates = groups.get(key) ?? [];
    const leafArea =
      log.climb?.setting === "indoor" ? undefined : climbingLogEntryAreaPath(log).at(-1);
    const match = candidates.find(
      (candidate) =>
        !candidate.providers.has(log.providerId) &&
        (!leafArea?.coordinates ||
          candidate.areaPins.every((area) => catalogueAreasAreNearby(leafArea, area))),
    );
    if (!match) {
      candidates.push({
        log,
        providers: new Set([log.providerId]),
        sources: new Set(log.sourceName ? [log.sourceName] : []),
        areaPins: leafArea?.coordinates ? [leafArea] : [],
      });
      groups.set(key, candidates);
      output.push(log);
      continue;
    }
    match.providers.add(log.providerId);
    if (leafArea?.coordinates) match.areaPins.push(leafArea);
    if (log.sourceName) match.sources.add(log.sourceName);
    const left = completeness(log);
    const right = completeness(match.log);
    const index = left.findIndex((value, position) => value !== right[position]);
    const preferred = index >= 0 && (left[index] ?? 0) > (right[index] ?? 0) ? log : match.log;
    const sourceLinks = [
      ...new Map(
        [...match.log.sourceLinks, ...log.sourceLinks].map((link) => [JSON.stringify(link), link]),
      ).values(),
    ];
    const photoLogEntryId = match.log.photoLogEntryId ?? log.photoLogEntryId;
    const tags = [
      ...new Map(
        [...match.log.tags, ...log.tags].map((tag) => [
          JSON.stringify([tag.providerId, tag.categoryKey, tag.sourceKey]),
          tag,
        ]),
      ).values(),
    ];
    const chartAnnotations = [
      ...new Map(
        [...match.log.chartAnnotations, ...log.chartAnnotations].map((annotation) => [
          JSON.stringify([annotation.startedAt, annotation.endedAt]),
          annotation,
        ]),
      ).values(),
    ];
    Object.assign(match.log, preferred, {
      photoLogEntryId,
      sourceName: [...match.sources].join(", ") || null,
      sourceLinks,
      tags,
      chartAnnotations,
    });
  }
  return output;
}

function mapPinsNeedDetails(logs: readonly MapPinCandidate[]): boolean {
  const providersByClimbName = new Map<string, string>();
  for (const log of logs) {
    // The existing resolver can combine Kaya attempts or inherit an indoor session's location.
    if (
      (log.providerId === "kaya" && log.externalId?.startsWith("kaya:ascent:")) ||
      (log.mapLocation === null &&
        log.climb?.setting === "indoor" &&
        !log.areaPath.length &&
        climbingSourceSession({ raw: log.sourceSession }))
    ) {
      return true;
    }
    if (!log.climb?.name) continue;
    const name = normalizeClimbIdentity(log.climb.name);
    const provider = providersByClimbName.get(name);
    if (provider !== undefined && provider !== log.providerId) return true;
    providersByClimbName.set(name, log.providerId);
  }
  return false;
}

function logsForMembers<T extends { activityId: string | null }>(
  logs: readonly T[],
  memberActivityIds: readonly string[],
): T[] {
  const memberIds = new Set(memberActivityIds);
  return logs.filter((log) => log.activityId !== null && memberIds.has(log.activityId));
}

function locationSessions(
  logs: readonly HydratedLogEntry[],
): Map<string, { providerId: string; sessionId: string }> {
  const sessions = new Map<string, { providerId: string; sessionId: string }>();
  for (const log of logs) {
    if (
      log.providerAbsentAt !== null ||
      log.climb?.setting !== "indoor" ||
      log.mapLocation !== null ||
      (log.areaPath ?? log.climb.areaPath).length
    )
      continue;
    const sessionId = climbingSourceSession(log);
    if (sessionId)
      sessions.set(JSON.stringify([log.providerId, sessionId]), {
        providerId: log.providerId,
        sessionId,
      });
  }
  return sessions;
}

function locationSessionPredicate(
  sessions: Map<string, { providerId: string; sessionId: string }>,
): SQL {
  const values = [...sessions.values()];
  return sql`EXISTS (
    SELECT 1
    FROM unnest(
      ${sql.param(values.map(({ providerId }) => providerId))}::text[],
      ${sql.param(values.map(({ sessionId }) => sessionId))}::text[]
    ) AS requested(provider_id, session_id)
    WHERE entry.provider_id=requested.provider_id AND (
      btrim(entry.raw->>'sessionId')=requested.session_id OR
      btrim(entry.raw->>'session_id')=requested.session_id
    )
  )`;
}

export class ClimbingActivityLogEntry {
  readonly #detail: ClimbingLogEntryDetail;
  constructor(detail: ClimbingLogEntryDetail) {
    this.#detail = detail;
  }
  toDetail(): ClimbingLogEntryDetail {
    return this.#detail;
  }
}
export class ClimbingActivityLogEntryRepository extends BaseRepository {
  readonly #gradePreference: ClimbingGradePreference;
  constructor(
    db: ConstructorParameters<typeof BaseRepository>[0],
    userId: string,
    timezone: string,
    accessWindow?: ConstructorParameters<typeof BaseRepository>[3],
    gradePreference: ClimbingGradePreference = DEFAULT_CLIMBING_GRADE_PREFERENCE,
  ) {
    super(db, userId, timezone, accessWindow);
    this.#gradePreference = gradePreference;
  }
  async getLogEntries(ids: readonly string[]): Promise<ClimbingActivityLogEntry[]> {
    if (!ids.length) return [];
    return (
      await this.#load(
        sql`entry.id IN (${sql.join(
          ids.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`,
      )
    ).map((log) => new ClimbingActivityLogEntry(log));
  }
  async getActivityLogSessions(
    activityIds: readonly string[],
  ): Promise<Map<string, ClimbingLogActivitySession[]>> {
    if (!activityIds.length) return new Map();
    const rows = await this.query(
      climbingLogActivitySessionSchema.extend({ activityId: z.guid() }),
      sql`SELECT grouped.id AS "activityId", observation.session_id AS id,
        observation.provider_id AS "providerId",
        array_agg(observation.activity_id ORDER BY observation.recorded_at, point.external_id) AS "memberActivityIds",
        MIN(observation.recorded_at) AS "firstLoggedAt", MAX(observation.recorded_at) AS "lastLoggedAt"
      FROM fitness.v_activity_group AS grouped
      JOIN fitness.v_climbing_log_activity AS observation
        ON observation.user_id = grouped.user_id AND observation.activity_id = ANY(grouped.member_activity_ids)
      JOIN fitness.activity AS point ON point.id = observation.activity_id AND point.user_id = observation.user_id
      WHERE grouped.user_id = ${this.userId}::uuid
        AND grouped.id IN (${sql.join(
          activityIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})
        ${this.dateAccessPredicate(postgresActivityCalendarDate(sql`grouped`, this.timezone))}
      GROUP BY grouped.id, observation.provider_id, observation.session_id
      ORDER BY grouped.id, MIN(observation.recorded_at), observation.session_id`,
    );
    const sessions = new Map<string, ClimbingLogActivitySession[]>();
    for (const { activityId, ...session } of rows) {
      const group = sessions.get(activityId) ?? [];
      group.push(session);
      sessions.set(activityId, group);
    }
    return sessions;
  }
  async getActivityMapLocations(
    activityIds: readonly string[],
  ): Promise<Map<string, ClimbingMapLocation[]>> {
    if (!activityIds.length) return new Map();
    const rows = await this.#getActivityGroups(activityIds);
    const members = [...new Set(rows.flatMap((row) => row.memberActivityIds))];
    if (!members.length) return new Map();
    const memberPredicate = sql`entry.activity_id = ANY(${sql.param(members)}::uuid[])`;
    // The detail lookup rechecks the current group date for limited accounts.
    const candidates =
      this.accessWindow.kind === "full" ? await this.#loadMapPinCandidates(memberPredicate) : null;
    const groups = rows.map((row) => ({
      ...row,
      candidates: logsForMembers(candidates ?? [], row.memberActivityIds),
    }));
    // Location inference can use peers from other groups in the request.
    const details =
      candidates === null || groups.some((group) => mapPinsNeedDetails(group.candidates))
        ? await this.#load(memberPredicate, "active", true, { membersAlreadySelected: true })
        : null;
    const grouped = new Map<string, ClimbingMapLocation[]>();
    for (const group of groups) {
      const selected = details
        ? consolidate(logsForMembers(details, group.memberActivityIds))
        : group.candidates;
      const points = new Map<string, ClimbingMapLocation>();
      for (const log of selected) {
        const location = log.mapLocation;
        if (location)
          points.set(
            JSON.stringify([location.providerId, location.scope, location.objectId]),
            location,
          );
      }
      if (points.size) grouped.set(group.activityId, [...points.values()]);
    }
    return grouped;
  }

  async #getActivityGroups(activityIds: readonly string[]) {
    return this.query(
      z.object({ activityId: z.string(), memberActivityIds: z.array(z.string()) }),
      sql`SELECT grouped.id AS "activityId", grouped.member_activity_ids AS "memberActivityIds"
      FROM fitness.v_activity_group AS grouped
      WHERE grouped.user_id=${this.userId}::uuid
        AND grouped.id = ANY(${sql.param(activityIds)}::uuid[])
        ${this.dateAccessPredicate(postgresActivityCalendarDate(sql`grouped`, this.timezone))}
      ORDER BY grouped.id`,
    );
  }

  async #loadMapPinCandidates(memberPredicate: SQL): Promise<MapPinCandidate[]> {
    const mapRows = await this.query(
      mapPinRowSchema,
      sql`SELECT entry.activity_id AS "activityId", entry.provider_id AS "providerId",
        entry.external_id AS "externalId",
        jsonb_build_object('sessionId', entry.raw->'sessionId', 'session_id', entry.raw->'session_id') AS "sourceSession",
        CASE WHEN catalogue.id IS NOT NULL THEN jsonb_build_object(
          'id', catalogue.id, 'name', catalogue.name, 'providerId', catalogue.provider_id,
          'setting', entry.setting,
          'coordinates', CASE WHEN catalogue.coordinates IS NOT NULL THEN
            jsonb_build_object('latitude', catalogue.coordinates[1], 'longitude', catalogue.coordinates[0])
          END
        ) END AS climb,
        entry.area_path AS "areaPath", entry.log_area_id AS "logAreaId"
      FROM fitness.v_climbing_log_entry AS entry
      JOIN fitness.activity AS attached ON attached.id = entry.activity_id AND attached.user_id = entry.user_id
      LEFT JOIN fitness.climb AS catalogue ON catalogue.id = entry.climb_id
      WHERE entry.user_id = ${this.userId}::uuid AND ${memberPredicate}
        AND entry.provider_absent_at IS NULL
        AND attached.deleted_at IS NULL AND attached.provider_absent_at IS NULL
      ORDER BY entry.climbed_on DESC NULLS LAST, entry.id`,
    );
    return mapRows.map((row) => ({
      ...row,
      mapLocation: mapLocation(row.climb, row.areaPath, row.logAreaId),
    }));
  }
  async getProviderLogEntry(
    providerId: string,
    id: string,
  ): Promise<ClimbingLogEntryDetail | null> {
    const [log] = await this.#load(
      sql`entry.provider_id=${providerId} AND entry.id=${id}::uuid`,
      "retained",
    );
    if (!log) return null;
    const failedSource = kayaFailedSessionSource(log);
    if (failedSource === null) return log;
    const related = await this.#load(
      sql`entry.provider_id=${providerId} AND entry.id <> ${id}::uuid AND (
        entry.external_id=${failedSource} OR (
          entry.climb_id=${log.climbId}::uuid AND entry.activity_id IS NOT DISTINCT FROM ${log.activityId}::uuid
        )
      )`,
    );
    return combineKayaSessionAttempts([log, ...related])[0] ?? log;
  }
  async getActivityLogEntries(activityId: string): Promise<ClimbingActivityLogEntry[]> {
    const logs = await this.#load(
      sql`entry.activity_id IN (SELECT UNNEST(grouped.member_activity_ids) FROM fitness.v_activity_group AS grouped WHERE grouped.user_id=${this.userId}::uuid AND grouped.id=${activityId}::uuid)`,
      "active",
      true,
      { membersAlreadySelected: true },
    );
    return this.#sortActivityLogEntries(logs);
  }

  async getActivityLogEntriesByActivityIds(
    activityIds: readonly string[],
  ): Promise<Map<string, ClimbingActivityLogEntry[]>> {
    if (!activityIds.length) return new Map();
    if (activityIds.length === 1) {
      const activityId = activityIds[0];
      return activityId
        ? new Map([[activityId, await this.getActivityLogEntries(activityId)]])
        : new Map();
    }

    const groups = await this.#getActivityGroups(activityIds);
    if (!groups.length) return new Map();
    const memberActivityIds = [...new Set(groups.flatMap((group) => group.memberActivityIds))];
    if (!memberActivityIds.length) {
      const empty = new Map<string, ClimbingActivityLogEntry[]>();
      for (const group of groups) empty.set(group.activityId, []);
      return empty;
    }

    const memberPredicate = sql`entry.activity_id = ANY(${sql.param(memberActivityIds)}::uuid[])`;
    const details = await this.#load(memberPredicate, "active", false, {
      membersAlreadySelected: true,
    });
    const sessions = locationSessions(details);
    const peers = sessions.size
      ? await this.#load(locationSessionPredicate(sessions), "active", false)
      : [];

    const output = new Map<string, ClimbingActivityLogEntry[]>();
    for (const group of groups) {
      const selected = logsForMembers(details, group.memberActivityIds);
      if (!selected.length) {
        output.set(group.activityId, []);
        continue;
      }
      const sessionsForGroup = locationSessions(selected);
      const requestedIds = new Set(selected.map((log) => log.id));
      const groupPeers = peers.filter((peer) => {
        const sessionId = climbingSourceSession(peer);
        return (
          sessionId !== null &&
          sessionsForGroup.has(JSON.stringify([peer.providerId, sessionId])) &&
          !requestedIds.has(peer.id)
        );
      });
      const resolved = resolveClimbingLocations([...selected, ...groupPeers]).filter((log) =>
        requestedIds.has(log.id),
      );
      output.set(group.activityId, this.#sortActivityLogEntries(resolved));
    }
    return output;
  }

  #sortActivityLogEntries(logs: HydratedLogEntry[]): ClimbingActivityLogEntry[] {
    const sortValue = (log: ClimbingLogEntryDetail) => {
      if (log.providerId === "boardsesh")
        return (
          boardseshGradeDisplay(
            log.raw,
            log.reportedGrades,
            log.climb?.kind ?? null,
            this.#gradePreference,
          )?.gradeSortValue ?? -Infinity
        );
      return log.discipline === "rock_climbing"
        ? (selectRockClimbingGrade(
            this.#gradePreference,
            log.climb?.kind ?? null,
            log.climb?.publishedGrades.length ? log.climb.publishedGrades : log.reportedGrades,
          )?.gradeSortValue ?? -Infinity)
        : -Infinity;
    };
    return consolidate(logs)
      .sort((left, right) => {
        const leftOrdinal = fitClimbOrdinal(left);
        const rightOrdinal = fitClimbOrdinal(right);
        if (leftOrdinal !== null && rightOrdinal !== null)
          return (
            (left.activityId ?? "").localeCompare(right.activityId ?? "") ||
            leftOrdinal - rightOrdinal ||
            left.id.localeCompare(right.id)
          );
        if (leftOrdinal !== null) return -1;
        if (rightOrdinal !== null) return 1;
        return sortValue(right) - sortValue(left) || left.id.localeCompare(right.id);
      })
      .map((log) => new ClimbingActivityLogEntry(log));
  }
  async getUnattachedLogEntriesForDate(date: string): Promise<ClimbingLogEntryDetail[]> {
    return this.#load(sql`entry.activity_id IS NULL AND entry.climbed_on=${date}::date`);
  }
  async #load(
    predicate: SQL,
    visibility: "active" | "retained" = "active",
    resolveLocations = true,
    options?: { membersAlreadySelected: true },
  ): Promise<HydratedLogEntry[]> {
    const eligibility =
      visibility === "retained"
        ? sql``
        : sql`AND entry.provider_absent_at IS NULL
      AND (entry.activity_id IS NULL OR (attached.deleted_at IS NULL AND attached.provider_absent_at IS NULL AND attached.id IS NOT NULL))`;
    const joinActivityGroup =
      options?.membersAlreadySelected && this.accessWindow.kind === "full"
        ? sql``
        : sql`LEFT JOIN fitness.v_activity_group AS grouped
            ON grouped.user_id=entry.user_id AND attached.id=ANY(grouped.member_activity_ids)`;
    const rows = await this.query(
      databaseRowSchema,
      sql`
      SELECT jsonb_build_object(
        'id',entry.id,'userId',entry.user_id,'providerId',entry.provider_id,'externalId',entry.external_id,
        'climbId',entry.climb_id,'activityId',entry.activity_id,'climbedOn',entry.climbed_on,
        'discipline',entry.discipline,'title',entry.title,'notes',entry.notes,'reportedGrades',entry.reported_grades,
        'board',entry.board,'wallAngle',entry.wall_angle,'holdTypes',entry.hold_types,'sourceName',entry.source_name,
        'raw',entry.raw,'providerAbsentAt',entry.provider_absent_at,'createdAt',entry.created_at
      ) AS log,
      CASE WHEN catalogue.id IS NOT NULL THEN jsonb_build_object(
        'id',catalogue.id,'userId',catalogue.user_id,'providerId',catalogue.provider_id,
        'externalId',catalogue.external_id,'name',catalogue.name,'kind',catalogue.kind,'areaId',catalogue.area_id,
        'publishedGrades',entry.published_grades,'setting',entry.setting,'routeProtection',catalogue.route_protection,
        'coordinates',CASE WHEN catalogue.coordinates IS NOT NULL THEN jsonb_build_object('latitude',catalogue.coordinates[1],'longitude',catalogue.coordinates[0]) END,
        'areaPath',entry.climb_area_path,'pitches',COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'id',pitch.id,'climbId',pitch.climb_id,'externalId',pitch.external_id,'number',pitch.number,'name',pitch.name,
          'publishedGrades',COALESCE((SELECT jsonb_agg(jsonb_build_object('value',component.value,'system',component.system) ORDER BY component.position) FROM fitness.pitch_grade AS component WHERE component.pitch_id=pitch.id),'[]'::jsonb)
        ) ORDER BY pitch.number NULLS LAST,pitch.id) FROM fitness.pitch AS pitch WHERE pitch.climb_id=catalogue.id),'[]'::jsonb)
      ) END AS climb,
      entry.area_path AS "areaPath", entry.log_area_id AS "logAreaId",
      entry.free_send AS "freeSend",
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id',attempt.id,'climbingLogEntryId',attempt.climbing_log_entry_id,'scope',attempt.scope,'pitchId',attempt.pitch_id,
        'parentAttemptId',attempt.parent_attempt_id,'attemptIndex',attempt.attempt_index,'outcome',attempt.outcome,
        'ropeMethod',attempt.rope_method,'solo',attempt.solo,'protectionUsed',attempt.protection_used,
        'usedPreplacedProtection',attempt.used_preplaced_protection,'usedAid',attempt.used_aid,
        'fellOrHung',attempt.fell_or_hung,'dabbed',attempt.dabbed,'receivedBeta',attempt.received_beta,
        'hadCompletedBefore',attempt.had_completed_before,'priorFailedAttemptsGroundUp',attempt.prior_failed_attempts_ground_up,
        'notes',attempt.notes,'createdAt',attempt.created_at
      ) ORDER BY attempt.attempt_index NULLS LAST,attempt.created_at,attempt.id) FROM fitness.v_climbing_attempt AS attempt WHERE attempt.climbing_log_entry_id=entry.id),'[]'::jsonb) AS attempts
      FROM fitness.v_climbing_log_entry AS entry
      LEFT JOIN fitness.climb AS catalogue ON catalogue.id=entry.climb_id
      LEFT JOIN fitness.activity AS attached ON attached.id=entry.activity_id AND attached.user_id=entry.user_id
      ${joinActivityGroup}
      WHERE entry.user_id=${this.userId}::uuid AND ${predicate} ${eligibility}
        ${this.dateAccessPredicate(sql`CASE WHEN entry.activity_id IS NULL THEN entry.climbed_on ELSE ${postgresActivityCalendarDate(sql`grouped`, this.timezone)} END`)}
      ORDER BY entry.climbed_on DESC NULLS LAST,entry.id
    `,
    );
    const hydrated = rows.map((row) => {
      const whole = row.attempts.filter((attempt) => attempt.scope === "climb");
      const pitchGroups = new Map<string, ClimbingAttempt[]>();
      for (const attempt of row.attempts.filter((attempt) => attempt.scope === "pitch")) {
        const key = attempt.pitchId ?? attempt.id;
        const group = pitchGroups.get(key) ?? [];
        group.push(attempt);
        pitchGroups.set(key, group);
      }
      const pitchResults: ClimbingPitchResult[] = [...pitchGroups.values()].map((attempts) => {
        const pitch = row.climb?.pitches.find((pitch) => pitch.id === attempts[0]?.pitchId) ?? null;
        return {
          pitch,
          attemptIds: attempts.map((attempt) => attempt.id),
          recordedAttemptCount: attempts.length,
          recordedOutcome: recordedOutcome(attempts),
          displayGrade: displayGradeComponents(
            this.#gradePreference,
            row.climb?.kind ?? null,
            pitch?.publishedGrades ?? [],
          ),
        };
      });
      const detail = climbingLogEntryDetailSchema.parse({
        ...row.log,
        raw: climbingDetailRaw(row.log),
        climb: row.climb,
        areaPath: row.areaPath,
        mapLocation: mapLocation(row.climb, row.areaPath, row.logAreaId),
        photoLogEntryId:
          row.log.providerId === "kaya" && row.log.externalId?.startsWith("kaya:ascent:")
            ? row.log.id
            : null,
        attempts: row.attempts.map((attempt) => ({
          ...attempt,
          rockResultLabels: resultLabels(row, attempt),
        })),
        // Mountain Project ticks retain result facts, but do not record attempt counts.
        recordedClimbAttemptCount:
          row.log.providerId === "mountain-project" || row.attempts.length === 0
            ? null
            : whole.length,
        recordedPitchAttemptCount: row.attempts.length - whole.length,
        recordedClimbOutcome: recordedOutcome(whole),
        freeSend: row.freeSend,
        pitchResults,
        displayGrade:
          (row.log.providerId === "boardsesh"
            ? boardseshGradeDisplay(
                row.log.raw,
                row.log.reportedGrades,
                row.climb?.kind ?? null,
                this.#gradePreference,
              )?.displayGrade
            : null) ??
          displayGradeComponents(
            this.#gradePreference,
            row.climb?.kind ?? null,
            row.climb?.publishedGrades.length ? row.climb.publishedGrades : row.log.reportedGrades,
          ),
        sourceLinks: climbingSourceLinks(row.log.providerId, row.log.raw),
      });
      const split = splitDetails(detail);
      return {
        ...detail,
        ...(split ? { splitDetails: split, raw: null } : {}),
        chartAnnotations: climbingChartAnnotations(detail),
        tags: recordedClimbingTags(row.log.providerId, row.log.raw),
      };
    });
    if (!resolveLocations) return hydrated;
    const sessions = locationSessions(hydrated);
    const peers = sessions.size
      ? await this.#load(locationSessionPredicate(sessions), "active", false)
      : [];
    const requestedIds = new Set(hydrated.map((log) => log.id));
    return resolveClimbingLocations([
      ...hydrated,
      ...peers.filter((log) => !requestedIds.has(log.id)),
    ]).filter((log) => requestedIds.has(log.id));
  }
}
