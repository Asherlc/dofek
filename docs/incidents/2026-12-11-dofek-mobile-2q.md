# 2026-12-11 (UTC) — WHOOP capture disk-write warnings

[DOFEK-MOBILE-2Q](https://east-bay-software.sentry.io/issues/7852012407/)
recorded six handled MetricKit warnings for one user from
`2026-11-17T04:35:51.848Z` through `2026-12-10T17:44:11.578Z` as reported by
MetricKit. No thread was marked crashed. Later upload breadcrumbs show that
uploads continued, including 50 HTTP 200 responses and 50 `outbox_retired`
entries in the latest reporting session. Delivery of the samples from the
captured notification and overall capture completeness remain unverified.
[Latest Sentry event](https://east-bay-software.sentry.io/issues/7852012407/events/a9418342cc4e40c4b5df8becee281853/).

All six stacks sampled a Bluetooth notification through
`WhoopBleBackgroundUploader.append` and `WhoopBleSampleStore.transactionLocked`
to SQLite's `walWriteOneFrame` and `pwrite`. The shipped capture path commits
compressed sample chunks before returning from the notification callback.
MetricKit reports total writes for the diagnostic period and provides a sampled
stack. The December 10 attachments provide no signpost data for assigning write
volume to capture or to an individual commit.
[Shipped capture path](https://github.com/Asherlc/dofek/blob/ac69bfd8c956064eae4c271a65ed568e0c2a7da2/packages/mobile/modules/whoop-ble/ios/WhoopBleBackgroundUploader.swift#L113-L139)
· [Apple disk-write diagnostics](https://developer.apple.com/documentation/xcode/reducing-disk-writes).

The December 10 report at `16:45:19.995Z` sampled build `1796830132`
(`086a87f21`). The report timestamped `17:44:11.578Z` sampled build `1796927307`
(`ac69bfd8c`). In both cases the executable UUID in the Apple call tree matches
the signed archive. The second timestamp predates the source commit at
`18:28:27Z` and the TestFlight upload at `19:21:26Z`. Sentry stored the report
attachment at `23:13:36.597Z`. The UUID confirms the sampled build. The exact
write window remains unresolved.
[Earlier report](https://east-bay-software.sentry.io/issues/7852012407/events/2ce497ef332d414caf6164eede185191/)
· [Earlier archive](https://github.com/Asherlc/dofek/actions/runs/48336842963/job/148420559124)
· [Later archive](https://github.com/Asherlc/dofek/actions/runs/48616616556/job/149403508161)
· [TestFlight upload](https://github.com/Asherlc/dofek/actions/runs/48622905040/job/149425848476).

The shipped capture reductions use 1 KiB pages and compressed chunks. The
latest sampled build also contains the upload-side reductions in #3602 and
#3657, tracked under DOFEK-MOBILE-2Z. Eleven focused SQLite regressions passed
locally. The cause of the remaining excessive write volume is unresolved.
Keep 2Q open pending a matched physical-iPhone run measuring `stage_samples`
writes per received sample alongside reservation, acknowledgment, and
checkpoint activity.
[Earlier capture investigation](../production-incident-baseline.md#2026-11-19--whoop-capture-disk-write-warning-recurred-after-the-page-size-reduction)
· [#3602](https://github.com/Asherlc/dofek/pull/3602)
· [#3657](https://github.com/Asherlc/dofek/pull/3657)
· [DOFEK-MOBILE-2Z](https://east-bay-software.sentry.io/issues/7857169057/).
