import { formatDateMedium } from "@dofek/format/format";
import { formatMeasurementText } from "@dofek/format/units";
import { providerLabel } from "@dofek/providers/providers";
import type { CachedLoggedSetComparison } from "dofek-server/types";
import { useState } from "react";
import {
  type StrengthProgressionRow,
  strengthEvidenceSummary,
  strengthHeadline,
} from "../lib/training-progression.ts";
import { useUnitConverter } from "../lib/unitContext.ts";
import { QueryStatePanel } from "./QueryStatePanel.tsx";
import { StrengthLoggedSetTrend } from "./StrengthLoggedSetTrend.tsx";
import { StrengthProgressionEvidence } from "./StrengthProgressionEvidence.tsx";
import { TrainingProgressionStatusCard } from "./TrainingProgressionStatusCard.tsx";
export function StrengthLoggedSetComparison({
  data,
  loading = false,
  error,
  progressionRows,
}: {
  data?: CachedLoggedSetComparison;
  loading?: boolean;
  error?: { message: string } | null;
  progressionRows?: StrengthProgressionRow[];
}) {
  const units = useUnitConverter();
  const [exerciseKey, setExerciseKey] = useState<string | null>(null);
  const [view, setView] = useState<"estimate" | "loads">("estimate");
  const exercise =
    data?.exercises.find(
      (item) =>
        exerciseKey !== null &&
        (item.exerciseId === exerciseKey || item.exerciseIds?.includes(exerciseKey)),
    ) ?? data?.exercises[0];
  const progressionRow = exercise
    ? progressionRows?.find(
        (row) =>
          row.exerciseId === exercise.exerciseId || exercise.exerciseIds?.includes(row.exerciseId),
      )
    : undefined;
  const effectiveView = exercise?.estimateTrend ? view : "loads";
  const histories =
    exercise?.comparisons.map((comparison) => ({
      reps: comparison.reps,
      points:
        comparison.history ??
        (comparison.latest ? [comparison.first, comparison.latest] : [comparison.first]),
    })) ?? [];
  const repLabel = (value: number) => (value === 1 ? "1 rep" : `${value} reps`);
  const weight = (value: number) => formatMeasurementText(units.formatWeight(value));
  return (
    <section className="card p-4 space-y-4">
      <h2 className="text-sm font-medium text-muted uppercase tracking-wider">
        Sets and performance
      </h2>
      {error ? <QueryStatePanel error={error} /> : null}
      {!data && loading ? <QueryStatePanel variant="loading" /> : null}
      {!loading && !error && !exercise ? (
        <QueryStatePanel message="No logged sets with load and reps in this period" />
      ) : null}
      {exercise ? (
        <>
          <div className="flex flex-wrap gap-3">
            {data && data.exercises.length > 1 ? (
              <select
                aria-label="Exercise and equipment"
                className="min-h-11 max-w-full rounded-lg bg-surface border border-border px-3"
                value={exercise.exerciseId}
                onChange={(event) => {
                  setExerciseKey(event.target.value);
                }}
              >
                {data.exercises.map((item) => (
                  <option key={item.exerciseId} value={item.exerciseId}>
                    {item.exerciseName}
                    {item.equipment ? ` · ${item.equipment}` : ""}
                  </option>
                ))}
              </select>
            ) : (
              <h3>
                {exercise.exerciseName}
                {exercise.equipment ? ` · ${exercise.equipment}` : ""}
              </h3>
            )}
          </div>
          {progressionRow ? (
            <TrainingProgressionStatusCard
              status={progressionRow.status}
              headline={strengthHeadline(progressionRow)}
              summary={strengthEvidenceSummary(progressionRow)}
              details={<StrengthProgressionEvidence row={progressionRow} />}
            />
          ) : null}
          <p className="text-sm text-muted">
            <strong>{exercise.totalLoggedSets}</strong> logged{" "}
            {exercise.totalLoggedSets === 1 ? "set" : "sets"} across {exercise.sessions.length}{" "}
            recorded {exercise.sessions.length === 1 ? "session" : "sessions"}
          </p>
          {exercise.estimateTrend ? (
            <div className="flex flex-wrap gap-2 text-sm">
              <button
                type="button"
                aria-pressed={effectiveView === "estimate"}
                onClick={() => setView("estimate")}
                className="min-h-11 rounded-lg border border-border bg-surface px-3 aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:text-accent"
              >
                Estimated 1RM
              </button>
              <button
                type="button"
                aria-pressed={effectiveView === "loads"}
                onClick={() => setView("loads")}
                className="min-h-11 rounded-lg border border-border bg-surface px-3 aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:text-accent"
              >
                Load by rep count
              </button>
            </div>
          ) : null}
          <StrengthLoggedSetTrend
            view={effectiveView}
            estimateTrend={exercise.estimateTrend}
            histories={histories}
            key={`${exercise.exerciseId}:${effectiveView}`}
          />
          <details className="border-t border-border text-sm">
            <summary className="min-h-11 cursor-pointer content-center text-accent">
              Recorded sessions ({exercise.sessions.length})
            </summary>
            <div className="mt-4 space-y-4">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <caption className="sr-only">Recorded sessions</caption>
                  <thead>
                    <tr>
                      <th scope="col" className="text-left">
                        Session
                      </th>
                      <th scope="col">Logged sets</th>
                      <th scope="col">Heaviest sets</th>
                      <th scope="col">Source</th>
                    </tr>
                  </thead>
                  <tbody>
                    {exercise.sessions.map((session) => (
                      <tr key={session.activityId} className="border-b border-border">
                        <th scope="row" className="py-2 text-left">
                          {formatDateMedium(session.date, { timeZone: "UTC" })}
                        </th>
                        <td className="text-center">{session.loggedSets}</td>
                        <td className="text-center">
                          {session.heaviestSets.length > 0
                            ? session.heaviestSets
                                .map((set) => `${weight(set.weightKg)} × ${repLabel(set.reps)}`)
                                .join(", ")
                            : "—"}
                        </td>
                        <td className="text-center">
                          {session.sourceProviders.map(providerLabel).join(", ")}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </details>
        </>
      ) : null}
    </section>
  );
}
