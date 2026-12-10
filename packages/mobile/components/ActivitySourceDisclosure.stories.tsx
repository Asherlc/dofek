import { activitySourceTreeSchema } from "@dofek/providers/activity-source-tree";
import type { Meta, StoryObj } from "@storybook/react-native";
import { Text, View } from "react-native";
import { expect, waitFor, within } from "storybook/test";
import lineageExamples from "../../../src/test-fixtures/activity-lineage.json";
import {
  branchingActivitySourceTree,
  garminActivitySourceHardware,
  garminActivitySourceTree,
  recognizedWatchHardware,
  recognizedWatchSourceTree,
  walkingActivitySourceHardware,
  walkingActivitySourceTree,
} from "../app-fixtures/activity-source-tree";
import { ActivitySourceDisclosure } from "./ActivitySourceDisclosure";

const meta = {
  title: "Activities/ActivitySourceDisclosure",
  component: ActivitySourceDisclosure,
  args: { tree: branchingActivitySourceTree },
  decorators: [
    (Story) => (
      <View style={{ padding: 16, width: "100%", maxWidth: 560 }}>
        <Story />
      </View>
    ),
  ],
} satisfies Meta<typeof ActivitySourceDisclosure>;

export default meta;
type Story = StoryObj<typeof meta>;

export const BranchingCollapsed: Story = {};
export const RecognizedWatchModels: Story = {
  args: { tree: recognizedWatchSourceTree, hardware: recognizedWatchHardware },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole("button", {
        name: "Lineage: Apple Watch Series 7 (GPS + Cellular, 45mm)",
      }),
    );
    await waitFor(
      async () =>
        await expect(
          within(canvasElement.ownerDocument.body).getByText("Garmin Forerunner 955"),
        ).toBeVisible(),
    );
  },
};
export const EmptyTree: Story = {
  args: { tree: { primary: null, otherSources: [] } },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByRole("button", { name: "Lineage" })).toBeNull();
  },
};
export const BranchingExpanded: Story = {
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    const trigger = await canvas.findByRole("button", { name: "Lineage: Hang Ten" });
    trigger.focus();
    await userEvent.keyboard("{Enter}");
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    const dialog = within(
      await within(canvasElement.ownerDocument.body).findByRole("dialog", { name: "Lineage" }),
    );
    await waitFor(async () => await expect(dialog.getByText("Apple Health")).toBeVisible());
    await expect(dialog.getAllByText("Strava")).toHaveLength(2);
    await expect(dialog.getByText("WHOOP")).toBeVisible();
  },
};
export const DirectWhoop: Story = {
  args: {
    tree: { primary: branchingActivitySourceTree.otherSources[0] ?? null, otherSources: [] },
  },
};
export const UnknownRecordingApp: Story = {
  args: {
    tree: {
      ...branchingActivitySourceTree,
      primary: branchingActivitySourceTree.primary
        ? {
            ...branchingActivitySourceTree.primary,
            providerId: "my-training-app",
            label: "My Training App",
          }
        : null,
    },
  },
};
export const UnresolvedOrigin: Story = {
  args: {
    tree: { primary: null, otherSources: branchingActivitySourceTree.primary?.children ?? [] },
  },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Lineage" }));
    await waitFor(
      async () =>
        await expect(
          await within(canvasElement.ownerDocument.body).findByText("Apple Health"),
        ).toBeVisible(),
    );
  },
};

export const RecordingDeviceCollapsed: Story = {
  args: { tree: garminActivitySourceTree, hardware: garminActivitySourceHardware },
};
export const RecordingDeviceExpanded: Story = {
  args: { tree: garminActivitySourceTree, hardware: garminActivitySourceHardware },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Lineage: Garmin Edge 530" }));
    await waitFor(
      async () =>
        await expect(
          within(canvasElement.ownerDocument.body).getByText("Peloton Bike+"),
        ).toBeVisible(),
    );
  },
};
export const RecordingTypeMismatch: Story = {
  args: {
    tree: {
      ...garminActivitySourceTree,
      primary: garminActivitySourceTree.primary
        ? {
            ...garminActivitySourceTree.primary,
            details: [{ label: "Recording type", value: "Running" }],
          }
        : null,
    },
    hardware: garminActivitySourceHardware,
  },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Lineage: Garmin Edge 530" }));
    await waitFor(async () => {
      const dialog = within(
        within(canvasElement.ownerDocument.body).getByRole("dialog", { name: "Lineage" }),
      );
      await expect(dialog.getByText("Recording type")).toBeVisible();
      await expect(dialog.getByText("Running")).toBeVisible();
    });
  },
};
export const HardwareOnly: Story = {
  args: { tree: { primary: null, otherSources: [] }, hardware: garminActivitySourceHardware },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Lineage" }));
  },
};
export const WalkingCollapsed: Story = {
  args: { tree: walkingActivitySourceTree, hardware: walkingActivitySourceHardware },
};
export const WalkingExpanded: Story = {
  args: { tree: walkingActivitySourceTree, hardware: walkingActivitySourceHardware },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole("button", { name: "Lineage: Asher’s Apple Watch" }),
    );
    await waitFor(
      async () =>
        await expect(within(canvasElement.ownerDocument.body).getByText("Peloton")).toBeVisible(),
    );
  },
};
export const HardwareLoading: Story = {
  args: { tree: { primary: null, otherSources: [] }, hardwareLoading: true },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Lineage" }));
    await waitFor(
      async () =>
        await expect(
          within(canvasElement.ownerDocument.body).getByTestId("query-state-loading"),
        ).toBeVisible(),
    );
  },
};
export const HardwareError: Story = {
  args: {
    tree: { primary: null, otherSources: [] },
    hardwareError: new Error("Reconnect your provider, then retry device metadata."),
    onRetryHardware: () => undefined,
  },
};
export const CachedHardwareError: Story = {
  args: {
    tree: garminActivitySourceTree,
    hardware: garminActivitySourceHardware,
    hardwareError: new Error("Refresh failed. Retry device metadata."),
    onRetryHardware: () => undefined,
  },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("alert")).toBeVisible();
    await userEvent.click(await canvas.findByRole("button", { name: "Lineage: Garmin Edge 530" }));
  },
};

export const SingleRecording: Story = {
  args: {
    tree: activitySourceTreeSchema.parse(lineageExamples.single),
    heading: <Text>Evening ride</Text>,
  },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: /Lineage/ }));
    await waitFor(async () => {
      await expect(
        within(canvasElement.ownerDocument.body).getByRole("dialog", { name: "Lineage" }),
      ).toBeVisible();
    });
    const dialog = within(
      within(canvasElement.ownerDocument.body).getByRole("dialog", { name: "Lineage" }),
    );
    await expect(dialog.getByText("Original")).toBeVisible();
    await expect(dialog.getByText("Garmin Edge 530")).toBeVisible();
  },
};

export const SharingChain: Story = {
  args: {
    tree: activitySourceTreeSchema.parse(lineageExamples.chain),
    heading: <Text>Evening ride</Text>,
  },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: /Lineage/ }));
    await waitFor(async () => {
      await expect(
        within(canvasElement.ownerDocument.body).getByRole("dialog", { name: "Lineage" }),
      ).toBeVisible();
    });
    const dialog = within(
      within(canvasElement.ownerDocument.body).getByRole("dialog", { name: "Lineage" }),
    );
    await expect(dialog.getAllByText("Shared to")).toHaveLength(2);
    await expect(dialog.getByText("Peloton Bike+")).toBeVisible();
    await expect(dialog.getByText("Strava")).toBeVisible();
    await expect(dialog.getByText("Apple Health")).toBeVisible();
  },
};

export const MultipleRecordings: Story = {
  args: {
    tree: activitySourceTreeSchema.parse(lineageExamples.multiple),
    heading: <Text>Evening ride</Text>,
  },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: /Lineage/ }));
    await waitFor(async () => {
      await expect(
        within(canvasElement.ownerDocument.body).getByRole("dialog", { name: "Lineage" }),
      ).toBeVisible();
    });
    const dialog = within(
      within(canvasElement.ownerDocument.body).getByRole("dialog", { name: "Lineage" }),
    );
    await expect(dialog.getAllByText("Other")).toHaveLength(1);
    await expect(dialog.getAllByText("Shared to")).toHaveLength(2);
    await expect(dialog.getByText("WHOOP")).toBeVisible();
    await expect(dialog.getByText("Garmin Forerunner 955")).toBeVisible();
  },
};

export const UnknownOrigin: Story = {
  args: {
    tree: activitySourceTreeSchema.parse(lineageExamples.unknown),
    heading: <Text>Evening ride</Text>,
  },
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: /Lineage/ }));
    await waitFor(async () => {
      await expect(
        within(canvasElement.ownerDocument.body).getByRole("dialog", { name: "Lineage" }),
      ).toBeVisible();
    });
    const dialog = within(
      within(canvasElement.ownerDocument.body).getByRole("dialog", { name: "Lineage" }),
    );
    await expect(dialog.getByText("Original unknown")).toBeVisible();
    await expect(dialog.getByRole("group", { name: "Available recordings" })).toBeVisible();
    await expect(dialog.getByText("Strava")).toBeVisible();
    await expect(dialog.getByText("WHOOP")).toBeVisible();
  },
};
