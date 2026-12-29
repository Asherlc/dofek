import type { Meta, StoryObj } from "@storybook/react-vite";

import { UnitContext } from "../lib/unitContext.ts";
import { StrengthLoggedSetComparison } from "./StrengthLoggedSetComparison.tsx";
import { legacyLoggedSetFixture, loggedSetFixture } from "./strength-logged-set-fixture.ts";

const meta = {
  title: "Training/StrengthLoggedSetComparison",
  component: StrengthLoggedSetComparison,
  args: { data: loggedSetFixture },
} satisfies Meta<typeof StrengthLoggedSetComparison>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};
export const LegacyCache: Story = { args: { data: legacyLoggedSetFixture } };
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
export const Imperial: Story = {
  decorators: [
    (Story) => (
      <UnitContext.Provider value={{ unitSystem: "imperial", setUnitSystem: () => {} }}>
        <Story />
      </UnitContext.Provider>
    ),
  ],
};
