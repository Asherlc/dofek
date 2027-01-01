import {
  bodyTrendFinding,
  dashboardFindingsFixture,
  mixedDashboard,
} from "@dofek/format/insights-findings-fixtures";
import { UnitConverter } from "@dofek/format/units";
import type { Meta, StoryObj } from "@storybook/react-native";
import { InsightsFindingsFeed } from "./InsightsFindingsFeed";
import {
  hrvAnomalyFinding,
  hrvDeviationFinding,
  readyStrengthFinding,
  sleepDurationFinding,
} from "./insights-findings-fixture";

const meta = {
  title: "Insights/InsightsFindingsFeed",
  component: InsightsFindingsFeed,
  args: {
    units: new UnitConverter("metric"),
    findings: [sleepDurationFinding],
  },
} satisfies Meta<typeof InsightsFindingsFeed>;
export default meta;
type Story = StoryObj<typeof meta>;

export const DashboardCards: Story = { args: dashboardFindingsFixture };

export const Empty: Story = { args: { findings: [] } };
export const SleepChange: Story = {};
export const BodyTrend: Story = { args: { findings: [bodyTrendFinding] } };
export const OverlappingSignals: Story = {
  args: { findings: [hrvAnomalyFinding, hrvDeviationFinding] },
};
export const QualifiedStrength: Story = {
  args: { findings: [readyStrengthFinding], onOpenStrength: () => {} },
};

export const CombinedDashboard: Story = {
  args: { ...mixedDashboard, locale: "en-US", units: new UnitConverter("imperial") },
};
