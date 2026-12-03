// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnosticsCoverage } from "../components/device-diagnostics-fixtures.ts";
import { DeviceDiagnosticsPage } from "./DeviceDiagnosticsPage.tsx";

const { useQuery } = vi.hoisted(() => ({ useQuery: vi.fn() }));
const refetch = vi.fn();

vi.mock("../lib/trpc.ts", () => ({
  trpc: { deviceDiagnostics: { dailyCoverage: { useQuery } } },
}));
vi.mock("../components/PageLayout.tsx", () => ({
  PageLayout: ({
    children,
    headerChildren,
    title,
  }: {
    children: ReactNode;
    headerChildren: ReactNode;
    title: string;
  }) => (
    <main>
      <h1>{title}</h1>
      {headerChildren}
      {children}
    </main>
  ),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    search,
  }: {
    children: ReactNode;
    to: string;
    search?: { tab: string };
  }) => <a href={search ? `${to}?tab=${search.tab}` : to}>{children}</a>,
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 1, 12));
  useQuery.mockReset().mockReturnValue({ data: diagnosticsCoverage, refetch });
  refetch.mockReset();
});
afterEach(() => vi.useRealTimers());

describe("DeviceDiagnosticsPage", () => {
  it("groups overlapping tracks, positions them on the local day, and inspects an interval through the select", () => {
    render(<DeviceDiagnosticsPage />);
    expect(screen.getByRole("link", { name: "Back to Data Sources" }).getAttribute("href")).toBe(
      "/settings?tab=data-sources",
    );
    expect(screen.getAllByRole("heading", { name: "WHOOP" })).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "Motion · Motion sync" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Motion.*Future time.*to 24:00/ })).toBeTruthy();
    expect(screen.getByText("12:00").style.left).toBe("52%");
    const select = screen.getByRole("combobox", {
      name: "Inspect Heart rate · WHOOP Bluetooth intervals",
    });
    fireEvent.change(select, { target: { value: "2026-11-01T05:00:00.000Z" } });
    expect(screen.getByText("Processed by Dofek")).toBeTruthy();
    expect(screen.getByText(/Nov 2, 2026.*10:00:00 EST.*11:45:00 EST/)).toBeTruthy();
    const recorded = screen.getByRole("button", { name: /Heart rate.*Samples recorded/ });
    expect(recorded.style.width).toBe("4%");
    fireEvent.click(screen.getByRole("button", { name: /Motion.*Coverage unavailable, 00:00/ }));
    expect(screen.queryByText("Processed by Dofek")).toBeNull();
  });

  it("keeps the dated chart while loading and clears it when the new day fails", () => {
    const { rerender } = render(<DeviceDiagnosticsPage />);
    expect(useQuery).toHaveBeenLastCalledWith({ date: "2026-11-01" });
    expect(screen.getByRole("button", { name: "Next day" }).hasAttribute("disabled")).toBe(true);
    useQuery.mockReturnValue({ isPending: true, isFetching: true, refetch });
    fireEvent.click(screen.getByRole("button", { name: "Previous day" }));
    expect(useQuery).toHaveBeenLastCalledWith({ date: "2026-10-31" });
    expect(screen.getByText("Loading 2026-10-31…")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "2026-11-01 · America/New_York" })).toBeTruthy();

    useQuery.mockReturnValue({ error: new Error("Coverage request failed."), refetch });
    rerender(<DeviceDiagnosticsPage />);
    expect(screen.getByRole("heading", { name: "Could not load 2026-10-31" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "WHOOP" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText("Date"), { target: { value: "2026-10-30" } });
    expect(useQuery).toHaveBeenLastCalledWith({ date: "2026-10-30" });
    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    expect(useQuery).toHaveBeenLastCalledWith({ date: "2026-11-01" });
  });

  it("shows blocking loading and a distinct empty state", () => {
    useQuery.mockReturnValue({ isPending: true, isFetching: true });
    const { rerender } = render(<DeviceDiagnosticsPage />);
    expect(screen.getByTestId("query-state-loading")).toBeTruthy();
    useQuery.mockReturnValue({ data: { ...diagnosticsCoverage, tracks: [] } });
    rerender(<DeviceDiagnosticsPage />);
    expect(screen.getByTestId("query-state-empty")).toBeTruthy();

    const error = new Error("Coverage request failed.");
    useQuery.mockReturnValue({ data: { ...diagnosticsCoverage, tracks: [] }, error });
    rerender(<DeviceDiagnosticsPage />);
    expect(screen.getByRole("heading", { name: "Could not load 2026-11-01" })).toBeTruthy();
    expect(screen.queryByTestId("query-state-empty")).toBeNull();

    useQuery.mockReturnValue({ data: diagnosticsCoverage, error });
    rerender(<DeviceDiagnosticsPage />);
    expect(screen.getByRole("heading", { name: "Could not load 2026-11-01" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "WHOOP" })).toBeTruthy();
  });

  it("shows pending history alongside current tracks and in place of the empty claim", () => {
    const pending = { ...diagnosticsCoverage, historyPending: true };
    useQuery.mockReturnValue({ data: pending });
    const { rerender } = render(<DeviceDiagnosticsPage />);
    expect(screen.getByRole("status").textContent).toBe(
      "Earlier source history is still updating.",
    );
    expect(screen.getByRole("heading", { name: "WHOOP" })).toBeTruthy();

    const error = new Error("Coverage request failed.");
    useQuery.mockReturnValue({ data: pending, error });
    rerender(<DeviceDiagnosticsPage />);
    expect(screen.getByRole("heading", { name: "Could not load 2026-11-01" })).toBeTruthy();
    expect(screen.getByText("Earlier source history is still updating.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "WHOOP" })).toBeTruthy();

    useQuery.mockReturnValue({ data: { ...pending, tracks: [] } });
    rerender(<DeviceDiagnosticsPage />);
    expect(screen.getByRole("status").textContent).toBe(
      "Earlier source history is still updating.",
    );
    expect(screen.queryByTestId("query-state-empty")).toBeNull();
  });
});
