import { sql } from "drizzle-orm";
import { z } from "zod";
import { reconcileActivityGroups as decideActivityGroups } from "../domain/activity-grouping.ts";
import { executeWithSchema, type SchemaExecutionDatabase } from "./typed-sql.ts";

const memberSchema = z.object({
  id: z.guid(),
  group_id: z.guid(),
  created_at: z.coerce.date(),
  group_created_at: z.coerce.date(),
  anchor_activity_id: z.guid(),
  overlapping_activity_ids: z.array(z.guid()),
  manual_merge: z.boolean(),
  manual_merge_anchor_id: z.guid(),
  confirmed_recording_activity_id: z.guid().nullable(),
  manual_merge_canonical_type: z.string().nullable(),
});
const aliasSchema = z.object({ alias_id: z.guid(), group_id: z.guid() });

/** Acquire before activity writes that share the grouping transaction. */
export async function lockActivityGroups(
  transaction: SchemaExecutionDatabase,
  userId: string,
): Promise<void> {
  z.guid().parse(userId);
  await transaction.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`activity-groups:${userId}`}, 0))`,
  );
}

/** Must run inside the canonical commit transaction; the lock lasts until commit/rollback. */
export async function reconcileActivityGroups(
  transaction: SchemaExecutionDatabase,
  userId: string,
): Promise<void> {
  await lockActivityGroups(transaction, userId);
  // Members, ownership anchors, and edges must share a statement snapshot. Provider
  // writers do not acquire this advisory lock, so separate reads can invent a split.
  // The oldest active member owns a split. Fully inactive groups remain untouched.
  const members = await executeWithSchema(
    transaction,
    memberSchema,
    sql`
    WITH active AS MATERIALIZED (
      SELECT a.id, a.group_id, a.created_at, g.created_at AS group_created_at, g.manual_merge,
        g.confirmed_recording_activity_id, g.manual_merge_canonical_type,
        first_value(a.id) OVER (PARTITION BY g.id ORDER BY a.created_at, a.id) AS manual_merge_anchor_id,
        first_value(a.id) OVER (PARTITION BY g.id ORDER BY a.created_at, a.id) AS anchor_activity_id,
        a.provider_id, a.external_id, a.canonical_type, a.provider_type, a.started_at,
        a.ended_at AS recorded_ended_at, a.source_name, a.name,
        jsonb_strip_nulls(jsonb_build_object(
          'sourceBundle', a.raw -> 'sourceBundle',
          'sourceName', a.raw -> 'sourceName',
          'protocolType', a.raw -> 'protocolType',
          'metadata', jsonb_strip_nulls(jsonb_build_object('protocolType', a.raw #> '{metadata,protocolType}'))
        )) AS raw,
        copy.provider_id AS upstream_provider_id, copy.external_id AS upstream_external_id,
        CASE WHEN a.provider_type <> 'climbing_log'
          THEN COALESCE(a.ended_at, a.started_at + interval '1 hour') END AS ended_at
      FROM fitness.activity_group g
      JOIN fitness.activity a ON a.group_id = g.id AND a.user_id = g.user_id
      LEFT JOIN LATERAL fitness.activity_copy_identity(a.provider_id, a.external_id, a.raw) AS copy ON true
      WHERE g.user_id = ${userId}::uuid AND a.deleted_at IS NULL AND a.provider_absent_at IS NULL
    ), recording_app_candidates AS (
      SELECT
        a.id AS recording_id,
        b.id AS imported_id,
        COUNT(*) OVER (PARTITION BY a.id) AS recording_count,
        COUNT(*) OVER (PARTITION BY b.id) AS imported_count
      FROM active a
      JOIN active b ON a.id <> b.id
        AND a.provider_id <> b.provider_id
        AND a.provider_type <> 'climbing_log' AND b.provider_type <> 'climbing_log'
        AND ((a.canonical_type = 'yoga' AND b.canonical_type = 'stretching')
          OR (a.canonical_type = 'stretching' AND b.canonical_type = 'yoga'))
        AND a.recorded_ended_at IS NOT NULL AND b.recorded_ended_at IS NOT NULL
        AND EXTRACT(EPOCH FROM (a.recorded_ended_at - a.started_at)) > 0
        AND EXTRACT(EPOCH FROM (a.recorded_ended_at - a.started_at))
            = EXTRACT(EPOCH FROM (b.recorded_ended_at - b.started_at))
        AND a.started_at < b.ended_at AND a.ended_at > b.started_at
        AND EXTRACT(EPOCH FROM (LEAST(a.ended_at, b.ended_at) - GREATEST(a.started_at, b.started_at))) * 5
            > EXTRACT(EPOCH FROM (a.recorded_ended_at - a.started_at)) * 4
        AND fitness.activity_recording_app_match(
              a.source_name, a.raw,
              b.source_name, b.name, b.raw
            ) IS NOT NULL
    ), prior_bounds AS (
      SELECT id, provider_id, canonical_type, started_at, ended_at,
        max(ended_at) OVER (ORDER BY started_at, id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_end
      FROM active WHERE provider_type <> 'climbing_log'
    ), overlapping AS (
      SELECT *, count(*) FILTER (WHERE prior_end IS NULL OR started_at >= prior_end)
        OVER (ORDER BY started_at, id) AS cluster
      FROM prior_bounds
    ), pair_metrics AS (
      SELECT a.id AS activity_id, b.id AS overlapping_activity_id,
        a.provider_id AS provider_a, b.provider_id AS provider_b,
        a.canonical_type AS type_a, b.canonical_type AS type_b,
        EXTRACT(EPOCH FROM (LEAST(a.ended_at, b.ended_at) - GREATEST(a.started_at, b.started_at))) AS overlap_seconds,
        EXTRACT(EPOCH FROM (GREATEST(a.ended_at, b.ended_at) - LEAST(a.started_at, b.started_at))) AS union_seconds,
        LEAST(EXTRACT(EPOCH FROM (a.ended_at - a.started_at)),
          EXTRACT(EPOCH FROM (b.ended_at - b.started_at))) AS shorter_duration_seconds
      FROM overlapping a JOIN overlapping b ON a.cluster = b.cluster AND a.id < b.id
        AND a.started_at < b.ended_at AND a.ended_at > b.started_at
    ), matching_pairs AS (
      SELECT activity_id, overlapping_activity_id
      FROM pair_metrics
      WHERE overlap_seconds / NULLIF(union_seconds, 0) > 0.8
        OR (provider_a <> provider_b AND type_a = type_b
          AND overlap_seconds / NULLIF(shorter_duration_seconds, 0) > 0.8)
      UNION
      SELECT copy.id, origin.id
      FROM active AS copy JOIN active AS origin
        ON origin.provider_id = copy.upstream_provider_id
        AND LOWER(REPLACE(origin.external_id, '-', '')) = copy.upstream_external_id
      WHERE copy.provider_type <> 'climbing_log' AND origin.provider_type <> 'climbing_log'
      UNION
      SELECT observation.activity_id, observation.session_id
      FROM fitness.v_climbing_log_activity AS observation
      WHERE observation.user_id = ${userId}::uuid
        AND observation.activity_id <> observation.session_id
      UNION
      SELECT observation.activity_id, recorded.id
      FROM fitness.v_climbing_log_activity AS observation
      JOIN active AS recorded ON recorded.canonical_type = 'climbing'
        AND recorded.provider_type <> 'climbing_log'
        AND recorded.recorded_ended_at IS NOT NULL
        AND observation.recorded_at BETWEEN recorded.started_at AND recorded.recorded_ended_at
      WHERE observation.user_id = ${userId}::uuid
      UNION
      SELECT recording_id, imported_id
      FROM recording_app_candidates
      WHERE recording_count = 1 AND imported_count = 1
    ), overlap_edges AS (
      SELECT activity_id, array_agg(overlapping_activity_id) AS overlapping_activity_ids
      FROM matching_pairs
      GROUP BY activity_id
    )
    SELECT active.id, active.group_id, active.created_at, active.group_created_at, active.manual_merge,
      active.manual_merge_anchor_id,
      active.anchor_activity_id,
      active.confirmed_recording_activity_id,
      active.manual_merge_canonical_type,
      COALESCE(overlap_edges.overlapping_activity_ids, ARRAY[]::uuid[]) AS overlapping_activity_ids
    FROM active LEFT JOIN overlap_edges ON overlap_edges.activity_id = active.id`,
  );
  const groups = new Map(
    members.map((member) => [
      member.group_id,
      {
        id: member.group_id,
        anchorActivityId: member.anchor_activity_id,
        createdAt: member.group_created_at,
      },
    ]),
  );
  const originalGroups = new Map(members.map((member) => [member.id, member.group_id]));
  const membersById = new Map(members.map((member) => [member.id, member]));
  const storedAliases = await executeWithSchema(
    transaction,
    aliasSchema,
    sql`
    SELECT alias_id, group_id FROM fitness.activity_group_alias WHERE user_id = ${userId}::uuid`,
  );
  const targets = new Map(storedAliases.map((alias) => [alias.alias_id, alias.group_id]));
  function resolveTarget(groupId: string): string {
    const visited = new Set<string>();
    let target = groupId;
    let next = targets.get(target);
    while (next !== undefined) {
      if (visited.has(target)) throw new Error(`Activity group alias cycle at ${target}`);
      visited.add(target);
      target = next;
      next = targets.get(target);
    }
    return target;
  }
  const decision = decideActivityGroups({
    members: members.map((member) => ({
      id: member.id,
      groupId: member.group_id,
      createdAt: member.created_at,
    })),
    groups: [...groups.values()],
    overlaps: members.flatMap((member) => [
      ...member.overlapping_activity_ids.map((overlappingActivityId) => ({
        activityId: member.id,
        overlappingActivityId,
      })),
      ...(member.manual_merge && member.id !== member.manual_merge_anchor_id
        ? [{ activityId: member.id, overlappingActivityId: member.manual_merge_anchor_id }]
        : []),
    ]),
  });
  for (const component of decision.components) {
    let groupId: string;
    if (component.target.kind === "new") {
      const inserted = await executeWithSchema(
        transaction,
        z.object({ id: z.guid() }),
        sql`
        INSERT INTO fitness.activity_group (user_id, anchor_activity_id)
        VALUES (${userId}::uuid, ${component.target.anchorActivityId}::uuid) RETURNING id`,
      );
      const createdGroup = inserted[0];
      if (!createdGroup) throw new Error("Activity group insert did not return an ID");
      groupId = createdGroup.id;
    } else {
      groupId = resolveTarget(component.target.groupId);
    }
    if (
      component.memberIds.some((id) =>
        members.some((member) => member.id === id && member.manual_merge),
      )
    ) {
      await transaction.execute(
        sql`UPDATE fitness.activity_group SET manual_merge = true WHERE id = ${groupId}::uuid AND manual_merge IS DISTINCT FROM true`,
      );
    }
    if (component.memberIds.every((id) => originalGroups.get(id) === groupId)) continue;
    // Preserve a single clear confirmed original across merges. Inactivity
    // never clears it here; the serving view falls back while the member is
    // inactive and becomes effective again on reactivation. The IS NULL guard
    // retains the target group's preexisting decision, even if its confirmed
    // member is currently inactive. Ambiguous multiple candidates are skipped.
    const componentMemberIds = new Set(component.memberIds);
    const confirmedIds = new Set<string>();
    for (const memberId of component.memberIds) {
      const confirmedId = membersById.get(memberId)?.confirmed_recording_activity_id;
      if (confirmedId && componentMemberIds.has(confirmedId)) {
        confirmedIds.add(confirmedId);
      }
    }
    if (confirmedIds.size > 0) {
      // The grouping snapshot still lists superseded HealthKit revisions as
      // members; the serving group view excludes them. Intersect the stored
      // candidates with the view's effective confirmed IDs so a superseded
      // stored ID does not block transfer of a still-live one.
      const componentGroupIds = [
        ...new Set(
          component.memberIds
            .map((id) => originalGroups.get(id))
            .filter((id): id is string => id !== undefined),
        ),
      ];
      if (componentGroupIds.length > 0) {
        const effectiveRows = await executeWithSchema(
          transaction,
          z.object({ confirmed_recording_activity_id: z.guid().nullable() }),
          sql`SELECT confirmed_recording_activity_id FROM fitness.v_activity_group
            WHERE user_id = ${userId}::uuid
              AND id IN (${sql.join(
                componentGroupIds.map((id) => sql`${id}::uuid`),
                sql`, `,
              )})
              AND confirmed_recording_activity_id IS NOT NULL`,
        );
        const effectiveIds = new Set(
          effectiveRows.flatMap((row) =>
            row.confirmed_recording_activity_id &&
            confirmedIds.has(row.confirmed_recording_activity_id)
              ? [row.confirmed_recording_activity_id]
              : [],
          ),
        );
        if (effectiveIds.size === 1) {
          const [confirmedId] = effectiveIds;
          await transaction.execute(
            sql`UPDATE fitness.activity_group SET confirmed_recording_activity_id = ${confirmedId}::uuid
              WHERE user_id = ${userId}::uuid AND id = ${groupId}::uuid
                AND confirmed_recording_activity_id IS NULL`,
          );
        }
      }
    }
    // Preserve a single clear manual classification the same way: an
    // unambiguous stored type survives automatic consolidation, an
    // ambiguous set (or none) leaves the target untouched.
    const manualTypes = new Set<string>();
    for (const memberId of component.memberIds) {
      const manualType = membersById.get(memberId)?.manual_merge_canonical_type;
      if (manualType) manualTypes.add(manualType);
    }
    if (manualTypes.size === 1) {
      const [manualType] = manualTypes;
      if (manualType) {
        await transaction.execute(
          sql`UPDATE fitness.activity_group SET manual_merge_canonical_type = ${manualType}::fitness.canonical_activity_type
            WHERE user_id = ${userId}::uuid AND id = ${groupId}::uuid
              AND manual_merge_canonical_type IS NULL`,
        );
      }
    }
    const memberIds = sql.join(
      component.memberIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    await transaction.execute(sql`UPDATE fitness.activity SET group_id = ${groupId}::uuid
      WHERE user_id = ${userId}::uuid AND id IN (${memberIds}) AND group_id IS DISTINCT FROM ${groupId}::uuid`);
  }
  // Inactive members ride along with an alias consolidation below, but the
  // active-component transfer above cannot see a confirmed original that was
  // inactive in the initial snapshot and is still stored on the alias source.
  // Capture those stored candidates before the alias moves below. Do not
  // re-check provider absence here: a restore committed after the snapshot
  // clears it, yet the member was not moved by the active components above
  // and still belongs to the alias source group (a.group_id = g.id), which
  // is the eligibility invariant. After the move, eligibility is checked
  // against the target's serving member projection, which excludes deleted
  // and superseded members without duplicating revision parsing.
  const storedConfirmedByAliasGroup = new Map<string, string>();
  if (decision.aliases.length > 0) {
    const aliasGroupIds = [...new Set(decision.aliases.map((alias) => alias.aliasGroupId))];
    const storedConfirmedRows = await executeWithSchema(
      transaction,
      z.object({
        group_id: z.guid(),
        confirmed_recording_activity_id: z.guid(),
      }),
      sql`SELECT g.id AS group_id, g.confirmed_recording_activity_id
        FROM fitness.activity_group AS g
        JOIN fitness.activity AS a
          ON a.id = g.confirmed_recording_activity_id AND a.user_id = g.user_id AND a.group_id = g.id
        WHERE g.user_id = ${userId}::uuid
          AND g.id IN (${sql.join(
            aliasGroupIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})
          AND g.confirmed_recording_activity_id IS NOT NULL
          AND a.deleted_at IS NULL`,
    );
    for (const row of storedConfirmedRows) {
      storedConfirmedByAliasGroup.set(row.group_id, row.confirmed_recording_activity_id);
    }
  }
  for (const alias of decision.aliases) {
    const groupId = resolveTarget(alias.groupId);
    if (groupId === alias.aliasGroupId)
      throw new Error(`Activity group merge would create an alias cycle for ${groupId}`);
    // Active split components have already moved; carry remaining inactive members with the merge.
    await transaction.execute(sql`UPDATE fitness.activity SET group_id = ${groupId}::uuid
      WHERE user_id = ${userId}::uuid AND group_id = ${alias.aliasGroupId}::uuid`);
    await transaction.execute(sql`UPDATE fitness.activity_group_alias SET group_id = ${groupId}::uuid
      WHERE user_id = ${userId}::uuid AND group_id = ${alias.aliasGroupId}::uuid`);
    await transaction.execute(sql`INSERT INTO fitness.activity_group_alias (alias_id, group_id, user_id, reason)
      VALUES (${alias.aliasGroupId}::uuid, ${groupId}::uuid, ${userId}::uuid, 'merge')
      ON CONFLICT (alias_id) DO UPDATE SET group_id = excluded.group_id`);
    for (const [aliasId, target] of targets) {
      if (target === alias.aliasGroupId) targets.set(aliasId, groupId);
    }
    targets.set(alias.aliasGroupId, groupId);
  }
  if (storedConfirmedByAliasGroup.size > 0) {
    // Collect every alias that resolves to a target before transferring, so
    // distinct candidates for the same target cannot be resolved by alias
    // order. A stored candidate already on the target always wins through
    // the IS NULL guard, preserving active confirmation priority.
    const candidatesByTarget = new Map<string, Set<string>>();
    for (const alias of decision.aliases) {
      const candidateId = storedConfirmedByAliasGroup.get(alias.aliasGroupId);
      if (!candidateId) continue;
      const groupId = resolveTarget(alias.aliasGroupId);
      const candidates = candidatesByTarget.get(groupId) ?? new Set<string>();
      candidates.add(candidateId);
      candidatesByTarget.set(groupId, candidates);
    }
    for (const [groupId, candidates] of candidatesByTarget) {
      // Intersect with the serving members before cardinality: a superseded
      // or deleted candidate the view no longer serves must not block a
      // still-serving stored candidate from the same target.
      const servingRows = await executeWithSchema(
        transaction,
        z.object({ member_activity_ids: z.array(z.guid()) }),
        sql`SELECT member_activity_ids FROM fitness.v_activity_group
          WHERE user_id = ${userId}::uuid AND id = ${groupId}::uuid`,
      );
      const servingIds = new Set(servingRows[0]?.member_activity_ids ?? []);
      const servingCandidates = [...candidates].filter((id) => servingIds.has(id));
      if (servingCandidates.length !== 1) continue;
      const [candidateId] = servingCandidates;
      if (!candidateId) continue;
      await transaction.execute(
        sql`UPDATE fitness.activity_group SET confirmed_recording_activity_id = ${candidateId}::uuid
          WHERE user_id = ${userId}::uuid AND id = ${groupId}::uuid
            AND confirmed_recording_activity_id IS NULL`,
      );
    }
  }
}
