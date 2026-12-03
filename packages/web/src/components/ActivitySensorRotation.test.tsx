/** @vitest-environment jsdom */

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activityId, devices, replay } from "./ActivitySensorRotation.fixtures.ts";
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
});
