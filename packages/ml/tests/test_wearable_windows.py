from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from dofek_ml.wearable_windows import SensorStream, read_window_shard

if TYPE_CHECKING:
    from pathlib import Path


def write_samples(
    path: Path, frame: pd.DataFrame, *, account: str = "owner", stream: str = "metric"
) -> None:
    table = pa.Table.from_pandas(frame)
    pq.write_table(
        table.replace_schema_metadata(
            {
                **(table.schema.metadata or {}),
                b"dofek_account": account.encode(),
                b"dofek_stream": stream.encode(),
            }
        ),
        path,
    )


def test_aligns_streams_and_preserves_order_and_missing_samples(tmp_path: Path) -> None:
    metric, motion = tmp_path / "metric.parquet", tmp_path / "motion.parquet"
    write_samples(
        metric,
        pd.DataFrame(
            {"recorded_at_ms": [0, 1000, 180_000], "sensor_temperature": [0.0, 33.0, 34.0]},
            index=[0, 0, 1],
        ),
    )
    write_samples(
        motion,
        pd.DataFrame(
            {
                "recorded_at_ms": [60_010, 60_020, 60_530],
                "sensor_acceleration_x": [2.0, 4.0, 8.0],
            }
        ),
        stream="whoop",
    )
    streams = {
        "metric": SensorStream(1, ("sensor_temperature", "sensor_heart_rate")),
        "whoop": SensorStream(2, ("sensor_acceleration_x",)),
    }

    batch = read_window_shard(streams, {"metric": metric, "whoop": motion}, account="owner")

    assert batch.minutes.tolist() == [0, 1, 3]
    assert batch.inputs["metric"].shape == (3, 2, 60)
    assert batch.inputs["whoop"].shape == (3, 1, 120)
    assert batch.inputs["metric"][0, 0, :2].tolist() == [0.0, 33.0]
    assert np.isnan(batch.inputs["metric"][0, 0, 2])
    assert np.isnan(batch.inputs["metric"][:, 1, :]).all()
    assert batch.inputs["whoop"][1, 0, :2].tolist() == [3.0, 8.0]
    assert np.isnan(batch.inputs["whoop"][0]).all()


def test_places_derived_values_when_they_become_available(tmp_path: Path) -> None:
    path = tmp_path / "derived.parquet"
    write_samples(
        path,
        pd.DataFrame(
            {
                "recorded_at_ms": [59_000, 61_000],
                "available_at_ms": [60_000, 61_000],
                "sensor_hrv": [4.0, 6.0],
            }
        ),
    )
    streams = {"metric": SensorStream(1, ("sensor_hrv",))}

    batch = read_window_shard(streams, {"metric": path}, account="owner")

    assert batch.minutes.tolist() == [1]
    assert batch.inputs["metric"][0, 0, :2].tolist() == [4.0, 6.0]


@pytest.mark.parametrize(("account", "stream"), [("other", "metric"), ("owner", "other")])
def test_rejects_mismatched_account_or_stream(
    tmp_path: Path,
    account: str,
    stream: str,
) -> None:
    path = tmp_path / "wrong.parquet"
    write_samples(
        path,
        pd.DataFrame(
            {
                "recorded_at_ms": [0],
                "sensor_hrv": [4.0],
            }
        ),
        account=account,
        stream=stream,
    )
    with pytest.raises(ValueError, match="account or stream"):
        read_window_shard(
            {"metric": SensorStream(1, ("sensor_hrv",))}, {"metric": path}, account="owner"
        )
