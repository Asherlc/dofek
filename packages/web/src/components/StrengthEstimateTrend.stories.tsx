import type { Meta, StoryObj } from "@storybook/react-vite";
import { StrengthEstimateTrend } from "./StrengthEstimateTrend.tsx";
import { estimatedStrengthFixture } from "./strength-logged-set-fixture.ts";

const meta = {
  title: "Training/StrengthEstimateTrend",
  component: StrengthEstimateTrend,
  args: { estimate: estimatedStrengthFixture },
} satisfies Meta<typeof StrengthEstimateTrend>;
export default meta;
export const Default: StoryObj<typeof meta> = {};
