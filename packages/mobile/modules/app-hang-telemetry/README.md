# App hang telemetry Expo module

An iOS-only local Expo module that records sparse native lifecycle, route,
and accessibility status-change timing for Sentry iOS hang diagnostics. It
exists because hang event `DOFEK-MOBILE-3F` exhausted all 100 breadcrumb
slots with roughly 18 seconds of app logs, so launch/resume context cannot
rely on breadcrumbs alone.

The CocoaPods target supports iOS 16.4 and later, depends on
`ExpoModulesCore` and `RNSentry`, and is autolinked from `./modules`. The
module reuses the native Sentry scope initialized by the AppDelegate.
[`with-whoop-cleanup-logging`](../../plugins/with-whoop-cleanup-logging.ts).

## What is recorded

`AppHangTelemetryAppDelegateSubscriber` records
`didFinishLaunchingWithOptions`, `willEnterForeground`,
`didBecomeActive`, and `didEnterBackground`. The `AppHangTelemetry` Expo
module forwards Expo Router `useSegments()` file templates from
`recordHangTelemetryRoute(segments)` in [`index.ts`](./index.ts), wired at
the root layout's `TelemetryRouteSync` (signed-out sessions record the
effective `["login"]` route). Route parameters are never expanded: segments
stay exactly as the file path declares them, for example `["activity", "[id]"]`.

Each update is written as an `app_hang` breadcrumb carrying a per-process
random `launch_id`, the stable `event` name, monotonic `elapsed_ms` since
native launch, and (for routes) the joined `route`. The receipt instant and
the FIFO enqueue happen under one short lock, so queue order matches receipt
order even across threads; all Sentry writes run outside the lock on a
serial queue, and the scope context is published before the breadcrumb. The
same update also retains a bounded context snapshot (at most 9 keys) on
the shared Sentry scope under the key `app_hang_timeline`:

- `launch_id`
- `did_finish_launching_ms`, `will_enter_foreground_ms`,
  `did_become_active_ms`, `did_enter_background_ms` (most recent each)
- `current_route`, `route_changed_ms`
- `last_accessibility_notification`, `last_accessibility_notification_ms`

Duplicate consecutive routes and empty segment lists emit nothing. Setting
one context key at a time via `configureScope`/`setContext` means JavaScript
initialization (`autoInitializeNativeSdk: false`) never resets this context,
and MetricKit hang events captured from the same scope carry it.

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

This is native code: the app-delegate subscriber and module only take
effect in a **new native build**. JavaScript from this module must not be
published to an older native runtime via OTA; the existing fingerprint
runtime policy derives compatibility from native changes.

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
