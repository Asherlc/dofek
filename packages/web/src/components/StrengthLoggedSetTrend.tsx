import { formatDateMedium } from "@dofek/format/format";
import { formatMeasurementText } from "@dofek/format/units";
import type { LoggedSetComparison } from "dofek-server/types";
import { useState } from "react";
import { dofekAxis, dofekGrid, dofekSeries, dofekTooltip, seriesColor } from "../lib/chartTheme.ts";
import { useUnitConverter } from "../lib/unitContext.ts";
import { ChartContainer } from "./ChartContainer.tsx";
import { DofekChart } from "./DofekChart.tsx";

type LoggedSetPoint =
  LoggedSetComparison["exercises"][number]["comparisons"][number]["history"][number];

export function StrengthLoggedSetTrend({
  history,
  reps,
}: {
  history: readonly LoggedSetPoint[];
  reps: number;
}) {
  const units = useUnitConverter();
  const [selectedDate, setSelectedDate] = useState<string>();
  const title = `Heaviest ${reps}-rep set by date (${units.weightLabel})`;
  const points = history.map((point) => ({
    ...point,
    label: formatDateMedium(point.date, { timeZone: "UTC" }),
  }));
  const selected = points.find((point) => point.date === selectedDate) ?? points.at(-1);
  if (!selected) return null;

  const detail = (point: LoggedSetPoint) =>
    `${formatMeasurementText(units.formatWeight(point.weightKg))} × ${reps === 1 ? "1 rep" : `${reps} reps`}`;
  const option = {
    useUTC: true,
    grid: dofekGrid("single", { top: 16, left: 52, bottom: 28 }),
    tooltip: dofekTooltip({
      trigger: "item",
      formatter: ({ dataIndex }: { dataIndex: number }) => {
        const point = points[dataIndex];
        return point ? `${point.label}<br/>${detail(point)}` : "";
      },
    }),
    xAxis: dofekAxis.time({ show: true, axisLabel: { hideOverlap: true } }),
    yAxis: { ...dofekAxis.value(), scale: true },
    series: [
      dofekSeries.line(
        title,
        points.map((point) => [Date.parse(point.date), units.convertWeight(point.weightKg)]),
        { color: seriesColor(0), smooth: false, symbol: "circle", symbolSize: 7 },
      ),
    ],
  };

  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium">{title}</h3>
      <p role="status" className="rounded-lg bg-surface p-2 text-sm tabular-nums">
        {selected.label} · {detail(selected)}
      </p>
      <ChartContainer loading={false} data={points} height={200}>
        <DofekChart
          option={option}
          height={200}
          timeRangeMode="data"
          onEvents={{
            click: (event) => {
              const point =
                typeof event.dataIndex === "number" ? points[event.dataIndex] : undefined;
              if (point) setSelectedDate(point.date);
            },
          }}
          dataDisclosure={
            <details className="text-sm">
              <summary className="min-h-11 cursor-pointer content-center text-accent">
                View chart data
              </summary>
              <ul>
                {points.map((point) => (
                  <li key={point.date}>
                    <button
                      type="button"
                      aria-pressed={point.date === selected.date}
                      className="min-h-11 text-left aria-pressed:font-semibold"
                      onClick={() => setSelectedDate(point.date)}
                    >
                      {point.label} · {detail(point)}
                    </button>
                  </li>
                ))}
              </ul>
            </details>
          }
        />
      </ChartContainer>
    </div>
  );
}
