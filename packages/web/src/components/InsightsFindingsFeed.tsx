import { formatDateShort, formatDateYmdInTimeZone } from "@dofek/format/format";
import {
  formatFindingCard,
  formatFindingDetail,
  formatFindingTitle,
  groupInsightFindings,
  sectionInsightFindings,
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
  evaluation,
}: {
  findings: readonly Finding[];
  units: UnitConverter;
  emptyLabel?: string;
  showEmpty?: boolean;
  locale?: string;
  evaluation?: { evaluatedAt: string; timezone: string };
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
  const evaluationDate = evaluation
    ? formatDateYmdInTimeZone(evaluation.evaluatedAt, evaluation.timezone)
    : undefined;
  return (
    <section
      aria-label="Current findings"
      aria-live="polite"
      className={evaluation ? "space-y-4" : "space-y-2"}
    >
      {evaluationDate ? (
        <header className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-2xl font-semibold tracking-tight text-foreground">
            Current findings
          </h2>
          <time dateTime={evaluationDate} className="text-sm text-muted">
            As of {formatDateShort(evaluationDate, { locale, timeZone: "UTC" })}
          </time>
        </header>
      ) : null}
      {sectionInsightFindings(groups, Boolean(evaluation)).map((section) => (
        <div key={section.key} className="space-y-2">
          {section.title ? (
            <h3 className="text-sm font-semibold text-muted">{section.title}</h3>
          ) : null}
          <div
            className={
              section.title === "Overnight"
                ? "grid grid-cols-1 gap-2 min-[380px]:grid-cols-2"
                : section.title === "Body trends"
                  ? "grid grid-cols-1 items-start gap-2 sm:grid-cols-2"
                  : undefined
            }
          >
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
              const onlyFinding = group.findings[0];
              const card =
                evaluation && !showMethod && onlyFinding
                  ? formatFindingCard(onlyFinding, units, locale, evaluationDate)
                  : null;
              if (card) {
                return (
                  <article
                    key={group.key}
                    aria-label={group.title}
                    className="min-w-0 rounded-2xl border border-border bg-surface-solid p-4 shadow-sm"
                  >
                    <div className="flex items-center gap-2">
                      {card.direction ? (
                        <span
                          aria-hidden="true"
                          className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent/10 text-accent"
                        >
                          {card.direction === "up" ? "↑" : "↓"}
                        </span>
                      ) : null}
                      <h4 className="text-sm font-semibold text-foreground">{group.title}</h4>
                    </div>
                    <p className="mt-2 flex flex-wrap items-baseline gap-x-1.5">
                      <span className="text-3xl font-semibold tracking-tight text-foreground tabular-nums">
                        {card.value}
                      </span>
                      <span className="text-sm font-medium text-muted">{card.unit}</span>
                    </p>
                    <p className="mt-1 text-sm text-muted">{card.context}</p>
                    {card.periods ? (
                      <details className="group/comparison mt-3 border-t border-border">
                        <summary
                          aria-label={`View comparison for ${group.title}`}
                          className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-sm text-sm font-semibold text-accent marker:content-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden"
                        >
                          View comparison
                          <span
                            aria-hidden="true"
                            className="mr-1 size-2 rotate-45 border-r border-b transition-transform group-open/comparison:rotate-225"
                          />
                        </summary>
                        <dl className="grid grid-cols-2 gap-2">
                          {card.periods.map((period) => (
                            <div key={period.range} className="min-w-0 rounded-xl bg-page p-2.5">
                              <dt className="text-xs text-muted">{period.range}</dt>
                              <dd className="mt-1 text-base font-semibold text-foreground tabular-nums">
                                {period.value}
                                <span className="block text-xs font-normal text-muted">
                                  {period.count}
                                </span>
                              </dd>
                            </div>
                          ))}
                        </dl>
                      </details>
                    ) : null}
                  </article>
                );
              }
              const Heading = section.title ? "h4" : "h3";
              return (
                <article
                  key={group.key}
                  aria-label={group.title}
                  className="space-y-1 rounded-lg bg-surface p-3"
                >
                  <Heading className="font-medium">{group.title}</Heading>
                  <ul className="space-y-1 text-sm text-muted">
                    {group.findings.map((finding) => (
                      <li key={finding.id}>
                        {showMethod ? (
                          <span className="font-medium text-foreground">
                            {methodLabel(finding)}:{" "}
                          </span>
                        ) : null}
                        {formatFindingDetail(finding, locale, units)}
                      </li>
                    ))}
                  </ul>
                </article>
              );
            })}
          </div>
        </div>
      ))}
    </section>
  );
}
