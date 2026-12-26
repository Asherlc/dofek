import { Platform } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const nativeModule = vi.hoisted(() => ({
  recordRoute: vi.fn(),
  recordPhase: vi.fn(),
  recordPostPhaseAnimationFrame: vi.fn(),
}));

const expoState = vi.hoisted(() => ({ throwOnRequire: false, requireCalls: 0 }));

vi.mock("expo", () => ({
  requireNativeModule: () => {
    expoState.requireCalls += 1;
    if (expoState.throwOnRequire) {
      throw new Error("AppHangTelemetry native module unavailable");
    }
    return nativeModule;
  },
}));

vi.mock("../../lib/telemetry", () => ({
  captureException: vi.fn(),
}));

vi.unmock("./index");

import { captureException } from "../../lib/telemetry";
import { recordHangTelemetryPhase, recordHangTelemetryRoute } from "./index";

describe("recordHangTelemetryRoute", () => {
  const originalOS = Platform.OS;

  beforeEach(() => {
    vi.clearAllMocks();
    expoState.throwOnRequire = false;
    expoState.requireCalls = 0;
    Platform.OS = originalOS;
  });

  afterEach(() => {
    Platform.OS = originalOS;
  });

  it("forwards the route template string to the native bridge on iOS", () => {
    recordHangTelemetryRoute("(tabs)/index");

    expect(nativeModule.recordRoute).toHaveBeenCalledWith("(tabs)/index");
  });

  it("forwards route templates without expanding route parameters", () => {
    recordHangTelemetryRoute("activity/[id]");

    expect(nativeModule.recordRoute).toHaveBeenCalledWith("activity/[id]");
  });

  it("is a no-op off iOS", () => {
    Platform.OS = "android";

    recordHangTelemetryRoute("(tabs)/index");

    expect(nativeModule.recordRoute).not.toHaveBeenCalled();
  });

  it("reports unexpected native failures without throwing", () => {
    const failure = new Error("native bridge unavailable");
    nativeModule.recordRoute.mockImplementationOnce(() => {
      throw failure;
    });

    expect(() => recordHangTelemetryRoute("settings")).not.toThrow();
    expect(captureException).toHaveBeenCalledWith(failure, {
      source: "app-hang-telemetry-route",
      route: "settings",
    });
  });

  it("imports fresh off iOS without resolving the native module", async () => {
    vi.resetModules();
    const { Platform: freshPlatform } = await import("react-native");
    freshPlatform.OS = "android";
    expoState.throwOnRequire = true;
    expoState.requireCalls = 0;

    const fresh = await import("./index");

    expect(typeof fresh.recordHangTelemetryRoute).toBe("function");
    expect(() => fresh.recordHangTelemetryRoute("(tabs)/index")).not.toThrow();
    expect(expoState.requireCalls).toBe(0);
    expect(nativeModule.recordRoute).not.toHaveBeenCalled();
  });

  it("memoizes a missing native module for the fresh JS runtime", async () => {
    vi.resetModules();
    const { Platform: freshPlatform } = await import("react-native");
    freshPlatform.OS = "ios";
    expoState.throwOnRequire = true;
    expoState.requireCalls = 0;

    const freshTelemetry = await import("../../lib/telemetry");
    const fresh = await import("./index");

    fresh.recordHangTelemetryRoute("(tabs)/index");
    fresh.recordHangTelemetryRoute("settings");

    expect(expoState.requireCalls).toBe(1);
    expect(freshTelemetry.captureException).toHaveBeenCalledTimes(1);
    expect(freshTelemetry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      source: "app-hang-telemetry-route",
      route: "(tabs)/index",
    });
    expect(nativeModule.recordRoute).not.toHaveBeenCalled();
  });
});

describe("recordHangTelemetryPhase", () => {
  const originalOS = Platform.OS;

  beforeEach(() => {
    vi.clearAllMocks();
    expoState.throwOnRequire = false;
    expoState.requireCalls = 0;
    Platform.OS = "ios";
  });

  afterEach(() => {
    Platform.OS = originalOS;
  });

  it("forwards allowlisted phase boundaries with only phase and started", () => {
    recordHangTelemetryPhase("authentication", "start");
    recordHangTelemetryPhase("authentication", "end");
    recordHangTelemetryPhase("foreground-focus", "start");

    expect(nativeModule.recordPhase.mock.calls).toEqual([
      ["authentication", true],
      ["authentication", false],
      ["foreground-focus", true],
    ]);
  });

  it.each(["splash-hide", "foreground-focus"] as const)(
    "records a post-end animation frame for %s through the public phase API",
    (phase) => {
      const callbacks: FrameRequestCallback[] = [];
      vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
        callbacks.push(callback);
        return callbacks.length;
      });
      nativeModule.recordPhase.mockReturnValueOnce(9);

      recordHangTelemetryPhase(phase, "end");
      expect(nativeModule.recordPostPhaseAnimationFrame).not.toHaveBeenCalled();
      callbacks[0]?.(123);

      expect(nativeModule.recordPostPhaseAnimationFrame).toHaveBeenCalledWith(phase, 9);
      vi.unstubAllGlobals();
    },
  );

  it("does not schedule a frame for a non-target phase", () => {
    const requestFrame = vi.fn();
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    nativeModule.recordPhase.mockReturnValueOnce(9);

    recordHangTelemetryPhase("authentication", "end");

    expect(requestFrame).not.toHaveBeenCalled();
    expect(nativeModule.recordPostPhaseAnimationFrame).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("sanitizes animation-frame scheduling errors", () => {
    vi.stubGlobal("requestAnimationFrame", () => {
      throw new Error("SENTINEL private scheduler details");
    });
    nativeModule.recordPhase.mockReturnValueOnce(10);

    recordHangTelemetryPhase("splash-hide", "end");

    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "App hang telemetry frame scheduling failed" }),
      { source: "app-hang-telemetry-frame" },
    );
    expect(JSON.stringify(vi.mocked(captureException).mock.calls)).not.toContain("SENTINEL");
    vi.unstubAllGlobals();
  });

  it("sanitizes asynchronous animation-frame native errors", () => {
    const callbacks: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callbacks.push(callback);
      return callbacks.length;
    });
    nativeModule.recordPhase.mockReturnValueOnce(11);
    nativeModule.recordPostPhaseAnimationFrame.mockImplementationOnce(() => {
      throw new Error("SENTINEL private callback details");
    });

    recordHangTelemetryPhase("foreground-focus", "end");
    callbacks[0]?.(456);

    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "App hang telemetry frame recording failed" }),
      { source: "app-hang-telemetry-frame" },
    );
    expect(JSON.stringify(vi.mocked(captureException).mock.calls)).not.toContain("SENTINEL");
    vi.unstubAllGlobals();
  });

  it("drops arbitrary runtime phase values without reflecting them anywhere", () => {
    // Simulate an untyped JS caller passing a value outside the phase union.
    const arbitraryPhase = "private-user-state";

    expect(() =>
      Reflect.apply(recordHangTelemetryPhase, undefined, [arbitraryPhase, "start"]),
    ).not.toThrow();
    expect(() =>
      Reflect.apply(recordHangTelemetryPhase, undefined, [arbitraryPhase, "end"]),
    ).not.toThrow();

    expect(nativeModule.recordPhase).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(captureException).mock.calls)).not.toContain(
      "private-user-state",
    );
  });

  it("sanitizes arbitrary native failure messages and phase values", () => {
    nativeModule.recordPhase.mockImplementationOnce(() => {
      throw new Error("SENTINEL_SECRET native detail");
    });

    expect(() => recordHangTelemetryPhase("authentication", "start")).not.toThrow();
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      source: "app-hang-telemetry-phase",
    });
    const reported = JSON.stringify(vi.mocked(captureException).mock.calls);
    expect(reported).not.toContain("SENTINEL_SECRET");
    expect(reported).not.toContain("authentication");
    expect(vi.mocked(captureException).mock.calls[0]?.[0]).toMatchObject({
      message: "App hang telemetry phase recording failed",
    });
  });

  it("is a no-op off iOS", () => {
    Platform.OS = "android";

    recordHangTelemetryPhase("authentication", "start");
    recordHangTelemetryPhase("authentication", "end");

    expect(nativeModule.recordPhase).not.toHaveBeenCalled();
  });

  it("memoizes a missing native module shared with route recording", async () => {
    vi.resetModules();
    const { Platform: freshPlatform } = await import("react-native");
    freshPlatform.OS = "ios";
    expoState.throwOnRequire = true;
    expoState.requireCalls = 0;

    const freshTelemetry = await import("../../lib/telemetry");
    const fresh = await import("./index");

    fresh.recordHangTelemetryPhase("authentication", "start");
    fresh.recordHangTelemetryRoute("(tabs)/index");
    fresh.recordHangTelemetryPhase("authentication", "end");

    expect(expoState.requireCalls).toBe(1);
    expect(freshTelemetry.captureException).toHaveBeenCalledTimes(1);
    expect(freshTelemetry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      source: "app-hang-telemetry-phase",
    });
    expect(freshTelemetry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "App hang telemetry phase recording failed" }),
      expect.anything(),
    );
    expect(JSON.stringify(vi.mocked(freshTelemetry.captureException).mock.calls)).not.toContain(
      "native module unavailable",
    );
    expect(nativeModule.recordPhase).not.toHaveBeenCalled();
    expect(nativeModule.recordRoute).not.toHaveBeenCalled();
  });
});
