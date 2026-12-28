// @vitest-environment jsdom

import { formatTableCellValue } from "@dofek/format/format";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  climbingClimbFixture,
  climbingLogEntryFixture,
} from "../../../server/src/repositories/climbing-test-helpers.ts";
import { RecordsBrowser, SyncHistory } from "./provider-detail-data.tsx";

const mocks = vi.hoisted(() => ({
  availableDataTypesUseQuery: vi.fn(),
  logFilterOptionsUseQuery: vi.fn(),
  logsUseQuery: vi.fn(),
  recordFilterOptionsUseQuery: vi.fn(),
  recordsUseQuery: vi.fn(),
  recordDetailUseQuery: vi.fn(),
}));

const mockCaptureDisplayWait = vi.hoisted(() => vi.fn());

vi.mock("../lib/posthog.ts", () => ({ captureDisplayWait: mockCaptureDisplayWait }));

vi.mock("../lib/trpc.ts", () => ({
  trpc: {
    providerDetail: {
      availableDataTypes: {
        useQuery: mocks.availableDataTypesUseQuery,
      },
      recordFilterOptions: {
        useQuery: mocks.recordFilterOptionsUseQuery,
      },
      records: {
        useQuery: mocks.recordsUseQuery,
      },
      recordDetail: { useQuery: mocks.recordDetailUseQuery },
      logFilterOptions: {
        useQuery: mocks.logFilterOptionsUseQuery,
      },
      logs: {
        useQuery: mocks.logsUseQuery,
      },
    },
  },
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, params, to }: { children: string; params?: { id: string }; to: string }) => (
    <a href={params ? to.replace("$id", params.id) : to}>{children}</a>
  ),
}));

describe("RecordsBrowser", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    mocks.recordDetailUseQuery.mockReset();
    mocks.recordDetailUseQuery.mockReturnValue({
      data: { id: "activity-1", raw: { provider: "wahoo" } },
      error: null,
      isLoading: false,
    });
    mocks.availableDataTypesUseQuery.mockReset();
    mocks.availableDataTypesUseQuery.mockReturnValue({
      data: ["activities", "sleepSessions"],
      isError: false,
      isLoading: false,
      error: null,
    });
    mocks.recordFilterOptionsUseQuery.mockReset();
    mocks.recordFilterOptionsUseQuery.mockReturnValue({ data: {} });
    mocks.recordsUseQuery.mockReset();
    mocks.recordsUseQuery.mockReturnValue({
      data: { rows: [], columns: [], filterColumns: [] },
      isError: false,
      isLoading: false,
      error: null,
    });
    mocks.logFilterOptionsUseQuery.mockReset();
    mocks.logFilterOptionsUseQuery.mockReturnValue({ data: {} });
    mocks.logsUseQuery.mockReset();
    mocks.logsUseQuery.mockReturnValue({
      data: [],
      isError: false,
      isLoading: false,
      error: null,
    });
  });

  it("keeps cached climbing rows and requests the full graph from the View control", () => {
    mocks.availableDataTypesUseQuery.mockReturnValue({
      data: ["climbingLogEntries"],
      isLoading: false,
      isError: true,
      error: new Error("Availability refresh failed"),
    });
    const log = climbingLogEntryFixture({
      climb: climbingClimbFixture(),
      climbId: climbingClimbFixture().id,
    });
    mocks.recordDetailUseQuery.mockReturnValue({ data: log, error: null, isLoading: false });
    mocks.recordsUseQuery.mockReturnValue({
      data: {
        rows: [
          {
            id: log.id,
            name: "Corner",
            recorded_at: "2026-11-10 01:48:51.544+00",
            climbed_on: null,
            result: "Pitch completed",
            discipline: null,
          },
        ],
        columns: ["name", "recorded_at", "climbed_on", "result", "discipline"],
        filterColumns: ["name"],
      },
      isLoading: false,
      isError: true,
      error: new Error("Records refresh failed"),
    });
    render(<RecordsBrowser providerId="openbeta" stats={undefined} />);
    expect(screen.getByText("Corner")).toBeTruthy();
    expect(screen.getByText("Recorded At")).toBeTruthy();
    expect(screen.getByText(formatTableCellValue("2026-11-10 01:48:51.544+00"))).toBeTruthy();
    expect(screen.getByText("Pitch completed")).toBeTruthy();
    expect(screen.getByText("Availability refresh failed")).toBeTruthy();
    expect(screen.getByText("Records refresh failed")).toBeTruthy();
    const control = screen.getByRole("button", { name: "View" });
    control.focus();
    fireEvent.click(control);
    expect(mocks.recordDetailUseQuery).toHaveBeenCalledWith({
      providerId: "openbeta",
      dataType: "climbingLogEntries",
      recordId: log.id,
      responseVersion: 4,
    });
    expect(screen.getByRole("dialog")).toHaveTextContent("Grades");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(control).toHaveFocus();
  });

  it("exposes record types as tabs with the active type selected", () => {
    render(<RecordsBrowser providerId="wahoo" stats={undefined} />);

    expect(screen.getByRole("tablist", { name: "Record types" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Activities" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("tab", { name: "Sleep" })).toHaveAttribute("aria-selected", "false");
  });

  it("shows a records loading state while data-type availability is loading", () => {
    mocks.availableDataTypesUseQuery.mockReturnValue({
      data: undefined,
      isError: false,
      isLoading: true,
      error: null,
    });

    render(<RecordsBrowser providerId="wahoo" stats={undefined} />);

    expect(screen.getByText("Loading records...")).toBeTruthy();
  });

  it("shows an availability error instead of an empty-records state", () => {
    mocks.availableDataTypesUseQuery.mockReturnValue({
      data: undefined,
      isError: true,
      isLoading: false,
      error: new Error("Record types are unavailable."),
    });

    render(<RecordsBrowser providerId="wahoo" stats={undefined} />);

    expect(screen.getByText("Record types are unavailable.")).toBeTruthy();
    expect(screen.queryByText("No records yet for this provider.")).toBeNull();
  });

  it("shows the no-records state when the provider has no available data types", () => {
    mocks.availableDataTypesUseQuery.mockReturnValue({
      data: [],
      isError: false,
      isLoading: false,
      error: null,
    });

    render(<RecordsBrowser providerId="wahoo" stats={undefined} />);

    expect(screen.getByText("No records yet for this provider.")).toBeTruthy();
  });

  it("shows the records table loading state after selecting an available data type", () => {
    mocks.recordsUseQuery.mockReturnValue({
      data: undefined,
      isError: false,
      isLoading: true,
      error: null,
    });

    render(<RecordsBrowser providerId="wahoo" stats={undefined} />);

    expect(screen.getByTestId("query-state-loading")).toBeTruthy();
  });

  it.each([
    {
      label: "captures a provider-records wait when records load slowly to an empty result",
      state: "waiting",
      showsLoading: true,
      initial: {
        data: undefined,
        isError: false,
        isLoading: true,
        error: null,
        status: "pending",
        fetchStatus: "fetching",
        isPlaceholderData: false,
      },
    },
    {
      label: "captures a provider-records refresh when placeholder records refetch slowly",
      state: "refresh",
      showsLoading: false,
      initial: {
        data: { rows: [], columns: [], filterColumns: [] },
        isError: false,
        isLoading: false,
        error: null,
        status: "success",
        fetchStatus: "fetching",
        isPlaceholderData: true,
      },
    },
  ] as const)("$label", ({ initial, state, showsLoading }) => {
    mockCaptureDisplayWait.mockClear();
    let now = 0;
    vi.stubGlobal("performance", { now: () => now });
    mocks.recordsUseQuery.mockReturnValue(initial);
    const rendered = render(<RecordsBrowser providerId="wahoo" stats={undefined} />);
    if (showsLoading) {
      expect(screen.getByTestId("query-state-loading")).toBeTruthy();
    } else {
      expect(screen.getByText("No records found.")).toBeTruthy();
    }
    now = 150;
    mocks.recordsUseQuery.mockReturnValue({
      data: { rows: [], columns: [], filterColumns: [] },
      isError: false,
      isLoading: false,
      error: null,
      status: "success",
      fetchStatus: "idle",
      isPlaceholderData: false,
    });
    rendered.rerender(<RecordsBrowser providerId="wahoo" stats={undefined} />);

    expect(mockCaptureDisplayWait).toHaveBeenCalledTimes(1);
    expect(mockCaptureDisplayWait).toHaveBeenCalledWith({
      surface: "provider-records",
      state,
      outcome: "ready",
      duration: "0.1-1s",
    });
    rendered.unmount();
  });

  it("shows the records table error after data-type availability succeeds", () => {
    mocks.recordsUseQuery.mockReturnValue({
      data: undefined,
      isError: true,
      isLoading: false,
      error: new Error("Records could not be loaded."),
    });

    render(<RecordsBrowser providerId="wahoo" stats={undefined} />);

    expect(screen.getByText("Records could not be loaded.")).toBeTruthy();
  });

  it("renders available record data, raw details, stats, and a full-page control", () => {
    mocks.recordsUseQuery.mockReturnValue({
      data: {
        rows: Array.from({ length: 25 }, (_, index) => ({
          id: `activity-${index + 1}`,
          name: `Activity ${index + 1}`,
          raw: { provider: "wahoo", sequence: index + 1 },
        })),
        columns: ["id", "name"],
        filterColumns: ["name"],
      },
      isError: false,
      isLoading: false,
      error: null,
    });

    render(
      <RecordsBrowser
        providerId="wahoo"
        stats={{
          activities: 25,
          bodyMeasurements: 0,
          dailyMetrics: 0,
          foodEntries: 0,
          healthEvents: 0,
          clinicalRecords: 0,
          metricStream: 0,
          nutritionDaily: 0,
          sleepSessions: 0,
          climbingLogEntries: 0,
        }}
      />,
    );

    expect(screen.getByRole("tab", { name: "Activities(25)" })).toBeTruthy();
    const viewButtons = screen.getAllByRole("button", { name: "View" });
    expect(viewButtons).toHaveLength(25);
    expect(screen.getByRole("columnheader", { name: "Data" })).toBeTruthy();
    const nextButton = screen.getByRole("button", { name: "Next" });
    expect(nextButton).not.toBeDisabled();

    const firstViewButton = viewButtons[0];
    if (!firstViewButton) throw new Error("Expected the first record's view button");
    fireEvent.click(firstViewButton);

    expect(screen.getByRole("dialog")).toHaveTextContent("Raw Provider Data");
    expect(screen.getByRole("link", { name: "Open activity" })).toHaveAttribute(
      "href",
      "/activity/activity-1",
    );
  });

  it("links Apple Health records to the clinical records list when records exist", () => {
    render(
      <RecordsBrowser
        providerId="apple_health"
        stats={{
          activities: 0,
          bodyMeasurements: 0,
          clinicalRecords: 1,
          dailyMetrics: 0,
          foodEntries: 0,
          healthEvents: 0,
          metricStream: 0,
          nutritionDaily: 0,
          sleepSessions: 0,
          climbingLogEntries: 0,
        }}
      />,
    );

    expect(screen.getByRole("link", { name: "View clinical records" })).toHaveAttribute(
      "href",
      "/clinical-records",
    );
  });

  it.each([
    {
      name: "loading",
      query: { data: undefined, isError: false, isLoading: true, error: null },
    },
    {
      name: "failure",
      query: {
        data: undefined,
        isError: true,
        isLoading: false,
        error: new Error("Record types are unavailable."),
      },
    },
    {
      name: "empty",
      query: { data: [], isError: false, isLoading: false, error: null },
    },
  ])("keeps the Apple Health clinical link visible during $name availability", ({ query }) => {
    mocks.availableDataTypesUseQuery.mockReturnValue(query);

    render(
      <RecordsBrowser
        providerId="apple_health"
        stats={{
          activities: 0,
          bodyMeasurements: 0,
          clinicalRecords: 1,
          dailyMetrics: 0,
          foodEntries: 0,
          healthEvents: 0,
          metricStream: 0,
          nutritionDaily: 0,
          sleepSessions: 0,
          climbingLogEntries: 0,
        }}
      />,
    );

    expect(screen.getByRole("link", { name: "View clinical records" })).toHaveAttribute(
      "href",
      "/clinical-records",
    );
  });
});

describe("SyncHistory", () => {
  it("shows a neutral update-history empty state for push sources", () => {
    render(<SyncHistory providerId="garmin" providerName="Garmin" pushOnly />);
    expect(screen.getByRole("heading", { name: "Update history" })).toBeVisible();
    expect(screen.getByText("No updates processed yet.")).toBeVisible();
  });

  it("exposes push update history navigation and diagnostics", () => {
    mocks.logsUseQuery.mockReturnValue({
      data: [
        {
          id: "push-outcome",
          syncedAt: "2026-10-24T10:00:00Z",
          dataType: "update",
          status: "error",
          recordCount: null,
          durationMs: null,
          authFailureReason: null,
          errorMessage: "An activity file could not be read.",
        },
      ],
      isLoading: false,
      isError: false,
      error: null,
    });
    render(<SyncHistory providerId="garmin" providerName="Garmin" pushOnly />);
    expect(screen.getByRole("button", { name: "Next update history page" })).toBeDisabled();
    expect(screen.getByRole("heading", { name: "Update not processed" })).toBeVisible();
    fireEvent.click(screen.getByText("Diagnostics"));
    expect(screen.getByText("push-outcome")).toBeVisible();
  });

  beforeEach(() => {
    mocks.logFilterOptionsUseQuery.mockReset();
    mocks.logFilterOptionsUseQuery.mockReturnValue({ data: {} });
    mocks.logsUseQuery.mockReset();
    mocks.logsUseQuery.mockReturnValue({
      data: [],
      isError: false,
      isLoading: false,
      error: null,
    });
  });

  it("shows a loading state while the first sync-history response is pending", () => {
    mocks.logsUseQuery.mockReturnValue({
      data: undefined,
      isError: false,
      isLoading: true,
      error: null,
    });

    render(<SyncHistory providerId="wahoo" providerName="Wahoo" />);

    expect(screen.getByTestId("query-state-loading")).toBeTruthy();
    expect(screen.queryByText("No sync history yet.")).toBeNull();
  });

  it("measures a pending sync history query that settles to an empty result", () => {
    mockCaptureDisplayWait.mockClear();
    let now = 0;
    vi.stubGlobal("performance", { now: () => now });
    mocks.logsUseQuery.mockReturnValue({
      data: undefined,
      isError: false,
      isLoading: true,
      error: null,
      status: "pending",
      fetchStatus: "fetching",
      isPlaceholderData: false,
    });
    const rendered = render(<SyncHistory providerId="wahoo" providerName="Wahoo" />);
    now = 150;
    mocks.logsUseQuery.mockReturnValue({
      data: [],
      isError: false,
      isLoading: false,
      error: null,
      status: "success",
      fetchStatus: "idle",
      isPlaceholderData: false,
    });
    rendered.rerender(<SyncHistory providerId="wahoo" providerName="Wahoo" />);

    expect(mockCaptureDisplayWait).toHaveBeenCalledWith({
      surface: "provider-history",
      state: "waiting",
      outcome: "ready",
      duration: "0.1-1s",
    });
    rendered.unmount();
    vi.unstubAllGlobals();
  });

  it("shows a sync-history error instead of an empty state", () => {
    mocks.logsUseQuery.mockReturnValue({
      data: undefined,
      isError: true,
      isLoading: false,
      error: new Error("Sync history could not be loaded."),
    });

    render(<SyncHistory providerId="wahoo" providerName="Wahoo" />);

    expect(screen.getByText("Sync history could not be loaded.")).toBeTruthy();
    expect(screen.queryByText("No sync history yet.")).toBeNull();
  });
});
