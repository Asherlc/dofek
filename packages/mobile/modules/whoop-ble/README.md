# @dofek/whoop-ble

Unofficial Expo iOS client for the reverse-engineered WHOOP strap Bluetooth Low
Energy protocol.

The package discovers bonded WHOOP straps, parses proprietary framed packets,
captures reported heart rate, real-time R-R intervals and inertial samples, and exposes connection
and orientation events through Expo Modules.

Additional background sensor records use the same durable native upload system.
Complete packets retain their capture identity, reception time and observed
device information. The server decodes capture-backed R18 temperature and retains
unverified optical layouts as raw records, following the
[protocol evidence boundaries](../../../../docs/whoop-ble-protocol.md#background-thermal-and-optical-records).
The WHOOP BLE provider detail screen shows uploaded temperature and raw records
on both clients. This does not start ECG capture or change persistent strap
configuration.

Dofek also archives complete, CRC-valid live `0x33`, historical `0x34`, and R21
IMU packets with their exact bytes and phone receipt time. See the
[retention and rollout details](../../../../docs/whoop-ble-protocol.md#background-thermal-and-optical-records).

## Install

```sh
npx expo install @dofek/whoop-ble expo-modules-core
```

This package currently supports iOS 16.4 or later. It is not affiliated with,
endorsed by, or supported by WHOOP. The protocol is undocumented and may change
without notice.

Library development uses the same `expo-modules-core` version as the Dofek app.
Consumers supply the compatible runtime through their Expo SDK, following
Expo's [native library dependency guidance](https://docs.expo.dev/modules/existing-library/).

Protocol details and provenance are documented in
[`docs/whoop-ble-protocol.md`](../../../../docs/whoop-ble-protocol.md).
Native Swift applications can use the separately tagged
[WhoopBLE Swift package](https://github.com/Asherlc/whoop-ble-swift).

Buffered realtime samples expose `heartRateBpm` independently of `rrIntervalMs`.
WHOOP can report BPM when beat intervals are unavailable during movement; see
its [research FAQ, page 4](https://sensorlab.arizona.edu/sites/default/files/2023-05/WHOOP%20Unite%20Research%20FAQs_0.pdf#page=4).
Captured R18/R21 fractional clock words use 1/32768-second ticks, and buffer
timestamps use that scale; see the [capture-backed protocol reference](../../../../docs/whoop-ble-protocol.md).
The [serializer](ios/WhoopBleSampleSerializer.swift) preserves device time,
including early and future values. The [server filter](../../../server/src/routers/sample-validation.ts)
rejects future samples individually; an acknowledged batch removes those rows
from the queue too. Reported times determine sample identities.
Native changes require a new iOS build, following Expo's
[native development workflow](https://docs.expo.dev/workflow/customizing/).

This native module requires a development build; it does not run in Expo Go.
The consuming iOS app must provide `NSBluetoothAlwaysUsageDescription`.
Background capture additionally requires the `bluetooth-central` background
mode. See Expo's
[local app development guide](https://docs.expo.dev/guides/local-app-development/)
and Apple's
[`NSBluetoothAlwaysUsageDescription` documentation](https://developer.apple.com/documentation/bundleresources/information-property-list/nsbluetoothalwaysusagedescription).

## Usage

### Battery percentage and charging

`getDeviceSummary()` and `addDeviceStateListener()` expose a `battery` object
with nullable `percentage` and `isCharging` fields. The mobile Bluetooth device
list and WHOOP details render the same compact badge. An observed `0` is empty;
`false` means not charging, while `null` means unknown. Older native binaries
that omit battery status decode as unknown values.

Percentage is read from the optional standard Bluetooth Battery Service and
updated through supported notifications. Charging comes from supported WHOOP
events, independently of the percentage; connecting alone does not establish
whether the strap is charging. Each valid update preserves the other known
fact, and disconnect/replacement clears both. Unsupported or missing battery
channels leave sensor collection available. See the
[protocol and provenance reference](../../../../docs/whoop-ble-protocol.md#battery-status)
and Bluetooth's [Battery Service specification](https://www.bluetooth.com/wp-content/uploads/Files/Specification/HTML/BAS_v1.1/out/en/index-en.html).
The Harvard/WHOOP 4 standard battery characteristic is excluded because
[recorded upstream evidence](https://github.com/ryanbr/noop/blob/2a1de7609843b095505274ad6fc811757210be80/android/app/src/main/java/com/noop/ble/BatterySource.kt#L17-L30)
shows an incorrect level. This change does not add Harvard-specific battery
commands or framing; unsupported readings stay unavailable.

Live acquisition requires a rebuilt native iOS binary. A JavaScript OTA update
cannot install the Swift acquisition code; Expo describes that boundary in its
[native development workflow](https://docs.expo.dev/workflow/customizing/).
Swift/bridge tests establish decoding and state propagation, not physical strap
notification delivery or firmware compatibility. Verify plugging/unplugging the
charger and reconnecting on a physical strap with the matching binary.

### Start capture

```ts
import {
  connect,
  findWhoop,
  configureUpload,
  flushUploads,
  startRealtimeHr,
} from "@dofek/whoop-ble";

// Supply the authenticated account and its current session from your app.
await configureUpload({ userId, serverURL, token: sessionToken, headers: {} });
const device = await findWhoop();
if (device) {
  await connect(device.id);
  await startRealtimeHr();
  await flushUploads();
}
```

The root module also exports connection-state diagnostics, IMU and optical
stream controls, orientation events, and reconnect support. The native
[transactional queue](ios/WhoopBleSampleStore.swift) is the canonical sample
store. The [uploader](ios/WhoopBleBackgroundUploader.swift) removes reserved
rows only after a valid server acknowledgment; failures retain the rows.
SQLite provides [atomic commits](https://sqlite.org/isolation.html).
The durable reservation table uses `WITHOUT ROWID` to avoid a separate primary-key
index. A synthetic macOS WAL comparison measured one fewer 1,048-byte frame at
reserve and one at acknowledgment, or 2,096 fewer WAL bytes per completed upload.
This does not establish physical-device write savings or resolve the append
warning. See the [2026-12-29 baseline](../../../../docs/production-incident-baseline.md#2026-12-29-utc--whoop-queue-reservation-write-amplification).

`configureUpload()`, `flushUploads()`, `disableUploads()`, `purgeAccountState()`,
`getDataPathStats()` and `getDeviceSummary()` return Promises. They share one
module-owned serial queue through Expo's stock
[`AsyncFunction`](https://docs.expo.dev/modules/module-api/#asyncfunction)
to keep queue waits and disk work off the JavaScript thread and other modules'
async queue. Erasure runs in the same FIFO and holds its queue item until the
store mutation succeeds or its failure is fenced. Await configuration
before starting capture and await disable before completing session cleanup.
Disable resolves only after the existing native purge and body removal return;
failures reject and block later configuration until an explicit successful
disable. Capture starts suspended until configuration succeeds. This does not
change synchronous sample persistence.

[Session persistence](../../lib/auth-session.ts) can adopt replacement credentials
after removing the old credentials and persisting an opaque cleanup intent through
the Dofek app's private [WHOOP upload-session policy](../../lib/whoop-upload-session.ts),
without waiting for the bulk purge. The SDK's public bridge remains independent of
app storage policy. Live replacement configuration queues behind native cleanup.
After an app restart, the app resumes unfinished cleanup once from asynchronous
WHOOP initialization, awaiting the existing native disable before configuration.
Authentication, splash dismissal and navigation do not await this work. The intent uses
[SecureStore](https://docs.expo.dev/versions/latest/sdk/securestore/) and clears
only for its matching successful cleanup, serialized with replacement intents.
Concurrent initialization shares recovery; only the latest configuration can
proceed. Failure retains the marker and is reported without another automatic
attempt in the same JavaScript lifetime; explicit sign-out cleanup remains
available. The [app hook](../../lib/useWhoopBleSync.ts) uses
[React's effect lifecycle](https://react.dev/reference/react/useEffect), independently
of the app startup gate. Account deletion retains its separate awaited cleanup
lease. Native cleanup and credential failures remain awaited and reported.

The Dofek [collection lifecycle](../../lib/background-whoop-ble-sync.ts) starts
discovery and streaming after upload configuration on both foreground and
background launches. Moving the app to the background during startup does not
cancel collection; retiring the authenticated session still does. Discovery
uses the native Bluetooth power-readiness wait, and background refresh does not
start a competing retry while that connection setup is running. This lets the
existing restoration-enabled central be recreated after background launch;
actual relaunch eligibility follows Apple's [Bluetooth restoration rules](https://developer.apple.com/documentation/technotes/tn3115-bluetooth-state-restoration-app-relaunch-rules).

Automatic reconnection keeps the Core Bluetooth connection request pending
while the strap is unavailable. Service discovery and notification subscription
have a ten-second deadline after Bluetooth connects. Apple describes the system's
[pending connection behavior](https://developer.apple.com/documentation/corebluetooth/cbcentralmanager/connect(_:options:)).

`connect()` for the same strap returns immediately if it is ready or streaming.
During native connection setup, including a restored connection, it waits for
notification readiness. If that caller's wait expires, native recovery and any
setup deadline continue. When automatic recovery is cancelling a failed setup,
a call for the same strap also waits for the reconnect. The matching
[Core Bluetooth disconnect callback](https://developer.apple.com/documentation/corebluetooth/cbcentralmanager/cancelperipheralconnection(_:))
leaves the caller pending until notifications are ready, setup fails, or the
caller's own deadline expires. A new explicit connection has ten seconds to
reach readiness. `retryConnection()` acknowledges an existing or newly initiated
connection. To confirm capture has resumed, check
new data notifications and parsed sample timestamps. See Apple's
[Core Bluetooth state restoration guide](https://developer.apple.com/library/archive/documentation/NetworkingInternetWeb/Conceptual/CoreBluetooth_concepts/CoreBluetoothBackgroundProcessingForIOSApps/PerformingTasksWhileYourAppIsInTheBackground.html).

Explicit Disconnect [stops active scanning](https://developer.apple.com/documentation/corebluetooth/cbcentralmanager/stopscan())
before completing cleanup.

Requested IMU capture survives unsuccessful automatic reconnect attempts and
resumes after notification readiness. Explicit Stop and Disconnect cancel
pending capture restoration, including when the strap is disconnected. The
[connection manager](ios/WhoopBleConnectionManager.swift) owns that intent;
the [disconnect transition](ios/WhoopBleConnectionManager+CoreBluetooth.swift)
preserves it only for automatic recovery, and the
[Expo stop handler](ios/WhoopBleModule.swift) applies cancellation even without
a command characteristic.

Dofek saves historical samples it receives during WHOOP sync by default. To
manage history with Dofek, open the strap's Bluetooth device details on the
iPhone and enable **Dofek-managed history** after removing WHOOP's access to
that strap. The setting applies when capture starts on the next connection.
Disabling immediately stops Dofek from issuing history requests and
acknowledgments. Dofek continues to save any historical samples it receives.
Format and storage limits are described in the [WHOOP protocol reference](../../../../docs/whoop-ble-protocol.md#historical-offload-checkpoint).

`getDataPathStats()` also exposes `lastKnownDeviceId`, capture timestamps, and a typed `buffers`
snapshot containing `bufferInstanceId`, `bufferCreatedAt`, `checkpointAt`,
`imu`, `realtime`, `sensorRecords`, `activeUploadCount`, `blockedUploadStreams`, and
`lastUploadError`. It also includes the latest `lastUploadOutcome`, correlating a
durable batch with its stream, sample count, URLSession task/path, HTTP status,
validated acknowledgment, and whether the batch remains in the outbox. Native
upload exceptions carry the same metadata in the `whoop_upload` Sentry context
while preserving the original error domain and code. These fields contain no
sample values or request bodies. Stream counters describe persisted queue
changes. The buffer identity is the persisted account/server generation; it survives ordinary process
recreation. Creation/checkpoint times describe the current native uploader and
snapshot. Capture timestamps distinguish phone-observed notifications from the
strap's latest valid reported heart rate; see the [bridge contract](index.ts).

Upload completion adds a Sentry breadcrumb with the opaque durable batch identity,
stream, route, outcome stage, HTTP status when present, origin and acknowledgment
validation, and whether the reservation remains pending or was retired. This lets
statusless URLSession errors be correlated with their batch and later outcome.
Breadcrumbs omit credentials, account identifiers, and sample bodies. Validated
HTTP 5xx outcomes remain in the existing operational counter and are omitted
from these breadcrumbs. Transport and origin-validation errors remain
reportable even if the task exposes a raw 5xx status, unless they are expected
interruptions such as connection loss, an offline transfer, or a timeout.

All streams decoded from one BLE notification commit to
[SQLite](ios/WhoopBleSampleStore.swift) in a single FULL synchronous
transaction before the capture callback returns. The transaction writes one
compressed chunk per retained stream. Each row holds timestamps and validated
sample payloads in a binary property list compressed with Foundation's
[LZFSE](https://developer.apple.com/documentation/foundation/nsdata/compressionalgorithm).
An invalid stream rolls back the entire notification.

Legacy indexed rows drain first within their stream. The uploader then selects
the first queued device and reserves whole chunks for that device within the
request limits. A batch can have room left when the next chunk would exceed a
limit. If the head chunk alone is too large, the store expands it to indexed
rows so it can upload in parts. Capture order is preserved within each device
and stream. The chunk queue keeps its `(stream, device, id)` index for ordered
head and per-device erasure scans; a redundant `(stream, id)` index is removed
because those scans use device-keyed seeks, following SQLite's
[query planner guidance](https://www.sqlite.org/queryplanner.html). Indexed
rows and split chunks can change how devices interleave.
A new reservation tags its source rows and stores a zero-length BLOB in
`batches.body` in the same transaction. It returns the generated JSON for the
initial send. On retry, the store validates the references and rebuilds the body
from those same rows in capture order. Invalid references leave the reservation
pending. Acknowledgment retires the reserved rows and advances the confirmed
count atomically. Diagnostics include reserved and unreserved samples and their
time bounds.
[Reservation source](https://github.com/Asherlc/dofek/blob/main/packages/mobile/modules/whoop-ble/ios/WhoopBleSampleStore.swift)
· [SQLite zero-length BLOBs](https://www.sqlite.org/lang_corefunc.html#zeroblob).

A forward upgrade keeps existing reservations and retries their stored JSON
byte for byte. On downgrade, an older build retries a reservation created by
this build with an empty request body. Finish pending uploads before
downgrading. An overlapping cutoff invalidates a chunk reservation and
releases its chunks in capture order.
[SQLite triggers](https://www.sqlite.org/lang_createtrigger.html).

The queue uses 512-byte SQLite pages to reduce WAL bytes for small append
transactions. Automatic checkpoints start at 8,000 pages, preserving the
approximately 4 MiB checkpoint target used before the page-size reduction.
The controlled multi-stream append regression compares actual complete WAL
file sizes with autocheckpoint disabled. This byte accounting is test-only.
Production `appendWalPagesWritten` remains a cache-write page count. Do not
convert it to bytes or infer device writes. Compare MetricKit `stage_samples`
`logical_write_bytes` only across matched physical workloads, and report
production page counts separately by build because the page size changed.
[SQLite automatic checkpoints](https://www.sqlite.org/wal.html#automatic_checkpoint).
Opening an older queue rebuilds it in place once, before capture or upload uses
it, then restores WAL mode. If startup is interrupted, the next open resumes
from the persisted page size. The one-time rebuild requires temporary free
space and preserves pending batches, account ownership, and the erasure cutoff.
[SQLite page-size rules](https://www.sqlite.org/pragma.html#pragma_page_size),
[WAL format](https://www.sqlite.org/fileformat2.html#wal_file_format), and
[database rebuilds](https://www.sqlite.org/lang_vacuum.html).
Rows survive app recreation and can wait offline. Account changes and sign-out
purge compressed chunks and indexed rows and cancel their tasks. The SQLite
ownership trigger also clears chunks when an older build rotates the queue
generation. The store reapplies the retained device cutoff to unreserved
chunks on reopen. Whole-account cleanup can delete unreadable chunks without
decoding them, including on a cold launch.

Queue files and transport bodies are excluded from backups and use locked-device-accessible
[iOS file protection](https://developer.apple.com/documentation/foundation/fileprotectiontype/completeuntilfirstuserauthentication).

For stalled session cleanup, query Sentry's `dofek-mobile` logs with
`operation:disableUploads` and group by `operationId`. The
[native bridge](ios/WhoopBleModule.swift) records entry to `ble_suspend`,
`disconnect`, `uploader_bootstrap`, and `uploader_disable`, followed by
`completed` or `failed` with `failedStage`. Inside `uploader_disable`,
`uploader_queue_wait` records entry before waiting for the uploader's serial queue;
`uploader_cancel_tasks` records entry after acquiring it, before requesting transfer
cancellation and reading reserved identities. When a device erasure cutoff is
retained, `uploader_advance_erasure_cutoff` marks its transactional SQLite update
after cancellation and before `uploader_store_purge`. `uploader_remove_bodies`
precedes file cleanup. Within the store,
`store_lock_wait` precedes the mutex wait, `store_begin` follows lock acquisition
before `BEGIN IMMEDIATE`, and `store_reset_stats`, `store_delete_samples`,
`store_delete_batches`, `store_clear_binding` and `store_rotate_generation`
precede the corresponding writes. `store_commit` precedes `COMMIT`;
`store_completed` establishes that commit returned successfully. `store_vacuum`
precedes `VACUUM`; `store_wal_checkpoint` and
`store_wal_checkpoint_completed` bracket the explicit truncating WAL checkpoint
after that commit. The completion log includes SQLite's `busy`, `log`, and
`checkpointed` frame counts as `checkpointBusy`, `checkpointLogFrames`, and
`checkpointedFrames`. These values describe only this explicit checkpoint after
`VACUUM`; they do not measure bytes written by SQLite's automatic checkpoint
during `COMMIT` or the operating system's per-function disk-write share. The
stage logs also include `sqliteCacheWritePages`, the running count of dirty
SQLite cache pages written to the WAL since `uploader_cancel_tasks`, which marks
the cleanup after its uploader queue is acquired. Compare adjacent stage values
to measure writes between stages. It does not measure the later checkpoint's
main-database writes or physical device bytes; it uses SQLite's
[`SQLITE_DBSTATUS_CACHE_WRITE`](https://www.sqlite.org/c3ref/c_dbstatus_options.html).
The purge
deletes rows with [`secure_delete`](https://www.sqlite.org/pragma.html#pragma_secure_delete)
set to `FAST`, so SQLite does not rewrite each freed page through the WAL;
[`VACUUM`](https://www.sqlite.org/lang_vacuum.html) then removes the freed pages
and shrinks the file. The [purge implementation](ios/WhoopBleSampleStore+Purge.swift)
commits a `purge_pending` record in the existing metadata table with the deletion.
It clears that record only after compaction and a successful
[truncating checkpoint](https://www.sqlite.org/pragma.html#pragma_wal_checkpoint).
Store initialization completes pending cleanup before returning; later writes
and explicit cleanup retries also complete it before proceeding. Failed recovery
rejects configuration and capture instead of losing the cleanup intent.
The prior connection-local secure-delete mode is restored with checked SQL on
success and failure, including the `FAST` literal for mode 2. An unsuccessful
restoration blocks later writes until that original mode is restored.
Transaction failures retain the existing rollback and error propagation,
following SQLite's [transaction semantics](https://www.sqlite.org/lang_transaction.html).
The existing `capture_snapshot` diagnostic includes a fixed-size reservation
write summary: the number of successfully measured new reservations since this uploader instance started,
total WAL pages written and spilled, the maximum pages written by one
reservation, and a bounded count of failed counter reads. The aggregate resets
when the native uploader is recreated and is read at the existing snapshot
cadence; it does not emit one event per reservation. SQLite's [connection status
counters](https://www.sqlite.org/c3ref/c_dbstatus_options.html) are sampled before
and after each new-reservation transaction to measure page deltas written to WAL
and spilled from cache. These counts are not total disk bytes or MetricKit
attribution, and exclude body-file writes and pending-purge recovery. Older
native builds omit the optional summary and remain valid to the bridge.
Each entry includes `isMainThread` and the current native `threadId`, captured at
that boundary rather than inherited from the initial caller. Apple's
[hang investigation guidance](https://developer.apple.com/documentation/xcode/understanding-hangs-in-your-app)
explains why UI-thread evidence is distinct from a pending background operation.
These stages
share the original operation ID and elapsed clock; the next entry establishes
that the preceding operation returned. `durationMs` is elapsed time since
cleanup began; a stage entry alone does not establish completion or confirm that
an asynchronously requested transfer cancellation has finished. These use
the installed SDK's [native structured logger](https://docs.sentry.io/platforms/apple/guides/ios/logs/),
independent of JavaScript log-export timers. Attributes contain no credentials
or sample payloads. Native changes require a new iOS build.

During native Sentry initialization, call
`WhoopBleModule.configureCleanupLogAttribution(options)` from
[`RNSentrySDK.start(configureOptions:)`](https://github.com/getsentry/sentry-react-native/blob/8.29.0/packages/core/ios/RNSentrySDK.h).
It uses the supported [log callback](https://docs.sentry.io/platforms/apple/guides/ios/logs/#beforesendlog)
to remove `user.id`, `user.name` and `user.email` from `disableUploads` logs,
while preserving the previous callback and attribution of unrelated logs.
Cleanup stages remain correlated by their operation ID across account changes.

The [native uploader](ios/WhoopBleBackgroundUploader.swift) uses independent
500-sample batches for IMU and realtime streams. Sensor-record batches contain
at most 16 records and 262,144 encoded bytes, following the
[queue reservation limits](ios/WhoopBleSampleStore.swift).
Each stream uses its existing authenticated ingestion route.
Actual BLE arrivals coalesce scheduling checks to five seconds, and partial
batches become eligible after 30 seconds or a lifecycle flush. Each reservation
uses one file-backed upload on an ordinary URLSession. Before starting the
request, the adapter asks UIKit for a [finite execution window](https://developer.apple.com/documentation/uikit/extending-your-app-s-background-execution-time).
Denial, expiration before transfer completion, or a terminal network failure
leaves the same reservation in SQLite. Later BLE arrivals or a lifecycle flush
trigger retries. The 30-second backoff limits capture-triggered retries, and
the reservation stays queued while the app has no execution opportunity.
Upload diagnostics distinguish `execution_window_denied` and
`execution_window_expired` from network errors. Responses are bounded to 64 KiB per
[task identifier](https://developer.apple.com/documentation/foundation/urlsessiontask/taskidentifier).
Both sessions disable shared cookies, credentials and caching. The uploader
keeps its token in application memory. iOS owns the submitted headers of
existing background transfers.

The previous [background URLSession](https://developer.apple.com/documentation/foundation/downloading-files-in-the-background)
remains attached so native callbacks can acknowledge pre-upgrade batches before
React loads. Replacing a restored task or changing credentials cancels the old
task and waits for its terminal callback. A refresh with matching credentials
keeps the active ordinary task. A completed task holds its reservation until
the uploader handles the result. Queued callbacks carry an in-memory attempt
number. Account retirement cancels its tasks. Canonical mutation endpoints must
serve directly, and acknowledgment requires a response from the configured
server origin.

Before approving a native release, confirm that the server acknowledges a
WHOOP IMU batch while a paired test iPhone stays locked. Follow the
[iOS physical-device release audit](../../../../docs/ios-physical-device-release-audit.md).

Each upload route starts with JSON. After a direct acknowledgment advertises
`Accept-Encoding: gzip`, later requests on that route use gzip when the body
fits the 262,144-byte decoded limit and compression reduces its size. Sample
limits and reservation identities stay the same. A server that rejects gzip
with HTTP 400 or 415 and omits the capability header receives the same
reservation again as JSON. This uses standard HTTP request content
negotiation. [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110.html#section-12.5.3)

Runtime preparation and background-session attachment use a serial utility queue,
so opening or upgrading the durable database does not block the application
lifecycle callback. Synchronous capture consumers wait for that same runtime,
including its first database open or upgrade. A failed open remains visible
through capture diagnostics or Sentry before releasing
the OS completion. This follows Apple's guidance to avoid immediate main-thread
file I/O: [file-system performance](https://developer.apple.com/documentation/foundation/improving-performance-and-stability-when-accessing-the-file-system).

`(await getDataPathStats()).connectionDiagnostics` exposes the latest 64 native
connection events and a cumulative `overflowCount` for older events removed
from that bounded history. The [native connection journal](ios/WhoopBleConnectionDiagnostics.swift)
retains metadata in UserDefaults before JavaScript reporting: stable event IDs,
native occurrence times, native session and process identity, `receiver`
(`iphone` or `apple_watch`), connection and central-manager states, reconnect
intent, and Bluetooth error domain/code/description.
It also records restoration and application handshake failures, distinguishing
those failures from an upstream Bluetooth disconnect. A previously streaming
reconnect adds one `history_reconnect_summary` event with an optional nested
metadata summary: the bounded two-minute window, history capability and
preference on that link, whether the existing request was sent, the replay's
terminal status, and separate validated R18, `0x34`, decoded, and queued counts
with exact source-time bounds. Historical activity outside that window opens
an observation of up to 120 seconds. The summary counts validated history
markers and reports separate R18 and `0x34` recorded-time bounds after the
device erasure cutoff. R18 bounds also require an eligible receipt time. An
active window counts all parsed `0x34` frames, including frames that yield zero
samples. A `0x34` frame needs a full stream header to open a window. A
reconnect window still produces a summary when it observes zero history. An
unresolved replay leaves retained motion coverage inconclusive. See the
[protocol runbook](https://github.com/Asherlc/dofek/blob/main/docs/whoop-ble-protocol.md#reconnect-history-telemetry)
for the flattened Axiom fields and query. Disconnects also record one
`capture_kind_summary` with live and historical IMU packet/sample counts plus
source-time and receipt-time bounds from the verified packet types. Running
totals and `receiver` appear on `getDataPathStats()` during ordinary streaming.
Missing bounds are omitted. Account changes and erasure discard the running
capture-kind totals so a later disconnect cannot restore the previous summary.
The history contains no sensor samples, reads do not consume events, and
account erasure clears it.
The [app diagnostics reporter](../../lib/whoop-ble-diagnostics.ts) sends each
unseen event through the existing logger when JavaScript takes a snapshot;
replays after restart retain the same event IDs and mark account provenance
unknown. This is diagnostic evidence, not proof of uninterrupted capture.

Changes to the native bridge require a new native build, as described in
[Expo's native development workflow](https://docs.expo.dev/workflow/customizing/).
The app uses the fingerprint runtime policy in [app.json](../../app.json),
following [Expo runtime compatibility guidance](https://docs.expo.dev/eas-update/runtime-versions/).
The
[diagnostic procedure](../../../../docs/whoop-ble-protocol.md#diagnosing-capture-upload-and-visibility)
describes correlation with upload and server events.

### Automatic recovery and queue diagnostics

While the iOS app or standalone Swift client requests live motion, the watchdog
checks for parsed live motion every 15 seconds. Heart-rate traffic, malformed
notifications and historical motion records leave the live motion deadline in
place. The next scheduled check after a 15-second motion gap resends the existing
IMU enable command, so recovery can start up to 30 seconds after the last live
sample while the timer runs. Starting or restoring motion starts a fresh grace
period. Stop clears the motion deadline. Confirm recovery on a physical strap
with a matching native build.
[Captured enable command](https://github.com/Asherlc/dofek/blob/main/docs/whoop-ble-protocol.md#command-payload-format)

Automatic collection retains reconnect intent after transient setup timeouts,
discovery errors, and notification subscription errors. It waits for the
cancelled peripheral's disconnect callback before reconnecting, following
[CoreBluetooth's cancellation contract](https://developer.apple.com/documentation/corebluetooth/cbcentralmanager/cancelperipheralconnection(_:)).
Explicit connection requests still reject with their typed error; explicit
Disconnect and structurally incompatible services remain terminal. Stop prevents
IMU restoration during recovery.

If discovery finds none of the supported WHOOP services, Bluetooth Devices
shows **Unsupported device** after an automatic or manual connection attempt.
The app handles the native `NO_SERVICE` result without a Sentry exception.
The native connection journal retains the abort reason for diagnosis.

Exact queue counts read transactional lifecycle counters, including the
unreserved chunk count maintained by SQLite triggers. Timestamp bounds also
read compressed chunk summaries. Indexed sample times use the stream/time
covering index, following SQLite's [covering-index](https://sqlite.org/queryplanner.html#covering_indexes)
and [MIN/MAX optimizations](https://sqlite.org/optoverview.html#the_min_max_optimization).
The index is created on the first open after a native upgrade. On the copied
October 30 incident queue (3,427,798 IMU rows and 39,411 realtime rows), that
open took 5.85 seconds on the investigation Mac; subsequent diagnostics plus
unlimited count took 0.04–0.38 ms. These measurements are not device latency
guarantees; see the [incident evidence](../../../../docs/production-incident-baseline.md#2026-10-30--whoop-recovery-and-queue-diagnostics-corrections).
Both corrections require a new native iOS build.

Validated HTTP 500–599 upload responses increment the uploader-lifetime
`http5xxResponseCount` and remain visible in `lastUploadError`; they follow the
existing retry and durable-queue behavior without creating Sentry exception
events. The count is included in the existing `capture_snapshot` structured
OpenTelemetry log through `getDataPathStats()`. It is cumulative for one native
uploader lifetime, is not persisted, and appears on the next normal diagnostics
snapshot; repeated snapshots report the same running total and must not be
summed as separate failures. Older native builds may omit this optional field.
Unexpected validation, storage, authentication, and acknowledgment failures
continue through Sentry. HTTP 408 and transport failures follow the reporting
rules below.
This field uses the standard log record attribute model described by
OpenTelemetry's [Logs Data Model](https://opentelemetry.io/docs/specs/otel/logs/data-model/).

Same-origin HTTP 408 responses increment `http408ResponseCount` and retain
the upload outcome breadcrumb and last error. A valid acknowledgment that
commits retirement of the affected reservation increments
`http408RecoveredBatchCount` once. Both counters are cumulative for the native
uploader's lifetime and appear in the next normal `capture_snapshot`. Compare
successive snapshots from the same uploader as deltas. Older native builds
may omit both fields, and a process restart resets recovery attribution.

The native uploader records `whoop.upload.connection_loss` for each accepted
URLSession path callback with `NSURLErrorNetworkConnectionLost`. A drop with a
pending sibling keeps its diagnostic outcome and breadcrumb. The uploader
keeps diagnostics for lost connections (`-1005`) and offline transfers
(`-1009`) without sending Sentry errors. Only pending batches retry. Only a
matching complete sensor receipt under `-1005` can retire the reservation.
Unexpected transport errors and cleanup failures still report an exception.
When the affected
reservation's acknowledgment commits, the uploader emits
`whoop.upload.connection_loss.recovered` once and
records `whoop.upload.connection_loss.recovery_duration` in seconds from its
first observed drop. Swift's
[`ContinuousClock`](https://developer.apple.com/documentation/swift/continuousclock)
includes time when the phone is asleep. A process restart resets the timing
so a restored reservation can be measured from a newly observed drop. The
metrics use the
[Sentry Cocoa metrics API](https://github.com/getsentry/sentry-cocoa/blob/9.34.0/Sources/Swift/Integrations/Metrics/SentryMetricsApiProtocol.swift).

A `transport_error` outcome in `NSURLErrorDomain` with
[`NSURLErrorTimedOut`](https://developer.apple.com/documentation/foundation/NSURLErrorTimedOut)
(-1001) increments `whoop.upload.timeout` once, sends no Sentry exception, and
keeps the reservation pending for the existing retry. The metric has only
`stream` and, when known, `live` or `background` `transport_path` labels, so
it cannot identify a specific batch. Join a timeout to its batch by attempt
ID in the `whoop_upload_attempt` log instead, as described under
[Correlating an interrupted upload](../../../../docs/whoop-ble-protocol.md#correlating-an-interrupted-upload).
Recovery is proven only when that batch is acknowledged and retired.

Upload acknowledgments use partial indexes on the chunk and legacy sample
batch identities to retire the data for one reservation. Unreserved rows are
excluded from these indexes under [SQLite's partial-index rules](https://www.sqlite.org/partialindex.html#queries_using_partial_indexes).
The tests check acknowledgment within a SQLite instruction budget with
unrelated queued samples.
[Indexed queue tests](https://github.com/Asherlc/dofek/blob/3bb31591f1880397c958caaa9b376e07b4738d97/packages/mobile/modules/whoop-ble/Tests/WhoopBleSampleStoreTests.swift)
· [Chunk queue tests](https://github.com/Asherlc/dofek/blob/3bb31591f1880397c958caaa9b376e07b4738d97/packages/mobile/modules/whoop-ble/Tests/WhoopBleSampleStore%2BChunkTests.swift).

### TestFlight queue write diagnostics

Daily Sentry Logs carry the native signpost summary (`WHOOP queue write
summary` with stages `stage_samples`, `reserve_batch`, `write_upload_body`
and `acknowledge_batch`) and align with MetricKit windows by `period_start`,
`period_end` and `report_build`. The anonymous Axiom mobile log `whoop_queue_write_window`
travels beside `capture_snapshot` and gives matched totals for one uploader
lifetime.
[Apple MetricKit signpost measurements](https://developer.apple.com/documentation/metrickit/mxsignpostintervaldata/cumulativelogicalwrites)

The daily anonymous `whoop_queue_write_summary` log is emitted for recognized
stages with finite, nonnegative logical-write bytes; zero is valid. A summary
also includes `app_logical_write_bytes` when [the same report’s app-wide
logical writes](https://developer.apple.com/documentation/metrickit/mxdiskiometric/cumulativelogicalwrites)
are finite and nonnegative.
The app total repeats on each valid stage summary from that payload. Do not
sum repeated values or treat them as per-stage or per-commit shares, and do not
infer physical device writes from logical-write measurements.
The `whoop_queue_write_unavailable` log uses one of `mixed_versions`,
`no_matching_stage`, `missing_writes`, or `invalid_writes`. The latter two
include the recognized `stage`; every unavailable log includes
`period_start`/`period_end` and, for single-version reports, a nonempty
`report_build` when MetricKit supplies one. Unavailable logs never include
bytes or counts, and there is at most one unavailable entry per recognized
stage/reason per report. Mixed-version logs omit stage and build. After a
native release, compare a stage with a positive app total on the same summary
record only. Compare aggregate counts by operation and reason over complete
MetricKit periods. If neither operation appears, there is no observation for
that period. A report can produce multiple log records, so count records by
operation, stage, and reason over complete periods, not distinct reports or
devices. This telemetry does not link a report to an individual disk warning
or prove cause or impact.

After a transaction or prepared upload, the mobile logger emits an anonymous
report at the existing snapshot cadence. It skips reports without a native
build or a valid nonnegative duration. The `nativeBuild`
comes from `CFBundleVersion`. The `windowDurationMs` is `checkpointAt`
minus `bufferCreatedAt` from the same snapshot. Every total is cumulative
for that uploader lifetime and a restart resets it.

- `appendSampleCount` counts samples in committed append transactions
  across all streams plus `sensorRecords` including immediately erased
  rows whether or not the page measurement succeeded.
  `acknowledgeSampleCount` counts samples in retired batches. Reservation
  carries no sample count in this log.
- `appendCompressedInboxBytes` counts LZFSE payload bytes inserted into
  `sample_chunks` by measured append transactions. It is zero when every input
  was erased. It is optional on older builds. Compare
  `appendCompressedInboxBytes / appendTransactionCount` with
  `appendWalPagesWritten / appendTransactionCount` within one report when the
  transaction count is positive. Do not sum or join reports. Sample count
  includes transactions whose page measurement failed, so it is not a matched
  denominator. Compressed column payload bytes are not WAL bytes, checkpoint
  writes, database growth, or physical device writes.
- The measured append shape counters separate committed transactions with one
  inserted chunk of at most 512 compressed bytes, one chunk above 512 bytes,
  or multiple inserted chunks. Each group reports transaction count, measured
  WAL pages written, and compressed payload bytes. Transactions with no
  inserted chunk (including fully erased input) are implicit in the existing
  append totals and have no shape counter. Failed page measurements contribute
  to none of these groups. The split describes correlation with SQLite cache
  writes; it does not identify a device, establish physical writes, or explain
  the storage warning.
- `append`, `acknowledge` and `reservation` each carry
  `TransactionCount`, `WalPagesWritten`, `WalPagesSpilled`,
  `MeasurementFailureCount`, `CheckpointFullObservations`,
  `CheckpointNotFullObservations`, the preserved aggregate
  `CheckpointUnavailableReads`, and the four reason counts
  `CheckpointUnsupportedReads`, `CheckpointEmptyReads`,
  `CheckpointErrorReads` and `CheckpointInvalidReads`. Every unavailable
  read also increments the aggregate, so the four reason counts sum to it.
  Older builds omit the reason counts.
  Transaction and page totals cover measured transactions only.
  `MeasurementFailureCount` counts committed transactions without a page
  measurement so zero pages beside failures means unmeasured rather than
  a measured zero.
- `newReservationBodyWriteCount` and `newReservationBodyBytes` count prepared
  request bodies whose reservation was created by that preparation's reserve
  call. `existingReservationBodyWriteCount` and
  `existingReservationBodyBytes` count bodies prepared for reservations that
  already existed before that preparation, including earlier in the same
  uploader lifetime. Existing can include retries but does not prove a retry.
  Byte counts use the actual written body size after optional
  compression. Preparation is counted before transport starts, including when
  transport declines to start. Failed body writes are not counted. These
  values are cumulative and may be absent on older native builds.
- Checkpoint reads run only for measured transactions with
  `walPagesWritten > 0` immediately after commit for all three stages.
  A NOOP checkpoint copies nothing and only reports frame counts through
  [`sqlite3_wal_checkpoint_v2`](https://sqlite.org/c3ref/wal_checkpoint_v2.html)
  with mode `-1`. Early C-API builds rejected NOOP despite the documentation
  ([forum report](https://sqlite.org/forum/forumpost/905476c1cc)) so reads run
  only on runtime 3.53 or newer and older runtimes record unavailable.
  A successful read with log above zero is known. Full means log equals
  checkpointed frames. Not-full means log is above checkpointed frames
  with checkpointed at zero or more. Every other outcome is unavailable
  and lands in exactly one reason count. Unsupported covers the runtime
  below the 3.53 floor. Empty covers a successful 0/0 pair. Error covers
  a non-OK checkpoint result. Invalid covers any other frame pair
  (negative counts or checkpointed above log) or a missing database handle.
  Zero-page transactions record none of these fields. These fields count
  observations and not bytes copied.

Take a single `whoop_queue_write_window` record and confirm the relevant
measurement failure counts are zero. Treat the SQLite checkpoint fields
in that record as the primary source for checkpoint state. MetricKit
signpost totals carry no checkpoint outcome. When all stages show page
measurements but no known checkpoint reads, attribute the unavailable
reads by confirming each stage's four reason counts sum to its
`CheckpointUnavailableReads` aggregate. Divide the append WAL pages in
that record by `appendSampleCount` only when `appendSampleCount` is
positive.
Compare reservation and acknowledgement totals in the same report. No
reservation sample count is available. Do not sum
successive cumulative records because later records supersede earlier
totals for the same lifetime. Do not join records across different
`bufferCreatedAt` values. Do not treat `signpost_count` or
`logical_write_bytes` as sample counts. WAL pages are SQLite cache-write
counts and not physical bytes so do not convert them into bytes.
Compare the new and existing reservation body-byte totals within one snapshot
only. They describe written upload-body sizes, not physical disk bytes or the
cause of an individual warning.

## Native bridge tests

Expo Modules Core 58.2.0's iOS `sendEvent` dispatches by event name across
registered modules. Use module-specific names for events declared by multiple
Bluetooth integrations and verify delivery with both modules registered.
[Expo dispatch source](https://github.com/expo/expo/blob/expo-modules-core%4058.2.0/packages/expo-modules-core/ios/Core/Events/LegacyEventEmitterCompat.swift#L19-L35)

On macOS with Xcode and an installed iPhone Simulator runtime, run from
`packages/mobile`:

```sh
EXPO_APP_ID=00000000-0000-4000-8000-000000000000 \
EXPO_PUBLIC_SENTRY_DSN=https://public-key@sentry.example/project-id \
  pnpm prebuild --no-install
pnpm test:ios:bridge
```

The fixture app ID satisfies the [app configuration requirement](../../app.config.js)
for this isolated bridge-test host; release builds must use the real app ID.
The public DSN placeholder follows the app's
[local simulator setup](../../README.md#signed-release-simulator-audit).
The bridge suite runs the real Expo registration and JavaScript promise path in
a UIKit test host. CocoaPods generates its host and XCTest target from the
module's [test specification](https://guides.cocoapods.org/using/test-specs.html).
The test host declares a window scene so it can launch on iOS 27 when built
with the iOS 27 SDK. See [Apple's UIKit scene lifecycle requirements](https://developer.apple.com/documentation/uikit/transitioning-to-the-uikit-scene-based-life-cycle).
It uses Expo's official
[TestAppContext](https://github.com/expo/expo/tree/main/packages/expo-modules-test-core/ios/Runtime)
with a Hermes runtime and JavaScript scheduling. The runner installs source
Expo modules because that helper imports ExpoModulesCore with `@testable`.
This changes the generated local Pods installation; ordinary `pnpm prebuild`
regenerates the normal app project. No Metro server or authenticated account
is needed. The [test cases](ios/BridgeTests/WhoopBleModuleTests.swift) exercise
bridge state transitions; validate physical strap capture and background
Bluetooth delivery separately on a device.

The [transport tests](ios/BridgeTests/WhoopURLSessionTransportTests.swift) use real
URLSession tasks with a stock [URLProtocol](https://developer.apple.com/documentation/foundation/urlprotocol)
network boundary to exercise single-task delivery, credential replacement,
response bounds, restoration and cancellation races. Physical acceptance with
a matching native build covers foreground latency, locked-phone capture and
eventual confirmation, retention across process recreation, and cancellation
across account changes.

The standalone `swift test` suite remains separate: its target excludes the Expo
bridge and the app-hosted tests, as declared in [Package.swift](Package.swift).
Central-manager tests use the [production central boundary](ios/WhoopBleCentralManaging.swift)
instead of [unsupported Core Bluetooth subclassing](https://developer.apple.com/documentation/corebluetooth).
Its [peripheral callback regressions](Tests/WhoopBleConnectionManager+CoreBluetoothTests.swift)
exercise ownership, stale callbacks, cancellation and reconnect through the same
[peripheral interface](ios/WhoopBlePeripheralConnection.swift) used by the native
adapter. The adapter preserves the underlying peripheral's notification identity
across callbacks, and handshake deadlines retain their adapter until settlement.
These tests cover the manager's callback policy; physical strap capture and
background delivery still require a device, following Apple's
[CoreBluetooth background guidance](https://developer.apple.com/documentation/corebluetooth/core-bluetooth-background-processing-for-ios-apps).

The workspace's [React Native patch](../../../../patches/react-native@0.88.1.patch)
preserves build-flavor markers during [CocoaPods source cleanup](https://github.com/CocoaPods/CocoaPods/blob/1.16.2/lib/cocoapods/sandbox/pod_dir_cleaner.rb#L55).
This retains the configuration metadata needed to select Debug frameworks after
a Release archive and a test-dependency installation.

## Runtime, Stability, and Errors

- Node.js 22.14 or later is required by the package tooling.
- iOS 16.4 or later is required by the Expo pod.
- Connection and readiness failures reject with specific error codes and
  messages from the native module.
- WHOOP firmware updates may change the private protocol without notice.

## License and Contributions

Licensed under the [MIT License](LICENSE). Source is maintained in the
[Dofek repository](https://github.com/Asherlc/dofek/tree/main/packages/mobile/modules/whoop-ble).
Report issues or propose changes through
[GitHub](https://github.com/Asherlc/dofek/issues).
