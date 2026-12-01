import json
from dataclasses import FrozenInstanceError
from unittest.mock import patch

import pytest
from scipy.sparse import csgraph, issparse

from dofek_ml import event_detection
from dofek_ml.event_detection import Event, Reference


def test_intervals_are_immutable() -> None:
    reference = Reference("nap", -10, 0)
    event = Event("sleep", -8, 0, 0.5)
    for interval, attribute, value in [(reference, "start_minute", -9), (event, "score", 0.9)]:
        with pytest.raises(FrozenInstanceError):
            setattr(interval, attribute, value)


@pytest.mark.parametrize(
    ("kind", "start", "end"),
    [(" ", 0, 10), ("nap", 10, 10), ("nap", 10, 9), ("nap", True, 10), ("nap", 0, 10.5)],
)
def test_invalid_intervals_raise(kind: str, start: int, end: int) -> None:
    with pytest.raises(ValueError, match="kind|minute"):
        Reference(kind, start, end)
    with pytest.raises(ValueError, match="kind|minute"):
        Event(kind, start, end, 0.5)


@pytest.mark.parametrize("score", [-0.01, 1.01, float("nan"), float("inf")])
def test_invalid_event_scores_raise(score: float) -> None:
    with pytest.raises(ValueError, match="score"):
        Event("sleep", 0, 8, score)


def test_training_labels_exclude_holdout_and_conflicts() -> None:
    references = [
        Reference("overnight", 1, 5),
        Reference("nap", 3, 6),
        Reference("walking", 4, 7),
        Reference("overnight_sleep", 4, 5),
        Reference("quiet_awake", 7, 9),
        Reference("cycling", 9, 11),  # The exclusive end may equal the cutoff.
        Reference("strength", 8, 12),  # Exclude the entire crossing reference.
        Reference("climbing", 11, 13),
    ]
    expected = [
        None,
        "sleep",
        "sleep",
        "sleep",
        None,
        None,
        "walking",
        "quiet_awake",
        "quiet_awake",
        "cycling",
        "cycling",
        None,
        None,
        None,
    ]
    assert event_detection.training_labels(range(14), references, 11) == expected
    assert event_detection.training_labels(range(14), list(reversed(references)), 11) == expected
    assert event_detection.training_labels([10, 1, 10, 0], references, 11) == [
        "cycling",
        "sleep",
        "cycling",
        None,
    ]


def test_predictions_require_contiguity_duration_and_confidence() -> None:
    segments = [
        (0, 7, "sleep", 0.5),
        (7, 8, "quiet_awake", 1.0),
        (8, 16, "sleep", 0.5),
        (16, 17, "quiet_awake", 1.0),
        (17, 24, "sleep", 1.0),
        (25, 32, "sleep", 1.0),  # Missing minute 24 splits the sleep fragments.
        (32, 33, "cycling", 1.0),
        (33, 34, "walking", 0.5),
        (34, 35, "walking", 1.0),
        (35, 36, "walking", 0.49),
        (36, 38, "walking", 1.0),
        (38, 45, "strength", 1.0),
    ]
    minutes, labels, scores = zip(
        *(
            (minute, label, score)
            for start, end, label, score in segments
            for minute in range(start, end)
        ),
        strict=True,
    )
    assert event_detection.events_from_predictions(minutes, labels, scores) == [
        Event("sleep", 8, 16, 0.5),
        Event("walking", 33, 35, 0.75),
        Event("walking", 36, 38, 1.0),
        Event("strength", 38, 45, 1.0),
    ]


@pytest.mark.parametrize("minutes", [[1, 1], [2, 1], [1, 2.5], [True, 2]])
def test_predictions_reject_invalid_minute_sequences(minutes: list[int]) -> None:
    with pytest.raises(ValueError, match="minute"):
        event_detection.events_from_predictions(minutes, ["sleep", "sleep"], [0.5, 0.5])


def test_predictions_reject_misaligned_inputs() -> None:
    with pytest.raises(ValueError, match="length"):
        event_detection.events_from_predictions([1, 2], ["cycling"], [0.5, 0.5])


def test_predictions_reject_nonfinite_scores() -> None:
    with pytest.raises(ValueError, match="score"):
        event_detection.events_from_predictions([1], ["quiet_awake"], [float("nan")])


def test_empty_inputs() -> None:
    assert event_detection.training_labels([], [], 10) == []
    assert event_detection.events_from_predictions([], [], []) == []
    report = event_detection.evaluate_events([], [], [])
    assert report["sleep"]["short_naps"]["recall"] is None
    assert report["workouts"] == {}
    assert report["unmatched"] == {
        "quiet_awake": 0,
        "other_known_type": 0,
        "timing_mismatch": 0,
        "unknown_or_incomplete": 0,
    }


def test_evaluation_counts_coverage_recall_and_signed_boundaries() -> None:
    references = [
        Reference("nap", 0, 10),
        Reference("nap", 20, 40),
        Reference("nap", 50, 70),
        Reference("nap", 80, 101),
        Reference("nap", 110, 119),
        Reference("overnight", 150, 350),
        Reference("walking", 360, 370),
        Reference("cycling", 380, 390),
        Reference("climbing", 392, 402),
    ]
    events = [
        *event_detection.events_from_predictions(range(1, 9), ["sleep"] * 8, [0.5] * 8),
        Event("sleep", 20, 30, 0.7),  # IoU exactly 0.5 against a 20-minute nap.
        Event("sleep", 50, 59, 0.7),  # IoU 0.45.
        Event("sleep", 78, 102, 0.7),
        Event("sleep", 151, 350, 0.7),
        Event("walking", 360, 365, 0.7),
        Event("climbing", 392, 402, 0.7),
    ]
    observed = [*range(0, 368), *range(381, 388), *range(392, 399)]
    # Duplicate and adjacent observations cannot lift seven minutes to 80%.
    report = event_detection.evaluate_events(events, references, [*observed, 381, 390])
    assert json.loads(json.dumps(report, allow_nan=False)) == report
    assert report["sleep"]["short_naps"] == {
        "references": 3,
        "covered": 3,
        "matched": 2,
        "missed": 1,
        "recall": 2 / 3,
        "boundary_errors": [
            {"start_minutes": 1, "end_minutes": -1},
            {"start_minutes": 0, "end_minutes": -10},
        ],
    }
    assert report["sleep"]["long_naps"]["boundary_errors"] == [
        {"start_minutes": -2, "end_minutes": 1}
    ]
    assert report["sleep"]["naps_under_10"]["recall"] == 0.0
    assert report["sleep"]["overnight"]["boundary_errors"] == [
        {"start_minutes": 1, "end_minutes": 0}
    ]
    assert report["workouts"]["walking"] == {
        "references": 1,
        "covered": 1,
        "matched": 1,
        "missed": 0,
        "recall": 1.0,
        "boundary_errors": [{"start_minutes": 0, "end_minutes": -5}],
    }
    for kind in ("cycling", "climbing"):
        assert report["workouts"][kind] == {
            "references": 1,
            "covered": 0,
            "matched": 0,
            "missed": 0,
            "recall": None,
            "boundary_errors": [],
        }
    assert report["unmatched"] == {
        "quiet_awake": 0,
        "other_known_type": 0,
        "timing_mismatch": 1,
        "unknown_or_incomplete": 1,
    }


@pytest.mark.parametrize("conflicting_kind", ["quiet_awake", "walking"])
@pytest.mark.parametrize(
    ("conflict_minutes", "observation_end", "covered"),
    [(2, 10, 1), (3, 10, 0), (2, 9, 0)],
)
def test_coverage_requires_observed_unambiguous_minutes(
    conflicting_kind: str, conflict_minutes: int, observation_end: int, covered: int
) -> None:
    references = [Reference("nap", 0, 10), Reference(conflicting_kind, 0, conflict_minutes)]
    events = [Event("sleep", 0, 10, 0.7)]
    report = event_detection.evaluate_events(events, references, range(observation_end))
    metrics = report["sleep"]["short_naps"]
    assert metrics["covered"] == metrics["matched"] == covered
    assert metrics["recall"] == (1.0 if covered else None)
    assert report["unmatched"]["unknown_or_incomplete"] == 1 - covered


@pytest.mark.parametrize("nap_first", [False, True])
def test_overnight_and_nap_compete_by_overlap(nap_first: bool) -> None:
    references = [Reference("overnight", 0, 16), Reference("nap", 4, 14)]
    if nap_first:
        references.reverse()
    report = event_detection.evaluate_events([Event("sleep", 5, 13, 0.7)], references, range(16))
    assert report["sleep"]["short_naps"]["matched"] == 1
    assert report["sleep"]["overnight"]["matched"] == 0


def test_sparse_matching_counts_the_most_eligible_pairs() -> None:
    references = [Reference("nap", 0, 12), Reference("overnight", 5, 17), Reference("nap", 25, 35)]
    events = [Event("sleep", 1, 13, 0.7), Event("sleep", -2, 8, 0.7)]
    with patch.object(
        csgraph,
        "min_weight_full_bipartite_matching",
        wraps=csgraph.min_weight_full_bipartite_matching,
    ) as solve:
        report = event_detection.evaluate_events(events, references, range(-2, 35))
    assert report["sleep"]["short_naps"]["boundary_errors"] == [
        {"start_minutes": -2, "end_minutes": -4}
    ]
    assert report["sleep"]["short_naps"]["missed"] == 1
    assert report["sleep"]["overnight"]["boundary_errors"] == [
        {"start_minutes": -4, "end_minutes": -4}
    ]
    assert solve.call_args is not None
    graph = solve.call_args.args[0]
    assert issparse(graph)
    assert graph.shape == (3, 5)
    assert graph.nnz == 6  # Three eligible pairs and one dummy per covered reference.


def test_matching_maximizes_total_overlap_for_equal_pair_counts() -> None:
    references = [Reference("overnight", 0, 20), Reference("nap", 5, 25)]
    events = [Event("sleep", 1, 21, 0.7), Event("sleep", 0, 18, 0.7)]
    report = event_detection.evaluate_events(events, references, range(25))
    assert report["sleep"]["overnight"]["boundary_errors"] == [
        {"start_minutes": 0, "end_minutes": -2}
    ]
    assert report["sleep"]["short_naps"]["boundary_errors"] == [
        {"start_minutes": -4, "end_minutes": -4}
    ]


def test_reference_can_only_match_once() -> None:
    events = [Event("cycling", 0, 5, 0.7), Event("cycling", 5, 10, 0.7)]
    report = event_detection.evaluate_events(events, [Reference("cycling", 0, 10)], range(10))
    assert report["workouts"]["cycling"]["matched"] == 1
    assert report["unmatched"]["timing_mismatch"] == 1


def test_unmatched_calls_require_observed_unambiguous_evidence() -> None:
    references = [
        Reference("quiet_awake", 0, 10),
        Reference("quiet_awake", 10, 20),
        Reference("walking", 20, 30),
        Reference("quiet_awake", 30, 40),
        Reference("walking", 34, 36),
        Reference("quiet_awake", 50, 55),
        Reference("quiet_awake", 55, 60),
        Reference("nap", 70, 90),
    ]
    events = [
        Event("sleep", 0, 8, 0.7),  # Fully observed, quiet awake.
        Event("sleep", 10, 18, 0.7),  # Observation gap.
        Event("sleep", 20, 28, 0.7),  # A different known type.
        Event("sleep", 30, 38, 0.7),  # Conflicting labels.
        Event("sleep", 40, 48, 0.7),  # Unlabeled time.
        Event("sleep", 51, 59, 0.7),  # Adjacent quiet references cover a single call.
        Event("sleep", 57, 65, 0.7),  # Partial quiet overlap.
        Event("sleep", 70, 78, 0.7),  # Same known class, below the IoU threshold.
        Event("sleep", 82, 90, 0.7),  # Same label, incomplete observations.
    ]
    observed = [*range(14), *range(15, 65), *range(70, 85), *range(86, 90)]
    report = event_detection.evaluate_events(events, references, observed)
    assert report["workouts"]["walking"]["matched"] == 0
    assert report["unmatched"] == {
        "quiet_awake": 2,
        "other_known_type": 1,
        "timing_mismatch": 1,
        "unknown_or_incomplete": 5,
    }
