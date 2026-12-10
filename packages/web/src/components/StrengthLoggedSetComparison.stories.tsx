import type { Meta, StoryObj } from "@storybook/react-vite";

import { StrengthLoggedSetComparison } from "./StrengthLoggedSetComparison.tsx";
import { estimatedStrengthFixture, loggedSetFixture } from "./strength-logged-set-fixture.ts";

const meta = {
  title: "Training/StrengthLoggedSetComparison",
  component: StrengthLoggedSetComparison,
  args: { data: loggedSetFixture },
} satisfies Meta<typeof StrengthLoggedSetComparison>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {
  args: {
    strengthHistory: {
      data: [
        {
          exerciseName: estimatedStrengthFixture.exerciseName,
          equipment: estimatedStrengthFixture.equipment,
          estimatedStrength: estimatedStrengthFixture,
          exerciseOrder: null,
        },
      ],
    },
  },
};
export const EstimateUnavailable: Story = { args: { strengthHistory: { data: [] } } };
export const Loading: Story = { args: { data: undefined, loading: true } };
export const Empty: Story = { args: { data: { ...loggedSetFixture, exercises: [] } } };
export const QueryError: Story = {
  args: { data: undefined, error: { message: "Unable to load comparison" } },
};
export const SingleObservation: Story = {
  args: {
    data: {
      ...loggedSetFixture,
      exercises: loggedSetFixture.exercises.slice(1),
    },
  },
};
