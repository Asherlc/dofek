import type { Meta, StoryObj } from "@storybook/react-vite";
import type { HealthStatusMetric } from "dofek-server/mobile-dashboard-contracts";
import { HealthStatusBar } from "./HealthStatusBar";

function hrvMetric(overrides: Partial<HealthStatusMetric> = {}): HealthStatusMetric {
  return {
    metric: "hrv",
    label: "Heart Rate Variability (HRV)",
    value: 65,
    valueText: "65 ms",
    baseline: 60,
    baselineText: "60 ms",
    sampleDeviation: 8,
    deviation: 0.625,
    direction: "above",
    intent: "higher",
    statusToken: "moving_as_intended",
    statusColor: "positive",
    statusLabel: "Moving as intended",
    evaluationRule: "Above your baseline, where higher values support this metric",
    explanation: "Heart Rate Variability (HRV) is above your baseline.",
    provenance: null,
    comparison: null,
    baselineProgress: {
      requiredObservationDays: 3,
      observedObservationDays: 3,
      hasMeasurableVariation: true,
      blocker: null,
      requirement: "A current value plus at least 2 more recorded days with measurable variation.",
      summary: "Heart Rate Variability (HRV) baseline is ready.",
      action: "No action needed.",
    },
    ...overrides,
  };
}

const meta = {
  title: "Components/HealthStatusBar",
  component: HealthStatusBar,
  tags: ["autodocs"],
  args: {
    baselineRelative: [
      {
        metric: "hrv",
        label: "Heart Rate Variability (HRV)",
        value: 65,
        baseline: {
          windowDays: 30,
          mean: 60,
          standardDeviation: 8,
          zScore: 0.625,
          sampleCount: 27,
          coverage: 0.9,
        },
        comparison: {
          recentDays: 7,
          baselineDays: 28,
          recentMean: 64,
          baselineMean: 60,
          delta: 4,
          direction: "increasing",
        },
      },
    ],
    metrics: [hrvMetric()],
    units: { hrv: "ms" },
  },
} satisfies Meta<typeof HealthStatusBar>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Success: Story = {};

export const SourceDisclosure: Story = {
  args: {
    metrics: [
      hrvMetric({
        provenance: {
          latestDate: "2026-07-30",
          sourceProviders: ["whoop"],
          observedDays: 5,
          windowDays: 7,
        },
      }),
    ],
  },
};

export const Warning: Story = {
  args: {
    metrics: [
      hrvMetric({
        value: 48,
        valueText: "48 ms",
        deviation: -1.5,
        direction: "below",
        statusToken: "notable_deviation",
        statusColor: "warning",
        statusLabel: "Notably below baseline",
        evaluationRule:
          "Outside your usual range: 1 to less than 2 standard deviations from baseline",
        explanation: "Heart Rate Variability (HRV) is below your usual range.",
      }),
    ],
  },
};

export const Destructive: Story = {
  args: {
    metrics: [
      hrvMetric({
        value: 38,
        valueText: "38 ms",
        deviation: -2.75,
        direction: "below",
        statusToken: "far_from_baseline",
        statusColor: "danger",
        statusLabel: "Far below baseline",
        evaluationRule:
          "Well outside your usual range: at least 2 standard deviations from baseline",
        explanation: "Heart Rate Variability (HRV) is well below your usual range.",
      }),
    ],
  },
};

export const Unknown: Story = {
  args: {
    baselineRelative: [],
    metrics: [
      hrvMetric({
        value: null,
        valueText: null,
        deviation: null,
        direction: "unknown",
        statusToken: "insufficient_data",
        statusColor: "muted",
        statusLabel: "Current value missing",
        evaluationRule: "Needs a current value to compare with your recorded baseline",
        explanation:
          "No current Heart Rate Variability (HRV) value is available; your recorded baseline is available.",
        baselineProgress: {
          requiredObservationDays: 3,
          observedObservationDays: 3,
          hasMeasurableVariation: true,
          blocker: "missing_source_data",
          requirement: "A current value to compare with your recorded baseline.",
          summary: "No current Heart Rate Variability (HRV) value is available yet.",
          action: "Sync heart rate variability (hrv) data again to record a current value.",
        },
      }),
    ],
  },
};

export const MissingCurrentValue: Story = {
  args: {
    baselineRelative: [],
    metrics: [
      {
        metric: "steps",
        label: "Steps",
        value: null,
        valueText: null,
        baseline: 6055,
        baselineText: "6,055",
        sampleDeviation: 2000,
        deviation: null,
        direction: "unknown",
        intent: "neutral",
        statusToken: "insufficient_data",
        statusColor: "muted",
        statusLabel: "Steps missing for this day",
        evaluationRule: "Needs a step count for this day to compare with your recorded baseline",
        explanation:
          "No step count is available for this day; your recorded baseline is available.",
        provenance: {
          latestDate: "2026-10-08",
          sourceProviders: ["apple_health"],
          observedDays: 89,
          windowDays: 90,
        },
        comparison: null,
        baselineProgress: {
          requiredObservationDays: 3,
          observedObservationDays: 89,
          hasMeasurableVariation: true,
          blocker: "missing_source_data",
          requirement: "A step count for this day to compare with your recorded baseline.",
          summary: "No step count is available for this day.",
          action: "Sync steps data again to record a step count for this day.",
        },
      },
    ],
  },
};

export const BlockedBaseline: Story = {
  args: {
    baselineRelative: [],
    metrics: [
      hrvMetric({
        value: null,
        valueText: null,
        baseline: null,
        baselineText: null,
        sampleDeviation: null,
        deviation: null,
        direction: "unknown",
        statusToken: "insufficient_data",
        statusColor: "muted",
        statusLabel: "Not enough data",
        evaluationRule: "Needs a current value, baseline, and measurable day-to-day variation",
        explanation: "Not enough varied data yet to compare this value with your usual range.",
        baselineProgress: {
          requiredObservationDays: 3,
          observedObservationDays: 1,
          hasMeasurableVariation: false,
          blocker: "collecting",
          requirement:
            "A current value plus at least 2 more recorded days with measurable variation.",
          summary:
            "Heart Rate Variability (HRV) has 1 of 3 required days recorded; the baseline is still collecting observations.",
          action: "Keep syncing heart rate variability (hrv) data for at least 2 more days.",
        },
      }),
    ],
  },
};

export const NarrowDashboardCards: Story = {
  args: {
    grouped: true,
    metrics: [
      hrvMetric({ value: 51.5, valueText: "52 ms", baseline: 50.5, baselineText: "51 ms" }),
      hrvMetric({
        metric: "respiratory_rate",
        label: "Respiratory Rate",
        value: 15.2,
        valueText: "15.2 breaths/min",
        baseline: 12.7,
        baselineText: "12.7 breaths/min",
        deviation: 2.4,
        direction: "above",
        intent: "neutral",
        statusToken: "far_from_baseline",
        statusColor: "danger",
        statusLabel: "Far above baseline",
        evaluationRule:
          "Well outside your usual range: at least 2 standard deviations from baseline",
        explanation: "Respiratory Rate is well above your usual range.",
      }),
      hrvMetric({
        metric: "resting_heart_rate",
        label: "Resting Heart Rate",
        value: 58,
        valueText: "58 bpm",
        baseline: 60,
        baselineText: "60 bpm",
        intent: "neutral",
        statusToken: "near_baseline",
        statusColor: "positive",
        statusLabel: "Near baseline",
      }),
      hrvMetric({
        metric: "steps",
        label: "Steps",
        value: 7640,
        valueText: "7,640",
        baseline: 7640,
        baselineText: "7,640",
        intent: "neutral",
      }),
    ],
  },
  decorators: [
    (Story) => (
      <div style={{ width: 320 }}>
        <Story />
      </div>
    ),
  ],
};

export const SleepDuration: Story = {
  parameters: {
    layout: "padded",
  },
  args: {
    grouped: true,
    baselineRelative: [],
    metrics: [
      hrvMetric({
        metric: "sleep_duration",
        label: "Sleep Duration",
        value: 465,
        valueText: "7h 45m",
        baseline: 415,
        baselineText: "6h 55m",
        sampleDeviation: 26.5,
        deviation: 1.89,
        direction: "above",
        intent: "neutral",
        statusToken: "notable_deviation",
        statusColor: "warning",
        statusLabel: "Notably above baseline",
        evaluationRule:
          "Outside your usual range: 1 to less than 2 standard deviations from baseline",
        explanation: "Sleep Duration is above your usual range.",
        provenance: {
          latestDate: "2026-11-29",
          sourceProviders: ["whoop"],
          observedDays: 4,
          windowDays: 30,
        },
      }),
    ],
  },
};

export const SleepDurationMissing: Story = {
  parameters: {
    layout: "padded",
  },
  args: {
    grouped: true,
    baselineRelative: [],
    metrics: [
      hrvMetric({
        metric: "sleep_duration",
        label: "Sleep Duration",
        value: null,
        valueText: null,
        baseline: 425,
        baselineText: "7h 5m",
        sampleDeviation: 26.5,
        deviation: null,
        direction: "unknown",
        intent: "neutral",
        statusToken: "insufficient_data",
        statusColor: "muted",
        statusLabel: "No sleep recorded for last night",
        evaluationRule: "Needs a current value to compare with your recorded baseline",
        explanation:
          "No current Sleep Duration value is available; your recorded baseline is available.",
        provenance: {
          latestDate: "2026-11-28",
          sourceProviders: ["whoop"],
          observedDays: 5,
          windowDays: 30,
        },
        baselineProgress: {
          requiredObservationDays: 3,
          observedObservationDays: 5,
          hasMeasurableVariation: true,
          blocker: "missing_source_data",
          requirement: "A current value to compare with your recorded baseline.",
          summary: "No current Sleep Duration value is available yet.",
          action: "Sync time asleep data again to record a current value.",
        },
      }),
    ],
  },
};
