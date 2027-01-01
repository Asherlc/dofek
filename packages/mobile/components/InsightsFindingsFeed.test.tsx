/** @vitest-environment jsdom */
import { bodyTrendFinding, mixedDashboard } from "@dofek/format/insights-findings-fixtures";
import { UnitConverter } from "@dofek/format/units";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InsightsFindingsFeed } from "./InsightsFindingsFeed";
import {
  hrvAnomalyFinding,
  hrvDeviationFinding,
  readyStrengthFinding,
  sleepDurationFinding,
} from "./insights-findings-fixture";

const units = new UnitConverter("metric");

afterEach(cleanup);

describe("InsightsFindingsFeed", () => {
  it("shows dashboard findings with an accessible, initially closed comparison", () => {
    render(
      <InsightsFindingsFeed
        findings={[hrvAnomalyFinding, bodyTrendFinding]}
        units={units}
        locale="en-US"
        evaluation={{ evaluatedAt: "2026-11-30T02:30:00Z", timezone: "America/Los_Angeles" }}
      />,
    );
    expect(screen.getByText("As of Nov 29")).toBeTruthy();
    expect(screen.getByText("Overnight")).toBeTruthy();
    expect(screen.getByText("Recent changes")).toBeTruthy();
    expect(screen.getByText("Heart rate variability").getAttribute("role")).toBe("header");
    expect(screen.getByText("Trend weight").getAttribute("role")).toBe("header");
    expect(screen.getByLabelText("42 ms, lower than usual")).toBeTruthy();
    expect(screen.getByText("+4.0")).toBeTruthy();
    const trigger = screen.getByRole("button", { name: "View comparison for Trend weight" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("28 measurements")).toBeNull();
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("28 measurements")).toBeTruthy();
  });

  it("renders one heading and preserves server order", () => {
    render(
      <InsightsFindingsFeed findings={[sleepDurationFinding, hrvAnomalyFinding]} units={units} />,
    );
    expect(screen.getByRole("header", { name: "Current findings" })).toBeTruthy();
    expect(screen.getAllByRole("header")).toHaveLength(1);
    expect(screen.getByText("Sleep duration changed")).toBeTruthy();
    expect(screen.getByText(/Typically/)).toBeTruthy();
    expect(screen.queryByText(/Daily check/)).toBeNull();
  });

  it("renders the shared body trend evidence with its dated periods", () => {
    render(<InsightsFindingsFeed findings={[bodyTrendFinding]} units={units} locale="en-US" />);
    expect(screen.getByText("Trend weight")).toBeTruthy();
    expect(screen.getByText(/84\.0 kg across Nov 16–Nov 29/)).toBeTruthy();
    expect(screen.getByText(/up 4\.0 kg/)).toBeTruthy();
  });

  it("groups both status signals for one metric with separate method labels", () => {
    render(
      <InsightsFindingsFeed findings={[hrvAnomalyFinding, hrvDeviationFinding]} units={units} />,
    );
    expect(screen.getAllByText("Heart rate variability")).toHaveLength(1);
    expect(screen.getByText(/Daily check/)).toBeTruthy();
    expect(screen.getByText(/Health status/)).toBeTruthy();
  });

  it("reuses the qualified strength status card, evidence, and navigation", () => {
    const onOpenStrength = vi.fn();
    render(
      <InsightsFindingsFeed
        findings={[readyStrengthFinding]}
        units={units}
        onOpenStrength={onOpenStrength}
      />,
    );
    expect(screen.getByLabelText("Training status: Ready to progress")).toBeTruthy();
    expect(screen.getByText("Bench press · Barbell")).toBeTruthy();
    expect(screen.getByText("See recorded sets")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Strength" }));
    expect(onOpenStrength).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText("See recorded sets"));
    expect(screen.getByText(/10 reps/)).toBeTruthy();
  });

  it("suppresses the empty state on detail surfaces", () => {
    const { rerender } = render(<InsightsFindingsFeed findings={[]} units={units} />);
    expect(screen.getByText("No current findings.")).toBeTruthy();
    rerender(<InsightsFindingsFeed findings={[]} units={units} showEmpty={false} />);
    expect(screen.queryByText("No current findings.")).toBeNull();
  });

  it("shows one HRV card, both sources on demand, and the sleep comparison across midnight", () => {
    render(
      <InsightsFindingsFeed
        {...mixedDashboard}
        units={new UnitConverter("imperial")}
        locale="en-US"
      />,
    );
    expect(screen.getAllByText("Heart rate variability")).toHaveLength(1);
    expect(screen.getByText(/Typical 68 ms/)).toBeTruthy();
    expect(screen.getByText(/1\.8°F/)).toBeTruthy();
    expect(screen.getByText(/8 pts/)).toBeTruthy();
    expect(screen.getByText(/11:45 PM → 12:15 AM/)).toBeTruthy();
    // Both method labels are absent before opening
    expect(screen.queryByText("Daily check")).toBeNull();
    expect(screen.queryByText("Health status")).toBeNull();
    const toggle = screen.getByRole("button", {
      name: "View comparisons for Heart rate variability",
    });
    fireEvent.click(toggle);
    expect(screen.getByText("Daily check")).toBeTruthy();
    expect(screen.getByText("Health status")).toBeTruthy();
    expect(screen.getByText(/typical 63 ms/i)).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // Both method labels are absent again after closing
    expect(screen.queryByText("Daily check")).toBeNull();
    expect(screen.queryByText("Health status")).toBeNull();
  });
});
