// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Alert } from "react-native";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BluetoothDevice,
  BluetoothDeviceCatalogUpdate,
} from "../lib/bluetooth-device-catalog";

const mocks = vi.hoisted(() => ({
  back: vi.fn(),
  captureException: vi.fn(),
  getBluetoothDevices: vi.fn(),
  heartRateConnect: vi.fn(),
  heartRateDisconnect: vi.fn(),
  heartRateForget: vi.fn(),
  params: { id: "polar" },
  remove: vi.fn(),
  subscribeBluetoothDevices: vi.fn(),
  whoopConnect: vi.fn(),
  whoopDisconnect: vi.fn(),
  whoopFind: vi.fn(),
  whoopSetFullHistoryRecordingEnabled: vi.fn(),
  whoopSetManagedHistoryEnabled: vi.fn(),
  whoopStartImuStreaming: vi.fn(),
  whoopStopImuStreaming: vi.fn(),
}));

vi.mock("expo-router", () => ({
  useLocalSearchParams: () => mocks.params,
  useRouter: () => ({ back: mocks.back }),
}));

vi.mock("../lib/bluetooth-device-catalog", () => ({
  getBluetoothDevices: mocks.getBluetoothDevices,
  subscribeBluetoothDevices: mocks.subscribeBluetoothDevices,
}));

vi.mock("../modules/ble-heart-rate", () => ({
  connect: mocks.heartRateConnect,
  disconnect: mocks.heartRateDisconnect,
  forget: mocks.heartRateForget,
}));

vi.mock("../modules/whoop-ble", () => ({
  connect: mocks.whoopConnect,
  disconnect: mocks.whoopDisconnect,
  findWhoop: mocks.whoopFind,
  setFullHistoryRecordingEnabled: mocks.whoopSetFullHistoryRecordingEnabled,
  setManagedHistoryEnabled: mocks.whoopSetManagedHistoryEnabled,
  startImuStreaming: mocks.whoopStartImuStreaming,
  stopImuStreaming: mocks.whoopStopImuStreaming,
}));

vi.mock("../lib/telemetry", () => ({
  captureException: mocks.captureException,
}));

const polar = {
  id: "polar",
  kind: "heart-rate" as const,
  name: "Polar H10",
  connectionState: "disconnected",
  diagnostics: {
    bufferedSampleCount: 3,
    lastHeartRateBpm: 142,
    lastMeasurementAt: "2026-08-24T19:00:00.000Z",
    lastRrIntervalsMs: [820],
  },
} satisfies BluetoothDevice;

const whoop = {
  id: "whoop",
  kind: "whoop" as const,
  name: "WHOOP",
  connectionState: "ready",
  peripheralId: null,
  diagnostics: { imuBufferedSamples: 12, realtimeBufferedSamples: 4 },
} satisfies BluetoothDevice;

// React Native's Switch is a controlled checkbox-like input: activating it
// flips its checked value, which produces the change that invokes
// onValueChange with the next value. (fireEvent.change alone does not
// dispatch through React's controlled-checkbox handling.)
function fireSwitchValueChange(toggle: HTMLElement) {
  fireEvent.click(toggle);
}

describe("BluetoothDeviceDetailScreen", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.params.id = "polar";
    mocks.getBluetoothDevices.mockResolvedValue([polar]);
    mocks.subscribeBluetoothDevices.mockReturnValue({ remove: mocks.remove });
    mocks.heartRateConnect.mockResolvedValue({ id: "polar", name: "Polar H10" });
    mocks.whoopFind.mockResolvedValue({ id: "whoop-native", name: "WHOOP" });
    mocks.whoopConnect.mockResolvedValue(true);
    mocks.whoopStartImuStreaming.mockResolvedValue(true);
    mocks.whoopStopImuStreaming.mockResolvedValue(true);
    mocks.whoopSetFullHistoryRecordingEnabled.mockResolvedValue(undefined);
    mocks.whoopSetManagedHistoryEnabled.mockResolvedValue(undefined);
  });

  it("shows a device's incoming native data and specific connection error", async () => {
    const connectionError = new Error("Heart-rate monitor not found: polar");
    mocks.heartRateConnect.mockRejectedValueOnce(connectionError);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    expect(await screen.findByText("142 bpm")).toBeTruthy();
    expect(screen.getByText("R-R intervals: 820 ms")).toBeTruthy();
    expect(screen.getByText("Buffered samples: 3")).toBeTruthy();
    expect(screen.queryByText("Battery")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Connect Polar H10" }));

    expect(await screen.findByText(connectionError.message)).toBeTruthy();
    expect(mocks.captureException).toHaveBeenCalledWith(connectionError, {
      source: "bluetooth-device-detail-connect",
      deviceKind: "heart-rate",
    });
  });

  it("routes heart-rate disconnect to the selected device", async () => {
    mocks.getBluetoothDevices.mockResolvedValue([{ ...polar, connectionState: "ready" }]);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);
    await screen.findByText("Polar H10");

    fireEvent.click(screen.getByRole("button", { name: "Disconnect Polar H10" }));

    await waitFor(() => expect(mocks.heartRateDisconnect).toHaveBeenCalledWith("polar"));
  });

  it("forgets only the selected heart-rate device and returns to the list", async () => {
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);
    await screen.findByText("Polar H10");

    fireEvent.click(screen.getByRole("button", { name: "Forget Polar H10" }));

    await waitFor(() => expect(mocks.heartRateForget).toHaveBeenCalledWith("polar"));
    expect(mocks.back).toHaveBeenCalledOnce();
  });

  it("routes WHOOP actions to the existing WHOOP bridge and renders its native counters", async () => {
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValue([whoop]);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    expect(
      await screen.findByText("Inertial measurement unit (IMU) buffered samples: 12"),
    ).toBeTruthy();
    expect(screen.getByText("Realtime buffered samples: 4")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect WHOOP" }));

    await waitFor(() => expect(mocks.whoopDisconnect).toHaveBeenCalledOnce());
  });

  it.each([
    ["ready", { percentage: 0, isCharging: false }, "0%", "Not charging"],
    ["ready", { percentage: null, isCharging: null }, "Battery unavailable", "Charging unknown"],
    [
      "disconnected",
      { percentage: 57, isCharging: true },
      "Battery unavailable",
      "Charging unknown",
    ],
    ["connecting", { percentage: 57, isCharging: true }, "Battery unavailable", "Charging unknown"],
  ] as const)(
    "shows the WHOOP battery facts for %s",
    async (connectionState, battery, level, charging) => {
      mocks.params.id = "whoop";
      mocks.getBluetoothDevices.mockResolvedValue([{ ...whoop, connectionState, battery }]);
      const { default: BluetoothDeviceDetailScreen } = await import(
        "../app/bluetooth-devices/[id]"
      );
      render(<BluetoothDeviceDetailScreen />);

      expect(await screen.findByText("Battery")).toBeTruthy();
      expect(screen.getByText(level)).toBeTruthy();
      expect(screen.getByText(charging)).toBeTruthy();
      expect(screen.queryByText("57%")).toBeNull();
      expect(screen.queryByText("Charging", { exact: true })).toBeNull();
    },
  );

  it("updates and clears the detail badge as the native device catalog publishes changes", async () => {
    let publish: ((update: BluetoothDeviceCatalogUpdate) => void) | undefined;
    mocks.params.id = "whoop";
    const charging = { ...whoop, battery: { percentage: 49.9, isCharging: true } };
    mocks.getBluetoothDevices.mockResolvedValue([charging]);
    mocks.subscribeBluetoothDevices.mockImplementation((listener) => {
      publish = listener;
      return { remove: mocks.remove };
    });
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);
    expect(await screen.findByText("49.9%")).toBeTruthy();
    expect(screen.getByText("Charging")).toBeTruthy();

    const measuredZero = { ...whoop, battery: { percentage: 0, isCharging: false } };
    act(() => publish?.({ state: "ready", devices: [measuredZero], error: null }));
    expect(screen.getByText("0%")).toBeTruthy();
    expect(screen.getByText("Not charging")).toBeTruthy();
    expect(screen.queryByText("49.9%")).toBeNull();

    act(() =>
      publish?.({
        state: "ready",
        devices: [{ ...measuredZero, connectionState: "disconnected" }],
        error: null,
      }),
    );
    expect(screen.getByText("Battery unavailable")).toBeTruthy();
    expect(screen.getByText("Charging unknown")).toBeTruthy();
    expect(screen.queryByText("0%")).toBeNull();
    expect(screen.queryByText("Not charging")).toBeNull();
  });

  it("starts WHOOP IMU streaming and renders the updated streaming status", async () => {
    let publish:
      | ((update: { state: "ready"; devices: (typeof whoop)[]; error: null }) => void)
      | undefined;
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValue([whoop]);
    mocks.subscribeBluetoothDevices.mockImplementation((listener) => {
      publish = listener;
      return { remove: mocks.remove };
    });
    mocks.whoopStartImuStreaming.mockImplementation(async () => {
      mocks.getBluetoothDevices.mockResolvedValue([{ ...whoop, connectionState: "streaming" }]);
      publish?.({
        state: "ready",
        devices: [{ ...whoop, connectionState: "streaming" }],
        error: null,
      });
      return true;
    });
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    const toggle = await screen.findByRole("switch", {
      name: "Live IMU streaming",
      checked: false,
    });
    // A real Switch input with a stable visible label, not a Start/Stop button.
    expect(toggle.tagName).toBe("INPUT");
    expect(toggle.getAttribute("type")).toBe("checkbox");
    expect(screen.getByText("Live IMU streaming")).toBeTruthy();
    expect(screen.queryByText("Start inertial measurement unit (IMU) streaming")).toBeNull();
    fireSwitchValueChange(toggle);

    await waitFor(() => expect(mocks.whoopStartImuStreaming).toHaveBeenCalledOnce());
    expect(mocks.whoopStopImuStreaming).not.toHaveBeenCalled();
    expect(screen.getByText("streaming")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Live IMU streaming", checked: true })).toBeTruthy();
  });

  it("stops WHOOP IMU streaming and shows the specific native error", async () => {
    const streamingWhoop = { ...whoop, connectionState: "streaming" };
    const streamingError = new Error("Could not stop WHOOP IMU streaming");
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValue([streamingWhoop]);
    mocks.whoopStopImuStreaming.mockRejectedValueOnce(streamingError);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    const toggle = await screen.findByRole("switch", {
      name: "Live IMU streaming",
      checked: true,
    });
    // A real Switch input with a stable visible label, not a Start/Stop button.
    expect(toggle.tagName).toBe("INPUT");
    expect(toggle.getAttribute("type")).toBe("checkbox");
    expect(screen.getByText("Live IMU streaming")).toBeTruthy();
    expect(screen.queryByText("Stop inertial measurement unit (IMU) streaming")).toBeNull();
    fireSwitchValueChange(toggle);

    expect(await screen.findByText(streamingError.message)).toBeTruthy();
    expect(mocks.whoopStopImuStreaming).toHaveBeenCalledOnce();
    expect(mocks.captureException).toHaveBeenCalledWith(streamingError, {
      source: "bluetooth-device-detail-stop-streaming",
      deviceKind: "whoop",
    });
    // Controlled: a failed stop preserves the streaming state.
    expect(screen.getByRole("switch", { name: "Live IMU streaming", checked: true })).toBeTruthy();
  });

  it("stops WHOOP IMU streaming and renders the updated non-streaming status", async () => {
    const streamingWhoop = { ...whoop, connectionState: "streaming" };
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValueOnce([streamingWhoop]).mockResolvedValue([whoop]);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    const toggle = await screen.findByRole("switch", {
      name: "Live IMU streaming",
      checked: true,
    });
    expect(screen.getByText("streaming")).toBeTruthy();
    fireSwitchValueChange(toggle);

    expect(
      await screen.findByRole("switch", { name: "Live IMU streaming", checked: false }),
    ).toBeTruthy();
    expect(screen.getByText("ready")).toBeTruthy();
    expect(screen.queryByText("streaming")).toBeNull();
    expect(mocks.whoopStopImuStreaming).toHaveBeenCalledOnce();
    expect(mocks.whoopStartImuStreaming).not.toHaveBeenCalled();
  });

  it("finds and connects the native WHOOP peripheral from a disconnected snapshot", async () => {
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValue([{ ...whoop, connectionState: "disconnected" }]);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    fireEvent.click(await screen.findByRole("button", { name: "Connect WHOOP" }));

    await waitFor(() => expect(mocks.whoopConnect).toHaveBeenCalledWith("whoop-native"));
  });

  it("shows Unsupported device from the catalog without a red error panel after NO_SERVICE", async () => {
    const unsupported = Object.assign(new Error("WHOOP service not found"), { code: "NO_SERVICE" });
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices
      .mockResolvedValueOnce([{ ...whoop, connectionState: "disconnected" }])
      .mockResolvedValue([
        {
          ...whoop,
          name: "WHOOP",
          connectionState: "idle",
          peripheralId: "whoop-rejected-b",
          unsupportedDevice: true,
        },
      ]);
    mocks.whoopConnect.mockRejectedValueOnce(unsupported);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    fireEvent.click(await screen.findByRole("button", { name: "Connect WHOOP" }));

    expect(await screen.findByText("Unsupported device")).toBeTruthy();
    expect(screen.queryByText("idle")).toBeNull();
    expect(screen.queryByText("Bluetooth action failed")).toBeNull();
    expect(screen.queryByText("WHOOP service not found")).toBeNull();
    expect(mocks.captureException).not.toHaveBeenCalled();
  });

  it("rescans with findWhoop when connecting from an unsupported rejected strap", async () => {
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValue([
      {
        ...whoop,
        connectionState: "idle",
        peripheralId: "whoop-rejected-b",
        unsupportedDevice: true,
      },
    ]);
    mocks.whoopFind.mockResolvedValue({ id: "whoop-supported", name: "WHOOP MG" });
    mocks.whoopConnect.mockResolvedValueOnce(true);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    fireEvent.click(await screen.findByRole("button", { name: "Connect WHOOP" }));

    await waitFor(() => expect(mocks.whoopFind).toHaveBeenCalledOnce());
    await waitFor(() => expect(mocks.whoopConnect).toHaveBeenCalledWith("whoop-supported"));
    expect(mocks.whoopConnect).not.toHaveBeenCalledWith("whoop-rejected-b");
  });

  it("still reports unrelated WHOOP connect failures with the red error panel", async () => {
    const failure = Object.assign(new Error("Connection timed out"), { code: "TIMEOUT" });
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValue([{ ...whoop, connectionState: "disconnected" }]);
    mocks.whoopConnect.mockRejectedValueOnce(failure);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    fireEvent.click(await screen.findByRole("button", { name: "Connect WHOOP" }));

    expect(await screen.findByText("Connection timed out")).toBeTruthy();
    expect(mocks.captureException).toHaveBeenCalledWith(failure, {
      source: "whoop-ble-manual-connect",
      deviceKind: "whoop",
    });
  });

  it("shows the error panel and reports a DISCONNECTED WHOOP manual connect interruption", async () => {
    const failure = Object.assign(new Error("Peripheral disconnected"), { code: "DISCONNECTED" });
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValue([{ ...whoop, connectionState: "disconnected" }]);
    mocks.whoopConnect.mockRejectedValueOnce(failure);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    fireEvent.click(await screen.findByRole("button", { name: "Connect WHOOP" }));

    expect(await screen.findByText("Peripheral disconnected")).toBeTruthy();
    expect(mocks.captureException).toHaveBeenCalledWith(failure, {
      source: "whoop-ble-manual-connect",
      deviceKind: "whoop",
    });
  });

  it("keeps the WHOOP detail rendered across connect and disconnect catalog refreshes", async () => {
    let publish:
      | ((update: { state: "ready"; devices: (typeof whoop)[]; error: null }) => void)
      | undefined;
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValue([{ ...whoop, connectionState: "disconnected" }]);
    mocks.subscribeBluetoothDevices.mockImplementation((listener) => {
      publish = listener;
      return { remove: mocks.remove };
    });
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);
    expect(await screen.findByRole("button", { name: "Connect WHOOP" })).toBeTruthy();

    act(() =>
      publish?.({
        state: "ready",
        devices: [{ ...whoop, connectionState: "connected", peripheralId: "whoop-native" }],
        error: null,
      }),
    );
    expect(screen.getByRole("button", { name: "Disconnect WHOOP" })).toBeTruthy();
    expect(screen.queryByText("Bluetooth device not found.")).toBeNull();

    act(() =>
      publish?.({
        state: "ready",
        devices: [{ ...whoop, connectionState: "disconnected", peripheralId: null }],
        error: null,
      }),
    );
    expect(screen.getByRole("button", { name: "Connect WHOOP" })).toBeTruthy();
    expect(screen.queryByText("Bluetooth device not found.")).toBeNull();
  });

  it("connects WHOOP with the retained native peripheral ID without scanning again", async () => {
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValue([
      { ...whoop, connectionState: "disconnected", peripheralId: "whoop-retained" },
    ]);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    fireEvent.click(await screen.findByRole("button", { name: "Connect WHOOP" }));

    await waitFor(() => expect(mocks.whoopConnect).toHaveBeenCalledWith("whoop-retained"));
    expect(mocks.whoopFind).not.toHaveBeenCalled();
  });

  it("requires confirmation before enabling managed history on the selected strap", async () => {
    const strap = { ...whoop, peripheralId: "whoop-native", managedHistoryEnabled: false };
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices
      .mockResolvedValueOnce([strap])
      .mockResolvedValue([{ ...strap, managedHistoryEnabled: true }]);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    const toggle = await screen.findByRole("switch", {
      name: "Dofek-managed history",
      checked: false,
    });
    // A real Switch input with a static visible label, not an Enable/Disable button.
    expect(toggle.tagName).toBe("INPUT");
    expect(toggle.getAttribute("type")).toBe("checkbox");
    expect(screen.getByText("Dofek-managed history")).toBeTruthy();
    fireSwitchValueChange(toggle);
    expect(mocks.whoopSetManagedHistoryEnabled).not.toHaveBeenCalled();
    // Controlled: cancelling the confirmation preserves the current preference.
    expect(
      screen.getByRole("switch", { name: "Dofek-managed history", checked: false }),
    ).toBeTruthy();
    const buttons = vi.mocked(Alert.alert).mock.lastCall?.[2];
    expect(buttons?.find((button) => button.text === "Cancel")?.style).toBe("cancel");
    const confirm = buttons?.find((button) => button.text === "Enable")?.onPress;
    expect(confirm).toBeTypeOf("function");
    act(() => confirm?.());

    expect(
      await screen.findByRole("switch", { name: "Dofek-managed history", checked: true }),
    ).toBeTruthy();
    expect(mocks.whoopSetManagedHistoryEnabled).toHaveBeenCalledWith("whoop-native", true);
  });

  it("disables managed history without prompting", async () => {
    const strap = { ...whoop, peripheralId: "whoop-native", managedHistoryEnabled: true };
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices
      .mockResolvedValueOnce([strap])
      .mockResolvedValue([{ ...strap, managedHistoryEnabled: false }]);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    fireSwitchValueChange(
      await screen.findByRole("switch", { name: "Dofek-managed history", checked: true }),
    );
    expect(
      await screen.findByRole("switch", { name: "Dofek-managed history", checked: false }),
    ).toBeTruthy();
    expect(mocks.whoopSetManagedHistoryEnabled).toHaveBeenCalledWith("whoop-native", false);
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it("hides managed history when the native snapshot omits support", async () => {
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValue([{ ...whoop, peripheralId: "whoop-native" }]);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    expect(await screen.findByText("WHOOP")).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "Dofek-managed history" })).toBeNull();
  });

  it("toggles full-resolution motion history and shows its confirmation status", async () => {
    const strap = {
      ...whoop,
      peripheralId: "whoop-native",
      managedHistoryEnabled: true,
      fullHistoryRecordingEnabled: false,
      fullHistoryRecordingStatus: "waiting" as const,
    };
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValueOnce([strap]).mockResolvedValue([
      {
        ...strap,
        fullHistoryRecordingEnabled: true,
        fullHistoryRecordingStatus: "accepted" as const,
      },
    ]);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    const toggle = await screen.findByRole("switch", {
      name: "Record full-resolution motion history",
      checked: false,
    });
    // A real Switch input with a static visible label, not an Enable/Disable button.
    expect(toggle.tagName).toBe("INPUT");
    expect(toggle.getAttribute("type")).toBe("checkbox");
    expect(screen.getByText("Record full-resolution motion history")).toBeTruthy();
    expect(screen.getByText(/Experimental/)).toBeTruthy();
    expect(
      screen.getByText(/recovery across Bluetooth disconnects is still being tested/),
    ).toBeTruthy();
    expect(screen.getByText("Waiting for strap confirmation")).toBeTruthy();
    // The independent managed-history switch is unaffected.
    expect(
      screen.getByRole("switch", { name: "Dofek-managed history", checked: true }),
    ).toBeTruthy();

    fireSwitchValueChange(toggle);

    expect(
      await screen.findByRole("switch", {
        name: "Record full-resolution motion history",
        checked: true,
      }),
    ).toBeTruthy();
    expect(mocks.whoopSetFullHistoryRecordingEnabled).toHaveBeenCalledWith("whoop-native", true);
    expect(mocks.whoopSetManagedHistoryEnabled).not.toHaveBeenCalled();
    expect(screen.getByText("Recording enabled by strap")).toBeTruthy();
  });

  it("toggles full-resolution motion history off and shows the confirmed-disabled caption", async () => {
    const strap = {
      ...whoop,
      peripheralId: "whoop-native",
      fullHistoryRecordingEnabled: true,
      fullHistoryRecordingStatus: "waiting" as const,
    };
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValueOnce([strap]).mockResolvedValue([
      {
        ...strap,
        fullHistoryRecordingEnabled: false,
        fullHistoryRecordingStatus: "accepted" as const,
      },
    ]);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    const toggle = await screen.findByRole("switch", {
      name: "Record full-resolution motion history",
      checked: true,
    });

    fireSwitchValueChange(toggle);

    expect(
      await screen.findByRole("switch", {
        name: "Record full-resolution motion history",
        checked: false,
      }),
    ).toBeTruthy();
    expect(mocks.whoopSetFullHistoryRecordingEnabled).toHaveBeenCalledWith("whoop-native", false);
    expect(screen.getByText("Recording disabled by strap")).toBeTruthy();
  });

  it("shows a queued full-resolution recording as applying on reconnect", async () => {
    const strap = {
      ...whoop,
      peripheralId: "whoop-native",
      fullHistoryRecordingEnabled: true,
      fullHistoryRecordingStatus: "queued" as const,
    };
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValue([strap]);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    expect(
      await screen.findByRole("switch", {
        name: "Record full-resolution motion history",
        checked: true,
      }),
    ).toBeTruthy();
    expect(screen.getByText("Will apply when the strap reconnects")).toBeTruthy();
    expect(screen.queryByText("Waiting for strap confirmation")).toBeNull();
  });

  it("shows the native full-resolution recording error while the switch reflects the preference", async () => {
    const strap = {
      ...whoop,
      peripheralId: "whoop-native",
      fullHistoryRecordingEnabled: true,
      fullHistoryRecordingStatus: "failed" as const,
      fullHistoryRecordingError: "Strap did not confirm motion history recording",
    };
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValue([strap]);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    expect(
      await screen.findByRole("switch", {
        name: "Record full-resolution motion history",
        checked: true,
      }),
    ).toBeTruthy();
    expect(screen.getByText("Not confirmed by strap")).toBeTruthy();
    expect(await screen.findByText("Bluetooth action failed")).toBeTruthy();
    expect(screen.getByText("Strap did not confirm motion history recording")).toBeTruthy();
  });

  it("shows a full-resolution recording setter failure in the existing error panel", async () => {
    const strap = {
      ...whoop,
      peripheralId: "whoop-native",
      fullHistoryRecordingEnabled: false,
      fullHistoryRecordingStatus: "off" as const,
    };
    const failure = new Error("Motion history preference could not be saved");
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValue([strap]);
    mocks.whoopSetFullHistoryRecordingEnabled.mockRejectedValueOnce(failure);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    fireSwitchValueChange(
      await screen.findByRole("switch", {
        name: "Record full-resolution motion history",
        checked: false,
      }),
    );

    expect(await screen.findByText(failure.message)).toBeTruthy();
    expect(mocks.captureException).toHaveBeenCalledWith(failure, {
      source: "bluetooth-device-detail-toggle-full-history-recording",
      deviceKind: "whoop",
    });
    // Controlled: a failed setter preserves the current preference.
    expect(
      screen.getByRole("switch", {
        name: "Record full-resolution motion history",
        checked: false,
      }),
    ).toBeTruthy();
  });

  it("hides full-resolution motion history when the native snapshot omits support", async () => {
    mocks.params.id = "whoop";
    mocks.getBluetoothDevices.mockResolvedValue([{ ...whoop, peripheralId: "whoop-native" }]);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    expect(await screen.findByText("WHOOP")).toBeTruthy();
    expect(
      screen.queryByRole("switch", { name: "Record full-resolution motion history" }),
    ).toBeNull();
  });

  it("shows the specific initial catalog failure rather than a missing-device state", async () => {
    const catalogError = new Error("Bluetooth registry unavailable");
    mocks.getBluetoothDevices.mockRejectedValueOnce(catalogError);
    const { default: BluetoothDeviceDetailScreen } = await import("../app/bluetooth-devices/[id]");
    render(<BluetoothDeviceDetailScreen />);

    expect(await screen.findByText(catalogError.message)).toBeTruthy();
    expect(screen.queryByText("Bluetooth device not found.")).toBeNull();
    expect(mocks.captureException).toHaveBeenCalledWith(catalogError, {
      source: "bluetooth-device-detail-load",
    });
  });
});
