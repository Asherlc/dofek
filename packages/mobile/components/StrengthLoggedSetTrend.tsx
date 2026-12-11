import { formatDateMedium, formatDateShort } from "@dofek/format/format";
import { formatMeasurementText, type UnitConverter } from "@dofek/format/units";
import type { LoggedSetComparison } from "dofek-server/types";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import Svg, { Circle, Line, Polyline, Text as SvgText } from "react-native-svg";
import { colors } from "../theme";
import { AccessibleChart } from "./AccessibleChart";

type LoggedSetPoint =
  LoggedSetComparison["exercises"][number]["comparisons"][number]["history"][number];
const padding = { top: 14, right: 14, bottom: 26, left: 48 };
const height = 160;
const dateOptions = { timeZone: "UTC" };

export function StrengthLoggedSetTrend({
  history,
  reps,
  units,
}: {
  history: readonly LoggedSetPoint[];
  reps: number;
  units: UnitConverter;
}) {
  const [width, setWidth] = useState(0);
  const [selectedDate, setSelectedDate] = useState<string>();
  const title = `Heaviest ${reps}-rep set by date (${units.weightLabel})`;
  const points = history.map((point) => ({
    ...point,
    label: formatDateMedium(point.date, dateOptions),
    timestamp: Date.parse(point.date),
    weight: units.convertWeight(point.weightKg),
  }));
  const first = points[0];
  const latest = points.at(-1);
  if (!first || !latest) return null;
  const selected = points.find((point) => point.date === selectedDate) ?? latest;

  const detail = (point: LoggedSetPoint) =>
    `${formatMeasurementText(units.formatWeight(point.weightKg))} × ${reps === 1 ? "1 rep" : `${reps} reps`}`;
  const plottedWeights = points.map((point) => point.weight);
  const minimum = Math.min(...plottedWeights);
  const maximum = Math.max(...plottedWeights);
  const weightPadding = (maximum - minimum || 5) * 0.1;
  const lowerBound = minimum - weightPadding;
  const upperBound = maximum + weightPadding;
  const plotWidth = Math.max(0, width - padding.left - padding.right);
  const plotHeight = height - padding.top - padding.bottom;
  const dateSpan = latest.timestamp - first.timestamp;
  const horizontal = (timestamp: number) =>
    padding.left + (dateSpan ? (timestamp - first.timestamp) / dateSpan : 0.5) * plotWidth;
  const vertical = (value: number) =>
    padding.top + ((upperBound - value) / (upperBound - lowerBound)) * plotHeight;
  const line = points.map((point) => `${horizontal(point.timestamp)},${vertical(point.weight)}`);

  return (
    <View style={styles.container}>
      <Text accessibilityRole="header" style={styles.title}>
        {title}
      </Text>
      <Text accessibilityLiveRegion="polite" style={styles.selection}>
        {selected.label} · {detail(selected)}
      </Text>
      <AccessibleChart
        title={title}
        summary="Heaviest logged set by date."
        rows={points.map((point) => ({
          key: point.date,
          label: point.label,
          value: detail(point),
          onPress: () => setSelectedDate(point.date),
        }))}
      >
        <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)} style={styles.plot}>
          {plotWidth > 0 ? (
            <Svg width={width} height={height}>
              {[upperBound, (upperBound + lowerBound) / 2, lowerBound].map((tick) => (
                <SvgText
                  key={tick}
                  x={padding.left - 8}
                  y={vertical(tick) + 4}
                  textAnchor="end"
                  fontSize={11}
                  fill={colors.textSecondary}
                >
                  {tick.toFixed(1)}
                </SvgText>
              ))}
              <Line
                x1={padding.left}
                x2={width - padding.right}
                y1={height - padding.bottom}
                y2={height - padding.bottom}
                stroke={colors.border}
              />
              <Polyline
                points={line.join(" ")}
                fill="none"
                stroke={colors.accent}
                strokeWidth={2}
              />
              {points.map((point) => (
                <Circle
                  key={point.date}
                  cx={horizontal(point.timestamp)}
                  cy={vertical(point.weight)}
                  r={point.date === selected.date ? 6 : 4}
                  fill={colors.accent}
                  onPress={() => setSelectedDate(point.date)}
                />
              ))}
              {[...new Set([first.date, latest.date])].map((date) => (
                <SvgText
                  key={date}
                  x={horizontal(Date.parse(date))}
                  y={height - 4}
                  textAnchor={dateSpan ? (date === first.date ? "start" : "end") : "middle"}
                  fontSize={11}
                  fill={colors.textSecondary}
                >
                  {formatDateShort(date, dateOptions)}
                </SvgText>
              ))}
            </Svg>
          ) : null}
        </View>
      </AccessibleChart>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: 8 },
  title: { color: colors.text, fontWeight: "600" },
  selection: {
    color: colors.text,
    backgroundColor: colors.surfaceSecondary,
    padding: 8,
    borderRadius: 8,
  },
  plot: { height },
});
