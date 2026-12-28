import type { DisplayWaitEvent } from "@dofek/telemetry/display-wait";

export type OverviewTimingBucket =
  | "<50ms"
  | "50-100ms"
  | "100-250ms"
  | "250-500ms"
  | "500ms-1s"
  | "1s+";

export interface OverviewDisplayTimingFields {
  fetchDuration: OverviewTimingBucket;
  postFetchDuration: OverviewTimingBucket;
}

function durationBucket(duration: number): OverviewTimingBucket {
  if (duration < 50) return "<50ms";
  if (duration < 100) return "50-100ms";
  if (duration < 250) return "100-250ms";
  if (duration < 500) return "250-500ms";
  if (duration < 1000) return "500ms-1s";
  return "1s+";
}

export class OverviewDisplayTiming {
  #open = false;
  #sealed = false;
  #fetchStartedAt: number | undefined;
  #fetchFinishedAt: number | undefined;
  #capture: (event: DisplayWaitEvent, timing?: OverviewDisplayTimingFields) => void;

  constructor(capture: (event: DisplayWaitEvent, timing?: OverviewDisplayTimingFields) => void) {
    this.#capture = capture;
  }

  get isOpen(): boolean {
    return this.#open;
  }

  start(): void {
    if (!this.#sealed) this.#open = true;
  }

  onFetchStart(at: number): void {
    if (!this.#open) return;
    if (this.#fetchStartedAt !== undefined) {
      this.close();
      return;
    }
    this.#fetchStartedAt = at;
  }

  onFetchFinished(startedAt: number, finishedAt: number): void {
    if (this.#open && this.#fetchStartedAt === startedAt) this.#fetchFinishedAt = finishedAt;
  }

  captureEvent(event: DisplayWaitEvent, readyAt: number): void {
    if (
      this.#open &&
      (event.surface === "overview" || event.surface === "overview-findings") &&
      event.state === "waiting" &&
      event.outcome === "ready" &&
      this.#fetchStartedAt !== undefined &&
      this.#fetchFinishedAt !== undefined &&
      this.#fetchFinishedAt <= readyAt
    ) {
      this.#capture(event, {
        fetchDuration: durationBucket(this.#fetchFinishedAt - this.#fetchStartedAt),
        postFetchDuration: durationBucket(readyAt - this.#fetchFinishedAt),
      });
    } else {
      this.#capture(event);
    }
    this.close();
  }

  close(): void {
    this.#open = false;
    this.#sealed = true;
    this.#fetchStartedAt = undefined;
    this.#fetchFinishedAt = undefined;
  }
}
