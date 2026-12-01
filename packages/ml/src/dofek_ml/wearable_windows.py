"""Align reconciled wearable samples into UTC minute sequences for the fused CNN."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
import pandas as pd
from pandas.api.types import is_integer_dtype, is_numeric_dtype

from dofek_ml.parquet_io import read_schema

if TYPE_CHECKING:
    from collections.abc import Mapping
    from pathlib import Path

    from numpy.typing import NDArray

_TIMESTAMP_COLUMN = "recorded_at_ms"
_AVAILABLE_COLUMN = "available_at_ms"
MINUTE_SECONDS = 60


@dataclass(frozen=True)
class SensorStream:
    """The sample grid and feature order for one physiological or device stream."""

    rate_hz: int
    channels: tuple[str, ...]

    def __post_init__(self) -> None:
        if not 1 <= self.rate_hz <= 1000:
            raise ValueError("Sample rate must be between 1 and 1000 Hz")
        if not self.channels or len(set(self.channels)) != len(self.channels):
            raise ValueError("A stream requires unique sensor channels")
        if any(not channel.startswith("sensor_") for channel in self.channels):
            raise ValueError("Expected sensor_ channel names")

    @property
    def steps(self) -> int:
        return self.rate_hz * MINUTE_SECONDS


@dataclass(frozen=True)
class WindowShard:
    """Sparse minute keys and a dense, NaN-preserving tensor for each stream."""

    minutes: NDArray[np.int64]
    inputs: dict[str, NDArray[np.float32]]


def _read_slots(path: Path, stream: SensorStream, account: str, stream_name: str) -> pd.DataFrame:
    schema = read_schema(path)
    metadata = schema.metadata or {}
    if (
        metadata.get(b"dofek_account") != account.encode()
        or metadata.get(b"dofek_stream") != stream_name.encode()
    ):
        raise ValueError(f"Parquet account or stream does not match the manifest in {path.name}")
    present = set(schema.names)
    names = [channel for channel in stream.channels if channel in present]
    clocks = [_TIMESTAMP_COLUMN]
    if _AVAILABLE_COLUMN in present:
        clocks.append(_AVAILABLE_COLUMN)
    samples = pd.read_parquet(path, columns=[*clocks, *names]).reset_index(drop=True)
    recorded = samples.pop(_TIMESTAMP_COLUMN)
    if not is_integer_dtype(recorded) or recorded.isna().any() or (recorded < 0).any():
        raise ValueError(f"Expected nonnegative integer UTC milliseconds in {path.name}")
    if recorded.duplicated().any():
        raise ValueError(f"Resolve duplicate timestamps before preparing {path.name}")
    available = samples.pop(_AVAILABLE_COLUMN) if _AVAILABLE_COLUMN in present else recorded
    if not is_integer_dtype(available) or available.isna().any() or (available < recorded).any():
        raise ValueError(
            f"Availability must be integer UTC milliseconds at or after recording in {path.name}"
        )
    if any(not is_numeric_dtype(samples[channel]) for channel in names):
        raise ValueError(f"Sensor samples must be numeric in {path.name}")
    values = samples.reindex(columns=stream.channels).astype(np.float32)
    values = values.where(np.isfinite(values)).dropna(how="all")
    timestamps = available.loc[values.index].to_numpy(dtype=np.int64)
    seconds, milliseconds = np.divmod(timestamps, 1000)
    slots = pd.Index(seconds * stream.rate_hz + milliseconds * stream.rate_hz // 1000)
    slots = pd.Series(slots, index=values.index)
    return values.groupby(slots).mean() if slots.duplicated().any() else values.set_axis(slots)


def read_window_shard(
    streams: Mapping[str, SensorStream], paths: Mapping[str, Path], *, account: str
) -> WindowShard:
    """Read one bounded shard without stitching gaps or inventing observations."""
    if not paths or not paths.keys() <= streams.keys():
        raise ValueError("Each shard must supply at least one configured stream")
    slots = {name: _read_slots(path, streams[name], account, name) for name, path in paths.items()}
    minutes = np.unique(
        np.concatenate(
            [
                rows.index.to_numpy(dtype=np.int64) // streams[name].steps
                for name, rows in slots.items()
            ]
        )
    )
    inputs = {}
    for name, rows in slots.items():
        if rows.empty:
            continue
        stream = streams[name]
        grid = np.full((len(minutes), len(stream.channels), stream.steps), np.nan, dtype=np.float32)
        slot_numbers = rows.index.to_numpy(dtype=np.int64)
        minute_indices = np.searchsorted(minutes, slot_numbers // stream.steps)
        grid[minute_indices, :, slot_numbers % stream.steps] = rows.to_numpy(dtype=np.float32)
        inputs[name] = grid
    return WindowShard(minutes, inputs)
