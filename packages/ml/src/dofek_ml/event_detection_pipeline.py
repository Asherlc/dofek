"""Train and evaluate the fused wearable CNN from an eligible corpus manifest."""

from __future__ import annotations

import argparse
import json
from collections import Counter
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING

import numpy as np
import torch
from torch import nn

from dofek_ml.event_detection import (
    Event,
    Reference,
    evaluate_events,
    events_from_predictions,
    training_labels,
)
from dofek_ml.wearable_features import minute_summaries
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


@dataclass(frozen=True)
class _EncoderProvenance:
    cutoff_minute: int
    accounts: list[str]


@dataclass(frozen=True)
class _EncodedTimeline:
    timeline: _Timeline
    minutes: NDArray[np.int64]
    features: torch.Tensor
    coverage: Counter[str]
    summaries: NDArray[np.float32] | None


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


def _model(corpus: _Corpus, classes: int, device: torch.device) -> FusedActivityModel:
    return FusedActivityModel(
        metric_channels=2 * len(corpus.streams["metric"].channels),
        device_channel_counts={
            name: 2 * len(stream.channels)
            for name, stream in corpus.streams.items()
            if name != "metric"
        },
        num_classes=classes,
    ).to(device)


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
    model = _model(corpus, len(classes), device)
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


def _coverage(corpus: _Corpus) -> Counter[str]:
    return Counter(
        {f"{name}.{channel}": 0 for name, s in corpus.streams.items() for channel in s.channels}
    )


def _usable_minutes(
    corpus: _Corpus,
    shard: WindowShard,
    selection: NDArray[np.int64],
    normalization: Mapping[str, _Normalization],
    coverage: Counter[str],
) -> NDArray[np.int64]:
    usable = np.zeros(len(selection), dtype=bool)
    later = shard.minutes[selection] >= corpus.cutoff
    for name, readings in shard.inputs.items():
        seen = np.isfinite(readings[selection]).any(axis=2)
        usable |= (seen & np.asarray(normalization[name].supported)).any(axis=1)
        for channel, count in zip(
            corpus.streams[name].channels, seen[later].sum(axis=0), strict=True
        ):
            coverage[f"{name}.{channel}"] += int(count)
    return selection[usable]


def _timeline_report(
    timeline: _Timeline,
    cutoff: int,
    minutes: list[int],
    events: list[Event],
    coverage: Counter[str],
) -> dict[str, object]:
    refs = [reference for reference in timeline.references if reference.start_minute >= cutoff]
    return {
        "id": timeline.identifier,
        "evaluation_only": timeline.evaluation_only,
        "observed_holdout_minutes": len(minutes),
        "sensor_coverage_minutes": dict(coverage),
        "metrics": evaluate_events(events, refs, set(minutes)),
        "events": [asdict(event) for event in events],
    }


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
            coverage = _coverage(corpus)
            for _, shard in corpus.windows(timeline):
                indices = np.flatnonzero(shard.minutes >= corpus.cutoff)
                for start in range(0, len(indices), batch_size):
                    selection = _usable_minutes(
                        corpus, shard, indices[start : start + batch_size], normalization, coverage
                    )
                    if not selection.size:
                        continue
                    metric, devices = _batch(
                        shard, selection, corpus.streams, normalization, device
                    )
                    probability, winner = model(metric, devices).softmax(dim=1).max(dim=1)
                    minutes.extend(shard.minutes[selection].tolist())
                    labels.extend(classes[index] for index in winner.tolist())
                    scores.extend(probability.tolist())
            results.append(
                _timeline_report(
                    timeline,
                    corpus.cutoff,
                    minutes,
                    events_from_predictions(minutes, labels, scores),
                    coverage,
                )
            )
    return results


def _context_inputs(
    minutes: NDArray[np.int64],
    features: torch.Tensor,
    indices: NDArray[np.int64],
    *,
    width: int,
    cutoff: int,
) -> torch.Tensor:
    blocks = [features[indices]]
    current = minutes[indices]
    for lag in range(1, width):
        previous_indices = np.maximum(indices - lag, 0)
        previous = minutes[previous_indices]
        # These keys are strictly increasing, so matching the elapsed time also proves continuity.
        available = (
            (indices >= lag)
            & (current - previous == lag)
            & ((current >= cutoff) == (previous >= cutoff))
        )
        mask = torch.from_numpy(available[:, None])
        blocks.extend((features[previous_indices].masked_fill(~mask, 0), mask.to(features.dtype)))
    return torch.cat(blocks, dim=1)


def _encode_corpus(
    corpus: _Corpus,
    encoder: FusedActivityModel,
    normalization: Mapping[str, _Normalization],
    device: torch.device,
    batch_size: int,
    sensor_summaries: bool,
) -> list[_EncodedTimeline]:
    encoded = []
    encoder.eval()
    for timeline in corpus.timelines:
        minutes = []
        features = []
        summaries = []
        coverage = _coverage(corpus)
        for _, shard in corpus.windows(timeline):
            indices = np.arange(len(shard.minutes))
            if timeline.evaluation_only:
                indices = indices[shard.minutes >= corpus.cutoff]
            for start in range(0, len(indices), batch_size):
                selection = _usable_minutes(
                    corpus, shard, indices[start : start + batch_size], normalization, coverage
                )
                if not selection.size:
                    continue
                metric, devices = _batch(shard, selection, corpus.streams, normalization, device)
                with torch.no_grad():
                    features.append(encoder.encode(metric, devices).cpu())
                minutes.append(shard.minutes[selection])
                if sensor_summaries:
                    summaries.append(minute_summaries(shard, selection, corpus.streams))
        encoded.append(
            _EncodedTimeline(
                timeline,
                np.concatenate(minutes) if minutes else np.empty(0, dtype=np.int64),
                torch.cat(features) if features else torch.empty((0, 0)),
                coverage,
                np.concatenate(summaries) if summaries else None,
            )
        )
    return encoded


def _normalize_summaries(
    encoded: list[_EncodedTimeline], cutoff: int
) -> tuple[list[_EncodedTimeline], _Normalization]:
    earlier = []
    for row in encoded:
        if row.timeline.evaluation_only or row.summaries is None:
            continue
        labels = training_labels(row.minutes.tolist(), row.timeline.references, cutoff)
        earlier.append(row.summaries[np.array([label is not None for label in labels])])
    if not earlier or not any(len(values) for values in earlier):
        raise ValueError("Summary normalization requires observed earlier labeled minutes")
    training = np.concatenate(earlier)
    mean = training.mean(axis=0)
    deviation = training.std(axis=0)
    supported = deviation > 1e-4
    scale = np.where(supported, deviation, 1.0)
    stats = _Normalization(mean.tolist(), scale.tolist(), supported.tolist())
    return _apply_summary_normalization(encoded, stats), stats


def _apply_summary_normalization(
    encoded: list[_EncodedTimeline], stats: _Normalization
) -> list[_EncodedTimeline]:
    mean = np.asarray(stats.mean, dtype=np.float32)
    scale = np.asarray(stats.scale, dtype=np.float32)
    supported = np.asarray(stats.supported)
    normalized = []
    for row in encoded:
        if row.summaries is None:
            normalized.append(row)
            continue
        values = np.clip((row.summaries - mean) / scale, -20, 20) * supported
        normalized.append(
            replace(
                row,
                features=torch.cat((row.features, torch.from_numpy(values)), dim=1),
                summaries=None,
            )
        )
    return normalized


def _context_head(input_features: int, classes: int) -> nn.Sequential:
    return nn.Sequential(
        nn.Linear(input_features, 128), nn.ReLU(), nn.Dropout(0.3), nn.Linear(128, classes)
    )


def _fit_context(
    encoded: list[_EncodedTimeline],
    cutoff: int,
    width: int,
    epochs: int,
    batch_size: int,
    weight_power: float,
) -> tuple[nn.Sequential, Counter[str]]:
    earlier = []
    selections = []
    targets: list[str] = []
    for row in encoded:
        if row.timeline.evaluation_only:
            continue
        labels = training_labels(row.minutes.tolist(), row.timeline.references, cutoff)
        indices = np.array(
            [i for i, label in enumerate(labels) if label is not None], dtype=np.int64
        )
        if indices.size:
            earlier.append(row)
            selections.append(indices)
            targets.extend(label for label in labels if label is not None)
    support = Counter(targets)
    if len(support) < 2:
        raise ValueError("Training requires observed data for at least two labeled classes")
    account_indices = np.repeat(np.arange(len(earlier)), [len(indices) for indices in selections])
    minute_indices = np.concatenate(selections)
    input_features = earlier[0].features.shape[1] * width + width - 1
    classes = sorted(support)
    class_indices = {label: index for index, label in enumerate(classes)}
    expected = torch.tensor([class_indices[label] for label in targets])
    torch.manual_seed(0)
    head = _context_head(input_features, len(classes))
    weights = torch.tensor(
        [(len(targets) / (len(classes) * support[label])) ** weight_power for label in classes],
        dtype=torch.float32,
    )
    objective = nn.CrossEntropyLoss(weight=weights, reduction="none")
    optimizer = torch.optim.Adam(head.parameters(), lr=0.001)
    for epoch in range(epochs):
        losses = []
        order = torch.randperm(len(targets))
        for start in range(0, len(order), batch_size):
            selection = order[start : start + batch_size].numpy()
            accounts = account_indices[selection]
            inputs = torch.empty((len(selection), input_features))
            for account in np.unique(accounts):
                positions = np.flatnonzero(accounts == account)
                row = earlier[account]
                indices = minute_indices[selection[positions]]
                inputs[positions] = _context_inputs(
                    row.minutes, row.features, indices, width=width, cutoff=cutoff
                )
            optimizer.zero_grad()
            logits = head(inputs)
            loss = objective(logits, expected[selection]).mean()
            loss.backward()
            optimizer.step()
            losses.append(loss.item())
        print(
            f"Context epoch {epoch + 1}/{epochs} mean training loss {np.mean(losses):.4f}",
            flush=True,
        )
    return head.eval(), support


def _load_encoder(
    corpus: _Corpus,
    path: Path,
    device: torch.device,
) -> tuple[FusedActivityModel, list[str], dict[str, _Normalization], _EncoderProvenance]:
    checkpoint = torch.load(path, weights_only=True, map_location="cpu")
    if "encoder_provenance" in checkpoint:
        provenance = _EncoderProvenance(**checkpoint["encoder_provenance"])
    else:
        if "context_weights" in checkpoint:
            raise ValueError("Context checkpoint is missing its original encoder provenance")
        previous = json.loads(path.with_name("evaluation.json").read_text())
        if set(previous["training_minutes"]) != set(checkpoint["classes"]):
            raise ValueError("Legacy encoder and evaluation report classes differ")
        provenance = _EncoderProvenance(
            previous["cutoff_minute"],
            sorted(row["id"] for row in previous["timelines"] if not row["evaluation_only"]),
        )
    if provenance.cutoff_minute > corpus.cutoff:
        raise ValueError("Encoder training cutoff follows the requested training cutoff")
    previously_fit = set(provenance.accounts)
    if any(row.evaluation_only and row.identifier in previously_fit for row in corpus.timelines):
        raise ValueError("Encoder was fit with an evaluation-only account")
    if checkpoint["streams"] != {name: asdict(stream) for name, stream in corpus.streams.items()}:
        raise ValueError("Encoder checkpoint stream layout differs from the requested corpus")
    normalization = {
        name: _Normalization(**values) for name, values in checkpoint["normalization"].items()
    }
    classes: list[str] = checkpoint.get("encoder_classes", checkpoint["classes"])
    encoder = _model(corpus, len(classes), device)
    encoder.load_state_dict(checkpoint["weights"])
    return encoder, classes, normalization, provenance


def _context_events(
    minutes: list[int],
    probabilities: torch.Tensor,
    classes: list[str],
    workout_threshold: float | None,
) -> list[Event]:
    if not minutes:
        return []
    background = [i for i, name in enumerate(classes) if name in ("sleep", "quiet_awake")]
    workout = [i for i in range(len(classes)) if i not in background]
    if workout_threshold is None or not workout:
        scores, winners = probabilities.max(dim=1)
        return events_from_predictions(
            minutes, [classes[i] for i in winners.tolist()], scores.tolist()
        )

    pooled = probabilities[:, workout].sum(dim=1, keepdim=True).clamp(0, 1)
    scores, winners = torch.cat((probabilities[:, background], pooled), dim=1).max(dim=1)
    is_workout = winners == len(background)
    scores = scores.masked_fill(is_workout & (scores < workout_threshold), 0)
    kinds = [classes[i] for i in background] + ["workout"]
    events = events_from_predictions(minutes, [kinds[i] for i in winners.tolist()], scores.tolist())
    # Assign one type using all minute probabilities inside each detected workout.
    minute_keys = np.asarray(minutes)
    for index, event in enumerate(events):
        if event.kind == "workout":
            start, end = np.searchsorted(minute_keys, [event.start_minute, event.end_minute])
            winner = int(probabilities[start:end, workout].mean(dim=0).argmax())
            events[index] = replace(event, kind=classes[workout[winner]])
    return events


def _evaluate_context(
    corpus: _Corpus,
    encoded: list[_EncodedTimeline],
    head: nn.Sequential,
    classes: list[str],
    width: int,
    batch_size: int,
    workout_threshold: float | None,
) -> list[dict[str, object]]:
    results = []
    with torch.inference_mode():
        for row in encoded:
            indices = np.flatnonzero(row.minutes >= corpus.cutoff)
            probabilities = []
            for start in range(0, len(indices), batch_size):
                inputs = _context_inputs(
                    row.minutes,
                    row.features,
                    indices[start : start + batch_size],
                    width=width,
                    cutoff=corpus.cutoff,
                )
                probabilities.append(head(inputs).softmax(dim=1))
            minutes = row.minutes[indices].tolist()
            events = _context_events(
                minutes,
                torch.cat(probabilities) if probabilities else torch.empty((0, len(classes))),
                classes,
                workout_threshold,
            )
            results.append(
                _timeline_report(row.timeline, corpus.cutoff, minutes, events, row.coverage)
            )
    return results


def run_corpus(
    manifest_path: Path,
    output: Path,
    *,
    epochs: int = 10,
    batch_size: int = 32,
    accelerator: str = "cpu",
    encoder_checkpoint: Path | None = None,
    context_minutes: int = 1,
    class_weight_power: float = 1.0,
    workout_threshold: float | None = None,
    sensor_summaries: bool = False,
) -> None:
    """Train on every eligible earlier shard and evaluate later shards by timeline."""
    if epochs < 1 or batch_size < 1:
        raise ValueError("Epochs and batch size must be positive")
    if context_minutes < 1 or (context_minutes != 1 and encoder_checkpoint is None):
        raise ValueError(
            "Context minutes must be positive and multi-minute context needs an encoder"
        )
    if not 0 <= class_weight_power <= 1:
        raise ValueError("Class weight power must be between zero and one")
    if workout_threshold is not None and not 0.5 <= workout_threshold <= 1:
        raise ValueError("Workout threshold must be between 0.5 and one")
    if encoder_checkpoint is None and (
        class_weight_power != 1.0 or workout_threshold is not None or sensor_summaries
    ):
        raise ValueError("Context classifier options require an encoder checkpoint")
    if output.exists():
        raise FileExistsError(f"Output directory already exists: {output}")
    device = torch.device(accelerator)
    if (device.type == "mps" and not torch.backends.mps.is_available()) or (
        device.type == "cuda" and not torch.cuda.is_available()
    ):
        raise ValueError(f"PyTorch cannot use the requested device {device}")
    corpus = _read_corpus(manifest_path)
    extra: dict[str, object] = {}
    if encoder_checkpoint is None:
        provenance = _EncoderProvenance(
            corpus.cutoff,
            sorted(row.identifier for row in corpus.timelines if not row.evaluation_only),
        )
        training, support, normalization = _training_data(corpus, batch_size)
        model = _fit(corpus, training, support, normalization, device, epochs, batch_size)
        classes = sorted(support)
        results = _evaluate(corpus, model, classes, normalization, device, batch_size)
    else:
        model, encoder_classes, normalization, provenance = _load_encoder(
            corpus, encoder_checkpoint, device
        )
        encoded = _encode_corpus(corpus, model, normalization, device, batch_size, sensor_summaries)
        if sensor_summaries:
            encoded, summary_stats = _normalize_summaries(encoded, corpus.cutoff)
            extra["summary_normalization"] = asdict(summary_stats)
        head, support = _fit_context(
            encoded, corpus.cutoff, context_minutes, epochs, batch_size, class_weight_power
        )
        classes = sorted(support)
        results = _evaluate_context(
            corpus, encoded, head, classes, context_minutes, batch_size, workout_threshold
        )
        extra |= {
            "encoder_classes": encoder_classes,
            "context_minutes": context_minutes,
            "class_weight_power": class_weight_power,
            "workout_threshold": workout_threshold,
            "context_weights": head.cpu().state_dict(),
        }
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
                "encoder_provenance": asdict(provenance),
                **extra,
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
    parser.add_argument("--encoder-checkpoint", type=Path)
    parser.add_argument("--context-minutes", type=int, default=1)
    parser.add_argument("--class-weight-power", type=float, default=1.0)
    parser.add_argument("--workout-threshold", type=float)
    parser.add_argument("--sensor-summaries", action="store_true")
    args = parser.parse_args()
    run_corpus(
        args.manifest,
        args.output,
        epochs=args.epochs,
        batch_size=args.batch_size,
        accelerator=args.device,
        encoder_checkpoint=args.encoder_checkpoint,
        context_minutes=args.context_minutes,
        class_weight_power=args.class_weight_power,
        workout_threshold=args.workout_threshold,
        sensor_summaries=args.sensor_summaries,
    )


if __name__ == "__main__":
    main()
