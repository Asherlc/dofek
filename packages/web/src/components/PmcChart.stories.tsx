import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { PmcDataPoint, TssModelInfo } from "dofek-server/types";
import type { ComponentProps } from "react";
import { PmcChart } from "./PmcChart.tsx";

const data: PmcDataPoint[] = Array.from({ length: 35 }, (_, index) => {
  const date = new Date(Date.UTC(2026, 4, index + 1)).toISOString().slice(0, 10);
  const load = index % 7 === 1 ? 82 : index % 7 === 4 ? 55 : 0;
  const ctl = 42 + index * 0.55;
  const atl = 38 + Math.sin(index / 2.4) * 13 + load * 0.08;
  return {
    date,
    load,
    ctl: Math.round(ctl * 10) / 10,
    atl: Math.round(atl * 10) / 10,
    tsb: Math.round((ctl - atl) * 10) / 10,
  };
});

const powerModel: TssModelInfo = {
  ftp: 268,
};

function renderWithRouter(args: ComponentProps<typeof PmcChart>) {
  const root = createRootRoute({ component: () => <PmcChart {...args} /> });
  const settings = createRoute({ getParentRoute: () => root, path: "/settings" });
  const router = createRouter({
    routeTree: root.addChildren([settings]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return <RouterProvider router={router} />;
}

const meta = {
  title: "Training/PmcChart",
  component: PmcChart,
  tags: ["autodocs"],
  args: { data, model: powerModel },
  decorators: [
    (Story) => (
      <div className="w-[880px] p-4">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof PmcChart>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Loading: Story = { args: { data: [], model: null, loading: true } };
export const Empty: Story = { args: { data: [], model: null } };
export const PowerThreshold: Story = {
  args: {
    model: { ftp: 252 },
  },
};
export const MissingPowerWarning: Story = {
  args: {
    data: [],
    model: null,
    trainingLoadWarning: {
      totalCount: 1,
      missingPowerCount: 1,
      missingFtpCount: 0,
      otherCount: 0,
    },
  },
  render: renderWithRouter,
};
export const MissingFtpWarning: Story = {
  args: {
    data: [],
    model: null,
    trainingLoadWarning: {
      totalCount: 2,
      missingPowerCount: 0,
      missingFtpCount: 2,
      otherCount: 0,
    },
  },
  render: renderWithRouter,
};
export const CombinedWarning: Story = {
  args: {
    data: [],
    model: null,
    trainingLoadWarning: {
      totalCount: 3,
      missingPowerCount: 1,
      missingFtpCount: 1,
      otherCount: 1,
    },
  },
  render: renderWithRouter,
};
