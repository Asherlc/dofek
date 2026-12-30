// @vitest-environment jsdom
import type { DisplayWaitQuery, DisplayWaitSurface } from "@dofek/telemetry/display-wait";
import * as displayWait from "@dofek/telemetry/display-wait";
import { focusManager } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OverviewDisplayTiming } from "./overview-display-timing";
import { SettingsBillingDisplayTiming } from "./settings-billing-display-timing";
import { useDisplayWait } from "./useDisplayWait";

const mockCaptureDisplayWait = vi.hoisted(() => vi.fn());
const mockScreenFocused = vi.hoisted(() => ({ current: true }));

vi.mock("./telemetry", () => ({ captureDisplayWait: mockCaptureDisplayWait }));
vi.mock("expo-router", () => ({ useIsFocused: () => mockScreenFocused.current }));

let now = 0;

type Args = {
  surface: DisplayWaitSurface;
  query: DisplayWaitQuery;
  usable: boolean;
  mode?: string;
};

function renderWait(initial: Args) {
  let current = initial;
  const hook = renderHook(() =>
    useDisplayWait(current.surface, current.query, current.usable, current.mode),
  );
  return {
    update(patch: {
      surface?: DisplayWaitSurface;
      query?: Partial<DisplayWaitQuery>;
      usable?: boolean;
      mode?: string;
    }) {
      current = { ...current, ...patch, query: { ...current.query, ...patch.query } };
      hook.rerender();
    },
    unmount: hook.unmount,
  };
}

describe("useDisplayWait", () => {
  beforeEach(() => {
    now = 0;
    vi.stubGlobal("performance", { now: () => now });
    mockCaptureDisplayWait.mockClear();
    mockScreenFocused.current = true;
    act(() => focusManager.setFocused(undefined));
  });

  afterEach(() => {
    act(() => focusManager.setFocused(undefined));
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("interrupts a selected-night wait when the date mode changes", () => {
    const wait = renderWait({
      surface: "sleep-stages",
      query: { status: "pending", fetchStatus: "fetching", isPlaceholderData: false },
      usable: false,
      mode: "2026-07-20",
    });
    now = 1500;
    wait.update({ mode: "2026-07-19" });
    now = 1650;
    wait.update({
      query: { status: "success", fetchStatus: "idle", isPlaceholderData: false },
    });
    expect(mockCaptureDisplayWait.mock.calls).toEqual([
      [{ surface: "sleep-stages", state: "waiting", outcome: "interrupted", duration: "1-2s" }],
      [{ surface: "sleep-stages", state: "waiting", outcome: "ready", duration: "0.1-1s" }],
    ]);
    wait.unmount();
  });

  it.each([
    {
      label: "failure",
      usable: false,
      initial: { status: "pending", fetchStatus: "fetching", isPlaceholderData: false },
      settle: { status: "error", fetchStatus: "idle" },
      expected: { surface: "sleep", state: "waiting", outcome: "failure", duration: "1-2s" },
    },
    {
      label: "cached placeholder refresh",
      usable: true,
      initial: { status: "success", fetchStatus: "fetching", isPlaceholderData: true },
      settle: { status: "success", fetchStatus: "idle", isPlaceholderData: false },
      expected: { surface: "sleep", state: "refresh", outcome: "ready", duration: "1-2s" },
    },
    {
      label: "inactive when the screen is unfocused while the app is focused",
      usable: false,
      screenFocused: false,
      initial: { status: "pending", fetchStatus: "fetching", isPlaceholderData: false },
      settle: { status: "success", fetchStatus: "idle" },
      expected: { surface: "sleep", state: "inactive", outcome: "ready", duration: "1-2s" },
    },
  ] as const)("emits $label on settle", ({ usable, initial, settle, expected, screenFocused }) => {
    mockScreenFocused.current = screenFocused ?? true;
    const wait = renderWait({ surface: "sleep", query: { ...initial }, usable });
    now = 1500;
    wait.update({ query: settle });
    expect(mockCaptureDisplayWait.mock.calls).toEqual([[expected]]);
    wait.unmount();
  });

  it("measures hidden time as inactive and resumes on refocus", () => {
    const wait = renderWait({
      surface: "sleep",
      query: { status: "pending", fetchStatus: "fetching", isPlaceholderData: false },
      usable: false,
    });
    now = 400;
    act(() => focusManager.setFocused(false));
    now = 2400;
    act(() => focusManager.setFocused(undefined));
    now = 3000;
    wait.update({ query: { status: "success", fetchStatus: "idle" } });
    expect(mockCaptureDisplayWait.mock.calls).toEqual([
      [{ surface: "sleep", state: "inactive", outcome: "interrupted", duration: "2-5s" }],
    ]);
    wait.unmount();
  });

  it("keeps both timing buckets for a focused cold Overview settle", () => {
    const timing = new OverviewDisplayTiming(mockCaptureDisplayWait);
    let query: DisplayWaitQuery = {
      status: "pending",
      fetchStatus: "idle",
      isPlaceholderData: false,
    };
    const hook = renderHook(() =>
      useDisplayWait("overview", query, query.status === "success", undefined, timing),
    );

    now = 5;
    query = { status: "pending", fetchStatus: "fetching", isPlaceholderData: false };
    hook.rerender();
    now = 10;
    timing.onFetchStart(now);
    now = 50;
    timing.onFetchFinished(10, now);
    now = 350;
    query = { status: "success", fetchStatus: "idle", isPlaceholderData: false };
    hook.rerender();

    expect(mockCaptureDisplayWait).toHaveBeenCalledWith(
      { surface: "overview", state: "waiting", outcome: "ready", duration: "0.1-1s" },
      { fetchDuration: "<50ms", postFetchDuration: "250-500ms" },
    );
    hook.unmount();
  });

  it("enriches only a delayed focused Settings Billing cold wait", () => {
    const timing = new SettingsBillingDisplayTiming(mockCaptureDisplayWait);
    timing.operationStarted(1, false, true);
    let query: DisplayWaitQuery = {
      status: "pending",
      fetchStatus: "fetching",
      isPlaceholderData: false,
    };
    const hook = renderHook(() =>
      useDisplayWait("settings-billing", query, false, undefined, timing),
    );
    now = 150;
    timing.receiveBatchLabel(1, "other-procedure-lag");
    query = { status: "success", fetchStatus: "idle", isPlaceholderData: false };
    hook.rerender();

    expect(mockCaptureDisplayWait).toHaveBeenCalledExactlyOnceWith(
      { surface: "settings-billing", state: "waiting", outcome: "ready", duration: "0.1-1s" },
      undefined,
      "other-procedure-lag",
    );
    hook.unmount();
  });

  it.each([
    ["fast", 80, true, true],
    ["cached refresh", 1500, true, true],
    ["background", 1500, true, false],
    ["unfocused", 1500, false, true],
  ] as const)(
    "does not report Settings Billing %s waits",
    (_label, elapsed, focused, appFocused) => {
      mockScreenFocused.current = focused;
      if (!appFocused) act(() => focusManager.setFocused(false));
      const timing = new SettingsBillingDisplayTiming(mockCaptureDisplayWait);
      timing.operationStarted(2, false, appFocused);
      const cached = _label === "cached refresh";
      let query: DisplayWaitQuery = cached
        ? { status: "success", fetchStatus: "fetching", isPlaceholderData: false }
        : { status: "pending", fetchStatus: "fetching", isPlaceholderData: false };
      const hook = renderHook(() =>
        useDisplayWait("settings-billing", query, cached, undefined, timing),
      );
      now = elapsed;
      timing.receiveBatchLabel(2, "solo");
      query = { status: "success", fetchStatus: "idle", isPlaceholderData: false };
      hook.rerender();
      expect(mockCaptureDisplayWait).not.toHaveBeenCalled();
      hook.unmount();
    },
  );

  it("keeps a focused account request through the undefined query before Billing opens", () => {
    const timing = new SettingsBillingDisplayTiming(mockCaptureDisplayWait);
    timing.operationStarted(31, true, true);
    let query: DisplayWaitQuery | undefined;
    let usable = false;
    const hook = renderHook(() =>
      useDisplayWait("settings-billing", query, usable, undefined, timing),
    );

    query = { status: "pending", fetchStatus: "fetching", isPlaceholderData: false };
    hook.rerender();
    now = 150;
    timing.receiveBatchLabel(31, "other-procedure-lag");
    query = { status: "success", fetchStatus: "idle", isPlaceholderData: false };
    usable = true;
    hook.rerender();

    expect(mockCaptureDisplayWait).toHaveBeenCalledExactlyOnceWith(
      { surface: "settings-billing", state: "waiting", outcome: "ready", duration: "0.1-1s" },
      undefined,
      "other-procedure-lag",
      true,
    );
    hook.unmount();
  });

  it("enriches a fresh focused retry that starts before the next wait effect", () => {
    const timing = new SettingsBillingDisplayTiming(mockCaptureDisplayWait);
    let query: DisplayWaitQuery = {
      status: "pending",
      fetchStatus: "fetching",
      isPlaceholderData: false,
    };
    let usable = false;
    timing.operationStarted(41, false, true);
    const hook = renderHook(() =>
      useDisplayWait("settings-billing", query, usable, undefined, timing),
    );

    now = 150;
    timing.receiveBatchLabel(41, "solo");
    query = { status: "error", fetchStatus: "idle", isPlaceholderData: false };
    hook.rerender();

    timing.operationStarted(42, false, true);
    query = { status: "pending", fetchStatus: "fetching", isPlaceholderData: false };
    now = 200;
    hook.rerender();
    now = 350;
    timing.receiveBatchLabel(42, "other-procedure-lag");
    query = { status: "success", fetchStatus: "idle", isPlaceholderData: false };
    usable = true;
    hook.rerender();

    expect(mockCaptureDisplayWait.mock.calls).toEqual([
      [{ surface: "settings-billing", state: "waiting", outcome: "failure", duration: "0.1-1s" }],
      [
        { surface: "settings-billing", state: "waiting", outcome: "ready", duration: "0.1-1s" },
        undefined,
        "other-procedure-lag",
      ],
    ]);
    hook.unmount();
  });

  it("clears a settled or pending Billing label when the visible wait closes and reopens", () => {
    const timing = new SettingsBillingDisplayTiming(mockCaptureDisplayWait);
    let query: DisplayWaitQuery | undefined = {
      status: "pending",
      fetchStatus: "fetching",
      isPlaceholderData: false,
    };
    let usable = false;
    timing.operationStarted(51, false, true);
    const hook = renderHook(() =>
      useDisplayWait("settings-billing", query, usable, undefined, timing),
    );

    now = 150;
    query = undefined;
    hook.rerender();
    query = { status: "pending", fetchStatus: "fetching", isPlaceholderData: false };
    hook.rerender();
    now = 300;
    timing.receiveBatchLabel(51, "other-procedure-lag");
    query = { status: "success", fetchStatus: "idle", isPlaceholderData: false };
    usable = true;
    hook.rerender();

    expect(mockCaptureDisplayWait.mock.calls).toEqual([
      [
        {
          surface: "settings-billing",
          state: "waiting",
          outcome: "interrupted",
          duration: "0.1-1s",
        },
      ],
      [{ surface: "settings-billing", state: "waiting", outcome: "ready", duration: "0.1-1s" }],
    ]);
    hook.unmount();
  });

  it("does not attach initial timing after restoring usable cached data", () => {
    const timing = new OverviewDisplayTiming(mockCaptureDisplayWait);
    let query: DisplayWaitQuery = {
      status: "pending",
      fetchStatus: "idle",
      isPlaceholderData: false,
    };
    let usable = false;
    const hook = renderHook(() => useDisplayWait("overview", query, usable, undefined, timing));
    query = { status: "success", fetchStatus: "idle", isPlaceholderData: false };
    usable = true;
    now = 5;
    hook.rerender();
    query = { status: "pending", fetchStatus: "fetching", isPlaceholderData: false };
    usable = false;
    now = 10;
    hook.rerender();
    timing.onFetchStart(now);
    timing.onFetchFinished(10, 50);
    query = { status: "success", fetchStatus: "idle", isPlaceholderData: false };
    now = 350;
    hook.rerender();
    expect(mockCaptureDisplayWait).toHaveBeenCalledWith({
      surface: "overview",
      state: "waiting",
      outcome: "ready",
      duration: "0.1-1s",
    });
    expect(mockCaptureDisplayWait).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it("does not reopen timing after an interrupted fetch returns to pending idle", () => {
    const timing = new OverviewDisplayTiming(mockCaptureDisplayWait);
    let query: DisplayWaitQuery = {
      status: "pending",
      fetchStatus: "fetching",
      isPlaceholderData: false,
    };
    const hook = renderHook(() => useDisplayWait("overview", query, false, undefined, timing));
    now = 10;
    timing.onFetchStart(now);
    query = { status: "pending", fetchStatus: "idle", isPlaceholderData: false };
    now = 20;
    hook.rerender();
    query = { status: "pending", fetchStatus: "fetching", isPlaceholderData: false };
    now = 30;
    hook.rerender();
    timing.onFetchStart(now);
    timing.onFetchFinished(30, 50);
    query = { status: "success", fetchStatus: "idle", isPlaceholderData: false };
    now = 350;
    hook.rerender();
    expect(mockCaptureDisplayWait).toHaveBeenCalledWith({
      surface: "overview",
      state: "waiting",
      outcome: "ready",
      duration: "0.1-1s",
    });
    hook.unmount();
  });

  it("does not attach timing when focus is lost before settle", () => {
    const timing = new OverviewDisplayTiming(mockCaptureDisplayWait);
    let query: DisplayWaitQuery = {
      status: "pending",
      fetchStatus: "fetching",
      isPlaceholderData: false,
    };
    const hook = renderHook(() =>
      useDisplayWait("overview", query, query.status === "success", undefined, timing),
    );
    now = 10;
    timing.onFetchStart(now);
    mockScreenFocused.current = false;
    now = 20;
    hook.rerender();
    query = { status: "success", fetchStatus: "idle", isPlaceholderData: false };
    now = 350;
    hook.rerender();
    expect(mockCaptureDisplayWait).not.toHaveBeenCalled();
    hook.unmount();
  });

  it("interrupts the previous segment when the mode changes mid-fetch", () => {
    const wait = renderWait({
      surface: "activities",
      query: { status: "pending", fetchStatus: "fetching", isPlaceholderData: false },
      usable: false,
      mode: "completed",
    });
    now = 1500;
    wait.update({ mode: "upcoming" });
    now = 3000;
    wait.update({ query: { status: "success", fetchStatus: "idle" } });
    expect(mockCaptureDisplayWait.mock.calls).toEqual([
      [{ surface: "activities", state: "waiting", outcome: "interrupted", duration: "1-2s" }],
      [{ surface: "activities", state: "waiting", outcome: "ready", duration: "1-2s" }],
    ]);
    wait.unmount();
  });

  it("interrupts both segments when surface changes mid-fetch and unmounts pending", () => {
    const wait = renderWait({
      surface: "overview",
      query: { status: "pending", fetchStatus: "fetching", isPlaceholderData: false },
      usable: false,
    });
    now = 1500;
    wait.update({ surface: "sleep" });
    now = 4000;
    wait.unmount();
    expect(mockCaptureDisplayWait.mock.calls).toEqual([
      [{ surface: "overview", state: "waiting", outcome: "interrupted", duration: "1-2s" }],
      [{ surface: "sleep", state: "waiting", outcome: "interrupted", duration: "2-5s" }],
    ]);
  });

  it("reports a short overview wait split by hidden time", () => {
    const wait = renderWait({
      surface: "overview",
      query: { status: "pending", fetchStatus: "fetching", isPlaceholderData: false },
      usable: false,
    });
    now = 100;
    act(() => focusManager.setFocused(false));
    now = 2100;
    act(() => focusManager.setFocused(undefined));
    now = 2200.5;
    wait.update({ query: { status: "success", fetchStatus: "idle" } });
    expect(mockCaptureDisplayWait.mock.calls).toEqual([
      [{ surface: "overview", state: "waiting", outcome: "ready", duration: "0.1-1s" }],
    ]);
    wait.unmount();
  });

  it("skips undefined query, tracks fetching, interrupts when undefined again", () => {
    const tracker = displayWait.createDisplayWait("activity-detail", mockCaptureDisplayWait);
    const update = vi.spyOn(tracker, "update");
    const close = vi.spyOn(tracker, "close");
    vi.spyOn(displayWait, "createDisplayWait").mockReturnValueOnce(tracker);
    let query: DisplayWaitQuery | undefined;
    const hook = renderHook(() => useDisplayWait("activity-detail", query, false));
    expect(update).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect(mockCaptureDisplayWait.mock.calls).toEqual([]);
    query = { status: "pending", fetchStatus: "fetching", isPlaceholderData: false };
    hook.rerender();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      state: "waiting",
      status: "pending",
      fetchStatus: "fetching",
      isPlaceholderData: false,
    });
    expect(close).toHaveBeenCalledTimes(1);
    now = 1500;
    query = { status: "pending", fetchStatus: "fetching", isPlaceholderData: false };
    hook.rerender();
    expect(mockCaptureDisplayWait.mock.calls).toEqual([]);
    update.mockClear();
    close.mockClear();
    now = 1900;
    query = undefined;
    hook.rerender();
    expect(update).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect(mockCaptureDisplayWait.mock.calls).toEqual([
      [
        {
          surface: "activity-detail",
          state: "waiting",
          outcome: "interrupted",
          duration: "1-2s",
        },
      ],
    ]);
    hook.unmount();
  });
});
