"""Build and evaluate half-open wearable episodes on UTC epoch minutes."""

from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections import defaultdict
from dataclasses import dataclass
from itertools import accumulate, groupby, pairwise
from numbers import Integral, Real
from statistics import fmean
from typing import TYPE_CHECKING, Literal, TypedDict

if TYPE_CHECKING:
    from collections.abc import Iterable, Sequence


_SLEEP_KINDS = {"sleep", "overnight", "overnight_sleep", "nap"}
_QUIET_AWAKE = "quiet_awake"
_MIN_SCORE = 0.5


def _minute(value: int) -> int:
    if isinstance(value, bool) or not isinstance(value, Integral):
        raise ValueError("Expected an integer UTC epoch minute")
    return int(value)


def _validate_kind(kind: str) -> None:
    if not isinstance(kind, str) or not kind.strip():
        raise ValueError("Expected a nonblank kind")


def _score(value: float) -> float:
    if isinstance(value, bool) or not isinstance(value, Real) or not 0.0 <= value <= 1.0:
        raise ValueError("Expected a finite score between 0 and 1")
    return float(value)


@dataclass(frozen=True)
class Reference:
    """A known state from the inclusive start minute to the exclusive end minute."""

    kind: str
    start_minute: int
    end_minute: int

    def __post_init__(self) -> None:
        _validate_interval(self)


@dataclass(frozen=True)
class Event:
    """A predicted half-open episode with mean minute confidence."""

    kind: str
    start_minute: int
    end_minute: int
    score: float

    def __post_init__(self) -> None:
        _validate_interval(self)
        object.__setattr__(self, "score", _score(self.score))


def _validate_interval(interval: Reference | Event) -> None:
    _validate_kind(interval.kind)
    start, end = _minute(interval.start_minute), _minute(interval.end_minute)
    if start >= end:
        raise ValueError("start_minute must precede end_minute")
    object.__setattr__(interval, "start_minute", start)
    object.__setattr__(interval, "end_minute", end)


def _model_kind(kind: str) -> str:
    return "sleep" if kind in _SLEEP_KINDS else kind


def _minute_bounds(sorted_minutes: Sequence[int], interval: Reference | Event) -> tuple[int, int]:
    start = bisect_left(sorted_minutes, interval.start_minute)
    return start, bisect_left(sorted_minutes, interval.end_minute, lo=start)


def _known_labels(
    sorted_minutes: Sequence[int], references: Iterable[Reference]
) -> dict[int, str | None]:
    labels: dict[int, str | None] = {}
    for reference in references:
        kind = _model_kind(reference.kind)
        start, end = _minute_bounds(sorted_minutes, reference)
        for minute in sorted_minutes[start:end]:
            if labels.setdefault(minute, kind) != kind:
                labels[minute] = None
    return labels


def training_labels(
    minutes: Sequence[int], references: Sequence[Reference], cutoff_minute: int
) -> list[str | None]:
    """Label input minutes in order using references ending by the holdout cutoff."""
    cutoff = _minute(cutoff_minute)
    timeline = [_minute(minute) for minute in minutes]
    eligible_minutes = sorted({minute for minute in timeline if minute < cutoff})
    eligible_references = (reference for reference in references if reference.end_minute <= cutoff)
    labels = _known_labels(eligible_minutes, eligible_references)
    return [labels.get(minute) for minute in timeline]


def events_from_predictions(
    minutes: Sequence[int], labels: Sequence[str], scores: Sequence[float]
) -> list[Event]:
    """Group consecutive confident predictions of the same event class."""
    if not len(minutes) == len(labels) == len(scores):
        raise ValueError("Minutes, labels, and scores must have the same length")
    timeline = [_minute(minute) for minute in minutes]
    if any(current <= previous for previous, current in pairwise(timeline)):
        raise ValueError("Prediction minutes must be ascending and unique")

    def run_key(row: tuple[int, tuple[int, str, float]]) -> tuple[int, str | None]:
        index, (minute, kind, score) = row
        _validate_kind(kind)
        eligible = _score(score) >= _MIN_SCORE and kind != _QUIET_AWAKE
        # A missing minute changes the offset from the row index.
        return minute - index, kind if eligible else None

    events = []
    predictions = enumerate(zip(timeline, labels, scores, strict=True))
    for (_, kind), run in groupby(predictions, key=run_key):
        if kind is None:
            continue
        rows = list(run)
        minimum_duration = 8 if kind == "sleep" else 2
        if len(rows) >= minimum_duration:
            _, (start, _, _) = rows[0]
            score = fmean(score for _, (_, _, score) in rows)
            events.append(Event(kind, start, start + len(rows), score))
    return events


class BoundaryError(TypedDict):
    start_minutes: int
    end_minutes: int


class ReferenceMetrics(TypedDict):
    references: int
    covered: int
    matched: int
    missed: int
    recall: float | None
    boundary_errors: list[BoundaryError]


class SleepMetrics(TypedDict):
    overnight: ReferenceMetrics
    short_naps: ReferenceMetrics
    long_naps: ReferenceMetrics
    naps_under_10: ReferenceMetrics


class UnmatchedEvents(TypedDict):
    quiet_awake: int
    other_known_type: int
    timing_mismatch: int
    unknown_or_incomplete: int


class EvaluationReport(TypedDict):
    sleep: SleepMetrics
    workouts: dict[str, ReferenceMetrics]
    unmatched: UnmatchedEvents


def _empty_metrics() -> ReferenceMetrics:
    return {
        "references": 0,
        "covered": 0,
        "matched": 0,
        "missed": 0,
        "recall": None,
        "boundary_errors": [],
    }


def _reference_metrics(report: EvaluationReport, reference: Reference) -> ReferenceMetrics:
    if reference.kind == "nap":
        duration = reference.end_minute - reference.start_minute
        if duration < 10:
            return report["sleep"]["naps_under_10"]
        if duration <= 20:
            return report["sleep"]["short_naps"]
        return report["sleep"]["long_naps"]
    if _model_kind(reference.kind) == "sleep":
        return report["sleep"]["overnight"]
    if reference.kind not in report["workouts"]:
        report["workouts"][reference.kind] = _empty_metrics()
    return report["workouts"][reference.kind]


def _match_events(events: Sequence[Event], references: Sequence[Reference]) -> dict[int, int]:
    """Maximize the number of eligible pairs, then their total IoU."""
    if not events or not references:
        return {}

    from scipy.sparse import csr_matrix
    from scipy.sparse.csgraph import min_weight_full_bipartite_matching

    events_by_kind: defaultdict[str, list[tuple[int, Event]]] = defaultdict(list)
    references_by_kind: defaultdict[str, list[tuple[int, Reference]]] = defaultdict(list)
    for index, event in enumerate(events):
        events_by_kind[_model_kind(event.kind)].append((index, event))
    for index, reference in enumerate(references):
        references_by_kind[_model_kind(reference.kind)].append((index, reference))

    matches: dict[int, int] = {}
    for kind in references_by_kind.keys() & events_by_kind.keys():
        candidates = events_by_kind[kind]
        covered = references_by_kind[kind]
        event_starts = [event.start_minute for _, event in candidates]
        max_ends = list(accumulate((event.end_minute for _, event in candidates), max))
        reference_count, event_count = len(covered), len(candidates)
        edge_rows = list(range(reference_count))
        edge_columns = list(range(event_count, event_count + reference_count))
        # Give each reference a private dummy. Its cost exceeds the real-edge
        # base cost plus every possible total IoU saving.
        dummy_cost = 3.0 + min(reference_count, event_count)
        costs = [dummy_cost] * reference_count
        for row, (_, reference) in enumerate(covered):
            first = bisect_right(max_ends, reference.start_minute)
            last = bisect_left(event_starts, reference.end_minute, lo=first)
            for column in range(first, last):
                _, event = candidates[column]
                overlap = min(event.end_minute, reference.end_minute) - max(
                    event.start_minute, reference.start_minute
                )
                union = max(event.end_minute, reference.end_minute) - min(
                    event.start_minute, reference.start_minute
                )
                if 2 * overlap >= union:
                    edge_rows.append(row)
                    edge_columns.append(column)
                    costs.append(2.0 - overlap / union)

        graph = csr_matrix(
            (costs, (edge_rows, edge_columns)),
            shape=(reference_count, event_count + reference_count),
        )
        rows, columns = min_weight_full_bipartite_matching(graph)
        for row, column in zip(rows, columns, strict=True):
            if column < event_count:
                matches[covered[row][0]] = candidates[column][0]
    return matches


def _unmatched_reason(
    event: Event, observed: Sequence[int], known_labels: dict[int, str | None]
) -> Literal["quiet_awake", "other_known_type", "timing_mismatch", "unknown_or_incomplete"]:
    start, end = _minute_bounds(observed, event)
    if end - start == event.end_minute - event.start_minute:
        kinds = {known_labels.get(minute) for minute in observed[start:end]}
        if kinds == {_QUIET_AWAKE}:
            return "quiet_awake"
        if kinds == {_model_kind(event.kind)}:
            return "timing_mismatch"
        if len(kinds) == 1 and None not in kinds:
            return "other_known_type"
    return "unknown_or_incomplete"


def evaluate_events(
    events: Sequence[Event], references: Sequence[Reference], observed_minutes: Iterable[int]
) -> EvaluationReport:
    """Score covered references and attribute unmatched calls using known observed states.

    At least 80% of a reference's minutes must be observed and unambiguously
    support its model class. Matching compares full intervals and requires IoU
    of at least 0.5. Boundary errors are signed prediction minus reference
    offsets, in chronological reference order.
    """
    observed = sorted({_minute(minute) for minute in observed_minutes})
    events = sorted(events, key=lambda event: (event.start_minute, event.end_minute))
    known_labels = _known_labels(observed, references)
    report: EvaluationReport = {
        "sleep": {
            "overnight": _empty_metrics(),
            "short_naps": _empty_metrics(),
            "long_naps": _empty_metrics(),
            "naps_under_10": _empty_metrics(),
        },
        "workouts": {},
        "unmatched": {
            "quiet_awake": 0,
            "other_known_type": 0,
            "timing_mismatch": 0,
            "unknown_or_incomplete": 0,
        },
    }
    covered: list[tuple[Reference, ReferenceMetrics]] = []
    for reference in sorted(references, key=lambda item: (item.start_minute, item.end_minute)):
        if reference.kind == _QUIET_AWAKE:
            continue
        metrics = _reference_metrics(report, reference)
        metrics["references"] += 1
        start, end = _minute_bounds(observed, reference)
        kind = _model_kind(reference.kind)
        support = sum(known_labels[minute] == kind for minute in observed[start:end])
        if 5 * support >= 4 * (reference.end_minute - reference.start_minute):
            metrics["covered"] += 1
            covered.append((reference, metrics))

    matches = _match_events(events, [reference for reference, _ in covered])
    for index, (reference, metrics) in enumerate(covered):
        if index in matches:
            event = events[matches[index]]
            metrics["matched"] += 1
            metrics["boundary_errors"].append(
                {
                    "start_minutes": event.start_minute - reference.start_minute,
                    "end_minutes": event.end_minute - reference.end_minute,
                }
            )
        else:
            metrics["missed"] += 1
        metrics["recall"] = metrics["matched"] / metrics["covered"]

    matched_events = set(matches.values())
    for index, event in enumerate(events):
        if index not in matched_events:
            report["unmatched"][_unmatched_reason(event, observed, known_labels)] += 1
    return report
