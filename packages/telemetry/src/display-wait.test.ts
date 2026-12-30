import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDisplayWait,
  createLogoLoadTimer,
  type DisplayWaitEvent,
  type DisplayWaitSurface,
} from "./display-wait.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

function setup(surface: DisplayWaitSurface = "sleep") {
  const events: DisplayWaitEvent[] = [];
  let now = 0;
  vi.stubGlobal("performance", { now: () => now });
  const tracker = createDisplayWait(surface, (event) => {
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

const visibleWaitSurfaces = [
  "settings-billing",
  "data-sources-processing",
  "provider-processing",
  "overview",
  "overview-trends",
  "overview-insights",
  "overview-baseline",
  "overview-findings",
  "activities",
  "activities-overview",
  "training-calendar",
  "activity-photos",
  "activity-rotation",
  "activity-ghost",
  "activity-performance-context",
  "activities-processing",
  "overview-processing",
  "sleep-processing",
  "sleep-trend",
  "sleep-stages",
  "processing-alerts",
  "landing-sources",
] as const;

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
      { surface: "sleep", state: "waiting", outcome: "ready", duration: "1-2s" },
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
          : [{ surface: "sleep", state: "waiting", outcome: "ready", duration }],
      );
    }
  });

  it("emits failure when a slow fetch settles with an error", () => {
    const { events, tracker, setNow } = setup();
    tracker.update(waitingFetch);
    setNow(2500);
    tracker.update({ state: "waiting", ...errorSettle });
    expect(events).toEqual([
      { surface: "sleep", state: "waiting", outcome: "failure", duration: "2-5s" },
    ]);
  });

  it("emits a slow inactive segment that settles while hidden", () => {
    const { events, tracker, setNow } = setup();
    tracker.update({ ...waitingFetch, state: "inactive" });
    setNow(1500);
    tracker.update({ state: "inactive", ...readySettle });
    expect(events).toEqual([
      { surface: "sleep", state: "inactive", outcome: "ready", duration: "1-2s" },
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
      { surface: "sleep", state: "inactive", outcome: "interrupted", duration: "2-5s" },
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
      { surface: "sleep", state: "waiting", outcome: "interrupted", duration: "1-2s" },
      { surface: "sleep", state: "refresh", outcome: "ready", duration: "1-2s" },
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
      { surface: "sleep", state: "refresh", outcome: "ready", duration: "1-2s" },
    ]);
  });

  it("finishes the original waiting segment ready when usable data and success arrive together", () => {
    const { events, tracker, setNow } = setup();
    tracker.update(waitingFetch);
    setNow(1500);
    tracker.update({ state: "refresh", ...readySettle });
    expect(events).toEqual([
      { surface: "sleep", state: "waiting", outcome: "ready", duration: "1-2s" },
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
      { surface: "sleep", state: initial.state, outcome: "interrupted", duration: "1-2s" },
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
      { surface: "sleep", state: "waiting", outcome: "interrupted", duration: "1-2s" },
      { surface: "sleep", state: "waiting", outcome: "ready", duration: "1-2s" },
    ]);
  });

  it("interrupts the previous segment on a mode change even when the new query is idle", () => {
    const { events, tracker, setNow } = setup();
    tracker.update({ ...waitingFetch, mode: "completed" });
    setNow(1500);
    tracker.update({ state: "waiting", ...readySettle, mode: "upcoming" });
    tracker.close();
    expect(events).toEqual([
      { surface: "sleep", state: "waiting", outcome: "interrupted", duration: "1-2s" },
    ]);
  });

  it("emits interrupted on close after a slow segment", () => {
    const { events, tracker, setNow } = setup();
    tracker.update(waitingFetch);
    setNow(1200);
    tracker.close();
    expect(events).toEqual([
      { surface: "sleep", state: "waiting", outcome: "interrupted", duration: "1-2s" },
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

const shortWaitSurfaces = [
  "recovery",
  "body",
  "activity-detail",
  "activity-performance",
  "data-sources",
  "provider-detail",
  "provider-history",
  "provider-stats",
  "data-sources-history",
  "data-sources-stats",
  "provider-records",
  "training",
  "training-load",
  "training-chart",
  "training-weekly-volume",
  "nutrition",
  "climbing-strengths",
  "correlation-result",
  "correlation-observations",
] as const;

describe("createDisplayWait short wait thresholds", () => {
  it("emits the short wait bucket for every new fixed surface above 100ms", () => {
    for (const surface of shortWaitSurfaces) {
      const { events, tracker, setNow } = setup(surface);
      tracker.update(waitingFetch);
      setNow(150);
      tracker.update({ state: "waiting", ...readySettle });
      expect(events, surface).toEqual([
        { surface, state: "waiting", outcome: "ready", duration: "0.1-1s" },
      ]);
    }
  });

  it("suppresses every new fixed surface at exactly 100ms", () => {
    for (const surface of shortWaitSurfaces) {
      const { events, tracker, setNow } = setup(surface);
      tracker.update(waitingFetch);
      setNow(100);
      tracker.update({ state: "waiting", ...readySettle });
      expect(events, surface).toEqual([]);
    }
  });

  it.each(["refresh", "inactive"] as const)(
    "emits the climbing-strengths %s state above 100ms",
    (state) => {
      const { events, tracker, setNow } = setup("climbing-strengths");
      tracker.update({ ...waitingFetch, state });
      setNow(101);
      tracker.update({ state, ...readySettle });
      expect(events).toEqual([
        { surface: "climbing-strengths", state, outcome: "ready", duration: "0.1-1s" },
      ]);
    },
  );

  it("emits new fixed surfaces for fractional durations above 100ms", () => {
    const { events, tracker, setNow } = setup("training-load");
    tracker.update(waitingFetch);
    setNow(100.5);
    tracker.update({ state: "waiting", ...readySettle });
    expect(events).toEqual([
      { surface: "training-load", state: "waiting", outcome: "ready", duration: "0.1-1s" },
    ]);
  });

  it("keeps existing buckets for new fixed surfaces at and above 1s", () => {
    const { events, tracker, setNow } = setup("data-sources");
    tracker.update(waitingFetch);
    setNow(1000);
    tracker.update({ state: "waiting", ...readySettle });
    expect(events).toEqual([
      { surface: "data-sources", state: "waiting", outcome: "ready", duration: "1-2s" },
    ]);
  });

  it("reports refresh waits for the fixed nutrition surface", () => {
    const { events, tracker, setNow } = setup("nutrition");
    tracker.update({
      state: "refresh",
      status: "success",
      fetchStatus: "fetching",
      isPlaceholderData: false,
    });
    setNow(150);
    tracker.update({ state: "refresh", ...readySettle });
    expect(events).toEqual([
      { surface: "nutrition", state: "refresh", outcome: "ready", duration: "0.1-1s" },
    ]);
  });

  it("keeps prior surfaces at the 1s threshold including fractional durations", () => {
    const { events, tracker, setNow } = setup("sleep");
    tracker.update(waitingFetch);
    setNow(999.5);
    tracker.update({ state: "waiting", ...readySettle });
    expect(events).toEqual([]);
  });
});

describe("createLogoLoadTimer", () => {
  // The rate limit is shared per client runtime, so each setup starts well
  // beyond the previous one's one-minute window.
  let timeBase = 0;

  function setup() {
    timeBase += 120_000;
    const events: DisplayWaitEvent[] = [];
    let now = timeBase;
    let visible = true;
    vi.stubGlobal("performance", { now: () => now });
    const timer = createLogoLoadTimer((event) => {
      events.push(event);
    });
    return {
      events,
      start: () => timer.start(),
      finish: () => timer.finish(() => visible),
      advance: (ms: number) => {
        now += ms;
      },
      setVisible: (next: boolean) => {
        visible = next;
      },
    };
  }

  it("emits one fixed-surface waiting event for a slow first-party logo load", () => {
    const { events, start, finish, advance } = setup();
    start();
    advance(150);
    finish();
    expect(events).toEqual([
      { surface: "provider-logo", state: "waiting", outcome: "ready", duration: "0.1-1s" },
    ]);
  });

  it("suppresses a load at the 100ms boundary", () => {
    const { events, start, finish, advance } = setup();
    start();
    advance(100);
    finish();
    expect(events).toEqual([]);
  });

  it.each([
    [150, "0.1-1s"],
    [1500, "1-2s"],
    [3000, "2-5s"],
    [6000, "5s+"],
  ] as const)("reuses the existing duration bucket for %sms", (durationMs, duration) => {
    const { events, start, finish, advance } = setup();
    start();
    advance(durationMs);
    finish();
    expect(events).toEqual([
      { surface: "provider-logo", state: "waiting", outcome: "ready", duration },
    ]);
  });

  it("reports inactive when the client is not visible at completion", () => {
    const { events, start, finish, advance, setVisible } = setup();
    start();
    setVisible(false);
    advance(150);
    finish();
    expect(events).toEqual([
      { surface: "provider-logo", state: "inactive", outcome: "ready", duration: "0.1-1s" },
    ]);
  });

  it("ignores a finish after cleanup and a second finish", () => {
    const { events, start, finish, advance } = setup();
    const cleanup = start();
    cleanup();
    advance(150);
    finish();
    expect(events).toEqual([]);
    start();
    advance(150);
    finish();
    finish();
    expect(events).toHaveLength(1);
  });

  it("rate-limits bursts to one slow load per client runtime per minute", () => {
    const { events, start, finish, advance } = setup();
    start();
    advance(150);
    finish();
    start();
    advance(150);
    finish();
    expect(events).toHaveLength(1);
    advance(60_000);
    start();
    advance(150);
    finish();
    expect(events).toHaveLength(2);
  });
});

describe("createDisplayWait visible wait surfaces", () => {
  it.each(
    visibleWaitSurfaces.flatMap((surface) =>
      (
        [
          [150, "0.1-1s"],
          [100.5, "0.1-1s"],
          [999, "0.1-1s"],
          [1000, "1-2s"],
          [1999, "1-2s"],
          [2000, "2-5s"],
        ] as const
      ).map(([ms, duration]) => [surface, ms, duration] as const),
    ),
  )("emits %s at %ims in %s bucket", (surface, ms, duration) => {
    const { events, tracker, setNow } = setup(surface);
    tracker.update(waitingFetch);
    setNow(ms);
    tracker.update({ state: "waiting", ...readySettle });
    expect(events).toEqual([{ surface, state: "waiting", outcome: "ready", duration }]);
  });

  it.each(visibleWaitSurfaces)("suppresses %s at exactly 100ms", (surface) => {
    const { events, tracker, setNow } = setup(surface);
    tracker.update(waitingFetch);
    setNow(100);
    tracker.update({ state: "waiting", ...readySettle });
    expect(events).toEqual([]);
  });

  it.each(visibleWaitSurfaces)(
    "emits failure for %s when a slow fetch settles with an error",
    (surface) => {
      const { events, tracker, setNow } = setup(surface);
      tracker.update(waitingFetch);
      setNow(1500);
      tracker.update({ state: "waiting", ...errorSettle });
      expect(events).toEqual([{ surface, state: "waiting", outcome: "failure", duration: "1-2s" }]);
    },
  );

  it.each(visibleWaitSurfaces)("suppresses %s refresh and inactive even above 1s", (surface) => {
    const refresh = setup(surface);
    refresh.tracker.update({
      state: "refresh",
      status: "success",
      fetchStatus: "fetching",
      isPlaceholderData: true,
    });
    refresh.setNow(1500);
    refresh.tracker.update({ state: "refresh", ...readySettle });
    expect(refresh.events).toEqual([]);

    const inactive = setup(surface);
    inactive.tracker.update({ ...waitingFetch, state: "inactive" });
    inactive.setNow(1500);
    inactive.tracker.update({ state: "inactive", ...readySettle });
    expect(inactive.events).toEqual([]);
  });

  it("starts the context-only wait after stream settlement and interrupts it on exit", () => {
    const { events, tracker, setNow } = setup("activity-performance-context");
    tracker.update({ ...waitingFetch, state: "refresh" });
    setNow(1500);
    tracker.update(waitingFetch);
    setNow(1850);
    tracker.close();

    expect(events).toEqual([
      {
        surface: "activity-performance-context",
        state: "waiting",
        outcome: "interrupted",
        duration: "0.1-1s",
      },
    ]);
  });
});
