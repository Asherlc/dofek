# 2026-12-08 (UTC) — DOFEK-MOBILE-3F iOS accessibility hang

Sentry recorded one handled `MXHangDiagnostic` affecting one recorded user.
MetricKit measured 1.451 seconds of main-run-loop unresponsiveness. Sentry
shows no crashed thread. The event came from Dofek TestFlight 1.0.0, build
`1795711332`, release `e39a4c65b846f7ae19bffb596cb95692283f2be0`, on iOS 26.5
(`23F77`). The `DEVELOPMENT_ARM64_VMAPPLE` kernel identifies Apple's virtual
platform. The event also reports `iPhone99,7`, `VPHONE300AP`, and Ethernet.
The workload operator is unknown.
[Event and MetricKit attachment](https://east-bay-software.sentry.io/issues/7889108702/events/976d4c97ee5a4907929fff52a1c8cd4c/)
· [TestFlight build record](https://github.com/Asherlc/dofek/actions/runs/45865080786/job/140072046876)
· [Apple XNU virtual platform](https://github.com/apple-oss-distributions/xnu/blob/main/pexpert/pexpert/arm64/VMAPPLE.h).

All 148 main-thread samples pass through Apple's accessibility preference
callback and UIKit accessibility initialization. The sampled work includes
installing accessibility runtime overrides and updating Objective-C method
caches. The specific preference, initiating action, and reason for the delay
remain unknown. Sentry's `16:13:00 UTC` timestamp marks the start of the
MetricKit reporting period. The attachment gives the duration but lacks the
exact hang start and end. The event's trace has no spans or logs.
[Sentry timestamp mapping](https://github.com/getsentry/sentry-cocoa/blob/9.34.0/Sources/Swift/Core/MetricKit/SentryMXManager.swift#L71-L85)
· [Event trace](https://east-bay-software.sentry.io/explore/traces/trace/dc330bae64c449ed8d0a339004f0273d).

Breadcrumbs show successful HTTP responses through `16:13:02.066 UTC`. The
90-day Sentry search through December 10 found one occurrence of this
signature. There is no confirmed Dofek defect or shipped hang fix. PR #3634
shipped lifecycle, route, and accessibility timing. Two December 10 native
disk-write diagnostics from builds `1796830132` and `1796927307` carried
`app_hang_timeline`, confirming delivery of the context to Sentry. Neither
contains an accessibility notification. On recurrence, correlate timestamped
device accessibility events with the MetricKit reporting window.
[Hang search](https://east-bay-software.sentry.io/explore/discover/homepage/?dataset=errors&queryDataset=error-events&query=mechanism%3A%5BAppHang%2Cmx_hang_diagnostic%5D&project=4511073386627073&field=timestamp&field=issue&field=mechanism&field=dist&field=device&sort=-timestamp&start=2026-09-12T00%3A00%3A00Z&end=2026-12-11T00%3A00%3A00Z&yAxis=count%28%29)
· [PR #3634](https://github.com/Asherlc/dofek/pull/3634)
· [Build 1796830132 diagnostic](https://east-bay-software.sentry.io/issues/DOFEK-MOBILE-2Q/events/2ce497ef332d414caf6164eede185191/)
· [Build 1796927307 diagnostic](https://east-bay-software.sentry.io/issues/DOFEK-MOBILE-2Q/events/a9418342cc4e40c4b5df8becee281853/).
