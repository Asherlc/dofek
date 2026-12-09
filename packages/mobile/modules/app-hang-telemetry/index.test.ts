import { Platform } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const nativeModule = vi.hoisted(() => ({
  recordRoute: vi.fn(),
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
import { recordHangTelemetryRoute } from "./index";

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
