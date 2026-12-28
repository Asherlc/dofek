import { processingPollInterval } from "@dofek/providers/processing-status";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render as renderWithProviders,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { AccessibilityInfo } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivitySensorRotation, type RotationChartBridge } from "./ActivitySensorRotation";
import {
  legacyRotationDevices,
  processingRotationDevices,
  rotationActivityId,
  rotationDevices,
  rotationReplay,
} from "./ActivitySensorRotation.fixtures";

const queries = vi.hoisted(() => ({
  devices: vi.fn(),
  replay: vi.fn(),
  timeline: vi.fn(),
  useDisplayWait: vi.fn(),
}));
vi.mock("../../lib/useDisplayWait", () => ({ useDisplayWait: queries.useDisplayWait }));
vi.mock("../../lib/trpc", () => ({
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

function render(element: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  return {
    ...renderWithProviders(element, {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }),
    client,
  };
}

async function loadRotation() {
  fireEvent.click(screen.getByRole("button", { name: "Load rotation" }));
  return screen.findByLabelText("Rotation timeline");
}

describe("ActivitySensorRotation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queries.devices.mockReturnValue({ data: rotationDevices });
    queries.replay.mockImplementation(async ({ sourceId, offsetSeconds }) =>
      rotationReplay(sourceId, offsetSeconds),
    );
  });

  afterEach(() => vi.useRealTimers());

  it("waits for Load rotation before requesting any replay frames", () => {
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(screen.getByRole("button", { name: "Load rotation" })).toBeTruthy();
    expect(screen.queryByLabelText("Rotation timeline")).toBeNull();
    expect(queries.replay).not.toHaveBeenCalled();
  });

  it.each([
    ["pending", { data: undefined, isLoading: true, isFetching: true }, false],
    ["cached", { data: rotationDevices, isLoading: false, isFetching: true }, true],
  ] as const)("tracks the %s inventory wait", (_label, query, usable) => {
    queries.devices.mockReturnValue(query);
    render(<ActivitySensorRotation activityId={rotationActivityId} />);

    expect(queries.useDisplayWait).toHaveBeenCalledWith("activity-rotation", query, usable);
  });

  it("cancels a pending continuous replay without showing a load error", async () => {
    queries.devices.mockReturnValue({ data: { ...rotationDevices, continuousReplay: true } });
    queries.timeline.mockReturnValueOnce(new Promise<never>(() => {}));
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    fireEvent.click(screen.getByRole("button", { name: "Load rotation" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel load" }));
    expect(queries.timeline.mock.calls[0]?.[1].signal.aborted).toBe(true);
    expect(await screen.findByRole("button", { name: "Load rotation" })).toBeTruthy();
    expect(screen.queryByLabelText("Rotation timeline")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(queries.replay).not.toHaveBeenCalled();
  });

  it("hides the panel when the activity has no motion data", () => {
    queries.devices.mockReturnValue({ data: { durationSeconds: 60, devices: [] } });
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(screen.queryByText("SENSOR ROTATION")).toBeNull();
  });

  it("loads the newly selected device and scrubs locally without a heading for tilt", async () => {
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    await loadRotation();
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
    expect(queries.replay).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Ankle sensor · Motion sensor" }));
    expect(queries.replay).toHaveBeenCalledTimes(2);
    const timeline = await loadRotation();
    expect(queries.replay).toHaveBeenLastCalledWith(
      { id: rotationActivityId, sourceId: "ankle", offsetSeconds: 30 },
      { signal: expect.any(AbortSignal) },
    );
    expect(screen.getByText("Tilt only")).toBeTruthy();
    expect(screen.getByText("Heading unavailable")).toBeTruthy();
    fireEvent.change(timeline, { target: { value: "7" } });
    expect(screen.getByText("No orientation at this time")).toBeTruthy();
    fireEvent.change(timeline, { target: { value: "31" } });
    expect(screen.getByText("Tilt only")).toBeTruthy();
    expect(queries.replay).toHaveBeenCalledTimes(4);
  });

  it("opens on the first pose just before a replay window boundary", async () => {
    queries.devices.mockReturnValue({
      data: {
        durationSeconds: 60,
        devices: [{ ...rotationDevices.devices[0], firstOffsetSeconds: 29.99 }],
      },
    });
    queries.replay.mockImplementation(async ({ offsetSeconds }) => {
      const window = rotationReplay("wrist", offsetSeconds);
      const pose = offsetSeconds === 0 ? window.frames[0]?.pose : null;
      return { ...window, frames: [{ offsetSeconds: 30, pose: pose ?? null }] };
    });
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    await loadRotation();
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
  });

  it("opens on a final-only pose and restarts playback at the start of its window", async () => {
    queries.devices.mockReturnValue({
      data: {
        durationSeconds: 60,
        devices: [{ ...rotationDevices.devices[0], firstOffsetSeconds: 60 }],
      },
    });
    const window = rotationReplay("wrist", 30);
    queries.replay.mockImplementation(async ({ offsetSeconds }) => ({
      ...window,
      frames:
        offsetSeconds === 30
          ? [{ offsetSeconds: 60, pose: window.frames[0]?.pose ?? null }]
          : [{ offsetSeconds: 0, pose: null }],
    }));
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    await loadRotation();
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));

    expect(screen.getByLabelText("Rotation timeline")).toHaveProperty("value", "30");
    expect(screen.getByRole("button", { name: "Pause rotation" })).toBeTruthy();
  });

  it("plays through a recording gap locally and clears the timer on unmount", async () => {
    const rendered = render(<ActivitySensorRotation activityId={rotationActivityId} />);
    await loadRotation();
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));
    act(() => vi.advanceTimersByTime(2200));
    expect(screen.getByText("No orientation at this time")).toBeTruthy();
    expect(queries.replay).toHaveBeenCalledTimes(2);
    rendered.unmount();
    act(() => vi.advanceTimersByTime(0));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows an inventory error", () => {
    queries.devices.mockReturnValue({ error: new Error("Motion data is unavailable.") });
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(screen.getByText("Motion data is unavailable.")).toBeTruthy();
  });

  it("shows a processing device as live status while the other device can be loaded", async () => {
    queries.devices.mockReturnValue({ data: processingRotationDevices });
    render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(screen.getByText("Processing motion data…")).toBeTruthy();
    expect(screen.getByText("Left strap")).toBeTruthy();
    expect(screen.getByText("WHOOP strap")).toBeTruthy();
    expect(screen.queryByLabelText("Rotation timeline")).toBeNull();
    expect(queries.replay).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Ankle sensor · Motion sensor" }));
    expect(screen.queryByText("Processing motion data…")).toBeNull();
    expect(queries.replay).not.toHaveBeenCalled();
    await loadRotation();
    expect(screen.getByText("Tilt only")).toBeTruthy();
  });

  it("keeps chart time when a processing device becomes ready", async () => {
    const activityStartedAt = "2026-03-18T07:00:00Z";
    const chartTime = { current: (_timestamp: number | null) => {} };
    const panel = () => (
      <ActivitySensorRotation
        activityId={rotationActivityId}
        activityStartedAt={activityStartedAt}
        onRegisterChartTime={chartTime}
      />
    );
    queries.devices.mockReturnValue({ data: processingRotationDevices });
    const { rerender } = render(panel());
    expect(screen.getByText("Processing motion data…")).toBeTruthy();
    act(() => chartTime.current(Date.parse(activityStartedAt) + 30_000));

    queries.devices.mockReturnValue({ data: rotationDevices });
    rerender(panel());
    expect(screen.queryByText("Processing motion data…")).toBeNull();
    expect(screen.getByRole("button", { name: "Load rotation" })).toBeTruthy();
    expect(queries.replay).not.toHaveBeenCalled();
    expect(await loadRotation()).toHaveProperty("value", "30");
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
    expect(screen.getByRole("button", { name: "Load rotation" })).toBeTruthy();
  });

  it("keeps rotation data out of persistence and releases loaded frames on unmount", async () => {
    const view = render(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(queries.devices.mock.calls[0]?.[1]).toMatchObject({
      meta: { persist: false },
      refetchOnMount: "always",
    });
    await loadRotation();
    expect(view.client.getQueryCache().getAll()[0]?.meta).toMatchObject({ persist: false });
    view.unmount();
    await waitFor(() => expect(view.client.getQueryCache().getAll()).toHaveLength(0));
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
    expect(
      screen
        .getByRole("button", { name: "Left strap · WHOOP strap" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    expect(screen.getByRole("button", { name: "Load rotation" })).toBeTruthy();
  });

  it("keeps a manual device selection across polls and reordering", () => {
    queries.devices.mockReturnValue({ data: readyInventory });
    const view = render(<ActivitySensorRotation activityId={rotationActivityId} />);
    fireEvent.click(screen.getByRole("button", { name: "Ankle sensor · Motion sensor" }));

    queries.devices.mockReturnValue({
      data: { ...readyInventory, motionDevices: [...readyInventory.motionDevices].reverse() },
    });
    view.rerender(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(
      screen
        .getByRole("button", { name: "Ankle sensor · Motion sensor" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    expect(queries.replay).not.toHaveBeenCalled();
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
    expect(announce).toHaveBeenLastCalledWith("Left strap is ready to load.", { queue: true });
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
    expect(
      screen.getByRole("button", { name: "key-a · Motion sensor" }).getAttribute("aria-selected"),
    ).toBe("true");

    queries.devices.mockReturnValue(
      inventory([device("key-b", "src-b"), device("key-c", "src-c")]),
    );
    view.rerender(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(
      screen.getByRole("button", { name: "key-b · Motion sensor" }).getAttribute("aria-selected"),
    ).toBe("true");

    queries.devices.mockReturnValue(
      inventory([device("key-d", "src-d"), device("key-b", "src-b"), device("key-c", "src-c")]),
    );
    view.rerender(<ActivitySensorRotation activityId={rotationActivityId} />);
    expect(
      screen.getByRole("button", { name: "key-b · Motion sensor" }).getAttribute("aria-selected"),
    ).toBe("true");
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

  const committedActivityStartedAt = "2026-03-18T07:00:00Z";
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
        activityId={rotationActivityId}
        activityStartedAt={committedActivityStartedAt}
        rotationBridge={bridge}
      />,
    );
    bridge.current.listener = onCursor;
    const timeline = await loadRotation();
    const start = Date.parse(committedActivityStartedAt);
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
        activityId={rotationActivityId}
        activityStartedAt={committedActivityStartedAt}
        rotationBridge={bridge}
      />,
    );
    expect(typeof bridge.current.select).toBe("function");
    act(() => bridge.current.select?.(Date.parse(committedActivityStartedAt) + 20_000));
    expect(queries.replay).not.toHaveBeenCalled();

    const timeline = await loadRotation();
    expect(timeline).toHaveProperty("value", "20");
    expect(screen.getByRole("button", { name: "Play rotation" })).toBeTruthy();
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));
    act(() => vi.advanceTimersByTime(100));
    expect(timeline).toHaveProperty("value", "20.1");
  });

  it("clears a pending chart selection when the unloaded replay unmounts", () => {
    const bridge = rotationBridgeRegistration();
    const view = render(
      <ActivitySensorRotation
        activityId={rotationActivityId}
        activityStartedAt={committedActivityStartedAt}
        rotationBridge={bridge}
      />,
    );
    const onCursor = vi.fn();
    bridge.current.listener = onCursor;
    const selected = Date.parse(committedActivityStartedAt) + 20_000;
    act(() => {
      bridge.current.timestamp = selected;
      bridge.current.select?.(selected);
    });

    view.unmount();

    expect(bridge.current.timestamp).toBeNull();
    expect(onCursor).toHaveBeenLastCalledWith(null);
    expect(queries.replay).not.toHaveBeenCalled();
  });

  it("plays from a chart selection before the activity until the first orientation arrives", async () => {
    const bridge = rotationBridgeRegistration();
    render(
      <ActivitySensorRotation
        activityId={rotationActivityId}
        activityStartedAt={committedActivityStartedAt}
        rotationBridge={bridge}
      />,
    );
    await loadRotation();
    const start = Date.parse(committedActivityStartedAt);
    act(() => bridge.current.select?.(start - 200));
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));

    act(() => vi.advanceTimersByTime(100));
    expect(bridge.current.timestamp).toBe(start - 100);
    expect(screen.getByText("No orientation at this time")).toBeTruthy();

    act(() => vi.advanceTimersByTime(100));
    expect(bridge.current.timestamp).toBe(start);
    expect(screen.getByText("Recorded orientation")).toBeTruthy();
  });

  it("clears a committed timestamp when the activity changes", async () => {
    const bridge = rotationBridgeRegistration();
    const onCursor = vi.fn();
    const view = render(
      <ActivitySensorRotation
        activityId={rotationActivityId}
        activityStartedAt={committedActivityStartedAt}
        rotationBridge={bridge}
      />,
    );
    bridge.current.listener = onCursor;
    await loadRotation();
    const start = Date.parse(committedActivityStartedAt);
    act(() => bridge.current.select?.(start + 20_000));
    expect(bridge.current.timestamp).toBe(start + 20_000);

    view.rerender(
      <ActivitySensorRotation
        activityId="00000000-0000-4000-8000-000000000002"
        activityStartedAt={committedActivityStartedAt}
        rotationBridge={bridge}
      />,
    );
    expect(bridge.current.timestamp).toBeNull();
    expect(onCursor).toHaveBeenLastCalledWith(null);
    expect(screen.getByRole("button", { name: "Load rotation" })).toBeTruthy();
    expect(await loadRotation()).toHaveProperty("value", "0");
    expect(bridge.current.timestamp).toBe(start);
  });

  it("pauses mid-playback on a chart selection and resumes from the selected time", async () => {
    const bridge = rotationBridgeRegistration();
    const onCursor = vi.fn();
    render(
      <ActivitySensorRotation
        activityId={rotationActivityId}
        activityStartedAt={committedActivityStartedAt}
        rotationBridge={bridge}
      />,
    );
    bridge.current.listener = onCursor;
    const timeline = await loadRotation();
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Play rotation" }));
    act(() => vi.advanceTimersByTime(200));

    const selected = Date.parse(committedActivityStartedAt) + 18_000;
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
});
