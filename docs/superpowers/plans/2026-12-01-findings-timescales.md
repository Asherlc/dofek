# Findings Timescales Implementation Plan

> **For the implementer:** Follow the test-driven development skill and record the failing and passing commands for each task. Use the current workspace and branch. The lead reviews the diff and handles the commit and push.

**Goal** — Surface sustained weight and body-fat changes through the same detector in Insights Findings.

**Architecture** — Read dated canonical measurements through the existing ClickHouse reader. Evaluate coverage, direction, and historical variation in one server function, then pass typed trend evidence to the shared formatter.

**Tech stack** — TypeScript, Zod, `simple-statistics`, existing date and unit helpers, Vitest.

**Spec** — [Timescales for Insights findings](../specs/2026-12-01-findings-timescales-design.md).

## Global constraints

- Apply the change to weight and body-fat Findings. Keep the existing weight-goal intent, account timezone, and access rules. Preserve existing chart, status card, recovery, and steps behavior.
- Use observed dates and one value per date from the canonical source. Avoid new queries, dependencies, persistence, or platform-specific detectors.
- Keep stable finding IDs and additive response changes so released clients can still display the cards.

## Initial settings and calibration

Use the latest 14 local dates including the evaluation date and four preceding non-overlapping windows of 14 dates each. Require at least three actual measurements in each half of a comparable window, and at least three comparable baseline windows. Require the entire 70-day access window. Use the median of the eligible baseline medians and three times their unscaled median absolute deviation as the variation threshold. Round the absolute median shift and the larger of the variation threshold and metric floor to four decimal places before comparison. The rounded shift must meet or exceed the rounded threshold. The initial floors are 1 kg and 1 percentage point. Both recent half-window medians must be strictly on the indicated side of the baseline. These floors and the multiplier are product defaults.

A synthetic replay used 224 daily observations with repeating daily and weekly variation. Both 14- and 28-day candidates yielded zero episodes in the stable and one-off spike cases. Both yielded one episode for a sustained shift. The first detection was on observation 8 after the change for 14 days and on observation 15 for 28 days. The Dofek connector required reauthentication, so real-history calibration remains unverified. The shorter default is provisional.

## Task 1 — Evaluate observed body trends

- [x] Update `packages/server/src/services/insights-findings.test.ts` first. Replace single-reading expectations with no finding for an isolated spike and stale or sparse data. Add qualifying upward and downward shifts across both metrics, opposite-direction halves, an exact-floor case and a case below the floor, an otherwise meaningful change within historical variation, an access window one day short, and suppression for goal-aligned weight movement. Assert exact window dates and eligible measurement counts in a qualifying case.
- [x] Run `rtk proxy pnpm exec vitest run --project unit packages/server/src/services/insights-findings.test.ts` and record the expected assertions that fail under the current code.
- [x] Add `packages/server/src/services/body-trend-finding.ts` with a single evaluator for dated finite values, evaluation date, and minimum change. Use `shiftDateYmd`, `median`, and `medianAbsoluteDeviation`. Return recent and baseline evidence with date bounds, medians, observation counts and a signed change, or null. Reuse the evaluator for weight and body fat.
- [x] Update `packages/server/src/services/insights-findings.ts` to read weight through `fetchBodyWeightRows` and body fat through `fetchBodyCompRows`, with the same bounded history. Check full date access before reading. Apply `resolveWeightGoalIntent` to the comparison medians and suppress goal-aligned weight changes. Verify that standalone body-fat readings qualify when weight is missing.
- [x] Add optional typed `trend` evidence to `baseline_deviation` in `packages/server/src/contracts/insights-findings.ts`. Keep legacy required fields for shipped clients. Set `value` and `baselineMean` to the corresponding trend medians, leave observation date and single-reading deviation fields null, and use `notable_deviation`. Supply the existing intent value. Cover the additive evidence in `packages/server/src/contracts/insights-findings.test.ts`.
- [x] Run the service and contract unit tests and verify recovery and sleep results still pass.

The first service and contract run had seven failures covering trend evidence, threshold and count assertions, goal suppression, and the detector's data read. The final focused run passed all 27 tests. The isolated-spike regression also failed against the original detector and passed against the shared evaluator.

## Task 2 — Display the comparison

- [x] Add failing formatter tests in `packages/format/src/insights-findings.test.ts` and cover rendering the finding on web and mobile in their `InsightsFindingsFeed.test.tsx` files. Include imperial weight and body-fat change in percentage points.
- [x] Extend `packages/format/src/insights-findings.ts` with optional trend evidence on the existing finding type. Render its two periods, medians and signed change using shared date and weight formatters. Preserve the existing wording for findings without trend evidence. Use one shared fixture for the two clients and show it in the existing feed stories.
- [x] Verify the fixture renders on both clients and run the affected unit and mobile suites. Document the behavior and calibration limits in `packages/server/README.md`.

Before implementation, two formatter/web assertions and one mobile feed assertion failed. The same suites subsequently passed all 16 formatter/web tests and all five mobile feed tests.

## Task 3 — Verify and push

- [x] Run `rtk proxy pnpm lint`, `rtk proxy pnpm --recursive --include-workspace-root --if-present typecheck`, and `rtk proxy pnpm test:changed`. If any check fails, record the failing step and determine whether it is caused by this branch. Check both client diffs and compare the whole change with the approved spec.
- [x] Review the full diff for scope and legacy compatibility, resolve material issues, and record test evidence.

The independent review verified compatibility and identified missing standalone body-fat coverage, a decimal floor boundary, a sparse-data fixture, and locale-specific date labels. The revised branch passed 339 affected tests and all workspace typechecks. The full unit and mobile run before those review fixes passed 27,461 tests.
