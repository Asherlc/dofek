import type { DisplayWaitEvent } from "@dofek/telemetry/display-wait";
import { describe, expect, it, vi } from "vitest";
import { SettingsBillingDisplayTiming } from "./settings-billing-display-timing";

const ready: DisplayWaitEvent = {
  surface: "settings-billing",
  state: "waiting",
  outcome: "ready",
  duration: "1-2s",
};

describe("SettingsBillingDisplayTiming", () => {
  it("keeps a request that starts before the wait effect and enriches one ready event", () => {
    const capture = vi.fn();
    const timing = new SettingsBillingDisplayTiming(capture);
    timing.operationStarted();
    timing.start();
    timing.receiveBatchLabel("other-procedure-lag");
    timing.captureEvent(ready);

    expect(capture).toHaveBeenCalledExactlyOnceWith(ready, undefined, "other-procedure-lag");
  });

  it("drops a hidden request label when Billing is reopened mid-request", () => {
    const capture = vi.fn();
    const timing = new SettingsBillingDisplayTiming(capture);
    timing.operationStarted();
    timing.close();
    timing.start();
    timing.receiveBatchLabel("other-procedure-lag");
    timing.captureEvent(ready);

    expect(capture).toHaveBeenCalledExactlyOnceWith(ready);
  });

  it("does not relabel a request that starts after the wait has already closed", () => {
    const capture = vi.fn();
    const timing = new SettingsBillingDisplayTiming(capture);
    timing.close();
    timing.operationStarted();
    timing.start();
    timing.receiveBatchLabel("other-procedure-lag");
    timing.captureEvent(ready);

    expect(capture).toHaveBeenCalledExactlyOnceWith(ready);
  });

  it("does not attach the label to a failure event", () => {
    const capture = vi.fn();
    const timing = new SettingsBillingDisplayTiming(capture);
    timing.operationStarted();
    timing.start();
    timing.receiveBatchLabel("solo");
    timing.captureEvent({ ...ready, outcome: "failure" });

    expect(capture).toHaveBeenCalledExactlyOnceWith({ ...ready, outcome: "failure" });
  });
});
