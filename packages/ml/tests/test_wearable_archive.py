from __future__ import annotations

import gzip
import json
from typing import TYPE_CHECKING

import duckdb
import pytest

from dofek_ml import wearable_archive
from dofek_ml.wearable_archive import reconcile_archive

if TYPE_CHECKING:
    from pathlib import Path


def test_reconciles_scoped_changes_without_crossing_account_boundaries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    accounts = tmp_path / "accounts.json"
    generations = tmp_path / "generations.json"
    chunks = [tmp_path / f"chunk-{batch}.jsonl.gz" for batch in range(2)]
    database = tmp_path / "archive.duckdb"
    accounts.write_text(json.dumps(["owner-a", "owner-b"]))
    generations.write_text(
        json.dumps([{"account": "owner-b", "provider": "watch", "generation": 1}])
    )
    time = "2026-11-20T01:00:00Z"
    shared_identity = {
        "id": "shared",
        "providerId": "watch",
        "sourceType": "wearable",
        "externalId": "shared-reading",
        "channel": "heart_rate",
        "recordedAt": time,
    }
    events = [
        {**shared_identity, "version": 1, "generation": 0, "userId": "owner-a", "scalar": 75},
        {
            **shared_identity,
            "version": 2,
            "operationRevision": "2",
            "generation": 0,
            "userId": "owner-a",
            "scalar": 80,
        },
        {
            **shared_identity,
            "version": 2,
            "operationRevision": "2",
            "generation": 1,
            "userId": "owner-b",
            "scalar": 65,
        },
        {
            **shared_identity,
            "id": "stale",
            "version": 2,
            "operationRevision": "5",
            "generation": 0,
            "userId": "owner-b",
            "scalar": 115,
        },
        {
            "version": 3,
            "eventType": "metric_stream_deleted",
            "operationRevision": "3",
            "scope": {"userId": "owner-a", "externalId": "shared-reading"},
        },
        {
            **shared_identity,
            "version": 2,
            "operationRevision": "3",
            "generation": 0,
            "userId": "owner-a",
            "scalar": 95,
        },
        {
            **shared_identity,
            "id": "legacy",
            "externalId": "old",
            "version": 1,
            "userId": "owner-a",
            "scalar": 70,
        },
        {
            "version": 1,
            "eventType": "metric_stream_deleted",
            "scope": {"userId": "owner-a", "externalId": "old"},
        },
    ]
    scoped = {
        **shared_identity,
        "userId": "OWNER-A",
        "id": "moved",
        "externalId": "moving",
        "activityId": "from",
    }
    events.extend(
        [
            {**scoped, "version": 2, "operationRevision": "1", "scalar": 200},
            {
                "version": 3,
                "eventType": "metric_stream_deleted",
                "operationRevision": "5",
                "scope": {"userId": "owner-a", "activityId": "from"},
            },
            {**scoped, "version": 2, "operationRevision": "2", "activityId": None, "scalar": 210},
            {
                **scoped,
                "version": 1,
                "id": "legacy-moved",
                "activityId": "legacy-from",
                "scalar": 100,
            },
            {
                **scoped,
                "version": 1,
                "id": "legacy-moved",
                "activityId": None,
                "scalar": 102,
            },
            {
                "version": 1,
                "eventType": "metric_stream_deleted",
                "scope": {"userId": "owner-a", "activityId": "legacy-from"},
            },
        ]
    )
    retried = {**shared_identity, "userId": "owner-a", "id": "retry", "externalId": "retry"}
    delete_retry = {
        "version": 2,
        "eventType": "metric_stream_deleted",
        "eventId": "repeat",
        "scope": {"userId": "owner-a", "externalId": "retry"},
    }
    events.extend(
        [
            {**retried, "version": 2, "operationRevision": "1", "scalar": 123},
            delete_retry,
            {**retried, "version": 2, "operationRevision": "2", "scalar": 124},
            delete_retry,
            {**shared_identity, "id": "later-workout", "userId": "owner-a", "scalar": 88},
            {
                **shared_identity,
                "id": "later-workout",
                "userId": "owner-a",
                "operationRevision": "6",
                "activityId": "workout",
                "scalar": 89,
            },
        ]
    )
    monkeypatch.setattr(wearable_archive, "_CHUNKS_PER_COPY", 1)
    split = 7
    for start, end, archive in zip((0, split), (split, len(events)), chunks, strict=True):
        with gzip.open(archive, "wt") as out:
            for line, event in enumerate(events[start:end]):
                out.write(
                    json.dumps(
                        {
                            "topic": "archive",
                            "partition": 0,
                            "firstOffset": str(123 + start),
                            "lastOffset": str(122 + end),
                            "line": line,
                            "event": event,
                        }
                    )
                    + "\n"
                )

    reconcile_archive(chunks, accounts, generations, database)

    with duckdb.connect(str(database), read_only=True) as connection:
        assert connection.execute(
            "SELECT account, scalar FROM wearable_samples ORDER BY account, scalar"
        ).fetchall() == [
            ("owner-a", 95.0),
            ("owner-a", 102.0),
            ("owner-a", 124.0),
            ("owner-b", 65.0),
        ]


@pytest.mark.parametrize("standalone", [True, False])
def test_ambiguous_delete_after_activity_revision_moves(tmp_path: Path, standalone: bool) -> None:
    accounts = tmp_path / "accounts.json"
    accounts.write_text(json.dumps(["owner", "other"]))
    generations = tmp_path / "generations.json"
    generations.write_text("[]")
    archive = tmp_path / "chunk.jsonl.gz"
    sample = {
        "userId": "owner",
        "id": "sample",
        "providerId": "watch",
        "sourceType": "wearable",
        "channel": "heart_rate",
        "recordedAt": "2026-11-20T01:00:00Z",
        "version": 2,
        "scalar": 75,
    }
    events = (
        (0, {**sample, "operationRevision": "2", "activityId": None if standalone else "after"}),
        (1, {**sample, "operationRevision": "1", "activityId": "before"}),
        (
            0,
            {
                "eventType": "metric_stream_deleted",
                "version": 3,
                "operationRevision": "5",
                "scope": {"userId": "owner", "activityId": "before"},
            },
        ),
        (1, {**sample, "operationRevision": "2", "userId": "other"}),
    )
    with gzip.open(archive, "wt") as output:
        for position, (partition, event) in enumerate(events):
            record = {
                "topic": "archive",
                "partition": partition,
                "firstOffset": str(position),
                "lastOffset": str(position),
                "line": 0,
                "event": event,
            }
            output.write(json.dumps(record) + "\n")
    database = tmp_path / "archive.duckdb"
    if standalone:
        with pytest.raises(ValueError, match="Archive positions do not order"):
            reconcile_archive([archive], accounts, generations, database)
    else:
        reconcile_archive([archive], accounts, generations, database)
        with duckdb.connect(str(database), read_only=True) as connection:
            assert connection.execute("SELECT account FROM wearable_samples").fetchall() == [
                ("other",)
            ]


def test_orders_historical_rows_before_live_changes_within_each_account(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(wearable_archive, "_ROWS_PER_WINDOW", 1)
    accounts = tmp_path / "accounts.json"
    accounts.write_text('["first", "second"]')
    generations = tmp_path / "generations.json"
    generations.write_text("[]")
    historical = tmp_path / "historical.ndjson"
    historical.write_text(
        '{"topic":"backfill","partition":0,"firstOffset":"42","lastOffset":"55"}\n'
    )
    archive = tmp_path / "chunk.jsonl.gz"
    database = tmp_path / "archive.duckdb"
    sample = {
        "id": "same-reading",
        "providerId": "watch",
        "sourceType": "wearable",
        "channel": "heart_rate",
        "version": 1,
    }
    historical_row = {**sample, "recordedAt": "2026-05-01T01:00:00Z"}
    events = [
        ("backfill", 42, 55, {**historical_row, "userId": "first", "scalar": 71}),
        ("backfill", 42, 55, {**historical_row, "userId": "second", "scalar": 63}),
        (
            "backfill",
            42,
            55,
            {
                **historical_row,
                "userId": "second",
                "recordedAt": "2026-05-01T12:00:00Z",
                "scalar": 64,
            },
        ),
        (
            "live",
            0,
            2,
            {
                "version": 1,
                "eventType": "metric_stream_deleted",
                "scope": {"userId": "first", "channel": "heart_rate"},
            },
        ),
        ("live", 3, 4, {**historical_row, "userId": "second", "scalar": 65}),
    ]
    with gzip.open(archive, "wt") as output:
        for topic, first, last, event in events:
            output.write(
                json.dumps(
                    {
                        "topic": topic,
                        "partition": 0,
                        "firstOffset": first,
                        "lastOffset": last,
                        "line": 0,
                        "event": event,
                    }
                )
                + "\n"
            )

    reconcile_archive([archive], accounts, generations, database, historical_ranges=historical)

    with duckdb.connect(str(database), read_only=True) as connection:
        assert connection.execute(
            "SELECT account, scalar FROM wearable_samples ORDER BY account, scalar"
        ).fetchall() == [("second", 64.0), ("second", 65.0)]


def _reconcile(tmp_path: Path, records: list[dict[str, object]]) -> duckdb.DuckDBPyConnection:
    accounts = tmp_path / "accounts.json"
    accounts.write_text('["owner", "other"]')
    generations = tmp_path / "generations.json"
    generations.write_text("[]")
    archive = tmp_path / "chunk.jsonl.gz"
    with gzip.open(archive, "wt") as output:
        for line, record in enumerate(records):
            location = {
                "topic": "archive",
                "partition": 0,
                "firstOffset": "0",
                "lastOffset": str(len(records)),
                "line": line,
            }
            output.write(json.dumps(location | record) + "\n")
    database = tmp_path / "archive.duckdb"
    reconcile_archive([archive], accounts, generations, database)
    return duckdb.connect(str(database), read_only=True)


def _frame(
    identifier: str,
    *,
    account: str = "owner",
    revision: str = "1",
    recorded_at: str = "2026-11-20T03:00:00Z",
) -> dict[str, object]:
    return {
        "event": {
            "version": 2,
            "operationRevision": revision,
            "userId": account,
            "id": identifier,
            "providerId": "whoop_ble",
            "deviceId": "whoop-1",
            "sourceType": "ble",
            "channel": "sensor_record",
            "recordedAt": recorded_at,
        }
    }


def _temperature(value: float, hour: str) -> dict[str, object]:
    return {"skinTemperature": {"value": value, "measuredAt": f"2026-11-20T{hour}:00Z"}}


def test_temperature_projection_preserves_replay_identity_and_availability(tmp_path: Path) -> None:
    records: list[dict[str, object]] = [
        _frame("held") | _temperature(33.5, "01:00"),
        _frame("held", account="other") | _temperature(34.5, "05:00"),
        _frame("dropped", recorded_at="2026-11-20T01:30:00Z") | _temperature(35.5, "05:00"),
        _frame("dropped", account="other", recorded_at="2026-11-20T01:30:00Z")
        | _temperature(36.5, "05:00"),
        _frame("replaced") | _temperature(37.5, "02:00"),
        _frame("replaced", revision="2"),
        {
            "event": {
                "version": 3,
                "eventType": "metric_stream_deleted",
                "eventId": "delete-owner-frame",
                "operationRevision": "3",
                "scope": {
                    "userId": "owner",
                    "channel": "sensor_record",
                    "recordedAtStart": "2026-11-20T01:15:00Z",
                    "recordedAtEnd": "2026-11-20T01:45:00Z",
                },
            }
        },
    ]
    with _reconcile(tmp_path, records) as connection:
        assert connection.execute("""
            SELECT account, id, channel, scalar,
                   strftime(recorded_at AT TIME ZONE 'UTC', '%H:%M'),
                   strftime(available_at AT TIME ZONE 'UTC', '%H:%M')
            FROM wearable_samples ORDER BY account, id
        """).fetchall() == [
            ("other", "dropped", "skin_temperature", 36.5, "05:00", "05:00"),
            ("other", "held", "skin_temperature", 34.5, "05:00", "05:00"),
            ("owner", "held", "skin_temperature", 33.5, "01:00", "03:00"),
            ("owner", "replaced", "sensor_record", None, "03:00", "03:00"),
        ]


@pytest.mark.parametrize("enriched_first", [False, True])
def test_overlapping_legacy_and_enriched_scans_keep_the_decoded_temperature(
    tmp_path: Path, enriched_first: bool
) -> None:
    legacy = _frame("shared") | {"line": 0}
    enriched = legacy | _temperature(33.5, "02:00")
    records = [enriched, legacy] if enriched_first else [legacy, enriched]
    with _reconcile(tmp_path, records) as connection:
        assert connection.execute("SELECT channel, scalar FROM wearable_samples").fetchall() == [
            ("skin_temperature", 33.5)
        ]
