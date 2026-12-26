import type { Meta, StoryObj } from "@storybook/react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { View } from "react-native";
import { trpc } from "../lib/trpc";
import { PlannedWorkoutCard } from "./PlannedWorkoutCard";
import { samplePlannedWorkout } from "./PlannedWorkoutCard.fixtures.ts";

const tempoWorkout = {
  ...samplePlannedWorkout,
  id: "tempo",
  title: "Tempo intervals",
  description: null,
  startTime: "07:00",
  steps: samplePlannedWorkout.steps,
};

const snapshotWorkout = {
  ...samplePlannedWorkout,
  id: "endurance",
  title: "Easy endurance",
  description: null,
  startTime: null,
  steps: [],
  snapshotImportedAt: "2026-11-20T12:00:00.000Z",
};

const meta = {
  title: "Activities/PlannedWorkoutCard",
  component: PlannedWorkoutCard,
  decorators: [
    (Story) => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
      queryClient.setQueryData(getQueryKey(trpc.settings.get, { key: "unitSystem" }, "query"), {
        value: "metric",
      });
      return (
        <trpc.Provider client={trpc.createClient({ links: [] })} queryClient={queryClient}>
          <QueryClientProvider client={queryClient}>
            <View style={{ width: 360, padding: 16 }}>
              <Story />
            </View>
          </QueryClientProvider>
        </trpc.Provider>
      );
    },
  ],
} satisfies Meta<typeof PlannedWorkoutCard>;
export default meta;
type Story = StoryObj<typeof meta>;

export const PlannedSession: Story = {
  args: { workout: tempoWorkout },
};

/** Disconnected plan row with Snapshot import date. */
export const SnapshotImport: Story = {
  args: { workout: snapshotWorkout },
};
