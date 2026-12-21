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

  it("posts once per provider concurrently with provider-specific IDs", async () => {
    const started: string[] = [];
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ticks = new ClimbingTicks([
      {
        providerId: "openbeta",
        routeUrl: () => null,
        post: async (value) => {
          started.push(value.climbId);
          await gate;
          return "ob-1";
        },
      },
      {
        providerId: "kaya",
        routeUrl: () => null,
        post: async (value) => {
          started.push(value.climbId);
          await gate;
          return "k-1";
        },
      },
      { providerId: "openbeta", routeUrl: () => null, post: async () => "duplicate" },
    ]);
    const sharedTick: Omit<ClimbTick, "climbId"> = {
      name: tick.name,
      date: tick.date,
      discipline: tick.discipline,
      outcome: tick.outcome,
      notes: "shared note",
    };
    const pending = ticks.postAll(sharedTick, { openbeta: "ob-route", kaya: "k-route" });
    await Promise.resolve();
    expect(started).toEqual(["ob-route", "k-route"]);
    release?.();
    await expect(pending).resolves.toEqual([
      { providerId: "openbeta", status: "fulfilled", value: "ob-1" },
      { providerId: "kaya", status: "fulfilled", value: "k-1" },
    ]);
  });

  it("reports missing IDs, manual providers, and unconfigured IDs independently", async () => {
    const sent: string[] = [];
    const ticks = new ClimbingTicks([
      {
        providerId: "openbeta",
        routeUrl: () => null,
        post: async (value) => {
          sent.push(`${value.climbId}:${value.name}:${value.date}:${value.notes}`);
          return "  ";
        },
      },
      new MountainProjectTicks(),
      {
        providerId: "thecrag",
        routeUrl: () => null,
        post: async (value) => {
          sent.push(value.climbId);
          return "should-not-send";
        },
      },
    ]);
    const ids = {
      openbeta: "ob",
      "mountain-project": "mp",
      thecrag: "  ",
      kaya: "kaya",
    };
    const sharedTick: Omit<ClimbTick, "climbId"> = {
      name: tick.name,
      date: tick.date,
      discipline: tick.discipline,
      outcome: tick.outcome,
      notes: "shared note",
    };
    const results = await ticks.postAll(sharedTick, ids);
    expect(sent).toEqual(["ob:Cheddar Corner:2026-12-01:shared note"]);
    expect(results.map(({ providerId, status }) => [providerId, status])).toEqual([
      ["openbeta", "rejected"],
      ["mountain-project", "rejected"],
      ["thecrag", "rejected"],
      ["kaya", "rejected"],
    ]);
  });

  it("ignores inherited route IDs and reports them as missing", async () => {
    const sent: string[] = [];
    const ticks = new ClimbingTicks([
      {
        providerId: "openbeta",
        routeUrl: () => null,
        post: async () => {
          sent.push("sent");
          return "id";
        },
      },
    ]);
    const inherited: Partial<Record<"openbeta", string>> = {};
    Object.setPrototypeOf(inherited, { openbeta: "route-1" });
    const results = await ticks.postAll(tick, inherited);
    expect(sent).toEqual([]);
    expect(results[0]).toMatchObject({ providerId: "openbeta", status: "rejected" });
  });

  it("returns mixed outcomes and rejects blank receipt IDs", async () => {
    const ticks = new ClimbingTicks([
      { providerId: "openbeta", routeUrl: () => null, post: async () => "ok" },
      {
        providerId: "kaya",
        routeUrl: () => null,
        post: async () => {
          throw new Error("offline");
        },
      },
      { providerId: "thecrag", routeUrl: () => null, post: async () => "" },
    ]);
    const results = await ticks.postAll(tick, { openbeta: "ob", kaya: "k", thecrag: "t" });
    expect(results[0]).toEqual({ providerId: "openbeta", status: "fulfilled", value: "ok" });
    expect(results[1]).toMatchObject({
      providerId: "kaya",
      status: "rejected",
      reason: new Error("offline"),
    });
    expect(results[2]).toMatchObject({ providerId: "thecrag", status: "rejected" });
  });
});
