import { UnitConverter } from "@dofek/format/units";
import type { Meta, StoryObj } from "@storybook/react-native";
import { StrengthLoggedSetTrend } from "./StrengthLoggedSetTrend";
import { loggedSetHistoryFixture } from "./strength-logged-set-fixture";

const meta = {
  title: "Training/StrengthLoggedSetTrend",
  component: StrengthLoggedSetTrend,
  args: {
    history: loggedSetHistoryFixture,
    reps: 6,
    units: new UnitConverter("metric"),
  },
} satisfies Meta<typeof StrengthLoggedSetTrend>;
export default meta;
export const Default: StoryObj<typeof meta> = {};

export const EqualLoad: StoryObj<typeof meta> = {
  args: {
    history: [
      { date: "2026-11-03", weightKg: 80 },
      { date: "2026-11-07", weightKg: 80 },
      { date: "2026-11-20", weightKg: 80 },
    ],
  },
};

export const Imperial: StoryObj<typeof meta> = {
  args: { units: new UnitConverter("imperial") },
};

export const Empty: StoryObj<typeof meta> = {
  args: { history: [] },
};
