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
same two reservations. Dofek accepted 532 input samples across the two
retries and returned HTTP 200 for each. Axiom recorded 64 realtime rows
published to Redpanda at 19:28:26.718 UTC from the batch of 32 accepted samples
and 500 IMU rows at 19:28:27.014 UTC from the batch of 500 accepted samples.
Delivery to the broker was delayed about 58 minutes. Distinct later batches
from both streams published from the same queue generation.
Exact device retirement events and downstream chart visibility remain unverified.
[Broker publication and origin responses][recovery] ·
[Later batch publications][later-batches] ·
[TestFlight build](https://github.com/Asherlc/dofek/actions/runs/48622905040/job/149425848476)

The iPhone validated the response URL against the configured origin. An Axiom
search of Dofek's origin logs from 18:29:40 to 18:30:12 UTC found no records
matching either original attempt ID. Traefik access logs cover only 5xx
responses. The issuer and reason for the two 409s remain unknown. The upgrade
included the existing reservation storage change, which preserves pre-upgrade
batches and leaves 409 handling unchanged. No additional code change was made
for this incident.
[Original-attempt origin log search][original-attempts] ·
[Reservation change](https://github.com/Asherlc/dofek/pull/3657) ·
[WHOOP upload correlation runbook](../whoop-ble-protocol.md#correlating-an-interrupted-upload)

[recovery]: https://app.axiom.co/asherlc-9e63/query?initForm=%7B%22apl%22%3A%22%5B%27dofek-logs%27%5D%20%7C%20where%20_time%20between%20%28datetime%282026-12-10T19%3A28%3A26Z%29%20..%20datetime%282026-12-10T19%3A28%3A28Z%29%29%20%7C%20where%20trace_id%20in%20%28%273be68b436921996366c123da862a0369%27%2C%27ffdef9de79c4fdf3deb2b7456ba8b1ed%27%29%20%7C%20where%20body%20contains%20%27%5Bsensor-upload%5D%27%20%7C%20extend%20d%3D%5B%27attributes.custom%27%5D%20%7C%20project%20_time%2C%20body%2C%20trace_id%2C%20procedure%3Dd%5B%27procedure%27%5D%2C%20status%3Dd%5B%27httpStatus%27%5D%2C%20boundary%3Dd%5B%27boundary%27%5D%2C%20acceptedSampleCount%3Dd%5B%27acceptedSampleCount%27%5D%2C%20publishedRowCount%3Dd%5B%27publishedRowCount%27%5D%20%7C%20sort%20by%20_time%20asc%22%2C%22queryOptions%22%3A%7B%22startTime%22%3A%222026-12-10T19%3A28%3A26Z%22%2C%22endTime%22%3A%222026-12-10T19%3A28%3A28Z%22%7D%7D
[later-batches]: https://app.axiom.co/asherlc-9e63/query?initForm=%7B%22apl%22%3A%22%5B%27dofek-logs%27%5D%20%7C%20where%20_time%20between%20%28datetime%282026-12-10T19%3A28%3A28Z%29%20..%20datetime%282026-12-10T19%3A28%3A35Z%29%29%20%7C%20where%20body%20%3D%3D%20%27%5Bsensor-upload%5D%20upload_published%27%20%7C%20extend%20d%3D%5B%27attributes.custom%27%5D%20%7C%20where%20tostring%28d%5B%27boundary%27%5D%29%20%3D%3D%20%27redpanda%27%20%7C%20extend%20generation%3Dtostring%28d%5B%27bufferInstanceId%27%5D%29%2C%20stream%3Dtostring%28d%5B%27stream%27%5D%29%2C%20batchId%3Dtostring%28d%5B%27batchId%27%5D%29%20%7C%20join%20kind%3Dinner%20%28%5B%27dofek-logs%27%5D%20%7C%20where%20_time%20between%20%28datetime%282026-12-10T19%3A28%3A26Z%29%20..%20datetime%282026-12-10T19%3A28%3A28Z%29%29%20%7C%20where%20trace_id%20in%20%28%273be68b436921996366c123da862a0369%27%2C%27ffdef9de79c4fdf3deb2b7456ba8b1ed%27%29%20and%20body%20%3D%3D%20%27%5Bsensor-upload%5D%20upload_published%27%20%7C%20extend%20d%3D%5B%27attributes.custom%27%5D%20%7C%20project%20generation%3Dtostring%28d%5B%27bufferInstanceId%27%5D%29%2C%20stream%3Dtostring%28d%5B%27stream%27%5D%29%2C%20retryBatchId%3Dtostring%28d%5B%27batchId%27%5D%29%29%20on%20generation%2C%20stream%20%7C%20where%20batchId%20!%3D%20retryBatchId%20and%20isnotempty%28batchId%29%20%7C%20summarize%20firstPublished%3Dmin%28_time%29%20by%20stream%2C%20batchId%20%7C%20sort%20by%20firstPublished%20asc%22%2C%22queryOptions%22%3A%7B%22startTime%22%3A%222026-12-10T19%3A28%3A26Z%22%2C%22endTime%22%3A%222026-12-10T19%3A28%3A35Z%22%7D%7D
[original-attempts]: https://app.axiom.co/asherlc-9e63/query?initForm=%7B%22apl%22%3A%22%5B%27dofek-logs%27%5D%20%7C%20where%20_time%20between%20%28datetime%282026-12-10T18%3A29%3A40Z%29%20..%20datetime%282026-12-10T18%3A30%3A12Z%29%29%20%7C%20where%20%5B%27service.name%27%5D%20%3D%3D%20%27dofek-web%27%20%7C%20extend%20d%3D%5B%27attributes.custom%27%5D%20%7C%20where%20tostring%28d%5B%27uploadAttemptId%27%5D%29%20in%20%28%27ba62bbc9-861c-4fd5-84e9-707b44d637f7%27%2C%278d0341a4-e11d-45f1-beab-b85b248f950c%27%29%20%7C%20project%20_time%2C%20body%2C%20trace_id%2C%20procedure%3Dd%5B%27procedure%27%5D%2C%20status%3Dd%5B%27httpStatus%27%5D%20%7C%20sort%20by%20_time%20asc%22%2C%22queryOptions%22%3A%7B%22startTime%22%3A%222026-12-10T18%3A29%3A40Z%22%2C%22endTime%22%3A%222026-12-10T18%3A30%3A12Z%22%7D%7D
