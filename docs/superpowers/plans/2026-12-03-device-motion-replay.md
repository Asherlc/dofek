# Device Motion Replay Implementation Plan

> **For agentic workers:** Use the approved Paseo Implementer profile for bounded changes. Read the spec and repository guidance. Capture the failing regression before changing behavior and report the passing command and result. Ask the lead to settle architectural questions. Work in the existing branch in task order.

**Goal** Move Sensor rotation to the bottom and show device-specific readiness and artwork on both clients.

**Architecture** Keep source identity, batch processing evidence, and motion replay on the server. Share playback behavior and artwork geometry across clients. Carry name and type independently through the device descriptor.

**Tech stack** TypeScript, tRPC, Postgres, Kafka, ClickHouse, dbt, React, React Native and the existing SVG renderers.

**Spec** [Device motion replay](../specs/2026-12-03-device-motion-replay-design.md)

## Global constraints

- Preserve existing activity, orientation-only, tilt, multi-device and error behavior outside the approved changes.
- Use server evidence scoped to the signed-in owner, actual recording device and canonical activity window. Account and provider erasure apply to processing metadata.
- Keep device name and device type independent. Resolve device aliases only when source provenance establishes the identity. Preserve old rows, contracts and clients.
- Use the current branch and sequential edits. Reuse current packages, rendering and polling. Use focused red and green tests and then run the required repository checks.

## Task 1. Place rotation last

Files are `packages/web/src/pages/ActivityDetailPage.tsx`, `packages/mobile/app/activity/[id].tsx`, and their existing test files and test helpers as needed.

- [x] Add focused route tests showing that Sensor rotation appears after the final applicable content section on both clients. Use existing fixtures and the route's normal entry point.
- [x] Run the affected web and mobile tests once in run mode and observe the new ordering assertions fail.
- [x] Move the existing panel to the last visible activity content on both platforms. Preserve its mount and keys. Keep mobile modals in their current logical positions.
- [x] Repeat the route tests and review their assertions. All 175 route tests passed. The placement commit is `b5ee23f2c`.

## Task 2. Serve device identity and motion readiness

Use the IMU ingestion path, activity rotation contract, router, repository, and existing motion projection. Separate publication evidence and inventory changes into two reviewable commits.

- [x] Add `fitness.activity_motion_delivery` in `drizzle/0198_activity_motion_delivery.sql` and `src/db/schema/activity.ts`. A row belongs to the account, recorded activity member, provider and device, with those four fields as its key. It records the ID, recorded timestamp, publication revision, generation, device type and device name of the latest acknowledged raw sample for that scope. Cascade from the activity and remove outdated evidence in the existing provider generation advance. Keep the size proportional to activity members and devices, even with hundreds of upload batches per activity.
- [x] Use `writeMetricStreamRows` for the two existing device-motion upload paths. Opt into activity delivery evidence only on the generic motion uploader and Zepp motion uploader. Publish each device's raw rows on a stable account, provider and device partition key. The existing Postgres write fence serializes the publications for an account. Record evidence in the same transaction as the publisher's completion, after broker acknowledgement. Reuse the owned, completed, active member overlap rule. Select the last matching row in publication order for each scope, and advance the evidence on newer revisions only. Represent independently updated members without changing source sample identity. Empty, out-of-activity, errored and older-generation writes must never create current processing evidence.
- [x] Add optional `deviceName` to the generic IMU push contract and put `motionDeviceName` and `motionDeviceType` in raw metadata when known. Derive stable display defaults for existing callers and Zepp. Keep the established narrow metadata contract for `motion_sample_evidence` intact.
- [x] Add `motionDevices` to `activitySensorRotation.devices` while keeping the legacy `devices` array. Use a discriminated descriptor with `deviceKey`, `deviceName`, `deviceType` and `status` (`processing` or `ready`). The ready descriptor also carries `sourceId` and `firstOffsetSeconds` for the existing replay route. Resolve WHOOP aliases with the existing peripheral identity rule and group only identified aliases. Prefer a usable raw-motion source for that device when available.
- [x] Check the delivery sample ID and revision against the existing `analytics.sensor_motion_sample` projection for the same account, provider, device and recording window. Once that ordered sample reaches the projection, its device's acknowledged data has crossed the replay boundary. Consider the matching current tombstone a settled delivery and keep the playback inventory limited to usable rows. Apply entitlement and provider-generation rules when loading outstanding activity evidence. A different owner, activity, recording time, or device must never set processing status.
- [x] Confirm the new API with real PostgreSQL and ClickHouse fixtures for queued, ingested, projected, retried and deleted cases, an orientation-only source, both feeds of the same WHOOP, and a second ready device. Confirm old callers still receive ready independently playable source IDs. Apply and verify the migration locally.

## Task 3. Render status and device artwork

Use the existing web and mobile rotation components, shared IMU replay code, and their colocated fixtures and stories.

- [x] Reproduce the loading-to-processing-to-replay transition, orientation-only playback, stale inventory during background refresh, and changing to a ready device while another processes. Include both name and type in device presentation when the values differ.
- [x] Poll the inventory while a device is processing and show the status in place of its player. Stop polling on completion using the existing polling convention. Preserve errors and accessible labels.
- [x] Add the normalized orientation quaternion to replay poses while preserving existing face coordinates and angle readouts. Project the artwork from that pose in shared `@dofek/imu` render geometry. Render a closed, neutral-toned WHOOP band with a discernible pod and clasp. Keep a subdued model for other devices. Use the SVG renderers already installed on both platforms and preserve playback using legacy pose output.
- [x] Run focused tests and review ready, processing, and generic-device stories on both platforms. The 206 activity page, player, and geometry tests passed. The web and mobile Storybook previews showed the processing status, switched to replay for a second device, and rendered the WHOOP band from its recorded pose.

## Task 4. Verify and push

- [x] Cover a restored activity whose last acknowledged sample was excluded from serving. Use the existing sink tables to distinguish an excluded sample from a staged sample, and wait for any earlier eligible staged motion to project. Verify provider deletion takes the account lock before reading receipts and use the newest metadata when an activity has several receipts. All 33 focused PostgreSQL and ClickHouse integration tests passed.
- [x] Refresh iOS inventory and replay on mount with cached data still visible. Preserve the selected device across inventory reordering on both clients. Use the existing queued accessibility announcement pattern for iOS processing transitions. The 215 client and geometry tests passed.
- [x] Run focused production-path and real-database tests, lint, all workspace typechecks, and the applicable web and mobile tests. The local migration, 56 PostgreSQL and ClickHouse integration tests, 250 server and sink unit tests, and 215 client and geometry tests passed. The final database tests include a serving tombstone that must reach replay before the device becomes ready.
- [x] Review task scope, account isolation, partial processing, compatibility, and visual parity. The independent review verified the lifecycle and client behavior after the corrections. Both previews were checked in Storybook. Physical iOS behavior was outside this verification.
- [x] Commit each validated chunk and push it. GitHub reported no workflow runs for the feature branch during verification.
