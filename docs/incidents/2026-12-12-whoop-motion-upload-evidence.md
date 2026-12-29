# December 12 WHOOP motion upload evidence

This sanitized extract covers WHOOP motion upload failures from
December 10, 2026 at 00:00 UTC through December 12 at 12:32 UTC
(inclusive).

## Same reservation on December 12

The two rows describe different attempts for the same reservation.
Phone timestamps from Sentry have whole second precision.

| Attempt | Axiom broker publication UTC | Axiom origin finished UTC | Sentry mobile UTC | Sentry outcome | Phone HTTP | Transferred bytes | Response end | Acknowledgment |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| First attempt | 12:32:10.495 | 12:32:10.508 HTTP 200 | 12:32:10 | transport_error -1005 | 200 | 44 | Missing | Unvalidated and pending |
| Retry attempt | 12:32:47.241 | 12:32:47.246 HTTP 200 | 12:32:47 | outbox_retired | 200 | 44 | Present | Validated |

The phone timestamps are 37 seconds apart from 12:32:10 to 12:32:47.

## Cohort by day of first motion failure

Day grouping uses the UTC day of first motion failure.

| UTC day | Failed attempts | Zero transferred bytes | HTTP 200 with 44 bytes and missing end | Reservations retired | Published once | Published twice | Published three times |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2026-12-10 | 20 | 18 | 2 | 16 | 12 | 4 | 0 |
| 2026-12-11 | 21 | 21 | 0 | 14 | 12 | 1 | 1 |
| 2026-12-12 | 4 | 3 | 1 | 4 | 3 | 1 | 0 |
| Total | 45 | 42 | 3 | 34 | 27 | 6 | 1 |

Six reservations were published twice and one was published three
times. Seven reservations had repeat publication.

## Extraction method

Sentry source is `dofek-mobile` `whoop_upload_attempt` logs filtered to
`stream` `imu` with `transportErrorCode` `-1005` on failure rows. Each
reservation's validated `outbox_retired` event is matched to one failed
attempt through `recoveredFromUploadAttemptId` pointing to that failed
`uploadAttemptId`. A reservation may have multiple failures. The 46 logs
include two entries for one attempt, so counts deduplicate by
`uploadAttemptId`.
Axiom source is `dofek-logs` `upload_response` joined on attempt.
Publication counts use distinct attempts with `upload_published` at the
`redpanda` boundary per matching `bufferInstanceId` and `batchId`.
Correlation follows [Correlating an interrupted upload](../whoop-ble-protocol.md#correlating-an-interrupted-upload).
