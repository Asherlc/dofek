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
