import { formatDateShort, formatDateYmdInTimeZone } from "@dofek/format/format";
import {
  dashboardFindingCard,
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

const iconTones = {
  danger: "bg-rose-400/15 text-rose-700 dark:text-rose-300",
  orange: "bg-orange-400/15 text-orange-800 dark:text-orange-300",
  blue: "bg-sky-400/15 text-sky-800 dark:text-sky-300",
  purple: "bg-violet-400/15 text-violet-800 dark:text-violet-300",
  accent: "bg-accent/10 text-accent",
};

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
      className={evaluation ? "@container space-y-5" : "space-y-2"}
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
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-muted">{section.title}</h3>
              {section.title === "Overnight" ? (
                <div className="flex items-center gap-2 text-xs text-muted">
                  <span className="size-2 rounded-full bg-amber-500" /> Reading{" "}
                  <span className="ml-2 h-3 w-0.5 bg-muted" /> Typical
                </div>
              ) : null}
            </div>
          ) : null}
          <div
            className={
              section.title === "Overnight"
                ? "grid items-start gap-3 grid-cols-[repeat(auto-fit,minmax(min(100%,9.75rem),1fr))] @min-[44rem]:grid-cols-[repeat(auto-fit,minmax(20%,1fr))]"
                : section.title === "Recent changes"
                  ? "grid items-start gap-3 grid-cols-[repeat(auto-fit,minmax(min(100%,22rem),1fr))]"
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
              const card = evaluation
                ? dashboardFindingCard(group, units, locale, evaluationDate)
                : null;
              if (card) {
                return (
                  <article
                    key={group.key}
                    aria-label={card.title}
                    className="flex min-w-0 flex-col rounded-2xl border border-border bg-surface-solid px-3 pt-4 shadow-sm @min-[44rem]:px-5"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`grid size-8 place-items-center rounded-xl ${iconTones[card.icon.tone]}`}
                      >
                        <svg
                          aria-hidden="true"
                          width="19"
                          height="19"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          fill="none"
                          strokeWidth="1.7"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <path d={card.icon.path} />
                        </svg>
                      </span>
                      {card.delta ? (
                        <span className="ml-auto rounded-lg bg-amber-400/15 px-2 py-1 text-xs font-semibold tabular-nums text-amber-900 dark:text-amber-200">
                          <span className="sr-only">{card.changeLabel}</span>
                          <span aria-hidden="true">
                            {card.delta.direction === "up"
                              ? "↑ "
                              : card.delta.direction === "down"
                                ? "↓ "
                                : null}
                            {card.delta.value} {card.delta.unit}
                          </span>
                        </span>
                      ) : null}
                      {card.periods ? (
                        <h4 className="text-sm font-semibold">{card.title}</h4>
                      ) : null}
                    </div>
                    {!card.periods ? (
                      <h4 className="mt-3 min-h-10 text-sm font-medium text-muted @min-[54rem]:min-h-5">
                        {card.title}
                      </h4>
                    ) : null}
                    <p className="flex flex-wrap items-baseline gap-x-1 pt-2">
                      <span className="text-3xl font-semibold tracking-tight text-foreground tabular-nums">
                        {card.value}
                      </span>
                      <span className="text-base font-medium text-muted">{card.unit}</span>
                    </p>
                    <p className="mt-1 text-[13px] text-muted tabular-nums">{card.context}</p>
                    {card.position != null ? (
                      <div
                        aria-hidden="true"
                        className="mx-1 my-4 h-1 rounded-full bg-border-strong relative"
                      >
                        <span
                          className="absolute h-full bg-amber-500/50"
                          style={{
                            left: `${Math.min(card.position, 50)}%`,
                            width: `${Math.abs(card.position - 50)}%`,
                          }}
                        />
                        <span className="absolute left-1/2 -top-1 h-3 w-0.5 bg-muted" />
                        <span
                          className="absolute top-1/2 size-2.5 -translate-1/2 rounded-full bg-amber-500 ring-2 ring-surface-solid"
                          style={{ left: `${card.position}%` }}
                        />
                      </div>
                    ) : null}
                    <details className="group/comparison mt-2 border-t border-border">
                      <summary
                        aria-label={card.label}
                        className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-sm text-[13px] font-semibold text-accent marker:content-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden"
                      >
                        {card.action}
                        <span
                          aria-hidden="true"
                          className="mr-1 size-2 rotate-45 border-r border-b transition-transform group-open/comparison:rotate-225"
                        />
                      </summary>
                      <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-2 pb-3">
                        {card.evidence.map((period) => (
                          <div key={period.range} className="min-w-0 rounded-xl bg-page p-2.5">
                            <dt className="text-xs text-muted">{period.range}</dt>
                            <dd className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                              {period.value}
                              <span className="block text-xs font-normal text-muted">
                                {period.count}
                              </span>
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </details>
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
