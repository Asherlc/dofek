"""Per-minute sensor summaries for the wearable CNN classifier."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np

if TYPE_CHECKING:
    from collections.abc import Mapping

    from numpy.typing import NDArray

    from dofek_ml.wearable_windows import SensorStream, WindowShard


_ACCELERATION_AXES = ("sensor_acceleration_x", "sensor_acceleration_y", "sensor_acceleration_z")


def _moments(values: NDArray[np.float32]) -> NDArray[np.float64]:
    finite = np.isfinite(values)
    count = finite.sum(axis=2)
    denominator = np.maximum(count, 1)
    observed = np.where(finite, values, 0).astype(np.float64)
    mean = observed.sum(axis=2) / denominator
    variance = np.square(observed).sum(axis=2) / denominator - np.square(mean)
    return np.concatenate((mean, np.sqrt(np.maximum(variance, 0)), count / values.shape[2]), axis=1)


def _rhythm(values: NDArray[np.float32], rate: int) -> NDArray[np.float64]:
    complete = np.isfinite(values).all(axis=1)
    magnitude = np.linalg.norm(np.where(complete[:, None], values, 0), axis=1)
    mean = magnitude.sum(axis=1) / np.maximum(complete.sum(axis=1), 1)
    centered = np.where(complete, magnitude - mean[:, None], 0)
    length = centered.shape[1]
    power = np.abs(np.fft.rfft(centered * np.hanning(length), axis=1)) ** 2
    frequencies = np.fft.rfftfreq(length, 1 / rate)
    band = (frequencies >= 0.8) & (frequencies <= 3.4)
    band_power = power[:, band]
    total = band_power.sum(axis=1)
    supported = (complete.mean(axis=1) >= 0.8) & (total > 1e-8)
    peak = frequencies[band][band_power.argmax(axis=1)]
    concentration = band_power.max(axis=1) / np.maximum(total, 1e-8)
    return np.stack((peak, concentration, np.log1p(total / length**2)), axis=1) * supported[:, None]


def minute_summaries(
    shard: WindowShard,
    indices: NDArray[np.int64],
    streams: Mapping[str, SensorStream],
) -> NDArray[np.float32]:
    """Compute channel statistics in stream-name order and wrist rhythm where available."""
    features = []
    for name, stream in sorted(streams.items()):
        readings = shard.inputs.get(name)
        values = readings[indices] if readings is not None else None
        features.append(
            _moments(values)
            if values is not None
            else np.zeros((len(indices), len(stream.channels) * 3))
        )
        if stream.rate_hz >= 8 and all(axis in stream.channels for axis in _ACCELERATION_AXES):
            axes = [stream.channels.index(axis) for axis in _ACCELERATION_AXES]
            features.append(
                _rhythm(values[:, axes], stream.rate_hz)
                if values is not None
                else np.zeros((len(indices), 3))
            )
    return np.concatenate(features, axis=1).astype(np.float32)
