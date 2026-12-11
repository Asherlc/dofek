import { formatDateMedium } from "@dofek/format/format";
import { formatMeasurementText } from "@dofek/format/units";
import { TRAINING_TERMINOLOGY } from "@dofek/training/terminology";
import type { StrengthExerciseHistoryRow } from "dofek-server/types";
import { useState } from "react";
import { dofekAxis, dofekGrid, dofekSeries, dofekTooltip, seriesColor } from "../lib/chartTheme.ts";
import { useUnitConverter } from "../lib/unitContext.ts";
import { ChartContainer } from "./ChartContainer.tsx";
import { DofekChart } from "./DofekChart.tsx";
import { MethodExplanation } from "./MethodExplanation.tsx";

type StrengthEstimate = NonNullable<StrengthExerciseHistoryRow["estimatedStrength"]>;
const title = "Estimated single-rep strength";
const loadFormatter = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 1,
  maximumFractionDigits: 3,
});

export function StrengthEstimateTrend({ estimate }: { estimate: StrengthEstimate }) {
  const units = useUnitConverter();
  const [selectedId, setSelectedId] = useState<string>();
  const history = estimate.history.map((point, index, entries) => {
    const sameDate =
      entries[index - 1]?.date === point.date || entries[index + 1]?.date === point.date;
    const date = formatDateMedium(point.date, { timeZone: "UTC" });
    return { ...point, label: sameDate ? `${date} · Workout ${index + 1}` : date };
  });
  const selected = history.find((point) => point.sourceSetId === selectedId) ?? history.at(-1);
  if (!selected) return null;

  const weight = (value: number) => formatMeasurementText(units.formatWeight(value));
  const detail = (point: StrengthEstimate["history"][number]) => {
    const load =
      point.recordedWeight?.unit === units.weightLabel
        ? point.recordedWeight.value
        : units.convertWeight(point.actualWeight);
    return `${weight(point.estimatedMax)} estimated · ${loadFormatter.format(load)} ${units.weightLabel} × ${point.actualReps} reps`;
  };
  const option = {
    useUTC: true,
    grid: dofekGrid("single", { top: 16, left: 52, bottom: 28 }),
    tooltip: dofekTooltip({
      trigger: "item",
      formatter: ({ dataIndex }: { dataIndex: number }) => {
        const point = history[dataIndex];
        return point ? `${point.label}<br/>${detail(point)}` : "";
      },
    }),
    xAxis: dofekAxis.time({ axisLabel: { hideOverlap: true } }),
    yAxis: { ...dofekAxis.value(), scale: true },
    series: [
      dofekSeries.line(
        title,
        history.map((point) => [point.date, units.convertWeight(point.estimatedMax)]),
        { color: seriesColor(0), smooth: false, symbol: "circle", symbolSize: 7 },
      ),
    ],
  };

  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium">
        {title} ({units.weightLabel})
      </h3>
      <p role="status" className="rounded-lg bg-surface p-2 text-sm tabular-nums">
        {selected.label} · {detail(selected)}
      </p>
      <ChartContainer loading={false} data={history} height={200}>
        <DofekChart
          option={option}
          height={200}
          timeRangeMode="data"
          onEvents={{
            click: (event) => {
              const point =
                typeof event.dataIndex === "number" ? history[event.dataIndex] : undefined;
              if (point) setSelectedId(point.sourceSetId);
            },
          }}
          dataDisclosure={
            <details className="text-sm">
              <summary className="min-h-11 cursor-pointer content-center text-accent">
                View chart data
              </summary>
              <ul>
                {history.map((point) => (
                  <li key={point.sourceSetId}>
                    <button
                      type="button"
                      aria-pressed={point.sourceSetId === selected.sourceSetId}
                      className="min-h-11 text-left aria-pressed:font-semibold"
                      onClick={() => setSelectedId(point.sourceSetId)}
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
      <MethodExplanation
        className="mt-2"
        technicalName={TRAINING_TERMINOLOGY.estimatedOneRepMax.technicalName}
        lines={[TRAINING_TERMINOLOGY.estimatedOneRepMax.details]}
      />
    </div>
  );
}
