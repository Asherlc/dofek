import type { Meta, StoryObj } from "@storybook/react-vite";
import { DeviceDiagnosticsTimeline } from "./DeviceDiagnosticsTimeline.tsx";
import { diagnosticsCoverage, unavailableCoverage } from "./device-diagnostics-fixtures.ts";

const meta = {
  title: "Settings/Device Diagnostics Timeline",
  component: DeviceDiagnosticsTimeline,
  args: { date: diagnosticsCoverage.date, data: diagnosticsCoverage },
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
