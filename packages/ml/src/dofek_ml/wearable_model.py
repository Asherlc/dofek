"""Fused convolutional model for physiological and motion streams."""

from __future__ import annotations

import torch
from torch import nn


class MetricBranch(nn.Module):
    """CNN branch for 1 Hz metric data (heart_rate, power, speed, etc.).

    Processes 60-sample windows with progressively deeper convolutions.
    The small input size (60 time steps) means we use small kernels and
    moderate pooling to avoid collapsing the temporal dimension too fast.

    Architecture:
        Conv1d(in, 32, k=5) -> ReLU -> MaxPool(2)   -- 60 -> 30
        Conv1d(32, 64, k=3) -> ReLU -> MaxPool(2)    -- 30 -> 15
        Conv1d(64, 64, k=3) -> ReLU -> AdaptivePool(1) -- 15 -> 1
        Output: 64-dim feature vector per sample
    """

    def __init__(self, in_channels: int):
        super().__init__()
        self.conv_layers = nn.Sequential(
            nn.Conv1d(in_channels, 32, kernel_size=5, padding=2),
            nn.ReLU(),
            nn.MaxPool1d(2),
            nn.Conv1d(32, 64, kernel_size=3, padding=1),
            nn.ReLU(),
            nn.MaxPool1d(2),
            nn.Conv1d(64, 64, kernel_size=3, padding=1),
            nn.ReLU(),
            # Adaptive pooling collapses whatever temporal size remains to 1
            nn.AdaptiveAvgPool1d(1),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        """
        Args:
            x: (batch, channels, 60) -- 1 Hz metric grid

        Returns:
            (batch, 64) -- learned feature vector
        """
        x = self.conv_layers(x)
        return x.squeeze(-1)  # Remove the length-1 temporal dim


class DeviceBranch(nn.Module):
    """CNN branch for 50 Hz device data (accelerometer, gyroscope, etc.).

    Processes 3000-sample windows. The larger input allows deeper convolutions
    and more aggressive pooling to capture both fine-grained motion patterns
    and longer temporal structure.

    Architecture:
        Conv1d(in, 32, k=7) -> ReLU -> MaxPool(4)    -- 3000 -> 750
        Conv1d(32, 64, k=5) -> ReLU -> MaxPool(4)     -- 750 -> 187
        Conv1d(64, 128, k=3) -> ReLU -> MaxPool(4)    -- 187 -> 46
        Conv1d(128, 128, k=3) -> ReLU -> AdaptivePool(1) -- 46 -> 1
        Output: 128-dim feature vector per sample
    """

    def __init__(self, in_channels: int):
        super().__init__()
        self.conv_layers = nn.Sequential(
            # First layer uses wider kernel to capture broader motion patterns
            nn.Conv1d(in_channels, 32, kernel_size=7, padding=3),
            nn.ReLU(),
            nn.MaxPool1d(4),
            nn.Conv1d(32, 64, kernel_size=5, padding=2),
            nn.ReLU(),
            nn.MaxPool1d(4),
            nn.Conv1d(64, 128, kernel_size=3, padding=1),
            nn.ReLU(),
            nn.MaxPool1d(4),
            nn.Conv1d(128, 128, kernel_size=3, padding=1),
            nn.ReLU(),
            nn.AdaptiveAvgPool1d(1),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        """
        Args:
            x: (batch, channels, 3000) -- 50 Hz device grid

        Returns:
            (batch, 128) -- learned feature vector
        """
        x = self.conv_layers(x)
        return x.squeeze(-1)


class FusedActivityModel(nn.Module):
    """Fused multi-device CNN for activity classification.

    Separate branches process the streams on their configured sample grids.
    The classifier combines their learned features into one set of logits.

    Structure:
        metric_branch  (1 Hz, 60 slots)  -> 64-dim features
        device branches (native Hz, variable slots each) -> 128-dim features each
        Classifier: concat all features -> FC -> ReLU -> Dropout -> FC -> classes

    Each device branch uses AdaptiveAvgPool1d(1) so it accepts any input length,
    allowing different devices to stream at different sample rates (e.g., 50 Hz
    for Apple Watch, 100 Hz for WHOOP).

    The device branches are stored in an nn.ModuleDict keyed by device_type,
    so the model automatically adapts to however many device types are present
    in the training data.
    """

    def __init__(
        self,
        metric_channels: int,
        device_channel_counts: dict[str, int],
        num_classes: int,
    ):
        """
        Args:
            metric_channels:       Number of 1 Hz metric channels (e.g., 4 for
                                   heart_rate, power, cadence, speed).
            device_channel_counts: Dict mapping device_type -> number of sensor
                                   channels for that device.
            num_classes:           Number of activity classes to predict.
        """
        super().__init__()

        # Branch for 1 Hz metric data
        self.metric_branch: MetricBranch = MetricBranch(metric_channels)
        metric_out_features: int = 64  # Matches MetricBranch output dim

        # One branch per device type, each sized for that device's channel count
        self.device_branches: nn.ModuleDict = nn.ModuleDict()
        device_out_features: int = 0
        for device_type, num_ch in sorted(device_channel_counts.items()):
            self.device_branches[f"device_{device_type}"] = DeviceBranch(num_ch)
            device_out_features += 128  # Each DeviceBranch outputs 128-dim

        # Classifier head that fuses all branch outputs
        total_features: int = metric_out_features + device_out_features
        self.classifier: nn.Sequential = nn.Sequential(
            nn.Linear(total_features, 128),
            nn.ReLU(),
            nn.Dropout(0.3),
            nn.Linear(128, num_classes),
        )

        # Store device type ordering for consistent forward pass
        self.device_type_order: list[str] = sorted(device_channel_counts.keys())

        print(f"  Metric branch: {metric_channels} channels -> {metric_out_features} features")
        for dt in self.device_type_order:
            print(f"  Device branch '{dt}': {device_channel_counts[dt]} channels -> 128 features")
        print(f"  Classifier: {total_features} features -> {num_classes} classes")

    def forward(
        self,
        metric_input: torch.Tensor,
        device_inputs: dict[str, torch.Tensor],
    ) -> torch.Tensor:
        """
        Args:
            metric_input:  (batch, metric_channels, 60)
            device_inputs: Dict[device_type -> (batch, device_channels, 3000)]

        Returns:
            (batch, num_classes) -- raw logits (no softmax)
        """
        # Run each branch independently
        features: list[torch.Tensor] = [self.metric_branch(metric_input)]

        for device_type in self.device_type_order:
            branch: nn.Module = self.device_branches[f"device_{device_type}"]
            device_input: torch.Tensor = device_inputs[device_type]
            features.append(branch(device_input))

        # Concatenate all branch outputs along the feature dimension
        fused: torch.Tensor = torch.cat(features, dim=1)

        # Classify based on fused features
        result: torch.Tensor = self.classifier(fused)
        return result
