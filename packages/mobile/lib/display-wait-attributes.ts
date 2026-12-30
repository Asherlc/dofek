import type { DisplayWaitEvent } from "@dofek/telemetry/display-wait";
import type { OverviewDisplayTimingFields } from "./overview-display-timing";
import type { BillingBatchLabel } from "./settings-billing-display-timing";

export function displayWaitAttributes(
  event: DisplayWaitEvent,
  timing?: OverviewDisplayTimingFields,
  billingBatch?: BillingBatchLabel,
  billingAlreadyPending?: true,
): Record<string, string | boolean> {
  return {
    surface: event.surface,
    state: event.state,
    outcome: event.outcome,
    duration: event.duration,
    ...(timing
      ? { fetch_duration: timing.fetchDuration, post_fetch_duration: timing.postFetchDuration }
      : {}),
    ...(event.surface === "settings-billing" &&
    event.state === "waiting" &&
    event.outcome === "ready" &&
    billingBatch
      ? {
          billing_batch: billingBatch,
          ...(billingAlreadyPending ? { billing_already_pending: true } : {}),
        }
      : {}),
  };
}
