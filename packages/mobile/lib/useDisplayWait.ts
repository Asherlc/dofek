import {
  createDisplayWait,
  type DisplayWaitQuery,
  type DisplayWaitSurface,
} from "@dofek/telemetry/display-wait";
import { focusManager } from "@tanstack/react-query";
import { useIsFocused } from "expo-router";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { OverviewDisplayTiming } from "./overview-display-timing";
import { captureDisplayWait } from "./telemetry";

type DisplayWaitTiming = Pick<OverviewDisplayTiming, "start" | "isOpen" | "captureEvent"> & {
  close(reason?: "hidden"): void;
};

function isFocused() {
  return focusManager.isFocused();
}

export function useDisplayWait(
  surface: DisplayWaitSurface,
  query: DisplayWaitQuery | undefined,
  usable: boolean,
  mode?: string,
  timing?: DisplayWaitTiming,
): void {
  const focused = useSyncExternalStore(focusManager.subscribe, isFocused, isFocused);
  const screenFocused = useIsFocused();
  const tracker = useMemo(
    () =>
      createDisplayWait(surface, (event) => {
        if (timing) timing.captureEvent(event, performance.now());
        else captureDisplayWait(event);
      }),
    [surface, timing],
  );
  const state = focused && screenFocused ? (usable ? "refresh" : "waiting") : "inactive";
  useEffect(() => {
    if (query === undefined) {
      timing?.close(state === "inactive" ? undefined : "hidden");
      tracker.close();
      return;
    }
    const { status, fetchStatus, isPlaceholderData } = query;
    const initialColdWait =
      state === "waiting" &&
      status === "pending" &&
      fetchStatus === "fetching" &&
      !isPlaceholderData;
    const initialRestorePending =
      state === "waiting" &&
      status === "pending" &&
      fetchStatus === "idle" &&
      !isPlaceholderData &&
      timing !== undefined &&
      !timing.isOpen;
    if (initialColdWait) {
      timing?.start();
    } else if (state === "inactive" || isPlaceholderData || fetchStatus === "fetching") {
      timing?.close();
    }
    tracker.update({
      state,
      status,
      fetchStatus,
      isPlaceholderData,
      mode,
    });
    if (fetchStatus !== "fetching" && !initialRestorePending) {
      timing?.close();
    }
  }, [tracker, state, query, mode, timing]);
  useEffect(() => () => tracker.close(), [tracker]);
}
