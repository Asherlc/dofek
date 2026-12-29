# App hang telemetry Expo module

An iOS-only local Expo module that records sparse native lifecycle, route,
JavaScript startup/foreground phase, accessibility status-change, and
first-only startup milestone timing for Sentry iOS hang diagnostics. It
exists because hang event `DOFEK-MOBILE-3F` exhausted all 100 breadcrumb
slots with roughly 18 seconds of app logs, so launch/resume context cannot
rely on breadcrumbs alone.

The CocoaPods target supports iOS 16.4 and later, depends on
`ExpoModulesCore` and `RNSentry`, and is autolinked from `./modules`. On
physical devices, it reuses the native Sentry scope initialized by the
AppDelegate [`with-whoop-cleanup-logging` plugin](../../plugins/with-whoop-cleanup-logging.ts)
(native Sentry initialization is compiled out for simulators).

## What is recorded

`AppHangTelemetryAppDelegateSubscriber` records
`didFinishLaunchingWithOptions`, `willEnterForeground`,
`didBecomeActive`, and `didEnterBackground`, and anchors the elapsed-time
baseline by first touching the runtime in `didFinishLaunchingWithOptions`.
From that same subscriber start, the runtime also records four first-only
startup milestones on the same launch clock. Later lifecycle events still
keep the latest `will_enter_foreground_ms`, `did_become_active_ms`, and
`did_enter_background_ms` values.
The `AppHangTelemetry` Expo module forwards a safe file-template route
string from `recordHangTelemetryRoute(routeTemplate)` in
[`index.ts`](./index.ts), computed by the root layout's
`TelemetryRouteSync`. The native route values emitted for login, deletion
status, and recovery loading are `login`, `account-deletion`, and
`bootstrap`, with no leading slash. Otherwise ordinary template routes join
Expo Router `useSegments()` with `/`, and the root emits `"/"`. Route
parameters are never expanded. Templates stay
as the file path declares them, for example `"activity/[id]"`.

Each update is written as an `app_hang` breadcrumb with a per-process
random `launch_id`, the stable `event`, monotonic `elapsed_ms` since
`didFinishLaunchingWithOptions`, and for routes the `route` template.
Receipt instants and queue enqueues happen under one short lock so queue
order matches receipt order. Most timeline mutations and all Sentry writes run
later on the serial queue outside the lock, so a capture before a queued write
drains can miss the newest boundary. The probe timer is the exception: it
records its small submission snapshot and enqueues its main callback under the
lock that protects the synchronous JavaScript-start receipt. This closes the
cutoff race; Sentry writes still run after unlocking, with the scope context
published first. The update also retains a bounded context snapshot
(at most 32 keys) on the shared Sentry scope under `app_hang_timeline`:

- `launch_id`
- `will_enter_foreground_ms`, `did_become_active_ms`,
  `did_enter_background_ms` (most recent each. Launch completion appears
  only in its breadcrumb because its near-zero offset adds no scope value)
- `first_main_queue_after_launch_ms`,
  `first_main_queue_after_become_active_ms`,
  `first_window_became_visible_ms`, `first_content_did_appear_ms`
  (first receipt each; later repeats are ignored)
- `launch_probe_2s_submitted_ms`, `launch_probe_2s_delivered_ms`,
  `launch_probe_2s_app_state`, `launch_probe_4s_submitted_ms`,
  `launch_probe_4s_delivered_ms`, `launch_probe_4s_app_state`
  (actual submission and main-queue receipt offsets, plus the fixed state
  sampled at receipt; each slot is first-only)
- `current_route`, `route_changed_ms`
- `last_accessibility_notification`, `last_accessibility_notification_ms`
- `<phase>_start_ms`, `<phase>_end_ms` for each JavaScript phase below
  (latest boundary only; a repeat start clears the stale end)
- `splash_hide_main_after_end_ms`, `splash_hide_frame_after_end_ms`,
  `foreground_focus_main_after_end_ms`, and
  `foreground_focus_frame_after_end_ms` for the latest eligible phase end

## Startup milestones

The runtime records each first receipt on the launch clock and serial write
path. Notification handlers ignore `object` and `userInfo`; they do not poll
or read window, view, or payload values.

- `first_main_queue_after_launch` and
  `first_main_queue_after_become_active` record one scheduled
  [`DispatchQueue.main.async`](https://developer.apple.com/documentation/dispatch/dispatchqueue/async(execute:))
  callback after launch and after the first activation. Later activations
  update `did_become_active_ms` without replacing the first callback receipt.
- `first_window_became_visible` observes the public
  [`UIWindow.didBecomeVisibleNotification`](https://developer.apple.com/documentation/uikit/uiwindow/didbecomevisiblenotification).
  Its first window may be any window, including the keyboard.
- `first_content_did_appear` observes React Native's public
  `RCTContentDidAppearNotification`, sent when root-view subviews first appear
  ([`RCTRootView.h`](https://github.com/facebook/react-native/blob/v0.88.1/packages/react-native/React/Base/RCTRootView.h)).

These are receipt times, not frame times or proof of a hang, its start, or its
end. Compare the first-activation marker only with receipts from the same
launch and activation. Missing keys mean no receipt was recorded by that
snapshot. Observation starts with the subscriber, so earlier windows are not
reconstructed.

## Launch responsiveness probes

The subscriber schedules one fixed probe after 2 seconds and one after 4
seconds on the utility telemetry queue using
[`DispatchQueue.asyncAfter`](https://developer.apple.com/documentation/dispatch/dispatchqueue/asyncafter(deadline:qos:flags:execute:)).
At each actual submission, the runtime records the launch-clock offset and
immediately dispatches a callback to the main queue. The callback samples
[`UIApplication.applicationState`](https://developer.apple.com/documentation/uikit/uiapplication/applicationstate)
there and records the delivery offset plus one of `active`, `inactive`,
`background`, or `unknown`. Each slot is first-only. Submissions after the
JavaScript phase-start marker are omitted; a callback already submitted still
records its main-queue receipt.

Compare the submission and delivery offsets with
`will_enter_foreground_ms` and `javascript_start_ms` in the next same-process
native Sentry event. A prompt submission whose callback arrives much later
indicates a main-queue delay; a late submission followed by a prompt receipt
shows the utility callback itself ran late. A prompt `inactive` receipt means
the main queue responded while the app was inactive at that instant. An
`active` receipt before `javascript_start_ms` means the native queue responded
while the JavaScript milestone was still pending.
These probes are sparse samples: they do not measure continuous responsiveness,
may be delayed or omitted during process suspension, and the JavaScript marker
is not the start of JavaScript execution. Their state is the value observed
when the main callback runs, not a history of intervening transitions. Native
changes require a new iOS build; validate delivery on a physical device because
simulator lifecycle timing does not establish device behavior.

## JavaScript phases

`recordHangTelemetryPhase(phase, boundary)` in
[`index.ts`](./index.ts) forwards one allowlisted start/end boundary to
the native `recordPhase` bridge. Only the phase name and a start/end
flag cross the bridge; startup outcomes, user state, and raw routes
never do, and native failures are reported with a fixed message/source.
Phases may overlap and repeat. The breadcrumb `phase` keeps the
kebab-case name; context keys normalize dashes to underscores:

- `javascript`, `authentication`, `splash-hide` — the generic startup
  phases in
  [`startup-telemetry.ts`](../../lib/startup-telemetry.ts), marked at
  their actual span transitions. Finishing a phase that was never
  started creates only the startup-span fallback and emits no hang
  markers, so it never claims work that did not run.
- `service-bootstrap` — marked by the root layout at the actual deferred
  work in [`_layout.tsx`](../../app/_layout.tsx), not by generic startup
  telemetry. Its idempotent `finishServiceMarker` only ends the hang
  marker: it runs before the original `finishStartupPhase` lines when
  the bootstrap promises settle and on effect cleanup, so cleanup ends
  the marker without finishing the startup phase or changing its
  outcome, and a late settlement cannot emit a second end. The synthetic
  skipped `service-bootstrap` used only to close the startup lifecycle
  when no deferred bootstrap is expected emits nothing, so it never
  claims real bootstrap work on the hang timeline.
- `foreground-focus` — only an actual non-active → active transition's
  synchronous focus/online processing in
  [`mobile-query-lifecycle.ts`](../../lib/mobile-query-lifecycle.ts),
  bracketed with `try`/`finally` so the end is recorded even if focus
  processing throws.

After `splash-hide` and `foreground-focus` end, native schedules one
[`DispatchQueue.main.async`](https://developer.apple.com/documentation/dispatch/dispatchqueue/async(execute:))
receipt and JavaScript schedules one
[`requestAnimationFrame`](https://reactnative.dev/docs/next/global-requestAnimationFrame)
receipt. Both carry the same native generation for that phase end. A later
start or end supersedes callbacks from an earlier interval. These are receipt
offsets on the launch clock: a main-queue receipt indicates that the queued
callback ran, while an animation-frame callback indicates that JavaScript
received a frame callback. Neither proves that a frame was presented or
identifies the cause of a delay. Missing keys mean no matching callback was
recorded by the captured snapshot.

Duplicate consecutive routes and empty strings emit nothing. `"/"` is a
valid root route. Setting one context key at a time via
`configureScope`/`setContext` means JavaScript initialization
(`autoInitializeNativeSdk: false`) never resets this context. MetricKit
hang events from the same scope carry it too.

## Accessibility notifications

The runtime observes only Apple's public
[VoiceOver status-change notification](https://developer.apple.com/documentation/uikit/uiaccessibility/voiceoverstatusdidchangenotification)
and
[Switch Control status-change notification](https://developer.apple.com/documentation/uikit/uiaccessibility/switchcontrolstatusdidchangenotification).
Only the stable notification type (`voice_over_status_changed` or
`switch_control_status_changed`) is recorded. The current assistive-setting
value is never queried and never persisted.

## Interpretation limits

The snapshot describes the current process when Sentry captures the event.
Sentry omits the timeline from MetricKit reports for earlier processes.
Use `launch_id` and `elapsed_ms` to correlate entries. A notification can
arrive after a blocked main thread resumes, so its timestamp records receipt
and may follow the start of the hang.
[Sentry's MetricKit capture path](https://github.com/getsentry/sentry-cocoa/blob/9.34.0/Sources/Swift/Core/MetricKit/SentryMXDiagnosticCapturer.swift#L35-L88).

A phase with a start but no end at capture time was simply still open (or
its end write was still queued) when the snapshot was taken: that is a
lead to investigate, never proof the phase blocked the main thread. Only
the latest interval per phase per launch is retained, nothing carries
across launches, and `elapsed_ms` values are receipt offsets on this
launch's clock — do not infer overlap with a MetricKit report window or
another process from them.

In Sentry Cocoa 9.34.0, the legacy MetricKit receiver
([`SentryMXManager.swift`](https://github.com/getsentry/sentry-cocoa/blob/9.34.0/Sources/Swift/Core/MetricKit/SentryMXManager.swift))
passes each payload's legacy `timeStampBegin` as the diagnostic timestamp,
and the previous-process guard
([`SentryMXDiagnosticCapturer+Metadata.swift`](https://github.com/getsentry/sentry-cocoa/blob/9.34.0/Sources/Swift/Core/MetricKit/SentryMXDiagnosticCapturer+Metadata.swift))
treats a diagnostic whose PID differs from the running process (or, when
no PID is reported, whose timestamp predates process start) as a previous
process and applies only reduced app/os/device/runtime metadata — never
the running scope, so `app_hang_timeline` is absent. Same-process capture
is the supported path for this timeline.

## Native build requirement

This is native code. The app-delegate subscriber, startup-milestone
observers, and module take effect only in a **new native build**. Do not
publish this JavaScript to an older native runtime via OTA. The
fingerprint runtime policy derives compatibility from native changes.
The JavaScript phase bridge is also native (`recordPhase`), so it
likewise requires that new native release before it can emit anything.

## Development

Run from the repository root:

```sh
pnpm exec vitest run --project mobile packages/mobile/modules/app-hang-telemetry/index.test.ts
swift test --package-path packages/mobile/modules/app-hang-telemetry --scratch-path .context/app-hang-telemetry-lib
pnpm --filter dofek-mobile typecheck
```

`Package.swift` excludes the Expo subscriber, Expo module, Sentry runtime,
and podspec from the standalone SwiftPM target, so `swift test` exercises
only the Foundation timeline. Validate the full native bridge with an iOS
app build.
