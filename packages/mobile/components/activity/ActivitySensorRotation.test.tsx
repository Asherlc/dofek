import { processingPollInterval } from "@dofek/providers/processing-status";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { AccessibilityInfo } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivitySensorRotation } from "./ActivitySensorRotation";
import {
  legacyRotationDevices,
  processingRotationDevices,
  rotationActivityId,
  rotationDevices,
  rotationReplay,
} from "./ActivitySensorRotation.fixtures";

const queries = vi.hoisted(() => ({ devices: vi.fn(), replay: vi.fn() }));
vi.mock("../../lib/trpc", () => ({
  trpc: {
    activitySensorRotation: {
      devices: { useQuery: queries.devices },
      replay: { useQuery: queries.replay },
    },
  },
}));
vi.mock("@react-native-community/slider", () => ({
  default: ({
    accessibilityLabel,
    onValueChange,
    value,
  }: {
    accessibilityLabel: string;
    onValueChange: (position: number) => void;
    value: number;
  }) => (
    <input
      aria-label={accessibilityLabel}
      type="range"
      value={value}
      onChange={(event) => onValueChange(event.currentTarget.valueAsNumber)}
    />
  ),
}));

describe("ActivitySensorRotation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queries.devices.mockReturnValue({ data: rotationDevices });
    queries.replay.mockImplementation(({ sourceId, offsetSeconds }) => ({
      data: rotationReplay(sourceId, offsetSeconds),
    }));
  });

  afterEach(() => vi.useRealTimers());

  it("hides the panel when the activity has no motion data", () => {
    queries.devices.mockReturnValue({ data: { durationSeconds: 60, devices: [] } });
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(screen.queryByText("SENSOR ROTATION")).toBeNull();
  });

  it("switches devices and displays tilt without a heading", () => {
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ankle sensor · Motion sensor" }));
    expect(queries.replay).toHaveBeenLastCalledWith(
      { id: rotationActivityId, sourceId: "ankle", offsetSeconds: 30 },
      expect.anything(),
    );
    expect(screen.getByText("Tilt only")).toBeTruthy();
    expect(screen.getByText("Heading unavailable")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Rotation timeline"), { target: { value: "30" } });
    expect(screen.getByText("No orientation at this time")).toBeTruthy();
  });

  it("opens on the first pose just before a replay window boundary", () => {
    queries.devices.mockReturnValue({
      data: {
        durationSeconds: 60,
        devices: [{ ...rotationDevices.devices[0], firstOffsetSeconds: 29.99 }],
      },
    });
    queries.replay.mockImplementation(({ offsetSeconds }) => {
      const window = rotationReplay("wrist", offsetSeconds);
      const pose = offsetSeconds === 0 ? window.frames[0]?.pose : null;
      return { data: { ...window, frames: [{ offsetSeconds: 30, pose }] } };
    });
    render(<ActivitySensorRotation activityId={rotationActivityId} />);

    expect(queries.replay).toHaveBeenLastCalledWith(
      { id: rotationActivityId, sourceId: "wrist", offsetSeconds: 0 },
      expect.anything(),
    );
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
  });

  it("opens on a final-only pose and restarts playback at the start of its window", () => {
    queries.devices.mockReturnValue({
      data: {
        durationSeconds: 60,
        devices: [{ ...rotationDevices.devices[0], firstOffsetSeconds: 60 }],
      },
    });
    const window = rotationReplay("wrist", 30);
    queries.replay.mockReturnValue({
      data: { ...window, frames: [{ offsetSeconds: 60, pose: window.frames[0]?.pose }] },
    });
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));

    expect(screen.getByLabelText("Rotation timeline")).toHaveProperty("value", "30");
    expect(screen.getByRole("button", { name: "Pause rotation" })).toBeTruthy();
  });

  it("shows a recording gap during playback and clears the timer on unmount", () => {
    vi.useFakeTimers();
    const rendered = render(<ActivitySensorRotation activityId={rotationActivityId} />);
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));
    act(() => vi.advanceTimersByTime(2200));
    expect(screen.getByText("No orientation at this time")).toBeTruthy();
    rendered.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows an inventory error", () => {
    queries.devices.mockReturnValue({ error: new Error("Motion data is unavailable.") });
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(screen.getByText("Motion data is unavailable.")).toBeTruthy();
  });

  it("shows a processing device as live status with no replay query while the other device stays playable", () => {
    queries.devices.mockReturnValue({ data: processingRotationDevices });
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(screen.getByText("Processing motion data…")).toBeTruthy();
    expect(screen.getByText("Left strap")).toBeTruthy();
    expect(screen.getByText("WHOOP strap")).toBeTruthy();
    expect(screen.queryByLabelText("Rotation timeline")).toBeNull();
    expect(queries.replay).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Ankle sensor · Motion sensor" }));
    expect(screen.queryByText("Processing motion data…")).toBeNull();
    expect(screen.getByLabelText("Rotation timeline")).toBeTruthy();
    expect(queries.replay).toHaveBeenLastCalledWith(
      { id: rotationActivityId, sourceId: "ankle", offsetSeconds: 30 },
      expect.anything(),
    );
  });

  it("moves a processing device to replay under the same device key when its projection settles", () => {
    queries.devices.mockReturnValue({ data: processingRotationDevices });
    const { rerender } = render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(screen.getByText("Processing motion data…")).toBeTruthy();

    queries.devices.mockReturnValue({ data: rotationDevices });
    rerender(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(screen.queryByText("Processing motion data…")).toBeNull();
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
    expect(queries.replay).toHaveBeenLastCalledWith(
      { id: rotationActivityId, sourceId: "wrist", offsetSeconds: 0 },
      expect.anything(),
    );
  });

  it("names each device and its type separately in the device list", () => {
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(screen.getByRole("button", { name: "Left strap · WHOOP strap" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ankle sensor · Motion sensor" })).toBeTruthy();
  });

  it("polls inventory at the active processing interval only while a device is processing", () => {
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    const options = queries.devices.mock.calls[0]?.[1];
    expect(options.refetchInterval({ state: { data: processingRotationDevices } })).toBe(
      processingPollInterval("active"),
    );
    expect(options.refetchInterval({ state: { data: rotationDevices } })).toBe(false);
  });

  it("uses the generic type and existing label for older responses without motion devices", () => {
    queries.devices.mockReturnValue({ data: legacyRotationDevices });
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(screen.getByRole("button", { name: "Wrist sensor · Motion sensor" })).toBeTruthy();
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
  });

  it("configures inventory and replay queries to refetch on mount with persistence disabled", () => {
    const view = render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(queries.devices.mock.calls[0]?.[1]).toMatchObject({
      meta: { persist: false },
      refetchOnMount: "always",
    });
    expect(queries.replay.mock.calls[0]?.[1]).toMatchObject({
      meta: { persist: false },
      staleTime: 0,
      refetchOnMount: true,
    });
    view.unmount();
  });

  const keyedInventory = {
    durationSeconds: 60,
    devices: [],
    motionDevices: [
      {
        status: "processing",
        deviceKey: "key-wrist",
        deviceName: "Left strap",
        deviceType: "whoop",
      },
      {
        status: "ready",
        deviceKey: "key-ankle",
        deviceName: "Ankle sensor",
        deviceType: "unknown",
        sourceId: "src-ankle",
        firstOffsetSeconds: 31,
      },
    ],
  };
  const readyInventory = {
    durationSeconds: 60,
    devices: [],
    motionDevices: [
      {
        status: "ready",
        deviceKey: "key-new",
        deviceName: "New strap",
        deviceType: "iphone",
        sourceId: "src-new",
        firstOffsetSeconds: 0,
      },
      {
        status: "ready",
        deviceKey: "key-wrist",
        deviceName: "Left strap",
        deviceType: "whoop",
        sourceId: "src-wrist",
        firstOffsetSeconds: 0,
      },
      {
        status: "ready",
        deviceKey: "key-ankle",
        deviceName: "Ankle sensor",
        deviceType: "unknown",
        sourceId: "src-ankle",
        firstOffsetSeconds: 31,
      },
    ],
  };

  it("keeps the first resolved device selected when a new device is listed first on ready", () => {
    queries.devices.mockReturnValue({ data: keyedInventory });
    const view = render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(screen.getByText("Processing motion data…")).toBeTruthy();

    queries.devices.mockReturnValue({ data: readyInventory });
    view.rerender(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(queries.replay).toHaveBeenLastCalledWith(
      { id: rotationActivityId, sourceId: "src-wrist", offsetSeconds: 0 },
      expect.anything(),
    );
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
  });

  it("keeps a manual device selection across polls and reordering", () => {
    queries.devices.mockReturnValue({ data: readyInventory });
    const view = render(<ActivitySensorRotation activityId={rotationActivityId} />);
    fireEvent.click(screen.getByRole("button", { name: "Ankle sensor · Motion sensor" }));

    queries.devices.mockReturnValue({
      data: { ...readyInventory, motionDevices: [...readyInventory.motionDevices].reverse() },
    });
    view.rerender(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(queries.replay).toHaveBeenLastCalledWith(
      { id: rotationActivityId, sourceId: "src-ankle", offsetSeconds: 30 },
      expect.anything(),
    );
  });

  it("announces once when the selected device starts processing and once when it becomes ready", () => {
    const announce = vi.mocked(AccessibilityInfo.announceForAccessibilityWithOptions);
    announce.mockClear();
    const view = render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(announce).not.toHaveBeenCalled();

    queries.devices.mockReturnValue({ data: processingRotationDevices });
    view.rerender(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(announce).toHaveBeenCalledExactlyOnceWith("Processing motion data for Left strap.", {
      queue: true,
    });
    view.rerender(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(announce).toHaveBeenCalledOnce();

    queries.devices.mockReturnValue({ data: rotationDevices });
    view.rerender(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(announce).toHaveBeenCalledTimes(2);
    expect(announce).toHaveBeenLastCalledWith("Left strap is ready to play.", { queue: true });
    view.rerender(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(announce).toHaveBeenCalledTimes(2);
  });

  it("keeps the fallback device after the selected one leaves and a new device is listed first", () => {
    const device = (key: string, sourceId: string) => ({
      status: "ready",
      deviceKey: key,
      deviceName: key,
      deviceType: "unknown",
      sourceId,
      firstOffsetSeconds: 0,
    });
    const inventory = (motionDevices: unknown[]) => ({
      data: { durationSeconds: 60, devices: [], motionDevices },
    });
    queries.devices.mockReturnValue(
      inventory([device("key-a", "src-a"), device("key-b", "src-b"), device("key-c", "src-c")]),
    );
    const view = render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(queries.replay).toHaveBeenLastCalledWith(
      { id: rotationActivityId, sourceId: "src-a", offsetSeconds: 0 },
      expect.anything(),
    );

    queries.devices.mockReturnValue(
      inventory([device("key-b", "src-b"), device("key-c", "src-c")]),
    );
    view.rerender(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(queries.replay).toHaveBeenLastCalledWith(
      { id: rotationActivityId, sourceId: "src-b", offsetSeconds: 0 },
      expect.anything(),
    );

    queries.devices.mockReturnValue(
      inventory([device("key-d", "src-d"), device("key-b", "src-b"), device("key-c", "src-c")]),
    );
    view.rerender(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(queries.replay).toHaveBeenLastCalledWith(
      { id: rotationActivityId, sourceId: "src-b", offsetSeconds: 0 },
      expect.anything(),
    );
  });

  it("does not announce a ready transition that belongs to a previously shown activity", () => {
    const announce = vi.mocked(AccessibilityInfo.announceForAccessibilityWithOptions);
    announce.mockClear();
    queries.devices.mockReturnValue({ data: processingRotationDevices });
    const view = render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(announce).toHaveBeenCalledTimes(1);

    queries.devices.mockReturnValue({ data: rotationDevices });
    view.rerender(<ActivitySensorRotation activityId="00000000-0000-4000-8000-000000000002" />);
    expect(announce).toHaveBeenCalledTimes(1);
  });
});
