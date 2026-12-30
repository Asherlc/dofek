import type { DisplayWaitEvent } from "@dofek/telemetry/display-wait";
import { describe, expect, it } from "vitest";
import { displayWaitAttributes } from "./display-wait-attributes";

const event: DisplayWaitEvent = {
  surface: "settings-billing",
  state: "waiting",
  outcome: "ready",
  duration: "1-2s",
};

describe("displayWaitAttributes", () => {
  it("projects the fixed display-wait and billing label attributes", () => {
    expect(displayWaitAttributes(event, undefined, "other-procedure-lag")).toEqual({
      surface: "settings-billing",
      state: "waiting",
      outcome: "ready",
      duration: "1-2s",
      billing_batch: "other-procedure-lag",
    });
  });

  it("marks category changes as a partial wait without adding another event", () => {
    expect(displayWaitAttributes(event, undefined, "other-procedure-lag", true)).toEqual({
      surface: "settings-billing",
      state: "waiting",
      outcome: "ready",
      duration: "1-2s",
      billing_batch: "other-procedure-lag",
      billing_already_pending: true,
    });
  });

  it("keeps overview timing fields and excludes private event properties", () => {
    const privateEvent = {
      ...event,
      surface: "overview" as const,
      userId: "private-user",
      route: "/private-route",
    };
    expect(
      displayWaitAttributes(
        privateEvent,
        {
          fetchDuration: "100-250ms",
          postFetchDuration: "50-100ms",
        },
        "solo",
      ),
    ).toEqual({
      surface: "overview",
      state: "waiting",
      outcome: "ready",
      duration: "1-2s",
      fetch_duration: "100-250ms",
      post_fetch_duration: "50-100ms",
    });
  });

  it.each([
    ["failure", { ...event, outcome: "failure" as const }],
    ["interrupt", { ...event, outcome: "interrupted" as const }],
    ["unrelated surface", { ...event, surface: "overview" as const }],
  ] as const)("omits billing attribution for %s", (_name, ineligibleEvent) => {
    expect(displayWaitAttributes(ineligibleEvent, undefined, "solo")).not.toHaveProperty(
      "billing_batch",
    );
  });
});
