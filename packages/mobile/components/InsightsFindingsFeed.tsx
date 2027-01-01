import { formatDateShort, formatDateYmdInTimeZone } from "@dofek/format/format";
import {
  dashboardFindingCard,
  formatFindingDetail,
  formatFindingTitle,
  groupInsightFindings,
  sectionInsightFindings,
} from "@dofek/format/insights-findings";
import type { UnitConverter } from "@dofek/format/units";
import { useState } from "react";
import { StyleSheet, Text, TouchableOpacity, useWindowDimensions, View } from "react-native";
import Svg, { Path } from "react-native-svg";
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

function HighlightedFinding({
  card,
  stackPeriods,
}: {
  card: NonNullable<ReturnType<typeof dashboardFindingCard>>;
  stackPeriods: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const { title, icon, position } = card;
  const overnightDirection = !card.periods && card.direction;
  return (
    <View style={styles.highlighted}>
      <View style={styles.rowTop}>
        <View accessible={false} style={styles.icon}>
          <Svg width={19} height={19} viewBox="0 0 24 24" aria-hidden>
            <Path
              d={icon.path}
              fill="none"
              stroke={colors[icon.tone]}
              strokeWidth={1.7}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </Svg>
        </View>
        {card.delta ? (
          <Text accessibilityLabel={card.changeLabel} style={styles.deltaPill}>
            {card.delta.direction === "up" ? "↑ " : card.delta.direction === "down" ? "↓ " : null}
            {card.delta.value} {card.delta.unit}
          </Text>
        ) : null}
        {card.periods ? (
          <Text accessibilityRole="header" style={styles.groupTitle}>
            {title}
          </Text>
        ) : null}
      </View>
      {!card.periods ? (
        <Text accessibilityRole="header" style={[styles.groupTitle, styles.metricName]}>
          {title}
        </Text>
      ) : null}
      <Text
        accessibilityLabel={
          overnightDirection
            ? `${card.value} ${card.unit}, ${overnightDirection === "up" ? "higher" : "lower"} than usual`
            : undefined
        }
        style={styles.reading}
      >
        {card.value}
        <Text style={styles.readingUnit}> {card.unit}</Text>
      </Text>
      <Text style={styles.detail}>{card.context}</Text>
      {position != null ? (
        <View aria-hidden style={styles.rail}>
          <View
            style={[
              styles.segment,
              { left: `${Math.min(50, position)}%`, width: `${Math.abs(position - 50)}%` },
            ]}
          />
          <View style={styles.tick} />
          <View style={[styles.dot, { left: `${position}%` }]} />
        </View>
      ) : null}
      <View style={styles.comparison}>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={card.label}
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((previous) => !previous)}
          style={styles.comparisonTrigger}
        >
          <Text style={styles.comparisonLabel}>{card.action}</Text>
          <Text
            aria-hidden
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no"
            style={styles.link}
          >
            {expanded ? "⌃" : "⌄"}
          </Text>
        </TouchableOpacity>
        {expanded ? (
          <View style={stackPeriods ? styles.stackedEvidence : styles.evidence}>
            {card.evidence.map((period) => (
              <View
                key={period.range}
                style={[styles.period, stackPeriods && styles.stackedPeriod]}
              >
                <Text style={styles.periodCaption}>{period.range}</Text>
                <Text style={styles.periodValue}>{period.value}</Text>
                <Text style={styles.periodCaption}>{period.count}</Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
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
  evaluation,
}: {
  findings: readonly InsightFinding[];
  units: UnitConverter;
  locale?: string;
  emptyLabel?: string;
  showEmpty?: boolean;
  onOpenStrength?: () => void;
  evaluation?: { evaluatedAt: string; timezone: string };
}) {
  const { width, fontScale } = useWindowDimensions();
  const groups = groupInsightFindings(findings);
  if (groups.length === 0) {
    return showEmpty ? <Text style={styles.empty}>{emptyLabel}</Text> : null;
  }

  const evaluationDate = evaluation
    ? formatDateYmdInTimeZone(evaluation.evaluatedAt, evaluation.timezone)
    : undefined;
  return (
    <View style={styles.feed}>
      <View style={styles.feedHeader}>
        <Text
          accessibilityRole="header"
          accessibilityLabel="Current findings"
          style={[styles.heading, evaluation && styles.dashboardHeading]}
        >
          Current findings
        </Text>
        {evaluationDate ? (
          <Text style={styles.detail}>
            As of {formatDateShort(evaluationDate, { locale, timeZone: "UTC" })}
          </Text>
        ) : null}
      </View>
      {sectionInsightFindings(groups, Boolean(evaluation)).map((section) => {
        const twoColumns = section.title === "Overnight" && width >= 375 && fontScale <= 1.2;
        return (
          <View key={section.key} style={styles.feed}>
            {section.title ? (
              <View style={styles.feedHeader}>
                <Text accessibilityRole="header" style={styles.sectionTitle}>
                  {section.title}
                </Text>
                {section.title === "Overnight" ? (
                  <Text style={styles.detail}>
                    <Text style={{ color: colors.warning }}>● </Text>Reading │ Typical
                  </Text>
                ) : null}
              </View>
            ) : null}
            <View style={twoColumns ? styles.grid : styles.feed}>
              {section.groups.map((group) => {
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
                      details={
                        <StrengthProgressionEvidence row={strength.evidence} units={units} />
                      }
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
                const card = evaluation
                  ? dashboardFindingCard(group, units, locale, evaluationDate)
                  : null;
                if (card) {
                  return (
                    <View key={group.key} style={twoColumns ? styles.gridCell : undefined}>
                      <HighlightedFinding
                        card={card}
                        stackPeriods={twoColumns || width < 360 || fontScale > 1.2}
                      />
                    </View>
                  );
                }
                return (
                  <View key={group.key} style={[styles.group, twoColumns && styles.gridCell]}>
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
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  feed: { gap: 10 },
  feedHeader: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: 8,
  },
  heading: { color: colors.text, fontSize: 17, fontWeight: "600" },
  dashboardHeading: { fontSize: 24, fontWeight: "700", letterSpacing: -0.5 },
  sectionTitle: { color: colors.textSecondary, fontSize: 13, fontWeight: "600" },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  gridCell: { flexBasis: "47%", flexGrow: 1, minWidth: 0 },
  empty: { color: colors.textSecondary, fontSize: 13 },
  group: { gap: 4, padding: 12, borderRadius: 12, backgroundColor: colors.surface },
  groupTitle: { color: colors.text, fontSize: 15, fontWeight: "600", flexShrink: 1 },
  detail: { color: colors.textSecondary, fontSize: 13 },
  method: { color: colors.text, fontWeight: "600" },
  action: { minHeight: 44, justifyContent: "center" },
  link: { color: colors.accent, fontSize: 14 },
  highlighted: {
    flex: 1,
    minWidth: 0,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 16,
    backgroundColor: colors.surface,
    padding: 12,
    gap: 6,
  },
  rowTop: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
  icon: {
    backgroundColor: colors.surfaceSecondary,
    width: 30,
    height: 30,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  metricName: { fontSize: 13, color: colors.textSecondary, minHeight: 34, marginTop: 4 },
  rail: {
    marginHorizontal: 5,
    marginVertical: 12,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.border,
    justifyContent: "center",
  },
  segment: { position: "absolute", height: 4, backgroundColor: colors.warning, opacity: 0.5 },
  tick: {
    position: "absolute",
    height: 14,
    left: "50%",
    width: 2,
    backgroundColor: colors.textSecondary,
  },
  dot: {
    position: "absolute",
    height: 10,
    width: 10,
    marginLeft: -5,
    backgroundColor: colors.warning,
    borderRadius: 5,
  },
  deltaPill: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    marginLeft: "auto",
    backgroundColor: colors.warningSubtle,
    color: colors.text,
    fontSize: 12,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  reading: { color: colors.text, fontSize: 28, fontWeight: "700", fontVariant: ["tabular-nums"] },
  readingUnit: { color: colors.textSecondary, fontSize: 13, fontWeight: "500" },
  comparison: { marginTop: 5, borderTopWidth: 1, borderColor: colors.border },
  comparisonTrigger: {
    flexDirection: "row",
    minHeight: 44,
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  comparisonLabel: { color: colors.accent, fontSize: 12, fontWeight: "600", flexShrink: 1 },
  evidence: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  stackedEvidence: { gap: 8 },
  period: {
    flexBasis: "46%",
    flexGrow: 1,
    minWidth: 0,
    padding: 9,
    borderRadius: 10,
    backgroundColor: colors.surfaceSecondary,
    gap: 3,
  },
  periodCaption: { color: colors.textSecondary, fontSize: 12 },
  stackedPeriod: { flexBasis: "auto", flexGrow: 0 },
  periodValue: {
    color: colors.text,
    fontSize: 17,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
});
