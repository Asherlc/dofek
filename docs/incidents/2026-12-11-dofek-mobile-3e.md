# DOFEK-MOBILE-3E — Duplicate subscription error report

On December 7, 2026, one user saw “Unable to Complete Request” in iOS
Settings after a subscription attempt failed. The native bridge reported
`StoreKitError.unknown (Code: 2)` under Sentry issue
DOFEK-MOBILE-3D and rejected the purchase call. JavaScript reported the same
rejection under Sentry issue DOFEK-MOBILE-3E on the shared trace. The
December 11 Sentry review still showed one occurrence of DOFEK-MOBILE-3E.
[JavaScript issue](https://east-bay-software.sentry.io/issues/DOFEK-MOBILE-3E) ·
[Native issue](https://east-bay-software.sentry.io/issues/DOFEK-MOBILE-3D) ·
[Shared trace](https://east-bay-software.sentry.io/explore/traces/trace/f24942461745420cac560ca2b701afd8) ·
[Shared incident record](../production-incident-baseline.md#2026-12-07--storekit-subscription-failure-reported-twice)

PR #3626 removed the duplicate Sentry report while preserving the Settings
error. The December 7 production OTA targeted a different runtime from the
affected embedded build `1796412961`. Replacement build `1796692851`
(`1.2.3313`) included the fix and PR #3627's diagnostics. It reached internal
TestFlight and App Store distribution. Later telemetry for the affected account
still showed the original build.
[Deduplication PR](https://github.com/Asherlc/dofek/pull/3626) ·
[OTA publication](https://github.com/Asherlc/dofek/actions/runs/47877181959/job/146832011999) ·
[Diagnostics PR](https://github.com/Asherlc/dofek/pull/3627) ·
[Replacement build release](https://github.com/Asherlc/dofek/actions/runs/47967266142) ·
[App Store Connect](https://appstoreconnect.apple.com/apps/6760842046/distribution)

A read-only production database check on December 11 found no Apple transaction
or subscription recorded for the affected account. Axiom returned no verification
or Apple webhook requests for the query with a start of December 7 at 15:10 UTC
and a requested end of December 11 at 06:00 UTC.
Apple's notification history returned zero records in production and sandbox
through December 11 at 05:44 UTC. The underlying StoreKit cause, installation
source, charge outcome, and purchase recovery remain unconfirmed.
[Transaction verification flow](https://github.com/Asherlc/dofek/blob/480efb1190670a074c954c80b1cb54732238e24e/packages/mobile/lib/app-store-billing.ts#L67-L77) ·
[Apple notification history](https://developer.apple.com/documentation/appstoreserverapi/get-notification-history)
