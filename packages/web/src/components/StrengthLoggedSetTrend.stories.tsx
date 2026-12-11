import type { Meta, StoryObj } from "@storybook/react-vite";
import { StrengthLoggedSetTrend } from "./StrengthLoggedSetTrend.tsx";
import { loggedSetHistoryFixture } from "./strength-logged-set-fixture.ts";

const meta = {
  title: "Training/StrengthLoggedSetTrend",
  component: StrengthLoggedSetTrend,
  args: { history: loggedSetHistoryFixture, reps: 6 },
} satisfies Meta<typeof StrengthLoggedSetTrend>;
export default meta;
export const Default: StoryObj<typeof meta> = {};
