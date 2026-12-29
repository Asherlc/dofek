// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DeviceDiagnosticsScreen from "../app/device-diagnostics";
import { diagnosticsCoverage } from "../app-fixtures/device-diagnostics";

const { useQuery } = vi.hoisted(() => ({ useQuery: vi.fn() }));
const refetch = vi.fn();

vi.mock("../lib/trpc", () => ({
  trpc: { deviceDiagnostics: { dailyCoverage: { useQuery } } },
}));
vi.mock("expo-router", () => ({ Stack: { Screen: () => null } }));
vi.mock("@react-native-community/datetimepicker", () => ({
  default: ({
    accessibilityLabel,
    onChange,
  }: {
    accessibilityLabel: string;
    onChange: (event: { type: "set" }, date: Date) => void;
  }) => (
    <input
      type="date"
      aria-label={accessibilityLabel}
      onChange={(event) =>
        onChange({ type: "set" }, new Date(`${event.currentTarget.value}T12:00:00`))
      }
    />
  ),
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 1, 12));
  useQuery.mockReset().mockReturnValue({ data: diagnosticsCoverage, refetch });
  refetch.mockReset();
});
afterEach(() => vi.useRealTimers());

describe("DeviceDiagnosticsScreen", () => {
  it("opens touch-friendly interval details with the processing time range", () => {
    render(<DeviceDiagnosticsScreen />);
    expect(screen.getAllByText("WHOOP")).toHaveLength(1);
    expect(screen.getByText("Motion · Motion sync")).toBeTruthy();
    expect(screen.getByText("12:00").style.left).toBe("52%");
    fireEvent.click(
      screen.getByRole("button", { name: "Inspect Heart rate · WHOOP Bluetooth intervals" }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Samples recorded/ }));
    expect(screen.getByText("Processed by Dofek")).toBeTruthy();
    expect(screen.getByText(/Nov 2, 2026.*10:00:00 EST.*11:45:00 EST/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Inspect Motion · Motion sync intervals" }));
    expect(screen.getByRole("button", { name: /Future time.*to 24:00/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Coverage unavailable, 00:00/ }));
    expect(screen.queryByText("Processed by Dofek")).toBeNull();
  });

  it("keeps the dated chart while loading and clears it when the new day fails", () => {
    const { rerender } = render(<DeviceDiagnosticsScreen />);
    expect(useQuery).toHaveBeenLastCalledWith({ date: "2026-11-01" });
    useQuery.mockReturnValue({ isFetching: true, isPending: true, refetch });
    fireEvent.click(screen.getByRole("button", { name: "Previous day" }));
    expect(useQuery).toHaveBeenLastCalledWith({ date: "2026-10-31" });
    expect(screen.getByText("Loading 2026-10-31…")).toBeTruthy();
    expect(screen.getByText("2026-11-01 · America/New_York")).toBeTruthy();

    useQuery.mockReturnValue({ error: new Error("Coverage request failed."), refetch });
    rerender(<DeviceDiagnosticsScreen />);
    expect(screen.getByText("Could not load 2026-10-31")).toBeTruthy();
    expect(screen.queryByText("WHOOP")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText("Date"), { target: { value: "2026-10-30" } });
    expect(useQuery).toHaveBeenLastCalledWith({ date: "2026-10-30" });
    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    expect(useQuery).toHaveBeenLastCalledWith({ date: "2026-11-01" });
  });

  it("shows blocking loading and a distinct empty state", () => {
    useQuery.mockReturnValue({ isPending: true, isFetching: true });
    const { rerender } = render(<DeviceDiagnosticsScreen />);
    expect(screen.getByTestId("query-state-loading")).toBeTruthy();
    useQuery.mockReturnValue({ data: { ...diagnosticsCoverage, tracks: [] } });
    rerender(<DeviceDiagnosticsScreen />);
    expect(screen.getByTestId("query-state-empty")).toBeTruthy();

    const error = new Error("Coverage request failed.");
    useQuery.mockReturnValue({ data: { ...diagnosticsCoverage, tracks: [] }, error });
    rerender(<DeviceDiagnosticsScreen />);
    expect(screen.getByText("Could not load 2026-11-01")).toBeTruthy();
    expect(screen.queryByTestId("query-state-empty")).toBeNull();

    useQuery.mockReturnValue({ data: diagnosticsCoverage, error });
    rerender(<DeviceDiagnosticsScreen />);
    expect(screen.getByText("Could not load 2026-11-01")).toBeTruthy();
    expect(screen.getByText("WHOOP")).toBeTruthy();
  });

  it("shows pending history alongside current tracks and in place of the empty claim", () => {
    const pending = { ...diagnosticsCoverage, historyPending: true };
    useQuery.mockReturnValue({ data: pending });
    const { rerender } = render(<DeviceDiagnosticsScreen />);
    expect(screen.getByText("Earlier source history is still updating.")).toBeTruthy();
    expect(screen.getByText("WHOOP")).toBeTruthy();

    const error = new Error("Coverage request failed.");
    useQuery.mockReturnValue({ data: pending, error });
    rerender(<DeviceDiagnosticsScreen />);
    expect(screen.getByText("Earlier source history is still updating.")).toBeTruthy();
    expect(screen.getByText("WHOOP")).toBeTruthy();
    expect(screen.getByText("Could not load 2026-11-01")).toBeTruthy();

    useQuery.mockReturnValue({ data: { ...pending, tracks: [] } });
    rerender(<DeviceDiagnosticsScreen />);
    expect(screen.getByText("Earlier source history is still updating.")).toBeTruthy();
    expect(screen.queryByTestId("query-state-empty")).toBeNull();
  });
});
