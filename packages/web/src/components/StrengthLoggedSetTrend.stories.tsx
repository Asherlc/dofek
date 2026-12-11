import type { Meta, StoryObj } from "@storybook/react-vite";
import { UnitContext } from "../lib/unitContext.ts";
import { StrengthLoggedSetTrend } from "./StrengthLoggedSetTrend.tsx";
import { loggedSetHistoryFixture } from "./strength-logged-set-fixture.ts";

const meta = {
  title: "Training/StrengthLoggedSetTrend",
  component: StrengthLoggedSetTrend,
  args: { history: loggedSetHistoryFixture, reps: 6 },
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
  decorators: [
    (Story) => (
      <UnitContext.Provider value={{ unitSystem: "imperial", setUnitSystem: () => {} }}>
        <Story />
      </UnitContext.Provider>
    ),
  ],
};

export const Empty: StoryObj<typeof meta> = {
  args: { history: [] },
};
