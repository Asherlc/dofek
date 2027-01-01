import {
  bodyTrendFinding,
  dashboardFindingsFixture,
  mixedDashboard,
} from "@dofek/format/insights-findings-fixtures";
import { UnitConverter } from "@dofek/format/units";
import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { InsightsFindingsFeed } from "./InsightsFindingsFeed.tsx";
import {
  climbingVolumeFinding,
  hrvAnomalyFinding,
  hrvDeviationFinding,
  sleepDurationFinding,
  sleepOnsetFinding,
  strengthFinding,
} from "./insights-findings-fixture.ts";

function withRouter(Story: () => React.ReactNode) {
  const root = createRootRoute({ component: Outlet });
  const home = createRoute({ getParentRoute: () => root, path: "/", component: Story });
  const strength = createRoute({
    getParentRoute: () => root,
    path: "/training/strength",
    component: () => <p>Strength detail</p>,
  });
  return (
    <RouterProvider
      router={createRouter({
        routeTree: root.addChildren([home, strength]),
        history: createMemoryHistory(),
      })}
    />
  );
}

const meta = {
  title: "Dashboard/InsightsFindingsFeed",
  component: InsightsFindingsFeed,
  tags: ["autodocs"],
  parameters: { layout: "padded" },
  args: { locale: "en-US", units: new UnitConverter("metric") },
  decorators: [withRouter],
} satisfies Meta<typeof InsightsFindingsFeed>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DashboardCards: Story = { args: dashboardFindingsFixture };

export const AllFindings: Story = {
  args: {
    findings: [
      sleepDurationFinding,
      sleepOnsetFinding,
      climbingVolumeFinding,
      hrvAnomalyFinding,
      hrvDeviationFinding,
      bodyTrendFinding,
      strengthFinding,
    ],
  },
};

export const BodyTrendOnly: Story = {
  args: { findings: [bodyTrendFinding], showEmpty: false },
};

export const SleepOnly: Story = {
  args: { findings: [sleepDurationFinding, sleepOnsetFinding], showEmpty: false },
};

export const ClimbingOnly: Story = {
  args: { findings: [climbingVolumeFinding], showEmpty: false },
};

export const SharedMetricCard: Story = {
  args: { findings: [hrvAnomalyFinding, hrvDeviationFinding] },
};

export const Empty: Story = {
  args: { findings: [], emptyLabel: "Nothing to show right now." },
};

export const CombinedDashboard: Story = {
  args: { ...mixedDashboard, locale: "en-US", units: new UnitConverter("imperial") },
};
