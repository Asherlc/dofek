# Device Diagnostics Implementation Plan

> For agentic workers, follow the approved design and implement the assigned task using the test-driven development workflow. Work sequentially in the existing branch through Paseo's Implementer profile.

**Goal**  Show the day's heart-rate and motion coverage by device in web and iOS Settings → Data Sources.

**Architecture**  Preserve device type on accepted motion events. Use the existing ClickHouse sink and fences for a narrow six-axis identity projection. Serve server-authored coverage from current sensor evidence and render it on both clients.

**Tech stack**  Redpanda, ClickHouse, TypeScript, tRPC, TanStack Router, Expo Router, Vitest.

**Spec**  [Device Diagnostics](../specs/2026-12-03-device-diagnostics-design.md).

## Constraints and review focus

- Keep provider, event ID, generation, and access scope stable. Reuse existing provider and account data deletion. Require real-engine tests for corrections, replay, generation fences, and account isolation.
- Bound sample reads to a user's selected date. Measure the high-rate case and retain a compact read path. Compare elapsed minutes in UTC between two local midnights to handle 23- and 25-hour days.
- Retain older queryable samples. Archive-only unknowns stay distinct from no samples. Count positive evidence from any covered motion path even if another path has unavailable historical coverage.
- Use verified device identity for cross-provider WHOOP pairing. Preserve provider attribution and avoid exposing opaque device keys as labels.
- Run tests without watch mode and review each task before continuing. Commit verified chunks and push each commit to the existing upstream. Historical archive replay and production deployment are separate work.

## Task 1. Preserve motion device provenance

**Files**  `packages/server/src/repositories/inertial-measurement-unit-sync-repository.ts` and `packages/server/src/routers/inertial-measurement-unit-sync.test.ts`.

- [ ] Add a regression to the existing `pushSamples` event publication tests. A `whoop` upload must publish `metadata.motionDeviceType === "whoop"` on the `imu` row and retain its `apple_motion` provider, device, identity and vector. Cover an `apple_watch` `accel` upload too. Run `rtk pnpm exec vitest run --project unit packages/server/src/routers/inertial-measurement-unit-sync.test.ts` and observe the new assertions fail.
- [ ] Preserve recognized `deviceType` values `whoop`, `apple_watch`, and `iphone` as `metadata.motionDeviceType` on both motion channels in `insertBatch`. Keep accepting older or unknown uploader types. Leave the event unchanged when its type is unknown. Retain existing raw payloads and ID construction. Rerun the same tests and pass targeted lint. Lead reviews and commits.

## Task 2. Persist six-axis evidence with deletion and replay

**Files**  `src/metric-stream/clickhouse-{sink,table}.ts`, native bootstrap, the next ClickHouse migration, and existing sink, provider deletion, and erasure suites.

- [ ] Prove on ClickHouse that a six-axis upload produces a current evidence row without a vector, an identical retry yields one identity, and deleting one of two samples in a minute leaves only the other sample. Replay the deleted sample and apply an older provider generation. Verify both stay invisible. Exercise account-fenced writes and account deletion ownership on the evidence table. Capture failing tests before changing ingestion.
- [ ] Store narrow six-axis evidence in `ingest.motion_sample_evidence`. Use the existing event ID, user, provider, generation, scope fields, times, version and optional device provenance. Define schema through the native bootstrap and ClickHouse migration. Use the sink's shared row routing and delete-scope application for both targets before acknowledging a delete. Retain non-motion sink counts and metric stream consumer contracts. Reuse the provider generation fence on reads and include the evidence in bounded provider cleanup and the managed account erasure contract.
- [ ] Run the sink and erasure integration tests against the workspace ClickHouse. Measure a full device day at 50 samples per second and confirm storage and single-day scans read evidence without raw vectors. Lead reviews actual diff and measured results before proceeding.

## Task 3. Serve a single local day

**Files**  New `packages/server/src/repositories/device-diagnostics-repository.ts`, `packages/server/src/routers/device-diagnostics.ts`, `packages/server/src/router.ts`, and colocated tests.

- [ ] Add real-engine coverage for two overlapping devices, a disconnected source still visible after its last sample, a date before first evidence, unknown history for archive-only hours, delayed processing, corrections, and rows from a second account. Add tests for both daylight saving time transitions and future intervals. Verify missing feature failures first.
- [ ] Expose signed-in `deviceDiagnostics.dailyCoverage({ date })`. Return `date`, `timeZone`, `dayStart`, `dayEnd`, and source tracks. Each track has a stable key, display device and provider, signal (`heartRate` or `motion`), and contiguous half-open intervals (`start`, `end`, `status`, `processedFrom`, `processedThrough`). Statuses are `recorded`, `noSamples`, `unavailable`, and `future`. Return UTC ISO timestamps and use a date schema that rejects impossible and future calendar days. Filter to the account's accessible history. Build intervals and bounds on the server.
- [ ] Resolve replacement winners before checking validity, then combine provider/device/signal minute evidence. Within an interval return the range of known processing times. Group WHOOP's motion and Bluetooth heart rate by matching verified device ID while retaining the providers on the tracks. Track source eligibility using surviving indexed evidence dated on or before the requested date. Only query indexed samples on the selected day for minute detail. A six-axis absence is unknown before the relevant device's evidence path starts. Add a compact source or minute read model if a representative indexed query cannot meet the page budget without scanning substantial history. Capture latency and rows read on a representative fixture.
- [ ] Run the router and real-engine repository tests, lead review, and commit.

## Task 4. Render on web and iOS

**Files**  Web Settings data sources and a new `/settings/device-diagnostics` route, mobile `app/settings.tsx` and `app/device-diagnostics.tsx`, and platform timeline components, tests and stories.

- [ ] Test the Settings entry on both platforms, date changes, and interval selection showing the processing range. Cover loading, error with stale data, empty results, unavailable motion, and a timeline with overlapping sources. Verify the tests fail first.
- [ ] Add the Settings entry and reusable accessible timelines. Use a full-day axis, a date picker and previous/next/today navigation. Keep future time distinct and show the status legend. Format server timestamps in the selected zone. Use platform-native controls for keyboard and touch. Include a text path to interval details for assistive technology. Preserve existing measurements and Bluetooth device management routes.
- [ ] Run focused web and iOS tests, and visually review both Storybook stories. Lead reviews the actual screens, route generation, and test evidence before committing.

## Task 5. Qualify the branch

- [ ] Update active app and ingestion docs for the new page and evidence boundary. Run `rtk pnpm lint`, `rtk pnpm --recursive --include-workspace-root --if-present typecheck`, relevant unit and mobile suites without watch mode, and database integration tests. Apply the workspace migration using the repository's migration command.
- [ ] Independently review the complete diff against the approved design. Resolve findings, confirm the final branch was pushed and check required CI if a pull request exists. Report the local verification and any remaining launch or archive limitations.
