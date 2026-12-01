# Findings Card Implementation Plan

**Goal** — Apply the approved dashboard Findings design to web and iOS.

**Design** — [Paseo Canvas artboards](../../../design/insights-findings/design.json) for [web](../../../design/insights-findings/web.html) and [iOS](../../../design/insights-findings/ios.html).

## Scope and acceptance

- Show a visible Current findings heading on the dashboard and an “As of” date from the API evaluation time in the account timezone. Show Overnight and Body trends headings only when the relevant cards exist. Preserve the order within groups and the position of the first group. Keep chart detail feeds, qualification, and queries on their existing paths.
- Overnight cards highlight the reading and its usual value. Show the observed date when it differs from the feed date, or when the feed date is absent. Treat HRV, resting heart rate, and respiratory rate as overnight readings. Preserve both method labels and values when two methods qualify for a metric. Preserve the existing content for sleep, climbing, strength, other daily metrics, and readings with missing evidence.
- Body cards highlight the signed change and recent value, using the metric or imperial unit preference. Use percentage points for change in body fat. The collapsed view identifies the recent period with its supplied dates. The comparison disclosure shows both period ranges, typical values, and counts. Start collapsed on both platforms. Use named controls, visible focus on web, and expanded accessibility state on iOS. [WAI disclosure pattern](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/)
- Use existing theme colors and surface styles. Use two columns where card titles and values fit. Stack body trends on phones and collapse overnight to one column for constrained width or larger native text. Keep all content readable with text scaling and preserve empty and error behavior.

## Execution order

1. Add failing tests in the shared formatter and both `InsightsFindingsFeed.test.tsx` suites before production edits. Cover the structured reading and unit-aware trend, comparison toggle, overnight and body grouping, and existing multiple-method, empty, sleep, climbing, and strength behavior. Check that the dashboard passes the API timestamp and timezone and category detail calls keep their current presentation.
2. Extend `packages/format/src/insights-findings.ts` with shared presentation for supported cards and the shared section grouping. Reuse the existing formatters and server-provided values, change and direction evidence. Keep the existing `formatFindingDetail` output for other uses. Derive labels and rendering order only. Pass evaluation time and timezone to the feed from the web dashboard and native Overview. Keep shared fixtures and both feed stories current.
3. Implement layouts inside the existing web and mobile feed components. Use a native HTML disclosure on web and a pressable disclosure with `accessibilityState.expanded` on iOS. Use the existing theme and responsive layout primitives. Preserve strength navigation and late-query behavior. Run the same focused tests after implementation and record the green results.
4. Open the implemented web Storybook story in Paseo and check the layout at narrow and wide widths, then exercise the disclosure. Run both component suites, lint, all workspace typechecks, and changed tests. Review the full diff against the approved artboards. Record what could be verified on each platform, commit, and push.

## Verification

The four new presentation and disclosure tests failed before the change. The final affected suite passed 343 tests. Repository lint, workspace typechecks, and both Storybook builds passed. Independent review led to stronger iOS disclosure contrast and stacked comparisons at larger text sizes.

Paseo rendered the actual web and React Native Web components from local bundles after the Storybook preview failed to fetch assets through its browser connection. Review covered desktop and phone widths and both disclosures. The iOS visual check used React Native Web.
