import { formatDateMedium, formatDateShort } from "@dofek/format/format";
import { formatMeasurementText, type UnitConverter } from "@dofek/format/units";
import { TRAINING_TERMINOLOGY } from "@dofek/training/terminology";
import type { StrengthExerciseHistoryRow } from "dofek-server/types";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import Svg, { Circle, Line, Polyline, Text as SvgText } from "react-native-svg";
import { colors } from "../theme";
import { AccessibleChart } from "./AccessibleChart";
import { TrainingMethodDetails } from "./TrainingMethodDetails";

type StrengthEstimate = NonNullable<StrengthExerciseHistoryRow["estimatedStrength"]>;
const title = "Estimated single-rep strength";
const loadFormatter = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 1,
  maximumFractionDigits: 3,
});
const padding = { top: 14, right: 14, bottom: 26, left: 48 };
const height = 160;
const dateOptions = { timeZone: "UTC" };

export function StrengthEstimateTrend({
  estimate,
  units,
}: {
  estimate: StrengthEstimate;
  units: UnitConverter;
}) {
  const [width, setWidth] = useState(0);
  const [selectedId, setSelectedId] = useState<string>();
  const points = estimate.history.map((point, index, entries) => {
    const sameDate =
      entries[index - 1]?.date === point.date || entries[index + 1]?.date === point.date;
    const date = formatDateMedium(point.date, dateOptions);
    return {
      ...point,
      label: sameDate ? `${date} · Workout ${index + 1}` : date,
      timestamp: Date.parse(point.date),
      weight: units.convertWeight(point.estimatedMax),
    };
  });
  const first = points[0];
  const latest = points.at(-1);
  if (!first || !latest) return null;
  const selected = points.find((point) => point.sourceSetId === selectedId) ?? latest;

  const weight = (value: number) => formatMeasurementText(units.formatWeight(value));
  const detail = (point: StrengthEstimate["history"][number]) => {
    const load =
      point.recordedWeight?.unit === units.weightLabel
        ? point.recordedWeight.value
        : units.convertWeight(point.actualWeight);
    return `${weight(point.estimatedMax)} estimated · ${loadFormatter.format(load)} ${units.weightLabel} × ${point.actualReps} reps`;
  };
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
        {title} ({units.weightLabel})
      </Text>
      <Text accessibilityLiveRegion="polite" style={styles.selection}>
        {selected.label} · {detail(selected)}
      </Text>
      <AccessibleChart
        title={title}
        summary="Estimated weight by workout date."
        rows={points.map((point) => ({
          key: point.sourceSetId,
          label: point.label,
          value: detail(point),
          onPress: () => setSelectedId(point.sourceSetId),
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
                  key={point.sourceSetId}
                  cx={horizontal(point.timestamp)}
                  cy={vertical(point.weight)}
                  r={point.sourceSetId === selected.sourceSetId ? 6 : 4}
                  fill={colors.accent}
                  onPress={() => setSelectedId(point.sourceSetId)}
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
      <TrainingMethodDetails
        title={title}
        technicalName={TRAINING_TERMINOLOGY.estimatedOneRepMax.technicalName}
        lines={[TRAINING_TERMINOLOGY.estimatedOneRepMax.details]}
        sourceActionId="estimated-strength-method"
      />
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
