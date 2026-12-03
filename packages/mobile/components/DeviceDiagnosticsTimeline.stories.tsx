import type { Meta, StoryObj } from "@storybook/react-native";
import { View } from "react-native";
import { diagnosticsCoverage, unavailableCoverage } from "../app-fixtures/device-diagnostics";
import { DeviceDiagnosticsTimeline } from "./DeviceDiagnosticsTimeline";

const meta = {
  title: "Settings/Device Diagnostics Timeline",
  component: DeviceDiagnosticsTimeline,
  args: { date: diagnosticsCoverage.date, data: diagnosticsCoverage },
  decorators: [
    (Story) => (
      <View style={{ width: "100%", maxWidth: 430 }}>
        <Story />
      </View>
    ),
  ],
} satisfies Meta<typeof DeviceDiagnosticsTimeline>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Empty: Story = {
  args: { data: { ...diagnosticsCoverage, tracks: [] } },
};

export const Loading: Story = {
  args: { data: undefined, loading: true },
};

export const UnavailableMotion: Story = {
  args: { data: unavailableCoverage },
};

export const RefreshError: Story = {
  args: {
    date: "2026-10-31",
    error: new Error("Coverage could not be refreshed."),
    onRetry: () => {},
  },
};
