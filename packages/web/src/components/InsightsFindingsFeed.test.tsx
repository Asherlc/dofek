// @vitest-environment jsdom
import { bodyTrendFinding, mixedDashboard } from "@dofek/format/insights-findings-fixtures";
import { UnitConverter } from "@dofek/format/units";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InsightsFindingsFeed } from "./InsightsFindingsFeed.tsx";
import {
  hrvAnomalyFinding,
  insightsFindingsFixture,
  strengthFinding,
} from "./insights-findings-fixture.ts";

const findings = insightsFindingsFixture;
const units = new UnitConverter("metric");

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
}));

vi.mock("../lib/unitContext.ts", () => ({
  useUnitConverter: () => new UnitConverter("metric"),
}));

afterEach(cleanup);

describe("InsightsFindingsFeed", () => {
  it("shows the dashboard cards and discloses the comparison on demand", () => {
    render(
      <InsightsFindingsFeed
        findings={[hrvAnomalyFinding, bodyTrendFinding]}
        units={units}
        locale="en-US"
        evaluation={{ evaluatedAt: "2026-11-30T02:30:00Z", timezone: "America/Los_Angeles" }}
      />,
    );
    expect(screen.getByRole("heading", { name: "Current findings" })).toBeTruthy();
    expect(screen.getByText("As of Nov 29")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Overnight" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Recent changes" })).toBeTruthy();
    const card = screen.getByRole("article", { name: "Trend weight" });
    expect(within(card).getByText("+4.0")).toBeTruthy();
    const trigger = within(card).getByText("View comparison");
    expect(trigger.closest("details")).not.toHaveAttribute("open");
    fireEvent.click(trigger);
    expect(trigger.closest("details")).toHaveAttribute("open");
    expect(within(card).getByText("28 measurements")).toBeVisible();
  });

  it("renders a single heading and one evidence sentence per finding", () => {
    render(<InsightsFindingsFeed findings={findings} units={units} locale="en-US" />);
    const feed = screen.getByRole("region", { name: "Current findings" });
    const sleep = within(feed).getByRole("article", { name: "Sleep duration changed" });
    expect(within(sleep).getByRole("heading", { name: "Sleep duration changed" })).toBeTruthy();
    expect(within(sleep).getByText(/Typically 8 hours across 7 nights/)).toBeTruthy();
    expect(within(sleep).queryByText("Sleep duration changed:")).toBeNull();
    expect(within(feed).getByRole("heading", { name: "Sleep onset changed" })).toBeTruthy();
    expect(within(feed).getByRole("heading", { name: "Climbing volume increased" })).toBeTruthy();
  });

  it("renders the shared body trend evidence with its dated periods", () => {
    render(<InsightsFindingsFeed findings={[bodyTrendFinding]} units={units} locale="en-US" />);
    const card = screen.getByRole("article", { name: "Trend weight" });
    expect(within(card).getByRole("heading", { name: "Trend weight" })).toBeTruthy();
    expect(within(card).getByText(/84\.0 kg across Nov 16–Nov 29/)).toBeTruthy();
    expect(within(card).getByText(/up 4\.0 kg/)).toBeTruthy();
  });

  it("labels only grouped comparisons by method, not single findings", () => {
    render(<InsightsFindingsFeed findings={findings} units={units} locale="en-US" />);
    const card = screen.getByRole("article", { name: "Heart rate variability" });
    expect(within(card).getByText("Daily check:")).toBeTruthy();
    expect(within(card).getByText("Health status:")).toBeTruthy();
    expect(within(card).queryByText("Heart rate variability change:")).toBeNull();
    expect(within(card).getAllByText(/42\.0 ms on 2026-04-18; typical 60\.0 ms/)).toHaveLength(2);
    expect(within(card).getByText(/outside your usual range/)).toBeTruthy();
  });

  it("uses the existing strength status card and summary without repeating the badge", () => {
    render(<InsightsFindingsFeed findings={findings} units={units} locale="en-US" />);
    const status = screen.getByRole("region", { name: "Training progression status" });
    expect(within(status).getByRole("heading", { name: "Bench press · Barbell" })).toBeTruthy();
    expect(within(status).getAllByText("Ready to progress")).toHaveLength(1);
    expect(within(status).getByText("More reps at the same weight")).toBeTruthy();
    expect(within(status).getByRole("link", { name: "Open Strength" })).toHaveAttribute(
      "href",
      "/training/strength",
    );
  });

  it("keeps dated recorded sets behind a disclosure through the feed", () => {
    render(<InsightsFindingsFeed findings={[strengthFinding]} units={units} locale="en-US" />);
    const status = screen.getByRole("region", { name: "Training progression status" });
    expect(within(status).queryByText(/Nov 20, 2026/)).toBeNull();
    fireEvent.click(within(status).getByText("See recorded sets"));
    expect(within(status).getByText(/Nov 20, 2026 · 10 reps at/)).toBeTruthy();
  });

  it("has an explicit empty state that can be omitted", () => {
    const { unmount } = render(
      <InsightsFindingsFeed findings={[]} units={units} emptyLabel="Nothing to show" />,
    );
    expect(screen.getByRole("region", { name: "Current findings" }).textContent).toContain(
      "Nothing to show",
    );
    unmount();
    render(<InsightsFindingsFeed findings={[]} units={units} showEmpty={false} />);
    expect(screen.queryByRole("region", { name: "Current findings" })).toBeNull();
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
    expect(screen.getByText("Typical 68 ms")).toBeTruthy();
    expect(screen.getByText("1.8°F above typical")).toBeTruthy();
    expect(screen.getByText(/8 pts/)).toBeTruthy();
    expect(screen.getByText(/11:45 PM → 12:15 AM/)).toBeTruthy();
    const toggle = screen.getByLabelText("View comparisons for Heart rate variability");
    expect(toggle).toHaveTextContent("2 comparisons");
    fireEvent.click(toggle);
    expect(toggle.closest("details")).toHaveAttribute("open");
    expect(screen.getByText("Daily check")).toBeTruthy();
    expect(
      within(screen.getByRole("article", { name: "Heart rate variability" })).getByText(
        "Health status",
      ),
    ).toBeVisible();
    expect(screen.getByText(/typical 63 ms/i)).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.closest("details")).not.toHaveAttribute("open");
  });
});
