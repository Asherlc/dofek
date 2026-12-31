import type { DisplayWaitEvent } from "@dofek/telemetry/display-wait";
import type { OverviewDisplayTimingFields } from "./overview-display-timing";

export type BillingBatchLabel = "solo" | "no-significant-lag" | "other-procedure-lag";
type CaptureDisplayWait = (
  event: DisplayWaitEvent,
  timing?: OverviewDisplayTimingFields,
  billingBatch?: BillingBatchLabel,
  billingAlreadyPending?: true,
) => void;

interface PendingBillingOperation {
  id: number;
  alreadyPending: boolean;
  label?: BillingBatchLabel;
}

export class SettingsBillingDisplayTiming {
  readonly #capture: CaptureDisplayWait;
  #open = false;
  #operation: PendingBillingOperation | undefined;

  constructor(capture: CaptureDisplayWait) {
    this.#capture = capture;
  }

  get isOpen(): boolean {
    return this.#open;
  }

  start(): void {
    this.#open = true;
  }

  close(reason?: "hidden"): void {
    if (!(reason === "hidden" && !this.#open && this.#operation?.alreadyPending)) {
      this.#operation = undefined;
    }
    this.#open = false;
  }

  operationStarted(id: number, alreadyPending: boolean, focused: boolean): void {
    this.#operation = focused ? { id, alreadyPending } : undefined;
  }

  receiveBatchLabel(id: number, label: BillingBatchLabel | undefined): void {
    const operation = this.#operation;
    if (operation?.id !== id) return;
    if (!this.#open) {
      this.#operation = undefined;
      return;
    }
    operation.label = label;
  }

  captureEvent(event: DisplayWaitEvent): void {
    const operation = this.#operation;
    const label =
      this.#open &&
      operation &&
      event.surface === "settings-billing" &&
      event.state === "waiting" &&
      event.outcome === "ready"
        ? operation.label
        : undefined;
    if (label && operation) {
      if (operation.alreadyPending) this.#capture(event, undefined, label, true);
      else this.#capture(event, undefined, label);
    } else this.#capture(event);
    this.#open = false;
    this.#operation = undefined;
  }
}
