/** @vitest-environment jsdom */

import { climbingBestOnsightFixture } from "@dofek/training/fixtures/climbing-best-onsight";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { demonstratedGradeFixture } from "../../components/climbing-demonstrated-grade-fixture.ts";
import { climbingProgressionFixture } from "../../components/climbing-progression-test-helpers.ts";
import { climbingStrengthsFixture } from "../../components/climbing-strengths-fixtures.ts";

const gradeProgressionQuery = vi.hoisted(() => vi.fn());
const demonstratedGradeQuery = vi.hoisted(() => vi.fn());
const volumeByGradeQuery = vi.hoisted(() => vi.fn());
const hangboardingSummaryQuery = vi.hoisted(() => vi.fn());
const locationMapQuery = vi.hoisted(() => vi.fn());
const strengthsQuery = vi.hoisted(() => vi.fn());
const bestOnsightQuery = vi.hoisted(() => vi.fn());
const bestOnsightRefetch = vi.hoisted(() => vi.fn());
const findingsQuery = vi.hoisted(() => vi.fn());
const findingsRefetch = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const trainingDaysState = vi.hoisted<{ days: number | null }>(() => ({ days: 90 }));
const queryDate = vi.hoisted(() => ({ value: "2026-10-26" }));
const displayWait = vi.hoisted(() => vi.fn());

vi.mock("../../hooks/useDisplayWait.ts", () => ({ useDisplayWait: displayWait }));

vi.mock("../../hooks/useTodayQueryDate.ts", () => ({ useTodayQueryDate: () => queryDate.value }));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => () => null,
}));

vi.mock("../../lib/trainingDaysContext.ts", () => ({
  useTrainingDays: () => trainingDaysState,
}));

vi.mock("../../components/ClimbingGradeProgressionChart.tsx", () => ({
  ClimbingGradeProgressionChart: () => <div>Grade Progression component</div>,
}));

vi.mock("../../components/ClimbingVolumeByGradeChart.tsx", () => ({
  ClimbingVolumeByGradeChart: () => <div>Volume by Grade component</div>,
}));

vi.mock("../../components/ClimbingLocationMap.tsx", () => ({
  ClimbingLocationMap: ({ data, loading }: { data?: unknown; loading?: boolean }) => (
    <div>
      {data
        ? "Cached climbing locations"
        : loading
          ? "Loading climbing locations"
          : "Empty climbing locations"}
    </div>
  ),
}));

vi.mock("../../components/HangboardingSummary.tsx", () => ({
  HangboardingSummary: () => <div>Hangboarding Summary component</div>,
}));

vi.mock("../../components/QueryStatePanel.tsx", () => ({
  QueryStatePanel: ({ error, variant }: { error?: Error | null; variant?: string }) => (
    <div>
      {error ? `Error: ${error.message}` : variant === "loading" ? "Loading data." : "Query state"}
    </div>
  ),
}));

vi.mock("../../components/ChartDescriptionTooltip.tsx", () => ({
  ChartDescriptionTooltip: () => null,
}));

vi.mock("../../pages/ProviderRecordDetail.tsx", () => ({
  ProviderRecordDetail: ({
    input,
    onClose,
  }: {
    input: { providerId: string; dataType: string; recordId: string };
    onClose: () => void;
  }) => (
    <div role="dialog" aria-label="Climb detail">
      <span data-testid="record-detail-input">{JSON.stringify(input)}</span>
      <button type="button" onClick={onClose}>
        Close detail
      </button>
    </div>
  ),
}));

vi.mock("../../lib/unitContext.ts", () => ({
  useUnitConverter: () => ({ system: "metric" }),
}));

vi.mock("../../components/InsightsFindingsFeed.tsx", () => ({
  InsightsFindingsFeed: ({
    findings,
    showEmpty,
  }: {
    findings: Array<{ id: string; kind: string }>;
    showEmpty?: boolean;
  }) => (
    <section aria-label="Current findings">
      {showEmpty ? "No current findings." : null}
      {findings.map((finding) => (
        <p key={finding.id}>Finding: {finding.kind}</p>
      ))}
    </section>
  ),
}));

vi.mock("../../lib/trpc.ts", () => ({
  trpc: {
    insights: { findings: { useQuery: findingsQuery } },
    climbing: {
      gradeProgressionV2: { useQuery: gradeProgressionQuery },
      demonstratedGrade: { useQuery: demonstratedGradeQuery },
      volumeByGrade: { useQuery: volumeByGradeQuery },
      bestOnsight: { useQuery: bestOnsightQuery },
      volumeOverTime: {
        useQuery: () => ({ data: [], isLoading: false, isFetching: false, error: null }),
      },
      hangboardingSummary: { useQuery: hangboardingSummaryQuery },
      locationMap: { useQuery: locationMapQuery },
      strengths: { useQuery: strengthsQuery },
    },
  },
}));

async function importClimbingTab() {
  const mod = await import("./climbing.tsx");
  return mod.ClimbingTab;
}

describe("ClimbingTab", () => {
  it("tracks climbing strengths while loading", async () => {
    const queryState = {
      data: undefined,
      isLoading: true,
      isFetching: true,
      error: null,
    };
    strengthsQuery.mockReturnValue(queryState);
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);
    expect(displayWait).toHaveBeenCalledWith("climbing-strengths", queryState, false);
  });

  it("shows an attempt finding independently of the volume finding", async () => {
    findingsQuery.mockReturnValue({
      data: {
        evaluatedAt: "2026-10-26T12:00:00.000Z",
        findings: [{ id: "climbing_attempts", kind: "climbing_attempts", category: "climbing" }],
      },
      error: null,
      refetch: findingsRefetch,
    });
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);
    const volumeSection = screen
      .getByRole("heading", { name: "Climbing Volume" })
      .closest("section");
    if (!volumeSection) throw new Error("Missing volume section");
    expect(within(volumeSection).getByText("Finding: climbing_attempts")).toBeVisible();
    expect(within(volumeSection).queryByText("Finding: climbing_volume")).toBeNull();
    expect(findingsQuery.mock.lastCall?.[0]).toEqual({ category: "climbing" });
  });

  it("keeps cached findings across filter changes and clears them on refresh", async () => {
    findingsQuery.mockReturnValue({
      data: {
        evaluatedAt: "2026-10-26T12:00:00.000Z",
        findings: [{ id: "climbing_volume", kind: "climbing_volume", category: "climbing" }],
      },
      error: null,
      refetch: findingsRefetch,
    });
    const ClimbingTab = await importClimbingTab();
    const { rerender } = render(<ClimbingTab />);
    const volumeSection = screen
      .getByRole("heading", { name: "Climbing Volume" })
      .closest("section");
    if (!volumeSection) throw new Error("Missing volume section");
    expect(within(volumeSection).getByText("Finding: climbing_volume")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "All climbing" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Lead" }));
    trainingDaysState.days = 30;
    rerender(<ClimbingTab />);
    expect(findingsQuery.mock.calls.every(([input]) => input?.category === "climbing")).toBe(true);
    expect(findingsQuery.mock.lastCall?.[1]).toMatchObject({ refetchOnWindowFocus: true });
    expect(within(volumeSection).getByText("Finding: climbing_volume")).toBeVisible();

    findingsQuery.mockReturnValue({
      data: { evaluatedAt: "2026-10-26T12:00:00.000Z", findings: [] },
      error: null,
      refetch: findingsRefetch,
    });
    rerender(<ClimbingTab />);
    expect(within(volumeSection).queryByText("Finding: climbing_volume")).toBeNull();
    expect(within(volumeSection).queryByText("No current findings.")).toBeNull();
  });

  it("keeps cached findings visible during a failed refresh", async () => {
    const data = {
      evaluatedAt: "2026-10-26T12:00:00.000Z",
      findings: [{ id: "climbing_volume", kind: "climbing_volume", category: "climbing" }],
    };
    findingsQuery.mockReturnValue({
      data,
      isFetching: true,
      error: null,
      refetch: findingsRefetch,
    });
    const ClimbingTab = await importClimbingTab();
    const { rerender } = render(<ClimbingTab />);
    expect(screen.getByText("Finding: climbing_volume")).toBeVisible();

    findingsQuery.mockReturnValue({
      data,
      error: new Error("Climbing time unavailable"),
      refetch: findingsRefetch,
    });
    rerender(<ClimbingTab />);
    expect(screen.getByText("Error: Climbing time unavailable")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Climbing Volume" })).toBeVisible();
    expect(screen.getByText("Finding: climbing_volume")).toBeVisible();
  });

  it("keeps the refresh status space and selected strengths view through polling cycles", async () => {
    const queryState = {
      data: { ...climbingStrengthsFixture, enrichmentPending: true },
      isLoading: false,
      isFetching: true,
      error: null,
    };
    strengthsQuery.mockReturnValue(queryState);
    const ClimbingTab = await importClimbingTab();
    const { rerender } = render(<ClimbingTab />);
    expect(displayWait).toHaveBeenCalledWith("climbing-strengths", queryState, true);
    const status = screen.getByText("Updating climbing…");
    fireEvent.click(screen.getByRole("button", { name: "Progress" }));

    for (const isFetching of [false, true, false]) {
      queryState.isFetching = isFetching;
      rerender(<ClimbingTab />);
      expect(status).toBeInTheDocument();
      expect(status).toHaveClass("min-h-4");
      expect(status.textContent).toBe(isFetching ? "Updating climbing…" : "");
      expect(screen.getByRole("button", { name: "Progress" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    }
  });
  it("requests area metadata initially, toggles its query and polls only pending enrichment", async () => {
    strengthsQuery.mockReturnValue({
      data: climbingStrengthsFixture,
      isLoading: false,
      error: null,
    });
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);
    expect(strengthsQuery.mock.lastCall?.[0].includeAreaMetadata).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Include area metadata" }));
    expect(strengthsQuery.mock.lastCall?.[0].includeAreaMetadata).toBe(false);
    const options = strengthsQuery.mock.lastCall?.[1];
    expect(options.refetchInterval({ state: { data: { enrichmentPending: true } } })).toBe(1500);
    expect(options.refetchInterval({ state: { data: { enrichmentPending: false } } })).toBe(false);
    expect(options.placeholderData(climbingStrengthsFixture)).toBe(climbingStrengthsFixture);
  });
  it("anchors the strengths query to today's date and renews its input when the date changes", async () => {
    const ClimbingTab = await importClimbingTab();
    const { rerender } = render(<ClimbingTab />);
    expect(strengthsQuery).toHaveBeenLastCalledWith(
      { days: 90, endDate: "2026-10-26", includeAreaMetadata: true, responseVersion: 2 },
      expect.any(Object),
    );
    queryDate.value = "2026-10-27";
    rerender(<ClimbingTab />);
    expect(strengthsQuery).toHaveBeenLastCalledWith(
      { days: 90, endDate: "2026-10-27", includeAreaMetadata: true, responseVersion: 2 },
      expect.any(Object),
    );
    expect(gradeProgressionQuery).toHaveBeenLastCalledWith({ days: 90 }, expect.any(Object));
  });
  it("retains strengths and shows their refresh error while forwarding filters", async () => {
    strengthsQuery.mockReturnValue({
      data: climbingStrengthsFixture,
      isLoading: false,
      isFetching: true,
      error: new Error("Reconnect strengths provider"),
    });
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);
    expect(screen.getByText("Error: Reconnect strengths provider")).toBeVisible();
    const section = screen.getByRole("heading", { name: "Climbing Strengths" }).closest("section");
    if (!section) throw new Error("Missing strengths section");
    fireEvent.click(within(section).getByText("Exact values"));
    expect(
      within(section).getByRole("button", { name: /^Vertical · Sent 13 of 21 climbs/ }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.click(screen.getByRole("button", { name: "More filters" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "All climbing" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Lead" }));
    expect(strengthsQuery).toHaveBeenLastCalledWith(
      {
        days: 90,
        endDate: "2026-10-26",
        includeAreaMetadata: true,
        responseVersion: 2,
        types: ["lead"],
      },
      expect.any(Object),
    );
  });
  it("shows initial strengths errors without an empty substitute", async () => {
    strengthsQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error("Strengths unavailable"),
    });
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);
    expect(screen.getByText("Error: Strengths unavailable")).toBeVisible();
    expect(screen.queryByText("No recorded climbing strengths in this period.")).toBeNull();
  });
  it("keeps a cached location map above the grade chart while refresh errors remain visible", async () => {
    locationMapQuery.mockReturnValue({
      data: { bounds: null, nodes: [] },
      isLoading: false,
      isFetching: true,
      error: new Error("Reconnect the location provider"),
    });
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);
    const map = screen.getByText("Cached climbing locations");
    const chart = screen.getByText("Grade Progression component");
    expect(map.compareDocumentPosition(chart) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("Error: Reconnect the location provider")).toBeVisible();
    expect(screen.getByText("Updating climbing…")).toHaveAttribute("role", "status");
    expect(locationMapQuery).toHaveBeenCalledWith(
      { days: 90 },
      expect.objectContaining({ placeholderData: expect.any(Function) }),
    );
  });

  it("shows initial map errors without an empty-state substitute", async () => {
    locationMapQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error("Climbing locations unavailable"),
    });
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);
    expect(screen.getByText("Error: Climbing locations unavailable")).toBeVisible();
    expect(screen.queryByText("Empty climbing locations")).toBeNull();
  });
  it("shows actionable refresh errors alongside retained charts", async () => {
    gradeProgressionQuery.mockReturnValue({
      data: climbingProgressionFixture(),
      isLoading: false,
      error: new Error("Reconnect the climbing provider"),
    });
    volumeByGradeQuery.mockReturnValue({
      data: [],
      isLoading: false,
      error: new Error("Climbing grade query unavailable"),
    });
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);
    expect(screen.getByText("Grade Progression component")).toBeTruthy();
    expect(screen.getByText("Volume by Grade component")).toBeTruthy();
    expect(screen.getByText("Error: Reconnect the climbing provider")).toBeTruthy();
    expect(screen.getByText("Error: Climbing grade query unavailable")).toBeTruthy();
  });
  it("keeps filters collapsed and applies independent selections with removable chips", async () => {
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    const toggle = screen.getByRole("button", { name: "More filters" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("group", { name: "Protection used" })).toBeNull();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("checkbox", { name: "All climbing" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Lead" }));
    const protection = within(screen.getByRole("group", { name: "Protection used" }));
    fireEvent.click(protection.getByRole("checkbox", { name: "All" }));
    fireEvent.click(protection.getByRole("checkbox", { name: "Trad" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Indoor" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Unknown setting" }));
    expect(volumeByGradeQuery).toHaveBeenLastCalledWith(
      { days: 90, types: ["lead"], protectionUsed: ["trad"], setting: ["outdoor"] },
      expect.any(Object),
    );
    expect(locationMapQuery).toHaveBeenLastCalledWith(
      { days: 90, types: ["lead"], protectionUsed: ["trad"], setting: ["outdoor"] },
      expect.any(Object),
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove Protection used: Trad filter" }));
    expect(gradeProgressionQuery).toHaveBeenLastCalledWith(
      { days: 90, types: ["lead"], setting: ["outdoor"] },
      expect.any(Object),
    );
  });
  it("preserves explicit false and null solo values in server requests", async () => {
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.click(screen.getByRole("button", { name: "More filters" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "All climbing" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Lead" }));
    const solo = within(screen.getByRole("group", { name: "Solo status" }));
    fireEvent.click(solo.getByRole("checkbox", { name: "All" }));
    fireEvent.click(solo.getByRole("checkbox", { name: "With a belayer" }));
    expect(gradeProgressionQuery).toHaveBeenLastCalledWith(
      { days: 90, types: ["lead"], solo: [false] },
      expect.any(Object),
    );
    fireEvent.click(solo.getByRole("checkbox", { name: "Unknown" }));
    expect(gradeProgressionQuery).toHaveBeenLastCalledWith(
      { days: 90, types: ["lead"], solo: [false, null] },
      expect.any(Object),
    );
    fireEvent.click(solo.getByRole("checkbox", { name: "All" }));
    expect(gradeProgressionQuery).toHaveBeenLastCalledWith(
      { days: 90, types: ["lead"] },
      expect.any(Object),
    );
  });
  beforeEach(() => {
    displayWait.mockReset();
    findingsQuery.mockReset().mockReturnValue({
      data: undefined,
      isLoading: false,
      error: null,
      refetch: findingsRefetch,
    });
    findingsRefetch.mockReset().mockResolvedValue(undefined);
    strengthsQuery.mockReset();
    strengthsQuery.mockReturnValue({ data: undefined, isLoading: false, error: null });
    gradeProgressionQuery.mockReset();
    demonstratedGradeQuery.mockReset();
    demonstratedGradeQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetching: false,
      error: null,
    });
    volumeByGradeQuery.mockReset();
    hangboardingSummaryQuery.mockReset();
    locationMapQuery.mockReset();
    bestOnsightQuery.mockReset().mockReturnValue({
      data: undefined,
      isLoading: false,
      error: null,
      refetch: bestOnsightRefetch,
    });
    bestOnsightRefetch.mockReset().mockResolvedValue(undefined);
    trainingDaysState.days = 90;
    queryDate.value = "2026-10-26";
    gradeProgressionQuery.mockReturnValue({ data: null, isLoading: false, error: null });
    volumeByGradeQuery.mockReturnValue({ data: [], isLoading: false, error: null });
    hangboardingSummaryQuery.mockReturnValue({ data: undefined, isLoading: false, error: null });
    locationMapQuery.mockReturnValue({
      data: { bounds: null, nodes: [] },
      isLoading: false,
      error: null,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("queries the climbing router for charts and hangboarding", async () => {
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);

    expect(gradeProgressionQuery).toHaveBeenCalledWith({ days: 90 }, expect.any(Object));
    expect(demonstratedGradeQuery).toHaveBeenCalledWith(
      { endDate: "2026-10-26", filters: {} },
      expect.objectContaining({ placeholderData: expect.any(Function) }),
    );
    expect(strengthsQuery).toHaveBeenCalledWith(
      { days: 90, endDate: "2026-10-26", includeAreaMetadata: true, responseVersion: 2 },
      expect.objectContaining({ placeholderData: expect.any(Function) }),
    );
    expect(volumeByGradeQuery).toHaveBeenCalledWith({ days: 90 }, expect.any(Object));
    expect(hangboardingSummaryQuery).toHaveBeenCalledWith({ days: 90 }, expect.any(Object));
  });

  it("omits days when the selected training range is all time", async () => {
    trainingDaysState.days = null;

    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);

    expect(gradeProgressionQuery).toHaveBeenCalledWith({}, expect.any(Object));
    expect(volumeByGradeQuery).toHaveBeenCalledWith({}, expect.any(Object));
    expect(hangboardingSummaryQuery).toHaveBeenCalledWith({}, expect.any(Object));
    expect(locationMapQuery).toHaveBeenCalledWith({}, expect.any(Object));
    expect(strengthsQuery).toHaveBeenCalledWith(
      { days: null, endDate: "2026-10-26", includeAreaMetadata: true, responseVersion: 2 },
      expect.any(Object),
    );
  });

  it("anchors demonstrated grade to today and current filters, independent of chart days", async () => {
    demonstratedGradeQuery.mockReturnValue({
      data: demonstratedGradeFixture,
      isLoading: false,
      isFetching: false,
      error: null,
    });
    const ClimbingTab = await importClimbingTab();
    const { rerender } = render(<ClimbingTab />);
    expect(demonstratedGradeQuery).toHaveBeenLastCalledWith(
      { endDate: "2026-10-26", filters: {} },
      expect.any(Object),
    );

    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "All climbing" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Lead" }));
    trainingDaysState.days = null;
    rerender(<ClimbingTab />);
    expect(demonstratedGradeQuery).toHaveBeenLastCalledWith(
      { endDate: "2026-10-26", filters: { types: ["lead"] } },
      expect.any(Object),
    );
    expect(gradeProgressionQuery).toHaveBeenLastCalledWith({ types: ["lead"] }, expect.any(Object));
  });

  it("keeps demonstrated grades visible beside their refresh error", async () => {
    demonstratedGradeQuery.mockReturnValue({
      data: demonstratedGradeFixture,
      isLoading: false,
      isFetching: true,
      error: new Error("Demonstrated grades unavailable"),
    });
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);
    const section = screen.getByRole("heading", { name: "Grade Progression" }).closest("section");
    if (!section) throw new Error("Missing grade progression section");
    expect(within(section).getByRole("heading", { name: "Demonstrated grade" })).toBeVisible();
    expect(within(section).getByText(/Demonstrated grades unavailable/)).toBeVisible();
    expect(
      within(section).getByRole("button", { name: "Indoor bouldering, V5, 3 climbs" }),
    ).toBeVisible();
  });

  it("renders climbing charts and hangboarding", async () => {
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);

    expect(screen.getByText("Grade Progression")).toBeTruthy();
    expect(screen.getByText("Volume by Grade")).toBeTruthy();
    expect(screen.getByText("Hangboarding")).toBeTruthy();
  });

  it("shows an error only for the failing section", async () => {
    volumeByGradeQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error("Volume query failed"),
    });

    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);

    expect(screen.getByText("Error: Volume query failed")).toBeTruthy();
    expect(screen.queryByText("Error: Grade query failed")).toBeNull();
    expect(screen.getByText("Grade Progression component")).toBeTruthy();
  });

  it("keeps empty cached section data visible during refetch errors", async () => {
    gradeProgressionQuery.mockReturnValue({
      data: null,
      isLoading: false,
      error: new Error("Grade query failed"),
    });

    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);

    expect(screen.getByText("Error: Grade query failed")).toBeTruthy();
    expect(screen.getByText("Grade Progression component")).toBeTruthy();
  });

  it("keeps stale cached section data visible during refetch errors", async () => {
    gradeProgressionQuery.mockReturnValue({
      data: climbingProgressionFixture(),
      isLoading: false,
      error: new Error("Grade query failed"),
    });

    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);

    expect(screen.getByText("Error: Grade query failed")).toBeTruthy();
    expect(screen.getByText("Grade Progression component")).toBeTruthy();
  });

  it("refetches only the annual onsight result when the query date advances at midnight", async () => {
    const ClimbingTab = await importClimbingTab();
    const view = render(<ClimbingTab />);

    expect(bestOnsightRefetch).not.toHaveBeenCalled();
    view.rerender(<ClimbingTab />);
    expect(bestOnsightRefetch).not.toHaveBeenCalled();

    queryDate.value = "2026-10-27";
    view.rerender(<ClimbingTab />);

    expect(bestOnsightRefetch).toHaveBeenCalledTimes(1);
    expect(bestOnsightQuery.mock.calls.every(([input]) => input === undefined)).toBe(true);
    expect(bestOnsightQuery.mock.lastCall?.[1]).toMatchObject({
      placeholderData: expect.any(Function),
    });
    expect(strengthsQuery).toHaveBeenLastCalledWith(
      { days: 90, endDate: "2026-10-27", includeAreaMetadata: true, responseVersion: 2 },
      expect.any(Object),
    );
  });

  it("schedules climbing findings refresh by account timezone and keeps focus refetch", async () => {
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);
    expect(findingsQuery).toHaveBeenCalledWith(
      { category: "climbing" },
      expect.objectContaining({
        refetchOnWindowFocus: true,
        refetchInterval: expect.any(Function),
      }),
    );
  });

  it("queries the annual onsight result independently of filters and period", async () => {
    const ClimbingTab = await importClimbingTab();
    const view = render(<ClimbingTab />);
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "All climbing" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Lead" }));
    trainingDaysState.days = 7;
    view.rerender(<ClimbingTab />);

    expect(bestOnsightQuery.mock.calls.length).toBeGreaterThan(0);
    expect(bestOnsightQuery.mock.calls.every(([input]) => input === undefined)).toBe(true);
    expect(bestOnsightQuery.mock.lastCall?.[1]).toMatchObject({
      placeholderData: expect.any(Function),
    });
    expect(volumeByGradeQuery.mock.lastCall?.[0]).toMatchObject({ days: 7, types: ["lead"] });
  });

  it("opens the selected onsight send in the existing viewer and closes back to the matrix", async () => {
    bestOnsightQuery.mockReturnValue({
      data: climbingBestOnsightFixture(),
      isLoading: false,
      error: null,
    });
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);
    expect(screen.getByRole("heading", { name: "Best recorded onsight" })).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "Climb detail" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "5.11a, open Gym Lead send" }));

    const dialog = screen.getByRole("dialog", { name: "Climb detail" });
    expect(within(dialog).getByTestId("record-detail-input")).toHaveTextContent(
      JSON.stringify({
        providerId: "kaya",
        dataType: "climbingLogEntries",
        recordId: "44444444-4444-4444-8444-000000000003",
      }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Close detail" }));
    expect(screen.queryByRole("dialog", { name: "Climb detail" })).toBeNull();
    expect(screen.getByRole("button", { name: "5.11a, open Gym Lead send" })).toBeVisible();
  });

  it("places the matrix with Grade Progression", async () => {
    bestOnsightQuery.mockReturnValue({
      data: climbingBestOnsightFixture(),
      isLoading: false,
      error: null,
    });
    const ClimbingTab = await importClimbingTab();
    render(<ClimbingTab />);

    const progression = screen.getByRole("heading", { name: "Grade Progression" });
    const matrix = screen.getByRole("heading", { name: "Best recorded onsight" });
    const volume = screen.getByRole("heading", { name: "Volume by Grade" });
    expect(
      progression.compareDocumentPosition(matrix) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(matrix.compareDocumentPosition(volume) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
