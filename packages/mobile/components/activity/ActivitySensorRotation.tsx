import { formatDurationSeconds } from "@dofek/format/format";
import { chartColors } from "@dofek/scoring/colors";
import Slider from "@react-native-community/slider";
import type { AppRouterOutputs } from "dofek-server/router";
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Svg, { Polygon } from "react-native-svg";
import { trpc } from "../../lib/trpc";
import { colors, radius, spacing } from "../../theme";
import { Card } from "../Card";
import { QueryStatePanel } from "../QueryStatePanel";

type Device = AppRouterOutputs["activitySensorRotation"]["devices"]["devices"][number];
type Pose = NonNullable<
  AppRouterOutputs["activitySensorRotation"]["replay"]["frames"][number]["pose"]
>;
const windowSeconds = 30;
const faceColors = {
  top: chartColors.teal,
  bottom: chartColors.blue,
  front: chartColors.emerald,
  back: chartColors.green,
  left: chartColors.purple,
  right: chartColors.orange,
};
const methodLabels = {
  recorded: "Recorded orientation",
  estimated: "Estimated rotation",
  tilt: "Tilt only",
};

function SensorReplay({
  activityId,
  device,
  duration,
}: {
  activityId: string;
  device: Device;
  duration: number;
}) {
  const initialTime = Math.min(duration, Math.ceil(device.firstOffsetSeconds * 10) / 10);
  const [elapsed, setElapsed] = useState(initialTime);
  const [playing, setPlaying] = useState(false);
  const position = Math.min(elapsed, duration);
  const windowPosition = position === initialTime ? device.firstOffsetSeconds : position;
  const offsetSeconds =
    windowSeconds *
    Math.min(Math.floor(windowPosition / windowSeconds), Math.ceil(duration / windowSeconds) - 1);
  const query = trpc.activitySensorRotation.replay.useQuery(
    { id: activityId, sourceId: device.sourceId, offsetSeconds },
    { meta: { persist: false } },
  );
  const replay =
    query.data?.sourceId === device.sourceId && query.data.startOffsetSeconds === offsetSeconds
      ? query.data
      : undefined;
  const running = playing && position < duration;
  const advancing = running && replay !== undefined;

  useEffect(() => {
    if (!advancing) return;
    const timer = setInterval(() => {
      setElapsed((value) => Math.min(duration, Math.round((value + 0.1) * 1000) / 1000));
    }, 100);
    return () => clearInterval(timer);
  }, [advancing, duration]);

  const pose: Pose | null =
    replay?.frames.filter((frame) => frame.offsetSeconds <= position + 1e-9).at(-1)?.pose ?? null;
  const elapsedLabel = formatDurationSeconds(position, { precision: "second" });
  return (
    <>
      {query.error ? (
        <QueryStatePanel
          variant="error"
          message={query.error.message}
          minHeight={72}
          onRetry={() => void query.refetch()}
        />
      ) : null}
      {replay ? (
        <View style={styles.preview}>
          {pose ? (
            <>
              <Svg accessibilityElementsHidden width={176} height={152} viewBox="0 0 100 100">
                {pose.faces.map(({ face, points }) => (
                  <Polygon
                    key={face}
                    points={points}
                    fill={faceColors[face]}
                    stroke={colors.surface}
                    strokeWidth={0.7}
                  />
                ))}
              </Svg>
              <Text style={styles.label}>{methodLabels[pose.method]}</Text>
              <View style={styles.controls}>
                <Text style={styles.note}>Roll {pose.rollDegrees}°</Text>
                <Text style={styles.note}>Pitch {pose.pitchDegrees}°</Text>
                <Text style={styles.note}>
                  {pose.headingDegrees === null
                    ? "Heading unavailable"
                    : `Heading ${pose.headingDegrees}°`}
                </Text>
              </View>
              {pose.method === "estimated" ? (
                <Text style={styles.note}>Relative to this replay window. Heading may drift.</Text>
              ) : null}
            </>
          ) : (
            <Text style={styles.note}>No orientation at this time</Text>
          )}
        </View>
      ) : !query.error ? (
        <QueryStatePanel variant="loading" minHeight={152} />
      ) : null}
      <Slider
        accessibilityLabel="Rotation timeline"
        accessibilityValue={{ min: 0, max: duration, now: position, text: elapsedLabel }}
        minimumValue={0}
        maximumValue={duration}
        minimumTrackTintColor={colors.accent}
        value={position}
        onSlidingStart={() => setPlaying(false)}
        onValueChange={(value) => {
          setPlaying(false);
          setElapsed(value);
        }}
      />
      <View style={styles.controls}>
        <Pressable
          accessibilityRole="button"
          style={styles.button}
          onPress={() => {
            if (position >= duration) {
              setElapsed(initialTime >= duration ? offsetSeconds : initialTime);
            }
            setPlaying(!running);
          }}
        >
          <Text style={styles.label}>{running ? "Pause rotation" : "Play rotation"}</Text>
        </Pressable>
        <Text style={styles.note}>
          {elapsedLabel} / {formatDurationSeconds(duration, { precision: "second" })}
        </Text>
      </View>
    </>
  );
}

export function ActivitySensorRotation({ activityId }: { activityId: string }) {
  const [sourceId, setSourceId] = useState<string>();
  const query = trpc.activitySensorRotation.devices.useQuery(
    { id: activityId },
    { meta: { persist: false } },
  );
  const inventory = query.data;
  const device =
    inventory?.devices.find((item) => item.sourceId === sourceId) ?? inventory?.devices[0];
  if (!device && !query.isLoading && !query.error) return null;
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
      {inventory && device ? (
        <>
          <View style={styles.controls} accessibilityLabel="Sensor device">
            {inventory.devices.map((item) => (
              <Pressable
                key={item.sourceId}
                accessibilityRole="button"
                accessibilityState={{ selected: device.sourceId === item.sourceId }}
                style={[styles.button, device.sourceId === item.sourceId && styles.selected]}
                onPress={() => setSourceId(item.sourceId)}
              >
                <Text style={styles.label}>{item.label}</Text>
              </Pressable>
            ))}
          </View>
          <SensorReplay
            key={JSON.stringify([activityId, device.sourceId])}
            activityId={activityId}
            device={device}
            duration={inventory.durationSeconds}
          />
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
