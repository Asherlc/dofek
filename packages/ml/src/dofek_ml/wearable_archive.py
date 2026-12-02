"""Reconcile validated R2 rows in a private, local DuckDB database."""

from __future__ import annotations

import json
from datetime import timedelta
from pathlib import Path
from shutil import rmtree
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING

import duckdb

if TYPE_CHECKING:
    from collections.abc import Sequence


_CHUNKS_PER_COPY = 4
_ROWS_PER_WINDOW = 8_000_000
STANDALONE_READING = """
    sample.activity IS NULL AND NOT coalesce(sample.workout_conditioned, false)
        AND NOT (sample.provider = 'apple_health' AND sample.channel = 'step_count'
                 AND sample.available_at = sample.recorded_at)
        AND NOT regexp_matches(lower(sample.channel),
        'calori|(^|_)energy($|_)|(^|_)kilocalorie|sleep_(stage|state|score)|activity_(type|mode|state)')
"""
_SCOPE = """
    (deletion.account IS NULL OR sample.account = deletion.account)
    AND (deletion.provider IS NULL OR sample.provider = deletion.provider)
    AND (deletion.activity IS NULL OR sample.activity = deletion.activity)
    AND (deletion.channel IS NULL OR sample.channel = deletion.channel)
    AND (NOT deletion.has_external OR sample.external_id IS NOT DISTINCT FROM deletion.external_id)
    AND (deletion.recorded_start IS NULL OR sample.recorded_at >= deletion.recorded_start)
    AND (deletion.recorded_end IS NULL OR sample.recorded_at < deletion.recorded_end)
"""
_SCOPE_ANCHORS = (
    ("activity", "deletion.activity IS NOT NULL"),
    ("external_id", "deletion.has_external AND deletion.external_id IS NOT NULL"),
    ("provider", "deletion.provider IS NOT NULL"),
    ("account", "deletion.account IS NOT NULL"),
)
_IDENTITY = "account, provider, recorded_at, id"
_SAME_POSITION_STREAM = """
    (sample.topic = deletion.topic AND sample.partition = deletion.partition
    AND ((sample.first_offset, sample.last_offset) =
         (deletion.first_offset, deletion.last_offset)
         OR sample.last_offset < deletion.first_offset
         OR deletion.last_offset < sample.first_offset))
"""
_BEFORE_DELETE = f"""
    (sample.historical OR (
        {_SAME_POSITION_STREAM} AND sample.event_position < deletion.event_position
    ))
"""
_READ_ARCHIVE = """
    SELECT topic, partition, firstOffset AS first_offset, lastOffset AS last_offset,
        (firstOffset, line) AS event_position, event,
        skinTemperature AS skin_temperature,
        workoutConditioned AS workout_conditioned, availableAt AS available_at,
        event->>'eventType' AS event_type
    FROM read_json(?, format = 'newline_delimited', compression = 'gzip',
        columns = {topic: 'VARCHAR', partition: 'UINTEGER', firstOffset: 'UBIGINT',
                    lastOffset: 'UBIGINT', line: 'UBIGINT', event: 'JSON',
                    skinTemperature: 'STRUCT(value FLOAT, measuredAt TIMESTAMPTZ)',
                    workoutConditioned: 'BOOLEAN', availableAt: 'TIMESTAMPTZ'})
"""
_VALID_PROJECTION = (
    "sample.skin_temperature IS NOT NULL AND sample.skin_temperature.value IS NOT NULL "
    "AND sample.skin_temperature.measuredAt IS NOT NULL"
)


def reconcile_archive(
    chunks: Sequence[Path],
    accounts_path: Path,
    generations_path: Path,
    output: Path,
    *,
    historical_ranges: Path | None = None,
) -> None:
    """Apply source revisions and deletion scopes without joining different accounts."""
    if not chunks:
        raise ValueError("No completed R2 export chunks were supplied")
    if output.exists():
        raise FileExistsError(output)
    accounts = [account.lower() for account in json.loads(accounts_path.read_text())]
    generations: list[dict[str, object]] = json.loads(generations_path.read_text())
    if not accounts or len(set(accounts)) != len(accounts):
        raise ValueError("Expected nonempty unique eligible accounts")

    with TemporaryDirectory(dir=output.parent) as stage:
        staged = Path(stage) / output.name
        spill = Path(stage) / "spill"
        with duckdb.connect(
            str(staged),
            config={
                "threads": 6,
                "memory_limit": "16GB",
                "temp_directory": str(spill),
                "preserve_insertion_order": False,
                "TimeZone": "UTC",
            },
        ) as connection:
            _reconcile(
                connection, chunks, accounts, generations, Path(stage) / "rows", historical_ranges
            )
        staged.chmod(0o600)
        staged.rename(output)


def _reconcile(
    connection: duckdb.DuckDBPyConnection,
    chunks: Sequence[Path],
    accounts: list[str],
    generations: list[dict[str, object]],
    partitions: Path,
    historical_ranges: Path | None,
) -> None:
    connection.execute("CREATE TEMP TABLE eligible_accounts (account VARCHAR PRIMARY KEY)")
    connection.executemany(
        "INSERT INTO eligible_accounts VALUES (?)", [(account,) for account in accounts]
    )
    connection.execute("""CREATE TEMP TABLE generations (
        account VARCHAR, provider VARCHAR, generation UBIGINT, PRIMARY KEY (account, provider)
    )""")
    if generations:
        connection.executemany(
            "INSERT INTO generations VALUES (?, ?, ?)",
            [
                (str(row["account"]).lower(), row["provider"], row["generation"])
                for row in generations
            ],
        )
    connection.execute("""CREATE TEMP TABLE historical_ranges (
        topic VARCHAR, partition UINTEGER, first_offset UBIGINT, last_offset UBIGINT,
        PRIMARY KEY (topic, partition, first_offset, last_offset)
    )""")
    if historical_ranges is not None:
        connection.execute(
            """
            INSERT INTO historical_ranges
            SELECT topic, partition, firstOffset, lastOffset
            FROM read_json(?, format = 'newline_delimited',
                columns = {topic: 'VARCHAR', partition: 'UINTEGER',
                            firstOffset: 'UBIGINT', lastOffset: 'UBIGINT'})
            """,
            [str(historical_ranges)],
        )
    paths = [str(chunk) for chunk in chunks]
    stage_rows = f"""
        COPY (
        WITH archive_events AS ({_READ_ARCHIVE})
        SELECT topic, partition, first_offset, last_offset, event_position, historical,
               lower(fields.userId) AS account, fields.providerId AS provider,
               lower(fields.id) AS id,
               fields.recordedAt AS recorded_at, revision,
               CAST(date_trunc('month', fields.recordedAt) AS DATE) AS recording_month,
               coalesce(fields.generation, 0) AS generation, fields.sourceType AS source_type,
               fields.channel, fields.externalId AS external_id, fields.deviceId AS device,
               lower(fields.activityId) AS activity, fields.scalar, fields.vector,
               workout_conditioned, coalesce(available_at, fields.recordedAt) AS available_at,
               skin_temperature
        FROM (
            SELECT topic, partition, first_offset, last_offset, event_position,
              skin_temperature, workout_conditioned, available_at,
              historical_ranges.topic IS NOT NULL AS historical,
              CASE WHEN historical_ranges.topic IS NOT NULL
                    AND (event->>'version' IS DISTINCT FROM '1'
                         OR event->>'operationRevision' IS NOT NULL)
                   THEN error('Historical Postgres archive ranges must contain only snapshot rows')
                   ELSE (event->>'operationRevision')::HUGEINT
              END AS revision, json_transform(event,
                '{{"userId":"VARCHAR","providerId":"VARCHAR","id":"VARCHAR",
                  "recordedAt":"TIMESTAMPTZ",
                  "generation":"UBIGINT","sourceType":"VARCHAR","channel":"VARCHAR",
                  "externalId":"VARCHAR","deviceId":"VARCHAR","activityId":"VARCHAR",
                  "scalar":"FLOAT","vector":"FLOAT[]"}}') AS fields
            FROM archive_events LEFT JOIN historical_ranges
                USING (topic, partition, first_offset, last_offset)
            WHERE event_type IS NULL
        ) INNER JOIN eligible_accounts ON lower(fields.userId) = eligible_accounts.account
        ) TO ? (FORMAT PARQUET, COMPRESSION ZSTD, PARTITION_BY (account, recording_month), APPEND)
        """
    # Partitioned COPY can buffer or spill all its input before emitting files.
    for start in range(0, len(paths), _CHUNKS_PER_COPY):
        end = min(start + _CHUNKS_PER_COPY, len(paths))
        connection.execute(stage_rows, [paths[start:end], str(partitions)])
        if end == len(paths) or end % (_CHUNKS_PER_COPY * 16) == 0:
            print(f"Staged {end}/{len(paths)} archive chunks for reconciliation", flush=True)
    _load_archive_deletes(connection, paths)
    _reconcile_partitions(connection, partitions, create=True)


def _load_archive_deletes(connection: duckdb.DuckDBPyConnection, paths: list[str]) -> None:
    connection.execute(
        f"""
        CREATE TEMP TABLE delete_events AS
        WITH archive_events AS ({_READ_ARCHIVE})
        SELECT DISTINCT topic, partition, first_offset, last_offset, event_position,
               (event->>'operationRevision')::HUGEINT AS revision,
               lower(event->>'eventId') AS event_id,
               lower(event->>'$.scope.userId') AS account, event->>'$.scope.providerId' AS provider,
               lower(event->>'$.scope.activityId') AS activity,
               event->>'$.scope.channel' AS channel,
               json_exists(event, '$.scope.externalId') AS has_external,
               event->>'$.scope.externalId' AS external_id,
               (event->>'$.scope.recordedAtStart')::TIMESTAMPTZ AS recorded_start,
               (event->>'$.scope.recordedAtEnd')::TIMESTAMPTZ AS recorded_end
        FROM archive_events WHERE event_type = 'metric_stream_deleted'
        """,
        [paths],
    )
    invalid_history = connection.execute("""
        SELECT 1 FROM delete_events INNER JOIN historical_ranges
            USING (topic, partition, first_offset, last_offset)
        LIMIT 1
        """).fetchone()
    if invalid_history is not None:
        raise ValueError("Historical Postgres archive ranges must contain only snapshot rows")
    conflicting = connection.execute("""
        SELECT 1 FROM delete_events WHERE event_id IS NOT NULL
        GROUP BY event_id
        HAVING count(DISTINCT (account, provider, activity, channel, has_external, external_id,
                               recorded_start, recorded_end, revision)) > 1
            OR (count(DISTINCT (topic, partition)) > 1 AND bool_or(revision IS NULL))
        LIMIT 1
        """).fetchone()
    if conflicting is not None:
        raise ValueError("Repeated archive deletion has conflicting scope or legacy ordering")
    connection.execute("""
        CREATE TEMP TABLE archive_deletes AS
        SELECT * FROM delete_events WHERE event_id IS NULL
        UNION ALL
        SELECT * FROM delete_events WHERE event_id IS NOT NULL
        QUALIFY row_number() OVER (
            PARTITION BY event_id ORDER BY topic, partition, event_position
        ) = 1
        """)


def _reconcile_partitions(
    connection: duckdb.DuckDBPyConnection, partitions: Path, *, create: bool
) -> None:
    slices = sorted(partitions.glob("account=*/recording_month=*"))
    if not slices:
        raise ValueError("The archive does not contain samples for the eligible accounts")
    for index, partition in enumerate(slices):
        _reconcile_month(connection, partition, create=create and index == 0)
        rmtree(partition)
        if (index + 1) % 25 == 0:
            print(f"Reconciled {index + 1}/{len(slices)} account-months", flush=True)


def _reconcile_month(
    connection: duckdb.DuckDBPyConnection, partition: Path, *, create: bool
) -> None:
    files = sorted(str(file) for file in partition.glob("*.parquet"))
    rows = connection.execute(
        "SELECT sum(num_rows) FROM parquet_file_metadata(?)", [files]
    ).fetchall()[0][0]
    month = connection.read_parquet(files, hive_partitioning=True).project(
        "* EXCLUDE (recording_month)"
    )
    if rows <= _ROWS_PER_WINDOW:
        _reconcile_window(connection, month, create=create)
        return

    month.create_view("archive_month", replace=True)
    hours = connection.execute("""
        SELECT date_trunc('hour', recorded_at), count(*)
        FROM archive_month GROUP BY 1 ORDER BY 1
        """).fetchall()
    # Revisions of an identity share its exact recorded timestamp. Preserve
    # that timestamp in a single work window while bounding each sort/join.
    windows = []
    start = hours[0][0]
    buffered = 0
    for hour, count in hours:
        if buffered and buffered + count > _ROWS_PER_WINDOW:
            windows.append((start, hour))
            start = hour
            buffered = 0
        buffered += count
    windows.append((start, hours[-1][0] + timedelta(hours=1)))
    for index, (start, end) in enumerate(windows):
        window = connection.from_query(
            "SELECT * FROM archive_month WHERE recorded_at >= ? AND recorded_at < ?",
            params=[start, end],
        )
        _reconcile_window(connection, window, create=index == 0, stage_month=True)
    # Each window releases working tables before the next one. Publish the
    # month's admitted rows with one statement so interruption can retry it.
    destination = _sample_destination(create=create, stage_month=False)
    connection.execute(f"{destination} SELECT * FROM completed_month")
    connection.execute("DROP TABLE completed_month")
    connection.execute("DROP VIEW archive_month")


def _reconcile_window(
    connection: duckdb.DuckDBPyConnection,
    window: duckdb.DuckDBPyRelation,
    *,
    create: bool,
    stage_month: bool = False,
) -> None:
    window.create_view("archive_window", replace=True)
    # A later non-standalone version can supersede an earlier eligible version.
    # Retain all versions of identities that could contribute an input.
    connection.execute(f"""
        CREATE TEMP TABLE archive_rows AS
        SELECT sample.* FROM archive_window AS sample
        SEMI JOIN (
            SELECT {_IDENTITY} FROM archive_window AS sample WHERE {STANDALONE_READING}
        ) AS eligible USING ({_IDENTITY})
        """)
    _reconcile_partition(connection, create=create, stage_month=stage_month)
    connection.execute("DROP TABLE archive_rows")
    connection.execute("DROP VIEW archive_window")


def _sample_destination(*, create: bool, stage_month: bool) -> str:
    if stage_month:
        return "CREATE TEMP TABLE completed_month AS" if create else "INSERT INTO completed_month"
    return "CREATE TABLE wearable_samples AS" if create else "INSERT INTO wearable_samples"


def _reconcile_partition(
    connection: duckdb.DuckDBPyConnection, *, create: bool, stage_month: bool
) -> None:
    # Each deletion has at least one scope anchor. Give DuckDB an equality key
    # so it can avoid comparing every reading with every deletion.
    scope_queries = []
    earlier_anchors: list[str] = []
    for anchor, available in _SCOPE_ANCHORS:
        selected = " AND ".join([available, *earlier_anchors])
        earlier_anchors.append(f"NOT ({available})")
        scope_queries.append(f"""
            SELECT sample.account, sample.provider, sample.recorded_at, sample.id,
                sample.historical, sample.topic, sample.partition,
                sample.first_offset, sample.last_offset, sample.event_position, sample.revision,
                deletion.topic AS delete_topic, deletion.partition AS delete_partition,
                deletion.event_position AS delete_position, deletion.revision AS delete_revision
            FROM archive_rows AS sample
            INNER JOIN archive_deletes AS deletion
                ON sample.{anchor} = deletion.{anchor} AND {selected} AND {_SCOPE}
            """)
    connection.execute(
        "CREATE OR REPLACE TEMP TABLE scope_matches AS " + " UNION ALL ".join(scope_queries)
    )
    unordered = connection.execute(f"""
        WITH scoped AS (
            SELECT DISTINCT account, provider, recorded_at, id,
                delete_topic AS topic, delete_partition AS partition,
                delete_position AS event_position
            FROM scope_matches
        )
        SELECT 1 FROM archive_rows AS sample INNER JOIN scoped
            USING (account, provider, recorded_at, id)
        INNER JOIN archive_deletes AS deletion
            ON scoped.topic = deletion.topic AND scoped.partition = deletion.partition
                AND scoped.event_position = deletion.event_position
        GROUP BY sample.account, sample.provider, sample.recorded_at, sample.id,
            deletion.topic, deletion.partition, deletion.event_position, deletion.revision
        HAVING bool_or(NOT (sample.historical OR {_SAME_POSITION_STREAM}))
            AND (deletion.revision IS NULL OR (
                max(coalesce(sample.revision, 0)) < deletion.revision
                AND bool_or(NOT coalesce(({_SCOPE}), false))
            ))
        LIMIT 1
        """).fetchone()
    if unordered is not None:
        raise ValueError("Archive positions do not order a deletion and a mutable or legacy row")

    # Resolve the full latest row before testing its potentially mutable scope.
    connection.execute(f"""
        CREATE OR REPLACE TEMP TABLE archive_tombstones AS
        WITH candidates AS (
            SELECT DISTINCT sample.account, sample.provider, sample.recorded_at, sample.id,
                deletion.topic, deletion.partition, deletion.event_position
            FROM scope_matches AS sample
            INNER JOIN archive_deletes AS deletion
                ON sample.delete_topic = deletion.topic
                    AND sample.delete_partition = deletion.partition
                    AND sample.delete_position = deletion.event_position
            WHERE {_BEFORE_DELETE}
        ), latest_before_delete AS (
            SELECT sample.*, deletion.topic AS delete_topic,
                deletion.partition AS delete_partition, deletion.event_position AS delete_position
            FROM archive_rows AS sample
            INNER JOIN candidates USING (account, provider, recorded_at, id)
            INNER JOIN archive_deletes AS deletion
                ON candidates.topic = deletion.topic AND candidates.partition = deletion.partition
                    AND candidates.event_position = deletion.event_position
            WHERE {_BEFORE_DELETE}
            QUALIFY row_number() OVER (
                PARTITION BY sample.account, sample.provider, sample.recorded_at, sample.id,
                    deletion.topic, deletion.partition, deletion.event_position
                ORDER BY sample.revision DESC NULLS LAST, sample.historical,
                         sample.event_position DESC
            ) = 1
        ), tombstones AS (
            SELECT sample.account, sample.provider, sample.recorded_at, sample.id,
                coalesce(2 * deletion.revision, 2 * sample.revision + 2, 1) AS tombstone_version
            FROM latest_before_delete AS sample INNER JOIN archive_deletes AS deletion
                ON sample.delete_topic = deletion.topic
                    AND sample.delete_partition = deletion.partition
                    AND sample.delete_position = deletion.event_position
            WHERE {_SCOPE}
            UNION ALL
            SELECT sample.account, sample.provider, sample.recorded_at, sample.id,
                2 * deletion.revision AS tombstone_version
            FROM scope_matches AS sample INNER JOIN archive_deletes AS deletion
                ON sample.delete_topic = deletion.topic
                    AND sample.delete_partition = deletion.partition
                    AND sample.delete_position = deletion.event_position
            WHERE NOT sample.historical AND sample.event_position > deletion.event_position
                AND ({_SAME_POSITION_STREAM}) AND coalesce(sample.revision, 0) < deletion.revision
        )
        SELECT {_IDENTITY}, max(tombstone_version) AS tombstone_version
        FROM tombstones GROUP BY {_IDENTITY}
        """)
    destination = _sample_destination(create=create, stage_month=stage_month)
    connection.execute(f"""
        {destination}
        WITH latest AS (
            SELECT * FROM archive_rows AS sample
            QUALIFY row_number() OVER (
                PARTITION BY {_IDENTITY}
                -- An enriched scan can repeat the same archived source event.
                ORDER BY revision DESC NULLS LAST, historical, topic DESC, partition DESC,
                         event_position DESC, ({_VALID_PROJECTION}) DESC
            ) = 1
        )
        SELECT sample.* EXCLUDE (
            topic, partition, first_offset, last_offset, event_position, revision, historical,
            skin_temperature
        ) REPLACE (
            CASE WHEN {_VALID_PROJECTION}
                THEN sample.skin_temperature.value::FLOAT ELSE sample.scalar END AS scalar,
            CASE WHEN {_VALID_PROJECTION}
                THEN NULL ELSE sample.vector END AS vector,
            CASE WHEN {_VALID_PROJECTION}
                THEN 'skin_temperature' ELSE sample.channel END AS channel,
            CASE WHEN {_VALID_PROJECTION}
                THEN sample.skin_temperature.measuredAt ELSE sample.recorded_at END AS recorded_at,
            CASE WHEN {_VALID_PROJECTION}
                THEN greatest(sample.available_at, sample.skin_temperature.measuredAt)
                ELSE sample.available_at END AS available_at
        )
        FROM latest AS sample
        LEFT JOIN generations USING (account, provider)
        LEFT JOIN archive_tombstones USING (account, provider, recorded_at, id)
        WHERE sample.generation >= coalesce(generations.generation, 0)
          AND {STANDALONE_READING}
          AND coalesce(tombstone_version, -1) < coalesce(2 * sample.revision + 1, 0)
          AND NOT EXISTS (
              SELECT 1 FROM scope_matches AS scoped
              WHERE scoped.account = sample.account AND scoped.provider = sample.provider
                AND scoped.recorded_at = sample.recorded_at AND scoped.id = sample.id
                AND scoped.topic = sample.topic AND scoped.partition = sample.partition
                AND scoped.last_offset = sample.last_offset
                AND scoped.event_position = sample.event_position
                AND scoped.delete_revision > coalesce(sample.revision, 0)
          )
        ORDER BY account, available_at
        """)
