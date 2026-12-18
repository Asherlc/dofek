/** @vitest-environment jsdom */

import { UnitConverter } from "@dofek/format/units";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { matchedLateWorkoutSleep } from "../components/late-workout-sleep-fixtures.ts";

type QueryResult<T> = {
  data: T | undefined;
  error: Error | null;
  isError: boolean;
  isLoading: boolean;
};

function queryResult<T>(data: T | undefined): QueryResult<T> {
  return { data, error: null, isError: false, isLoading: false };
}

const mocks = vi.hoisted(() => ({
  sleepList: vi.fn(),
  lateWorkouts: vi.fn(),
  latestStages: vi.fn(),
  stagesByDate: vi.fn(),
  insights: vi.fn(),
  findings: vi.fn(),
  processing: vi.fn(),
  useDisplayWait: vi.fn(),
}));

const queryDate = vi.hoisted(() => ({ value: "2026-03-31" }));

vi.mock("../lib/trpc.ts", () => ({
  trpc: {
    sleep: {
      list: { useQuery: mocks.sleepList },
      lateWorkouts: { useQuery: mocks.lateWorkouts },
      latestStages: { useQuery: mocks.latestStages },
      stagesByDate: { useQuery: mocks.stagesByDate },
    },
    insights: {
      compute: { useQuery: mocks.insights },
      findings: { useQuery: mocks.findings },
    },
    processing: { status: { useQuery: mocks.processing } },
  },
}));

vi.mock("../hooks/useTimeRangePreference.ts", () => ({
  useTimeRangePreference: () => ({ days: 30, setDays: vi.fn() }),
}));
vi.mock("../hooks/useTodayQueryDate.ts", () => ({ useTodayQueryDate: () => queryDate.value }));
vi.mock("../hooks/useProcessingStatus.ts", () => ({
  useProcessingStatus: () => mocks.processing(),
}));
vi.mock("../hooks/useDisplayWait.ts", () => ({
  useDisplayWait: mocks.useDisplayWait,
}));
vi.mock("../components/DofekChart.tsx", () => ({
  ChartRangeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("../components/PageLayout.tsx", () => ({
  PageLayout: ({
    children,
    headerChildren,
  }: {
    children: React.ReactNode;
    headerChildren: React.ReactNode;
  }) => (
    <main>
      {headerChildren}
      {children}
    </main>
  ),
}));
vi.mock("../components/PageSection.tsx", () => ({
  PageSection: ({ title, children }: { title: string; children: React.ReactNode }) => (
    <section aria-label={title}>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));
vi.mock("../components/TimeRangeSelector.tsx", () => ({
  TimeRangeSelector: ({ days }: { days: number }) => (
    <fieldset aria-label="Time range">
      <legend>Selected range: {days}d</legend>
    </fieldset>
  ),
}));
vi.mock("../components/ProcessingStatusWidget.tsx", () => ({
  ProcessingStatusWidget: ({ error }: { error: { message: string } | null }) =>
    error ? <p>{error.message}</p> : null,
}));
vi.mock("../components/SleepChart.tsx", () => ({
  SleepChart: ({ data }: { data: unknown[] }) => <p>Sleep rows: {data.length}</p>,
}));
vi.mock("../components/SleepDataSourcesTable.tsx", () => ({
  SleepDataSourcesTable: ({ rows }: { rows: Array<Record<string, unknown>> }) => (
    <p>Sources: {rows.map((row) => `${row.date}|${row.providerId}|${row.sourceName}`).join(",")}</p>
  ),
}));
vi.mock("../components/Hypnogram.tsx", () => ({ Hypnogram: () => <p>Hypnogram</p> }));
vi.mock("../lib/unitContext.ts", () => ({
  useUnitConverter: () => new UnitConverter("metric"),
}));
vi.mock("../components/InsightsFindingsFeed.tsx", () => ({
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
vi.mock("../components/CorrelationCard.tsx", () => ({
  CorrelationCard: ({ insight }: { insight: { id: string } }) => <p>Insight: {insight.id}</p>,
  CorrelationCardSkeleton: () => <p>Insight loading</p>,
}));

const sleepRow = {
  date: undefined,
  started_at: "2026-03-01T23:30:00.000Z",
  ended_at: "2026-03-02T07:00:00.000Z",
  timezone: "America/Los_Angeles",
  start_utc_offset_minutes: -480,
  end_utc_offset_minutes: -480,
  local_time_source: "provider_timezone",
  duration_minutes: 450,
  deep_minutes: 90,
  rem_minutes: 100,
  light_minutes: 230,
  awake_minutes: 30,
  efficiency_pct: 92,
  provider_id: "oura",
  source_name: "Oura Ring",
  source_providers: ["oura"],
  selected_session_id: "session-1",
  overlapping_sessions: [],
  staging_available: true,
};

describe("SleepPage", () => {
  beforeEach(() => {
    mocks.sleepList.mockReturnValue(queryResult([sleepRow]));
    mocks.latestStages.mockReturnValue(queryResult([]));
    mocks.stagesByDate.mockImplementation((input?: { date?: string }) =>
      queryResult({ date: input?.date ?? "2026-03-28", stages: [] }),
    );
    mocks.lateWorkouts.mockReturnValue(queryResult(undefined));
    mocks.insights.mockReturnValue(queryResult([]));
    mocks.findings.mockReturnValue(queryResult(undefined));
    queryDate.value = "2026-03-31";
    mocks.processing.mockReturnValue(queryResult(undefined));
  });

  it("passes a loading processing status to the visible wait tracker", async () => {
    const status = { ...queryResult(undefined), isLoading: true };
    mocks.processing.mockReturnValue(status);
    mocks.useDisplayWait.mockClear();
    const { SleepPage } = await import("./SleepPage.tsx");
    render(<SleepPage />);

    expect(mocks.useDisplayWait).toHaveBeenCalledWith("sleep-processing", status, false);
  });

  it("shows late workouts inside Sleep Insights without global correlations", async () => {
    const { SleepPage } = await import("./SleepPage.tsx");
    render(<SleepPage />);
    expect(
      within(screen.getByRole("region", { name: "Sleep Insights" })).getByText(
        "Late workouts & sleep",
      ),
    ).toBeTruthy();
    expect(mocks.lateWorkouts).toHaveBeenCalledWith(
      { days: 30, endDate: "2026-03-31" },
      {
        meta: { persist: false },
        staleTime: 0,
        refetchOnMount: "always",
        refetchOnWindowFocus: "always",
        refetchOnReconnect: "always",
      },
    );
  });

  it("shows sleep-category findings without an empty callout when none qualify", async () => {
    mocks.findings.mockReturnValue(
      queryResult({ evaluatedAt: "2026-03-31T12:00:00.000Z", timezone: "UTC", findings: [] }),
    );
    const { SleepPage } = await import("./SleepPage.tsx");
    render(<SleepPage />);
    expect(mocks.findings).toHaveBeenCalledWith(
      { category: "sleep" },
      expect.objectContaining({
        refetchOnWindowFocus: true,
        refetchInterval: expect.any(Function),
      }),
    );
    expect(screen.queryByText("No current findings.")).toBeNull();
  });

  it("renders sleep findings near the top, before the night stages", async () => {
    mocks.findings.mockReturnValue(
      queryResult({
        evaluatedAt: "2026-03-31T12:00:00.000Z",
        timezone: "UTC",
        findings: [{ id: "sleep_duration", kind: "sleep_duration" }],
      }),
    );
    const { SleepPage } = await import("./SleepPage.tsx");
    render(<SleepPage />);
    const findingsRegion = screen.getByRole("region", { name: "Current findings" });
    const stagesHeading = screen.getByRole("heading", { name: "Night’s Stages" });
    expect(
      findingsRegion.compareDocumentPosition(stagesHeading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText("Finding: sleep_duration")).toBeTruthy();
  });

  it("requires fresh authorization before showing late-workout evidence from the cache", async () => {
    const cached = {
      data: matchedLateWorkoutSleep,
      isFetchedAfterMount: false,
      isSuccess: true,
      fetchStatus: "idle",
      error: null,
    };
    mocks.lateWorkouts.mockReturnValue(cached);
    const { SleepPage } = await import("./SleepPage.tsx");
    const { rerender } = render(<SleepPage />);

    expect(screen.queryByRole("button", { name: "View nights" })).toBeNull();

    const fresh = { ...cached, isFetchedAfterMount: true };
    mocks.lateWorkouts.mockReturnValue(fresh);
    rerender(<SleepPage />);
    fireEvent.click(screen.getByRole("button", { name: "View nights" }));
    fireEvent.click(screen.getByRole("button", { name: /Nov 10/ }));
    expect(screen.getByText("Heart-rate samples are incomplete.")).toBeTruthy();

    mocks.lateWorkouts.mockReturnValue({ ...fresh, fetchStatus: "paused" });
    rerender(<SleepPage />);
    expect(screen.queryByText("Heart-rate samples are incomplete.")).toBeNull();
    expect(screen.getByText("Refreshing night evidence…")).toBeTruthy();

    mocks.lateWorkouts.mockReturnValue({
      ...fresh,
      isSuccess: false,
      error: new Error("Could not recheck sleep access."),
    });
    rerender(<SleepPage />);
    expect(screen.getByText("Could not recheck sleep access.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /nights$/ })).toBeNull();

    mocks.lateWorkouts.mockReturnValue(fresh);
    rerender(<SleepPage />);
    expect(screen.getByText("Heart-rate samples are incomplete.")).toBeTruthy();
  });

  it("maps canonical sleep rows and shows only usable sleep insights", async () => {
    mocks.insights.mockReturnValue(
      queryResult([
        { id: "sleep-effect", metric: "sleep duration", confidence: "high", effectSize: 0.3 },
        { id: "training-effect", metric: "training load", confidence: "high", effectSize: 0.8 },
        {
          id: "insufficient-effect",
          metric: "REM sleep",
          confidence: "insufficient",
          effectSize: 0.5,
        },
      ]),
    );
    const { SleepPage } = await import("./SleepPage.tsx");

    render(<SleepPage />);

    expect(screen.getByText("Sleep rows: 1")).toBeTruthy();
    expect(screen.getByText("Sources: 2026-03-01|oura|Oura Ring")).toBeTruthy();
    expect(screen.getByText("Insight: sleep-effect")).toBeTruthy();
    expect(screen.queryByText("Insight: training-effect")).toBeNull();
    expect(screen.queryByText("Insight: insufficient-effect")).toBeNull();
  });

  it("shows one notice when the night and trend queries fail with the same connection error", async () => {
    const message = "We couldn't reach the server. Check your connection and try again.";
    mocks.sleepList.mockReturnValue({
      ...queryResult(undefined),
      error: new Error(message),
      isError: true,
    });
    mocks.stagesByDate.mockReturnValue({
      ...queryResult(undefined),
      error: new Error(message),
      isError: true,
    });
    const { SleepPage } = await import("./SleepPage.tsx");

    const view = render(<SleepPage />);

    expect(screen.getAllByText(message)).toHaveLength(1);
    // A failed list query with no cached data must not render an empty chart
    // or a false empty sources table, while the range/timeline controls stay.
    expect(screen.queryByText("Sleep rows: 0")).toBeNull();
    expect(screen.queryByText("Sources:")).toBeNull();
    expect(screen.getByLabelText("Night date")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Time range" })).toBeTruthy();

    // A cached *empty* payload is still empty after the grouped offline refresh.
    mocks.sleepList.mockReturnValue({
      ...queryResult([]),
      error: new Error(message),
      isError: true,
    });
    view.unmount();
    render(<SleepPage />);

    expect(screen.getAllByText(message)).toHaveLength(1);
    expect(screen.queryByText("Sleep rows: 0")).toBeNull();
    expect(screen.queryByText("Sources:")).toBeNull();
    expect(screen.getByRole("group", { name: "Time range" })).toBeTruthy();
  });

  it("shows one notice when night, trend, insights, and processing all fail with the same connection error", async () => {
    const message = "We couldn't reach the server. Check your connection and try again.";
    mocks.sleepList.mockReturnValue({
      ...queryResult(undefined),
      error: new Error(message),
      isError: true,
    });
    mocks.stagesByDate.mockReturnValue({
      ...queryResult(undefined),
      error: new Error(message),
      isError: true,
    });
    mocks.insights.mockReturnValue({
      ...queryResult(undefined),
      error: new Error(message),
      isError: true,
    });
    mocks.processing.mockReturnValue({
      ...queryResult(undefined),
      error: new Error(message),
      isError: true,
    });
    const { SleepPage } = await import("./SleepPage.tsx");

    const view = render(<SleepPage />);

    expect(screen.getAllByText(message)).toHaveLength(1);
    expect(screen.queryByText("Sleep rows: 0")).toBeNull();
    expect(screen.queryByText("Sources:")).toBeNull();
    expect(screen.getByLabelText("Night date")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Time range" })).toBeTruthy();

    mocks.sleepList.mockReturnValue({
      ...queryResult([]),
      error: new Error(message),
      isError: true,
    });
    view.unmount();
    render(<SleepPage />);

    expect(screen.getAllByText(message)).toHaveLength(1);
    expect(screen.queryByText("Sleep rows: 0")).toBeNull();
    expect(screen.queryByText("Sources:")).toBeNull();
    expect(screen.getByRole("group", { name: "Time range" })).toBeTruthy();
  });

  it("keeps the cached chart and sources when the list shares the connection error", async () => {
    const message = "We couldn't reach the server. Check your connection and try again.";
    mocks.sleepList.mockReturnValue({
      ...queryResult([sleepRow]),
      error: new Error(message),
      isError: true,
    });
    mocks.stagesByDate.mockReturnValue({
      ...queryResult(undefined),
      error: new Error(message),
      isError: true,
    });
    const { SleepPage } = await import("./SleepPage.tsx");

    render(<SleepPage />);

    expect(screen.getAllByText(message)).toHaveLength(1);
    expect(screen.getByText("Sleep rows: 1")).toBeTruthy();
    expect(screen.getByText("Sources: 2026-03-01|oura|Oura Ring")).toBeTruthy();
  });

  it("groups insights and processing with the night failure when the trend fails distinctly", async () => {
    const message = "We couldn't reach the server. Check your connection and try again.";
    mocks.sleepList.mockReturnValue({
      ...queryResult(undefined),
      error: new Error("Sleep history unavailable"),
      isError: true,
    });
    mocks.stagesByDate.mockReturnValue({
      ...queryResult(undefined),
      error: new Error(message),
      isError: true,
    });
    mocks.insights.mockReturnValue({
      ...queryResult(undefined),
      error: new Error(message),
      isError: true,
    });
    mocks.processing.mockReturnValue({
      ...queryResult(undefined),
      error: new Error(message),
      isError: true,
    });
    const { SleepPage } = await import("./SleepPage.tsx");

    render(<SleepPage />);

    expect(screen.getAllByText(message)).toHaveLength(1);
    expect(screen.getByText("Sleep history unavailable")).toBeTruthy();
  });

  it("shows independent errors only where no cached result is available", async () => {
    mocks.sleepList.mockReturnValue({
      ...queryResult(undefined),
      error: new Error("Sleep history unavailable"),
      isError: true,
    });
    mocks.latestStages.mockReturnValue({
      ...queryResult(undefined),
      error: new Error("Latest stages unavailable"),
      isError: true,
    });
    mocks.stagesByDate.mockReturnValue({
      ...queryResult(undefined),
      error: new Error("Latest stages unavailable"),
      isError: true,
    });
    mocks.insights.mockReturnValue({
      ...queryResult(undefined),
      error: new Error("Sleep insights unavailable"),
      isError: true,
    });
    const { SleepPage } = await import("./SleepPage.tsx");

    render(<SleepPage />);

    for (const message of [
      "Sleep history unavailable",
      "Latest stages unavailable",
      "Sleep insights unavailable",
    ]) {
      expect(screen.getByText(message)).toBeTruthy();
    }
  });

  it("keeps cached results visible during background refresh errors", async () => {
    mocks.sleepList.mockReturnValue({
      ...queryResult([sleepRow]),
      error: new Error("Sleep history refresh failed"),
      isError: true,
    });
    mocks.latestStages.mockReturnValue({
      ...queryResult([{ stage: "deep" }]),
      error: new Error("Latest stages refresh failed"),
      isError: true,
    });
    mocks.stagesByDate.mockReturnValue({
      ...queryResult({ date: "2026-03-27", stages: [{ stage: "deep" }] }),
      error: new Error("Latest stages refresh failed"),
      isError: true,
    });
    mocks.insights.mockReturnValue({
      ...queryResult([
        { id: "sleep-effect", metric: "sleep", confidence: "high", effectSize: 0.3 },
      ]),
      error: new Error("Sleep insights refresh failed"),
      isError: true,
    });
    const { SleepPage } = await import("./SleepPage.tsx");

    render(<SleepPage />);

    expect(screen.getByText("Sleep rows: 1")).toBeTruthy();
    expect(screen.getByText("Hypnogram")).toBeTruthy();
    expect(screen.getByText("Refresh failed: Latest stages refresh failed")).toBeTruthy();
    expect(screen.getByText("Insight: sleep-effect")).toBeTruthy();
    expect(screen.getByText("Could not refresh sleep history")).toBeTruthy();
    expect(screen.getByText("Sleep history refresh failed")).toBeTruthy();
    expect(screen.getByText("Could not refresh sleep insights")).toBeTruthy();
    expect(screen.getByText("Sleep insights refresh failed")).toBeTruthy();
    expect(screen.queryByText("Latest stages refresh failed")).toBeNull();
  });

  it("uses the latest response date independently of trend range and orders the timeline above sources", async () => {
    mocks.stagesByDate.mockImplementation((input?: { date?: string }) =>
      queryResult({ date: input?.date ?? "2026-03-28", stages: [] }),
    );
    const { SleepPage } = await import("./SleepPage.tsx");

    render(<SleepPage />);

    expect(mocks.stagesByDate).toHaveBeenCalledWith(undefined);
    expect(screen.getByLabelText("Night date").getAttribute("value")).toBe("2026-03-28");
    expect(screen.getByRole("heading", { name: "Night’s Stages" })).toBeTruthy();
    const headings = screen.getAllByRole("heading").map((heading) => heading.textContent);
    expect(headings.indexOf("Night’s Stages")).toBeLessThan(headings.indexOf("Data Sources"));
  });

  it("makes Data Sources the last page section", async () => {
    const { SleepPage } = await import("./SleepPage.tsx");

    render(<SleepPage />);

    expect(screen.getAllByRole("region").at(-1)).toBe(
      screen.getByRole("region", { name: "Data Sources" }),
    );
  });

  it("keeps navigation available for empty or failed selected dates and requests the chosen day", async () => {
    mocks.stagesByDate.mockImplementation((input?: { date?: string }) =>
      input?.date === "2026-03-27"
        ? { ...queryResult(undefined), error: new Error("Stages unavailable"), isError: true }
        : queryResult({ date: input?.date ?? "2026-03-31", stages: [] }),
    );
    const { SleepPage } = await import("./SleepPage.tsx");

    render(<SleepPage />);
    const dateInput = screen.getByLabelText("Night date");
    expect(screen.getByRole("button", { name: "Previous day" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Next day" })).toBeDisabled();

    const { fireEvent } = await import("@testing-library/react");
    fireEvent.change(dateInput, { target: { value: "2026-03-27" } });

    expect(mocks.stagesByDate).toHaveBeenLastCalledWith({ date: "2026-03-27" });
    expect(screen.getByRole("button", { name: "Previous day" })).toBeEnabled();
  });

  it("places independently browsed night stages before the trend range grouped with the trend chart", async () => {
    const { SleepPage } = await import("./SleepPage.tsx");

    render(<SleepPage />);

    const nightStages = screen.getByRole("heading", { name: "Night’s Stages" });
    const trendRange = screen.getByRole("group", { name: "Time range" });
    const trendChartSection = screen.getByRole("region", { name: "Sleep Stages" });
    expect(
      nightStages.compareDocumentPosition(trendRange) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(trendChartSection.contains(trendRange)).toBe(true);
  });
});
