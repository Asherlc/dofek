import { UnitConverter } from "@dofek/format/units";
import type { Meta, StoryObj } from "@storybook/react-native";
import { StrengthEstimateTrend } from "./StrengthEstimateTrend";
import { estimatedStrengthFixture } from "./strength-logged-set-fixture";

const meta = {
  title: "Training/StrengthEstimateTrend",
  component: StrengthEstimateTrend,
  args: { estimate: estimatedStrengthFixture, units: new UnitConverter("metric") },
} satisfies Meta<typeof StrengthEstimateTrend>;
export default meta;
export const Default: StoryObj<typeof meta> = {};
