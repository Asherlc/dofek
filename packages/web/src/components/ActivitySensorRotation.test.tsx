/** @vitest-environment jsdom */

import { formatTimeOnly } from "@dofek/format/format";
import { rotationBandPolygons } from "@dofek/imu/replay";
import { processingPollInterval } from "@dofek/providers/processing-status";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render as renderWithProviders, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityId,
  devices,
  legacyInventory,
  poseQuaternion,
  processingDevices,
  replay,
} from "./ActivitySensorRotation.fixtures.ts";
import { ActivitySensorRotation, type RotationChartBridge } from "./ActivitySensorRotation.tsx";

const queries = vi.hoisted(() => ({
  devices: vi.fn(),
  replay: vi.fn(),
  timeline: vi.fn(),
  useDisplayWait: vi.fn(),
}));
vi.mock("../hooks/useDisplayWait.ts", () => ({ useDisplayWait: queries.useDisplayWait }));
vi.mock("../lib/trpc.ts", () => ({
  trpc: {
    activitySensorRotation: {
      devices: { useQuery: queries.devices },
    },
    useUtils: () => ({
      client: {
        activitySensorRotation: {
          replay: { query: queries.replay },
          timelinePage: { query: queries.timeline },
        },
      },
    }),
  },
}));

function render(element: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  return renderWithProviders(element, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

async function loadRotation() {
  fireEvent.click(screen.getByRole("button", { name: "Load rotation" }));
  return screen.findByLabelText("Rotation timeline");
}

describe("ActivitySensorRotation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queries.devices.mockReturnValue({ data: devices });
    queries.replay.mockImplementation(async ({ sourceId, offsetSeconds }) =>
      replay(sourceId, offsetSeconds),
    );
  });

  afterEach(() => vi.useRealTimers());

  it("waits for Load rotation before requesting any replay frames", () => {
    render(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByRole("button", { name: "Load rotation" })).toBeTruthy();
    expect(screen.queryByLabelText("Rotation timeline")).toBeNull();
    expect(queries.replay).not.toHaveBeenCalled();
  });

  it.each([
    ["pending", { data: undefined, isLoading: true, isFetching: true }, false],
    ["cached", { data: devices, isLoading: false, isFetching: true }, true],
  ] as const)("tracks the %s inventory wait", (_label, query, usable) => {
    queries.devices.mockReturnValue(query);
    render(<ActivitySensorRotation activityId={activityId} />);

    expect(queries.useDisplayWait).toHaveBeenCalledWith("activity-rotation", query, usable);
  });

  it("cancels a pending timeline load and can load every continuous page on the next click", async () => {
    queries.devices.mockReturnValue({
      data: { ...devices, continuousReplay: true, durationSeconds: 121 },
    });
    const cursor = { offsetSeconds: 120, state: {} };
    queries.timeline
      .mockReturnValueOnce(new Promise<never>(() => {}))
      .mockResolvedValueOnce({ ...replay("wrist", 0), nextCursor: cursor })
      .mockResolvedValueOnce({ ...replay("wrist", 120), nextCursor: null });
    render(<ActivitySensorRotation activityId={activityId} />);
    fireEvent.click(screen.getByRole("button", { name: "Load rotation" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel load" }));
    expect(queries.timeline.mock.calls[0]?.[1].signal.aborted).toBe(true);
    expect(screen.queryByLabelText("Rotation timeline")).toBeNull();
    await screen.findByRole("button", { name: "Load rotation" });

    const timeline = await loadRotation();
    expect(queries.timeline).toHaveBeenLastCalledWith(
      { id: activityId, sourceId: "wrist", cursor },
      { signal: expect.any(AbortSignal) },
    );
    fireEvent.change(timeline, { target: { value: "120.1" } });
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
    expect(queries.timeline).toHaveBeenCalledTimes(3);
    expect(queries.replay).not.toHaveBeenCalled();
  });

  it("hides the panel when motion is unavailable", () => {
    queries.devices.mockReturnValue({ data: { durationSeconds: 60, devices: [] } });
    render(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.queryByRole("heading", { name: "Sensor rotation" })).toBeNull();
    expect(queries.replay).not.toHaveBeenCalled();
  });

  it("loads each selected device and scrubs across segment boundaries locally", async () => {
    render(<ActivitySensorRotation activityId={activityId} />);
    await loadRotation();
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
    expect(queries.replay).toHaveBeenCalledTimes(2);
    fireEvent.change(screen.getByLabelText("Sensor device"), { target: { value: "ankle" } });
    expect(queries.replay).toHaveBeenCalledTimes(2);
    const timeline = await loadRotation();
    expect(queries.replay).toHaveBeenLastCalledWith(
      { id: activityId, sourceId: "ankle", offsetSeconds: 30 },
      { signal: expect.any(AbortSignal) },
    );
    expect(screen.getByText("Heading unavailable")).toBeTruthy();
    fireEvent.change(timeline, { target: { value: "7" } });
    expect(screen.getByText("No orientation at this time")).toBeTruthy();
    fireEvent.change(timeline, { target: { value: "31" } });
    expect(screen.getByText("Heading unavailable")).toBeTruthy();
    expect(queries.replay).toHaveBeenCalledTimes(4);
  });

  it("keeps the controls hidden until the last segment is ready", async () => {
    let resolveLastSegment!: (value: ReturnType<typeof replay>) => void;
    const lastSegment = new Promise<ReturnType<typeof replay>>((resolve) => {
      resolveLastSegment = resolve;
    });
    queries.replay.mockResolvedValueOnce(replay("wrist", 0)).mockReturnValueOnce(lastSegment);
    render(<ActivitySensorRotation activityId={activityId} />);
    fireEvent.click(screen.getByRole("button", { name: "Load rotation" }));

    expect(await screen.findByLabelText("Loading rotation replay.")).toBeTruthy();
    expect(screen.queryByLabelText("Rotation timeline")).toBeNull();
    resolveLastSegment(replay("wrist", 30));
    expect(await screen.findByLabelText("Rotation timeline")).toBeTruthy();
  });

  it("opens on the first pose just before a replay window boundary", async () => {
    queries.devices.mockReturnValue({
      data: {
        durationSeconds: 60,
        devices: [{ ...devices.devices[0], firstOffsetSeconds: 29.99 }],
      },
    });
    queries.replay.mockImplementation(async ({ offsetSeconds }) => {
      const window = replay("wrist", offsetSeconds);
      const pose = offsetSeconds === 0 ? window.frames[0]?.pose : null;
      return { ...window, frames: [{ offsetSeconds: 30, pose: pose ?? null }] };
    });
    render(<ActivitySensorRotation activityId={activityId} />);
    await loadRotation();
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
  });

  it("opens on a final-only pose and restarts playback at the start of its window", async () => {
    queries.devices.mockReturnValue({
      data: { durationSeconds: 60, devices: [{ ...devices.devices[0], firstOffsetSeconds: 60 }] },
    });
    const window = replay("wrist", 30);
    queries.replay.mockImplementation(async ({ offsetSeconds }) => ({
      ...window,
      frames:
        offsetSeconds === 30
          ? [{ offsetSeconds: 60, pose: window.frames[0]?.pose ?? null }]
          : [{ offsetSeconds: 0, pose: null }],
    }));
    render(<ActivitySensorRotation activityId={activityId} />);
    await loadRotation();
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));

    expect(screen.getByLabelText("Rotation timeline")).toHaveProperty("value", "30");
    expect(screen.getByRole("button", { name: "Pause rotation" })).toBeTruthy();
  });

  it("scrubs to the recorded final pose when the activity ends between slider steps", async () => {
    queries.devices.mockReturnValue({ data: { ...devices, durationSeconds: 30.25 } });
    const finalSegment = replay("wrist", 30);
    const firstPose = finalSegment.frames[0]?.pose;
    if (!firstPose) throw new Error("Unable to build replay fixture without a pose.");
    queries.replay.mockResolvedValueOnce(replay("wrist", 0)).mockResolvedValueOnce({
      ...finalSegment,
      endOffsetSeconds: 30.25,
      frames: [
        { offsetSeconds: 30.2, pose: null },
        { offsetSeconds: 30.25, pose: { ...firstPose, rollDegrees: 17 } },
      ],
    });
    render(<ActivitySensorRotation activityId={activityId} />);
    const timeline = await loadRotation();

    expect(timeline).toHaveProperty("max", "30.3");
    fireEvent.change(timeline, { target: { value: "30.3" } });
    expect(screen.getByText("Roll 17°")).toBeTruthy();
  });

  it("plays through a gap and segment boundary locally, then clears the interval on unmount", async () => {
    const rendered = render(<ActivitySensorRotation activityId={activityId} />);
    const timeline = await loadRotation();
    vi.useFakeTimers();
    fireEvent.change(timeline, { target: { value: "29.9" } });
    expect(screen.getByText("No orientation at this time")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));
    act(() => vi.advanceTimersByTime(100));
    expect(timeline).toHaveProperty("value", "30");
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
    expect(queries.replay).toHaveBeenCalledTimes(2);
    rendered.unmount();
    act(() => vi.advanceTimersByTime(0));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("surfaces a load error and lets the user retry", async () => {
    queries.replay.mockRejectedValueOnce(new Error("Motion data is unavailable."));
    render(<ActivitySensorRotation activityId={activityId} />);
    fireEvent.click(screen.getByRole("button", { name: "Load rotation" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Motion data is unavailable.");
    expect(screen.queryByLabelText("Rotation timeline")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByLabelText("Rotation timeline")).toBeTruthy();
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
  });

  it("shows a processing device as live status while the other device can be loaded", async () => {
    queries.devices.mockReturnValue({ data: processingDevices });
    render(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByText("Processing motion data…")).toBeTruthy();
    expect(screen.getByText("Left strap")).toBeTruthy();
    expect(screen.getByText("WHOOP strap")).toBeTruthy();
    expect(screen.queryByLabelText("Rotation timeline")).toBeNull();
    expect(queries.replay).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Sensor device"), { target: { value: "ankle" } });
    expect(screen.queryByText("Processing motion data…")).toBeNull();
    expect(queries.replay).not.toHaveBeenCalled();
    await loadRotation();
    expect(screen.getByText("Tilt only")).toBeTruthy();
  });

  it("keeps chart time when a processing device becomes ready", async () => {
    const chartTime = chartTimeRegistration();
    const panel = () => (
      <ActivitySensorRotation
        activityId={activityId}
        activityStartedAt={activityStartedAt}
        onRegisterChartTime={chartTime}
      />
    );
    queries.devices.mockReturnValue({ data: processingDevices });
    const { rerender } = render(panel());
    expect(screen.getByText("Processing motion data…")).toBeTruthy();
    act(() => chartTime.current(Date.parse(activityStartedAt) + 30_000));

    queries.devices.mockReturnValue({ data: devices });
    rerender(panel());
    expect(screen.queryByText("Processing motion data…")).toBeNull();
    expect(screen.getByLabelText("Sensor device")).toHaveProperty("value", "wrist");
    expect(screen.getByRole("button", { name: "Load rotation" })).toBeTruthy();
    expect(queries.replay).not.toHaveBeenCalled();
    expect(await loadRotation()).toHaveProperty("value", "30");
  });

  it("names each device and its type separately in the selector", () => {
    render(<ActivitySensorRotation activityId={activityId} />);
    expect(screen.getByRole("option", { name: "Left strap · WHOOP strap" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Ankle sensor · Motion sensor" })).toBeTruthy();
  });

  it("draws WHOOP artwork from the pose quaternion", async () => {
    const { container } = render(<ActivitySensorRotation activityId={activityId} />);
    await loadRotation();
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
    expect(screen.getByRole("button", { name: "Load rotation" })).toBeTruthy();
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
    expect(screen.getByRole("button", { name: "Load rotation" })).toBeTruthy();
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
    expect(queries.replay).not.toHaveBeenCalled();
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
    expect(queries.replay).not.toHaveBeenCalled();
  });

  const activityStartedAt = "2026-03-18T07:00:00Z";
  function chartTimeRegistration() {
    return { current: (_timestamp: number | null) => {} };
  }

  it("keeps the manual replay time when the activity start is unavailable", async () => {
    const chartTime = chartTimeRegistration();
    render(<ActivitySensorRotation activityId={activityId} onRegisterChartTime={chartTime} />);
    const timeline = await loadRotation();
    act(() => chartTime.current(Date.parse(activityStartedAt) + 30_000));
    expect(timeline.getAttribute("aria-valuetext")).toBe("0s");
  });

  it("follows chart time without loading, suspends playback, and restores the manual pose", async () => {
    const chartTime = chartTimeRegistration();
    render(
      <ActivitySensorRotation
        activityId={activityId}
        activityStartedAt={activityStartedAt}
        onRegisterChartTime={chartTime}
      />,
    );
    const timeline = await loadRotation();
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));
    act(() => vi.advanceTimersByTime(100));
    expect(timeline).toHaveProperty("value", "0.1");

    const timestamp = Date.parse(activityStartedAt) + 30_000;
    const loads = queries.replay.mock.calls.length;
    act(() => chartTime.current(timestamp));
    expect(timeline).toHaveProperty("value", "30");
    expect(screen.getByText(formatTimeOnly(new Date(timestamp), { seconds: true }))).toBeTruthy();
    act(() => vi.advanceTimersByTime(500));
    expect(timeline).toHaveProperty("value", "30");
    expect(queries.replay).toHaveBeenCalledTimes(loads);

    act(() => chartTime.current(null));
    expect(timeline).toHaveProperty("value", "0.1");
    expect(screen.queryByText(formatTimeOnly(new Date(timestamp), { seconds: true }))).toBeNull();
    act(() => vi.advanceTimersByTime(100));
    expect(timeline).toHaveProperty("value", "0.2");
  });

  it("shows no orientation for chart times outside the replay window", async () => {
    const chartTime = chartTimeRegistration();
    render(
      <ActivitySensorRotation
        activityId={activityId}
        activityStartedAt={activityStartedAt}
        onRegisterChartTime={chartTime}
      />,
    );
    const timeline = await loadRotation();
    act(() => chartTime.current(Date.parse(activityStartedAt) - 5_000));
    expect(screen.getByText("No orientation at this time")).toBeTruthy();
    expect(timeline).toHaveProperty("value", "0");
    act(() => chartTime.current(Date.parse(activityStartedAt) + 120_000));
    expect(screen.getByText("No orientation at this time")).toBeTruthy();
    expect(timeline).toHaveProperty("value", "60");
  });

  it("shows the measured angles for an estimated pose without a caption", async () => {
    queries.replay.mockImplementation(async ({ sourceId, offsetSeconds }) => {
      const window = replay(sourceId, offsetSeconds);
      return {
        ...window,
        frames: window.frames.map((frame) =>
          frame.pose ? { ...frame, pose: { ...frame.pose, method: "estimated" as const } } : frame,
        ),
      };
    });
    render(<ActivitySensorRotation activityId={activityId} />);
    await loadRotation();
    expect(screen.queryByText("Estimated rotation")).toBeNull();
    expect(screen.getByText("Roll 0°")).toBeTruthy();
  });

  function rotationBridgeRegistration(): { current: RotationChartBridge } {
    return {
      current: {
        timestamp: null,
        listener: null,
        select: null,
      },
    };
  }

  it("reports committed replay time for playback ticks, pause, and slider seeks", async () => {
    const bridge = rotationBridgeRegistration();
    const onCursor = vi.fn();
    render(
      <ActivitySensorRotation
        activityId={activityId}
        activityStartedAt={activityStartedAt}
        rotationBridge={bridge}
      />,
    );
    bridge.current.listener = onCursor;
    expect(bridge.current.timestamp).toBeNull();
    const timeline = await loadRotation();
    const start = Date.parse(activityStartedAt);
    expect(bridge.current.timestamp).toBe(start);

    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));
    act(() => vi.advanceTimersByTime(100));
    expect(onCursor).toHaveBeenLastCalledWith(start + 100);

    fireEvent.click(screen.getByRole("button", { name: "Pause rotation" }));
    act(() => vi.advanceTimersByTime(100));
    expect(onCursor).toHaveBeenLastCalledWith(start + 100);

    fireEvent.change(timeline, { target: { value: "12.5" } });
    expect(onCursor).toHaveBeenLastCalledWith(start + 12_500);
    expect(bridge.current.timestamp).toBe(start + 12_500);
  });

  it("accepts a chart selection before the replay loads and starts playback there", async () => {
    const bridge = rotationBridgeRegistration();
    render(
      <ActivitySensorRotation
        activityId={activityId}
        activityStartedAt={activityStartedAt}
        rotationBridge={bridge}
      />,
    );
    expect(typeof bridge.current.select).toBe("function");
    act(() => bridge.current.select?.(Date.parse(activityStartedAt) + 20_000));
    expect(queries.replay).not.toHaveBeenCalled();

    const timeline = await loadRotation();
    expect(timeline).toHaveProperty("value", "20");
    expect(screen.getByRole("button", { name: "Play rotation" })).toBeTruthy();
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));
    act(() => vi.advanceTimersByTime(100));
    expect(timeline).toHaveProperty("value", "20.1");
  });

  it("clears a committed timestamp when the player tears down", async () => {
    const bridge = rotationBridgeRegistration();
    const onCursor = vi.fn();
    const view = render(
      <ActivitySensorRotation
        activityId={activityId}
        activityStartedAt={activityStartedAt}
        rotationBridge={bridge}
      />,
    );
    bridge.current.listener = onCursor;
    await loadRotation();
    expect(bridge.current.timestamp).not.toBeNull();
    view.unmount();
    expect(bridge.current.timestamp).toBeNull();
    expect(onCursor).toHaveBeenLastCalledWith(null);
    expect(bridge.current.select).toBeNull();
  });

  it("pauses mid-playback on a chart selection and resumes from the selected time", async () => {
    const bridge = rotationBridgeRegistration();
    const onCursor = vi.fn();
    render(
      <ActivitySensorRotation
        activityId={activityId}
        activityStartedAt={activityStartedAt}
        rotationBridge={bridge}
      />,
    );
    bridge.current.listener = onCursor;
    const timeline = await loadRotation();
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));
    act(() => vi.advanceTimersByTime(200));

    const selected = Date.parse(activityStartedAt) + 18_000;
    act(() => bridge.current.select?.(selected));
    expect(screen.getByRole("button", { name: "Play rotation" })).toBeTruthy();
    expect(timeline).toHaveProperty("value", "18");
    expect(onCursor).toHaveBeenLastCalledWith(selected);

    act(() => vi.advanceTimersByTime(500));
    expect(timeline).toHaveProperty("value", "18");
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));
    act(() => vi.advanceTimersByTime(100));
    expect(timeline).toHaveProperty("value", "18.1");
  });

  it("plays from a chart selection before the activity until the first orientation arrives", async () => {
    const bridge = rotationBridgeRegistration();
    render(
      <ActivitySensorRotation
        activityId={activityId}
        activityStartedAt={activityStartedAt}
        rotationBridge={bridge}
      />,
    );
    await loadRotation();
    const start = Date.parse(activityStartedAt);
    act(() => bridge.current.select?.(start - 200));
    expect(bridge.current.timestamp).toBe(start - 200);
    expect(screen.getByText("No orientation at this time")).toBeTruthy();

    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));
    act(() => vi.advanceTimersByTime(100));
    expect(bridge.current.timestamp).toBe(start - 100);
    expect(screen.getByText("No orientation at this time")).toBeTruthy();

    act(() => vi.advanceTimersByTime(100));
    expect(bridge.current.timestamp).toBe(start);
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
  });
});
