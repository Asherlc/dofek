# HealthKit Module

This module provides the iOS-native HealthKit bridge used by the mobile app to:

- request HealthKit authorization
- query quantity/workout/sleep/category samples
- query workout routes (GPS points)
- query daily aggregate statistics
- incrementally query samples and deletions with a native-persisted opaque anchor
- enable background delivery + observer events

Workout queries retain the optional recording hardware supplied by
[`HKDevice`](https://developer.apple.com/documentation/healthkit/hkdevice)
as `device`, separately from `sourceName` and `sourceBundle`. Available name,
model, manufacturer, version and identifier fields pass through normal and
observer-triggered workout uploads into the activity's raw payload. Unknown
fields remain absent; existing activities gain newly retained facts after sync.
The workout's [`HKSourceRevision.productType`](https://developer.apple.com/documentation/healthkit/hksourcerevision/producttype)
is retained separately as `sourceProductType`, since `HKDevice.model` can identify
only a device family. The server resolves known Apple Watch identifiers to
specific generation/size names using the watch-only mapping from
[DeviceKit 5.9.0](https://github.com/devicekit/DeviceKit/blob/5.9.0/Source/Device.generated.swift),
with its MIT notice retained in the lookup file. Unknown identifiers remain
verbatim; generic Watch/Apple Watch values do not establish a specific model.
Source product identifiers take precedence over a specific device model; when
both are unavailable, a known watch identifier in `device.hardwareVersion`
can resolve the model from previously retained [HKDevice facts](https://developer.apple.com/documentation/healthkit/hkdevice).
Existing uploads need a workout resync from an updated native build to acquire
the newly retained identifier.

The iOS app imports Apple Health workouts and their workout details. New
cycling-effort acquisition is paused. A workout resync that omits a rating
preserves the saved **Session effort** and its provenance. Earlier iOS builds
can still send an optional rating.

## Structure

- `index.ts`: TypeScript API exported to React Native code.
- `src/HealthKitModule.ts`: Expo native-module binding (`requireNativeModule("HealthKit")`).
- `ios/HealthKitModule.swift`: Main Swift module implementation.
- `ios/HealthKitTypes.swift`: Canonical HealthKit read/write type sets used for
  authorization and legacy-sample cleanup.
- [`ios/HealthKitQueries.swift`](ios/HealthKitQueries.swift): Shared date/unit/query helpers.
- [`ios/HealthKitWorkoutTransport.swift`](ios/HealthKitWorkoutTransport.swift):
  Workout bridge encoding, including source, recording device and JSON-safe metadata.
- [`Tests/`](Tests/): Swift unit tests, with workout transport coverage in
  [`HealthKitWorkoutTransportTests.swift`](Tests/HealthKitWorkoutTransportTests.swift).

## App Integration

- Provider UI/connect flow: `packages/mobile/app/providers/index.tsx`
- Sync pipeline: `packages/mobile/lib/health-kit-sync.ts`
- Background sync bootstrap: `packages/mobile/lib/background-health-kit-sync.ts`

## Running Measurements

Read authorization, observer delivery, explicit history sync and anchored updates
include running speed, power, stride length, ground-contact time and vertical
oscillation. Native uploads use m/s, W, m, ms and mm respectively; the server
normalizes both native and XML uploads into the existing metric stream. Apple
defines these [running quantity types](https://developer.apple.com/documentation/healthkit/hkquantitytypeidentifier).

[`HealthKitQuantitySeriesTransport.swift`](ios/HealthKitQuantitySeriesTransport.swift)
reads individual quantities for these five types with Apple's
[`HKQuantitySeriesSampleQueryDescriptor`](https://developer.apple.com/documentation/healthkit/hkquantityseriessamplequerydescriptor).
Both ordinary and condensed samples use the same batched reader. Each uploaded
point retains its real quantity, interval with fractional seconds, source and
parent UUID. It never substitutes a condensed parent's average for its points;
Apple explains the underlying aggregation in
[`HKQuantitySample.quantity`](https://developer.apple.com/documentation/healthkit/hkquantitysample/quantity)
and [condensed workout samples](https://developer.apple.com/documentation/healthkit/accessing-condensed-workout-samples).

Running-series extraction creates one invocation-local
[`ISO8601DateFormatter`](https://developer.apple.com/documentation/foundation/iso8601dateformatter)
after reading the quantities and reuses it for both interval bounds. This avoids
constructing and configuring two formatters per point while preserving the same
fractional-second timestamp output. The synthetic large-series regression guards
host formatting cost; a matching native build still needs device CPU validation.
Successful native running-series transports also emit a Sentry structured log
with the HealthKit type identifier, transported point count, and elapsed
milliseconds. It includes no sample values and measures extraction plus
timestamp formatting.

The existing account-erasure cutoff filters parents before expansion. Anchored
queries finish expansion before registering a pending anchor, then JavaScript
uploads additions and applies parent-UUID deletions before acknowledging success.
An extraction or upload failure preserves the committed cursor for retry, using
HealthKit's [anchored-query additions/deletions](https://developer.apple.com/documentation/healthkit/hkanchoredobjectquery).

Retrieving previously omitted running observations requires an updated native
app release, permission for the added types and an explicit sync covering the
desired history. An OTA JavaScript update alone cannot install this Swift change
([Expo native compatibility](https://docs.expo.dev/eas-update/runtime-versions/)).
HealthKit requires authorization per type and can return limited or empty data
without revealing a denied read permission, so a successful sync does not prove
that the watch recorded these measurements
([Apple authorization](https://developer.apple.com/documentation/healthkit/authorizing-access-to-health-data)).

## Associated Running Step Intervals

`queryRunningStepSamples(startDate, endDate)` returns `{ workouts, samples }`.
Each `RunningStepSample` retains a real count, exact start/end interval, parent
UUID, source name/bundle, and `workoutUuids`. Collection uses only steps explicitly
associated with running workouts through Apple's
[workout association predicate](https://developer.apple.com/documentation/healthkit/hkquery/predicateforobjects(from:)-5irg9),
then enumerates their original quantities with the
[quantity series descriptor](https://developer.apple.com/documentation/healthkit/hkquantityseriessamplequerydescriptor).
Associations are merged per child, including adjacent running contexts outside
the initial range; discovering these contexts does not expand the selected raw
parent set. All-day deduplicated statistics retain their existing daily upload
route, since associated running steps cover a different subset of observations.

`queryRunningStepChanges(initialStartDate)` also returns `deletedUUIDs` and a
pending `queryId` and required `hasMore`. Discovery pages contain at most 500
added/deleted parents. The client acknowledges each successful page and continues
while `hasMore` is true, including pages with no associated running observations.
A later failure preserves the last committed page cursor. Added parents discover
associated historical running workouts;
range snapshots on full, workout and step observer sync recover associations
that arrive after the parent. The StepCount anchor commits only after snapshot,
addition uploads and parent deletions succeed, following Apple's
[anchored-query lifecycle](https://developer.apple.com/documentation/healthkit/hkanchoredobjectquery).
The device erasure cutoff applies to contexts and raw observations.

The dedicated `healthKitSync.pushRunningStepSamples` mutation accepts the original
workout contexts additively and preserves manual activity deletions. It publishes
raw `step_count` events with parent `hk:<UUID>` identity and metadata
`interval_end`, `source_bundle`, `workout_uuids`; it computes no cadence or workout
step total. Parent deletions tombstone only the raw step channel. Context upserts
and user ownership follow the existing
[provider activity upsert](../../../../src/db/provider-activity-sync.ts) and
[guarded presence restoration](../../../../src/db/provider-activity-absence.ts).

Previously omitted observations still require an updated native release,
HealthKit authorization and an explicit history sync. An OTA update cannot add
native methods ([Expo runtime versions](https://docs.expo.dev/eas-update/runtime-versions/)),
and empty HealthKit results do not establish whether read access was denied
([Apple authorization](https://developer.apple.com/documentation/healthkit/authorizing-access-to-health-data)).

## Background Observer Completion

Each native observer delivery receives a unique update ID and retains its
HealthKit sample type. The native module observes only the quantity, sleep,
workout, and workout-route types consumed by the sync pipeline. JavaScript
places each delivery in a single-flight queue and reports the batch result
through `completeObserverUpdates`. Startup schedules a full catch-up. After
a failed attempt, the next delivery includes the unfinished types. A type
counts as complete after its query, uploads, and any required anchor commits
succeed. Step count, workouts, and workout routes also depend on the shared
running-step sync. When that shared read returns Apple's
[`errorAuthorizationNotDetermined`](https://developer.apple.com/documentation/healthkit/hkerror/code/errorauthorizationnotdetermined)
(`HEALTHKIT_AUTHORIZATION_NOT_DETERMINED`), those dependent types stay
incomplete for the next observer delivery or startup catch-up; prior uploads
remain counted and the current callback still completes once. Updates received
during an attempt stay queued for the next serialized sync. Re-registration,
JavaScript teardown, and Expo module destruction stop the queries and complete
every callback still pending.

A native 25-second expiration completes an update exactly once and records the
expired update ID, HealthKit sample type, and monotonic callback age as a Sentry
breadcrumb when native code has not received completion by the 25-second
deadline. Observer expirations are expected under iOS background constraints and
are not reported as Sentry errors. JavaScript logs the start and completion of
each query, upload batch, and post-sync callback with its duration and item
context.
This is a failure boundary, not a successful sync signal; the next HealthKit
delivery remains eligible to retry the same data. Apple's background-delivery
contract requires calling the observer completion handler only after processing
the new data finishes:
<https://developer.apple.com/documentation/healthkit/executing-observer-queries>
and
<https://developer.apple.com/documentation/healthkit/hkhealthstore/enablebackgrounddelivery(for:frequency:withcompletion:)>.

Successful `Observer processing complete` summaries include `anchorSaveCount`
and `anchorDataBytes` when supported by the native module. The in-memory counters
are interval totals since module initialization or the previous snapshot. They
count completed anchor submissions and sum encoded `Data.count` values. Each
save is recorded after `UserDefaults.set` returns. A concurrent save can fall
after a snapshot and appear in the next interval. Both counters are taken and
reset together. Neither includes a type or query identifier, and they are not
per-sync totals. Manual and observer-driven queries share the counters. Compare
them across native builds to detect changes in save frequency and archive size.
They do not measure disk or device writes. See the
[anchor store](ios/HealthKitAnchorStore.swift), [native bridge](ios/HealthKitModule.swift),
and [metrics wrapper](index.ts).

When OpenTelemetry logging is configured, the observer summary is anonymous.
Telemetry removes route, account, and runtime ID while retaining release, build,
and version metadata. A missing native method is expected for older builds and
is silent. Invalid optional values are omitted. An unexpected bridge throw emits
a fixed anonymous OpenTelemetry error when logging is configured. The raw error
is not sent to Sentry or PostHog. See [mobile telemetry](../../lib/telemetry.ts).

## HealthKit Prerequisites

HealthKit must be configured in `app.json` entitlements:

- `com.apple.developer.healthkit`
- `com.apple.developer.healthkit.background-delivery`

## Incremental Anchored Queries

`queryAnchoredSamples(typeIdentifier, initialStartDate)` keeps `HKQueryAnchor`
entirely inside the native module. If the type has no persisted anchor, the
first query is bounded by `initialStartDate`; later queries use the opaque
anchor to fetch only added and deleted objects. The returned query ID identifies
a pending native anchor but does not expose or accept fabricated anchor values
in JavaScript.

JavaScript uploads the additions and applies UUID-scoped deletion tombstones
before calling `completeAnchoredQuery`. Native code securely archives the new
anchor in `UserDefaults` only when that completion reports success. A failed
upload discards the pending anchor, so the persisted prior anchor causes the
same changes to be retried. Apple documents anchored queries as the mechanism
for receiving additions and deletions, including `HKDeletedObject` values:
<https://developer.apple.com/documentation/HealthKit/HKAnchoredObjectQuery> and
<https://developer.apple.com/documentation/healthkit/hkdeletedobject>. Apple
also documents `HKQueryAnchor` as conforming to `NSSecureCoding`:
<https://developer.apple.com/documentation/healthkit/hkqueryanchor>.

## Local Validation

From repo root:

- `pnpm test:mobile -- packages/mobile/app/providers/index.test.tsx`
- `pnpm test:mobile -- packages/mobile/lib/health-kit-sync.test.ts`
- `pnpm test:mobile -- packages/mobile/lib/background-health-kit-sync.test.ts`
- `pnpm tsx scripts/check-health-kit-coverage.ts`: runs native Swift tests and
  enforces 90% line and function coverage for `HealthKitQueries.swift`,
  `HealthKitTypes.swift` and `HealthKitWorkoutTransport.swift`
  ([coverage runner](../../../../scripts/check-health-kit-coverage.ts)).
  The runner discovers the exported coverage report with
  SwiftPM's [`swift test --show-codecov-path`](https://github.com/swiftlang/swift-package-manager/blob/main/Sources/PackageManagerDocs/Documentation.docc/SwiftTest.md),
  so validation and CI artifacts follow the active toolchain's build layout.

## Physical-Device Observer Validation

For changes to background observer delivery, complete this acceptance check on
a physical iPhone with a Release build:

1. Grant HealthKit read access, background the app, lock the device, and create
   or import a sample for an observed HealthKit type.
2. Confirm the native update ID and sample type reach JavaScript, then verify
   that the query, upload, post-sync callback, and overall observer logs include
   monotonic durations and item context.
3. Verify JavaScript acknowledges the update ID before the 25-second native
   expiration and that no `com.dofek.healthkit-observer` Sentry error is
   reported.
4. Repeat with multiple sample types delivered together and confirm every
   update ID is completed exactly once after its queued serialized sync settles.

Apple requires the observer completion handler to run after the app finishes
processing the delivered data:
<https://developer.apple.com/documentation/healthkit/executing-observer-queries>.

## Common Failure Modes

- Authorization presentation requires an active app. The native request runs on
  the main actor and returns `false` if presentation cannot start while active.
  If the app actually enters background during that request, HealthKit can end
  its permission sheet with `errorAuthorizationNotDetermined` (code 5). Only
  that recorded interruption uses the existing `false` (not granted) result;
  it never marks authorization complete. The provider refreshes authorization
  state and permits another explicit Connect attempt. Inactive system UI alone
  does not qualify, and code 5 without a background transition remains an error.
  HealthKit's [authorization completion contract](https://developer.apple.com/documentation/healthkit/hkhealthstore/requestauthorization(toshare:read:completion:))
  distinguishes a completed request from access actually granted by the user.
- Entitlement missing: native authorization request throws with HealthKit entitlement text.
- Running on unsupported device/environment: `isAvailable()` false and status `unavailable`.
- Permission drift after adding new types: `getRequestStatus()` returns `shouldRequest`.
- `com.apple.healthkit` code 5 is `errorAuthorizationNotDetermined`, an expected
  observer-registration state for types whose permission prompt has not
  completed. Record an informational breadcrumb and complete that observer
  callback without reporting an exception; continue reporting unexpected
  observer errors with the operation and sample type attached. Apple documents
  the code and required authorization flow:
  <https://developer.apple.com/documentation/healthkit/hkerror/code/errorauthorizationnotdetermined>.
- `com.apple.healthkit` code 6 is `errorDatabaseInaccessible`, a transient query
  failure while protected HealthKit data is unavailable on a locked device:
  <https://developer.apple.com/documentation/healthkit/hkerror/code/errordatabaseinaccessible>.
- Observer sync failure: JavaScript captures the error in Sentry, reports an
  unsuccessful batch to the native bridge, and then completes every callback
  exactly once because HealthKit's callback itself has no success parameter.
