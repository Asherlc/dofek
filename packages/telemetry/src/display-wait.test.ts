import { afterEach, describe, expect, it, vi } from "vitest";
import { createDisplayWait, type DisplayWaitEvent } from "./display-wait.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

function setup() {
  const events: DisplayWaitEvent[] = [];
  let now = 0;
  vi.stubGlobal("performance", { now: () => now });
  const tracker = createDisplayWait("overview", (event) => {
    events.push(event);
  });
  return {
    events,
    tracker,
    setNow(next: number) {
      now = next;
    },
  };
}

const waitingFetch = {
  state: "waiting",
  status: "pending",
  fetchStatus: "fetching",
  isPlaceholderData: false,
} as const;
const readySettle = {
  status: "success",
  fetchStatus: "idle",
  isPlaceholderData: false,
} as const;
const errorSettle = {
  status: "error",
  fetchStatus: "idle",
  isPlaceholderData: false,
} as const;

describe("createDisplayWait", () => {
  it("emits once when a visible no-data wait settles slowly", () => {
    const { events, tracker, setNow } = setup();
    tracker.update(waitingFetch);
    setNow(1500);
    tracker.update({ state: "waiting", ...readySettle });
    expect(events).toEqual([
      { surface: "overview", state: "waiting", outcome: "ready", duration: "1-2s" },
    ]);
  });

  it("buckets exact duration boundaries", () => {
    const cases: Array<[number, DisplayWaitEvent["duration"] | null]> = [
      [999, null],
      [1000, "1-2s"],
      [1999, "1-2s"],
      [2000, "2-5s"],
      [4999, "2-5s"],
      [5000, "5s+"],
    ];
    for (const [ms, duration] of cases) {
      const { events, tracker, setNow } = setup();
      tracker.update(waitingFetch);
      setNow(ms);
      tracker.update({ state: "waiting", ...readySettle });
      expect(events, `${ms}ms`).toEqual(
        duration === null
          ? []
          : [{ surface: "overview", state: "waiting", outcome: "ready", duration }],
      );
    }
  });

  it("emits failure when a slow fetch settles with an error", () => {
    const { events, tracker, setNow } = setup();
    tracker.update(waitingFetch);
    setNow(2500);
    tracker.update({ state: "waiting", ...errorSettle });
    expect(events).toEqual([
      { surface: "overview", state: "waiting", outcome: "failure", duration: "2-5s" },
    ]);
  });

  it("emits a slow inactive segment that settles while hidden", () => {
    const { events, tracker, setNow } = setup();
    tracker.update({ ...waitingFetch, state: "inactive" });
    setNow(1500);
    tracker.update({ state: "inactive", ...readySettle });
    expect(events).toEqual([
      { surface: "overview", state: "inactive", outcome: "ready", duration: "1-2s" },
    ]);
  });

  it("measures hidden time as its own inactive segment", () => {
    const { events, tracker, setNow } = setup();
    tracker.update(waitingFetch);
    setNow(400);
    tracker.update({ ...waitingFetch, state: "inactive" });
    setNow(2400);
    tracker.update(waitingFetch);
    setNow(3000);
    tracker.update({ state: "waiting", ...readySettle });
    expect(events).toEqual([
      { surface: "overview", state: "inactive", outcome: "interrupted", duration: "2-5s" },
    ]);
  });

  it("splits a segment when availability changes mid-fetch", () => {
    const { events, tracker, setNow } = setup();
    tracker.update(waitingFetch);
    setNow(1500);
    tracker.update({ ...waitingFetch, state: "refresh" });
    setNow(3000);
    tracker.update({ state: "refresh", ...readySettle });
    expect(events).toEqual([
      { surface: "overview", state: "waiting", outcome: "interrupted", duration: "1-2s" },
      { surface: "overview", state: "refresh", outcome: "ready", duration: "1-2s" },
    ]);
  });

  it("emits ready for a cached refresh that settles with real data", () => {
    const { events, tracker, setNow } = setup();
    tracker.update({
      state: "refresh",
      status: "success",
      fetchStatus: "fetching",
      isPlaceholderData: true,
    });
    setNow(1500);
    tracker.update({ state: "refresh", ...readySettle });
    expect(events).toEqual([
      { surface: "overview", state: "refresh", outcome: "ready", duration: "1-2s" },
    ]);
  });

  it("finishes the original waiting segment ready when usable data and success arrive together", () => {
    const { events, tracker, setNow } = setup();
    tracker.update(waitingFetch);
    setNow(1500);
    tracker.update({ state: "refresh", ...readySettle });
    expect(events).toEqual([
      { surface: "overview", state: "waiting", outcome: "ready", duration: "1-2s" },
    ]);
  });

  it.each([
    {
      label: "a placeholder settles",
      initial: {
        state: "refresh",
        status: "success",
        fetchStatus: "fetching",
        isPlaceholderData: true,
      },
      settle: { status: "success", fetchStatus: "idle", isPlaceholderData: true },
    },
    {
      label: "a fetch pauses while pending",
      initial: waitingFetch,
      settle: { status: "pending", fetchStatus: "paused", isPlaceholderData: false },
    },
    {
      label: "a fetch pauses with an error status",
      initial: waitingFetch,
      settle: { status: "error", fetchStatus: "paused", isPlaceholderData: false },
    },
    {
      label: "a fetch cancels back to pending idle",
      initial: waitingFetch,
      settle: { status: "pending", fetchStatus: "idle", isPlaceholderData: false },
    },
  ] as const)("reports interruption instead of ready when $label", ({ initial, settle }) => {
    const { events, tracker, setNow } = setup();
    tracker.update(initial);
    setNow(1500);
    tracker.update({ state: initial.state, ...settle });
    expect(events).toEqual([
      { surface: "overview", state: initial.state, outcome: "interrupted", duration: "1-2s" },
    ]);
  });

  it("interrupts the previous segment when the mode changes mid-fetch", () => {
    const { events, tracker, setNow } = setup();
    tracker.update({ ...waitingFetch, mode: "completed" });
    setNow(1500);
    tracker.update({ ...waitingFetch, mode: "upcoming" });
    setNow(3000);
    tracker.update({ state: "waiting", ...readySettle, mode: "upcoming" });
    expect(events).toEqual([
      { surface: "overview", state: "waiting", outcome: "interrupted", duration: "1-2s" },
      { surface: "overview", state: "waiting", outcome: "ready", duration: "1-2s" },
    ]);
  });

  it("interrupts the previous segment on a mode change even when the new query is idle", () => {
    const { events, tracker, setNow } = setup();
    tracker.update({ ...waitingFetch, mode: "completed" });
    setNow(1500);
    tracker.update({ state: "waiting", ...readySettle, mode: "upcoming" });
    tracker.close();
    expect(events).toEqual([
      { surface: "overview", state: "waiting", outcome: "interrupted", duration: "1-2s" },
    ]);
  });

  it("emits interrupted on close after a slow segment", () => {
    const { events, tracker, setNow } = setup();
    tracker.update(waitingFetch);
    setNow(1200);
    tracker.close();
    expect(events).toEqual([
      { surface: "overview", state: "waiting", outcome: "interrupted", duration: "1-2s" },
    ]);
  });

  it("does not duplicate events for repeated updates or after settling", () => {
    const { events, tracker, setNow } = setup();
    tracker.update(waitingFetch);
    tracker.update(waitingFetch);
    setNow(1500);
    tracker.update({ state: "waiting", ...readySettle });
    tracker.update({ state: "waiting", ...readySettle });
    tracker.close();
    expect(events).toHaveLength(1);
  });
});
