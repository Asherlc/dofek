from __future__ import annotations

import json
from typing import TYPE_CHECKING

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
import torch

from dofek_ml.event_detection_pipeline import (
    _apply_summary_normalization,
    _context_events,
    _context_head,
    _context_inputs,
    _encode_corpus,
    _evaluate_context,
    _load_encoder,
    _Normalization,
    _read_corpus,
    run_corpus,
)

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


def test_context_uses_only_contiguous_past_in_the_same_split() -> None:
    minutes = np.array([1, 2, 3, 4, 6, 7, 8], dtype=np.int64)
    features = torch.tensor([[10.0], [20.0], [30.0], [40.0], [60.0], [70.0], [80.0]])

    inputs = _context_inputs(minutes, features, np.array([1, 2, 4, 6]), width=3, cutoff=3)

    assert inputs.tolist() == [
        [20.0, 10.0, 1.0, 0.0, 0.0],
        [30.0, 0.0, 0.0, 0.0, 0.0],
        [60.0, 0.0, 0.0, 0.0, 0.0],
        [80.0, 70.0, 1.0, 60.0, 1.0],
    ]


def test_workout_confidence_can_span_changes_in_minute_type() -> None:
    minutes = list(range(18))
    classes = ["climbing", "sleep", "walking"]
    probabilities = torch.tensor(
        [[0.47, 0.20, 0.33], [0.33, 0.22, 0.45]] * 3
        + [[0.33, 0.35, 0.32]] * 2
        + [[0.08, 0.86, 0.06]] * 10
    )

    assert [
        (event.kind, event.start_minute, event.end_minute)
        for event in _context_events(minutes, probabilities, classes, workout_threshold=0.75)
    ] == [("climbing", 0, 6), ("sleep", 8, 18)]


def test_summary_scaling_is_fit_on_earlier_labeled_minutes_and_reloads(tmp_path: Path) -> None:
    manifest = write_corpus(tmp_path)
    baseline = tmp_path / "baseline"
    run_corpus(manifest, baseline, epochs=1, batch_size=20)
    output = tmp_path / "summaries"
    run_corpus(
        manifest,
        output,
        epochs=6,
        batch_size=20,
        encoder_checkpoint=baseline / "model.pt",
        context_minutes=5,
        workout_threshold=0.75,
        sensor_summaries=True,
    )

    checkpoint = torch.load(output / "model.pt", weights_only=True)
    assert checkpoint["summary_normalization"] == {
        "mean": [5.0, 33.0, 0.0, 0.0, 1.0, 1.0],
        "scale": [5.0, 1.0, 1.0, 1.0, 1.0, 1.0],
        "supported": [True, False, False, False, False, False],
    }
    width = checkpoint["context_minutes"]
    assert checkpoint["context_weights"]["0.weight"].shape[1] == 70 * width + width - 1

    corpus = _read_corpus(manifest)
    device = torch.device("cpu")
    encoder, _, normalization, _ = _load_encoder(corpus, output / "model.pt", device)
    head = _context_head(
        checkpoint["context_weights"]["0.weight"].shape[1], len(checkpoint["classes"])
    )
    head.load_state_dict(checkpoint["context_weights"])
    encoded = _encode_corpus(corpus, encoder, normalization, device, 20, True)
    encoded = _apply_summary_normalization(
        encoded, _Normalization(**checkpoint["summary_normalization"])
    )
    results = json.loads((output / "evaluation.json").read_text())
    assert (
        _evaluate_context(
            corpus,
            encoded,
            head.eval(),
            checkpoint["classes"],
            width,
            20,
            checkpoint["workout_threshold"],
        )
        == results["timelines"]
    )


def test_context_trains_from_a_saved_encoder_and_scores_held_out_accounts(tmp_path: Path) -> None:
    manifest = write_corpus(tmp_path)
    baseline = tmp_path / "baseline"
    run_corpus(manifest, baseline, epochs=1, batch_size=20)

    checkpoint = baseline / "model.pt"
    output = tmp_path / "temporal"
    run_corpus(
        manifest, output, epochs=1, batch_size=20, encoder_checkpoint=checkpoint, context_minutes=5
    )

    saved = torch.load(output / "model.pt", weights_only=True)
    base = torch.load(checkpoint, weights_only=True)
    assert set(saved["weights"]) == set(base["weights"])
    assert all(torch.equal(saved["weights"][key], value) for key, value in base["weights"].items())
    assert saved["encoder_provenance"] == {
        "cutoff_minute": 50,
        "accounts": ["first", "second"],
    }
    assert saved["context_minutes"] == 5
    assert saved["context_weights"]["0.weight"].shape[1] == 64 * 5 + 4
    results = json.loads((output / "evaluation.json").read_text())
    assert results["training_minutes"] == {"sleep": 40, "walking": 40}
    assert [entry["observed_holdout_minutes"] for entry in results["timelines"]] == [10, 10, 10]

    corpus = _read_corpus(manifest)
    device = torch.device("cpu")
    encoder, _, normalization, _ = _load_encoder(corpus, output / "model.pt", device)
    head = _context_head(saved["context_weights"]["0.weight"].shape[1], len(saved["classes"]))
    head.load_state_dict(saved["context_weights"])
    encoded = _encode_corpus(corpus, encoder, normalization, device, 20, False)
    assert (
        _evaluate_context(corpus, encoded, head.eval(), saved["classes"], 5, 20, None)
        == results["timelines"]
    )

    data = json.loads(manifest.read_text())
    data["cutoff_minute"] = 49
    manifest.write_text(json.dumps(data))
    with pytest.raises(ValueError, match="cutoff"):
        run_corpus(manifest, tmp_path / "earlier", encoder_checkpoint=checkpoint)

    data["cutoff_minute"] = 50
    data["timelines"][0]["evaluation_only"] = True
    manifest.write_text(json.dumps(data))
    results["timelines"][0]["evaluation_only"] = True
    (output / "evaluation.json").write_text(json.dumps(results))
    with pytest.raises(ValueError, match="evaluation-only"):
        run_corpus(manifest, tmp_path / "other-accounts", encoder_checkpoint=output / "model.pt")
