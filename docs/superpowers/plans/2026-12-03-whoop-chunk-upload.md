# WHOOP Chunk Upload Implementation Plan

> **For agentic workers** Use the repository's Paseo implementation profile
> and the test-driven-development workflow. Complete and review each task in order.

**Goal** Reduce total iOS WHOOP queue writes per confirmed sample.

**Architecture** Keep the existing SQLite transaction and transport contracts.
Reserve and delete compressed chunks as units, and drain installed queues with
their original row and batch identities preserved.

**Tech stack** Swift, SQLite WAL, XCTest and MetricKit.

**Spec** [WHOOP uploads from compressed SQLite chunks](../specs/2026-12-03-whoop-chunk-upload-design.md).

## Global constraints

- Run the failing regression before implementation. Keep FULL synchronous
  capture, current request limits, account binding, and per-stream retry behavior.
- Use the stable batch ID and generation for exact acknowledgment. Never remove
  pending data on malformed payloads, transaction failure, or stale completion.
- Preserve the current database's queued and in-flight data through upgrade.
  Verify rollback behavior using the old inbox and batch SQL against real SQLite.
- Keep physical iPhone evidence distinct from native macOS replay results.

## Tasks

1. Add the failing lifetime write-budget replay alongside the native store
   tests. Drive real capture, reservation and acknowledgment with the same
   deterministic high-volume inputs through a final checkpoint. Record total
   bytes and confirmed samples on the old implementation.
2. Add real SQLite tests for chunk reservation and exact retirement, reopen
   with an existing reservation, upgrade with indexed rows, mixed devices and
   request limits, cutoff invalidation and legacy SQL, and account cleanup.
   Preserve `WhoopBleSampleStore.reserve`, `acknowledge`, `pendingBatches`, and
   the uploader's public interface. Implement the transactional chunk schema,
   bounded reservation, compatible cutoff and batch deletion, snapshot reads,
   and direct scheduling. Convert tests of eager promotion into assertions of
   the same user-visible durability and delivery requirements.
   Keep schema changes and the generation trigger replacement in one
   transaction. Recreate the trigger explicitly so the migration also works
   when SQLite uses legacy ALTER TABLE behavior. Bound reservation candidate
   reads by the request size and avoid a full chunk count for scheduling.
3. Review the actual diff and the recorded red and green runs. Run the entire
   native WHOOP suite, focused mobile tests, repository lint and recursive
   typechecks. Verify release-device writes and delivery when a suitable
   physical device is available. Record the results and remaining validation
   limits in the module documentation and incident baseline.
