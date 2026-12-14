import {
  createDisplayWait,
  type DisplayWaitQuery,
  type DisplayWaitSurface,
} from "@dofek/telemetry/display-wait";
import { focusManager } from "@tanstack/react-query";
import { useIsFocused } from "expo-router";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { captureDisplayWait } from "./telemetry";

function isFocused() {
  return focusManager.isFocused();
}

export function useDisplayWait(
  surface: DisplayWaitSurface,
  query: DisplayWaitQuery | undefined,
  usable: boolean,
  mode?: string,
): void {
  const focused = useSyncExternalStore(focusManager.subscribe, isFocused, isFocused);
  const screenFocused = useIsFocused();
  const tracker = useMemo(() => createDisplayWait(surface, captureDisplayWait), [surface]);
  const state = focused && screenFocused ? (usable ? "refresh" : "waiting") : "inactive";
  useEffect(() => {
    if (query === undefined) {
      tracker.close();
      return;
    }
    const { status, fetchStatus, isPlaceholderData } = query;
    tracker.update({
      state,
      status,
      fetchStatus,
      isPlaceholderData,
      mode,
    });
  }, [tracker, state, query, mode]);
  useEffect(() => () => tracker.close(), [tracker]);
}
