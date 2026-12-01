"""Train and evaluate the fused wearable CNN from an eligible corpus manifest."""

from __future__ import annotations

import argparse
import json
from collections import Counter
from dataclasses import asdict, dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING

import numpy as np
import torch
from torch import nn

from dofek_ml.event_detection import (
    Reference,
    evaluate_events,
    events_from_predictions,
    training_labels,
)
from dofek_ml.wearable_model import FusedActivityModel
from dofek_ml.wearable_windows import SensorStream, WindowShard, read_window_shard

if TYPE_CHECKING:
    from collections.abc import Iterator, Mapping

    from numpy.typing import NDArray


@dataclass(frozen=True)
class _Timeline:
    identifier: str
    shards: list[dict[str, Path]]
    references: list[Reference]
    evaluation_only: bool


@dataclass(frozen=True)
class _Corpus:
    cutoff: int
    streams: dict[str, SensorStream]
    timelines: list[_Timeline]

    def windows(self, timeline: _Timeline) -> Iterator[tuple[dict[str, Path], WindowShard]]:
        last = -1
        for paths in timeline.shards:
            shard = read_window_shard(self.streams, paths, account=timeline.identifier)
            if not shard.minutes.size:
                continue
            if shard.minutes[0] <= last:
                raise ValueError(f"Shards overlap or are out of order for {timeline.identifier}")
            last = int(shard.minutes[-1])
            yield paths, shard


@dataclass(frozen=True)
class _TrainingShard:
    account: str
    paths: dict[str, Path]
    minute_keys: NDArray[np.int64]
    indices: NDArray[np.int64]
    labels: list[str]


@dataclass(frozen=True)
class _Normalization:
    mean: list[float]
    scale: list[float]
    supported: list[bool]


def _read_references(path: Path, account: str) -> list[Reference]:
    data = json.loads(path.read_text())
    if (
        not isinstance(data, dict)
        or data.get("account") != account
        or not isinstance(entries := data.get("events"), list)
    ):
        raise ValueError(f"Expected the matching account and a reference list in {path.name}")
    references = []
    for entry in entries:
        if not isinstance(entry, dict) or entry.keys() != {"kind", "start_minute", "end_minute"}:
            raise ValueError(f"Invalid reference in {path.name}")
        references.append(Reference(**entry))
    return references


def _read_corpus(path: Path) -> _Corpus:
    data = json.loads(path.read_text())
    if not isinstance(data, dict) or type(cutoff := data.get("cutoff_minute")) is not int:
        raise ValueError("Expected cutoff_minute as an integer UTC epoch minute")
    specs = data.get("streams")
    if not isinstance(specs, dict) or "metric" not in specs:
        raise ValueError("Configure a metric stream and any optional device streams")
    streams = {}
    for name, spec in specs.items():
        if (
            not name.isidentifier()
            or not isinstance(spec, dict)
            or type(rate := spec.get("rate_hz")) is not int
            or not isinstance(channels := spec.get("channels"), list)
            or not all(isinstance(channel, str) for channel in channels)
        ):
            raise ValueError(f"Invalid sensor stream {name!r}")
        if (name == "metric" and rate != 1) or (name != "metric" and rate < 2):
            raise ValueError("Metric stream needs 1 Hz and device streams need at least 2 Hz")
        streams[name] = SensorStream(rate, tuple(channels))
    entries = data.get("timelines")
    if not isinstance(entries, list) or not entries:
        raise ValueError("The manifest must name eligible timelines")

    timelines = []
    identifiers: set[str] = set()
    sensor_paths: set[Path] = set()
    for entry in entries:
        if (
            not isinstance(entry, dict)
            or not isinstance(identifier := entry.get("id"), str)
            or not identifier.strip()
            or not isinstance(reference_path := entry.get("references"), str)
            or not isinstance(shards := entry.get("shards"), list)
            or not shards
            or type(evaluation_only := entry.get("evaluation_only", False)) is not bool
        ):
            raise ValueError("Each eligible timeline requires an id, references and sensor shards")
        if identifier in identifiers:
            raise ValueError(f"Duplicate timeline id {identifier!r}")
        identifiers.add(identifier)
        paths = []
        for shard in shards:
            if (
                not isinstance(shard, dict)
                or not shard
                or not shard.keys() <= streams.keys()
                or not all(isinstance(name, str) for name in shard.values())
            ):
                raise ValueError(f"Invalid sensor shard for {identifier}")
            files = {stream: (path.parent / name).resolve() for stream, name in shard.items()}
            if len(set(files.values())) != len(files) or sensor_paths.intersection(files.values()):
                raise ValueError("Sensor shards overlap by reusing a file")
            sensor_paths.update(files.values())
            paths.append(files)
        refs = _read_references(path.parent / reference_path, identifier)
        timelines.append(_Timeline(identifier, paths, refs, evaluation_only))
    return _Corpus(cutoff, streams, timelines)


def _training_data(
    corpus: _Corpus,
    batch_size: int,
) -> tuple[list[_TrainingShard], Counter[str], dict[str, _Normalization]]:
    training = []
    labels: Counter[str] = Counter()
    moments = {
        name: np.zeros((3, len(stream.channels)), dtype=np.float64)
        for name, stream in corpus.streams.items()
    }
    for timeline in corpus.timelines:
        if timeline.evaluation_only:
            continue
        for paths, shard in corpus.windows(timeline):
            targets = training_labels(shard.minutes.tolist(), timeline.references, corpus.cutoff)
            indices = np.array([index for index, label in enumerate(targets) if label is not None])
            if not indices.size:
                continue
            observed = [label for label in targets if label is not None]
            training.append(
                _TrainingShard(timeline.identifier, paths, shard.minutes, indices, observed)
            )
            labels.update(observed)
            for name, readings in shard.inputs.items():
                for start in range(0, len(indices), batch_size):
                    values = readings[indices[start : start + batch_size]]
                    moments[name][0] += np.isfinite(values).sum(axis=(0, 2))
                    moments[name][1] += np.nansum(values, axis=(0, 2), dtype=np.float64)
                    moments[name][2] += np.nansum(np.square(values, dtype=np.float64), axis=(0, 2))
    if len(labels) < 2:
        raise ValueError("Training requires observed data for at least two labeled classes")
    normalization = {}
    for name, (count, total, square_total) in moments.items():
        denominator = np.maximum(count, 1)
        mean = total / denominator
        variance = square_total / denominator - mean**2
        scale = np.sqrt(np.where(variance > 1e-12, variance, 1.0))
        normalization[name] = _Normalization(mean.tolist(), scale.tolist(), (count > 0).tolist())
    return training, labels, normalization


def _batch(
    shard: WindowShard,
    indices: NDArray[np.int64],
    streams: Mapping[str, SensorStream],
    normalization: Mapping[str, _Normalization],
    device: torch.device,
) -> tuple[torch.Tensor, dict[str, torch.Tensor]]:
    inputs = {}
    for name, stream in streams.items():
        readings = shard.inputs.get(name)
        if readings is None:
            inputs[name] = torch.zeros(
                (len(indices), 2 * len(stream.channels), stream.steps),
                dtype=torch.float32,
                device=device,
            )
            continue
        stats = normalization[name]
        values = readings[indices]
        observed = np.isfinite(values) & np.asarray(stats.supported)[None, :, None]
        mean = np.asarray(stats.mean, dtype=np.float32)[None, :, None]
        scale = np.asarray(stats.scale, dtype=np.float32)[None, :, None]
        normalized = np.zeros_like(values)
        np.subtract(values, mean, out=normalized, where=observed)
        normalized /= scale
        inputs[name] = torch.from_numpy(np.concatenate([normalized, observed], axis=1)).to(device)
    metric = inputs.pop("metric")
    return metric, inputs


def _fit(
    corpus: _Corpus,
    training: list[_TrainingShard],
    support: Counter[str],
    normalization: dict[str, _Normalization],
    device: torch.device,
    epochs: int,
    batch_size: int,
) -> FusedActivityModel:
    classes = sorted(support)
    class_indices = {label: index for index, label in enumerate(classes)}
    torch.manual_seed(0)
    random = np.random.default_rng(0)
    model = FusedActivityModel(
        metric_channels=2 * len(corpus.streams["metric"].channels),
        device_channel_counts={
            name: 2 * len(stream.channels)
            for name, stream in corpus.streams.items()
            if name != "metric"
        },
        num_classes=len(classes),
    ).to(device)
    optimizer = torch.optim.Adam(model.parameters(), lr=0.001)
    weights = torch.tensor(
        [support.total() / (len(classes) * support[label]) for label in classes],
        dtype=torch.float32,
        device=device,
    )
    objective = nn.CrossEntropyLoss(weight=weights, reduction="none")
    for epoch in range(epochs):
        model.train()
        loss_total = 0.0
        batches = 0
        for shard_index in random.permutation(len(training)):
            training_shard = training[shard_index]
            shard = read_window_shard(
                corpus.streams, training_shard.paths, account=training_shard.account
            )
            if not np.array_equal(training_shard.minute_keys, shard.minutes):
                raise ValueError("Training shard timestamps changed during the run")
            targets = np.array([class_indices[label] for label in training_shard.labels])
            order = random.permutation(len(targets))
            for start in range(0, len(order), batch_size):
                positions = order[start : start + batch_size]
                metric, devices = _batch(
                    shard, training_shard.indices[positions], corpus.streams, normalization, device
                )
                labels = torch.tensor(targets[positions], dtype=torch.long, device=device)
                optimizer.zero_grad()
                loss = objective(model(metric, devices), labels).mean()
                loss.backward()
                optimizer.step()
                loss_total += loss.item()
                batches += 1
        print(
            f"Epoch {epoch + 1}/{epochs} mean training loss {loss_total / batches:.4f}", flush=True
        )
    return model


def _evaluate(
    corpus: _Corpus,
    model: FusedActivityModel,
    classes: list[str],
    normalization: dict[str, _Normalization],
    device: torch.device,
    batch_size: int,
) -> list[dict[str, object]]:
    results: list[dict[str, object]] = []
    model.eval()
    with torch.inference_mode():
        for timeline in corpus.timelines:
            minutes: list[int] = []
            labels: list[str] = []
            scores: list[float] = []
            coverage: Counter[str] = Counter(
                {
                    f"{name}.{channel}": 0
                    for name, s in corpus.streams.items()
                    for channel in s.channels
                }
            )
            for _, shard in corpus.windows(timeline):
                indices = np.flatnonzero(shard.minutes >= corpus.cutoff)
                for start in range(0, len(indices), batch_size):
                    selection = indices[start : start + batch_size]
                    usable = np.zeros(len(selection), dtype=bool)
                    for name, readings in shard.inputs.items():
                        seen = np.isfinite(readings[selection]).any(axis=2)
                        usable |= (seen & np.asarray(normalization[name].supported)).any(axis=1)
                        for channel, count in zip(
                            corpus.streams[name].channels, seen.sum(axis=0), strict=True
                        ):
                            coverage[f"{name}.{channel}"] += int(count)
                    selection = selection[usable]
                    if not selection.size:
                        continue
                    metric, devices = _batch(
                        shard, selection, corpus.streams, normalization, device
                    )
                    probability, winner = model(metric, devices).softmax(dim=1).max(dim=1)
                    minutes.extend(shard.minutes[selection].tolist())
                    labels.extend(classes[index] for index in winner.tolist())
                    scores.extend(probability.tolist())
            events = events_from_predictions(minutes, labels, scores)
            refs = [
                reference
                for reference in timeline.references
                if reference.start_minute >= corpus.cutoff
            ]
            results.append(
                {
                    "id": timeline.identifier,
                    "evaluation_only": timeline.evaluation_only,
                    "observed_holdout_minutes": len(minutes),
                    "sensor_coverage_minutes": dict(coverage),
                    "metrics": evaluate_events(events, refs, set(minutes)),
                    "events": [asdict(event) for event in events],
                }
            )
    return results


def run_corpus(
    manifest_path: Path,
    output: Path,
    *,
    epochs: int = 10,
    batch_size: int = 32,
    accelerator: str = "cpu",
) -> None:
    """Train on every eligible earlier shard and evaluate later shards by timeline."""
    if epochs < 1 or batch_size < 1:
        raise ValueError("Epochs and batch size must be positive")
    if output.exists():
        raise FileExistsError(f"Output directory already exists: {output}")
    device = torch.device(accelerator)
    if (device.type == "mps" and not torch.backends.mps.is_available()) or (
        device.type == "cuda" and not torch.cuda.is_available()
    ):
        raise ValueError(f"PyTorch cannot use the requested device {device}")
    corpus = _read_corpus(manifest_path)
    training, support, normalization = _training_data(corpus, batch_size)
    model = _fit(corpus, training, support, normalization, device, epochs, batch_size)
    classes = sorted(support)
    results = _evaluate(corpus, model, classes, normalization, device, batch_size)
    with TemporaryDirectory(dir=output.parent) as stage:
        staged = Path(stage)
        (staged / "evaluation.json").write_text(
            json.dumps(
                {
                    "cutoff_minute": corpus.cutoff,
                    "training_minutes": dict(support),
                    "timelines": results,
                },
                indent=2,
            )
            + "\n"
        )
        torch.save(
            {
                "weights": model.cpu().state_dict(),
                "classes": classes,
                "streams": {name: asdict(stream) for name, stream in corpus.streams.items()},
                "normalization": {name: asdict(stats) for name, stats in normalization.items()},
            },
            staged / "model.pt",
        )
        (staged / "evaluation.json").chmod(0o600)
        (staged / "model.pt").chmod(0o600)
        staged.rename(output)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--epochs", type=int, default=10)
    parser.add_argument("--batch-size", type=int, default=32)
    parser.add_argument("--device", choices=("cpu", "mps", "cuda"), default="cpu")
    args = parser.parse_args()
    run_corpus(
        args.manifest,
        args.output,
        epochs=args.epochs,
        batch_size=args.batch_size,
        accelerator=args.device,
    )


if __name__ == "__main__":
    main()
