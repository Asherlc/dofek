{{ config(
    materialized='incremental',
    incremental_strategy='append',
    engine='ReplacingMergeTree(refresh_version)',
    order_by='(user_id, activity_id)',
    query_settings={
        'max_threads': 1,
        'join_use_nulls': 1,
        'enable_materialized_cte': 1
    }
) }}

{% set activity_refresh_scoped = activity_refresh_scope_enabled() %}

WITH
{% if activity_refresh_scoped %}
{{ activity_refresh_scope_ctes() }}
{% endif %}
apple_health_revisions AS (
    {{ apple_health_workout_revisions(activity_refresh_scoped) }}
),

active_field_priority AS (
    SELECT
        provider_id,
        field_key,
        priority
    FROM {{ source('postgres_fitness', 'provider_field_priority') }} FINAL
    WHERE _peerdb_is_deleted = 0
),

ranked AS (
    SELECT
        source_records.activity_id AS activity_id,
        source_records.group_id AS group_id,
        source_records.provider_id AS provider_id,
        source_records.user_id AS user_id,
        source_records.external_id AS external_id,
        source_records.canonical_type AS canonical_type,
        source_records.provider_type AS provider_type,
        source_records.modality AS modality,
        source_records.started_at AS started_at,
        source_records.ended_at AS ended_at,
        source_records.source_name AS source_name,
        source_records.name AS name,
        source_records.notes AS notes,
        source_records.timezone AS timezone,
        source_records.start_utc_offset_minutes AS start_utc_offset_minutes,
        source_records.end_utc_offset_minutes AS end_utc_offset_minutes,
        source_records.local_time_source AS local_time_source,
        source_records.raw AS raw,
        source_records.source_synced_at AS source_synced_at,
        source_records.priority AS priority,
        coalesce(name_rule.priority, source_records.priority, 100) AS name_priority,
        coalesce(notes_rule.priority, source_records.priority, 100) AS notes_priority
    FROM {{ ref('activity_source_records') }} AS source_records FINAL
    LEFT JOIN active_field_priority AS name_rule
        ON name_rule.provider_id = source_records.provider_id
        AND name_rule.field_key = 'activity.name'
    LEFT JOIN active_field_priority AS notes_rule
        ON notes_rule.provider_id = source_records.provider_id
        AND notes_rule.field_key = 'activity.notes'
    WHERE source_records.is_deleted = 0
        AND throwIf(
            group_id IS null OR group_id = toUUID('00000000-0000-0000-0000-000000000000'),
            'Active activity source record is missing persisted group_id'
        ) = 0
        {% if activity_refresh_scoped %}
        AND source_records.user_id = toUUID('{{ var("activity_refresh_user_id") }}')
        {% endif %}
),

{{ activity_origin() }},

recording_app_members AS (
    SELECT
        user_id,
        group_id,
        activity_id,
        provider_id,
        canonical_type,
        started_at,
        ended_at,
        toUnixTimestamp64Micro(started_at) AS started_micro,
        toUnixTimestamp64Micro(ended_at) AS ended_micro,
        nullIf(
            trimBoth(JSONExtractString(coalesce(raw, '{}'), 'sourceBundle')),
            ''
        ) AS bundle,
        trimBoth(replaceRegexpAll(
            lowerUTF8(replaceAll(coalesce(source_name, ''), unhex('C2A0'), ' ')),
            '\\s+',
            ' '
        )) AS column_label,
        trimBoth(replaceRegexpAll(
            lowerUTF8(replaceAll(
                coalesce(JSONExtractString(coalesce(raw, '{}'), 'sourceName'), ''),
                unhex('C2A0'),
                ' '
            )),
            '\\s+',
            ' '
        )) AS raw_label,
        trimBoth(replaceRegexpAll(
            lowerUTF8(replaceAll(coalesce(name, ''), unhex('C2A0'), ' ')),
            '\\s+',
            ' '
        )) AS title_normalized,
        replaceRegexpAll(
            lowerUTF8(coalesce(
                nullIf(
                    trimBoth(JSONExtractString(coalesce(raw, '{}'), 'metadata', 'protocolType')),
                    ''
                ),
                nullIf(
                    trimBoth(JSONExtractString(coalesce(raw, '{}'), 'protocolType')),
                    ''
                ),
                ''
            )),
            '[^a-z0-9]',
            ''
        ) AS protocol_key
    FROM ranked
    WHERE coalesce(provider_type, '') != 'climbing_log'
        AND coalesce(canonical_type, '') IN ('yoga', 'stretching')
        AND ended_at IS NOT null
        AND toUnixTimestamp64Micro(ended_at) - toUnixTimestamp64Micro(started_at) > 0
),

recording_app_labeled AS (
    SELECT
        *,
        multiIf(
            column_label = '' AND raw_label = '', 0,
            column_label = '' OR raw_label = '' OR column_label = raw_label, 1,
            2
        ) AS label_count,
        if(column_label != '', column_label, raw_label) AS label,
        multiIf(
            protocol_key IN ('prewod', 'activation', 'warmup', 'activationwarmup', 'preworkout'),
            'activation',
            protocol_key IN ('postwod', 'recovery', 'cooldown', 'recoverycooldown'),
            'recovery',
            protocol_key IN ('daily', 'mobility', 'dailymobility'),
            'daily_mobility',
            protocol_key != '',
            concat('unknown:', protocol_key),
            CAST(null, 'Nullable(String)')
        ) AS protocol,
        if(
            position(title_normalized, ' - ') > 0,
            nullIf(splitByString(' - ', title_normalized)[1], ''),
            CAST(null, 'Nullable(String)')
        ) AS title_prefix,
        multiIf(
            match(
                if(
                    position(title_normalized, ' - ') > 0,
                    substring(title_normalized, position(title_normalized, ' - ') + 3),
                    ''
                ),
                '(^|[^[:alnum:]])(activation|warm[- ]?up|prewod|pre[- ]?workout)$'
            ),
            'activation',
            match(
                if(
                    position(title_normalized, ' - ') > 0,
                    substring(title_normalized, position(title_normalized, ' - ') + 3),
                    ''
                ),
                '(^|[^[:alnum:]])(recovery|cool[- ]?down|postwod)$'
            ),
            'recovery',
            match(
                if(
                    position(title_normalized, ' - ') > 0,
                    substring(title_normalized, position(title_normalized, ' - ') + 3),
                    ''
                ),
                '(^|[^[:alnum:]])(mobility|daily)$'
            ),
            'daily_mobility',
            CAST(null, 'Nullable(String)')
        ) AS title_protocol
    FROM recording_app_members
),

recording_app_pairs AS (
    SELECT
        recording.user_id AS user_id,
        recording.group_id AS group_id,
        recording.activity_id AS recording_activity_id,
        imported.activity_id AS imported_activity_id,
        recording.label AS recording_app_match,
        recording.started_at AS recording_started_at,
        recording.ended_at AS recording_ended_at,
        imported.started_at AS imported_started_at,
        imported.ended_at AS imported_ended_at
    FROM recording_app_labeled AS recording
    INNER JOIN recording_app_labeled AS imported
        ON imported.user_id = recording.user_id
        AND imported.group_id = recording.group_id
        AND imported.activity_id != recording.activity_id
        AND imported.provider_id != recording.provider_id
        AND imported.canonical_type != recording.canonical_type
        AND imported.ended_micro - imported.started_micro
            = recording.ended_micro - recording.started_micro
        AND (least(recording.ended_micro, imported.ended_micro)
            - greatest(recording.started_micro, imported.started_micro)) * 5
            > (recording.ended_micro - recording.started_micro) * 4
    WHERE recording.bundle IS NOT null
        AND imported.bundle IS null
        AND recording.label_count = 1
        AND imported.label_count <= 1
        AND (
            (imported.label_count = 1 AND imported.label = recording.label)
            OR (imported.label_count = 0 AND imported.title_prefix = recording.label)
        )
        AND (
            recording.protocol IS null
            OR coalesce(imported.protocol, imported.title_protocol) IS null
            OR coalesce(imported.protocol, imported.title_protocol) = recording.protocol
        )
),

inferred_recording_origin AS (
    SELECT
        user_id,
        group_id,
        any(recording_activity_id) AS recording_activity_id,
        any(imported_activity_id) AS imported_activity_id,
        any(recording_app_match) AS recording_app_match,
        any(recording_started_at) AS recording_started_at,
        any(recording_ended_at) AS recording_ended_at,
        any(imported_started_at) AS imported_started_at,
        any(imported_ended_at) AS imported_ended_at
    FROM recording_app_pairs
    GROUP BY user_id, group_id
    HAVING count() = 1
),

absent_activity AS (
    SELECT *
    FROM {{ source('postgres_fitness', 'activity') }} FINAL
    WHERE _peerdb_is_deleted = 0
        AND coalesce(provider_type, '') != 'climbing_log'
        AND coalesce(deleted_at, toDateTime64(0, 6, 'UTC')) = toDateTime64(0, 6, 'UTC')
        AND coalesce(provider_absent_at, toDateTime64(0, 6, 'UTC')) != toDateTime64(0, 6, 'UTC')
        AND id NOT IN (
            SELECT id FROM apple_health_revisions
            WHERE revision_rank > 1
        )
        {% if activity_refresh_scoped %}
        AND user_id = toUUID('{{ var("activity_refresh_user_id") }}')
        {% endif %}
),

final_groups AS (
    SELECT
        activity_id,
        group_id
    FROM ranked

    UNION DISTINCT

    SELECT
        id AS activity_id,
        group_id
    FROM absent_activity
),

sensor_bearing_members AS (
    SELECT
        samples.user_id AS user_id,
        ranked.activity_id AS activity_id,
        count() AS sensor_sample_count,
        countIf(samples.channel = 'altitude') > 0 AS has_elevation
    FROM {{ ref('deduped_sensor') }} AS samples FINAL
    INNER JOIN ranked
        ON ranked.user_id = samples.user_id
        AND ranked.activity_id = samples.source_activity_id
    WHERE samples.is_deleted = 0
        AND coalesce(ranked.provider_type, '') != 'climbing_log'
        AND samples.recorded_at >= ranked.started_at
        AND samples.recorded_at <= greatest(
            coalesce(ranked.ended_at, ranked.started_at + INTERVAL 12 HOUR),
            ranked.started_at
        )
    GROUP BY samples.user_id, ranked.activity_id
),

absent_group_members AS (
    SELECT
        final_groups.group_id AS group_id,
        absent.id AS activity_id,
        absent.provider_id AS provider_id,
        absent.external_id AS external_id,
        absent.provider_absent_at AS provider_absent_at,
        coalesce(
            nullIf(trim(BOTH ' ' FROM JSONExtractString(absent.raw, 'sourceName')), ''),
            nullIf(trim(BOTH ' ' FROM absent.source_name), '')
        ) AS subsource
    FROM final_groups
    INNER JOIN absent_activity AS absent
        ON absent.id = final_groups.activity_id
        AND absent.external_id IS NOT null
        AND absent.external_id != ''
),

absent_source_links AS (
    SELECT
        group_id,
        arraySort(
            source -> tuple(
                source['providerId'],
                source['externalId'],
                source['memberActivityId'],
                source['providerAbsentAt'],
                source['subsource']
            ),
            groupArrayIf(
                map(
                    'providerId', assumeNotNull(provider_id),
                    'externalId', assumeNotNull(external_id),
                    'memberActivityId', toString(activity_id),
                    'providerAbsentAt', toString(assumeNotNull(provider_absent_at)),
                    'subsource', coalesce(subsource, '')
                ),
                provider_id IS NOT null
                AND external_id IS NOT null
                AND external_id != ''
            )
        ) AS absent_source_external_ids
    FROM absent_group_members
    GROUP BY group_id
),

best AS (
    SELECT *
    FROM (
        SELECT
            ranked.group_id AS group_id,
            ranked.activity_id AS canonical_id,
            ranked.provider_id AS provider_id,
            ranked.user_id AS user_id,
            ranked.canonical_type AS canonical_type,
            ranked.provider_type AS provider_type,
            ranked.modality AS modality,
            ranked.started_at AS started_at,
            ranked.ended_at AS ended_at,
            ranked.source_name AS source_name,
            ranked.priority AS priority,
            coalesce(sensor_bearing_members.sensor_sample_count, 0) AS sensor_sample_count,
            coalesce(sensor_bearing_members.has_elevation, 0) AS has_elevation,
            row_number() OVER (
                PARTITION BY ranked.group_id
                ORDER BY
                    coalesce(ranked.provider_type, '') = 'climbing_log' ASC,
                    sensor_sample_count > 0 DESC,
                    sensor_sample_count DESC,
                    has_elevation DESC,
                    ranked.canonical_type IN ('other', 'cardio') ASC,
                    if(
                        ranked.provider_type IS NOT null
                        AND trim(BOTH ' ' FROM ranked.provider_type) != ''
                        AND lowerUTF8(trim(BOTH ' ' FROM ranked.provider_type)) != lowerUTF8(ranked.canonical_type),
                        0,
                        1
                    ) ASC,
                    ranked.priority ASC,
                    toString(ranked.activity_id) ASC
            ) AS row_number
        FROM ranked
        LEFT JOIN sensor_bearing_members
            ON sensor_bearing_members.user_id = ranked.user_id
            AND sensor_bearing_members.activity_id = ranked.activity_id
    )
    WHERE row_number = 1
),

best_context AS (
    SELECT *
    FROM (
        SELECT
            ranked.group_id AS group_id,
            ranked.timezone AS timezone,
            ranked.start_utc_offset_minutes AS start_utc_offset_minutes,
            ranked.end_utc_offset_minutes AS end_utc_offset_minutes,
            ranked.local_time_source AS local_time_source,
            row_number() OVER (
                PARTITION BY ranked.group_id
                ORDER BY
                    multiIf(
                        ranked.local_time_source = 'gps_timezone', 1,
                        ranked.local_time_source IN (
                            'provider_timezone',
                            'device_timezone',
                            'user_home_timezone'
                        ), 2,
                        ranked.local_time_source IN (
                            'provider_offset',
                            'device_offset'
                        ), 3,
                        ranked.local_time_source = 'home_zone_fallback', 4,
                        ranked.local_time_source = 'unknown', 5,
                        6
                    ) ASC,
                    ranked.priority ASC,
                    toString(ranked.activity_id) ASC
            ) AS row_number
        FROM ranked
    )
    WHERE row_number = 1
),

merged AS (
    SELECT
        best.group_id AS group_id,
        best.canonical_id AS id,
        any(best.provider_id) AS provider_id,
        any(best.user_id) AS user_id,
        any(best.canonical_type) AS canonical_type,
        coalesce(
            nullIf(argMinIf(
                lowerUTF8(trim(BOTH ' ' FROM ranked.provider_type)),
                tuple(
                    ranked.canonical_type IN ('other', 'cardio'),
                    lowerUTF8(trim(BOTH ' ' FROM ranked.provider_type))
                        = lowerUTF8(trim(BOTH ' ' FROM ranked.canonical_type)),
                    ranked.priority,
                    toString(ranked.activity_id)
                ),
                ranked.provider_type IS NOT null
                AND (ranked.provider_type != 'climbing_log' OR best.provider_type = 'climbing_log')
                AND trim(BOTH ' ' FROM ranked.provider_type) != ''
                AND (
                    ranked.canonical_type = best.canonical_type
                    OR ranked.canonical_type IN ('other', 'cardio')
                    OR best.canonical_type IN ('other', 'cardio')
                )
            ), ''),
            lowerUTF8(trim(BOTH ' ' FROM any(best.provider_type))),
            ''
        ) AS provider_type,
        any(best.modality) AS modality,
        coalesce(
            minOrNullIf(ranked.started_at, ranked.activity_id IS NOT null AND coalesce(ranked.provider_type, '') != 'climbing_log'),
            minIf(ranked.started_at, ranked.activity_id IS NOT null)
        ) AS started_at,
        if(
            countIf(ranked.activity_id IS NOT null AND coalesce(ranked.provider_type, '') != 'climbing_log') = 0,
            maxOrNullIf(ranked.started_at, ranked.activity_id IS NOT null),
            maxOrNullIf(ranked.ended_at, ranked.activity_id IS NOT null AND coalesce(ranked.provider_type, '') != 'climbing_log')
        ) AS ended_at,
        any(best.source_name) AS source_name,
        argMinIf(
            ranked.name,
            tuple(
                if(
                    ranked.canonical_type = 'strength'
                    AND (
                        ranked.provider_id = 'strong-csv'
                        OR (ranked.provider_id = 'apple_health' AND trimBoth(ranked.source_name) = 'Strong')
                    ),
                    0, 1
                ),
                ranked.name_priority,
                toString(ranked.activity_id)
            ),
            nullIf(trim(BOTH ' ' FROM ranked.name), '') IS NOT null
        ) AS name,
        argMinIf(
            ranked.notes,
            tuple(ranked.notes_priority, toString(ranked.activity_id)),
            ranked.notes IS NOT null
        ) AS notes,
        anyIf(best_context.timezone, best_context.local_time_source != 'unknown') AS timezone,
        anyIf(best_context.start_utc_offset_minutes, best_context.local_time_source != 'unknown') AS start_utc_offset_minutes,
        anyIf(best_context.end_utc_offset_minutes, best_context.local_time_source != 'unknown') AS end_utc_offset_minutes,
        any(best_context.local_time_source) AS local_time_source,
        argMinIf(
            ranked.raw,
            tuple(ranked.priority, toString(ranked.activity_id)),
            ranked.raw IS NOT null
        ) AS raw,
        maxIf(ranked.source_synced_at, ranked.activity_id IS NOT null) AS source_synced_at,
        arraySort(groupUniqArrayIf(ranked.provider_id, ranked.activity_id IS NOT null)) AS source_providers,
        arraySort(
            source -> tuple(
                source['providerId'],
                source['externalId'],
                source['memberActivityId'],
                source['subsource']
            ),
            groupArrayIf(
                map(
                    'providerId', ranked.provider_id,
                    'externalId', ranked.external_id,
                    'memberActivityId', toString(ranked.activity_id),
                    'subsource', coalesce(
                        nullIf(trim(BOTH ' ' FROM JSONExtractString(ranked.raw, 'sourceName')), ''),
                        nullIf(trim(BOTH ' ' FROM ranked.source_name), ''),
                        ''
                    )
                ),
                ranked.activity_id IS NOT null
                AND ranked.external_id IS NOT null
                AND ranked.external_id != ''
            )
        ) AS source_external_ids,
        coalesce(
            any(absent_source_links.absent_source_external_ids),
            CAST([], 'Array(Map(String, String))')
        ) AS absent_source_external_ids,
        arraySort(groupArray(final_groups.activity_id)) AS member_activity_ids,
        -- Live members only for serving. Refreshed provenance retains
        -- provider-absent UUIDs in member_activity_ids and absent links;
        -- a truly deleted ID is removed from the refreshed row.
        arraySort(groupUniqArrayIf(ranked.activity_id, ranked.activity_id IS NOT null)) AS active_member_activity_ids
    FROM best
    INNER JOIN final_groups
        ON final_groups.group_id = best.group_id
    LEFT JOIN ranked
        ON ranked.activity_id = final_groups.activity_id
    LEFT JOIN absent_source_links
        ON absent_source_links.group_id = best.group_id
    INNER JOIN best_context
        ON best_context.group_id = best.group_id
    GROUP BY best.group_id, best.canonical_id
),

current_deduped_activities AS (
    SELECT
        assumeNotNull(merged.group_id) AS activity_id,
        coalesce(
            inferred_recording_origin.recording_activity_id,
            activity_origins.primary_activity_id
        ) AS primary_activity_id,
        merged.provider_id AS provider_id,
        merged.user_id AS user_id,
        if(
            inferred_recording_origin.recording_activity_id IS NOT null,
            primary_member.canonical_type,
            merged.canonical_type
        ) AS canonical_type,
        merged.provider_type AS provider_type,
        if(
            inferred_recording_origin.recording_activity_id IS NOT null,
            primary_member.modality,
            merged.modality
        ) AS modality,
        if(
            inferred_recording_origin.recording_activity_id IS NOT null,
            primary_member.started_at,
            merged.started_at
        ) AS started_at,
        if(
            inferred_recording_origin.recording_activity_id IS NOT null,
            primary_member.ended_at,
            merged.ended_at
        ) AS ended_at,
        merged.source_name AS source_name,
        if(
            coalesce(
                inferred_recording_origin.recording_activity_id,
                activity_origins.primary_activity_id
            ) IS NOT null,
            if(nullIf(trim(BOTH ' ' FROM primary_member.name), '') IS null, null, primary_member.name),
            merged.name
        ) AS name,
        merged.notes AS notes,
        if(
            inferred_recording_origin.recording_activity_id IS NOT null,
            if(
                primary_member.local_time_source = 'unknown',
                CAST(null, 'Nullable(String)'),
                primary_member.timezone
            ),
            merged.timezone
        ) AS timezone,
        if(
            inferred_recording_origin.recording_activity_id IS NOT null,
            primary_member.start_utc_offset_minutes,
            merged.start_utc_offset_minutes
        ) AS start_utc_offset_minutes,
        if(
            inferred_recording_origin.recording_activity_id IS NOT null,
            primary_member.end_utc_offset_minutes,
            merged.end_utc_offset_minutes
        ) AS end_utc_offset_minutes,
        coalesce(
            nullIf(
                if(
                    inferred_recording_origin.recording_activity_id IS NOT null,
                    primary_member.local_time_source,
                    merged.local_time_source
                ),
                ''
            ),
            'unknown'
        ) AS local_time_source,
        merged.raw AS raw,
        merged.source_synced_at AS source_synced_at,
        merged.source_providers AS source_providers,
        merged.source_external_ids AS source_external_ids,
        merged.absent_source_external_ids AS absent_source_external_ids,
        merged.member_activity_ids AS member_activity_ids,
        merged.active_member_activity_ids AS active_member_activity_ids,
        merged.id AS representative_activity_id,
        if(
            inferred_recording_origin.recording_activity_id IS NOT null,
            primary_member.provider_id,
            activity_origins.primary_provider_id
        ) AS primary_provider_id,
        if(
            inferred_recording_origin.recording_activity_id IS NOT null,
            primary_member.source_name,
            activity_origins.primary_source_name
        ) AS primary_source_name,
        primary_member.canonical_type AS primary_canonical_type,
        if(
            inferred_recording_origin.recording_activity_id IS NOT null,
            [inferred_recording_origin.recording_activity_id],
            activity_origins.origin_candidate_member_ids
        ) AS origin_candidate_member_ids,
        if(
            inferred_recording_origin.recording_activity_id IS NOT null,
            arrayConcat(
                activity_origins.origin_evidence,
                [
                    map(
                        'upstreamMemberActivityId',
                        toString(inferred_recording_origin.recording_activity_id),
                        'downstreamMemberActivityId',
                        toString(inferred_recording_origin.imported_activity_id),
                        'field',
                        'recording_app_match',
                        'value',
                        inferred_recording_origin.recording_app_match
                    )
                ]
            ),
            activity_origins.origin_evidence
        ) AS origin_evidence
    FROM merged
    INNER JOIN activity_origins ON activity_origins.group_id = merged.group_id AND activity_origins.user_id = merged.user_id
    LEFT JOIN inferred_recording_origin
        ON inferred_recording_origin.group_id = merged.group_id
        AND inferred_recording_origin.user_id = merged.user_id
        AND least(
            inferred_recording_origin.recording_started_at,
            inferred_recording_origin.imported_started_at
        ) = merged.started_at
        AND greatest(
            inferred_recording_origin.recording_ended_at,
            inferred_recording_origin.imported_ended_at
        ) = merged.ended_at
    LEFT JOIN {{ ref('activity_source_records') }} AS primary_member FINAL
        ON primary_member.activity_id = coalesce(
            inferred_recording_origin.recording_activity_id,
            activity_origins.primary_activity_id
        )
        AND primary_member.group_id = merged.group_id
        AND primary_member.user_id = merged.user_id
        AND primary_member.is_deleted = 0
),

{% if activity_refresh_scoped %}
prior_scope_member_ids AS (
    {% if is_incremental() %}
        SELECT arrayJoin(prior_activities.member_activity_ids) AS activity_id
        FROM {{ this }} AS prior_activities FINAL
        WHERE prior_activities.is_deleted = 0
            AND prior_activities.user_id = toUUID('{{ var("activity_refresh_user_id") }}')
            AND (
                prior_activities.activity_id IN {{ activity_refresh_ids() }}
                OR hasAny(prior_activities.member_activity_ids, {{ activity_refresh_ids() }})
            )
    {% else %}
        SELECT CAST(null, 'Nullable(UUID)') AS activity_id
        WHERE 1 = 0
    {% endif %}
),

affected_member_ids AS (
    SELECT arrayJoin({{ activity_refresh_ids() }}) AS activity_id

    UNION DISTINCT

    SELECT activity_id
    FROM prior_scope_member_ids
),
{% endif %}

scoped_current_deduped_activities AS MATERIALIZED (
    SELECT *
    FROM current_deduped_activities
    {% if activity_refresh_scoped %}
    WHERE user_id = toUUID('{{ var("activity_refresh_user_id") }}')
        AND (
            activity_id IN (SELECT activity_id FROM affected_member_ids)
            OR hasAny(
                member_activity_ids,
                CAST((SELECT groupArray(activity_id) FROM affected_member_ids), 'Array(UUID)')
            )
        )
    {% endif %}
)

{% if is_incremental() %}
,
existing_deduped_activities AS (
    SELECT
        deduped.activity_id,
        deduped.primary_activity_id,
        deduped.provider_id,
        deduped.user_id,
        deduped.canonical_type,
        deduped.provider_type,
        deduped.modality,
        deduped.started_at,
        deduped.ended_at,
        deduped.source_name,
        deduped.name,
        deduped.notes,
        deduped.timezone,
        deduped.start_utc_offset_minutes,
        deduped.end_utc_offset_minutes,
        deduped.local_time_source,
        deduped.raw,
        deduped.source_synced_at,
        deduped.source_providers,
        deduped.source_external_ids,
        deduped.absent_source_external_ids,
        deduped.member_activity_ids,
        deduped.active_member_activity_ids,
        deduped.representative_activity_id,
        deduped.primary_provider_id,
        deduped.primary_source_name,
        deduped.primary_canonical_type,
        deduped.origin_candidate_member_ids,
        deduped.origin_evidence,
        deduped.refresh_version,
        deduped.is_deleted,
        deduped.refreshed_at
    FROM {{ this }} AS deduped FINAL
    WHERE 1 = 1
        {% if activity_refresh_scoped %}
        AND deduped.user_id = toUUID('{{ var("activity_refresh_user_id") }}')
        AND (
            deduped.activity_id IN (SELECT activity_id FROM affected_member_ids)
            OR hasAny(
                deduped.member_activity_ids,
                CAST((SELECT groupArray(activity_id) FROM affected_member_ids), 'Array(UUID)')
            )
        )
        {% endif %}
),

stale_deduped_activities AS (
    SELECT existing_deduped_activities.*
    FROM existing_deduped_activities
    LEFT JOIN scoped_current_deduped_activities
        ON scoped_current_deduped_activities.activity_id = existing_deduped_activities.activity_id
        AND scoped_current_deduped_activities.user_id = existing_deduped_activities.user_id
    WHERE existing_deduped_activities.is_deleted = 0
        AND scoped_current_deduped_activities.activity_id IS null
)
{% endif %}

,
refresh_clock AS (
    SELECT
        toUInt64(toUnixTimestamp64Nano(now64(9))) AS refresh_version,
        now64(9) AS refreshed_at
),

current_deduped_activity_state AS (
    SELECT
        current_activities.*,
        {% if is_incremental() %}
        existing_activities.refresh_version AS previous_refresh_version,
        existing_activities.refreshed_at AS previous_refreshed_at,
        toUInt8(
            existing_activities.activity_id IS null
            OR existing_activities.is_deleted = 1
            OR NOT (
                isNotDistinctFrom(current_activities.primary_activity_id, existing_activities.primary_activity_id)
                AND isNotDistinctFrom(current_activities.provider_id, existing_activities.provider_id)
                AND isNotDistinctFrom(current_activities.canonical_type, existing_activities.canonical_type)
                AND isNotDistinctFrom(current_activities.provider_type, existing_activities.provider_type)
                AND isNotDistinctFrom(current_activities.modality, existing_activities.modality)
                AND isNotDistinctFrom(current_activities.started_at, existing_activities.started_at)
                AND isNotDistinctFrom(current_activities.ended_at, existing_activities.ended_at)
                AND isNotDistinctFrom(current_activities.source_name, existing_activities.source_name)
                AND isNotDistinctFrom(current_activities.name, existing_activities.name)
                AND isNotDistinctFrom(current_activities.notes, existing_activities.notes)
                AND isNotDistinctFrom(current_activities.timezone, existing_activities.timezone)
                AND isNotDistinctFrom(current_activities.start_utc_offset_minutes, existing_activities.start_utc_offset_minutes)
                AND isNotDistinctFrom(current_activities.end_utc_offset_minutes, existing_activities.end_utc_offset_minutes)
                AND isNotDistinctFrom(current_activities.local_time_source, existing_activities.local_time_source)
                AND isNotDistinctFrom(current_activities.raw, existing_activities.raw)
                AND isNotDistinctFrom(current_activities.source_synced_at, existing_activities.source_synced_at)
                AND current_activities.source_providers = existing_activities.source_providers
                AND current_activities.source_external_ids = existing_activities.source_external_ids
                AND current_activities.absent_source_external_ids = existing_activities.absent_source_external_ids
                AND current_activities.member_activity_ids = existing_activities.member_activity_ids
                AND current_activities.active_member_activity_ids = existing_activities.active_member_activity_ids
                AND isNotDistinctFrom(current_activities.representative_activity_id, existing_activities.representative_activity_id)
                AND isNotDistinctFrom(current_activities.primary_provider_id, existing_activities.primary_provider_id)
                AND isNotDistinctFrom(current_activities.primary_source_name, existing_activities.primary_source_name)
                AND isNotDistinctFrom(current_activities.primary_canonical_type, existing_activities.primary_canonical_type)
                AND isNotDistinctFrom(current_activities.origin_candidate_member_ids, existing_activities.origin_candidate_member_ids)
                AND isNotDistinctFrom(current_activities.origin_evidence, existing_activities.origin_evidence)
            )
        ) AS has_changed
        {% else %}
        CAST(null, 'Nullable(UInt64)') AS previous_refresh_version,
        CAST(null, 'Nullable(DateTime64(9, \'UTC\'))') AS previous_refreshed_at,
        toUInt8(1) AS has_changed
        {% endif %}
    FROM scoped_current_deduped_activities AS current_activities
    {% if is_incremental() %}
    LEFT JOIN existing_deduped_activities AS existing_activities
        ON existing_activities.activity_id = current_activities.activity_id
        AND existing_activities.user_id = current_activities.user_id
    {% endif %}
),

versioned_current_deduped_activities AS (
    SELECT
        current_deduped_activity_state.*,
        if(
            has_changed = 0,
            coalesce(previous_refresh_version, refresh_clock.refresh_version),
            greatest(
                coalesce(previous_refresh_version + 1, toUInt64(0)),
                refresh_clock.refresh_version
            )
        ) AS lifecycle_refresh_version,
        if(
            has_changed = 0,
            coalesce(previous_refreshed_at, refresh_clock.refreshed_at),
            refresh_clock.refreshed_at
        ) AS lifecycle_refreshed_at
    FROM current_deduped_activity_state
    CROSS JOIN refresh_clock
)

-- Keep both reconciliation branches in this parent query scope to share the CTE.
SELECT *
FROM (
    SELECT
        activity_id,
        provider_id,
        assumeNotNull(user_id) AS user_id,
        primary_activity_id,
        canonical_type,
        provider_type,
        modality,
        started_at,
        ended_at,
        source_name,
        name,
        notes,
        timezone,
        start_utc_offset_minutes,
        end_utc_offset_minutes,
        local_time_source,
        raw,
        source_synced_at,
        source_providers,
        source_external_ids,
        absent_source_external_ids,
        member_activity_ids,
        active_member_activity_ids,
        representative_activity_id,
        primary_provider_id,
        primary_source_name,
        origin_candidate_member_ids,
        origin_evidence,
        lifecycle_refresh_version AS refresh_version,
        0 AS is_deleted,
        lifecycle_refreshed_at AS refreshed_at,
        primary_canonical_type
    FROM versioned_current_deduped_activities
    {% if is_incremental() %}
    WHERE has_changed = 1
    {% endif %}

    {% if is_incremental() %}
    UNION ALL

    SELECT
        activity_id,
        provider_id,
        assumeNotNull(user_id) AS user_id,
        primary_activity_id,
        canonical_type,
        provider_type,
        modality,
        started_at,
        ended_at,
        source_name,
        name,
        notes,
        timezone,
        start_utc_offset_minutes,
        end_utc_offset_minutes,
        local_time_source,
        raw,
        source_synced_at,
        source_providers,
        source_external_ids,
        absent_source_external_ids,
        member_activity_ids,
        active_member_activity_ids,
        representative_activity_id,
        primary_provider_id,
        primary_source_name,
        origin_candidate_member_ids,
        origin_evidence,
        greatest(
            stale_deduped_activities.refresh_version + 1,
            refresh_clock.refresh_version
        ) AS refresh_version,
        1 AS is_deleted,
        refresh_clock.refreshed_at AS refreshed_at,
        primary_canonical_type
    FROM stale_deduped_activities
    CROSS JOIN refresh_clock
    {% endif %}
)
