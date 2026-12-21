import { describe, expect, it } from "vitest";
import { ClimbingTicks, type ClimbTick, MountainProjectTicks } from "./ticks.ts";

const tick: ClimbTick = {
  climbId: "105736399",
  name: "Cheddar Corner",
  date: "2026-12-01",
  discipline: "lead",
  outcome: "Flash",
};

describe("climbing ticks", () => {
  it("only routes requests to configured providers", async () => {
    const ticks = new ClimbingTicks([
      { providerId: "openbeta", routeUrl: () => null, post: async (value) => value.name },
    ]);
    expect(await ticks.post("openbeta", tick)).toBe(tick.name);
    expect(ticks.routeUrl("mountain-project", tick.climbId)).toBeNull();
    await expect(ticks.post("mountain-project", tick)).rejects.toThrow("configured");
  });

  it("keeps Mountain Project assisted and validates the entire ID", async () => {
    const ticks = new ClimbingTicks([new MountainProjectTicks()]);
    expect(ticks.routeUrl("mountain-project", tick.climbId)).toBe(
      "https://www.mountainproject.com/route/105736399",
    );
    expect(ticks.routeUrl("mountain-project", "123/../bad")).toBeNull();
    await expect(ticks.post("mountain-project", tick)).rejects.toThrow("manual");
  });
});
