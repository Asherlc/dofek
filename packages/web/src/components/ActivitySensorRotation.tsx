import { formatDurationSeconds, formatTimeOnly } from "@dofek/format/format";
import {
  advanceReplayPosition,
  initialReplayPosition,
  loadRotationFrames,
  loadRotationTimeline,
  motionDeviceTypeLabel,
  replayFrameAt,
  replayWindowOffset,
  rotationBandPolygons,
  rotationReplayTickMilliseconds,
} from "@dofek/imu/replay";
import { processingPollInterval } from "@dofek/providers/processing-status";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AppRouterOutputs } from "dofek-server/router";
import { type RefObject, useCallback, useEffect, useId, useState } from "react";
import { useDisplayWait } from "../hooks/useDisplayWait.ts";
import { trpc } from "../lib/trpc.ts";
import { QueryStatePanel } from "./QueryStatePanel.tsx";

type Inventory = AppRouterOutputs["activitySensorRotation"]["devices"];
type TimelineCursor = NonNullable<
  AppRouterOutputs["activitySensorRotation"]["timelinePage"]["nextCursor"]
>;
type MotionDevice = NonNullable<Inventory["motionDevices"]>[number];
type ReadyDevice = Extract<MotionDevice, { status: "ready" }>;
type Pose = NonNullable<
  AppRouterOutputs["activitySensorRotation"]["replay"]["frames"][number]["pose"]
>;

const methodLabels: Record<Pose["method"], string | null> = {
  recorded: "Recorded orientation",
  estimated: null,
  tilt: "Tilt only",
};
// Non-WHOOP and legacy playback draws the faces in one muted gray.
const mutedFaceFill = "#7d838b";

interface ChartTimeProps {
  activityStartedAt?: string;
  onRegisterChartTime?: RefObject<((timestamp: number | null) => void) | null>;
  rotationBridge?: RefObject<RotationChartBridge>;
}

/**
 * Ref-based channel between the Performance chart and the rotation player. The player publishes
 * its committed absolute time for the chart's persistent cursor and accepts exact chart clicks as
 * seeks. Refs keep playback ticks out of the page's React render path.
 */
export interface RotationChartBridge {
  timestamp: number | null;
  listener: ((timestamp: number | null) => void) | null;
  select: ((timestamp: number) => void) | null;
}

interface ChartTime {
  timestamp: number;
  elapsedSeconds: number;
}

/** Older responses carry only `devices`; those slots take the generic type and existing label. */
function motionDevicesFor(inventory: Inventory): MotionDevice[] {
  return (
    inventory.motionDevices ??
    inventory.devices.map(
      (device): MotionDevice => ({
        status: "ready",
        deviceKey: device.sourceId,
        deviceName: device.label,
        deviceType: "unknown",
        sourceId: device.sourceId,
        firstOffsetSeconds: device.firstOffsetSeconds,
      }),
    )
  );
}

function PoseArtwork({ pose, deviceType }: { pose: Pose; deviceType: string }) {
  const band =
    deviceType === "whoop" && pose.orientation ? rotationBandPolygons(pose.orientation) : null;
  return (
    <svg aria-hidden="true" width="176" height="152" viewBox="0 0 100 100">
      {band
        ? band.map(({ points, fill }) => (
            <polygon key={points} points={points} fill={fill} stroke={fill} strokeWidth="0.35" />
          ))
        : pose.faces.map(({ face, points }) => (
            <polygon
              key={face}
              points={points}
              fill={mutedFaceFill}
              stroke="var(--color-page)"
              strokeWidth="0.7"
            />
          ))}
    </svg>
  );
}

function SensorReplay({
  activityId,
  device,
  duration,
  continuousReplay,
  chartTime,
  activityStartedAt,
  rotationBridge,
  onClearChartTime,
}: {
  activityId: string;
  device: ReadyDevice;
  duration: number;
  continuousReplay: boolean;
  chartTime: ChartTime | null;
  activityStartedAt?: string;
  rotationBridge?: RefObject<RotationChartBridge>;
  onClearChartTime: () => void;
}) {
  const initialTime = initialReplayPosition(device.firstOffsetSeconds, duration);
  const activityStart = activityStartedAt === undefined ? null : Date.parse(activityStartedAt);
  const [manualPosition, setElapsed] = useState(() => {
    const selectedTime = rotationBridge?.current.timestamp;
    return selectedTime != null && activityStart !== null
      ? (selectedTime - activityStart) / 1000
      : initialTime;
  });
  const [playing, setPlaying] = useState(false);
  const position = chartTime?.elapsedSeconds ?? manualPosition;
  const { client } = trpc.useUtils();
  const queryClient = useQueryClient();
  const queryKey = [
    "activitySensorRotationFullReplay",
    activityId,
    device.sourceId,
    duration,
    continuousReplay,
  ];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => {
      const loadLegacy = () =>
        loadRotationFrames(
          duration,
          (offsetSeconds, requestSignal) =>
            client.activitySensorRotation.replay.query(
              { id: activityId, sourceId: device.sourceId, offsetSeconds },
              { signal: requestSignal },
            ),
          signal,
        );
      return continuousReplay
        ? loadRotationTimeline(
            (cursor: TimelineCursor | undefined, requestSignal) =>
              client.activitySensorRotation.timelinePage.query(
                { id: activityId, sourceId: device.sourceId, cursor },
                { signal: requestSignal },
              ),
            signal,
            loadLegacy,
          )
        : loadLegacy();
    },
    enabled: false,
    gcTime: 0,
    retry: false,
    meta: { persist: false },
  });
  const frames = query.data;
  const running = playing && manualPosition < duration;
  const advancing = running && chartTime === null && frames !== undefined;

  useEffect(() => {
    if (!advancing) return;
    const timer = setInterval(() => {
      setElapsed((value) => advanceReplayPosition(value, duration));
    }, rotationReplayTickMilliseconds);
    return () => clearInterval(timer);
  }, [advancing, duration]);

  const seek = useCallback(
    (timestamp: number) => {
      if (activityStart === null) return;
      onClearChartTime();
      setPlaying(false);
      setElapsed((timestamp - activityStart) / 1000);
    },
    [activityStart, onClearChartTime],
  );

  useEffect(() => {
    const bridge = rotationBridge?.current;
    if (!bridge) return;
    bridge.select = seek;
    return () => {
      if (bridge.select === seek) bridge.select = null;
    };
  }, [rotationBridge, seek]);

  useEffect(() => {
    const bridge = rotationBridge?.current;
    if (!bridge || activityStart === null || !frames) return;
    const timestamp = activityStart + manualPosition * 1000;
    bridge.timestamp = timestamp;
    bridge.listener?.(timestamp);
  }, [rotationBridge, activityStart, manualPosition, frames]);

  useEffect(() => {
    const bridge = rotationBridge?.current;
    if (!bridge || activityStart === null) return;
    return () => {
      bridge.timestamp = null;
      bridge.listener?.(null);
    };
  }, [rotationBridge, activityStart]);

  if (!frames) {
    if (query.isFetching || query.isPaused) {
      return (
        <div className="space-y-2">
          <QueryStatePanel variant="loading" contextLabel="Rotation replay" height={208} />
          <button
            type="button"
            className="rounded-lg border border-border px-3 py-2 text-sm font-medium hover:bg-surface-hover"
            onClick={() => void queryClient.cancelQueries({ queryKey, exact: true })}
          >
            Cancel load
          </button>
        </div>
      );
    }
    if (query.error) {
      return (
        <QueryStatePanel
          contextLabel="Rotation replay"
          error={query.error}
          height={72}
          onRetry={() => void query.refetch()}
        />
      );
    }
    return (
      <button
        type="button"
        className="rounded-lg border border-border px-3 py-2 text-sm font-medium hover:bg-surface-hover"
        onClick={() => void query.refetch()}
      >
        Load rotation
      </button>
    );
  }

  const pose = position >= 0 && position <= duration ? replayFrameAt(frames, position)?.pose : null;
  const elapsedLabel = formatDurationSeconds(manualPosition, { precision: "second" });
  const outsideReplay = manualPosition < 0 || manualPosition > duration;
  const clockTime =
    chartTime?.timestamp ??
    (outsideReplay && activityStart !== null ? activityStart + manualPosition * 1000 : null);
  const chartTimeLabel =
    clockTime === null ? null : formatTimeOnly(new Date(clockTime), { seconds: true });
  const sliderEnd = Math.ceil(duration * 10) / 10;
  const sliderPosition = position >= duration ? sliderEnd : Math.max(position, 0);
  return (
    <>
      <div className="flex min-h-52 flex-col items-center justify-center gap-1 rounded-lg border border-border bg-page/50 px-3 pb-3 text-center">
        {pose ? (
          <>
            <PoseArtwork pose={pose} deviceType={device.deviceType} />
            {methodLabels[pose.method] ? (
              <p className="text-sm font-medium">{methodLabels[pose.method]}</p>
            ) : null}
            <p className="flex flex-wrap justify-center gap-x-4 text-xs tabular-nums text-muted">
              <span>Roll {pose.rollDegrees}°</span>
              <span>Pitch {pose.pitchDegrees}°</span>
              <span>
                {pose.headingDegrees === null
                  ? "Heading unavailable"
                  : `Heading ${pose.headingDegrees}°`}
              </span>
            </p>
          </>
        ) : (
          <p className="text-sm text-muted">No orientation at this time</p>
        )}
      </div>
      <input
        aria-label="Rotation timeline"
        aria-valuetext={chartTimeLabel ?? elapsedLabel}
        className="block w-full accent-accent"
        type="range"
        min={0}
        max={sliderEnd}
        step={0.1}
        value={sliderPosition}
        onChange={(event) => {
          onClearChartTime();
          setPlaying(false);
          setElapsed(Math.min(duration, event.currentTarget.valueAsNumber));
        }}
      />
      <div className="flex items-center justify-between gap-3">
        <button
          type="button"
          className="rounded-lg border border-border px-3 py-2 text-sm font-medium hover:bg-surface-hover"
          onClick={() => {
            onClearChartTime();
            if (manualPosition >= duration) {
              setElapsed(
                initialTime >= duration
                  ? replayWindowOffset(duration, device.firstOffsetSeconds, duration)
                  : initialTime,
              );
            }
            setPlaying(!running);
          }}
        >
          {running ? "Pause rotation" : "Play rotation"}
        </button>
        <span className="text-xs tabular-nums text-muted">
          {chartTimeLabel ??
            `${elapsedLabel} / ${formatDurationSeconds(duration, { precision: "second" })}`}
        </span>
      </div>
    </>
  );
}

export function ActivitySensorRotation({
  activityId,
  activityStartedAt,
  onRegisterChartTime,
  rotationBridge,
}: ChartTimeProps & { activityId: string }) {
  const [selectedKey, setSelectedKey] = useState<string>();
  const [chartTimestamp, setChartTimestamp] = useState<number | null>(null);
  const clearChartTime = useCallback(() => setChartTimestamp(null), []);
  useEffect(() => {
    if (!onRegisterChartTime || activityStartedAt === undefined) return;
    onRegisterChartTime.current = setChartTimestamp;
    return () => {
      onRegisterChartTime.current = null;
    };
  }, [activityStartedAt, onRegisterChartTime]);
  const chartTime =
    chartTimestamp !== null && activityStartedAt !== undefined
      ? {
          timestamp: chartTimestamp,
          elapsedSeconds: (chartTimestamp - Date.parse(activityStartedAt)) / 1000,
        }
      : null;
  const headingId = useId();
  const deviceId = useId();
  const query = trpc.activitySensorRotation.devices.useQuery(
    { id: activityId },
    {
      // Processing devices refresh at the active interval; the cached inventory stays visible.
      refetchInterval: ({ state }) =>
        state.data?.motionDevices?.some((device) => device.status === "processing")
          ? processingPollInterval("active")
          : false,
    },
  );
  const inventory = query.data;
  useDisplayWait("activity-rotation", query, inventory != null);
  const slots = inventory ? motionDevicesFor(inventory) : [];
  const selected = slots.find((item) => item.deviceKey === selectedKey) ?? slots[0];
  const resolvedKey = selected?.deviceKey;
  // Keep the displayed device across polls and reordering, including a fallback after it leaves.
  useEffect(() => {
    if (resolvedKey !== undefined && resolvedKey !== selectedKey) setSelectedKey(resolvedKey);
  }, [resolvedKey, selectedKey]);
  if (!selected && !query.isLoading && !query.error) return null;

  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} className="mb-2 text-sm font-medium uppercase tracking-wider text-muted">
        Sensor rotation
      </h2>
      <div className="card space-y-3 p-4">
        {query.error ? (
          <QueryStatePanel
            contextLabel="Sensor rotation"
            error={query.error}
            height={72}
            onRetry={() => void query.refetch()}
          />
        ) : null}
        {!inventory && query.isLoading ? (
          <QueryStatePanel variant="loading" contextLabel="Sensor rotation" height={72} />
        ) : null}
        {inventory && selected ? (
          <>
            <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
              <label htmlFor={deviceId}>Sensor device</label>
              <select
                id={deviceId}
                className="max-w-full rounded-lg border border-border bg-page px-3 py-2 text-foreground"
                value={selected.deviceKey}
                onChange={(event) => setSelectedKey(event.currentTarget.value)}
              >
                {slots.map((item) => (
                  <option key={item.deviceKey} value={item.deviceKey}>
                    {`${item.deviceName} · ${motionDeviceTypeLabel(item.deviceType)}`}
                  </option>
                ))}
              </select>
            </div>
            {selected.status === "processing" ? (
              <div
                role="status"
                className="space-y-1 rounded-lg border border-border bg-page/50 p-4 text-center"
              >
                <p className="text-sm font-medium">Processing motion data…</p>
                <p className="text-sm">{selected.deviceName}</p>
                <p className="text-xs text-muted">{motionDeviceTypeLabel(selected.deviceType)}</p>
              </div>
            ) : (
              <SensorReplay
                key={JSON.stringify([activityId, selected.sourceId])}
                activityId={activityId}
                device={selected}
                duration={inventory.durationSeconds}
                continuousReplay={inventory.continuousReplay === true}
                chartTime={chartTime}
                activityStartedAt={activityStartedAt}
                rotationBridge={rotationBridge}
                onClearChartTime={clearChartTime}
              />
            )}
          </>
        ) : null}
      </div>
    </section>
  );
}
