import { standardViewHeader } from "./clickhouse-sql-helpers.ts";

export function buildSleepReadModelSql(): string {
  return `${standardViewHeader("analytics.v_sleep")}
${buildSleepSelectSql(false)}`;
}

/**
 * Reuse the sleep priority and stage rules for a bounded, episode-level analysis.
 *
 * Chart callers group on the UTC-06 chart day. Their requested range bounds the
 * owning overlap islands, not individual session starts: a chart read reconciles
 * complete overlap islands before filtering the selected episode to the UTC-06
 * chart-date range, so out-of-range members can supply evidence.
 */
export function buildSleepEpisodeAnalysisSelectSql(
  accessScoped = false,
  lowerBoundScoped = true,
  chartDateScoped = false,
): string {
  return buildSleepSelectSql(true, accessScoped, lowerBoundScoped, chartDateScoped);
}

/** A bounded wake-date projection for the daily sleep-duration trend. */
export function buildSleepDurationSelectSql(accessScoped = false): string {
  return buildSleepSelectSql(true, accessScoped, true, false, true);
}

function buildSleepSelectSql(
  episodeAnalysis: boolean,
  accessScoped = false,
  lowerBoundScoped = true,
  chartDateScoped = false,
  durationOnly = false,
): string {
  const explicitMain = "('sleep', 'long_sleep', 'main')";
  const explicitNap = "('nap', 'late_nap', 'rest')";
  const materialized = episodeAnalysis ? "MATERIALIZED " : "";
  // The episode query groups a bounded user range without traversing each path in the overlap graph.
  const pairSource = episodeAnalysis ? "ranked_islands" : "ranked";
  const accessClause = accessScoped
    ? chartDateScoped
      ? `AND toDate(started_at - INTERVAL 6 HOUR)
            BETWEEN toDate({accessStartDate:String}) AND toDate({accessEndDate:String})`
      : `AND formatDateTime(coalesce(ended_at, started_at), '%F', {analysisTimezone:String})
            BETWEEN {accessStartDate:String} AND {accessEndDate:String}`
    : "";
  const effectiveEnd = "coalesce(ended_at, started_at + INTERVAL 8 HOUR)";
  // A chart day is the UTC day of started_at shifted back six hours, so the
  // exclusive upper edge of the requested window is (endDate + 1) at 06:00Z.
  // Strict gap cuts (a start at or after the previous effective end) delimit
  // islands: a chart boundary never splits one island, so the winner stays the
  // same whether the chart asks for one day, a range, or all time.
  const chartEnd = "addHours(addDays(toDateTime({endDate:String}, 'UTC'), 1), 6)";
  const firstCandidateWindow = lowerBoundScoped
    ? `started_at >= addHours(toDateTime({startDate:String}, 'UTC'), 6)
        AND started_at < ${chartEnd}`
    : `started_at < ${chartEnd}`;
  // A small, entitlement- and owner-scanned timestamp pass shares the pairing
  // island rule, so the heavy ranked/pairing scan only sees the whole islands
  // that reach the requested chart window. A null tuple element means no
  // in-range candidate (first) or an unbounded chart end (second).
  const chartBounds =
    episodeAnalysis && chartDateScoped
      ? `(
  SELECT
    tuple(maxOrNullIf(started_at, started_at <= first_candidate), minOrNullIf(started_at, started_at >= chart_end))
  FROM (
    SELECT
      started_at,
      first_candidate,
      chart_end,
      maxOrNull(${effectiveEnd}) OVER (
        ORDER BY started_at, toString(id)
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ) AS previous_effective_end
    FROM (
      SELECT
        started_at,
        id,
        ended_at,
        ${chartEnd} AS chart_end,
        minOrNullIf(started_at, ${firstCandidateWindow}) OVER () AS first_candidate
      FROM postgres_fitness.sleep_session FINAL
      WHERE _peerdb_is_deleted = 0
        AND user_id = {userId:UUID}
        ${accessClause}
    )
  )
  WHERE coalesce(started_at >= previous_effective_end, true)
) AS chart_bounds,
`
      : "";
  const prefix = `WITH ${episodeAnalysis ? "" : "RECURSIVE"}
${chartBounds}active_sleep AS (
  SELECT *
  FROM postgres_fitness.sleep_session FINAL
  WHERE _peerdb_is_deleted = 0
  ${
    episodeAnalysis
      ? `AND user_id = {userId:UUID}
    ${
      chartDateScoped
        ? `AND started_at >= tupleElement(chart_bounds, 1)
    AND ifNull(started_at < tupleElement(chart_bounds, 2), true)`
        : `AND started_at < addDays(toDateTime({endDate:String}, 'UTC'), 2)
    ${
      lowerBoundScoped
        ? "AND coalesce(ended_at, started_at) >= subtractDays(toDateTime({startDate:String}, 'UTC'), 2)"
        : ""
    }`
    }`
      : ""
  }
  ${
    durationOnly
      ? `AND isNotNull(ended_at) AND ended_at > started_at
  AND (
    (
      provider_id IN ('apple_health', 'fitbit')
      AND staging_available
      AND isNotNull(deep_minutes) AND isNotNull(rem_minutes)
      AND isNotNull(light_minutes) AND isNotNull(awake_minutes)
    )
    OR (
      provider_id NOT IN ('apple_health', 'fitbit')
      AND isNotNull(duration_minutes) AND duration_minutes >= 0
    )
  )`
      : ""
  }
  ${accessClause}
),
active_provider_priority AS (
  SELECT *
  FROM postgres_fitness.provider_priority FINAL
  WHERE _peerdb_is_deleted = 0
),
active_device_priority AS (
  SELECT *
  FROM postgres_fitness.device_priority FINAL
  WHERE _peerdb_is_deleted = 0
),
${
  episodeAnalysis
    ? ""
    : `device_priority_match AS (
  SELECT sleep_id, sleep_priority, priority
  FROM (
    SELECT
      active_sleep.id AS sleep_id,
      active_device_priority.sleep_priority AS sleep_priority,
      active_device_priority.priority AS priority,
      row_number() OVER (
        PARTITION BY active_sleep.id
        ORDER BY length(active_device_priority.source_name_pattern) DESC
      ) AS row_number
    FROM active_sleep
    INNER JOIN active_device_priority
      ON active_device_priority.provider_id = active_sleep.provider_id
     AND active_sleep.source_name LIKE active_device_priority.source_name_pattern
  )
  WHERE row_number = 1
),`
}
ranked AS ${materialized}(
  SELECT
    active_sleep.id AS id,
    active_sleep.provider_id AS provider_id,
    active_sleep.user_id AS user_id,
    active_sleep.started_at AS started_at,
    active_sleep.ended_at AS ended_at,
    active_sleep.duration_minutes AS duration_minutes,
    active_sleep.deep_minutes AS deep_minutes,
    active_sleep.rem_minutes AS rem_minutes,
    active_sleep.light_minutes AS light_minutes,
    active_sleep.awake_minutes AS awake_minutes,
    active_sleep.staging_available AS staging_available,
    active_sleep.sleep_type AS sleep_type,
    active_sleep.source_name AS source_name,
    ${
      durationOnly
        ? ""
        : `active_sleep.efficiency_pct AS efficiency_pct,
    active_sleep.timezone AS timezone,
    active_sleep.start_utc_offset_minutes AS start_utc_offset_minutes,
    active_sleep.end_utc_offset_minutes AS end_utc_offset_minutes,
    active_sleep.local_time_source AS local_time_source,`
    }
    coalesce(device_priority_match.sleep_priority, active_provider_priority.sleep_priority, device_priority_match.priority, active_provider_priority.priority, 100) AS priority,
    ${
      episodeAnalysis
        ? `multiIf(
      active_sleep.is_nap OR active_sleep.sleep_type IN ${explicitNap}, 'nap',
      active_sleep.sleep_type IN ${explicitMain}, 'main',
      NULL
    ) AS stored_kind,`
        : ""
    }
    multiIf(
      ${episodeAnalysis ? "active_sleep.is_nap OR " : ""}active_sleep.sleep_type IN ${explicitNap}, true,
      active_sleep.sleep_type IN ${explicitMain}, false,
      active_sleep.sleep_type = 'not_main', coalesce(active_sleep.duration_minutes < 120, true),
      active_sleep.duration_minutes IS NOT NULL, active_sleep.duration_minutes < 120,
      false
    ) AS is_nap
  FROM active_sleep
  LEFT JOIN active_provider_priority
    ON active_provider_priority.provider_id = active_sleep.provider_id
  ${
    episodeAnalysis
      ? `LEFT JOIN active_device_priority AS device_priority_match
    ON device_priority_match.provider_id = active_sleep.provider_id
   AND active_sleep.source_name LIKE device_priority_match.source_name_pattern
  QUALIFY row_number() OVER (
    PARTITION BY active_sleep.id
    ORDER BY length(device_priority_match.source_name_pattern) DESC
  ) = 1`
      : `LEFT JOIN device_priority_match
    ON device_priority_match.sleep_id = active_sleep.id`
  }
),
${
  episodeAnalysis
    ? `ranked_islands AS ${materialized}(
  SELECT
    *,
    countIf(starts_island) OVER (
      ORDER BY started_at ASC, toString(id) ASC
      ROWS UNBOUNDED PRECEDING
    ) AS island
  FROM (
    SELECT
      *,
      coalesce(started_at >= previous_effective_end, 1) AS starts_island
    FROM (
      SELECT
        *,
        maxOrNull(${effectiveEnd}) OVER (
          ORDER BY started_at ASC, toString(id) ASC
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ) AS previous_effective_end
      FROM ranked
    )
  )
),
`
    : ""
}
pairs AS (
  SELECT
${
  episodeAnalysis
    ? `    left_sleep.island AS island,
    -- Islands start at one. Unmatched right rows have zero or null.
    right_sleep.island > 0 AS has_pair,
`
    : ""
}    left_sleep.id AS id1,
    right_sleep.id AS id2
  FROM ${pairSource} AS left_sleep
  ${episodeAnalysis ? "LEFT" : "INNER"} JOIN ${pairSource} AS right_sleep
    ON left_sleep.user_id = right_sleep.user_id
${episodeAnalysis ? "   AND left_sleep.island = right_sleep.island\n" : ""}   AND toString(left_sleep.id) < toString(right_sleep.id)
   AND greatest(left_sleep.started_at, right_sleep.started_at) < least(
     coalesce(left_sleep.ended_at, left_sleep.started_at + INTERVAL 8 HOUR),
     coalesce(right_sleep.ended_at, right_sleep.started_at + INTERVAL 8 HOUR)
   )
   AND ((left_sleep.is_nap = right_sleep.is_nap AND dateDiff(
      'second',
      greatest(left_sleep.started_at, right_sleep.started_at),
      least(
        coalesce(left_sleep.ended_at, left_sleep.started_at + INTERVAL 8 HOUR),
        coalesce(right_sleep.ended_at, right_sleep.started_at + INTERVAL 8 HOUR)
      )
    ) / nullIf(dateDiff(
      'second',
      least(left_sleep.started_at, right_sleep.started_at),
      greatest(
        coalesce(left_sleep.ended_at, left_sleep.started_at + INTERVAL 8 HOUR),
        coalesce(right_sleep.ended_at, right_sleep.started_at + INTERVAL 8 HOUR)
      )
    ), 0) > 0.8)
    ${
      episodeAnalysis
        ? `OR (
      left_sleep.ended_at = right_sleep.ended_at
      AND left_sleep.ended_at > greatest(left_sleep.started_at, right_sleep.started_at)
      AND (
        left_sleep.provider_id != right_sleep.provider_id
        OR coalesce(left_sleep.source_name, '') != coalesce(right_sleep.source_name, '')
      )
      AND (
        isNull(left_sleep.stored_kind) OR isNull(right_sleep.stored_kind)
        OR left_sleep.stored_kind = right_sleep.stored_kind
      )
    )`
        : ""
    })
),
${
  episodeAnalysis
    ? `episode_groups AS (
  SELECT
    session_ids,
    arrayFold(
      (groups, pair) -> arrayMap(
        current_group -> if(
          current_group = greatest(groups[pair.1], groups[pair.2]),
          least(groups[pair.1], groups[pair.2]),
          current_group
        ),
        groups
      ),
      arrayMap(
        pair -> tuple(indexOf(session_ids, pair.1), indexOf(session_ids, pair.2)),
        overlapping_pairs
      ),
      session_ids
    ) AS group_ids
  FROM (
    SELECT
      island,
      groupUniqArray(toString(id1)) AS session_ids,
      groupArrayIf(tuple(toString(id1), toString(id2)), has_pair) AS overlapping_pairs
    FROM pairs
    GROUP BY island
  ) AS sessions
),
final_groups AS MATERIALIZED (
  SELECT toUUID(member.1) AS sleep_id, member.2 AS group_id
  FROM episode_groups
  ARRAY JOIN arrayZip(session_ids, group_ids) AS member
),`
    : `graph_edges AS (
  SELECT id1 AS from_id, id2 AS to_id
  FROM pairs
  UNION ALL
  SELECT id2 AS from_id, id1 AS to_id
  FROM pairs
),
connected_components AS (
  SELECT
    id AS sleep_id,
    id AS connected_sleep_id,
    [toString(id)] AS visited_sleep_ids
  FROM ranked
  UNION ALL
  SELECT
    connected_components.sleep_id AS sleep_id,
    graph_edges.to_id AS connected_sleep_id,
    arrayConcat(connected_components.visited_sleep_ids, [toString(graph_edges.to_id)]) AS visited_sleep_ids
  FROM connected_components
  INNER JOIN graph_edges
    ON graph_edges.from_id = connected_components.connected_sleep_id
  WHERE NOT has(connected_components.visited_sleep_ids, toString(graph_edges.to_id))
),
final_groups AS (
  SELECT sleep_id, min(toString(connected_sleep_id)) AS group_id
  FROM connected_components
  GROUP BY sleep_id
),
`
}
`;
  // The recorded-only trends projection needs duration evidence, not sleep
  // onset, so omit the onset CTEs and their sleep_stage scan entirely.
  if (durationOnly) return buildSleepDurationTail(prefix);
  const providerEligibility =
    "empty({providers:Array(String)}) OR has({providers:Array(String)}, ranked.provider_id)";
  const onsetCandidates = episodeAnalysis
    ? `${buildSleepOnsetCandidates(providerEligibility)},`
    : "";
  // Episode windows see every group member; provider scope partitions winners only.
  const episodeWindowColumns = episodeAnalysis
    ? `
      countIf(ranked.stored_kind = 'main') OVER episode AS main_count,
      countIf(ranked.stored_kind = 'nap') OVER episode AS nap_count,
      countIf(isNotNull(ranked.stored_kind)) OVER episode AS sleep_kind_count,
      arraySort(groupUniqArray(toString(ranked.id)) OVER episode) AS source_session_ids,
      arraySort(groupUniqArray(tuple(
        toString(ranked.id), ranked.provider_id, ranked.source_name, ranked.timezone,
        ranked.start_utc_offset_minutes, ranked.end_utc_offset_minutes,
        ranked.local_time_source,
        replaceRegexpOne(formatDateTime(ranked.started_at, '%FT%T.%fZ', 'UTC'), '[.]0+Z$', 'Z'),
        if(
          isNull(ranked.ended_at),
          NULL,
          replaceRegexpOne(formatDateTime(ranked.ended_at, '%FT%T.%fZ', 'UTC'), '[.]0+Z$', 'Z')
        ),
        ranked.duration_minutes
      )) OVER episode) AS source_members,
      arraySort(groupUniqArray(ranked.provider_id) OVER episode) AS source_providers,
      argMinOrNullIf(
        tuple(onset.timestamp, onset.method, toString(onset.session_id), onset.provider_id, onset.duration_minutes),
        (onset.method_rank, onset.priority, toString(onset.session_id)),
        isNotNull(onset.method_rank)
      ) OVER episode AS sleep_onset,`
    : "";
  const best = `best AS (
  SELECT *
  FROM (
    SELECT
      final_groups.group_id AS group_id,
      ranked.id AS id,
      ranked.provider_id AS provider_id,
      ranked.user_id AS user_id,
      ranked.started_at AS started_at,
      ranked.ended_at AS ended_at,
      ranked.duration_minutes AS duration_minutes,
      ranked.deep_minutes AS deep_minutes,
      ranked.rem_minutes AS rem_minutes,
      ranked.light_minutes AS light_minutes,
      ranked.awake_minutes AS awake_minutes,
      ranked.efficiency_pct AS efficiency_pct,
      ranked.staging_available AS staging_available,
      ranked.sleep_type AS sleep_type,
      ranked.source_name AS source_name,
      ranked.timezone AS timezone,
      ranked.start_utc_offset_minutes AS start_utc_offset_minutes,
      ranked.end_utc_offset_minutes AS end_utc_offset_minutes,
      ranked.local_time_source AS local_time_source,
      ranked.priority AS priority,
      ranked.is_nap AS is_nap,${episodeWindowColumns}
      ${episodeAnalysis ? `${providerEligibility} AS provider_allowed,` : ""}
      row_number() OVER (
        PARTITION BY final_groups.group_id${episodeAnalysis ? `, (${providerEligibility})` : ""}
        ORDER BY ranked.priority ASC, toString(ranked.id) ASC
      ) AS row_number
    FROM final_groups
    INNER JOIN ranked
      ON ranked.id = final_groups.sleep_id
    ${episodeAnalysis ? "LEFT JOIN onset_candidates AS onset ON onset.session_id = ranked.id" : ""}
    ${episodeAnalysis ? "WINDOW episode AS (PARTITION BY final_groups.group_id)" : ""}
  )
  WHERE row_number = 1${episodeAnalysis ? " AND provider_allowed" : ""}
)`;
  return `${prefix}${onsetCandidates}${onsetCandidates ? "\n" : ""}${best}
SELECT
  best.id AS id,
  best.provider_id AS provider_id,
  best.user_id AS user_id,
  best.started_at AS started_at,
  best.ended_at AS ended_at,
  best.duration_minutes AS duration_minutes,
  if(best.staging_available, best.deep_minutes, NULL) AS deep_minutes,
  if(best.staging_available, best.rem_minutes, NULL) AS rem_minutes,
  if(best.staging_available, best.light_minutes, NULL) AS light_minutes,
  if(best.staging_available, best.awake_minutes, NULL) AS awake_minutes,
  best.staging_available AS staging_available,
  coalesce(
    best.efficiency_pct,
    multiIf(
      best.staging_available
        AND best.provider_id = 'apple_health'
        AND best.duration_minutes > 0,
      round((coalesce(best.deep_minutes, 0) + coalesce(best.rem_minutes, 0) + coalesce(best.light_minutes, 0)) / best.duration_minutes * 100, 1),
      best.staging_available
        AND best.provider_id IN ('eight-sleep', 'polar')
        AND best.duration_minutes > 0
        AND best.awake_minutes IS NOT NULL,
      round(best.duration_minutes / (best.duration_minutes + best.awake_minutes) * 100, 1),
      NULL
    )
  ) AS efficiency_pct,
  best.sleep_type AS sleep_type,
  ${
    episodeAnalysis
      ? `multiIf(best.main_count > 0, false, best.nap_count > 0, true, best.is_nap) AS is_nap,
  best.sleep_kind_count > 0 AS sleep_kind_recorded,
  best.source_session_ids AS source_session_ids,
  best.source_members AS source_members,`
      : "best.is_nap AS is_nap,"
  }
  best.source_name AS source_name,
  best.timezone AS timezone,
  best.start_utc_offset_minutes AS start_utc_offset_minutes,
  best.end_utc_offset_minutes AS end_utc_offset_minutes,
  best.local_time_source AS local_time_source,
  ${episodeAnalysis ? "best.sleep_onset AS sleep_onset," : ""}
  ${episodeAnalysis ? "best.source_providers" : "arraySort(groupUniqArray(ranked.provider_id))"} AS source_providers
FROM best
${
  episodeAnalysis
    ? ""
    : `INNER JOIN final_groups
  ON final_groups.group_id = best.group_id
INNER JOIN ranked
  ON ranked.id = final_groups.sleep_id
GROUP BY
  best.id,
  best.provider_id,
  best.user_id,
  best.started_at,
  best.ended_at,
  best.duration_minutes,
  best.deep_minutes,
  best.rem_minutes,
  best.light_minutes,
  best.awake_minutes,
  best.staging_available,
  best.efficiency_pct,
  best.sleep_type,
  best.is_nap,
  best.source_name,
  best.timezone,
  best.start_utc_offset_minutes,
  best.end_utc_offset_minutes,
  best.local_time_source`
}`;
}

function buildSleepDurationTail(prefix: string): string {
  return `${prefix}
duration_groups AS (
  SELECT
    final_groups.group_id AS group_id,
    argMin(
      tuple(
        ranked.id, ranked.provider_id, ranked.started_at, ranked.ended_at,
        ranked.duration_minutes, ranked.staging_available, ranked.deep_minutes,
        ranked.rem_minutes, ranked.light_minutes, ranked.awake_minutes,
        ranked.is_nap
      ),
      (ranked.priority, toString(ranked.id))
    ) AS winner,
    arraySort(groupUniqArray(ranked.provider_id)) AS source_providers,
    countIf(ranked.stored_kind = 'main') AS main_count,
    countIf(ranked.stored_kind = 'nap') AS nap_count
  FROM final_groups
  INNER JOIN ranked ON ranked.id = final_groups.sleep_id
  GROUP BY final_groups.group_id
)
SELECT
  formatDateTime(tupleElement(winner, 4), '%F', {analysisTimezone:String}) AS wake_date,
  tupleElement(winner, 2) AS provider_id,
  source_providers,
  tupleElement(winner, 5) AS duration_minutes,
  tupleElement(winner, 6) AS staging_available,
  if(tupleElement(winner, 6), tupleElement(winner, 7), NULL) AS deep_minutes,
  if(tupleElement(winner, 6), tupleElement(winner, 8), NULL) AS rem_minutes,
  if(tupleElement(winner, 6), tupleElement(winner, 9), NULL) AS light_minutes,
  if(tupleElement(winner, 6), tupleElement(winner, 10), NULL) AS awake_minutes
FROM duration_groups
WHERE NOT multiIf(main_count > 0, false, nap_count > 0, true, tupleElement(winner, 11))
  AND wake_date BETWEEN {startDate:String} AND {endDate:String}
ORDER BY wake_date, tupleElement(winner, 3), toString(tupleElement(winner, 1))
SETTINGS enable_materialized_cte = 1`;
}

function buildSleepOnsetCandidates(providerEligibility: string): string {
  return `onset_candidates AS (
  SELECT
    ranked.id AS session_id,
    ranked.provider_id AS provider_id,
    ranked.priority AS priority,
    toNullable(0) AS method_rank,
    replaceRegexpOne(formatDateTime(ranked.started_at, '%FT%T.%fZ', 'UTC'), '[.]0+Z$', 'Z') AS timestamp,
    'provider_detected' AS method,
    if(ranked.duration_minutes >= 0, ranked.duration_minutes, NULL) AS duration_minutes
  FROM ranked
  WHERE ranked.provider_id = 'polar'
    AND isNotNull(ranked.ended_at)
    AND ranked.ended_at > ranked.started_at
    AND NOT ranked.is_nap
    AND (${providerEligibility})
  UNION ALL
  SELECT
    ranked.id AS session_id,
    ranked.provider_id AS provider_id,
    ranked.priority AS priority,
    toNullable(1) AS method_rank,
    replaceRegexpOne(formatDateTime(min(stg.started_at), '%FT%T.%fZ', 'UTC'), '[.]0+Z$', 'Z') AS timestamp,
    'first_asleep_stage' AS method,
    if(
      ranked.provider_id IN ('whoop', 'garmin', 'oura', 'polar')
        AND any(ranked.duration_minutes) >= 0,
      any(ranked.duration_minutes),
      NULL
    ) AS duration_minutes
  FROM ranked
  INNER JOIN (
    SELECT session_id, stage, started_at, ended_at
    FROM postgres_fitness.sleep_stage FINAL
    WHERE _peerdb_is_deleted = 0
      AND session_id IN (SELECT id FROM ranked)
  ) AS stg ON stg.session_id = ranked.id
  WHERE stg.stage IN ('deep', 'light', 'rem')
    AND stg.ended_at > stg.started_at
    AND isNotNull(ranked.ended_at)
    AND stg.started_at >= ranked.started_at
    AND stg.ended_at <= ranked.ended_at
    AND (${providerEligibility})
  GROUP BY ranked.id, ranked.provider_id, ranked.priority
 )`;
}
