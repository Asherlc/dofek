import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import "maplibre-gl/dist/maplibre-gl.css";
import {
  climbingAttemptFixture,
  climbingLogEntryFixture,
} from "../../../../../server/src/repositories/climbing-test-helpers.ts";
import { ClimbingLogEntryCard } from "./ClimbingLogEntryCard.tsx";
import {
  areaClimbingLocation,
  climbingMapLogs,
  exactClimbingLocation,
} from "./climbing-log-map-test-helpers.ts";

const meta = {
  title: "Climbing/Log Entry Card",
  component: ClimbingLogEntryCard,
  decorators: [
    (Story) => (
      <ul className="max-w-sm">
        <Story />
      </ul>
    ),
  ],
  args: {
    entry: climbingMapLogs[0] ?? climbingLogEntryFixture(),
    location: exactClimbingLocation,
    entryNumber: 1,
  },
} satisfies Meta<typeof ClimbingLogEntryCard>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};
export const Completed: Story = {
  args: {
    location: undefined,
    entry: {
      ...meta.args.entry,
      freeSend: false,
      recordedClimbOutcome: "completed",
      recordedClimbAttemptCount: 2,
      attempts: [
        climbingAttemptFixture(meta.args.entry.id, { outcome: "failed" }),
        climbingAttemptFixture(meta.args.entry.id, { outcome: "completed", fellOrHung: true }),
      ],
    },
  },
};
export const Attempted: Story = {
  args: {
    location: undefined,
    entry: {
      ...meta.args.entry,
      freeSend: false,
      recordedClimbOutcome: "failed",
      recordedClimbAttemptCount: 1,
      attempts: [
        climbingAttemptFixture(meta.args.entry.id, {
          outcome: "failed",
          ropeMethod: "top_rope",
        }),
      ],
    },
  },
};
export const FellHung: Story = {
  args: {
    entry: {
      ...meta.args.entry,
      freeSend: false,
      recordedClimbOutcome: null,
      recordedClimbAttemptCount: null,
      attempts: [
        climbingAttemptFixture(meta.args.entry.id, {
          ropeMethod: "lead",
          fellOrHung: true,
          outcome: null,
        }),
      ],
    },
  },
};
export const ConflictingResults: Story = {
  args: {
    location: undefined,
    entry: {
      ...meta.args.entry,
      sourceName: "Mountain Project, OpenBeta",
      recordedClimbAttemptCount: null,
      recordedClimbOutcome: null,
      freeSend: null,
      attempts: [],
      conflictingResults: [
        { providerId: "mountain-project", sourceName: "Mountain Project", result: "Fell/Hung" },
        { providerId: "openbeta", sourceName: "OpenBeta", result: "Redpoint" },
      ],
    },
  },
};
export const Onsight: Story = {
  args: {
    location: undefined,
    entry: {
      ...meta.args.entry,
      freeSend: true,
      recordedClimbOutcome: "completed",
      recordedClimbAttemptCount: 1,
      attempts: [
        climbingAttemptFixture(meta.args.entry.id, {
          outcome: "completed",
          ropeMethod: "lead",
          rockResultLabels: ["sent", "Onsight"],
        }),
      ],
    },
  },
};
export const Sent: Story = {
  args: {
    location: undefined,
    entry: {
      ...meta.args.entry,
      freeSend: true,
      recordedClimbOutcome: "completed",
      recordedClimbAttemptCount: 2,
      attempts: [
        climbingAttemptFixture(meta.args.entry.id, {
          outcome: "completed",
          ropeMethod: "lead",
          rockResultLabels: ["sent"],
        }),
      ],
    },
  },
};
export const RouteWithTicks: Story = {
  args: {
    entry: {
      ...meta.args.entry,
      sourceLinks: [
        ...meta.args.entry.sourceLinks,
        {
          providerId: "mountain-project",
          kind: "ticks",
          url: "https://www.mountainproject.com/user/110186720/ticks/ticks",
        },
      ],
    },
  },
};
export const Area: Story = { args: { location: areaClimbingLocation } };
export const NoGPS: Story = { args: { location: undefined } };
export const MinimalEntry: Story = {
  args: { entry: climbingLogEntryFixture(), location: undefined, entryNumber: undefined },
};
export const SelectedOccurrence: Story = { args: { entryNumber: 3, selected: true } };

export const SharedMapRow: Story = {
  args: {
    hideMap: true,
    entryNumber: 1,
    onSelect: fn(),
    onOpenEntry: fn(),
    location: exactClimbingLocation,
  },
};
