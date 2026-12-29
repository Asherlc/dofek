# Activity Sensor Rotation Implementation Plan

> **For agentic workers:** Execute sequentially in this existing worktree using Paseo's Implementer profile. Do not delegate recursively. Report architectural uncertainty to the lead.

**Goal:** Show the rotation of recorded sensor devices on web and mobile activity details when motion data is present.

**Approved design:** The user approved a Sensor rotation panel with a device selector, 3D orientation preview, timeline scrubbing/playback, recorded orientation when available, estimated orientation from accelerometer/gyroscope otherwise, and tilt only for acceleration-only recordings. Estimates must disclose heading drift. This document records that approved scope and the lead's implementation decisions; no branch changes are authorized.

**Architecture:** Add an incremental per-device motion projection because existing scalar projections explicitly exclude vectors. Read it through a protected, activity-authorized endpoint. Compute only a bounded replay window on the server and return display-ready orientation frames, angles, and SVG polygon geometry; clients control time and draw these frames. Preserve source records, distinct devices, missing data, and deletion semantics.

**Tech stack:** Existing dbt/ClickHouse, TypeScript/Zod/tRPC, React, React Native and SVG. No new rendering framework or dependencies.

## Global constraints

- Follow README, AGENTS, development/test/storage policies; commands start with `rtk`, pnpm only, tests terminate.
- Remain on `add-imu-rotation-activity-detail`. No branch switching, rebase, deployment, or production data operations.
- Test first; record the observed failing command and passing command for each task.
- Server computes measurements and orientation; clients render supplied results. No raw stream reads in serving code.
- Keep every device that can initialize an orientation or tilt from its recorded samples. A gyroscope-only source has no initial pose. Deduplicate revisions/overlap within the same physical-source identity. Unknown device IDs remain provider-scoped, explicitly unknown.
- Never join unrelated attached activity samples solely by timestamp: allow continuous unattached samples inside the owned activity window, plus attached samples from its member activities only. Filter the user and access window before reading motion.
- Normalize units based on current ingestion contracts: `imu` is acceleration g followed by angular rate rad/s; `accel` is g; Zepp `accelerometer` is cm/s², `gyroscope` is deg/s; `orientation` is [w,x,y,z]. Unknown metadata units are unsupported, not guessed.
- Estimates use the start of a bounded replay window as their reference. Do not bridge gaps, integrate across zero or negative intervals, or pass zero or invalid quaternions through.
- Replay windows are 30 seconds, no more than 20,000 input rows per selected device/window and no more than 301 output frames (10 fps). Over-budget input fails explicitly, never silently truncates. Scrubbing requests a new window. Recorded orientation retains its source reference; estimate state resets at gaps and window boundaries.
- Prefer recorded orientation per frame when present; otherwise use gyro quaternion integration initialized from acceleration tilt. Acceleration-only frames show tilt with heading unavailable. This is a visualization estimate, not a calibrated body motion measurement.
- New incremental models are for missing vector functionality, not an unproven performance optimization. Do not change existing scalar models, their grain, or provider ingestion.
- Preserve cached content during background fetch, show errors distinctly, and hide the rotation panel after successful no-data discovery. Include component stories and focused interaction tests on both clients.
- All new commits must be pushed immediately after commit; complete pre-push checks before committing application code.

## Review focus

1. Another user's activity, expired access, removed activities, attached samples from another workout: no disclosure.
2. Two devices with simultaneous readings: independent identity, selection and replay; never combined into one pose.
3. Source revisions/tombstones and late arrivals: current version wins before filtering deletion or malformed vectors. The motion table's sort fields are part of the deterministic stream ID or derived from those fields. Changing channel, provider, owner, or timestamp produces a new ID.
4. Invalid vectors, sparse asynchronous acceleration/gyro, differing units and timestamps: explicit unsupported/gap behavior without invented headings.
5. Changing activity/device/window during playback or refetch: reset selection safely, clear timers, avoid stale poses, keep valid cached data.

## Task 1: Authorized per-device motion replay

**Files/responsibilities:**
- New `analytics/models/read_models/sensor_motion_sample.sql`: incremental normalized vector projection, independent per-device grain and source identity, canonical latest/deletion handling.
- New `src/db/clickhouse-motion-sample.ts` and next numbered ClickHouse migration: schema-only table creation if bootstrap/deployment requires it; register with the existing bootstrap rather than a parallel setup.
- Modify `src/processing/dataset-contracts.ts` and `src/processing/analytics-microbatch-bounds.ts` plus their tests: include motion in standard production builds and bounded source start discovery. Reuse existing microbatch lifecycle.
- New `packages/server/src/contracts/activity-sensor-rotation.ts`: request and response schemas. Clients infer the response types from the existing server router export.
- New `packages/server/src/repositories/activity-sensor-rotation-repository.ts`: owned activity/window resolution, device inventory, bounded per-device projection queries, output construction.
- New `packages/server/src/services/sensor-rotation.ts`: bounded normalization, quaternion operations and SVG cuboid projection. Estimate rotation with gyroscope integration initialized from acceleration tilt.
- New `packages/server/src/routers/activity-sensor-rotation.ts`, registered in `packages/server/src/router.ts`: protected `activitySensorRotation.devices` and `.replay` endpoints. Reuse ActivityRepository and access-window checks on every request. Keep the bounded replay in the clients' query cache without persisting it to disk.
- Colocated unit tests, real ClickHouse integration tests, and router authorization tests. Follow existing integration fixtures/renderers rather than creating a testing framework.

**Interfaces:** Inventory consumes `{id: activity UUID}` and returns available source/device IDs and readable labels plus activity-relative bounds. Replay consumes `{id, sourceId, offsetSeconds}` and returns window bounds, time-stamped frames with nullable pose, pose method, nullable heading, roll/pitch degrees, and draw-ready SVG polygons. Both clients use the pose method to show the heading limitation for estimates. Use the same Zod-inferred contract on both clients. Source ID must unambiguously encode provider/device without delimiter collisions. A null device remains distinct from every real string.

- [x] Reproduce absent motion projection with ClickHouse tests for vector preservation, separate devices, revisions, tombstones and late rows.
- [x] Implement the model and production/bootstrap registration. Execute the scheduled dbt model in the integration fixture.
- [x] Test a 90-degree recorded orientation, 90-degree gyro rotation, tilt without heading, invalid vectors, asynchronous readings and gaps. Observe the test fail before adding the rotation service.
- [x] Implement bounded pose computation and benchmark a window of 20,000 readings.
- [x] Test ownership, access windows, activity member filtering and separate devices. Observe the repository test fail before implementing the SQL.
- [x] Implement protected inventory and replay with Zod result validation and parameterized ClickHouse queries.
- [x] Review the data path and pass focused unit and integration tests.

## Task 2: Web and mobile rotation panels

**Files/responsibilities:**
- New `packages/web/src/components/ActivitySensorRotation.tsx` and `packages/mobile/components/activity/ActivitySensorRotation.tsx`: query-backed panel, source selection, 3D polygon preview, accessible timeline and playback/window controls.
- Colocated stories, tests and fixture files for both panels.
- Modify `packages/web/src/pages/ActivityDetailPage.tsx` and `packages/mobile/app/activity/[id].tsx` (verify actual mobile route name before editing): mount keyed panels only for an owned loaded activity, independent of other charts. Update relevant route tests/mocks.

**Interfaces:** Consume Task 1's exact endpoint and response types. Render SVG geometry from the server; choose a frame by its timestamp for rendering. Time arithmetic for playback and formatting are presentation concerns; never calculate sensor metrics on clients.

- [x] Observe the new component suites fail before implementation. Cover empty inventory, errors, device and window selection, playback gaps and timer cleanup.
- [x] Implement matching panels. Draw the cuboid with distinguishable faces and display pitch, roll and heading. Label estimated rotation and tilt-only data.
- [x] Add stories for recorded and tilt data with device selection, estimated rotation, loading, empty inventory and errors.
- [x] Pass focused web and mobile tests and both activity detail regression suites.
- [x] Inspect web and mobile Storybook in Paseo. Native runtime and physical sensors were outside these fixture checks.

## Task 3: Whole-change review and delivery

- [x] Review the full diff separately from implementation for authorization, units, model lifecycle, boundedness, math, playback gaps and parity. The lead completed a self-review because the implementer did not complete an independent review.
- [x] Pass full lint, workspace typechecks, focused unit and mobile suites, and real-engine integration tests. Reuse prior unchanged successful results.
- [x] Update package READMEs with feature behavior and replay limitations. Record verification and remaining limitations here.
- [ ] Commit meaningful passing chunks, push every commit immediately, and check resulting CI. Do not open a PR or merge unless requested.
- [ ] Report what changed, actual checks, material limitations and a short retrospective.

## Primary references

- Existing ingestion contracts: `packages/server/src/repositories/inertial-measurement-unit-sync-repository.ts`, `whoop-ble-sync-repository.ts`, `packages/server/src/routes/ingest-zos-imu.ts`, and `packages/mobile/modules/whoop-ble/ios/WhoopBleFrameParser.swift`.
- Quaternion orientation/gyro integration reference: https://github.com/xioTechnologies/Fusion . Gyroscope/acceleration estimates lack a stable absolute heading without a heading reference.
- ClickHouse latest-row semantics: https://clickhouse.com/docs/engines/table-engines/mergetree-family/replacingmergetree .

## Verification evidence

The new rotation service, repository and client suites initially failed because their modules did not exist. After implementation, the focused server and analytics unit tier passed 114 tests, including seven rotation tests. The activity detail and client rotation suites passed 180 tests. The three real ClickHouse suites passed nine tests, including a dbt build with a motion sample recorded two days before ingestion. The local Postgres and ClickHouse migration runner applied `0132_sensor_motion_sample`. The 20,000-reading replay benchmark computed 301 frames in 69 ms. In both Paseo Storybooks, choosing the ankle sensor displayed its tilt and marked heading unavailable.

The initial projection fixture used a different external ID column name from the ingestion table. The reviewed tests now use the real ingestion table definition. The reproducible dbt test uses the existing isolated ClickHouse fixture and the repository-root analytics environment.

## Review follow-up

The user approved a bounded, activity-scoped path for live and archived IMU data before merging. The live sink excludes the combined `imu` channel and historical raw vectors are in the R2 metric-stream archive. Archive keys use transport time for live uploads, so a lookup by activity date can miss a late upload.

Use the existing ClickHouse sink and its account, provider-generation, and deletion fences for admitting combined IMU rows to the serving copy. Admit only rows that overlap a completed, active activity of the same owner. Preserve an existing activity ID and permit unattached continuous readings within the activity window. Locate activity bounds in batches from the authoritative activities table. Keep full raw capture in R2. For archived rows, replay explicit archive objects for a single owned activity through that same sink path under its serialized publication owner. Skip processing acknowledgements in archive replay because it does not advance live stream offsets. Exercise a late-upload archive key in the real-engine fixture. Document when operations need to select archive objects for data uploaded before activity attribution could resolve.

- [x] Verify and fix replay controls on web and mobile for a first sample at the activity end. Keep the final pose visible on selection and restart playback from the start of its replay window. Make the dual-platform fixture honor the ankle's first-sample time and exercise scrubbing in the mobile route test.
- [x] Confirm revision identity, native replacement tie handling, invalid-sample filtering, terminal offset, device inventory behavior, and analytics E2E registration. Keep the server and client interface documentation aligned. The ClickHouse fixtures reproduced incorrect equal-version selection, dropped zero-acceleration gyro readings, and rejection of the terminal offset before the fixes.
- [x] Connect live and versioned archived IMU readings to the activity-scoped serving projection. The combined PostgreSQL and ClickHouse fixture verifies both sources and a preexisting delete. The user approved leaving unversioned archive rows for separate reconciliation.
- [ ] Review the diff, run the required checks, address the remaining GitHub threads, and squash-merge after the required checks pass.
