import { DEFAULT_COMPLETED_ACTIVITY_PRESET } from "@dofek/format/activity-agenda";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { ActivityControls } from "./ActivityControls.tsx";

const meta = {
  title: "Pages/Activities/Controls",
  component: ActivityControls,
  args: {
    activityTypes: ["cycling", "running"],
    activityType: "all",
    preset: DEFAULT_COMPLETED_ACTIVITY_PRESET,
    showHidden: false,
    searching: false,
    canSelect: true,
    selectMode: false,
    confirmDelete: false,
    confirmMerge: false,
    confirmRestore: false,
    selectedCount: 0,
    selectedHiddenCount: 0,
    selectedVisibleCount: 0,
    mergeEligible: false,
    mergePending: false,
    mixedTypes: false,
    deletePending: false,
    restorePending: false,
    onActivityTypeChange: fn(),
    onPresetChange: fn(),
    onShowHiddenChange: fn(),
    onSelect: fn(),
    onCancelSelection: fn(),
    onDeleteSelected: fn(),
    onMergeSelected: fn(),
    onRestoreSelected: fn(),
    onConfirmDelete: fn(),
    onConfirmMerge: fn(),
    onConfirmRestore: fn(),
  },
} satisfies Meta<typeof ActivityControls>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const SelectionMode: Story = {
  args: {
    selectMode: true,
    selectedCount: 2,
    selectedVisibleCount: 2,
    mergeEligible: true,
  },
};

export const YogaStretchingChecking: Story = {
  args: {
    selectMode: true,
    selectedCount: 2,
    selectedVisibleCount: 2,
    isYogaStretchingPair: true,
    mergePreviewChecking: true,
    mixedTypes: true,
  },
};

export const YogaStretchingNoMatch: Story = {
  args: {
    selectMode: true,
    selectedCount: 2,
    selectedVisibleCount: 2,
    isYogaStretchingPair: true,
    mergePreview: null,
    mixedTypes: true,
  },
};

export const YogaStretchingConfirmMatch: Story = {
  args: {
    selectMode: true,
    confirmMerge: true,
    selectedCount: 2,
    selectedVisibleCount: 2,
    mergeEligible: true,
    isYogaStretchingPair: true,
    mergePreview: { sourceName: "GOWOD", activityType: "stretching" },
    mixedTypes: true,
  },
};
