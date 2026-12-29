import { nextFindingsRefreshMs } from "@dofek/format/insights-findings";
import type { ClimbingFilters as Filters } from "@dofek/training/climbing-filters";
import { keepPreviousData } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { ClimbingBestOnsight } from "../../components/ClimbingBestOnsight.tsx";
import { ClimbingDemonstratedGrade } from "../../components/ClimbingDemonstratedGrade.tsx";
import { ClimbingFilters } from "../../components/ClimbingFilters.tsx";
import { ClimbingGradeProgressionChart } from "../../components/ClimbingGradeProgressionChart.tsx";
import { ClimbingLocationMap } from "../../components/ClimbingLocationMap.tsx";
import { ClimbingStrengths } from "../../components/ClimbingStrengths.tsx";
import { ClimbingVolumeByGradeChart } from "../../components/ClimbingVolumeByGradeChart.tsx";
import { ClimbingVolumeOverTimeChart } from "../../components/ClimbingVolumeOverTimeChart.tsx";
import { HangboardingSummary } from "../../components/HangboardingSummary.tsx";
import { InsightsFindingsFeed } from "../../components/InsightsFindingsFeed.tsx";
import { QueryStatePanel } from "../../components/QueryStatePanel.tsx";
import { useDisplayWait } from "../../hooks/useDisplayWait.ts";
import { useTodayQueryDate } from "../../hooks/useTodayQueryDate.ts";
import { useTrainingDays } from "../../lib/trainingDaysContext.ts";
import { TRAINING_SLOW_QUERY_OPTIONS } from "../../lib/trainingQueryOptions.ts";
import { trpc } from "../../lib/trpc.ts";
import { useUnitConverter } from "../../lib/unitContext.ts";

export const Route = createFileRoute("/training/climbing")({
  component: ClimbingTab,
});

function climbingRangeInput(days: number | null): { days?: number } {
  return days === null ? {} : { days };
}

export function ClimbingTab() {
  const units = useUnitConverter();
  const { days } = useTrainingDays();
  const endDate = useTodayQueryDate();
  const [filters, setFilters] = useState<Filters>({});
  const [includeAreaMetadata, setIncludeAreaMetadata] = useState(true);
  const rangeInput = { ...climbingRangeInput(days), ...filters };
  const climbingQueryOptions = {
    ...TRAINING_SLOW_QUERY_OPTIONS,
    placeholderData: keepPreviousData,
  };
  const gradeProgression = trpc.climbing.gradeProgressionV2.useQuery(
    rangeInput,
    climbingQueryOptions,
  );
  const bestOnsight = trpc.climbing.bestOnsight.useQuery(undefined, climbingQueryOptions);
  const findingsQuery = trpc.insights.findings.useQuery(
    { category: "climbing" },
    {
      placeholderData: (previous) => previous,
      refetchOnWindowFocus: true,
      refetchInterval: (query) => nextFindingsRefreshMs(query.state.data?.timezone),
    },
  );
  const previousEndDate = useRef(endDate);
  const { refetch: refetchBestOnsight } = bestOnsight;
  useEffect(() => {
    if (previousEndDate.current === endDate) return;
    previousEndDate.current = endDate;
    void refetchBestOnsight();
  }, [endDate, refetchBestOnsight]);
  const demonstratedGrade = trpc.climbing.demonstratedGrade.useQuery(
    { endDate, filters },
    climbingQueryOptions,
  );
  const volumeByGrade = trpc.climbing.volumeByGrade.useQuery(rangeInput, climbingQueryOptions);
  const volumeOverTime = trpc.climbing.volumeOverTime.useQuery(
    { ...rangeInput, days },
    climbingQueryOptions,
  );
  const locationMap = trpc.climbing.locationMap.useQuery(rangeInput, climbingQueryOptions);
  const strengths = trpc.climbing.strengths.useQuery(
    { ...rangeInput, days, endDate, responseVersion: 2, includeAreaMetadata },
    {
      ...climbingQueryOptions,
      refetchInterval: (query) => (query.state.data?.enrichmentPending ? 1500 : false),
    },
  );
  useDisplayWait("climbing-strengths", strengths, strengths.data != null);
  const hangboardingSummary = trpc.climbing.hangboardingSummary.useQuery(
    climbingRangeInput(days),
    TRAINING_SLOW_QUERY_OPTIONS,
  );

  return (
    <>
      <div className="mb-6">
        <ClimbingFilters value={filters} onChange={setFilters} />
      </div>
      <p role="status" className="mb-3 min-h-4 text-xs text-muted">
        {gradeProgression.isFetching ||
        volumeByGrade.isFetching ||
        volumeOverTime.isFetching ||
        strengths.isFetching ||
        locationMap.isFetching ||
        demonstratedGrade.isFetching
          ? "Updating climbing…"
          : null}
      </p>
      <div className="grid grid-cols-1 gap-6">
        <Section title="Climbing Volume">
          {findingsQuery.error ? <QueryStatePanel error={findingsQuery.error} height={0} /> : null}
          {findingsQuery.data?.findings ? (
            <InsightsFindingsFeed
              findings={findingsQuery.data.findings}
              units={units}
              showEmpty={false}
            />
          ) : null}
          {volumeOverTime.error ? (
            <QueryStatePanel error={volumeOverTime.error} height={0} />
          ) : null}
          {volumeOverTime.error && !volumeOverTime.data ? null : (
            <ClimbingVolumeOverTimeChart
              data={volumeOverTime.data ?? []}
              loading={volumeOverTime.isLoading}
            />
          )}
        </Section>
        <Section title="Climbing Strengths">
          {strengths.error ? <QueryStatePanel error={strengths.error} height={0} /> : null}
          {strengths.error && !strengths.data ? null : (
            <ClimbingStrengths
              data={strengths.data}
              loading={strengths.isLoading}
              includeAreaMetadata={includeAreaMetadata}
              onIncludeAreaMetadataChange={setIncludeAreaMetadata}
            />
          )}
        </Section>
        <Section title="Climbing Locations">
          {locationMap.error ? <QueryStatePanel error={locationMap.error} height={0} /> : null}
          {locationMap.error && !locationMap.data ? null : (
            <ClimbingLocationMap data={locationMap.data} loading={locationMap.isLoading} />
          )}
        </Section>

        <Section title="Grade Progression">
          <ClimbingDemonstratedGrade
            data={demonstratedGrade.data}
            loading={demonstratedGrade.isLoading}
            error={demonstratedGrade.error}
          />
          {gradeProgression.error ? (
            <QueryStatePanel error={gradeProgression.error} height={0} />
          ) : null}
          {gradeProgression.error && gradeProgression.data === undefined ? null : (
            <ClimbingGradeProgressionChart
              data={gradeProgression.data ?? null}
              loading={gradeProgression.isLoading}
            />
          )}
          <div className="mt-4 border-t border-border pt-4">
            <ClimbingBestOnsight
              data={bestOnsight.data}
              error={bestOnsight.error}
              loading={bestOnsight.isLoading}
            />
          </div>
        </Section>

        <Section title="Volume by Grade">
          {volumeByGrade.error ? <QueryStatePanel error={volumeByGrade.error} height={0} /> : null}
          {volumeByGrade.error && !volumeByGrade.data ? null : (
            <ClimbingVolumeByGradeChart
              data={volumeByGrade.data ?? []}
              loading={volumeByGrade.isLoading}
            />
          )}
        </Section>
      </div>

      <Section title="Hangboarding">
        {hangboardingSummary.error && !hangboardingSummary.data ? (
          <QueryStatePanel error={hangboardingSummary.error} />
        ) : (
          <HangboardingSummary
            data={hangboardingSummary.data}
            loading={hangboardingSummary.isLoading}
          />
        )}
        {hangboardingSummary.error && hangboardingSummary.data ? (
          <QueryStatePanel error={hangboardingSummary.error} height={72} />
        ) : null}
      </Section>
    </>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <div className="mb-1 flex items-center gap-2">
        <h2 className="text-sm font-medium text-muted uppercase tracking-wider">{title}</h2>
      </div>
      <div className="card p-4">{children}</div>
    </section>
  );
}
