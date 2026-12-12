import type { Meta, StoryObj } from "@storybook/react-vite";
import { UnitContext } from "../lib/unitContext.ts";
import { StrengthLoggedSetTrend } from "./StrengthLoggedSetTrend.tsx";
import {
  loggedSetEstimateTrendFixture,
  loggedSetHistoriesFixture,
} from "./strength-logged-set-fixture.ts";

const meta = {
  title: "Training/StrengthLoggedSetTrend",
  component: StrengthLoggedSetTrend,
  args: {
    view: "estimate",
    estimateTrend: loggedSetEstimateTrendFixture,
    histories: loggedSetHistoriesFixture,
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
  decorators: [
    (Story) => (
      <UnitContext.Provider value={{ unitSystem: "imperial", setUnitSystem: () => {} }}>
        <Story />
      </UnitContext.Provider>
    ),
  ],
};

export const Empty: Story = { args: { view: "loads", histories: [] } };
