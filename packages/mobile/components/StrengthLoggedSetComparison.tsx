import { formatDateMedium } from "@dofek/format/format";
import { formatMeasurementText, type UnitConverter } from "@dofek/format/units";
import { providerLabel } from "@dofek/providers/providers";
import { Ionicons } from "@expo/vector-icons";
import type { CachedLoggedSetComparison } from "dofek-server/types";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  type StrengthProgressionRow,
  strengthEvidenceSummary,
  strengthHeadline,
} from "../lib/training-progression";
import { colors } from "../theme";
import { QueryStatePanel } from "./QueryStatePanel";
import { StrengthLoggedSetTrend } from "./StrengthLoggedSetTrend";
import { StrengthProgressionEvidence } from "./StrengthProgressionEvidence";
import { TrainingProgressionStatusCard } from "./TrainingProgressionStatusCard";
export function StrengthLoggedSetComparison({
  data,
  loading = false,
  error,
  units,
  progressionRows,
}: {
  data?: CachedLoggedSetComparison;
  loading?: boolean;
  error?: { message: string } | null;
  units: UnitConverter;
  progressionRows?: StrengthProgressionRow[];
}) {
  const [exerciseKey, setExerciseKey] = useState<string | null>(null);
  const [view, setView] = useState<"estimate" | "loads">("estimate");
  const [sessionsExpanded, setSessionsExpanded] = useState(false);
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
    <View style={styles.card}>
      <Text accessibilityRole="header" style={styles.title}>
        Sets and performance
      </Text>
      {error ? <QueryStatePanel variant="error" message={error.message} /> : null}
      {!data && loading ? <QueryStatePanel variant="loading" /> : null}
      {!loading && !error && !exercise ? (
        <QueryStatePanel
          variant="empty"
          message="No logged sets with load and reps in this period"
        />
      ) : null}
      {exercise ? (
        <>
          <View style={styles.choices}>
            {data?.exercises.map((item) => (
              <Pressable
                key={item.exerciseId}
                accessibilityRole="button"
                accessibilityState={{ selected: item === exercise }}
                onPress={() => setExerciseKey(item.exerciseId)}
                style={[styles.button, styles.option, item === exercise && styles.selectedOption]}
              >
                <Text style={[styles.text, item === exercise && styles.selectedText]}>
                  {item.exerciseName}
                  {item.equipment ? ` · ${item.equipment}` : ""}
                </Text>
              </Pressable>
            ))}
          </View>
          {progressionRow ? (
            <TrainingProgressionStatusCard
              status={progressionRow.status}
              headline={strengthHeadline(progressionRow)}
              summary={strengthEvidenceSummary(progressionRow)}
              details={<StrengthProgressionEvidence row={progressionRow} units={units} />}
            />
          ) : null}
          <Text style={styles.meta}>
            {exercise.totalLoggedSets} logged {exercise.totalLoggedSets === 1 ? "set" : "sets"}{" "}
            across {exercise.sessions.length} recorded{" "}
            {exercise.sessions.length === 1 ? "session" : "sessions"}
          </Text>
          {exercise.estimateTrend ? (
            <View style={styles.choices}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: effectiveView === "estimate" }}
                onPress={() => setView("estimate")}
                style={[
                  styles.button,
                  styles.option,
                  effectiveView === "estimate" && styles.selectedOption,
                ]}
              >
                <Text style={[styles.text, effectiveView === "estimate" && styles.selectedText]}>
                  Estimated 1RM
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: effectiveView === "loads" }}
                onPress={() => setView("loads")}
                style={[
                  styles.button,
                  styles.option,
                  effectiveView === "loads" && styles.selectedOption,
                ]}
              >
                <Text style={[styles.text, effectiveView === "loads" && styles.selectedText]}>
                  Load by rep count
                </Text>
              </Pressable>
            </View>
          ) : null}
          <StrengthLoggedSetTrend
            view={effectiveView}
            estimateTrend={exercise.estimateTrend}
            histories={histories}
            key={`${exercise.exerciseId}:${effectiveView}`}
            units={units}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: sessionsExpanded }}
            onPress={() => setSessionsExpanded((current) => !current)}
            style={[styles.button, styles.sessionDisclosure]}
          >
            <Text style={styles.link}>Recorded sessions ({exercise.sessions.length})</Text>
            <Ionicons
              name={sessionsExpanded ? "chevron-up" : "chevron-down"}
              size={14}
              color={colors.accent}
              accessible={false}
            />
          </Pressable>
          {sessionsExpanded
            ? exercise.sessions.map((session) => (
                <View key={session.activityId} style={styles.row}>
                  <Text style={styles.text}>
                    {formatDateMedium(session.date, { timeZone: "UTC" })} · {session.loggedSets}{" "}
                    logged {session.loggedSets === 1 ? "set" : "sets"}
                  </Text>
                  <Text style={styles.text}>
                    {session.heaviestSets.length > 0
                      ? session.heaviestSets
                          .map((set) => `${weight(set.weightKg)} × ${repLabel(set.reps)}`)
                          .join(", ")
                      : "—"}
                  </Text>
                  <Text style={styles.meta}>
                    {session.sourceProviders.map(providerLabel).join(", ")}
                  </Text>
                </View>
              ))
            : null}
        </>
      ) : null}
    </View>
  );
}
const styles = StyleSheet.create({
  card: { padding: 16, gap: 12, backgroundColor: colors.surface, borderRadius: 12 },
  title: { fontSize: 18, fontWeight: "600", color: colors.text },
  text: { color: colors.text, fontSize: 14 },
  meta: { color: colors.textSecondary, fontSize: 12 },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: 12 },
  button: { minHeight: 44, justifyContent: "center" },
  option: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    maxWidth: "100%",
  },
  selectedOption: { borderColor: colors.accent },
  selectedText: { color: colors.accent, fontWeight: "600" },
  row: { paddingVertical: 8, borderBottomWidth: 1, borderColor: colors.border },
  sessionDisclosure: {
    alignItems: "center",
    borderColor: colors.border,
    borderTopWidth: 1,
    flexDirection: "row",
    justifyContent: "space-between",
  },
  link: { color: colors.accent },
});
