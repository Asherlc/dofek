import { formatDateMedium, formatDateShort } from "@dofek/format/format";
import { formatMeasurementText, type UnitConverter } from "@dofek/format/units";
import type { LoggedSetExercise } from "dofek-server/types";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import Svg, { Circle, Line, Polygon, Polyline, Text as SvgText } from "react-native-svg";
import { chartColors, colors } from "../theme";
import { AccessibleChart } from "./AccessibleChart";

interface LoggedSetHistorySeries {
  reps: number;
  points: readonly { date: string; weightKg: number }[];
}
interface PlotPoint {
  key: string;
  date: string;
  value: number;
}
const padding = { top: 14, right: 14, bottom: 26, left: 48 };
const height = 180;
const dateOptions = { timeZone: "UTC" };
const palette = [
  chartColors.teal,
  chartColors.purple,
  chartColors.blue,
  chartColors.green,
  chartColors.orange,
  chartColors.emerald,
  chartColors.pink,
  chartColors.amber,
];
const repLabel = (reps: number) => (reps === 1 ? "1 rep" : `${reps} reps`);

export function StrengthLoggedSetTrend({
  view,
  estimateTrend,
  histories,
  units,
}: {
  view: "estimate" | "loads";
  estimateTrend?: LoggedSetExercise["estimateTrend"];
  histories: readonly LoggedSetHistorySeries[];
  units: UnitConverter;
}) {
  const [width, setWidth] = useState(0);
  const [selectedKey, setSelectedKey] = useState<string>();
  const estimates = view === "estimate" ? estimateTrend : undefined;
  const latest = estimates?.points.at(-1);
  const weight = (kg: number) => formatMeasurementText(units.formatWeight(kg));
  const logged = (kg: number, reps: number) => `${weight(kg)} × ${repLabel(reps)}`;
  const series: { label: string; points: PlotPoint[]; color: string; repeated: boolean }[] = [];
  const rows: { key: string; date: string; value: string }[] = [];
  const line = (label: string, points: PlotPoint[]) => {
    if (!points.length) return;
    series.push({
      label,
      points,
      color: palette[series.length % palette.length] ?? chartColors.teal,
      repeated: series.length >= palette.length,
    });
  };

  if (view === "estimate") {
    if (!estimates || !latest) return null;
    const sessions: PlotPoint[] = [];
    const averages: PlotPoint[] = [];
    for (const point of estimates.points) {
      const key = point.activityId;
      const date = point.date;
      sessions.push({ key, date, value: units.convertWeight(point.estimateKg) });
      if (point.averageKg !== null)
        averages.push({ key, date, value: units.convertWeight(point.averageKg) });
      rows.push({
        key,
        date,
        value: `${weight(point.estimateKg)} estimated 1RM · Logged ${logged(point.weightKg, point.reps)}`,
      });
    }
    line("Session estimate", sessions);
    line("3-session average", averages);
  } else {
    const byDate = new Map<string, string[]>();
    for (const history of histories) {
      line(
        repLabel(history.reps),
        history.points.map(({ date, weightKg }) => {
          const day = byDate.get(date) ?? [];
          day.push(logged(weightKg, history.reps));
          byDate.set(date, day);
          return { key: date, date, value: units.convertWeight(weightKg) };
        }),
      );
    }
    for (const date of [...byDate.keys()].sort()) {
      rows.push({ key: date, date, value: byDate.get(date)?.join(" · ") ?? "" });
    }
  }

  const first = rows[0];
  const last = rows.at(-1);
  if (!first || !last) return null;
  const selected = rows.find((row) => row.key === selectedKey);
  const select = (key: string) =>
    setSelectedKey((current) => (estimates && current === key ? undefined : key));
  const detail = (row: (typeof rows)[number]) =>
    `${formatDateMedium(row.date, dateOptions)} · ${row.value}`;
  const values = series.flatMap((item) => item.points.map((point) => point.value));
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const margin = (maximum - minimum || 5) * 0.1;
  const lowerBound = minimum - margin;
  const upperBound = maximum + margin;
  const plotWidth = Math.max(0, width - padding.left - padding.right);
  const start = Date.parse(first.date);
  const span = Date.parse(last.date) - start;
  const horizontal = (date: string) =>
    padding.left + (span ? (Date.parse(date) - start) / span : 0.5) * plotWidth;
  const vertical = (value: number) =>
    padding.top +
    ((upperBound - value) / (upperBound - lowerBound)) * (height - padding.top - padding.bottom);
  const title = `${estimates ? "Estimated one-rep maximum (1RM)" : "Heaviest logged set by rep count"} (${units.weightLabel})`;
  return (
    <View style={styles.container}>
      <Text accessibilityRole="header" style={styles.title}>
        {title}
      </Text>
      {estimates && latest ? (
        <>
          <Text style={styles.meta}>
            Predicted weight for one repetition from logged weight and reps.
          </Text>
          <View style={[styles.container, width >= 520 && styles.wide]}>
            {[
              [
                "Recent average (last 3 sessions)",
                latest.averageKg === null ? "—" : weight(latest.averageKg),
              ],
              ["Highest estimate (selected period)", weight(estimates.highestKg)],
              [
                `Latest estimate (${formatDateMedium(latest.date, dateOptions)})`,
                weight(latest.estimateKg),
              ],
            ].map(([label, value]) => (
              <View key={label} style={[styles.stat, width >= 520 && styles.column]}>
                <Text style={[styles.meta, styles.center]}>{label}</Text>
                <Text style={styles.statValue}>{value}</Text>
              </View>
            ))}
          </View>
        </>
      ) : null}
      <View style={styles.legend}>
        {series.map((item) => (
          <View key={item.label} style={styles.legendItem}>
            <View
              style={[item.repeated ? styles.diamond : styles.dot, { backgroundColor: item.color }]}
            />
            <Text style={styles.meta}>{item.label}</Text>
          </View>
        ))}
      </View>
      <AccessibleChart
        title={title}
        summary={series.map((item) => item.label).join(", ")}
        rows={rows.map((row) => ({
          key: row.key,
          label: formatDateMedium(row.date, dateOptions),
          value: row.value,
          onPress: () => select(row.key),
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
              {series.map((item) =>
                item.points.length > 1 ? (
                  <Polyline
                    key={item.label}
                    points={item.points
                      .map((point) => `${horizontal(point.date)},${vertical(point.value)}`)
                      .join(" ")}
                    fill="none"
                    stroke={item.color}
                    strokeWidth={2}
                    strokeDasharray={item.repeated ? "6 4" : undefined}
                  />
                ) : null,
              )}
              {series.map((item) =>
                item.points.map((point) => {
                  const centerX = horizontal(point.date);
                  const centerY = vertical(point.value);
                  const radius = selected?.key === point.key ? 6 : 4;
                  const key = `${item.label}-${point.key}`;
                  const onPress = () => select(point.key);
                  return item.repeated ? (
                    <Polygon
                      key={key}
                      points={`${centerX},${centerY - radius} ${centerX + radius},${centerY} ${centerX},${centerY + radius} ${centerX - radius},${centerY}`}
                      fill={item.color}
                      stroke="transparent"
                      strokeWidth={12}
                      onPress={onPress}
                    />
                  ) : (
                    <Circle
                      key={key}
                      cx={centerX}
                      cy={centerY}
                      r={radius}
                      fill={item.color}
                      stroke="transparent"
                      strokeWidth={16}
                      onPress={onPress}
                    />
                  );
                }),
              )}
              {[...new Set([first.date, last.date])].map((date) => (
                <SvgText
                  key={date}
                  x={horizontal(date)}
                  y={height - 4}
                  textAnchor={span ? (date === first.date ? "start" : "end") : "middle"}
                  fontSize={11}
                  fill={colors.textSecondary}
                >
                  {formatDateShort(date, dateOptions)}
                </SvgText>
              ))}
            </Svg>
          ) : null}
          {estimates && selected ? (
            <View pointerEvents="none" style={styles.tooltip}>
              <Text style={styles.tooltipText}>{detail(selected)}</Text>
            </View>
          ) : null}
        </View>
      </AccessibleChart>
      {estimates ? (
        <Text style={styles.meta}>
          Estimates assume similar effort across sets. They are less reliable at high rep counts.
        </Text>
      ) : (
        <Text accessibilityLiveRegion="polite" style={styles.selection}>
          {detail(selected ?? last)}
        </Text>
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  container: { gap: 8 },
  title: { color: colors.text, fontWeight: "600" },
  meta: { color: colors.textSecondary, fontSize: 12 },
  wide: { flexDirection: "row" },
  center: { textAlign: "center" },
  column: { flex: 1 },
  stat: { alignItems: "center", gap: 2 },
  statValue: { color: colors.text, fontSize: 22, fontWeight: "600" },
  legend: { flexDirection: "row", flexWrap: "wrap", gap: 12 },
  legendItem: { alignItems: "center", flexDirection: "row", gap: 6 },
  dot: { borderRadius: 4, height: 8, width: 8 },
  diamond: { height: 8, width: 8, transform: [{ rotate: "45deg" }] },
  selection: {
    color: colors.text,
    backgroundColor: colors.surfaceSecondary,
    padding: 8,
    borderRadius: 8,
  },
  plot: { height },
  tooltip: {
    position: "absolute",
    top: 0,
    alignSelf: "center",
    maxWidth: "100%",
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  tooltipText: { color: colors.text, fontSize: 12 },
});
