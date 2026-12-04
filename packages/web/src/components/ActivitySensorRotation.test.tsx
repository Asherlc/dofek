/** @vitest-environment jsdom */

import { rotationBandPolygons } from "@dofek/imu/replay";
import { processingPollInterval } from "@dofek/providers/processing-status";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityId,
  devices,
  legacyInventory,
  poseQuaternion,
  processingDevices,
  replay,
} from "./ActivitySensorRotation.fixtures.ts";
import { ActivitySensorRotation } from "./ActivitySensorRotation.tsx";

const queries = vi.hoisted(() => ({ devices: vi.fn(), replay: vi.fn() }));
vi.mock("../lib/trpc.ts", () => ({
  trpc: {
    activitySensorRotation: {
      devices: { useQuery: queries.devices },
      replay: { useQuery: queries.replay },
    },
  },
}));

describe("ActivitySensorRotation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queries.devices.mockReturnValue({ data: devices });
    queries.replay.mockImplementation(({ sourceId, offsetSeconds }) => ({
      data: replay(sourceId, offsetSeconds),
    }));
  });

  afterEach(() => vi.useRealTimers());

  it("hides the panel when motion is unavailable", () => {
    queries.devices.mockReturnValue({ data: { durationSeconds: 60, devices: [] } });
    render(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.queryByRole("heading", { name: "Sensor rotation" })).toBeNull();
    expect(queries.replay).not.toHaveBeenCalled();
  });

  it("switches device and replay window through the labeled controls", () => {
    render(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Sensor device"), { target: { value: "ankle" } });
    expect(queries.replay).toHaveBeenLastCalledWith({
      id: activityId,
      sourceId: "ankle",
      offsetSeconds: 30,
    });
    expect(screen.getByText("Heading unavailable")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Rotation timeline"), { target: { value: "7" } });
    expect(queries.replay).toHaveBeenLastCalledWith({
      id: activityId,
      sourceId: "ankle",
      offsetSeconds: 0,
    });
    expect(screen.getByText("No orientation at this time")).toBeTruthy();
  });

  it("opens on the first pose just before a replay window boundary", () => {
    queries.devices.mockReturnValue({
      data: {
        durationSeconds: 60,
        devices: [{ ...devices.devices[0], firstOffsetSeconds: 29.99 }],
      },
    });
    queries.replay.mockImplementation(({ offsetSeconds }) => {
      const window = replay("wrist", offsetSeconds);
      const pose = offsetSeconds === 0 ? window.frames[0]?.pose : null;
      return { data: { ...window, frames: [{ offsetSeconds: 30, pose }] } };
    });
    render(<ActivitySensorRotation activityId={activityId} />);

    expect(queries.replay).toHaveBeenLastCalledWith({
      id: activityId,
      sourceId: "wrist",
      offsetSeconds: 0,
    });
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
  });

  it("opens on a final-only pose and restarts playback at the start of its window", () => {
    queries.devices.mockReturnValue({
      data: { durationSeconds: 60, devices: [{ ...devices.devices[0], firstOffsetSeconds: 60 }] },
    });
    const window = replay("wrist", 30);
    queries.replay.mockReturnValue({
      data: { ...window, frames: [{ offsetSeconds: 60, pose: window.frames[0]?.pose }] },
    });
    render(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));

    expect(screen.getByLabelText("Rotation timeline")).toHaveProperty("value", "30");
    expect(screen.getByRole("button", { name: "Pause rotation" })).toBeTruthy();
  });

  it("shows a gap during playback and clears the interval on unmount", () => {
    vi.useFakeTimers();
    const rendered = render(<ActivitySensorRotation activityId={activityId} />);
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));
    act(() => vi.advanceTimersByTime(2200));
    expect(screen.getByText("No orientation at this time")).toBeTruthy();
    rendered.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("surfaces the error while retaining the last available pose", () => {
    queries.replay.mockReturnValue({
      data: replay("wrist", 0),
      error: new Error("Motion data is unavailable."),
    });
    render(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByRole("alert").textContent).toContain("Motion data is unavailable.");
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
  });

  it("shows a processing device as live status with no replay query while the other device stays playable", () => {
    queries.devices.mockReturnValue({ data: processingDevices });
    render(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByText("Processing motion data…")).toBeTruthy();
    expect(screen.getByText("Left strap")).toBeTruthy();
    expect(screen.getByText("WHOOP strap")).toBeTruthy();
    expect(screen.queryByLabelText("Rotation timeline")).toBeNull();
    expect(queries.replay).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Sensor device"), { target: { value: "ankle" } });
    expect(screen.queryByText("Processing motion data…")).toBeNull();
    expect(queries.replay).toHaveBeenLastCalledWith({
      id: activityId,
      sourceId: "ankle",
      offsetSeconds: 30,
    });
    expect(screen.getByLabelText("Rotation timeline")).toBeTruthy();
  });

  it("moves a processing device to replay under the same device key when its projection settles", () => {
    queries.devices.mockReturnValue({ data: processingDevices });
    const { rerender } = render(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByText("Processing motion data…")).toBeTruthy();

    queries.devices.mockReturnValue({ data: devices });
    rerender(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.queryByText("Processing motion data…")).toBeNull();
    expect(screen.getByLabelText("Sensor device")).toHaveProperty("value", "wrist");
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
    expect(queries.replay).toHaveBeenLastCalledWith({
      id: activityId,
      sourceId: "wrist",
      offsetSeconds: 0,
    });
  });

  it("names each device and its type separately in the selector", () => {
    render(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByRole("option", { name: "Left strap · WHOOP strap" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Ankle sensor · Motion sensor" })).toBeTruthy();
  });

  it("draws WHOOP artwork from the pose quaternion", () => {
    const { container } = render(<ActivitySensorRotation activityId={activityId} />);
    const artwork = rotationBandPolygons(poseQuaternion(30, 5));
    expect(container.querySelectorAll("svg polygon")).toHaveLength(artwork.length);
  });

  it("polls inventory at the active processing interval only while a device is processing", () => {
    render(<ActivitySensorRotation activityId={activityId} />);
    const options = queries.devices.mock.calls[0]?.[1];
    expect(options.refetchInterval({ state: { data: processingDevices } })).toBe(
      processingPollInterval("active"),
    );
    expect(options.refetchInterval({ state: { data: devices } })).toBe(false);
  });

  it("uses the generic type and existing label for older responses without motion devices", () => {
    queries.devices.mockReturnValue({ data: legacyInventory });
    render(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByRole("option", { name: "Wrist sensor · Motion sensor" })).toBeTruthy();
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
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
    const { rerender } = render(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByText("Processing motion data…")).toBeTruthy();

    queries.devices.mockReturnValue({ data: readyInventory });
    rerender(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByLabelText("Sensor device")).toHaveProperty("value", "key-wrist");
    expect(queries.replay).toHaveBeenLastCalledWith({
      id: activityId,
      sourceId: "src-wrist",
      offsetSeconds: 0,
    });
  });

  it("keeps a manual device selection across polls and reordering", () => {
    queries.devices.mockReturnValue({ data: readyInventory });
    const { rerender } = render(<ActivitySensorRotation activityId={activityId} />);
    fireEvent.change(screen.getByLabelText("Sensor device"), { target: { value: "key-ankle" } });

    queries.devices.mockReturnValue({
      data: { ...readyInventory, motionDevices: [...readyInventory.motionDevices].reverse() },
    });
    rerender(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByLabelText("Sensor device")).toHaveProperty("value", "key-ankle");
    expect(queries.replay).toHaveBeenLastCalledWith({
      id: activityId,
      sourceId: "src-ankle",
      offsetSeconds: 30,
    });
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
    const { rerender } = render(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByLabelText("Sensor device")).toHaveProperty("value", "key-a");

    queries.devices.mockReturnValue(
      inventory([device("key-b", "src-b"), device("key-c", "src-c")]),
    );
    rerender(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByLabelText("Sensor device")).toHaveProperty("value", "key-b");

    queries.devices.mockReturnValue(
      inventory([device("key-d", "src-d"), device("key-b", "src-b"), device("key-c", "src-c")]),
    );
    rerender(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByLabelText("Sensor device")).toHaveProperty("value", "key-b");
    expect(queries.replay).toHaveBeenLastCalledWith({
      id: activityId,
      sourceId: "src-b",
      offsetSeconds: 0,
    });
  });
});
