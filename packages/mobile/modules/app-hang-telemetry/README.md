# App hang telemetry Expo module

An iOS-only local Expo module that records sparse native lifecycle, route,
and accessibility status-change timing for Sentry iOS hang diagnostics. It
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
Receipt and enqueue happen under one short lock so queue order matches
receipt order. Sentry writes run outside the lock and the scope context
is published first. The update also retains a bounded context snapshot
(at most 8 keys) on the shared Sentry scope under `app_hang_timeline`:

- `launch_id`
- `will_enter_foreground_ms`, `did_become_active_ms`,
  `did_enter_background_ms` (most recent each. Launch completion appears
  only in its breadcrumb because its near-zero offset adds no scope value)
- `current_route`, `route_changed_ms`
- `last_accessibility_notification`, `last_accessibility_notification_ms`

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

## Native build requirement

This is native code. The app-delegate subscriber and module take effect
only in a **new native build**. Do not publish this JavaScript to an
older native runtime via OTA. The fingerprint runtime policy derives
compatibility from native changes.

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
