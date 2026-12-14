import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyOidcTimingPath,
  markOidcTimingOutcome,
  measureOidcPersistence,
  runOidcTiming,
} from "./timing.ts";

const { info } = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock("../../logger.ts", () => ({ logger: { info, warn: vi.fn(), error: vi.fn() } }));

let now = 0;

function timingLogs(): Array<Record<string, unknown>> {
  return info.mock.calls.filter((call) => call[0] === "mcp.oidc.timing").map((call) => call[1]);
}

beforeEach(() => {
  now = 0;
  info.mockClear();
  vi.spyOn(performance, "now").mockImplementation(() => now);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("classifyOidcTimingPath", () => {
  it("classifies only the fixed authorization, resume, and token paths", () => {
    expect(
      ["/authorize", "/authorize/", "/authorize/interaction-uid-123", "/token", "/token/"].map(
        classifyOidcTimingPath,
      ),
    ).toEqual([
      { route: "authorize", path: "/authorize" },
      { route: "authorize", path: "/authorize" },
      { route: "resume", path: "/authorize/:uid" },
      { route: "token", path: "/token" },
      { route: "token", path: "/token" },
    ]);
    for (const pathname of [
      "/revoke",
      "/userinfo",
      "/jwks",
      "/device",
      "/authorized",
      "/authorize-extra",
      "/token-extra",
      "/token/extra",
      "/authorize/a/b",
      "/.well-known/openid-configuration",
      "/",
    ]) {
      expect(classifyOidcTimingPath(pathname)).toBeNull();
    }
  });
});

describe("runOidcTiming", () => {
  it("logs exact safe fields on finish, counting persistence once per window", async () => {
    const response = new EventEmitter();
    const result = runOidcTiming("token", response, async () => {
      await measureOidcPersistence(async () => {
        await measureOidcPersistence(async () => {
          now += 30;
        });
        now += 10;
      });
      await measureOidcPersistence(async () => {
        now += 15;
      });
      markOidcTimingOutcome("grant_success");
      now += 5;
      return "done";
    });
    await expect(result).resolves.toBe("done");
    response.emit("finish");
    expect(timingLogs()).toEqual([
      {
        oidc_route: "token",
        oidc_outcome: "grant_success",
        oidc_duration_ms: 60,
        oidc_persistence_ms: 55,
      },
    ]);
  });

  it("logs ongoing persistence when finish fires during persistence", async () => {
    const response = new EventEmitter();
    const result = runOidcTiming("token", response, async () => {
      now += 5;
      await measureOidcPersistence(async () => {
        now += 10;
        response.emit("finish");
        now += 20;
      });
    });
    await result;
    response.emit("finish");
    expect(timingLogs()).toEqual([
      {
        oidc_route: "token",
        oidc_outcome: "other",
        oidc_duration_ms: 15,
        oidc_persistence_ms: 10,
      },
    ]);
  });

  it("defaults to other and still logs when the callback fails", async () => {
    const response = new EventEmitter();
    const result = runOidcTiming("authorize", response, async () => {
      await measureOidcPersistence(async () => {
        now += 25;
        throw new Error("synthetic persistence failure");
      });
    });
    const assertion = expect(result).rejects.toThrow("synthetic persistence failure");
    await assertion;
    response.emit("finish");

    expect(timingLogs()).toEqual([
      {
        oidc_route: "authorize",
        oidc_outcome: "other",
        oidc_duration_ms: 25,
        oidc_persistence_ms: 25,
      },
    ]);
  });

  it("keeps overlapping callbacks and out-of-order persistence windows attributed to their own request", async () => {
    const startAInner = Promise.withResolvers<void>();
    const gateAOuter = Promise.withResolvers<void>();
    const gateAInner = Promise.withResolvers<void>();
    const gateB = Promise.withResolvers<void>();
    const enteredAOuter = Promise.withResolvers<void>();
    const enteredAInner = Promise.withResolvers<void>();
    const enteredB = Promise.withResolvers<void>();
    const finishedAInner = Promise.withResolvers<void>();
    const responseA = new EventEmitter();
    const responseB = new EventEmitter();
    const runA = runOidcTiming("authorize", responseA, async () => {
      const outer = measureOidcPersistence(async () => {
        enteredAOuter.resolve();
        await gateAOuter.promise;
      });
      await startAInner.promise;
      const inner = measureOidcPersistence(async () => {
        enteredAInner.resolve();
        await gateAInner.promise;
        finishedAInner.resolve();
      });
      await Promise.all([outer, inner]);
      markOidcTimingOutcome("interaction_started");
    });
    await enteredAOuter.promise;

    now = 10;
    startAInner.resolve();
    await enteredAInner.promise;

    const runB = runOidcTiming("token", responseB, async () => {
      await measureOidcPersistence(async () => {
        enteredB.resolve();
        await gateB.promise;
      });
      markOidcTimingOutcome("grant_success");
    });
    await enteredB.promise;

    now = 30;
    gateB.resolve();
    await runB;
    responseB.emit("finish");

    now = 40;
    gateAInner.resolve();
    await finishedAInner.promise;
    now = 60;
    gateAOuter.resolve();
    await runA;
    responseA.emit("finish");

    expect(timingLogs()).toEqual([
      {
        oidc_route: "token",
        oidc_outcome: "grant_success",
        oidc_duration_ms: 20,
        oidc_persistence_ms: 20,
      },
      {
        oidc_route: "authorize",
        oidc_outcome: "interaction_started",
        oidc_duration_ms: 60,
        oidc_persistence_ms: 60,
      },
    ]);
  });

  it("ignores marks and runs unmeasured work outside a scope", async () => {
    expect(() => markOidcTimingOutcome("grant_success")).not.toThrow();
    await expect(measureOidcPersistence(async () => 7)).resolves.toBe(7);
    expect(timingLogs()).toEqual([]);
  });
});
