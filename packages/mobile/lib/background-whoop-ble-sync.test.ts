import { Alert, AppState } from "react-native";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import {
  configureUpload as nativeConfigureUpload,
  retryConnection as nativeRetryConnection,
} from "../modules/whoop-ble";
import {
  initBackgroundWhoopBleSync,
  retryWhoopBleConnection,
  syncWhoopBle,
  teardownBackgroundWhoopBleSync,
} from "./background-whoop-ble-sync";
import * as telemetry from "./telemetry";
import type { WhoopBleSyncDeps } from "./whoop-ble-sync-types";
import { makeWhoopCaptureStats, makeWhoopDeviceSummary } from "./whoop-ble-test-helpers";
import {
  configureWhoopUploads,
  disableWhoopUploads,
  purgeWhoopAccountState,
} from "./whoop-upload-session";

let stateChanged: (state: string) => void;
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  AppState: {
    currentState: "active",
    addEventListener: vi.fn((_event, callback) => {
      stateChanged = callback;
      return { remove: vi.fn() };
    }),
  },
}));
const context = {
  userId: "user-1",
  serverURL: "https://example.com",
  token: "session",
  headers: { "x-app-version": "1" },
};
function deps() {
  return {
    addCaptureErrorListener: vi
      .fn<WhoopBleSyncDeps["addCaptureErrorListener"]>()
      .mockReturnValue({ remove: vi.fn() }),
    configureUpload: vi.fn().mockResolvedValue("configured"),
    flushUploads: vi.fn().mockResolvedValue(undefined),
    getDataPathStats: vi.fn().mockImplementation(async () => makeWhoopCaptureStats()),
    getDeviceSummary: vi.fn().mockResolvedValue(makeWhoopDeviceSummary()),
    findWhoop: vi.fn().mockResolvedValue({ id: "strap", name: "WHOOP" }),
    connect: vi.fn().mockResolvedValue(true),
    startImuStreaming: vi.fn().mockResolvedValue(true),
    stopImuStreaming: vi.fn().mockResolvedValue(true),
    disconnect: vi.fn(),
    addConnectionStateListener: vi
      .fn<WhoopBleSyncDeps["addConnectionStateListener"]>()
      .mockReturnValue({ remove: vi.fn() }),
    retryConnection: vi.fn().mockResolvedValue(true),
    addDeviceStateListener: vi.fn().mockReturnValue({ remove: vi.fn() }),
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
describe("native WHOOP lifecycle", () => {
  beforeEach(() => {
    vi.spyOn(telemetry, "captureException");
    vi.clearAllMocks();
    AppState.currentState = "active";
  });
  afterEach(() => teardownBackgroundWhoopBleSync());
  it.each(["active", "background"] as const)(
    "does not connect a session retired during configuration while %s",
    async (appState) => {
      AppState.currentState = appState;
      const native = deps();
      const configured = deferred<"configured" | "superseded">();
      native.configureUpload.mockImplementationOnce(() => configured.promise);
      const initializing = initBackgroundWhoopBleSync(context, native);
      try {
        await Promise.resolve();
        expect(native.findWhoop).not.toHaveBeenCalled();
        teardownBackgroundWhoopBleSync();
      } finally {
        configured.resolve("configured");
        await initializing;
      }
      expect(native.connect).not.toHaveBeenCalled();
    },
  );
  it("does not retire a replacement when an older configuration rejects", async () => {
    const old = deps();
    let reject!: (error: Error) => void;
    old.configureUpload.mockImplementationOnce(
      () =>
        new Promise<"configured" | "superseded">((_resolve, fail) => {
          reject = fail;
        }),
    );
    const initializing = initBackgroundWhoopBleSync(context, old);
    const failed = expect(initializing).rejects.toThrow("old queue unavailable");
    const replacement = deps();
    await initBackgroundWhoopBleSync({ ...context, token: "replacement" }, replacement);
    reject(new Error("old queue unavailable"));
    await failed;
    replacement.flushUploads.mockClear();
    await syncWhoopBle();
    expect(replacement.flushUploads).toHaveBeenCalledOnce();
    expect(replacement.disconnect).not.toHaveBeenCalled();
  });
  it("reports a rejected foreground flush and continues the live connection", async () => {
    AppState.currentState = "background";
    const native = deps();
    await initBackgroundWhoopBleSync(context, native);
    const failure = new Error("Native delivery unavailable");
    native.flushUploads.mockRejectedValueOnce(failure);
    AppState.currentState = "active";
    await stateChanged("active");
    expect(telemetry.captureException).toHaveBeenCalledWith(failure, {
      source: "whoop-ble-foreground-flush",
    });
    expect(native.connect).toHaveBeenCalledOnce();
  });
  it("reports a late diagnostic failure without borrowing the replacement lifetime", async () => {
    const native = deps();
    let reject!: (error: Error) => void;
    native.getDataPathStats.mockImplementationOnce(
      () =>
        new Promise<ReturnType<typeof makeWhoopCaptureStats>>((_resolve, fail) => {
          reject = fail;
        }),
    );
    await initBackgroundWhoopBleSync(context, native);
    await initBackgroundWhoopBleSync({ ...context, token: "replacement" }, deps());
    const failure = new Error("Retired queue unavailable");
    reject(failure);
    await vi.waitFor(() =>
      expect(telemetry.captureException).toHaveBeenCalledWith(failure, {
        source: "whoop-ble-capture-diagnostics",
        trigger: "initial",
        retiredLifetime: true,
      }),
    );
  });
  it("configures account ownership before capture and flushes native delivery", async () => {
    const native = deps();
    await initBackgroundWhoopBleSync(context, native);
    expect(native.configureUpload).toHaveBeenCalledWith(context);
    expect(native.configureUpload.mock.invocationCallOrder[0]).toBeLessThan(
      native.connect.mock.invocationCallOrder[0] ?? 0,
    );
    expect(native.startImuStreaming).toHaveBeenCalledOnce();
    expect(native.flushUploads).toHaveBeenCalled();
  });
  it("starts collection after configured background startup without waiting for foreground", async () => {
    AppState.currentState = "background";
    const native = deps();
    await initBackgroundWhoopBleSync(context, native);
    expect(native.configureUpload).toHaveBeenCalledWith(context);
    expect(native.flushUploads).toHaveBeenCalledOnce();
    expect(native.findWhoop).toHaveBeenCalledOnce();
    expect(native.connect).toHaveBeenCalledWith("strap");
    expect(native.startImuStreaming).toHaveBeenCalledOnce();
    AppState.currentState = "active";
    await stateChanged("active");
    expect(native.connect).toHaveBeenCalledOnce();
    expect(native.startImuStreaming).toHaveBeenCalledOnce();
  });
  it("flushes queued uploads and reads the native journal after a search finds no strap", async () => {
    const native = deps();
    const info = vi.spyOn(telemetry.logger, "info");
    native.findWhoop.mockResolvedValue(null);
    await initBackgroundWhoopBleSync(context, native);
    expect(native.findWhoop).toHaveBeenCalledOnce();
    const [search] = native.findWhoop.mock.invocationCallOrder;
    assert.isDefined(search);
    expect(native.getDataPathStats.mock.invocationCallOrder.at(-1)).toBeGreaterThan(search);
    expect(info).toHaveBeenCalledWith(
      "whoop-ble",
      "capture_snapshot",
      expect.objectContaining({ trigger: "initial_settled" }),
    );
    expect(native.flushUploads).toHaveBeenCalled();
  });
  it("treats NO_SERVICE during startup as an unsupported device without Sentry or IMU", async () => {
    const native = deps();
    const unsupported = Object.assign(new Error("WHOOP service not found"), { code: "NO_SERVICE" });
    native.connect.mockRejectedValueOnce(unsupported);
    await initBackgroundWhoopBleSync(context, native);
    expect(native.startImuStreaming).not.toHaveBeenCalled();
    expect(telemetry.captureException).not.toHaveBeenCalledWith(
      unsupported,
      expect.objectContaining({ source: "whoop-ble-init-sync" }),
    );
    expect(Alert.alert).not.toHaveBeenCalled();
  });
  it("treats NO_SERVICE during foreground activation without Sentry or IMU", async () => {
    AppState.currentState = "background";
    const native = deps();
    native.findWhoop.mockResolvedValue(null);
    await initBackgroundWhoopBleSync(context, native);
    vi.mocked(telemetry.captureException).mockClear();
    const unsupported = Object.assign(new Error("WHOOP service not found"), { code: "NO_SERVICE" });
    native.findWhoop.mockResolvedValue({ id: "strap", name: "WHOOP" });
    native.connect.mockRejectedValueOnce(unsupported);
    AppState.currentState = "active";
    await stateChanged("active");
    expect(native.startImuStreaming).not.toHaveBeenCalled();
    expect(telemetry.captureException).not.toHaveBeenCalledWith(
      unsupported,
      expect.objectContaining({ source: "whoop-ble-foreground-sync" }),
    );
    expect(Alert.alert).not.toHaveBeenCalled();
  });
  it.each(["TIMEOUT", "CONNECT_CANCELLED"])("reports %s during active startup", async (code) => {
    const native = deps();
    const failure = Object.assign(new Error("Connection failed"), { code });
    native.connect.mockRejectedValueOnce(failure);
    await initBackgroundWhoopBleSync(context, native);
    expect(telemetry.captureException).toHaveBeenCalledWith(failure, {
      source: "whoop-ble-init-sync",
      retiredLifetime: false,
    });
    expect(native.startImuStreaming).not.toHaveBeenCalled();
  });
  it.each([
    { phase: "startup", code: "CONNECT_CANCELLED", reportsFailure: false },
    { phase: "foreground", code: "CONNECT_CANCELLED", reportsFailure: false },
    { phase: "startup", code: "DISCONNECTED", reportsFailure: true },
  ])(
    "reports $code from retired $phase only when unexpected",
    async ({ phase, code, reportsFailure }) => {
      const native = deps();
      const failure = Object.assign(new Error("Disconnected"), { code });
      const started = deferred<void>();
      const settled = deferred<void>();
      native.connect.mockImplementationOnce(async () => {
        started.resolve(undefined);
        await settled.promise;
        throw failure;
      });
      native.disconnect.mockImplementationOnce(() => settled.resolve(undefined));
      if (phase === "foreground") {
        native.findWhoop.mockResolvedValueOnce(null);
        await initBackgroundWhoopBleSync(context, native);
      }
      const connecting =
        phase === "startup" ? initBackgroundWhoopBleSync(context, native) : stateChanged("active");
      await started.promise;

      const replacement = deps();
      await initBackgroundWhoopBleSync({ ...context, token: "replacement" }, replacement);
      await connecting;

      if (reportsFailure) {
        expect(telemetry.captureException).toHaveBeenCalledWith(failure, {
          source: "whoop-ble-init-sync",
          retiredLifetime: true,
        });
      } else {
        expect(telemetry.captureException).not.toHaveBeenCalled();
      }
      expect(native.disconnect).toHaveBeenCalledOnce();
      expect(replacement.startImuStreaming).toHaveBeenCalledOnce();
    },
  );
  it("background refresh flushes without requiring a connection", async () => {
    AppState.currentState = "background";
    const native = deps();
    native.findWhoop.mockResolvedValue(null);
    await initBackgroundWhoopBleSync(context, native);
    native.flushUploads.mockClear();
    native.findWhoop.mockClear();
    await syncWhoopBle();
    expect(native.flushUploads).toHaveBeenCalledOnce();
    expect(native.findWhoop).not.toHaveBeenCalled();
  });
  it("retries background connection only while uploads are configured", async () => {
    AppState.currentState = "background";
    await retryWhoopBleConnection();
    expect(nativeRetryConnection).not.toHaveBeenCalled();
    const native = deps();
    native.retryConnection = vi.mocked(nativeRetryConnection).mockResolvedValue(true);
    const configured = deferred<"configured" | "superseded">();
    native.configureUpload.mockImplementationOnce(() => configured.promise);
    const initializing = initBackgroundWhoopBleSync(context, native);
    await retryWhoopBleConnection();
    expect(native.retryConnection).not.toHaveBeenCalled();
    await syncWhoopBle();
    expect(native.flushUploads).not.toHaveBeenCalled();
    configured.resolve("configured");
    await initializing;
    await retryWhoopBleConnection();
    expect(native.retryConnection).toHaveBeenCalledOnce();
    teardownBackgroundWhoopBleSync();
    await retryWhoopBleConnection();
    expect(native.retryConnection).toHaveBeenCalledOnce();
  });
  it.each(["teardown", "replacement"])(
    "disconnects a pending background retry on session %s",
    async (retirement) => {
      AppState.currentState = "background";
      const native = deps();
      const retried = deferred<boolean>();
      native.retryConnection.mockReturnValueOnce(retried.promise);
      await initBackgroundWhoopBleSync(context, native);
      const retrying = retryWhoopBleConnection();
      try {
        expect(native.retryConnection).toHaveBeenCalledOnce();
        if (retirement === "replacement") {
          await initBackgroundWhoopBleSync({ ...context, userId: "user-2" }, deps());
        } else {
          teardownBackgroundWhoopBleSync();
        }
        expect(native.disconnect).toHaveBeenCalledOnce();
      } finally {
        retried.resolve(false);
        await retrying;
      }
    },
  );
  it("disconnects a background scan when retry returns false", async () => {
    AppState.currentState = "background";
    const native = deps();
    native.retryConnection.mockResolvedValueOnce(false);
    await initBackgroundWhoopBleSync(context, native);
    await retryWhoopBleConnection();
    teardownBackgroundWhoopBleSync();
    expect(native.disconnect).toHaveBeenCalledOnce();
  });
  it("propagates configuration failure before capture starts", async () => {
    const native = deps();
    native.retryConnection = vi.mocked(nativeRetryConnection).mockResolvedValue(true);
    native.configureUpload.mockRejectedValueOnce(new Error("queue unavailable"));
    await expect(initBackgroundWhoopBleSync(context, native)).rejects.toThrow("queue unavailable");
    await retryWhoopBleConnection();
    expect(native.retryConnection).not.toHaveBeenCalled();
    expect(native.findWhoop).not.toHaveBeenCalled();
  });
  it("removes partially installed listeners when startup fails", async () => {
    const native = deps();
    native.flushUploads.mockImplementation(() => {
      throw new Error("queue unavailable");
    });
    await expect(initBackgroundWhoopBleSync(context, native)).rejects.toThrow("queue unavailable");
    expect(native.addCaptureErrorListener.mock.results[0]?.value.remove).toHaveBeenCalledOnce();
    expect(native.addConnectionStateListener.mock.results[0]?.value.remove).toHaveBeenCalledOnce();
    expect(
      vi.mocked(AppState.addEventListener).mock.results[0]?.value.remove,
    ).toHaveBeenCalledOnce();
    native.flushUploads.mockClear();
    await syncWhoopBle();
    expect(native.flushUploads).not.toHaveBeenCalled();
  });
  it("keeps discovery single-flight across foreground reentry", async () => {
    const native = deps();
    const found = deferred<{ id: string; name: string }>();
    native.findWhoop.mockReturnValue(found.promise);
    const initializing = initBackgroundWhoopBleSync(context, native);
    await vi.waitFor(() => expect(native.findWhoop).toHaveBeenCalledOnce());
    AppState.currentState = "background";
    stateChanged("background");
    AppState.currentState = "active";
    stateChanged("active");
    expect(native.findWhoop).toHaveBeenCalledOnce();
    found.resolve({ id: "strap", name: "WHOOP" });
    await initializing;
    expect(native.connect).toHaveBeenCalledOnce();
    expect(native.startImuStreaming).toHaveBeenCalledOnce();
  });
  it("does not start a background retry while initial discovery owns the connection", async () => {
    const native = deps();
    const found = deferred<{ id: string; name: string }>();
    native.findWhoop.mockReturnValueOnce(found.promise);
    const initializing = initBackgroundWhoopBleSync(context, native);
    try {
      await vi.waitFor(() => expect(native.findWhoop).toHaveBeenCalledOnce());
      await retryWhoopBleConnection();
      expect(native.retryConnection).not.toHaveBeenCalled();
    } finally {
      found.resolve({ id: "strap", name: "WHOOP" });
      await initializing;
    }
    expect(native.connect).toHaveBeenCalledOnce();
    expect(native.startImuStreaming).toHaveBeenCalledOnce();
  });
  it("does not start a background retry while the initial flush is pending", async () => {
    AppState.currentState = "background";
    const native = deps();
    const flushed = deferred<void>();
    native.flushUploads.mockReturnValueOnce(flushed.promise);
    const initializing = initBackgroundWhoopBleSync(context, native);
    try {
      await vi.waitFor(() => expect(native.flushUploads).toHaveBeenCalledOnce());
      await retryWhoopBleConnection();
      expect(native.retryConnection).not.toHaveBeenCalled();
      expect(native.findWhoop).not.toHaveBeenCalled();
    } finally {
      flushed.resolve();
      await initializing;
    }
    expect(native.findWhoop).toHaveBeenCalledOnce();
    expect(native.connect).toHaveBeenCalledOnce();
  });
  it("keeps startup ownership when foregrounding during the initial flush", async () => {
    const native = deps();
    const flushed = deferred<void>();
    const found = deferred<null>();
    native.flushUploads.mockReturnValueOnce(flushed.promise);
    native.findWhoop.mockReturnValueOnce(found.promise).mockResolvedValue(null);
    const initializing = initBackgroundWhoopBleSync(context, native);
    await vi.waitFor(() => expect(native.flushUploads).toHaveBeenCalledOnce());
    const foregroundSync = stateChanged("active");
    try {
      await Promise.resolve();
      expect(native.findWhoop).not.toHaveBeenCalled();
      flushed.resolve();
      await vi.waitFor(() => expect(native.findWhoop).toHaveBeenCalledOnce());
    } finally {
      flushed.resolve();
      found.resolve(null);
      await initializing;
      await foregroundSync;
    }
  });
  it.each(["find", "connect", "stream"])(
    "continues collection startup after backgrounding during %s",
    async (stage) => {
      const native = deps();
      const gate = deferred<boolean>();
      const found = deferred<{ id: string; name: string }>();
      if (stage === "find") native.findWhoop.mockReturnValueOnce(found.promise);
      if (stage === "connect") native.connect.mockReturnValueOnce(gate.promise);
      if (stage === "stream") native.startImuStreaming.mockReturnValueOnce(gate.promise);
      const initializing = initBackgroundWhoopBleSync(context, native);
      await vi.waitFor(() =>
        expect(
          stage === "find"
            ? native.findWhoop
            : stage === "connect"
              ? native.connect
              : native.startImuStreaming,
        ).toHaveBeenCalled(),
      );
      AppState.currentState = "background";
      stateChanged("background");
      if (stage === "find") found.resolve({ id: "strap", name: "WHOOP" });
      else gate.resolve(true);
      await initializing;
      expect(native.connect).toHaveBeenCalledWith("strap");
      expect(native.startImuStreaming).toHaveBeenCalledOnce();
      expect(native.disconnect).not.toHaveBeenCalled();
    },
  );
  it.each(["active", "background"] as const)(
    "ignores stale connection completion after a replacement session starts while %s",
    async (appState) => {
      AppState.currentState = appState;
      const old = deps();
      const gate = deferred<boolean>();
      old.connect.mockReturnValue(gate.promise);
      const initializing = initBackgroundWhoopBleSync(context, old);
      await vi.waitFor(() => expect(old.connect).toHaveBeenCalled());
      const next = deps();
      await initBackgroundWhoopBleSync({ ...context, userId: "user-2" }, next);
      gate.resolve(true);
      await initializing;
      expect(old.startImuStreaming).not.toHaveBeenCalled();
      expect(old.disconnect).toHaveBeenCalledOnce();
      expect(next.startImuStreaming).toHaveBeenCalledOnce();
    },
  );
  it("surfaces durable capture failure and removes its listener on retirement", async () => {
    const native = deps();
    await initBackgroundWhoopBleSync(context, native);
    const callback = native.addCaptureErrorListener.mock.calls[0]?.[0];
    expect(callback).toBeTypeOf("function");
    callback?.({ message: "Storage is full. Free space and reopen Dofek." });
    expect(Alert.alert).toHaveBeenCalledWith(
      "WHOOP capture stopped",
      "Storage is full. Free space and reopen Dofek.",
    );
    teardownBackgroundWhoopBleSync();
    expect(native.addCaptureErrorListener.mock.results[0]?.value.remove).toHaveBeenCalledOnce();
  });
  it("retirement disconnects BLE and removes lifecycle listeners", async () => {
    const native = deps();
    await initBackgroundWhoopBleSync(context, native);
    teardownBackgroundWhoopBleSync();
    expect(native.disconnect).toHaveBeenCalledOnce();
    expect(native.stopImuStreaming).toHaveBeenCalledOnce();
    expect(native.addConnectionStateListener.mock.results[0]?.value.remove).toHaveBeenCalledOnce();
  });
  it("settles two overlapping startups with only the winner configuring and collecting", async () => {
    const stale = deps();
    stale.configureUpload.mockImplementation(configureWhoopUploads);
    const winnerContext = { ...context, userId: "user-2" };
    const winner = deps();
    winner.configureUpload.mockImplementation(configureWhoopUploads);

    const staleStart = initBackgroundWhoopBleSync(context, stale);
    const winnerStart = initBackgroundWhoopBleSync(winnerContext, winner);
    await expect(Promise.all([staleStart, winnerStart])).resolves.toEqual([undefined, undefined]);

    expect(nativeConfigureUpload).toHaveBeenCalledExactlyOnceWith(winnerContext);
    expect(stale.flushUploads).not.toHaveBeenCalled();
    expect(stale.findWhoop).not.toHaveBeenCalled();
    expect(stale.connect).not.toHaveBeenCalled();
    expect(stale.addCaptureErrorListener).not.toHaveBeenCalled();
    expect(stale.addConnectionStateListener).not.toHaveBeenCalled();
    expect(winner.configureUpload).toHaveBeenCalledExactlyOnceWith(winnerContext);
    expect(winner.flushUploads).toHaveBeenCalledOnce();
    expect(winner.connect).toHaveBeenCalledWith("strap");
    expect(winner.startImuStreaming).toHaveBeenCalledOnce();
    winner.flushUploads.mockClear();
    await syncWhoopBle();
    expect(winner.flushUploads).toHaveBeenCalledOnce();
  });
  it.each(["disable", "purge"] as const)(
    "cancels a still-current init overtaken by %s before listeners or delivery start",
    async (operation) => {
      const native = deps();
      native.configureUpload.mockImplementation(configureWhoopUploads);
      const initializing = initBackgroundWhoopBleSync(context, native);
      if (operation === "disable") await disableWhoopUploads();
      else await purgeWhoopAccountState("2026-12-13T00:00:00.000Z");
      await expect(initializing).resolves.toBeUndefined();

      expect(nativeConfigureUpload).not.toHaveBeenCalled();
      expect(native.addCaptureErrorListener).not.toHaveBeenCalled();
      expect(native.addConnectionStateListener).not.toHaveBeenCalled();
      expect(vi.mocked(AppState.addEventListener)).not.toHaveBeenCalled();
      expect(native.flushUploads).not.toHaveBeenCalled();
      expect(native.findWhoop).not.toHaveBeenCalled();
      expect(native.connect).not.toHaveBeenCalled();

      await syncWhoopBle();
      await retryWhoopBleConnection();
      expect(native.flushUploads).not.toHaveBeenCalled();
      expect(native.retryConnection).not.toHaveBeenCalled();
    },
  );
  it("quietly retires startup when disabled during pending native configuration", async () => {
    const native = deps();
    native.configureUpload.mockImplementation(configureWhoopUploads);
    const configured = deferred<void>();
    vi.mocked(nativeConfigureUpload).mockImplementationOnce(() => configured.promise);
    const initializing = initBackgroundWhoopBleSync(context, native);
    await vi.waitFor(() => expect(nativeConfigureUpload).toHaveBeenCalledOnce());
    await disableWhoopUploads();
    configured.resolve(undefined);
    await expect(initializing).resolves.toBeUndefined();
    expect(native.addCaptureErrorListener).not.toHaveBeenCalled();
    expect(native.addConnectionStateListener).not.toHaveBeenCalled();
    expect(vi.mocked(AppState.addEventListener)).not.toHaveBeenCalled();
    expect(native.flushUploads).not.toHaveBeenCalled();
    expect(native.findWhoop).not.toHaveBeenCalled();
    expect(native.connect).not.toHaveBeenCalled();
  });
  it("records a streaming disconnect without an alert and reconnects on foreground", async () => {
    const native = deps();
    await initBackgroundWhoopBleSync(context, native);
    const callback = native.addConnectionStateListener.mock.calls[0]?.[0];
    assert.isDefined(callback);
    callback({ state: "connected" });
    native.getDataPathStats.mockClear();
    callback({ state: "disconnected", error: "Peripheral disconnected" });
    expect(native.getDataPathStats).toHaveBeenCalledOnce();
    expect(telemetry.captureException).not.toHaveBeenCalled();
    expect(Alert.alert).not.toHaveBeenCalled();
    await stateChanged("active");
    expect(native.connect).toHaveBeenCalledTimes(2);
  });
  it("emits device_status_changed on first reading and changes only", async () => {
    const info = vi.spyOn(telemetry.logger, "info");
    const native = deps();
    await initBackgroundWhoopBleSync(context, native);
    const listener = native.addDeviceStateListener.mock.calls[0]?.[0];
    assert.isDefined(listener);
    const makeSummary = (battery: { percentage: number | null; isCharging: boolean | null }) => ({
      id: "whoop-123",
      name: "WHOOP 4.0",
      connectionState: "connected",
      imuBufferedSamples: 0,
      realtimeBufferedSamples: 0,
      battery,
      fullHistoryRecordingEnabled: true,
      fullHistoryRecordingStatus: "accepted",
    });
    listener(makeSummary({ percentage: 42, isCharging: true }));
    listener(makeSummary({ percentage: 42, isCharging: true }));
    listener(makeSummary({ percentage: 41, isCharging: true }));
    const statusEvents = info.mock.calls.filter(
      ([category, event]) => category === "whoop-ble" && event === "device_status_changed",
    );
    expect(statusEvents).toHaveLength(2);
    expect(statusEvents[0]?.[2]).toEqual(
      expect.objectContaining({
        event: "device_status_changed",
        batteryPercentage: 42,
        isCharging: true,
        fullHistoryRecordingEnabled: true,
        fullHistoryRecordingStatus: "accepted",
      }),
    );
    expect(statusEvents[1]?.[2]).toEqual(
      expect.objectContaining({
        event: "device_status_changed",
        batteryPercentage: 41,
        isCharging: true,
        fullHistoryRecordingEnabled: true,
        fullHistoryRecordingStatus: "accepted",
      }),
    );
  });
  it("removes the device state listener on teardown", async () => {
    const native = deps();
    await initBackgroundWhoopBleSync(context, native);
    const remove = native.addDeviceStateListener.mock.results[0]?.value.remove;
    teardownBackgroundWhoopBleSync();
    expect(remove).toHaveBeenCalledOnce();
  });
  it("includes battery and full history status in capture_snapshot", async () => {
    const info = vi.spyOn(telemetry.logger, "info");
    const native = deps();
    native.getDataPathStats.mockResolvedValue({
      ...makeWhoopCaptureStats(),
      lastKnownDeviceId: "whoop-123",
    });
    await initBackgroundWhoopBleSync(context, native);
    expect(info).toHaveBeenCalledWith(
      "whoop-ble",
      "capture_snapshot",
      expect.objectContaining({
        batteryPercentage: 42,
        isCharging: false,
        fullHistoryRecordingEnabled: true,
        fullHistoryRecordingStatus: "accepted",
      }),
    );
  });
  it("does not attach device summary from a mismatched strap", async () => {
    const info = vi.spyOn(telemetry.logger, "info");
    const native = deps();
    native.getDataPathStats.mockResolvedValue({
      ...makeWhoopCaptureStats(),
      lastKnownDeviceId: "other-strap",
    });
    await initBackgroundWhoopBleSync(context, native);
    expect(info).toHaveBeenCalledWith(
      "whoop-ble",
      "capture_snapshot",
      expect.not.objectContaining({ batteryPercentage: expect.anything() }),
    );
  });
  it("captures snapshot without device status when device summary fails", async () => {
    const info = vi.spyOn(telemetry.logger, "info");
    const native = deps();
    const stats = makeWhoopCaptureStats();
    native.getDataPathStats.mockResolvedValue(stats);
    const failure = new Error("summary unavailable");
    native.getDeviceSummary.mockRejectedValueOnce(failure);
    await initBackgroundWhoopBleSync(context, native);
    expect(telemetry.captureException).toHaveBeenCalledWith(failure, {
      source: "whoop-ble-device-summary",
      trigger: "initial",
    });
    const snapshot = info.mock.calls.find(
      ([category, event]) => category === "whoop-ble" && event === "capture_snapshot",
    );
    assert.isDefined(snapshot);
    expect(snapshot[2]).toEqual(
      expect.objectContaining({
        trigger: "initial",
        lastKnownDeviceId: stats.lastKnownDeviceId,
        connectionState: stats.connectionState,
        totalFramesParsed: stats.totalFramesParsed,
        receiver: stats.receiver,
      }),
    );
    expect(snapshot[2]).not.toHaveProperty("batteryPercentage");
    expect(snapshot[2]).not.toHaveProperty("isCharging");
    expect(snapshot[2]).not.toHaveProperty("fullHistoryRecordingEnabled");
    expect(snapshot[2]).not.toHaveProperty("fullHistoryRecordingStatus");
  });
});
