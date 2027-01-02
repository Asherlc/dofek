// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { overviewDemandHeader, useOverviewDemandContext } from "./overview-demand.ts";

describe("overview demand", () => {
  it("tracks cold waits, warm refreshes, and clears unmounted observers", () => {
    const context: Record<string, unknown> = {};
    const observer = renderHook(({ hasData }) => useOverviewDemandContext(context, hasData), {
      initialProps: { hasData: false },
    });
    expect(
      overviewDemandHeader([{ path: "insights.compute", context }, { path: "insights.findings" }]),
    ).toBe("--w-");
    observer.rerender({ hasData: true });
    expect(
      overviewDemandHeader([{ path: "insights.compute", context }, { path: "insights.findings" }]),
    ).toBe("--r-");
    expect(
      overviewDemandHeader([{ path: "insights.compute" }, { path: "insights.findings" }]),
    ).toBeUndefined();
    act(() => observer.unmount());
    expect(
      overviewDemandHeader([{ path: "insights.compute" }, { path: "insights.findings" }]),
    ).toBeUndefined();
  });

  it("omits incomplete and duplicate procedure groups", () => {
    expect(overviewDemandHeader([{ path: "insights.compute" }])).toBeUndefined();
    expect(
      overviewDemandHeader([
        { path: "insights.compute" },
        { path: "insights.compute" },
        { path: "insights.findings" },
      ]),
    ).toBeUndefined();
  });

  it("reads demand only from operations in the dispatched batch", () => {
    const dashboardContext = { overviewDemand: "waiting" };
    const prefetchedContext = { overviewDemand: "refresh" };
    expect(
      overviewDemandHeader([
        { path: "dailyMetrics.trends", context: dashboardContext },
        { path: "dailyMetrics.hrvBaseline" },
        { path: "insights.compute" },
      ]),
    ).toBe("w---");
    expect(
      overviewDemandHeader([
        { path: "dailyMetrics.trends", context: prefetchedContext },
        { path: "dailyMetrics.hrvBaseline" },
        { path: "insights.compute" },
      ]),
    ).toBe("r---");
    expect(
      overviewDemandHeader([
        { path: "dailyMetrics.trends" },
        { path: "dailyMetrics.hrvBaseline" },
        { path: "insights.compute" },
      ]),
    ).toBeUndefined();
  });
});
