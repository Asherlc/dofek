// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PmcChart } from "./PmcChart.tsx";

const capturedOptions: Array<Record<string, unknown>> = [];

vi.mock("./DofekChart.tsx", () => ({
  DofekChart: ({ option }: { option: Record<string, unknown> }) => {
    capturedOptions.push(option);
    return <div data-testid="training-chart" />;
  },
}));

vi.mock("./LoadingSkeleton.tsx", () => ({
  ChartLoadingSkeleton: () => <div>Loading chart</div>,
}));

vi.mock("./TrainingChartEmptyState.tsx", () => ({
  TrainingChartEmptyState: () => <div>More training data is needed</div>,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, search }: { children: React.ReactNode; search?: Record<string, string> }) => (
    <a href={`/settings?${new URLSearchParams(search ?? {}).toString()}`}>{children}</a>
  ),
}));

type TooltipFormatter = (params: Array<{ seriesName: string; value: [string, number] }>) => string;

function isTooltipFormatter(value: unknown): value is TooltipFormatter {
  return typeof value === "function";
}

function tooltipFormatter(option: Record<string, unknown>) {
  const tooltip = option.tooltip;
  if (!tooltip || typeof tooltip !== "object") throw new Error("Tooltip configuration is missing.");
  const formatter = Reflect.get(tooltip, "formatter");
  if (!isTooltipFormatter(formatter)) throw new Error("Tooltip formatter is missing.");
  return formatter;
}

describe("PmcChart", () => {
  it("renders loading, unavailable, and empty states without constructing a chart", () => {
    const { rerender } = render(<PmcChart data={[]} loading />);
    expect(screen.getByText("Loading chart")).toBeTruthy();

    rerender(
      <PmcChart
        data={[]}
        availability={{
          status: "insufficient_data",
          sourceLabel: "Training load",
          observedCount: 2,
          minimumCount: 10,
          message: "Record more activities.",
        }}
      />,
    );
    expect(screen.getByText("More training data is needed")).toBeTruthy();

    rerender(<PmcChart data={[]} />);
    expect(screen.getByText("No training load data")).toBeTruthy();
  });

  it("renders training load, power stress metadata, and a safe tooltip", () => {
    capturedOptions.length = 0;
    const { rerender } = render(
      <PmcChart
        data={[
          { date: "2026-01-01", load: 0, ctl: 42, atl: 50, tsb: -8 },
          { date: "2026-01-02", load: 75, ctl: 44, atl: 55, tsb: -11 },
        ]}
        model={{ ftp: 250 }}
      />,
    );

    expect(screen.getByTestId("training-chart")).toBeTruthy();
    expect(screen.getByText(/Power training stress/)).toBeTruthy();
    expect(screen.getByText("Transition")).toBeTruthy();
    expect(screen.getByText("High Risk")).toBeTruthy();

    const option = capturedOptions[0];
    if (!option) throw new Error("Expected the chart to receive an option.");
    const formatter = tooltipFormatter(option);
    expect(formatter([])).toBe("");
    expect(
      formatter([
        { seriesName: "Load", value: ["2026-01-02", 75] },
        { seriesName: "Fitness", value: ["2026-01-02", 44] },
        { seriesName: "Fatigue", value: ["2026-01-02", 55] },
        { seriesName: "Form", value: ["2026-01-02", -11] },
      ]),
    ).toContain("Load:");

    rerender(
      <PmcChart
        data={[{ date: "2026-01-03", load: 50, ctl: 45, atl: 48, tsb: -3 }]}
        model={{ ftp: 220 }}
      />,
    );

    expect(screen.getByText(/current threshold 220W/)).toBeTruthy();
  });

  it("renders the missing-FTP warning before the generic empty state with a settings link", () => {
    render(
      <PmcChart
        data={[]}
        availability={{
          status: "insufficient_data",
          sourceLabel: "Training load",
          observedCount: 0,
          minimumCount: 1,
          message: "Record more activities.",
        }}
        trainingLoadWarning={{
          totalCount: 2,
          missingPowerCount: 0,
          missingFtpCount: 2,
          otherCount: 0,
        }}
      />,
    );
    expect(screen.getByText("Training load unavailable for 2 rides")).toBeTruthy();
    expect(
      screen.getByText(
        "2 rides have power but no functional threshold power (FTP) for their ride dates. Set an FTP effective on or before each ride date in Cycling FTP settings.",
      ),
    ).toBeTruthy();
    const link = screen.getByRole("link", { name: "Open Cycling FTP settings" });
    expect(link.getAttribute("href")).toBe("/settings?tab=models-units&section=cycling-ftp");
    expect(screen.queryByText("More training data is needed")).toBeNull();
    expect(screen.queryByText("No training load data")).toBeNull();
    expect(
      screen.getByText(
        "The chart uses rides from before the selected range, so the count may include earlier rides.",
      ),
    ).toBeTruthy();
  });

  it("puts the FTP settings link immediately under the FTP instruction, before other reasons", () => {
    const { container } = render(
      <PmcChart
        data={[]}
        trainingLoadWarning={{
          totalCount: 3,
          missingPowerCount: 1,
          missingFtpCount: 1,
          otherCount: 1,
        }}
      />,
    );
    const text = container.textContent ?? "";
    const ftpIndex = text.indexOf(
      "1 ride has power but no functional threshold power (FTP) for its ride date.",
    );
    const linkIndex = text.indexOf("Open Cycling FTP settings");
    const powerIndex = text.indexOf("1 ride is missing usable power data.");
    expect(ftpIndex).toBeGreaterThanOrEqual(0);
    expect(linkIndex).toBeGreaterThan(ftpIndex);
    expect(powerIndex).toBeGreaterThan(linkIndex);
  });

  it("renders the warning once instead of alongside a chart", () => {
    render(
      <PmcChart
        data={[{ date: "2026-01-01", load: 10, ctl: 42, atl: 50, tsb: -8 }]}
        trainingLoadWarning={{
          totalCount: 1,
          missingPowerCount: 0,
          missingFtpCount: 1,
          otherCount: 0,
        }}
      />,
    );
    expect(screen.getAllByText("Training load unavailable for 1 ride")).toHaveLength(1);
    expect(screen.queryByTestId("training-chart")).toBeNull();
  });

  it("renders a singular missing-power warning without an FTP link", () => {
    render(
      <PmcChart
        data={[]}
        trainingLoadWarning={{
          totalCount: 1,
          missingPowerCount: 1,
          missingFtpCount: 0,
          otherCount: 0,
        }}
      />,
    );
    expect(screen.getByText("Training load unavailable for 1 ride")).toBeTruthy();
    expect(
      screen.getByText(
        "1 ride is missing usable power data. Check whether the original recordings include power in watts.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open Cycling FTP settings" })).toBeNull();
  });
});
