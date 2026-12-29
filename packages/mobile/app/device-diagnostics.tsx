import { formatDateYmd, shiftDateYmd } from "@dofek/format/format";
import { fontSize, fontWeight } from "@dofek/scoring/tokens";
import DateTimePicker from "@react-native-community/datetimepicker";
import { Stack } from "expo-router";
import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { DeviceDiagnosticsCoverage } from "../../server/src/contracts/device-diagnostics.ts";
import { DeviceDiagnosticsTimeline } from "../components/DeviceDiagnosticsTimeline";
import { rootStackScreenOptions } from "../lib/root-stack-screen-options";
import { trpc } from "../lib/trpc";
import { useTodayQueryDate } from "../lib/useTodayQueryDate";
import { colors, radius, spacing } from "../theme";

export default function DeviceDiagnosticsScreen() {
  const today = useTodayQueryDate();
  const [selectedDate, setSelectedDate] = useState<string>();
  const date = selectedDate ?? today;
  const query = trpc.deviceDiagnostics.dailyCoverage.useQuery({ date });
  const [lastCoverage, setLastCoverage] = useState<DeviceDiagnosticsCoverage>();
  if (query.data && query.data !== lastCoverage) setLastCoverage(query.data);

  const actions = [
    {
      text: "Previous",
      label: "Previous day",
      disabled: false,
      press: () => setSelectedDate(shiftDateYmd(date, -1)),
    },
    {
      text: "Next",
      label: "Next day",
      disabled: date >= today,
      press: () => setSelectedDate(shiftDateYmd(date, 1)),
    },
    {
      text: "Today",
      label: "Today",
      disabled: date === today,
      press: () => setSelectedDate(undefined),
    },
  ];

  return (
    <>
      <Stack.Screen options={{ ...rootStackScreenOptions, title: "Device Diagnostics" }} />
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <View style={styles.dateControls}>
          <DateTimePicker
            accessibilityLabel="Date"
            display="compact"
            mode="date"
            value={new Date(`${date}T12:00:00`)}
            maximumDate={new Date(`${today}T23:59:59`)}
            onChange={(event, picked) => {
              if (event.type === "dismissed" || !picked) return;
              const pickedDate = formatDateYmd(picked);
              if (pickedDate <= today) setSelectedDate(pickedDate);
            }}
          />
          <View style={styles.dateActions}>
            {actions.map(({ text, label, disabled, press }) => (
              <Pressable
                key={label}
                accessibilityRole="button"
                accessibilityLabel={label}
                accessibilityState={{ disabled }}
                disabled={disabled}
                onPress={press}
                style={[styles.dateButton, disabled && styles.disabled]}
              >
                <Text style={styles.dateButtonText}>{text}</Text>
              </Pressable>
            ))}
          </View>
        </View>
        <DeviceDiagnosticsTimeline
          date={date}
          data={query.error ? query.data : (query.data ?? lastCoverage)}
          error={query.error}
          loading={query.isPending}
          refreshing={query.isFetching}
          onRetry={() => void query.refetch()}
        />
      </ScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  content: { padding: spacing.md, gap: spacing.md, paddingBottom: spacing.xl },
  dateControls: { alignItems: "center", gap: spacing.xs },
  dateActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: spacing.sm,
  },
  dateButton: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: spacing.md,
    backgroundColor: colors.surface,
    borderRadius: radius.md,
  },
  dateButtonText: { fontSize: fontSize.sm, fontWeight: fontWeight.semibold, color: colors.text },
  disabled: { opacity: 0.5 },
});
