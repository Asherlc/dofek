import { formatDateMedium } from "@dofek/format/format";
import { formatMeasurementText } from "@dofek/format/units";
import type { LoggedSetExercise } from "dofek-server/types";
import { useEffect, useState } from "react";
import { dofekAxis, dofekGrid, dofekSeries, seriesColor } from "../lib/chartTheme.ts";
import { useUnitConverter } from "../lib/unitContext.ts";
import { ChartContainer } from "./ChartContainer.tsx";
import { DofekChart } from "./DofekChart.tsx";

interface LoggedSetHistorySeries {
  reps: number;
  points: readonly { date: string; weightKg: number }[];
}
const dateLabel = (date: string) => formatDateMedium(date, { timeZone: "UTC" });
const repLabel = (reps: number) => (reps === 1 ? "1 rep" : `${reps} reps`);

export function StrengthLoggedSetTrend({
  view,
  estimateTrend,
  histories,
}: {
  view: "estimate" | "loads";
  estimateTrend?: LoggedSetExercise["estimateTrend"];
  histories: readonly LoggedSetHistorySeries[];
}) {
  const units = useUnitConverter();
  const [selectedKey, setSelectedKey] = useState<string>();
  const [tooltipVisible, setTooltipVisible] = useState(false);
  const weight = (kg: number) => formatMeasurementText(units.formatWeight(kg));
  const logged = (kg: number, reps: number) => `${weight(kg)} × ${repLabel(reps)}`;
  const estimates = view === "estimate" ? estimateTrend : undefined;
  const latest = estimates?.points.at(-1);

  useEffect(() => {
    if (!tooltipVisible) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape") setTooltipVisible(false);
    };
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [tooltipVisible]);

  const series: ReturnType<typeof dofekSeries.line>[] = [];
  const rows: { key: string; detail: string }[] = [];
  const line = (label: string, data: [number, number | null][]) => {
    const color = seriesColor(series.length);
    const repeated = series.some((item) => item.itemStyle.color === color);
    series.push(
      dofekSeries.line(label, data, {
        color,
        smooth: false,
        symbol: repeated ? "diamond" : "circle",
        lineStyle: { type: repeated ? "dashed" : "solid" },
        symbolSize: 7,
      }),
    );
  };
  if (view === "estimate") {
    if (!estimates || !latest) return null;
    for (const point of estimates.points) {
      rows.push({
        key: point.activityId,
        detail: `${dateLabel(point.date)} · ${weight(point.estimateKg)} estimated 1RM · Logged ${logged(point.weightKg, point.reps)}`,
      });
    }
    line(
      "Session estimate",
      estimates.points.map((point) => [
        Date.parse(point.date),
        units.convertWeight(point.estimateKg),
      ]),
    );
    if (latest.averageKg !== null) {
      line(
        "3-session average",
        estimates.points.map((point) => [
          Date.parse(point.date),
          point.averageKg === null ? null : units.convertWeight(point.averageKg),
        ]),
      );
    }
  } else {
    const loads = new Map<string, string[]>();
    for (const history of histories) {
      line(
        repLabel(history.reps),
        history.points.map((point) => {
          const day = loads.get(point.date) ?? [];
          day.push(logged(point.weightKg, history.reps));
          loads.set(point.date, day);
          return [Date.parse(point.date), units.convertWeight(point.weightKg)];
        }),
      );
    }
    for (const date of [...loads.keys()].sort()) {
      rows.push({ key: date, detail: `${dateLabel(date)} · ${loads.get(date)?.join(" · ")}` });
    }
  }
  const found = rows.findIndex((row) => row.key === selectedKey);
  const index = found < 0 ? rows.length - 1 : found;
  const selected = rows[index];
  if (!selected) return null;
  const select = (key: string) => {
    setSelectedKey(key);
    setTooltipVisible(view === "estimate");
  };
  const selectPoint = ({ dataIndex, seriesIndex }: Record<string, unknown>) => {
    if (typeof dataIndex !== "number") return;
    const key = estimates
      ? estimates.points[dataIndex]?.activityId
      : typeof seriesIndex === "number"
        ? histories[seriesIndex]?.points[dataIndex]?.date
        : undefined;
    if (key) select(key);
  };
  const title = estimates ? "Estimated 1RM" : "Load by rep count";
  const option = {
    useUTC: true,
    grid: dofekGrid("single", { top: 24, left: 52, bottom: 28, right: 26 }),
    xAxis: {
      ...dofekAxis.time({ show: true, axisLabel: { hideOverlap: true, formatter: "{MMM} {d}" } }),
      minInterval: 86400000,
    },
    yAxis: { ...dofekAxis.value({ name: units.weightLabel }), scale: true },
    series,
  };

  return (
    <div className="space-y-3">
      {estimates && latest ? (
        <>
          <div>
            <h3 className="text-base font-medium">Estimated one-rep maximum (1RM)</h3>
            <p className="text-sm text-muted">
              Predicted weight for one repetition from logged weight and reps.
            </p>
          </div>
          <dl className="grid gap-2 text-center min-[560px]:grid-cols-3">
            {[
              [
                "Recent average (last 3 sessions)",
                latest.averageKg === null ? "—" : weight(latest.averageKg),
              ],
              ["Highest estimate (selected period)", weight(estimates.highestKg)],
              [`Latest estimate (${dateLabel(latest.date)})`, weight(latest.estimateKg)],
            ].map(([label, value]) => (
              <div key={label}>
                <dt className="text-xs text-muted">{label}</dt>
                <dd className="text-2xl font-bold tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        </>
      ) : (
        <h3 className="text-base font-medium">Heaviest logged set by rep count</h3>
      )}
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
        {series.map((item) => (
          <span key={item.name} className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className={`inline-block h-2 w-2 ${item.symbol === "circle" ? "rounded-full" : "rotate-45"}`}
              style={{ backgroundColor: item.itemStyle.color }}
            />
            {item.name}
          </span>
        ))}
      </div>
      <div
        tabIndex={0}
        role="slider"
        aria-label={`${title} chart in ${units.weightLabel}. Use the left and right arrow keys to inspect sessions.`}
        aria-valuemin={1}
        aria-valuemax={rows.length}
        aria-valuenow={index + 1}
        aria-valuetext={selected.detail}
        className="relative focus-visible:outline-2 focus-visible:outline-accent"
        onFocus={() => setTooltipVisible(view === "estimate")}
        onBlur={() => setTooltipVisible(false)}
        onMouseLeave={() => setTooltipVisible(false)}
        onKeyDown={(event) => {
          const steps: Record<string, number> = {
            ArrowLeft: index - 1,
            ArrowDown: index - 1,
            ArrowRight: index + 1,
            ArrowUp: index + 1,
            Home: 0,
            End: rows.length - 1,
          };
          const next = steps[event.key];
          if (next === undefined) return;
          event.preventDefault();
          const row = rows[Math.max(0, Math.min(next, rows.length - 1))];
          if (row) select(row.key);
        }}
      >
        <ChartContainer loading={false} data={rows} height={220}>
          <DofekChart
            option={option}
            height={220}
            timeRangeMode="data"
            onEvents={{ mouseover: selectPoint, click: selectPoint }}
            dataDisclosure={false}
          />
        </ChartContainer>
        {estimates && tooltipVisible ? (
          <div
            role="tooltip"
            className="pointer-events-none absolute left-1/2 top-0 z-10 w-max max-w-full -translate-x-1/2 rounded-lg border border-border bg-surface px-2 py-1 text-xs shadow-lg"
          >
            {selected.detail}
          </div>
        ) : null}
      </div>
      {estimates ? (
        <p className="text-xs text-muted">
          Estimates assume similar effort across sets. They are less reliable at high rep counts.
        </p>
      ) : (
        <p role="status" className="rounded-lg bg-surface p-2 text-sm tabular-nums">
          {selected.detail}
        </p>
      )}
      <details className="text-sm" onBlur={() => setTooltipVisible(false)}>
        <summary className="min-h-11 cursor-pointer content-center text-accent">
          View chart data
        </summary>
        <ul>
          {rows.map((row) => (
            <li key={row.key}>
              <button
                type="button"
                aria-pressed={row.key === selected.key}
                className="min-h-11 text-left aria-pressed:font-semibold"
                onClick={() => select(row.key)}
              >
                {row.detail}
              </button>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
