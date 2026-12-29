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
import Slider from "@react-native-community/slider";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AppRouterOutputs } from "dofek-server/router";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import Svg, { Polygon } from "react-native-svg";
import { trpc } from "../../lib/trpc";
import { useDisplayWait } from "../../lib/useDisplayWait";
import { colors, radius, spacing } from "../../theme";
import { Card } from "../Card";
import { QueryStatePanel } from "../QueryStatePanel";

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
 * Ref-based channel between the Performance charts and the rotation player. The player publishes
 * its committed absolute time for the chart cursor and accepts exact chart taps as seeks.
 */
export interface RotationChartBridge {
  activityId?: string;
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
    <Svg accessibilityElementsHidden width={176} height={152} viewBox="0 0 100 100">
      {band
        ? band.map(({ points, fill }) => (
            <Polygon key={points} points={points} fill={fill} stroke={fill} strokeWidth={0.35} />
          ))
        : pose.faces.map(({ face, points }) => (
            <Polygon
              key={face}
              points={points}
              fill={mutedFaceFill}
              stroke={colors.surface}
              strokeWidth={0.7}
            />
          ))}
    </Svg>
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
    const bridge = rotationBridge?.current;
    const selectedTime =
      bridge?.activityId === undefined || bridge.activityId === activityId
        ? bridge?.timestamp
        : null;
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
    if (bridge.activityId !== undefined && bridge.activityId !== activityId) {
      bridge.timestamp = null;
      bridge.listener?.(null);
    }
    bridge.activityId = activityId;
    bridge.select = seek;
    return () => {
      if (bridge.select === seek) bridge.select = null;
    };
  }, [activityId, rotationBridge, seek]);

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
        <>
          <QueryStatePanel variant="loading" minHeight={152} />
          <View style={styles.controls}>
            <Pressable
              accessibilityRole="button"
              style={styles.button}
              onPress={() => void queryClient.cancelQueries({ queryKey, exact: true })}
            >
              <Text style={styles.label}>Cancel load</Text>
            </Pressable>
          </View>
        </>
      );
    }
    if (query.error) {
      return (
        <QueryStatePanel
          variant="error"
          message={query.error.message}
          minHeight={72}
          onRetry={() => void query.refetch()}
        />
      );
    }
    return (
      <View style={styles.controls}>
        <Pressable
          accessibilityRole="button"
          style={styles.button}
          onPress={() => void query.refetch()}
        >
          <Text style={styles.label}>Load rotation</Text>
        </Pressable>
      </View>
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
  const sliderPosition = Math.min(duration, Math.max(0, position));
  return (
    <>
      <View style={styles.preview}>
        {pose ? (
          <>
            <PoseArtwork pose={pose} deviceType={device.deviceType} />
            {methodLabels[pose.method] ? (
              <Text style={styles.label}>{methodLabels[pose.method]}</Text>
            ) : null}
            <View style={styles.controls}>
              <Text style={styles.note}>Roll {pose.rollDegrees}°</Text>
              <Text style={styles.note}>Pitch {pose.pitchDegrees}°</Text>
              <Text style={styles.note}>
                {pose.headingDegrees === null
                  ? "Heading unavailable"
                  : `Heading ${pose.headingDegrees}°`}
              </Text>
            </View>
          </>
        ) : (
          <Text style={styles.note}>No orientation at this time</Text>
        )}
      </View>
      <Slider
        accessibilityLabel="Rotation timeline"
        accessibilityValue={{
          min: 0,
          max: duration,
          now: sliderPosition,
          text: chartTimeLabel ?? elapsedLabel,
        }}
        minimumValue={0}
        maximumValue={duration}
        minimumTrackTintColor={colors.accent}
        value={sliderPosition}
        onSlidingStart={() => setPlaying(false)}
        onValueChange={(value) => {
          onClearChartTime();
          setPlaying(false);
          setElapsed(value);
        }}
      />
      <View style={styles.controls}>
        <Pressable
          accessibilityRole="button"
          style={styles.button}
          onPress={() => {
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
          <Text style={styles.label}>{running ? "Pause rotation" : "Play rotation"}</Text>
        </Pressable>
        <Text style={styles.note}>
          {chartTimeLabel ??
            `${elapsedLabel} / ${formatDurationSeconds(duration, { precision: "second" })}`}
        </Text>
      </View>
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
  const previousActivityId = useRef(activityId);
  useEffect(() => {
    const previousId = previousActivityId.current;
    if (previousId === activityId) return;
    previousActivityId.current = activityId;
    setChartTimestamp(null);
    const bridge = rotationBridge?.current;
    if (bridge?.activityId === previousId) {
      bridge.activityId = activityId;
      bridge.timestamp = null;
      bridge.listener?.(null);
    }
  }, [activityId, rotationBridge]);
  const previousSlot = useRef<
    { activityId: string; key: string; status: MotionDevice["status"] } | undefined
  >(undefined);
  const query = trpc.activitySensorRotation.devices.useQuery(
    { id: activityId },
    {
      meta: { persist: false },
      // Revisit the server on mount; cached inventory stays visible while it refreshes.
      refetchOnMount: "always",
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
  const selectedKeyValue = selected?.deviceKey;
  const selectedStatus = selected?.status;
  const selectedName = selected?.deviceName;
  // VoiceOver hears a processing start and a same-device ready transition, once each.
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    if (
      selectedKeyValue === undefined ||
      selectedStatus === undefined ||
      selectedName === undefined
    ) {
      previousSlot.current = undefined;
      return;
    }
    const prior = previousSlot.current;
    // Only a transition within this activity counts; another activity starts without history.
    const sameSlot = prior?.activityId === activityId && prior.key === selectedKeyValue;
    previousSlot.current = { activityId, key: selectedKeyValue, status: selectedStatus };
    if (sameSlot && prior.status === selectedStatus) return;
    if (selectedStatus === "processing") {
      AccessibilityInfo.announceForAccessibilityWithOptions(
        `Processing motion data for ${selectedName}.`,
        { queue: true },
      );
    } else if (sameSlot && prior.status === "processing") {
      AccessibilityInfo.announceForAccessibilityWithOptions(`${selectedName} is ready to load.`, {
        queue: true,
      });
    }
  }, [activityId, selectedKeyValue, selectedStatus, selectedName]);
  if (!selected && !query.isLoading && !query.error) return null;
  return (
    <Card title="Sensor rotation">
      {query.error ? (
        <QueryStatePanel
          variant="error"
          message={query.error.message}
          minHeight={72}
          onRetry={() => void query.refetch()}
        />
      ) : null}
      {!inventory && query.isLoading ? <QueryStatePanel variant="loading" minHeight={72} /> : null}
      {inventory && selected ? (
        <>
          <View style={styles.controls} accessibilityLabel="Sensor device">
            {slots.map((item) => (
              <Pressable
                key={item.deviceKey}
                accessibilityRole="button"
                accessibilityState={{ selected: selected.deviceKey === item.deviceKey }}
                style={[styles.button, selected.deviceKey === item.deviceKey && styles.selected]}
                onPress={() => setSelectedKey(item.deviceKey)}
              >
                <Text style={styles.label}>
                  {`${item.deviceName} · ${motionDeviceTypeLabel(item.deviceType)}`}
                </Text>
              </Pressable>
            ))}
          </View>
          {selected.status === "processing" ? (
            <View style={styles.preview} accessibilityLiveRegion="polite">
              <Text style={styles.label}>Processing motion data…</Text>
              <Text style={styles.note}>{selected.deviceName}</Text>
              <Text style={styles.note}>{motionDeviceTypeLabel(selected.deviceType)}</Text>
            </View>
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
    </Card>
  );
}

const styles = StyleSheet.create({
  controls: { flexDirection: "row", gap: spacing.sm, alignItems: "center", flexWrap: "wrap" },
  button: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.sm,
    minHeight: 44,
    justifyContent: "center",
  },
  selected: { borderColor: colors.accent, backgroundColor: colors.surfaceSecondary },
  preview: {
    backgroundColor: colors.surfaceSecondary,
    borderRadius: radius.lg,
    padding: spacing.sm,
    alignItems: "center",
    justifyContent: "center",
    minHeight: 200,
    gap: spacing.xs,
  },
  label: { color: colors.text, fontSize: 14, fontWeight: "600" },
  note: { color: colors.textSecondary, fontSize: 13 },
});
