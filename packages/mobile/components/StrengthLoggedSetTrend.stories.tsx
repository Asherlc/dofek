import { UnitConverter } from "@dofek/format/units";
import type { Meta, StoryObj } from "@storybook/react-native";
import { StrengthLoggedSetTrend } from "./StrengthLoggedSetTrend";
import {
  loggedSetEstimateTrendFixture,
  loggedSetHistoriesFixture,
} from "./strength-logged-set-fixture";

const meta = {
  title: "Training/StrengthLoggedSetTrend",
  component: StrengthLoggedSetTrend,
  args: {
    view: "estimate",
    estimateTrend: loggedSetEstimateTrendFixture,
    histories: loggedSetHistoriesFixture,
    units: new UnitConverter("metric"),
  },
} satisfies Meta<typeof StrengthLoggedSetTrend>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const LoadByRepCount: Story = { args: { view: "loads" } };

export const SparseEstimate: Story = {
  args: {
    estimateTrend: {
      highestKg: 24,
      points: [
        {
          activityId: "12",
          date: "2026-11-12",
          reps: 6,
          weightKg: 20,
          estimateKg: 24,
          averageKg: null,
        },
      ],
    },
  },
};

export const SingletonLoads: Story = {
  args: {
    view: "loads",
    histories: [{ reps: 6, points: [{ date: "2026-11-12", weightKg: 20 }] }],
  },
};

export const Imperial: Story = {
  args: { units: new UnitConverter("imperial") },
};

export const Empty: Story = { args: { view: "loads", histories: [] } };
