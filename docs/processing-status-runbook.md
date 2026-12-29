# Processing Status Architecture and Runbook

Use this document to deploy, monitor, or diagnose the durable processing status
shown in the web and mobile applications.

## What the Status Proves

Each provider sync or file import creates a tenant-scoped operation in Postgres.
Append-only stage events record ingest, canonical commit, CDC, analytics, and
cache-refresh facts. The current state is derived from the latest fact for each
operation, dataset, and emitted output path.

Relational data and metric-stream data are independent:

| Output actually emitted | Canonical evidence | ClickHouse arrival evidence |
| --- | --- | --- |
| Postgres relational rows | A Postgres processing marker written after the provider/import write completes, with the current WAL location | The exact operation/dataset/batch marker exists in the destination table assigned to that flow: `postgres_fitness.processing_flow_marker` for the fitness mirror or `postgres_fitness.processing_flow_marker_provider_inventory` for the provider-inventory mirror |
| Redpanda metric batch | A stable batch ID and expected event count recorded after broker publication | The exact operation/batch receipt with the same count exists in `ingest.metric_stream_processing_acknowledgement` |
| No rows for a path | No output-manifest row | The path is skipped and cannot block readiness |

The relational marker is a causal fence, not a second copy of the provider
payload and not an assertion that metric samples also exist. PostgreSQL LSNs are
monotonically increasing byte positions in WAL and can be used to measure
replication progress ([PostgreSQL WAL internals](https://www.postgresql.org/docs/current/wal-internals.html),
[`pg_lsn`](https://www.postgresql.org/docs/current/datatype-pg-lsn.html)). PeerDB
performs its initial load and then continuously applies WAL changes to
ClickHouse ([PeerDB Postgres-to-ClickHouse CDC](https://docs.peerdb.io/mirror/cdc-pg-clickhouse)).
The exact marker in the destination, rather than an unrelated maximum domain
timestamp, proves that the relevant replication flow crossed the fence.

PeerDB deployment canaries write the null-user parent operation and one exact
`processing_flow_marker` row in a single Postgres transaction. They do not
record relational output, stage events, or reconciliation work: the canary
proves only that the destination mirror can observe its marker. Normal
provider/import writes continue to use the processing event store and its
outbox.

Metric rows remain on the direct Redpanda-to-ClickHouse path. The producer puts
each batch-completed marker in the same topic partition as the batch. Kafka
guarantees write/read order within a topic partition, not across partitions
([Apache Kafka introduction](https://kafka.apache.org/documentation/)). The sink
writes the ClickHouse receipt only after applying the preceding metric events.
The Postgres `processing_queue_outbox` contains reconciliation work identifiers
only; it never contains metric payloads.

## Processing dataset state backfill

The append-only ledger remains authoritative while this work runs and
existing readers continue to use it.
The table and triggers are defined in
[migration 0209](../drizzle/0209_processing_dataset_state.sql)
and the backfill is
[the operator script](../scripts/backfill-processing-dataset-state.sql).
Run the script manually in bounded chunks rather than inline
during deployment.
Connect using the approved psql environment and verify the
destination database in that session before running any write.

### Run one chunk at a time

Run commands from the repository root.
Use the previous chunk end as the starting cursor and fetch the
next ids in order.
For the first chunk omit the `WHERE id > ...` filter so the
minimum UUID is included.

```sql
SELECT id
FROM fitness.processing_operation
ORDER BY id
LIMIT 500;
```

For later chunks start after the previous chunk end.

```sql
SELECT id
FROM fitness.processing_operation
WHERE id > '<previous-last-id>'::uuid
ORDER BY id
LIMIT 500;
```

Take the first returned id as `first_id` and the last returned
id as `last_id` for the chunk.

```bash
psql -v ON_ERROR_STOP=1 \
  -v first_id='<first-id>' \
  -v last_id='<last-id>' \
  -f scripts/backfill-processing-dataset-state.sql
```

Stop on the first error and resolve it before running another
chunk.
Repeating a completed chunk is safe because output evidence can
only be added and a stage can only advance to a newer sequence
with its matching status.
Coordinate chunk timing with account erasure and do not run a
chunk for an account while its erasure is in progress.
Watch write volume and lock waits during each chunk and pause
if normal processing is being delayed.

### Check the chunk in the same snapshot

Run both directions of the comparison in one psql session
inside a repeatable read transaction so the grouped rows and
the state rows come from the same snapshot.
In a copy of the script keep the queries through the grouped
result and replace the final insert with the comparison below.

```sql
SELECT operation_id, dataset_key, has_output,
  analytics_sequence, analytics_status,
  cache_sequence, cache_status
FROM grouped
EXCEPT ALL
SELECT operation_id, dataset_key, has_output,
  analytics_sequence, analytics_status,
  cache_sequence, cache_status
FROM fitness.processing_dataset_state
WHERE operation_id >= :'first_id'::uuid
  AND operation_id <= :'last_id'::uuid;
```

Run the same comparison with the sides reversed and require
zero rows in both directions.
Then check the awaiting and without output totals for the
chunk below.
The awaiting totals are candidates before the ingest, CDC and
user gates.

```sql
SELECT
  count(*) FILTER (WHERE has_output AND
    coalesce(analytics_status, '') NOT IN
      ('succeeded', 'skipped', 'failed', 'cancelled'))
    AS awaiting_analytics_candidates,
  count(*) FILTER (WHERE has_output AND
    analytics_status IN ('succeeded', 'skipped') AND
    coalesce(cache_status, '') NOT IN
      ('succeeded', 'skipped', 'failed', 'cancelled'))
    AS awaiting_cache_refresh_candidates,
  count(*) FILTER (WHERE NOT has_output) AS without_output
FROM fitness.processing_dataset_state
WHERE operation_id >= :'first_id'::uuid
  AND operation_id <= :'last_id'::uuid;
```

### Finish the full range

Continue until the full operation range is covered and validated.
Change readers only in a later release after coverage and chunk
checks pass for the full range.
Rollback uses the old ledger readers because they do not depend
on this table.
PostgreSQL documentation covers
[trigger definition](https://www.postgresql.org/docs/current/trigger-definition.html)
and
[INSERT ON CONFLICT](https://www.postgresql.org/docs/current/sql-insert.html#sql-on-conflict).

## Runtime Progression

1. The provider/import worker records ingest lifecycle events and an output
   manifest containing only paths that emitted rows.
2. The worker records relational fences and/or published metric batches, then
   queues reconciliation work in Postgres.
3. The production `processing-reconciliation` service runs the reconciliation
   script synchronously, then waits 300 seconds before the next run. It compares
   each pending operation with exact ClickHouse evidence and queues analytics
   only after ingestion succeeds and every emitted path for a dataset is
   present. It observes ingestion before loading the output manifest so a
   concurrent final commit remains pending for the next pass. It dispatches a
   combined analytics-refresh request before completing reconciliation outbox
   work. Active ingestion and dispatch failures leave the outbox pending for
   the next run. A dataset with terminal analytics does not request another
   build while other datasets are still waiting for replication. These checks
   use the [latest operation facts](../src/processing/processing-reconciler.ts).
   The 12-hour `processing_stalled` cutoff measures inactivity from the newest
   producer reconciliation-outbox row, so fresh output keeps an older operation
   active. Reconciliation polls and dispatch bookkeeping do not refresh this
   clock; see the [pending-output selection and cutoff](../src/processing/processing-reconciler.ts).
   After a late [metric receipt](../src/metric-stream/clickhouse-sink.ts) is durable,
   the [live consumer](../src/metric-stream/clickhouse-sink-runtime.ts) asks the
   [reconciler](../src/processing/processing-reconciler.ts) to recheck the
   matching overdue job. It checks the operation, batch, expected count and
   latest metric replication state. A receipt dispatched during a stale check
   stays available for the next pass. Before writing stage events, each pass
   locks the operation and checks whether a missing output has since succeeded.
   It retains confirmed outputs, skips outdated waiting or failure events, and
   leaves outbox closure to the newer pass. The producer timestamp and earlier
   failure remain intact. Analytics still requires successful ingestion and
   exact evidence for every emitted path.
4. Independently, the `cdc-health` service runs
   `scripts/check-clickhouse-cdc.ts` every five minutes and records only the
   bounded CDC result for its health probe.
5. The analytics worker consumes immediate refresh requests and periodic
   maintenance requests through one BullMQ queue. Pending requests combine
   until a job starts; requests arriving during a build create one subsequent
   batch. Queue-wide concurrency of one keeps these builds sequential across
   consumers. See BullMQ's [deduplication pattern](https://docs.bullmq.io/patterns/deduplication)
   and [global concurrency](https://docs.bullmq.io/guide/queues/global-concurrency).
   Each build snapshots eligible operations before starting dbt and records
   results only for that snapshot, so an update arriving mid-build waits for
   the next build. The worker runs every production dbt model sequentially and
   records the status of every selected model. dbt writes execution status only for
   executed nodes to `run_results.json`; those identifiers are resolved through
   the full project `manifest.json` ([dbt run results](https://docs.getdbt.com/reference/artifacts/run-results-json),
   [dbt manifest](https://docs.getdbt.com/reference/artifacts/manifest-json)).
6. The cache warmer records each registered query-family outcome. A dataset is
   ready only after its required analytics and cache work succeeds or is
   explicitly skipped.

All event writes are idempotent. Re-running the reconciler, analytics build, or
cache warmer may reuse the same facts without duplicating lifecycle state.

## Customer Alerts

Failure alerts require a current recorded failed stage fact. The
[state reducer](../src/processing/processing-state.ts) distinguishes those facts
from an inferred `blocked` state, which means a required next stage has not
been recorded. The [alert repository](../packages/server/src/repositories/processing-repository.ts)
includes only failed datasets in failure alerts. Stalled updates remain visible
as “waiting to continue” processing status on both clients, using the
[shared presentation helpers](../packages/providers-meta/src/processing-status.ts).
Retry, reconnect, and failure-dismissal controls belong to recorded failures.

An empty alert list does not prove an earlier operation recovered. The
[event store](../src/processing/processing-event-store.ts) loads twenty recent
user operations within ninety days, and the repository selects the newest
operation touching each dataset. Record the original operation ID and screenshot
time, then inspect that operation's successful stage facts using the diagnosis
queries below. Model-level failures can be omitted from the public timeline;
use the durable ledger when confirming the failure or its recovery.

## Deployment Order

Use the normal production deployment workflow; do not deploy these pieces
manually out of order.

1. Deploy the dependency stack while `analytics-worker`,
   `metric-stream-clickhouse-sink`, and `processing-reconciliation` remain
   quiesced, then wait for Postgres, ClickHouse, and the PeerDB Flow API.
2. Run `peerdb-cdc-contract prepare`. This applies only registered additive
   `pre-cdc` ClickHouse migrations, reconciles existing mapping identities to
   the typed contract, reads those mappings back, and validates their PostgreSQL
   to ClickHouse projection. New table mappings are deferred until migrations
   and publication setup finish. An existing mirror is edited in place; it and
   its logical replication slot are not replaced.
3. Run the normal database migrations and deploy the requested immutable image
   with the same consumers still quiesced. Run the checked-in CDC setup to
   configure publication membership, reconcile the full mapping contract, and
   create any missing mirrors. See [CDC setup](../src/db/clickhouse-cdc.ts) and
   [contract deployment](../src/db/peerdb/mirror-deployment.ts).
4. Run `peerdb-cdc-contract finalize`. It validates the post-migration schema
   again and writes one unique processing marker for every managed mirror.
   The owner-only deploy artifact records the exact operation, dataset, flow,
   batch, and source watermark expected at the destination.
5. Run `peerdb-cdc-contract verify`. It succeeds only when every exact marker
   is visible in the ClickHouse destination assigned to that mirror. A stale
   row, an unrelated maximum timestamp, or another flow's marker cannot satisfy
   the gate.
   Inspect the automatic verify result and compare new canaries since the release for
   zero processing output, stage-event, and reconciliation outbox rows. Do not
   include historical canaries in that comparison. The exact destination query
   is in [`run-clickhouse-cdc-contract.ts`](../src/db/run-clickhouse-cdc-contract.ts)
   and its timeout is in
   [`mirror-deployment.ts`](../src/db/peerdb/mirror-deployment.ts). The deploy
   artifact is temporary and is removed after deployment.
6. Restore the full stack, including ClickHouse consumers, only after prepare,
   migrations, finalize, and verify all succeed.

PeerDB requires a mirror to be paused before editing and automatically resumes
it after a table-mapping update. The reconciler therefore uses two separately
verified transitions for a changed table: remove the stale mapping, read back
its absence, then add the canonical mapping and read back exact equality. A
failure leaves the mirror paused for diagnosis instead of resuming an
unverified projection. See PeerDB's official documentation for
[creating mirrors](https://docs.peerdb.io/sql/commands/create-mirror),
[editing mirrors](https://docs.peerdb.io/features/edit-mirror), the
[state-change API](https://docs.peerdb.io/peerdb-api/endpoints/change-mirror-state),
[schema changes](https://docs.peerdb.io/features/schema-changes), and the
[resync procedure](https://docs.peerdb.io/features/resync-mirror).

The canonical mappings, exclusions, marker destinations, initial-copy policy,
and managed mirror names live in `src/db/peerdb/mirror-contracts.ts`. Do not
maintain a second mapping list in deployment code or documentation. A contract
or schema failure is fatal. Inspect the reported mirror/table/column difference
and paused mirror state; do not recreate a healthy mirror as a shortcut.

The schema is additive and remains compatible with the old app during the
rolling update. Image rollback does not remove the new database tables.

## Diagnosis

Start with the operation and its latest facts:

```sql
SELECT id, user_id, provider_id, kind, dataset_keys, created_at
FROM fitness.processing_operation
WHERE id = '<operation-uuid>'::uuid;

SELECT sequence, stage, status, dataset_key, output_path, model_name,
       occurred_at, source_watermark, serving_watermark,
       error_code, error_message
FROM fitness.processing_stage_event
WHERE operation_id = '<operation-uuid>'::uuid
ORDER BY sequence;

SELECT dataset_key, output_path
FROM fitness.processing_operation_output
WHERE operation_id = '<operation-uuid>'::uuid
ORDER BY dataset_key, output_path;
```

If relational CDC is waiting, compare source and destination markers:

```sql
SELECT dataset_key, flow_name, batch_key, source_watermark, created_at
FROM fitness.processing_flow_marker
WHERE operation_id = '<operation-uuid>'::uuid;
```

```sql
SELECT 'dofek_fitness_raw_analytics' AS observed_in_flow,
       dataset_key, flow_name, batch_key, source_watermark, _peerdb_synced_at
FROM postgres_fitness.processing_flow_marker FINAL
WHERE operation_id = toUUID('<operation-uuid>')
  AND flow_name = 'dofek_fitness_raw_analytics'
  AND _peerdb_is_deleted = 0
UNION ALL
SELECT 'dofek_provider_inventory_raw_analytics' AS observed_in_flow,
       dataset_key, flow_name, batch_key, source_watermark, _peerdb_synced_at
FROM postgres_fitness.processing_flow_marker_provider_inventory FINAL
WHERE operation_id = toUUID('<operation-uuid>')
  AND flow_name = 'dofek_provider_inventory_raw_analytics'
  AND _peerdb_is_deleted = 0;
```

Each destination is checked only for the flow it represents. Both mirrors copy
the shared source marker table, so a row's `flow_name` without its destination
table is not sufficient proof that a particular mirror crossed the fence.

If the Postgres marker exists but ClickHouse does not, follow
[clickhouse-cdc-health-runbook.md](clickhouse-cdc-health-runbook.md). A healthy
replication slot is supporting evidence, not completion proof for this
operation.

If metric CDC is waiting, compare expectations and receipts:

```sql
SELECT batch_id, dataset_keys, expected_event_count, published_at
FROM fitness.processing_metric_stream_batch
WHERE operation_id = '<operation-uuid>'::uuid;
```

```sql
SELECT batch_id, dataset_keys, expected_event_count,
       topic, topic_partition, marker_offset, applied_at
FROM ingest.metric_stream_processing_acknowledgement FINAL
WHERE operation_id = toUUID('<operation-uuid>');
```

A missing receipt means the sink has not durably applied that batch marker. A
count mismatch is treated as incomplete. Follow
[metric-stream-redpanda-r2-runbook.md](metric-stream-redpanda-r2-runbook.md)
before replaying or changing offsets.

Pending reconciliation work is visible here:

```sql
SELECT operation_id, job_id, status, created_at, dispatched_at
FROM fitness.processing_queue_outbox
WHERE queue_name = 'processing-reconcile'
  AND status <> 'completed'
ORDER BY created_at;
```

For analytics or cache failures, query the corresponding stage events and then
inspect `analytics-worker` logs. Persisted user messages are sanitized; raw
exceptions remain in Sentry/logs rather than the ledger.

For a delayed analytics stage, compare its queued timestamp with build start
and completion timestamps before changing freshness thresholds. The
[worker](../src/analytics-refresh-queue.ts) should start a queued refresh as soon
as the preceding build finishes. Inspect the `analytics-refresh` queue's
waiting/active jobs and the reconciliation service's dispatch errors if it
does not. Periodic maintenance uses the same queue and does not impose an idle
wait after a successful build. See the
[October 18 cadence evidence](production-incident-baseline.md#2026-10-18--recurring-activity-delay-warnings-during-successful-analytics-cycles).

### Activity Route Processing

“Processing route map” comes from the separate
[activity route readiness query](../packages/server/src/repositories/activity-route-repository.ts).
Resolve the URL to its canonical activity and member IDs, then compare the
members' latest `analytics.activity_location_member_change.changed_at` with the
canonical activity's latest `analytics.activity_location_sample.source_refreshed_at`.
The endpoint continues reporting processing while that source watermark is newer,
even when an earlier complete route exists and HTTP requests finish quickly.

Check live-topic consumer lag using the
[metric-stream freshness checks](metric-stream-redpanda-r2-runbook.md#freshness-checks)
before changing the map UI. Inspect slow sink queries and their
`ProfileEvents['JoinResultRowCount']` in
[`system.query_log`](https://clickhouse.com/docs/operations/system-tables/query_log)
to distinguish ingestion work from the route read itself. The
[October 18 incident](production-incident-baseline.md#2026-10-18--activity-route-processing-delayed-by-deletion-scope-comparisons)
records a deletion-scope cross join that produced 296 million intermediate rows
per batch and prevented location freshness from catching up.

## Monitoring and Retention

The `processing-reconciliation` service logs a summary after each synchronous
run, then waits 300 seconds before the next run. Its script initializes Sentry
and reports reconciliation failures there; the entrypoint logs the nonzero exit
before the next scheduled retry. Alert on repeated `processing reconciliation`
failures, outbox rows that persist across two completed reconciliation
summaries, analytics/cache `failed` events, and operations whose latest
event that has not reached a terminal state exceeds the dataset's freshness
target. Monitor `cdc-health` independently for a stale or failing bounded CDC result.

The ledger is append-only and is not physically purged in the first release.
`processing.status` considers operations created in the last 90 days;
`processing.history` remains tenant-scoped and cursor-paginates the full
history. Introduce a separately reviewed retention job before deleting any
events—do not mutate or compact stage facts in place.

Operational metadata must never contain provider payloads, metric samples,
credentials, raw exception objects, or identifying filenames. Ordinary user
APIs omit dbt model names and other infrastructure details.

## Provider Authorization Diagnostics

Search application logs for `[provider-diagnostics]` and correlate `providerId`,
`userId`, timestamps, and the enclosing trace. The shared
[provider HTTP boundary](../src/lib/provider-rate-limit-fetch.ts) records failed
HTTP responses; [token storage](../src/db/tokens.ts) records loaded, saved,
missing, and deleted credentials. Expiry timing and refresh-token availability
are included only when the caller supplies token metadata.
The [OAuth resolver](../src/auth/resolve-tokens.ts) records refresh attempts and
outcomes. Custom token protocols still share HTTP and storage diagnostics.
The [credential sign-in endpoint](../packages/server/src/routers/credential-auth.ts)
records sign-in outcomes and queues a full sync after credentials are saved,
using the existing single-flight queue policy for both web and mobile.

HTTP diagnostics contain the origin, method, status, a SHA-256 fingerprint of
the pathname, and an allowlisted Bearer error category. They omit URL credentials,
query strings, fragments, raw paths, headers, and request/response bodies.
To match a known endpoint, hash its pathname with SHA-256 and compare
`endpointHash`. Auth diagnostics contain `event`, `providerId`, and `userId` when
known. When token metadata is supplied, they also contain `expiresAt`,
`expiresInSeconds`, and `hasRefreshToken`; token values are omitted.
Successful credential mutations and sign-in/refresh outcomes are published after
the enclosing database transaction commits, before subsequent sync dispatch or
cache invalidation. Rolled-back transactions and savepoints discard those
observations. See the [transaction effects implementation](../src/db/transaction-effects.ts)
and [Drizzle transaction semantics](https://orm.drizzle.team/docs/transactions).
Failed sign-in/refresh events and HTTP `401`/`403`
produce sanitized Sentry warnings; the original response remains available to
the provider. See the [shared implementation](../src/lib/provider-diagnostics.ts)
and OpenTelemetry's [sensitive-data guidance](https://opentelemetry.io/docs/security/handling-sensitive-data/).

Do not conclude that a token expired from HTTP `401` alone. OAuth's
`invalid_token` also covers revoked and malformed tokens
([RFC 6750, section 3.1](https://www.rfc-editor.org/rfc/rfc6750#section-3.1)).
Compare the most recent `tokens_loaded`/`tokens_saved` expiry with the failure,
then inspect any intervening refresh events before recommending reconnect.
