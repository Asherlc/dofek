import {
  formatFindingDetail,
  formatFindingTitle,
  groupInsightFindings,
} from "@dofek/format/insights-findings";
import type { UnitConverter } from "@dofek/format/units";
import { Link } from "@tanstack/react-router";
import type { AppRouterOutputs } from "dofek-server/router";
import { strengthEvidenceSummary, strengthHeadline } from "../lib/training-progression.ts";
import { StrengthProgressionEvidence } from "./StrengthProgressionEvidence.tsx";
import { TrainingProgressionStatusCard } from "./TrainingProgressionStatusCard.tsx";

type Finding = AppRouterOutputs["insights"]["findings"]["findings"][number];

/** Distinguish two server methods that measure the same metric. */
function methodLabel(finding: Finding): string {
  if (finding.kind === "daily_anomaly") return "Daily check";
  if (finding.kind === "baseline_deviation") return "Health status";
  return formatFindingTitle(finding);
}

/**
 * All current findings in one accessible feed. The server decides what
 * qualifies; each client decides only how to phrase and arrange the evidence.
 */
export function InsightsFindingsFeed({
  findings,
  units,
  emptyLabel = "No current findings.",
  showEmpty = true,
  locale,
}: {
  findings: readonly Finding[];
  units: UnitConverter;
  emptyLabel?: string;
  showEmpty?: boolean;
  locale?: string;
}) {
  const groups = groupInsightFindings(findings);
  if (groups.length === 0) {
    return showEmpty ? (
      <section
        aria-label="Current findings"
        className="rounded-lg bg-surface p-3 text-sm text-muted"
      >
        {emptyLabel}
      </section>
    ) : null;
  }
  return (
    <section aria-label="Current findings" aria-live="polite" className="space-y-2">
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
              details={<StrengthProgressionEvidence row={strength.evidence} />}
              action={
                <Link to="/training/strength" className="text-accent">
                  Open Strength
                </Link>
              }
            />
          );
        }
        const showMethod = group.findings.length > 1;
        return (
          <article
            key={group.key}
            aria-label={group.title}
            className="space-y-1 rounded-lg bg-surface p-3"
          >
            <h3 className="font-medium">{group.title}</h3>
            <ul className="space-y-1 text-sm text-muted">
              {group.findings.map((finding) => (
                <li key={finding.id}>
                  {showMethod ? (
                    <span className="font-medium text-foreground">{methodLabel(finding)}: </span>
                  ) : null}
                  {formatFindingDetail(finding, locale, units)}
                </li>
              ))}
            </ul>
          </article>
        );
      })}
    </section>
  );
}
