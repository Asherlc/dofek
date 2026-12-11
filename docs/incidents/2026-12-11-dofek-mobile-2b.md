# DOFEK-MOBILE-2B — WHOOP HTTP 409 and retry recovery

On December 10, 2026, two live uploads from one backgrounded iPhone on
Dofek 1.2.3320 (build `1796830132`) received HTTP 409. The IMU upload failed at
18:29:48.281 UTC with 500 samples and the realtime upload failed at
18:30:01.251 UTC with 32 samples. The native uploader rejected both responses
before acknowledgment validation, kept both SQLite reservations pending, and
paused those two streams. Sensor-record uploads continued.
[IMU event](https://east-bay-software.sentry.io/issues/7828344976/events/a5dbeb60c62b4b8fbe4bf25d2ec996c7/) ·
[Realtime event](https://east-bay-software.sentry.io/issues/7828344976/events/d87fd248a75942c1b8e87e90f875b98f/)

After build `1796927307` started, the same queue generation retried the
same two reservations. Axiom recorded Redpanda accepting the 32 realtime
samples at 19:28:26.718 UTC and the 500 IMU samples at 19:28:27.014 UTC.
Dofek's origin returned HTTP 200 for both retries. Delivery to the broker
was delayed about 58 minutes. Subsequent batches published from both streams.
Exact device retirement events and downstream chart visibility remain unverified.
[Broker publication and origin responses][recovery] ·
[TestFlight build](https://github.com/Asherlc/dofek/actions/runs/48622905040/job/149425848476)

The iPhone validated the response URL against the configured origin. Axiom
had no matching Dofek origin response or ingestion record for either original
attempt, and Traefik access logs cover only 5xx responses. The issuer and reason
for the two 409s remain unknown. The upgrade included the existing reservation
storage change, which preserves pre-upgrade batches and leaves 409 handling
unchanged. No additional code change was made for this incident.
[Reservation change](https://github.com/Asherlc/dofek/pull/3657) ·
[WHOOP upload correlation runbook](../whoop-ble-protocol.md#correlating-an-interrupted-upload)

[recovery]: https://app.axiom.co/asherlc-9e63/query?initForm=%7B%22apl%22%3A%22%5B%27dofek-logs%27%5D%20%7C%20where%20_time%20between%20%28datetime%282026-12-10T19%3A28%3A26Z%29%20..%20datetime%282026-12-10T19%3A28%3A28Z%29%29%20%7C%20where%20trace_id%20in%20%28%273be68b436921996366c123da862a0369%27%2C%27ffdef9de79c4fdf3deb2b7456ba8b1ed%27%29%20%7C%20where%20body%20contains%20%27%5Bsensor-upload%5D%27%20%7C%20extend%20d%3D%5B%27attributes.custom%27%5D%20%7C%20project%20_time%2C%20body%2C%20trace_id%2C%20procedure%3Dd%5B%27procedure%27%5D%2C%20status%3Dd%5B%27httpStatus%27%5D%2C%20boundary%3Dd%5B%27boundary%27%5D%2C%20accepted%3Dd%5B%27acceptedSampleCount%27%5D%20%7C%20sort%20by%20_time%20asc%22%2C%22queryOptions%22%3A%7B%22startTime%22%3A%222026-12-10T19%3A28%3A26Z%22%2C%22endTime%22%3A%222026-12-10T19%3A28%3A28Z%22%7D%7D
