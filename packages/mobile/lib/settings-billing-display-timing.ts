import type { DisplayWaitEvent } from "@dofek/telemetry/display-wait";
import type { OverviewDisplayTimingFields } from "./overview-display-timing";

export type BillingBatchLabel = "solo" | "no-significant-lag" | "other-procedure-lag";
type CaptureDisplayWait = (
  event: DisplayWaitEvent,
  timing?: OverviewDisplayTimingFields,
  billingBatch?: BillingBatchLabel,
) => void;

export class SettingsBillingDisplayTiming {
  readonly #capture: CaptureDisplayWait;
  #open: boolean | undefined;
  #requestStarted = false;
  #label: BillingBatchLabel | undefined;

  constructor(capture: CaptureDisplayWait) {
    this.#capture = capture;
  }

  get isOpen(): boolean {
    return this.#open === true;
  }

  start(): void {
    this.#open = true;
  }

  close(): void {
    this.#open = false;
    this.#requestStarted = false;
    this.#label = undefined;
  }

  operationStarted(): void {
    this.#requestStarted = this.#open !== false;
    this.#label = undefined;
  }

  receiveBatchLabel(label: BillingBatchLabel | undefined): void {
    this.#label = this.#open && this.#requestStarted ? label : undefined;
  }

  captureEvent(event: DisplayWaitEvent): void {
    const label =
      this.#open &&
      this.#requestStarted &&
      event.surface === "settings-billing" &&
      event.state === "waiting" &&
      event.outcome === "ready"
        ? this.#label
        : undefined;
    if (label) this.#capture(event, undefined, label);
    else this.#capture(event);
    this.close();
  }
}
