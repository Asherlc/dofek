from __future__ import annotations

import json
from typing import TYPE_CHECKING

import duckdb
import pyarrow.parquet as pq

from dofek_ml.wearable_corpus import export_corpus

if TYPE_CHECKING:
    from pathlib import Path


def test_exports_sensor_shards_and_labels_for_one_account_each(tmp_path: Path) -> None:
    database = tmp_path / "archive.duckdb"
    with duckdb.connect(str(database)) as connection:
        connection.execute("""
            CREATE TABLE wearable_samples (
                account VARCHAR, provider VARCHAR, recorded_at TIMESTAMPTZ, source_type VARCHAR,
                channel VARCHAR, device VARCHAR, activity VARCHAR, scalar DOUBLE, vector DOUBLE[],
                workout_conditioned BOOLEAN, available_at TIMESTAMPTZ
            );
            INSERT INTO wearable_samples VALUES
              ('one', 'watch', '2026-11-20T01:00Z', 'wearable',
                'heart_rate', 'same', NULL, 75, NULL, false, '2026-11-20T01:01Z'),
              ('two', 'watch', '2026-11-20T01:00Z', 'wearable',
                'heart_rate', 'same', NULL, 95, NULL, false, '2026-11-20T01:00Z'),
              ('one', 'watch', '2026-11-20T01:00Z', 'wearable',
                'power', 'same', 'workout', 300, NULL, false, '2026-11-20T01:00Z'),
              ('two', 'apple_health', '2026-11-20T01:00Z', 'api',
                'step_count', 'same', NULL, 250, NULL, true, '2026-11-20T01:02Z'),
              ('two', 'apple_motion', '2026-11-20T01:00Z', 'wearable', 'imu', 'same', NULL,
                NULL, [1, 2, 3, 4, 5, 6], false, '2026-11-20T01:00Z');
            """)
    references = tmp_path / "references.json"
    references.write_text(
        json.dumps(
            [
                {"account": "ONE", "kind": "nap", "start_minute": 1, "end_minute": 11},
                {"account": "two", "kind": "walking", "start_minute": 1, "end_minute": 21},
            ]
        )
    )
    output = tmp_path / "corpus"
    export_corpus(database, references, output, cutoff_minute=29_930_000, end_minute=29_980_000)

    manifest = json.loads((output / "corpus.json").read_text())
    assert set(manifest["streams"]) == {"metric", "motion"}
    (metric_channel,) = manifest["streams"]["metric"]["channels"]
    for timeline, heart_rate, kind in zip(
        manifest["timelines"], (75, 95), ("nap", "walking"), strict=True
    ):
        account = timeline["id"]
        metric = pq.read_table(output / timeline["shards"][0]["metric"])
        assert metric.schema.metadata[b"dofek_account"] == account.encode()
        assert metric[metric_channel].to_pylist() == [heart_rate]
        expected_delay = 60_999 if account == "one" else 999
        assert metric["available_at_ms"].to_pylist() == [1_795_136_400_000 + expected_delay]
        refs = json.loads((output / timeline["references"]).read_text())
        assert refs["account"] == account
        assert [event["kind"] for event in refs["events"]] == [kind]
    assert "motion" not in manifest["timelines"][0]["shards"][0]
    assert "motion" in manifest["timelines"][1]["shards"][0]
