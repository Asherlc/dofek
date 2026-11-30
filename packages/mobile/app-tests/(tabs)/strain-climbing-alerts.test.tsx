// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { climbingVolumeFinding } from "../../components/insights-findings-fixture";
import {
  mockFindingsInvalidate,
  mockFindingsQuery,
  mockQueryState,
  resetStrainMocks,
} from "./strain-test-helpers";

describe("Training climbing findings", () => {
  beforeEach(resetStrainMocks);

  it("shows the qualified climbing finding near volume and clears it after refresh", async () => {
    mockFindingsQuery.mockReturnValue({
      data: { findings: [climbingVolumeFinding] },
      error: null,
    });
    const { default: StrainScreen } = await import("../../app/strain");
    const { rerender } = render(<StrainScreen />);

    expect(mockFindingsQuery).toHaveBeenLastCalledWith(
      { category: "climbing" },
      expect.objectContaining({ enabled: true, meta: { persist: false }, staleTime: 0 }),
    );
    expect(screen.getByText("Current findings")).toBeTruthy();
    expect(screen.getByText(/5 hours/)).toBeTruthy();

    const options = mockFindingsQuery.mock.calls.at(-1)?.[1];
    const interval =
      typeof options === "object" && options !== null
        ? Reflect.get(options, "refetchInterval")
        : undefined;
    expect(interval).toEqual(expect.any(Function));
    if (typeof interval !== "function") throw new Error("Expected a findings refresh interval");
    expect(interval({ state: { data: { timezone: "UTC" } } })).toBeGreaterThan(0);

    await mockQueryState.refreshInvalidate?.();
    expect(mockFindingsInvalidate).toHaveBeenCalledOnce();

    mockFindingsQuery.mockReturnValue({ data: { findings: [] }, error: null });
    rerender(<StrainScreen />);
    expect(screen.queryByText("Current findings")).toBeNull();
    expect(screen.queryByText("No current findings.")).toBeNull();
  });

  it("reloads findings when Training regains focus", async () => {
    const { default: StrainScreen } = await import("../../app/strain");
    const { rerender } = render(<StrainScreen />);

    mockQueryState.focused = false;
    rerender(<StrainScreen />);
    expect(mockFindingsQuery.mock.lastCall?.[1]).toMatchObject({ enabled: false });

    mockQueryState.focused = true;
    rerender(<StrainScreen />);
    expect(mockFindingsQuery.mock.lastCall?.[1]).toMatchObject({
      enabled: true,
      staleTime: 0,
      refetchOnWindowFocus: true,
    });
  });

  it("shows a findings refresh error independently while keeping the climbing chart", async () => {
    mockFindingsQuery.mockReturnValue({
      data: undefined,
      error: new Error("Climbing findings unavailable"),
    });
    const { default: StrainScreen } = await import("../../app/strain");
    render(<StrainScreen />);

    expect(screen.getByText("Climbing findings unavailable")).toBeTruthy();
    expect(screen.getByText("Climbing locations")).toBeTruthy();
  });
});
