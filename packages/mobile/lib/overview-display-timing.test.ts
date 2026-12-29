import type { DisplayWaitEvent } from "@dofek/telemetry/display-wait";
import { describe, expect, it, vi } from "vitest";
import { OverviewDisplayTiming } from "./overview-display-timing";

const ready: DisplayWaitEvent = {
  surface: "overview",
  state: "waiting",
  outcome: "ready",
  duration: "1-2s",
};

describe("Overview display timing", () => {
  it("buckets one successful overlapping fetch and the commit delay", () => {
    const capture = vi.fn();
    const timing = new OverviewDisplayTiming(capture);
    timing.start();
    timing.onFetchStart(10);
    timing.onFetchFinished(10, 250);
    timing.captureEvent(ready, 350);
    expect(capture).toHaveBeenCalledWith(ready, {
      fetchDuration: "100-250ms",
      postFetchDuration: "100-250ms",
    });
  });

  it.each([
    ["refresh", { ...ready, state: "refresh" }],
    ["failure", { ...ready, outcome: "failure" }],
    ["interrupted", { ...ready, outcome: "interrupted" }],
  ] as const)("omits timing for %s", (_label, event) => {
    const capture = vi.fn();
    const timing = new OverviewDisplayTiming(capture);
    timing.start();
    timing.onFetchStart(150);
    timing.onFetchFinished(150, 200);
    timing.captureEvent(event, 2100);
    expect(capture).toHaveBeenCalledWith(event);
  });

  it("omits timing for ambiguous or non-overlapping fetches and other surfaces", () => {
    const capture = vi.fn();
    const timing = new OverviewDisplayTiming(capture);
    timing.start();
    timing.onFetchStart(150);
    timing.onFetchFinished(150, 250);
    timing.onFetchStart(300);
    timing.onFetchFinished(300, 400);
    timing.captureEvent(ready, 500);
    expect(capture).toHaveBeenCalledWith(ready);

    const unrelated: DisplayWaitEvent = { ...ready, surface: "overview-trends" };
    const unrelatedTiming = new OverviewDisplayTiming(capture);
    unrelatedTiming.start();
    unrelatedTiming.onFetchStart(650);
    unrelatedTiming.onFetchFinished(650, 700);
    unrelatedTiming.captureEvent(unrelated, 800);
    expect(capture).toHaveBeenLastCalledWith(unrelated);
  });

  it("seals a disqualified or settled wait and never relabels a retry", () => {
    const capture = vi.fn();
    const timing = new OverviewDisplayTiming(capture);
    timing.start();
    timing.onFetchStart(110);
    timing.close();
    timing.onFetchFinished(110, 150);
    timing.start();
    timing.captureEvent(ready, 300);
    expect(capture).toHaveBeenCalledWith(ready);

    const retry = new OverviewDisplayTiming(capture);
    retry.start();
    retry.onFetchStart(410);
    retry.onFetchStart(420);
    retry.onFetchFinished(420, 450);
    retry.captureEvent(ready, 500);
    expect(capture).toHaveBeenLastCalledWith(ready);
  });
});
