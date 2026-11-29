# Health Monitor sleep duration

The approved dashboard card shows last night’s recorded time asleep in hours and minutes on web and iOS. It compares that reading with the prior 30 nights and shows “No sleep recorded for last night” when the reading is absent, unless an active or failed sleep sync supplies its own status message. The card uses the existing Health Monitor tile and Details disclosure.

## 1. Serve the sleep duration status

- Add a regression through `dailyMetrics.trends` first. Use a real ClickHouse sleep episode store. Cover the requested wake date, exclusion of the current night and out-of-window nights from the baseline, and a missing current night with prior observations. Exercise wake-date attribution, naps, and limited access where the fixture can do so without duplication.
- Add `sleep_duration` to `healthMetricKeySchema`. Make `dailyMetrics.trends` accept an optional `includeSleepDuration` input using `selectedChartCustomRangeQuery` and the existing date-range schema. Scope cached responses by access window. Keep the existing response shape and defaults. Only the dashboard opts in.
- Reuse `listSleepEpisodes` for the inclusive range from `endDate - 30` through `endDate`, aligned to the dashboard’s profile timezone and existing access window. Exclude unfinished candidates and candidates without time-asleep evidence before canonical episode selection for this caller. Group completed non-nap episodes by local wake date and use the longest known time asleep per date. Share the Sleep page’s asleep-stage calculation for Apple Health, and apply it to Fitbit for this card because its stored elapsed duration includes awake time. Keep unknown duration distinct from zero.
- Use the current wake date for the reading and prior dates for the mean and sample standard deviation. Reuse the neutral Health Monitor status rules and require at least three prior observations with variation to classify. Use the shared duration formatter for the reading and baseline. Include the prior 30-night range in Details and show the approved missing text even without prior observations. Keep sleep processing messages and access restrictions in force.

## 2. Render on both dashboards

- Add failing regression tests to `Dashboard.test.tsx` and the iOS Overview route test for the requested query input and card behavior. Pass `includeSleepDuration: true` to the trends query in both routes and reuse the existing rendering. Update the Health Monitor stories or dashboard story fixtures to show the duration card, including the iOS exact query key.
- Retain existing same-date refresh behavior and other iOS Health Monitor cards during a date change. Omit Sleep Duration while the iOS query supplies data from the previous date key or waits for its first fresh result after mounting. Keep the opted-in query out of persistence and copy only ordinary trends, with the Sleep Duration row omitted, into the date-keyed cache for offline use. Use any trends cached for the same date by an earlier app version as a placeholder until the opted-in query returns data. Update the package documentation and verify that recorded and missing readings render in the existing tile. Keep Body and Recovery scoped to their existing cards.

## 3. Review and verify

- Review the whole change for scope, both app surfaces, access boundaries, provider evidence, and compatibility. Observe failures before edits and passing targeted server integration, web unit, and mobile tests afterward.
- Run `pnpm lint`, `pnpm --recursive --include-workspace-root --if-present typecheck`, and the relevant noninteractive tests before push. Inspect the visual story where supported. Commit and push the verified branch.
