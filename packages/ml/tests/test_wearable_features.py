from __future__ import annotations

import numpy as np

from dofek_ml.wearable_features import minute_summaries
from dofek_ml.wearable_windows import SensorStream, WindowShard


def test_summaries_preserve_missingness_and_use_only_observed_values() -> None:
    values = np.full((1, 1, 60), np.nan, dtype=np.float32)
    values[0, 0, :2] = [2, 4]
    shard = WindowShard(np.array([1]), {"metric": values})
    streams = {
        "metric": SensorStream(1, ("sensor_heart_rate",)),
        "missing": SensorStream(1, ("sensor_temp",)),
    }
    result = minute_summaries(shard, np.array([0]), streams)
    np.testing.assert_allclose(result, [[3, 1, 2 / 60, 0, 0, 0]])


def test_rhythm_uses_acceleration_magnitude_and_requires_enough_complete_slots() -> None:
    stream = SensorStream(
        50,
        (
            "sensor_acceleration_z",
            "sensor_acceleration_y",
            "sensor_acceleration_x",
            "sensor_gyroscope_x",
        ),
    )
    waveform = np.zeros((2, 4, stream.steps), dtype=np.float32)
    waveform[:, 2] = 1 + np.sin(2 * np.pi * 2 * np.arange(stream.steps) / stream.rate_hz)
    waveform[1, 0, : stream.steps // 2] = np.nan
    shard = WindowShard(np.array([1, 2]), {"wrist": waveform})

    result = minute_summaries(shard, np.array([0, 1]), {"wrist": stream})

    np.testing.assert_allclose(result[:, -3], [2, 0], atol=0.01)
    assert result[0, -2] > 0.5
    assert result[0, -1] > 0
    np.testing.assert_array_equal(result[1, -3:], 0)
