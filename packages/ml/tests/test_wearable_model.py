from __future__ import annotations

import torch

from dofek_ml.wearable_model import DeviceBranch, FusedActivityModel, MetricBranch
from dofek_ml.wearable_windows import MINUTE_SECONDS


class TestMetricBranch:
    """Tests for MetricBranch nn.Module."""

    def test_output_shape(self) -> None:
        branch: MetricBranch = MetricBranch(in_channels=4)
        x: torch.Tensor = torch.randn(8, 4, MINUTE_SECONDS)
        out: torch.Tensor = branch(x)
        assert out.shape == (8, 64)

    def test_single_channel(self) -> None:
        branch: MetricBranch = MetricBranch(in_channels=1)
        x: torch.Tensor = torch.randn(2, 1, MINUTE_SECONDS)
        out: torch.Tensor = branch(x)
        assert out.shape == (2, 64)


class TestDeviceBranch:
    """Tests for DeviceBranch nn.Module."""

    def test_output_shape_50hz(self) -> None:
        branch: DeviceBranch = DeviceBranch(in_channels=6)
        grid_size: int = 50 * MINUTE_SECONDS  # 3000
        x: torch.Tensor = torch.randn(8, 6, grid_size)
        out: torch.Tensor = branch(x)
        assert out.shape == (8, 128)

    def test_output_shape_100hz(self) -> None:
        """DeviceBranch should handle 100 Hz input (6000 slots) via AdaptiveAvgPool."""
        branch: DeviceBranch = DeviceBranch(in_channels=6)
        grid_size: int = 100 * MINUTE_SECONDS  # 6000
        x: torch.Tensor = torch.randn(4, 6, grid_size)
        out: torch.Tensor = branch(x)
        assert out.shape == (4, 128)


class TestFusedActivityModel:
    """Tests for FusedActivityModel end-to-end forward pass."""

    def test_forward_pass_shape(self) -> None:
        model: FusedActivityModel = FusedActivityModel(
            metric_channels=4,
            device_channel_counts={"watch": 6, "power_meter": 3},
            num_classes=5,
        )
        batch_size: int = 4
        watch_grid: int = 50 * MINUTE_SECONDS
        pm_grid: int = 50 * MINUTE_SECONDS
        metric_input: torch.Tensor = torch.randn(batch_size, 4, MINUTE_SECONDS)
        device_inputs: dict[str, torch.Tensor] = {
            "watch": torch.randn(batch_size, 6, watch_grid),
            "power_meter": torch.randn(batch_size, 3, pm_grid),
        }
        logits: torch.Tensor = model(metric_input, device_inputs)
        assert logits.shape == (batch_size, 5)

    def test_single_device_type(self) -> None:
        model: FusedActivityModel = FusedActivityModel(
            metric_channels=2,
            device_channel_counts={"watch": 3},
            num_classes=3,
        )
        metric_input: torch.Tensor = torch.randn(2, 2, MINUTE_SECONDS)
        device_inputs: dict[str, torch.Tensor] = {
            "watch": torch.randn(2, 3, 50 * MINUTE_SECONDS),
        }
        logits: torch.Tensor = model(metric_input, device_inputs)
        assert logits.shape == (2, 3)

    def test_mixed_sample_rates(self) -> None:
        """Devices with different sample rates should produce valid logits."""
        model: FusedActivityModel = FusedActivityModel(
            metric_channels=2,
            device_channel_counts={"apple_watch": 6, "whoop": 6},
            num_classes=3,
        )
        batch_size: int = 4
        metric_input: torch.Tensor = torch.randn(batch_size, 2, MINUTE_SECONDS)
        device_inputs: dict[str, torch.Tensor] = {
            "apple_watch": torch.randn(batch_size, 6, 50 * MINUTE_SECONDS),
            "whoop": torch.randn(batch_size, 6, 100 * MINUTE_SECONDS),
        }
        logits: torch.Tensor = model(metric_input, device_inputs)
        assert logits.shape == (batch_size, 3)
