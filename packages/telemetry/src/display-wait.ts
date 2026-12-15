export type DisplayWaitSurface = "sleep" | "sleep-findings" | ShortWaitSurface | VisibleWaitSurface;

export interface DisplayWaitEvent {
  surface: DisplayWaitSurface;
  state: "waiting" | "refresh" | "inactive";
  outcome: "ready" | "failure" | "interrupted";
  duration: "0.1-1s" | "1-2s" | "2-5s" | "5s+";
}

/** These screens report waits over 100 ms in all states. */
const SHORT_WAIT_SURFACES = [
  "activity-detail",
  "activity-performance",
  "data-sources",
  "provider-detail",
  "provider-records",
  "training",
  "training-load",
] as const;

type ShortWaitSurface = (typeof SHORT_WAIT_SURFACES)[number];

/** Report only visible waits over 100 ms on these screens. */
const VISIBLE_WAIT_SURFACES = [
  "overview",
  "overview-findings",
  "activities",
  "activities-overview",
  "activity-photos",
] as const;

type VisibleWaitSurface = (typeof VISIBLE_WAIT_SURFACES)[number];

const SHORT_WAIT_SURFACE_SET: ReadonlySet<DisplayWaitSurface> = new Set(SHORT_WAIT_SURFACES);
const VISIBLE_WAIT_SURFACE_SET: ReadonlySet<DisplayWaitSurface> = new Set(VISIBLE_WAIT_SURFACES);

/** The committed TanStack query scalars a display wait is measured against. */
export interface DisplayWaitQuery {
  status: "success" | "pending" | "error";
  fetchStatus: "fetching" | "paused" | "idle";
  isPlaceholderData: boolean;
}

interface DisplayWaitUpdate extends DisplayWaitQuery {
  state: DisplayWaitEvent["state"];
  mode?: string;
}

/**
 * Tracks one fetch segment at a time using a monotonic clock. A settle
 * wins over a simultaneous state flip (arriving data flips `waiting` to
 * `refresh` in the same render); a mode change always interrupts first.
 */
export function createDisplayWait(
  surface: DisplayWaitSurface,
  capture: (event: DisplayWaitEvent) => void,
) {
  let active: { state: DisplayWaitEvent["state"]; mode?: string; startedAt: number } | undefined;

  const finish = (outcome: DisplayWaitEvent["outcome"], now: number): void => {
    if (!active) return;
    const { state, startedAt } = active;
    active = undefined;
    const durationMs = now - startedAt;
    // Report only visible waits over 100 ms on these screens; refresh
    // and inactive are always suppressed there.
    const visibleOnly = VISIBLE_WAIT_SURFACE_SET.has(surface);
    if (visibleOnly && state !== "waiting") return;
    const isShortWait = SHORT_WAIT_SURFACE_SET.has(surface) || visibleOnly;
    if (isShortWait ? durationMs <= 100 : durationMs < 1000) return;
    const durationBucket =
      durationMs < 1000
        ? "0.1-1s"
        : durationMs < 2000
          ? "1-2s"
          : durationMs < 5000
            ? "2-5s"
            : "5s+";
    capture({
      surface,
      state,
      outcome,
      duration: durationBucket,
    });
  };

  return {
    update({ state, status, fetchStatus, isPlaceholderData, mode }: DisplayWaitUpdate) {
      const now = performance.now();
      if (active && active.mode !== mode) finish("interrupted", now);
      if (fetchStatus !== "fetching") {
        finish(
          fetchStatus === "paused"
            ? "interrupted"
            : status === "error"
              ? "failure"
              : status === "success" && !isPlaceholderData
                ? "ready"
                : "interrupted",
          now,
        );
        return;
      }
      if (active && active.state !== state) finish("interrupted", now);
      if (!active) active = { state, mode, startedAt: now };
    },
    close() {
      finish("interrupted", performance.now());
    },
  };
}
