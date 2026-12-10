import { keepPreviousData } from "@tanstack/react-query";
import { createLazyFileRoute } from "@tanstack/react-router";
import { EstimatedMaxChart } from "../../components/EstimatedMaxChart.tsx";
import { MuscleGroupVolumeChart } from "../../components/MuscleGroupVolumeChart.tsx";
import { ProgressiveOverloadCards } from "../../components/ProgressiveOverloadCards.tsx";
import { QueryStatePanel } from "../../components/QueryStatePanel.tsx";
import { StrengthLoggedSetComparison } from "../../components/StrengthLoggedSetComparison";
import { StrengthVolumeChart } from "../../components/StrengthVolumeChart.tsx";
import { selectedRangeQueryInput } from "../../lib/timeRange.ts";
import { useTrainingDays } from "../../lib/trainingDaysContext.ts";
import { TRAINING_SLOW_QUERY_OPTIONS } from "../../lib/trainingQueryOptions.ts";
import { trpc } from "../../lib/trpc.ts";

export const Route = createLazyFileRoute("/training/strength")({
  component: StrengthTab,
});

function StrengthTab() {
  const { days } = useTrainingDays();
  const progression = trpc.trainingProgression.strength.useQuery(
    undefined,
    TRAINING_SLOW_QUERY_OPTIONS,
  );
  const loggedSets = trpc.strength.loggedSetComparison.useQuery(selectedRangeQueryInput(days), {
    ...TRAINING_SLOW_QUERY_OPTIONS,
    placeholderData: keepPreviousData,
  });
  const strengthVolume = trpc.strength.volumeOverTime.useQuery(
    selectedRangeQueryInput(days),
    TRAINING_SLOW_QUERY_OPTIONS,
  );
  const exerciseHistory = trpc.strength.exerciseHistory.useQuery(
    selectedRangeQueryInput(days),
    TRAINING_SLOW_QUERY_OPTIONS,
  );
  const muscleVolume = trpc.strength.muscleGroupVolume.useQuery(
    selectedRangeQueryInput(days),
    TRAINING_SLOW_QUERY_OPTIONS,
  );
  const overload = trpc.strength.progressiveOverload.useQuery(
    selectedRangeQueryInput(days),
    TRAINING_SLOW_QUERY_OPTIONS,
  );

  return (
    <>
      {progression.error ? <QueryStatePanel error={progression.error} height={72} /> : null}
      {progression.isLoading && !progression.data ? (
        <QueryStatePanel variant="loading" height={72} contextLabel="Strength progression" />
      ) : null}
      <StrengthLoggedSetComparison
        data={loggedSets.data}
        loading={loggedSets.isLoading}
        error={loggedSets.error}
        progressionRows={progression.data}
        strengthHistory={{
          data:
            loggedSets.isPlaceholderData || exerciseHistory.isPlaceholderData
              ? undefined
              : exerciseHistory.data,
          loading: loggedSets.isPlaceholderData || exerciseHistory.isFetching,
          error: exerciseHistory.error,
        }}
      />
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Section title="Strength Volume">
          {strengthVolume.error && !strengthVolume.data ? (
            <QueryStatePanel error={strengthVolume.error} />
          ) : (
            <StrengthVolumeChart
              data={strengthVolume.data ?? []}
              loading={strengthVolume.isLoading}
            />
          )}
        </Section>

        <Section title="Estimated single-rep strength">
          {exerciseHistory.error && !exerciseHistory.data ? (
            <QueryStatePanel error={exerciseHistory.error} />
          ) : (
            <>
              {exerciseHistory.error ? (
                <p role="alert" className="mb-3 text-xs text-warning">
                  Showing last loaded data. Refresh failed: {exerciseHistory.error.message}
                </p>
              ) : null}
              <EstimatedMaxChart
                exercises={exerciseHistory.data ?? []}
                loading={exerciseHistory.isLoading}
              />
            </>
          )}
        </Section>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Section title="Muscle Group Volume">
          {muscleVolume.error && !muscleVolume.data ? (
            <QueryStatePanel error={muscleVolume.error} />
          ) : (
            <MuscleGroupVolumeChart
              data={muscleVolume.data ?? []}
              loading={muscleVolume.isLoading}
            />
          )}
        </Section>

        <Section title="Exercise Volume Trends">
          {overload.error && !overload.data ? (
            <QueryStatePanel error={overload.error} />
          ) : (
            <ProgressiveOverloadCards
              exercises={overload.data ?? []}
              loading={overload.isLoading}
            />
          )}
        </Section>
      </div>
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
