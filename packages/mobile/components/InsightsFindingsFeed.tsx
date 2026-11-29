import {
  formatFindingDetail,
  formatFindingTitle,
  groupInsightFindings,
} from "@dofek/format/insights-findings";
import type { UnitConverter } from "@dofek/format/units";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { strengthEvidenceSummary, strengthHeadline } from "../lib/training-progression";
import { colors } from "../theme";
import type { InsightFinding } from "./insights-findings-fixture";
import { StrengthProgressionEvidence } from "./StrengthProgressionEvidence";
import { TrainingProgressionStatusCard } from "./TrainingProgressionStatusCard";

function methodLabel(finding: InsightFinding): string {
  if (finding.kind === "daily_anomaly") return "Daily check";
  if (finding.kind === "baseline_deviation") return "Health status";
  return formatFindingTitle(finding);
}

/**
 * One accessible feed for all server-qualified findings. The server decides
 * what qualifies; the client only arranges and labels the evidence.
 */
export function InsightsFindingsFeed({
  findings,
  units,
  locale,
  emptyLabel = "No current findings.",
  showEmpty = true,
  onOpenStrength,
}: {
  findings: readonly InsightFinding[];
  units: UnitConverter;
  locale?: string;
  emptyLabel?: string;
  showEmpty?: boolean;
  onOpenStrength?: () => void;
}) {
  const groups = groupInsightFindings(findings);
  if (groups.length === 0) {
    return showEmpty ? <Text style={styles.empty}>{emptyLabel}</Text> : null;
  }

  return (
    <View style={styles.feed}>
      <Text accessibilityRole="header" accessibilityLabel="Current findings" style={styles.heading}>
        Current findings
      </Text>
      {groups.map((group) => {
        const strength =
          group.findings.length === 1 && group.findings[0]?.kind === "strength_progression"
            ? group.findings[0]
            : null;
        if (strength) {
          return (
            <TrainingProgressionStatusCard
              key={group.key}
              status={strength.evidence.status}
              headline={strengthHeadline(strength.evidence)}
              summary={strengthEvidenceSummary(strength.evidence)}
              details={<StrengthProgressionEvidence row={strength.evidence} units={units} />}
              action={
                onOpenStrength ? (
                  <TouchableOpacity
                    accessibilityRole="button"
                    onPress={onOpenStrength}
                    style={styles.action}
                  >
                    <Text style={styles.link}>Open Strength</Text>
                  </TouchableOpacity>
                ) : undefined
              }
            />
          );
        }
        return (
          <View key={group.key} style={styles.group}>
            <Text style={styles.groupTitle}>{group.title}</Text>
            {group.findings.map((finding) => (
              <Text key={finding.id} style={styles.detail}>
                {group.findings.length > 1 ? (
                  <Text style={styles.method}>{methodLabel(finding)}: </Text>
                ) : null}
                {formatFindingDetail(finding, locale, units)}
              </Text>
            ))}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  feed: { gap: 10 },
  heading: { color: colors.text, fontSize: 17, fontWeight: "600" },
  empty: { color: colors.textSecondary, fontSize: 13 },
  group: { gap: 4, padding: 12, borderRadius: 12, backgroundColor: colors.surface },
  groupTitle: { color: colors.text, fontSize: 15, fontWeight: "600" },
  detail: { color: colors.textSecondary, fontSize: 13 },
  method: { color: colors.text, fontWeight: "600" },
  action: { minHeight: 44, justifyContent: "center" },
  link: { color: colors.accent, fontSize: 14 },
});
