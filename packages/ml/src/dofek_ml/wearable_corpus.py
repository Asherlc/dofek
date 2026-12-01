"""Build account-specific CNN inputs from reconciled wearable samples."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
from collections import defaultdict
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING

import duckdb
import pyarrow.parquet as pq

from dofek_ml.wearable_archive import reconcile_archive

if TYPE_CHECKING:
    from datetime import date

    import pyarrow as pa


_STANDALONE = """
    activity IS NULL AND NOT coalesce(workout_conditioned, false)
        AND NOT (provider = 'apple_health' AND channel = 'step_count'
                 AND available_at = recorded_at)
        AND NOT regexp_matches(lower(channel),
        'calori|(^|_)energy($|_)|(^|_)kilocalorie|sleep_(stage|state|score)|activity_(type|mode|state)')
"""
_MOTION = "provider = 'apple_motion' AND channel = 'imu' AND length(vector) = 6"
_AXES = (
    "acceleration_x",
    "acceleration_y",
    "acceleration_z",
    "gyroscope_x",
    "gyroscope_y",
    "gyroscope_z",
)
_DAY = timedelta(days=1)


def _write_stream(table: pa.Table, path: Path, account: str, name: str) -> list[str]:
    time_columns = {"recorded_at_ms", "available_at_ms"}
    names = [
        original
        if original in time_columns
        else "sensor_" + re.sub(r"[^a-z0-9_]", "_", original.lower())
        for original in table.column_names
    ]
    if len(names) != len(set(names)):
        raise ValueError("Sensor feature names collide after normalization")
    table = table.rename_columns(names).replace_schema_metadata(
        {b"dofek_account": account.encode(), b"dofek_stream": name.encode()}
    )
    pq.write_table(table, path, compression="zstd")
    path.chmod(0o600)
    return [name for name in names if name not in time_columns]


def _day_readings(
    connection: duckdb.DuckDBPyConnection,
    account: str,
    day: date,
    end_minute: int,
) -> tuple[pa.Table, pa.Table]:
    connection.execute(
        f"""
        CREATE OR REPLACE TEMP TABLE account_day AS
        SELECT provider, source_type, channel, device, available_at AS feature_at, scalar, vector
        FROM wearable_samples
        WHERE account = ? AND available_at >= CAST(? AS TIMESTAMPTZ)
          AND available_at < CAST(? AS TIMESTAMPTZ) AND available_at < to_timestamp(?)
          AND {_STANDALONE}
        """,
        [account, day, day + _DAY, end_minute * 60],
    )
    metric = connection.sql("""
        PIVOT (
            WITH scalar_vector AS (
                SELECT concat_ws('__', provider, source_type, channel) AS source,
                    epoch_ms(feature_at) // 1000 * 1000 AS recorded_at_ms,
                    case when scalar IS NOT NULL then [scalar] ELSE vector END AS values,
                    device
                FROM account_day WHERE channel <> 'imu'
            ), primary_device AS (
                SELECT source, device FROM scalar_vector GROUP BY source, device
                QUALIFY row_number() OVER (PARTITION BY source ORDER BY count(*) DESC, device) = 1
            )
            SELECT recorded_at_ms, recorded_at_ms + 999 AS available_at_ms,
                sample.source || '__' || position::VARCHAR AS feature, value
            FROM scalar_vector AS sample
            INNER JOIN primary_device AS primary_source ON sample.source = primary_source.source
                AND sample.device IS NOT DISTINCT FROM primary_source.device
            CROSS JOIN unnest(sample.values) WITH ORDINALITY AS axis(value, position)
        ) ON feature USING avg(value) ORDER BY recorded_at_ms
        """).to_arrow_table()
    projections = ", ".join(
        f"avg(vector[{axis}])::FLOAT AS {name}" for axis, name in enumerate(_AXES, 1)
    )
    motion = connection.sql(f"""
        WITH candidates AS (SELECT * FROM account_day WHERE {_MOTION}),
        primary_device AS (
            SELECT device FROM candidates GROUP BY device ORDER BY count(*) DESC, device LIMIT 1
        )
        SELECT epoch_ms(feature_at) // 20 * 20 AS recorded_at_ms,
            recorded_at_ms + 19 AS available_at_ms, {projections}
        FROM candidates INNER JOIN primary_device ON
            candidates.device IS NOT DISTINCT FROM primary_device.device
        GROUP BY recorded_at_ms ORDER BY recorded_at_ms
        """).to_arrow_table()
    return metric, motion


def export_corpus(
    database: Path,
    references: Path,
    output: Path,
    *,
    cutoff_minute: int,
    end_minute: int,
) -> None:
    """Write per-account, per-day inputs carrying the trainer's source metadata."""
    if not 0 < cutoff_minute < end_minute:
        raise ValueError("Expected an evaluation cutoff before the corpus end")
    if output.exists():
        raise FileExistsError(output)
    labels: dict[str, list[dict[str, object]]] = defaultdict(list)
    for event in json.loads(references.read_text()):
        account = event.pop("account").lower()
        if event["end_minute"] <= end_minute:
            labels[account].append(event)

    with TemporaryDirectory(dir=output.parent) as stage:
        root = Path(stage)
        timelines = []
        channels: dict[str, set[str]] = {"metric": set(), "motion": set()}
        shards_by_account: dict[str, list[dict[str, str]]] = defaultdict(list)
        with duckdb.connect(
            str(database), read_only=True, config={"threads": 4, "TimeZone": "UTC"}
        ) as connection:
            account_days = connection.execute(
                f"""
                SELECT DISTINCT account, CAST(available_at AS DATE) AS day
                FROM wearable_samples
                WHERE available_at >= '1970-01-01T00:00:00Z'::TIMESTAMPTZ
                  AND available_at < to_timestamp(?) AND {_STANDALONE}
                ORDER BY account, day
                """,
                [end_minute * 60],
            ).fetchall()
            for index, (account, day) in enumerate(account_days, 1):
                if Path(account).name != account or account in {".", ".."}:
                    raise ValueError("Account identifier is not a single path component")
                metric, motion = _day_readings(connection, account, day, end_minute)
                account_dir = root / account
                shard: dict[str, str] = {}
                for name, table in (("metric", metric), ("motion", motion)):
                    if not table.num_rows:
                        continue
                    account_dir.mkdir(mode=0o700, exist_ok=True)
                    path = account_dir / f"{day}-{name}.parquet"
                    channels[name].update(_write_stream(table, path, account, name))
                    shard[name] = str(path.relative_to(root))
                if shard:
                    shards_by_account[account].append(shard)
                if index % 250 == 0:
                    print(f"Prepared {index}/{len(account_days)} account days", flush=True)
        for account, shards in shards_by_account.items():
            reference_path = root / account / "references.json"
            reference_path.write_text(
                json.dumps({"account": account, "events": labels[account]}) + "\n"
            )
            reference_path.chmod(0o600)
            timelines.append(
                {
                    "id": account,
                    "references": str(reference_path.relative_to(root)),
                    "shards": shards,
                }
            )
        if not channels["metric"] or not timelines:
            raise ValueError("No eligible standalone metric samples were exported")
        manifest = root / "corpus.json"
        manifest.write_text(
            json.dumps(
                {
                    "cutoff_minute": cutoff_minute,
                    "streams": {
                        name: {"rate_hz": rate, "channels": sorted(channels[name])}
                        for name, rate in (("metric", 1), ("motion", 50))
                        if channels[name]
                    },
                    "timelines": timelines,
                },
                indent=2,
            )
            + "\n"
        )
        manifest.chmod(0o600)
        root.rename(output)
    print(f"Exported {len(timelines)} account timelines", flush=True)


def _complete_chunks(directories: list[Path], accounts_path: Path) -> list[Path]:
    chunks = []
    fingerprints = set()
    expected_roster = hashlib.sha256(accounts_path.read_bytes()).hexdigest()
    for directory in directories:
        completion = json.loads((directory / "complete.json").read_text())
        groups = completion["groups"]
        digests = completion["digests"]
        fingerprint = completion["fingerprint"]
        if (
            type(groups) is not int
            or groups < 1
            or len(digests) != groups
            or completion["accountDigest"] != expected_roster
            or fingerprint != (directory / "snapshot.sha256").read_text()
            or fingerprint in fingerprints
        ):
            raise ValueError(
                "Archive scan completion does not match its inventory or account roster"
            )
        fingerprints.add(fingerprint)
        expected = [directory / f"group-{index:05d}.jsonl.gz" for index in range(groups)]
        if set(expected) != set(directory.glob("*.jsonl.gz")):
            raise ValueError("Archive scan chunks do not match the completion record")
        for path, expected_digest in zip(expected, digests, strict=True):
            with path.open("rb") as source:
                if hashlib.file_digest(source, "sha256").hexdigest() != expected_digest:
                    raise ValueError("Archive scan chunk did not match its recorded digest")
        chunks.extend(expected)
    return chunks


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    reconcile = commands.add_parser("reconcile")
    reconcile.add_argument("accounts", type=Path)
    reconcile.add_argument("generations", type=Path)
    reconcile.add_argument("database", type=Path)
    reconcile.add_argument("chunks", type=Path, nargs="+")
    reconcile.add_argument("--historical-ranges", type=Path)
    export = commands.add_parser("export")
    export.add_argument("database", type=Path)
    export.add_argument("references", type=Path)
    export.add_argument("output", type=Path)
    export.add_argument("--cutoff-minute", type=int, required=True)
    export.add_argument("--end-minute", type=int, required=True)
    args = parser.parse_args()
    if args.command == "reconcile":
        reconcile_archive(
            _complete_chunks(args.chunks, args.accounts),
            args.accounts,
            args.generations,
            args.database,
            historical_ranges=args.historical_ranges,
        )
    else:
        export_corpus(
            args.database,
            args.references,
            args.output,
            cutoff_minute=args.cutoff_minute,
            end_minute=args.end_minute,
        )


if __name__ == "__main__":
    main()
