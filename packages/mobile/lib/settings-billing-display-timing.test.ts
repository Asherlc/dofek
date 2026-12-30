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
    timing.operationStarted(1, false, true);
    timing.start();
    timing.receiveBatchLabel(1, "other-procedure-lag");
    timing.captureEvent(ready);

    expect(capture).toHaveBeenCalledExactlyOnceWith(ready, undefined, "other-procedure-lag");
  });

  it("drops a batch label received before the wait opens", () => {
    const capture = vi.fn();
    const timing = new SettingsBillingDisplayTiming(capture);
    timing.operationStarted(9, true, true);
    timing.receiveBatchLabel(9, "other-procedure-lag");
    timing.start();
    timing.captureEvent(ready);

    expect(capture).toHaveBeenCalledExactlyOnceWith(ready);
  });

  it("drops a hidden request label when Billing is reopened mid-request", () => {
    const capture = vi.fn();
    const timing = new SettingsBillingDisplayTiming(capture);
    timing.operationStarted(4, false, true);
    timing.close("hidden");
    timing.start();
    timing.receiveBatchLabel(4, "other-procedure-lag");
    timing.captureEvent(ready);

    expect(capture).toHaveBeenCalledExactlyOnceWith(ready);
  });

  it("ignores a result from a stale operation after a newer request starts", () => {
    const capture = vi.fn();
    const timing = new SettingsBillingDisplayTiming(capture);
    timing.operationStarted(6, false, true);
    timing.start();
    timing.operationStarted(7, false, true);
    timing.receiveBatchLabel(6, "other-procedure-lag");
    timing.receiveBatchLabel(7, "solo");
    timing.captureEvent(ready);

    expect(capture).toHaveBeenCalledExactlyOnceWith(ready, undefined, "solo");
  });

  it("does not attach the label to a failure event", () => {
    const capture = vi.fn();
    const timing = new SettingsBillingDisplayTiming(capture);
    timing.operationStarted(8, false, true);
    timing.start();
    timing.receiveBatchLabel(8, "solo");
    timing.captureEvent({ ...ready, outcome: "failure" });

    expect(capture).toHaveBeenCalledExactlyOnceWith({ ...ready, outcome: "failure" });
  });

  it("does not attach a label to an interrupted wait", () => {
    const capture = vi.fn();
    const timing = new SettingsBillingDisplayTiming(capture);
    timing.operationStarted(10, false, true);
    timing.start();
    timing.receiveBatchLabel(10, "solo");
    timing.captureEvent({ ...ready, outcome: "interrupted" });

    expect(capture).toHaveBeenCalledExactlyOnceWith({ ...ready, outcome: "interrupted" });
  });
});
