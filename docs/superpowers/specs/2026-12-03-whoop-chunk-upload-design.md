# WHOOP uploads from compressed SQLite chunks

DOFEK-MOBILE-2Z recurred after capture batching and checkpoint tuning. The
completion stack runs through a SQLite WAL commit. The app-emitted WHOOP
queue-write log for earlier build `1796182597` reported 116.7 MB of logical
writes across 203 acknowledgment intervals.
[Sentry acknowledgment log](https://east-bay-software.sentry.io/explore/logs/?project=-1&logsPinned=01a23a89fea678fa9f26b220a28a4aee).

The affected build `1796334044` reported 1.07 GB of app-wide writes over the
MetricKit diagnostic period. The amount attributable to acknowledgment on that
build remains unmeasured.
[Incident evidence](../../production-incident-baseline.md#2026-12-03-utc--whoop-upload-acknowledgment-disk-write-warning-recurred).

## Decision

Keep the native SQLite store and serve uploads directly from the compressed
notification chunks introduced in [#3431](https://github.com/Asherlc/dofek/pull/3431).
Reserve whole chunks under one immutable upload identity and retire the
acknowledged chunks atomically. This removes steady-state expansion, reservation
updates, and deletion for each indexed sample. The existing indexed rows and
reservations can drain under their existing rules during upgrade. A head chunk
too large for a bounded upload may be split at the request boundary using the
same bounded row path for that chunk.

The existing checkpoints and upload-acknowledgment index already address
checkpoint frequency and full-queue scans. They leave index maintenance for
each sample. A separate file spool would introduce another recovery protocol
alongside SQLite and iOS background uploads.
[Checkpoint change](https://github.com/Asherlc/dofek/pull/3472)
· [Acknowledgment index](https://github.com/Asherlc/dofek/pull/3184).

## Storage and recovery

- Preserve synchronous capture, stream and device ordering, existing request
  bounds, retained offline samples, stable batch identities and bodies, and
  independent stream scheduling. A validated acknowledgment advances counters
  and deletes exactly the reserved data for its current account generation.
- Keep one physical chunk table. Migrate the current inbox through transactional
  SQLite schema changes that preserve row identities and encoded payloads.
  Expose unreserved chunks to the previous binary through its existing inbox
  interface. Keep prior-format batches readable in both directions and make
  batch deletion and the persisted erasure cutoff apply to chunk reservations
  at the database boundary. The previous binary applies a persisted partial
  cutoff before starting upload scheduling. Its eager inbox promotion still
  needs temporary storage when it resumes an offline backlog.
- A cutoff invalidates an overlapping reservation as a unit, returns its chunks
  to the queue, and removes exactly the samples at or before the cutoff.
  Remaining samples can receive a fresh identity. Owner changes, sign-out and
  whole-account erasure remove reserved and unreserved data, even if a payload
  cannot be decoded. The generation fence and cutoff survive process restart.
  [SQLite schema changes](https://www.sqlite.org/lang_altertable.html)
  · [SQLite triggers](https://www.sqlite.org/lang_createtrigger.html).
- Maintain an exact count of unreserved samples in the SQLite transaction so
  the Bluetooth device-state publisher can read counts with bounded work.
  Clearing the whole queue resets the count within the bulk delete transaction.
  [SQLite bulk deletion](https://www.sqlite.org/lang_delete.html#the_truncate_optimization).

## Acceptance

Replay the same realistic capture, reservation and acknowledgment workload
on both queue formats. Verify the confirmed sample counts and compare SQLite
bytes written per confirmed sample through the final checkpoint. Include
transport body bytes where the test can observe them. Use the existing
MetricKit stages and a physical iPhone File Activity trace to verify the
device result. Cover legacy upgrade, older-binary acknowledgment and cutoff,
process restart, partial erasure and stale completions with real SQLite tests.
[Apple disk-write profiling](https://developer.apple.com/documentation/xcode/reducing-disk-writes).
