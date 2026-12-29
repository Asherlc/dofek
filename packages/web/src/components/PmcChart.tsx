import { formatDateLong, formatDateShort, formatTrainingLoad } from "@dofek/format/format";
import {
  FORM_ZONE_COLORS,
  FORM_ZONE_FRESH,
  FORM_ZONE_GREY,
  FORM_ZONE_OPTIMAL,
  FORM_ZONE_TRANSITION,
  FormZone,
} from "@dofek/scoring/scoring";
import { formatPmcTrainingLoadWarning } from "@dofek/training/pmc";
import { Link } from "@tanstack/react-router";
import type {
  PmcDataPoint,
  PmcTrainingLoadWarning,
  TrainingChartAvailability,
  TssModelInfo,
} from "dofek-server/types";
import {
  chartColors,
  chartThemeColors,
  dofekTooltip,
  escapeTooltipHtml,
} from "../lib/chartTheme.ts";
import { DofekChart } from "./DofekChart.tsx";
import { ChartLoadingSkeleton } from "./LoadingSkeleton.tsx";
import { TrainingChartEmptyState } from "./TrainingChartEmptyState.tsx";

interface PmcChartProps {
  data: PmcDataPoint[];
  model?: TssModelInfo | null;
  loading?: boolean;
  availability?: TrainingChartAvailability;
  trainingLoadWarning?: PmcTrainingLoadWarning | null;
}

/** Colors matching intervals.icu */
const COLOR_FITNESS = chartColors.blue; // blue
const COLOR_FATIGUE = chartColors.purple; // purple (intervals.icu uses purple, not pink)

function ModelBadge({ model }: { model: TssModelInfo }) {
  return (
    <span className="text-xs text-muted">
      Power training stress{model.ftp != null && ` · current threshold ${model.ftp}W`}
    </span>
  );
}

function TrainingLoadWarning({ warning }: { warning: PmcTrainingLoadWarning }) {
  const formatted = formatPmcTrainingLoadWarning(warning);
  return (
    <div className="mb-4 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4">
      <p className="text-sm font-medium text-foreground">{formatted.heading}</p>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-muted">
        {formatted.reasons.map((reason) => (
          <li key={reason.kind}>
            <span>{reason.text}</span>
            {reason.kind === "missingFtp" && (
              <Link
                to="/settings"
                search={{ tab: "models-units" as const, section: "cycling-ftp" }}
                className="mt-2 block w-fit rounded border border-border px-3 py-2 text-sm text-foreground transition-colors hover:bg-surface-hover"
              >
                Open Cycling FTP settings
              </Link>
            )}
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs text-muted">{formatted.scopeNote}</p>
    </div>
  );
}

export function PmcChart({
  data,
  model,
  loading,
  availability,
  trainingLoadWarning,
}: PmcChartProps) {
  if (loading) {
    return <ChartLoadingSkeleton height={420} />;
  }

  if (trainingLoadWarning) {
    return <TrainingLoadWarning warning={trainingLoadWarning} />;
  }

  if (availability?.status === "insufficient_data") {
    return <TrainingChartEmptyState availability={availability} />;
  }

  if (data.length === 0) {
    return (
      <div className="flex items-center justify-center h-[420px]">
        <span className="text-dim text-sm">No training load data</span>
      </div>
    );
  }

  const lastPoint = data[data.length - 1];
  const lastDate = lastPoint ? formatDateShort(lastPoint.date) : "";

  const option = {
    grid: [
      { top: 10, right: 15, bottom: "42%", left: 50 },
      { top: "64%", right: 15, bottom: 30, left: 50 },
    ],
    axisPointer: {
      link: [{ xAxisIndex: "all" }],
    },
    tooltip: dofekTooltip({
      formatter(
        params: Array<{
          seriesName: string;
          value: [string, number];
          marker: string;
          dataIndex: number;
        }>,
      ) {
        const first = params[0];
        if (!first) return "";
        const date = first.value[0];
        const label = formatDateLong(date);

        // Find values by series name
        const load = params.find((p) => p.seriesName === "Load")?.value[1] ?? 0;
        const fitness = params.find((p) => p.seriesName === "Fitness")?.value[1] ?? 0;
        const fatigue = params.find((p) => p.seriesName === "Fatigue")?.value[1] ?? 0;
        const form = params.find((p) => p.seriesName === "Form")?.value[1] ?? 0;

        return [
          `<strong>${escapeTooltipHtml(label)}</strong>`,
          `<span style="color:${chartThemeColors.axisLabel}">Load:</span> ${formatTrainingLoad(load)}`,
          `<span style="color:${COLOR_FITNESS}">Fitness:</span> ${formatTrainingLoad(fitness)}`,
          `<span style="color:${COLOR_FATIGUE}">Fatigue:</span> ${formatTrainingLoad(fatigue)}`,
          `<span style="color:${new FormZone(form).color}">Form:</span> ${formatTrainingLoad(form)}`,
        ].join("<br/>");
      },
    }),
    xAxis: [
      {
        type: "time" as const,
        gridIndex: 0,
        axisLabel: { show: false },
        axisLine: { lineStyle: { color: chartThemeColors.axisLine } },
        axisTick: { show: false },
        splitLine: { show: false },
      },
      {
        type: "time" as const,
        gridIndex: 1,
        axisLabel: { color: chartThemeColors.axisLabel, fontSize: 11 },
        axisLine: { lineStyle: { color: chartThemeColors.axisLine } },
        splitLine: { show: false },
      },
    ],
    yAxis: [
      {
        type: "value" as const,
        gridIndex: 0,
        name: "Training Load",
        nameTextStyle: { color: chartThemeColors.axisLabel, fontSize: 10 },
        splitLine: { lineStyle: { color: chartThemeColors.gridLine } },
        axisLabel: { color: chartThemeColors.axisLabel, fontSize: 11 },
        axisLine: { show: false },
      },
      {
        type: "value" as const,
        gridIndex: 1,
        name: "Form",
        nameTextStyle: { color: chartThemeColors.axisLabel, fontSize: 10 },
        splitLine: { lineStyle: { color: chartThemeColors.gridLine } },
        axisLabel: { color: chartThemeColors.axisLabel, fontSize: 11 },
        axisLine: { show: false },
      },
      // Hidden axis for load bars so they don't compress the CTL/ATL scale
      {
        type: "value" as const,
        gridIndex: 0,
        show: false,
        min: 0,
      },
    ],
    visualMap: {
      type: "piecewise" as const,
      show: false,
      seriesIndex: 3,
      dimension: 1,
      pieces: [
        { gte: FORM_ZONE_TRANSITION, color: FORM_ZONE_COLORS.transition },
        { gte: FORM_ZONE_FRESH, lt: FORM_ZONE_TRANSITION, color: FORM_ZONE_COLORS.fresh },
        { gte: FORM_ZONE_GREY, lt: FORM_ZONE_FRESH, color: FORM_ZONE_COLORS.grey },
        { gte: FORM_ZONE_OPTIMAL, lt: FORM_ZONE_GREY, color: FORM_ZONE_COLORS.optimal },
        { lt: FORM_ZONE_OPTIMAL, color: FORM_ZONE_COLORS.highRisk },
      ],
    },
    series: [
      // Top pane: Load dots (scatter on hidden y-axis)
      {
        name: "Load",
        type: "scatter",
        xAxisIndex: 0,
        yAxisIndex: 2,
        data: data.filter((d) => d.load > 0).map((d) => [d.date, d.load]),
        itemStyle: { color: "#f87171", opacity: 0.7 },
        symbolSize: 4,
        z: 2,
      },
      // Top pane: Fitness (CTL) - area chart with fill
      {
        name: "Fitness",
        type: "line",
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: data.map((d) => [d.date, d.ctl]),
        symbol: "none",
        lineStyle: { color: COLOR_FITNESS, width: 2 },
        itemStyle: { color: COLOR_FITNESS },
        areaStyle: { color: "rgba(59, 130, 246, 0.12)" },
        z: 3,
        markLine: lastPoint
          ? {
              silent: true,
              symbol: "none",
              lineStyle: { color: chartThemeColors.axisLabel, type: "dashed" as const, width: 1 },
              label: { show: false },
              data: [{ yAxis: lastPoint.ctl }],
            }
          : undefined,
      },
      // Top pane: Fatigue (ATL) line
      {
        name: "Fatigue",
        type: "line",
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: data.map((d) => [d.date, d.atl]),
        symbol: "none",
        lineStyle: { color: COLOR_FATIGUE, width: 1.5 },
        itemStyle: { color: COLOR_FATIGUE },
        z: 4,
      },
      // Bottom pane: Form (TSB) line - colored per zone by visualMap
      {
        name: "Form",
        type: "line",
        xAxisIndex: 1,
        yAxisIndex: 1,
        data: data.map((d) => [d.date, d.tsb]),
        symbol: "none",
        lineStyle: { width: 2 },
        z: 3,
        markArea: {
          silent: true,
          itemStyle: { borderWidth: 0 },
          label: { show: false },
          data: [
            [
              { yAxis: FORM_ZONE_TRANSITION, itemStyle: { color: "rgba(96, 165, 250, 0.08)" } },
              { yAxis: 200 },
            ],
            [
              { yAxis: FORM_ZONE_FRESH, itemStyle: { color: "rgba(74, 222, 128, 0.08)" } },
              { yAxis: FORM_ZONE_TRANSITION },
            ],
            [
              { yAxis: FORM_ZONE_GREY, itemStyle: { color: "rgba(161, 161, 170, 0.05)" } },
              { yAxis: FORM_ZONE_FRESH },
            ],
            [
              { yAxis: FORM_ZONE_OPTIMAL, itemStyle: { color: "rgba(74, 222, 128, 0.06)" } },
              { yAxis: FORM_ZONE_GREY },
            ],
            [
              { yAxis: -200, itemStyle: { color: "rgba(248, 113, 113, 0.08)" } },
              { yAxis: FORM_ZONE_OPTIMAL },
            ],
          ],
        },
      },
    ],
  };

  return (
    <div>
      {model && (
        <div className="mb-2">
          <ModelBadge model={model} />
        </div>
      )}
      <div className="flex">
        <div className="flex-1 min-w-0">
          <DofekChart option={option} height={420} />
        </div>
        {/* Right-side current values, matching intervals.icu */}
        {lastPoint && (
          <div className="flex flex-col w-[100px] pl-2 shrink-0">
            {/* Top pane values - positioned in top ~55% */}
            <div className="flex flex-col items-end justify-center gap-1" style={{ height: "58%" }}>
              <span className="text-subtle text-[10px] leading-tight text-right">{lastDate}</span>
              <div className="text-right">
                <div className="text-subtle text-[10px]">Fitness</div>
                <div className="text-sm font-semibold" style={{ color: COLOR_FITNESS }}>
                  {formatTrainingLoad(lastPoint.ctl)}
                </div>
              </div>
              <div className="text-right">
                <div className="text-subtle text-[10px]">Fatigue</div>
                <div className="text-sm font-semibold" style={{ color: COLOR_FATIGUE }}>
                  {formatTrainingLoad(lastPoint.atl)}
                </div>
              </div>
              <div className="text-right">
                <div className="text-subtle text-[10px]">Form</div>
                <div
                  className="text-sm font-semibold"
                  style={{ color: new FormZone(lastPoint.tsb).color }}
                >
                  {formatTrainingLoad(lastPoint.tsb)}
                </div>
              </div>
            </div>
            {/* Bottom pane zone labels - positioned in bottom ~42% */}
            <div
              className="flex flex-col items-end justify-center gap-0.5 text-[10px]"
              style={{ height: "42%" }}
            >
              <ZoneTag label="Transition" color={FORM_ZONE_COLORS.transition} />
              <ZoneTag label="Fresh" color={FORM_ZONE_COLORS.fresh} />
              <ZoneTag label="Grey Zone" color={FORM_ZONE_COLORS.grey} />
              <ZoneTag label="Optimal" color={FORM_ZONE_COLORS.optimal} />
              <ZoneTag label="High Risk" color={FORM_ZONE_COLORS.highRisk} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ZoneTag({ label, color }: { label: string; color: string }) {
  return (
    <span className="flex items-center gap-1">
      <span className="w-[3px] h-3 rounded-sm" style={{ backgroundColor: color }} />
      <span style={{ color }}>{label}</span>
    </span>
  );
}
