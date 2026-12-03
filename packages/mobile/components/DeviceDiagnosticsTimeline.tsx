import { fontSize, fontWeight } from "@dofek/scoring/tokens";
import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import Svg, { Rect } from "react-native-svg";
import type {
  DeviceDiagnosticsCoverage,
  DeviceDiagnosticsInterval,
} from "../../server/src/contracts/device-diagnostics.ts";
import { colors, radius, spacing } from "../theme";
import { getQueryErrorMessage, QueryStatePanel } from "./QueryStatePanel";

const statuses = {
  recorded: { label: "Samples recorded", fill: colors.accent, border: colors.accent },
  noSamples: {
    label: "No samples in Dofek",
    fill: colors.surfaceSecondary,
    border: colors.surfaceSecondary,
  },
  unavailable: {
    label: "Coverage unavailable",
    fill: colors.warningSubtle,
    border: colors.warning,
  },
  future: { label: "Future time", fill: colors.surface, border: colors.textTertiary },
} satisfies Record<
  DeviceDiagnosticsInterval["status"],
  { label: string; fill: string; border: string }
>;

type CoverageTrack = DeviceDiagnosticsCoverage["tracks"][number];

function groupTracks(tracks: CoverageTrack[]) {
  const labels = new Map(
    tracks
      .map((track) => [track.deviceKey, track.deviceLabel] as const)
      .filter(([, label]) => label !== null),
  );
  const groups = new Map<string, { label: string; tracks: CoverageTrack[] }>();
  for (const track of tracks) {
    const deviceLabel = labels.get(track.deviceKey);
    const key = deviceLabel ? `device:${track.deviceKey}` : `provider:${track.providerId}`;
    const group = groups.get(key) ?? { label: deviceLabel ?? track.providerLabel, tracks: [] };
    group.tracks.push(track);
    groups.set(key, group);
  }
  return [...groups.entries()];
}

function getAxis(data: DeviceDiagnosticsCoverage) {
  const start = Date.parse(data.dayStart);
  const end = Date.parse(data.dayEnd);
  const position = (time: number) => ((time - start) / (end - start)) * 100;
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone: data.timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const ticks = [{ label: clock.format(start), position: 0 }];
  for (let time = start + 30 * 60_000; time < end; time += 30 * 60_000) {
    const label = clock.format(time);
    if (label === "06:00" || label === "12:00" || label === "18:00") {
      ticks.push({ label, position: position(time) });
    }
  }
  ticks.push({ label: "24:00", position: 100 });
  return { ticks, position, dayEnd: end };
}

function CoverageTracks({ data }: { data: DeviceDiagnosticsCoverage }) {
  const [selection, setSelection] = useState<{ track: string; start: string }>();
  const [expandedTrack, setExpandedTrack] = useState<string>();
  const { ticks, position, dayEnd } = getAxis(data);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: data.timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  });
  const processedTime = new Intl.DateTimeFormat("en-US", {
    timeZone: data.timeZone,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  });
  const intervalTime = (interval: DeviceDiagnosticsInterval) => {
    const end = Date.parse(interval.end);
    const endTime = time.format(end);
    const endLabel = end === dayEnd ? endTime.replace(/^00:00/, "24:00") : endTime;
    return `${time.format(new Date(interval.start))} to ${endLabel}`;
  };

  return (
    <>
      <View style={styles.legend} accessibilityLabel="Coverage status legend">
        {Object.entries(statuses).map(([status, { label, fill, border }]) => (
          <View key={status} style={styles.legendItem}>
            <View
              style={[
                styles.swatch,
                { backgroundColor: fill, borderColor: border },
                status === "future" && styles.futureSwatch,
              ]}
            />
            <Text style={styles.secondaryText}>{label}</Text>
          </View>
        ))}
      </View>
      <View style={styles.axis} accessibilityLabel="Local time axis">
        {ticks.map((tick) => (
          <Text
            key={tick.label}
            style={[
              styles.tick,
              tick.position === 100
                ? { right: 0 }
                : {
                    left: `${tick.position}%`,
                    marginLeft: tick.position === 0 ? 0 : -18,
                  },
            ]}
          >
            {tick.label}
          </Text>
        ))}
      </View>
      {groupTracks(data.tracks).map(([key, group]) => (
        <View key={key} style={styles.group}>
          <Text accessibilityRole="header" style={styles.groupName}>
            {group.label}
          </Text>
          {group.tracks.map((track) => {
            const signal = track.signal === "heartRate" ? "Heart rate" : "Motion";
            const name = `${signal} · ${track.providerLabel}`;
            const selected =
              selection?.track === track.key
                ? track.intervals.find((interval) => interval.start === selection.start)
                : undefined;
            const expanded = expandedTrack === track.key;
            const choose = (start: string) => setSelection({ track: track.key, start });
            const processed = [selected?.processedFrom, selected?.processedThrough].flatMap(
              (value) => (value ? [value] : []),
            );
            return (
              <View key={track.key} style={styles.track}>
                <Text style={styles.trackName}>{name}</Text>
                <View style={styles.bar}>
                  <Svg
                    width="100%"
                    height={36}
                    viewBox="0 0 100 36"
                    preserveAspectRatio="none"
                    accessible={false}
                  >
                    {track.intervals.map((interval) => {
                      const left = position(Date.parse(interval.start));
                      const width = position(Date.parse(interval.end)) - left;
                      const status = statuses[interval.status];
                      return (
                        <Rect
                          key={interval.start}
                          x={left}
                          y={0.5}
                          width={width}
                          height={35}
                          fill={status.fill}
                          stroke={selected === interval ? colors.text : status.border}
                          strokeWidth={selected === interval ? 1 : 0.3}
                          strokeDasharray={interval.status === "future" ? [1, 1] : undefined}
                          onPress={() => choose(interval.start)}
                        />
                      );
                    })}
                  </Svg>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Inspect ${name} intervals`}
                  accessibilityState={{ expanded }}
                  style={styles.inspectButton}
                  onPress={() => setExpandedTrack(expanded ? undefined : track.key)}
                >
                  <Text style={styles.actionText}>
                    {expanded ? "Hide intervals" : "Inspect intervals"}
                  </Text>
                </Pressable>
                {expanded && (
                  <ScrollView
                    nestedScrollEnabled
                    style={styles.intervalList}
                    keyboardShouldPersistTaps="handled"
                  >
                    {track.intervals.map((interval) => (
                      <Pressable
                        key={interval.start}
                        accessibilityRole="button"
                        accessibilityLabel={`${statuses[interval.status].label}, ${intervalTime(interval)}`}
                        accessibilityState={{ selected: selected === interval }}
                        onPress={() => choose(interval.start)}
                        style={styles.intervalButton}
                      >
                        <Text style={styles.trackName}>{intervalTime(interval)}</Text>
                        <Text style={styles.secondaryText}>{statuses[interval.status].label}</Text>
                      </Pressable>
                    ))}
                  </ScrollView>
                )}
                {selected && (
                  <View accessibilityLiveRegion="polite" style={styles.details}>
                    <Text style={styles.trackName}>{statuses[selected.status].label}</Text>
                    <Text style={styles.secondaryText}>
                      {name} · {intervalTime(selected)}
                    </Text>
                    {processed.length > 0 && (
                      <>
                        <Text style={styles.trackName}>Processed by Dofek</Text>
                        <Text style={styles.secondaryText}>
                          {[...new Set(processed)]
                            .map((value) => processedTime.format(new Date(value)))
                            .join(" to ")}
                        </Text>
                      </>
                    )}
                  </View>
                )}
              </View>
            );
          })}
        </View>
      ))}
    </>
  );
}

export function DeviceDiagnosticsTimeline({
  date,
  data,
  error,
  loading,
  refreshing,
  onRetry,
}: {
  date: string;
  data?: DeviceDiagnosticsCoverage;
  error?: unknown;
  loading?: boolean;
  refreshing?: boolean;
  onRetry?: () => void;
}) {
  return (
    <View style={styles.card} accessibilityLabel="Daily device coverage">
      {data && (
        <>
          <Text accessibilityRole="header" style={styles.title}>
            {data.date} · {data.timeZone}
          </Text>
          {refreshing && (
            <Text accessibilityLiveRegion="polite" style={styles.secondaryText}>
              {data.date === date ? "Refreshing coverage…" : `Loading ${date}…`}
            </Text>
          )}
        </>
      )}
      {data?.historyPending && (
        <Text accessibilityLiveRegion="polite" style={styles.secondaryText}>
          Earlier source history is still updating.
        </Text>
      )}
      {error ? (
        <QueryStatePanel
          variant="error"
          message={getQueryErrorMessage(error)}
          title={
            data && data.date !== date ? `Could not load ${date}` : "Could not load device coverage"
          }
          minHeight={96}
          onRetry={onRetry}
          retrying={refreshing}
        />
      ) : null}
      {data && data.tracks.length > 0 && <CoverageTracks key={data.date} data={data} />}
      {data && data.tracks.length === 0 && !data.historyPending && (
        <QueryStatePanel
          variant="empty"
          message="No sources have recorded heart rate or motion for this date or earlier."
          minHeight={96}
        />
      )}
      {!data && loading && !error && (
        <QueryStatePanel variant="loading" message="Loading device coverage" />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: spacing.md,
    gap: spacing.md,
  },
  title: { color: colors.text, fontSize: fontSize.base, fontWeight: fontWeight.semibold },
  legend: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  legendItem: { flexDirection: "row", alignItems: "center", gap: spacing.xs },
  swatch: { width: 12, height: 12, borderRadius: 2, borderWidth: StyleSheet.hairlineWidth },
  futureSwatch: { borderStyle: "dashed" },
  axis: {
    height: 20,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tick: {
    position: "absolute",
    color: colors.textSecondary,
    fontSize: fontSize.xs,
    fontVariant: ["tabular-nums"],
  },
  group: { gap: spacing.sm },
  groupName: { color: colors.text, fontSize: fontSize.base, fontWeight: fontWeight.bold },
  track: { gap: spacing.xs },
  trackName: { color: colors.text, fontSize: fontSize.sm, fontWeight: fontWeight.semibold },
  bar: { borderRadius: radius.sm, overflow: "hidden", backgroundColor: colors.surfaceSecondary },
  secondaryText: { color: colors.textSecondary, fontSize: fontSize.xs },
  inspectButton: { alignSelf: "flex-start", justifyContent: "center", minHeight: 44 },
  actionText: { color: colors.accent, fontSize: fontSize.sm, fontWeight: fontWeight.semibold },
  intervalList: { maxHeight: 240 },
  intervalButton: {
    padding: spacing.sm,
    minHeight: 44,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  details: {
    backgroundColor: colors.surfaceSecondary,
    padding: spacing.sm,
    borderRadius: radius.md,
    gap: spacing.xs,
  },
});
