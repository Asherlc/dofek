// @vitest-environment jsdom
import { UnitConverter } from "@dofek/format/units";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it } from "vitest";
import { StrengthLoggedSetTrend } from "./StrengthLoggedSetTrend";
import {
  loggedSetEstimateTrendFixture,
  loggedSetHistoriesFixture,
} from "./strength-logged-set-fixture";

afterEach(cleanup);

function renderTrend({
  units = new UnitConverter("metric"),
  ...props
}: Omit<ComponentProps<typeof StrengthLoggedSetTrend>, "units"> & { units?: UnitConverter }) {
  render(<StrengthLoggedSetTrend units={units} {...props} />);
}

function openChartData(title: string) {
  fireEvent.click(screen.getByRole("button", { name: `View ${title} data` }));
}

it("shows estimated 1RM heading, sentence, centered stats, legend, and note", () => {
  renderTrend({
    view: "estimate",
    estimateTrend: loggedSetEstimateTrendFixture,
    histories: loggedSetHistoriesFixture,
  });
  expect(screen.getByText("Estimated one-rep maximum (1RM) (kg)")).toBeTruthy();
  expect(
    screen.getByText("Predicted weight for one repetition from logged weight and reps."),
  ).toBeTruthy();
  expect(screen.getByText("Recent average (last 3 sessions)")).toBeTruthy();
  expect(screen.getByText("96.6 kg")).toBeTruthy();
  expect(screen.getByText("Highest estimate (selected period)")).toBeTruthy();
  expect(screen.getAllByText("102.0 kg").length).toBeGreaterThan(0);
  expect(screen.getByText("Latest estimate (Nov 20, 2026)")).toBeTruthy();
  expect(screen.getByText("Session estimate")).toBeTruthy();
  expect(screen.getByText("3-session average")).toBeTruthy();
  expect(screen.getByText(/similar effort across sets/)).toBeTruthy();
  expect(screen.getByText(/less reliable/)).toBeTruthy();
});

it("shows a dash for the recent average until three sessions exist", () => {
  renderTrend({
    view: "estimate",
    estimateTrend: {
      highestKg: 24,
      points: [
        {
          activityId: "12",
          date: "2026-11-12",
          reps: 6,
          weightKg: 20,
          estimateKg: 24,
          averageKg: null,
        },
      ],
    },
    histories: [],
  });
  expect(screen.getByText("Recent average (last 3 sessions)")).toBeTruthy();
  expect(screen.getAllByText("—").length).toBeGreaterThan(0);
  expect(screen.getByText("Latest estimate (Nov 12, 2026)")).toBeTruthy();
  expect(screen.queryByText("3-session average")).toBeNull();
});

it("hides the tooltip until a point is tapped from the accessible data", () => {
  renderTrend({
    view: "estimate",
    estimateTrend: loggedSetEstimateTrendFixture,
    histories: loggedSetHistoriesFixture,
  });
  expect(screen.queryByText(/102\.0 kg estimated 1RM/)).toBeNull();
  openChartData("Estimated one-rep maximum (1RM) (kg)");
  fireEvent.click(
    screen.getByRole("button", {
      name: "Nov 12, 2026: 88.7 kg estimated 1RM · Logged 70.0 kg × 8 reps",
    }),
  );
  expect(
    screen.getByText("Nov 12, 2026 · 88.7 kg estimated 1RM · Logged 70.0 kg × 8 reps"),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Nov 12, 2026: 88.7 kg/ }));
  expect(screen.queryByText(/Nov 12, 2026 · 88.7 kg estimated 1RM/)).toBeNull();
});

it("can inspect two workouts on the same date independently by activity", () => {
  const points = loggedSetEstimateTrendFixture.points
    .slice(0, 2)
    .map((point) => ({ ...point, date: "2026-11-07" }));
  renderTrend({
    view: "estimate",
    estimateTrend: { points, highestKg: 99 },
    histories: [],
  });
  openChartData("Estimated one-rep maximum (1RM) (kg)");
  fireEvent.click(
    screen.getByRole("button", {
      name: "Nov 7, 2026: 99.0 kg estimated 1RM · Logged 82.5 kg × 6 reps",
    }),
  );
  expect(
    screen.getByText("Nov 7, 2026 · 99.0 kg estimated 1RM · Logged 82.5 kg × 6 reps"),
  ).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", {
      name: "Nov 7, 2026: 96.0 kg estimated 1RM · Logged 80.0 kg × 6 reps",
    }),
  );
  expect(
    screen.getByText("Nov 7, 2026 · 96.0 kg estimated 1RM · Logged 80.0 kg × 6 reps"),
  ).toBeTruthy();
});

it("formats estimates in imperial units with units in the header", () => {
  renderTrend({
    view: "estimate",
    estimateTrend: loggedSetEstimateTrendFixture,
    histories: loggedSetHistoriesFixture,
    units: new UnitConverter("imperial"),
  });
  expect(screen.getByText("Estimated one-rep maximum (1RM) (lbs)")).toBeTruthy();
  expect(screen.getAllByText("224.9 lb").length).toBeGreaterThan(0);
  openChartData("Estimated one-rep maximum (1RM) (lbs)");
  fireEvent.click(screen.getByRole("button", { name: /Nov 20, 2026:.*224\.9 lb estimated 1RM/ }));
  expect(screen.getByText(/Nov 20, 2026 · 224\.9 lb estimated 1RM/)).toBeTruthy();
});

it("shows all rep-count series simultaneously, including singletons, with no note", () => {
  renderTrend({
    view: "loads",
    histories: [
      ...loggedSetHistoriesFixture,
      { reps: 3, points: [{ date: "2026-11-07", weightKg: 90 }] },
    ],
  });
  expect(screen.getByText("Heaviest logged set by rep count (kg)")).toBeTruthy();
  expect(screen.getByText("6 reps")).toBeTruthy();
  expect(screen.getByText("8 reps")).toBeTruthy();
  expect(screen.getByText("3 reps")).toBeTruthy();
  expect(screen.queryByText(/Predicted weight/)).toBeNull();
  expect(screen.queryByText(/similar effort/)).toBeNull();
  expect(screen.getByText("Nov 20, 2026 · 85.0 kg × 6 reps · 75.0 kg × 8 reps")).toBeTruthy();
});

it("selects a loads date from the accessible data and shows all loads below the chart", () => {
  renderTrend({ view: "loads", histories: loggedSetHistoriesFixture });
  openChartData("Heaviest logged set by rep count (kg)");
  fireEvent.click(screen.getByRole("button", { name: "Nov 12, 2026: 70.0 kg × 8 reps" }));
  expect(screen.getByText("Nov 12, 2026 · 70.0 kg × 8 reps")).toBeTruthy();
  expect(screen.queryByText(/Nov 20, 2026 · 85\.0 kg × 6 reps · 75\.0/)).toBeNull();
  expect(
    screen.getByRole("button", { name: /Nov 20, 2026: 85\.0 kg × 6 reps · 75\.0/ }),
  ).toBeTruthy();
});

it("uses singular rep wording in loads legend and detail", () => {
  renderTrend({
    view: "loads",
    histories: [
      { reps: 1, points: [{ date: "2026-11-03", weightKg: 100 }] },
      { reps: 2, points: [{ date: "2026-11-03", weightKg: 95 }] },
    ],
  });
  expect(screen.getByText("1 rep")).toBeTruthy();
  expect(screen.getByText("2 reps")).toBeTruthy();
  const detail = screen.getByText(/Nov 3, 2026/);
  expect(detail.textContent).toContain("100.0 kg × 1 rep");
  expect(detail.textContent).not.toContain("1 reps");
});

it("formats logged loads with the shared weight formatter", () => {
  renderTrend({
    view: "loads",
    histories: [{ reps: 6, points: [{ date: "2026-11-03", weightKg: 82.55 }] }],
  });
  expect(screen.getByText(/Nov 3, 2026 · 82\.6 kg × 6 reps/)).toBeTruthy();
  cleanup();
  renderTrend({
    view: "loads",
    histories: [{ reps: 6, points: [{ date: "2026-11-03", weightKg: 82.55 }] }],
    units: new UnitConverter("imperial"),
  });
  expect(screen.getByText(/Nov 3, 2026 · 182\.0 lb × 6 reps/)).toBeTruthy();
  expect(screen.getByText("Heaviest logged set by rep count (lbs)")).toBeTruthy();
});
