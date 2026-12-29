# DOFEK-MOBILE-2M — WHOOP upload timeouts on December 11, 2026

[Sentry][issue] recorded 75 native `NSURLErrorDomain -1001` events across 11
releases for one user, from 2026-11-15 22:42:07.836564 UTC through
2026-12-11 01:04:46.588 UTC. On build `1.2.3324 (1796927307)`, release
`ac69bfd8c`, 23 timeouts affected 20 distinct WHOOP reservations. For those 20
sampled reservations, matching native and origin logs confirmed that Redpanda
accepted all 4,708 source samples and that the app retired all 20 reservations
32–136 seconds after the timed-out attempts. Downstream chart visibility and
recovery for the full historical cohort remain unverified.
[Sentry trace][cohort] · [Native attempt and retirement logs][attempts]

## Where the attempts failed

Nine of the 23 timed-out attempts matched an origin request that completed
with HTTP 200. Seven origin responses finished before the device reported its
timeout. The other two finished afterward on December 11:

- The IMU attempt timed out at 00:00:18.999 UTC. The origin received it at
  00:00:08.349 and finished at 00:00:23.013 after 14.700 seconds, with
  14.647 seconds in `insertBatch`. [IMU timeout][imu-timeout]
- The realtime attempt timed out at 00:00:18 UTC. The origin received it at
  00:00:15.068 and finished at 00:00:23.722 after 8.668 seconds.
  [Realtime timeout][realtime-timeout]

Both attempts published after the device reported the timeout. The retained
logs bound the origin delays. The waits inside the write path remain unresolved.
[Origin timing and publication][origin-latency]

The other 14 attempts had no matching origin receipt. Nine reported zero
request body bytes in URLSession metrics, including all three timeouts at
01:04:46.550–01:04:46.588 UTC. Origin health probes responded during that burst.
Request-level edge evidence is missing, so the interruption remains unlocated.
The same three reservations then reported connection losses tracked in
[Sentry issue DOFEK-MOBILE-2K][connection-loss] before publishing at
01:07:01.828–01:07:02.020 UTC and retiring on the phone.
[Latest timeout][latest] · [Origin recovery][origin-recovery] ·
[Native retirement][retirement]

## Recovery and disposition

The [shipped uploader][uploader] retains failed reservations and retries them.
It retires a batch after validating the acknowledgment. The affected build
already contained [bounded execution][bounded] and the [queue-body
change][queue-body]. The observed recovery used this existing behavior.
The timeout trigger remains unresolved and no new software fix was identified.

The older [2B app session][http-session] contains both transport errors and
later explicit HTTP 409 responses for different attempts. The reports share
the native uploader and durable outbox. A causal link to the 409s remains
unverified. On recurrence, match the upload attempt to the origin response
before attributing the delay, then verify batch publication and native
retirement. [WHOOP diagnostic procedure][runbook]

[issue]: https://east-bay-software.sentry.io/issues/DOFEK-MOBILE-2M
[cohort]: https://east-bay-software.sentry.io/explore/traces/trace/f720fd29957a4e6d840bfea7f5f7cbe6
[attempts]: https://east-bay-software.sentry.io/explore/logs/?logsQuery=trace%3Af720fd29957a4e6d840bfea7f5f7cbe6%20operation%3Awhoop_upload_attempt
[imu-timeout]: https://east-bay-software.sentry.io/issues/DOFEK-MOBILE-2M/events/3ca10f8925ea4df48c8e10ad105e1eb7/
[realtime-timeout]: https://east-bay-software.sentry.io/explore/logs/?project=-1&logsPinned=01a2626692067f3aa5ede42abc61a0f8
[origin-latency]: https://app.axiom.co/asherlc-9e63/query?initForm=%7B%22apl%22%3A%22%5B'dofek-logs'%5D%20%7C%20where%20trace_id%20in%20('7f6b43aeb1f65876f9bc057101172c6e'%2C%20'f36078c2d97a7a9e8e5102af61f2555d')%20%7C%20extend%20d%3D%5B'attributes.custom'%5D%20%7C%20project%20_time%2C%20body%2C%20trace_id%2C%20elapsedMs%3Dtoint(d%5B'elapsedMs'%5D)%2C%20insertBatchMs%3Dtoint(d%5B'insertBatchMs'%5D)%2C%20rows%3Dtoint(d%5B'publishedRowCount'%5D)%2C%20httpStatus%3Dtoint(d%5B'httpStatus'%5D)%20%7C%20sort%20by%20_time%20asc%22%2C%22queryOptions%22%3A%7B%22startTime%22%3A%222026-12-11T00%3A00%3A00Z%22%2C%22endTime%22%3A%222026-12-11T00%3A00%3A40Z%22%7D%7D
[connection-loss]: https://east-bay-software.sentry.io/issues/DOFEK-MOBILE-2K
[latest]: https://east-bay-software.sentry.io/issues/DOFEK-MOBILE-2M/events/a3d0215320074ba5992ebf2e41a71d3f/
[origin-recovery]: https://app.axiom.co/asherlc-9e63/query?initForm=%7B%22apl%22%3A%22%5B'dofek-logs'%5D%20%7C%20where%20trace_id%20in%20('ad9831fde283ecde6d55657170304bb6'%2C%20'2195d720141fbdaf6dc0de6683e860d9'%2C%20'22f700ee22e72055819ac50ca963a57b')%20%7C%20extend%20d%3D%5B'attributes.custom'%5D%20%7C%20project%20_time%2C%20body%2C%20trace_id%2C%20elapsedMs%3Dtoint(d%5B'elapsedMs'%5D)%2C%20insertBatchMs%3Dtoint(d%5B'insertBatchMs'%5D)%2C%20rows%3Dtoint(d%5B'publishedRowCount'%5D)%2C%20httpStatus%3Dtoint(d%5B'httpStatus'%5D)%20%7C%20sort%20by%20_time%20asc%22%2C%22queryOptions%22%3A%7B%22startTime%22%3A%222026-12-11T01%3A07%3A00Z%22%2C%22endTime%22%3A%222026-12-11T01%3A07%3A06Z%22%7D%7D
[retirement]: https://east-bay-software.sentry.io/explore/logs/?project=-1&logsPinned=01a262a3a74070c89332575403cbfb14
[uploader]: https://github.com/Asherlc/dofek/blob/ac69bfd8c956064eae4c271a65ed568e0c2a7da2/packages/mobile/modules/whoop-ble/ios/WhoopBleBackgroundUploader.swift#L330-L389
[bounded]: https://github.com/Asherlc/dofek/pull/3612
[queue-body]: https://github.com/Asherlc/dofek/pull/3657
[http-session]: https://east-bay-software.sentry.io/explore/traces/trace/4202ea57f68b4b649423ce61c009a22d
[runbook]: ../whoop-ble-protocol.md#diagnosing-capture-upload-and-visibility
