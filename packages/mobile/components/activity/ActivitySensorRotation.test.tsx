import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivitySensorRotation } from "./ActivitySensorRotation";
import {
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
vi.mock("@react-native-community/slider", () => ({ default: () => null }));

describe("ActivitySensorRotation", () => {
  beforeEach(() => {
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
    fireEvent.click(screen.getByRole("button", { name: "Ankle sensor" }));
    expect(queries.replay).toHaveBeenLastCalledWith(
      { id: rotationActivityId, sourceId: "ankle", offsetSeconds: 30 },
      expect.anything(),
    );
    expect(screen.getByText("Tilt only")).toBeTruthy();
    expect(screen.getByText("Heading unavailable")).toBeTruthy();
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
});
