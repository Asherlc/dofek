from __future__ import annotations

import json
from typing import TYPE_CHECKING

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
import torch

from dofek_ml.event_detection_pipeline import run_corpus

if TYPE_CHECKING:
    from pathlib import Path


def write_corpus(path: Path, *, overlap: bool = False) -> Path:
    timelines: list[dict[str, object]] = []
    for identifier, value, kind, evaluation_only in (
        ("first", 0.0, "nap", False),
        ("second", 10.0, "walking", False),
        ("held-out", 99.0, "cycling", True),
    ):
        sensor_path = path / f"{identifier}.parquet"
        reference_path = path / f"{identifier}.json"
        minutes = list(range(40)) + list(range(50, 60))
        samples = pd.DataFrame(
            {
                "recorded_at_ms": [
                    minute * 60_000 + second * 1000 for minute in minutes for second in range(60)
                ],
                "sensor_motion": value,
                "sensor_temperature": [
                    33.0 if minute < 50 else 34.0 for minute in minutes for _ in range(60)
                ],
            }
        )
        pq.write_table(
            pa.Table.from_pandas(samples).replace_schema_metadata(
                {b"dofek_account": identifier.encode(), b"dofek_stream": b"metric"}
            ),
            sensor_path,
        )
        reference_path.write_text(
            json.dumps(
                {
                    "account": identifier,
                    "events": [
                        {"kind": kind, "start_minute": 0, "end_minute": 40},
                        {"kind": kind, "start_minute": 50, "end_minute": 60},
                    ],
                }
            )
        )
        shards = [{"metric": sensor_path.name}]
        if overlap:
            shards.append(shards[0])
        timelines.append(
            {
                "id": identifier,
                "shards": shards,
                "references": reference_path.name,
                "evaluation_only": evaluation_only,
            }
        )
    manifest = path / "corpus.json"
    manifest.write_text(
        json.dumps(
            {
                "cutoff_minute": 50,
                "streams": {
                    "metric": {"rate_hz": 1, "channels": ["sensor_motion", "sensor_temperature"]}
                },
                "timelines": timelines,
            }
        )
    )
    return manifest


def test_corpus_pools_accounts_and_holds_out_future_labels_and_whole_accounts(
    tmp_path: Path,
) -> None:
    manifest = write_corpus(tmp_path)
    output = tmp_path / "results"
    run_corpus(manifest, output, epochs=6, batch_size=20)

    results = json.loads((output / "evaluation.json").read_text())
    saved = torch.load(output / "model.pt", weights_only=True)
    assert (output.stat().st_mode & 0o777) == 0o700
    assert results["cutoff_minute"] == 50
    assert results["training_minutes"] == {"sleep": 40, "walking": 40}
    assert [entry["id"] for entry in results["timelines"]] == ["first", "second", "held-out"]
    assert all(entry["observed_holdout_minutes"] == 10 for entry in results["timelines"])
    for timeline, expected in zip(results["timelines"][:2], ["sleep", "walking"], strict=True):
        assert [
            (event["kind"], event["start_minute"], event["end_minute"])
            for event in timeline["events"]
        ] == [(expected, 50, 60)]
    assert saved["classes"] == ["sleep", "walking"]
    assert saved["normalization"]["metric"]["mean"] == [5.0, 33.0]
    assert saved["normalization"]["metric"]["scale"] == [5.0, 1.0]
    assert all((item.stat().st_mode & 0o777) == 0o600 for item in output.iterdir())


def test_corpus_rejects_overlapping_shards(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="overlap"):
        run_corpus(write_corpus(tmp_path, overlap=True), tmp_path / "results", epochs=1)
