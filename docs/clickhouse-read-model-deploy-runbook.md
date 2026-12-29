# ClickHouse Read Model Deploy Runbook

This runbook covers deploy failures involving ClickHouse CDC, ClickHouse
analytics read models, or legacy Postgres fitness view DDL. It exists because
normal deploys must not rebuild hot Postgres read models.

## Rules

- Do not add deploy-time Postgres `CREATE OR REPLACE VIEW`, `DROP VIEW`, or
  materialized-view refresh work for hot fitness read models.
- Do not restore `refresh_materialized_views` deploy inputs or post-sync
  refresh hooks as a shortcut.
- Use ClickHouse-native `postgres_fitness.*` mirror tables and `analytics.*`
  read models for sensor and fitness analytics paths.
- Missing CDC prerequisites must fail loudly with explicit table or column
  names.
- Capture the failing step, the first fatal log line, and the causal chain
  before changing code.

## Fast Triage

### Compact sensor analytics: two-release boundary

Preparation release A preserves old request readers and processing/cache
coverage behavior. It installs the bounded pace/HR writers and the parameterized
`activity_sensor_processing_coverage` view after both writers, plus canonical
version-aware registered cache replay. Release A also installs the
parameterized `activity_sensor_key_verification` metadata view. It shares the
canonical dirty-key state with the coverage view and returns per-key evidence
for both compact models. Both views are registered in `PRODUCTION_DBT_MODELS`
and in the training dataset contract in
[dataset-contracts.ts](../src/processing/dataset-contracts.ts). Both views read
current/prior activity keys and exact source pairs; they do not store another
source of truth. Migration `0099_activity_sensor_day_versions` adds the
`deduped_sensor` day-version projection that their shared dirty-key state reads.
Its historical parts need the
[operator gate](#deduped-sensor-day-version-projection-rollout-migration-0099)
before any reader relies on it.
ClickHouse documents views in [CREATE VIEW](https://clickhouse.com/docs/reference/statements/create/view)
and dbt owns them through [view materialization](https://docs.getdbt.com/reference/resource-configs/materialized).
Require an explicit UUID user set at every current/prior/activity/sensor-day/
inventory entry. B derives targets from processing/cache work and registered
changed-path keys, preserving their enumeration and snapshot; empty targets
perform no coverage work and never mean all users. Parameterized views lack
ordinary schema metadata without parameters, as described in
[parameterized views](https://clickhouse.com/docs/reference/statements/create/view#parameterized-view).
At each typed coverage read, parameterized DESCRIBE and natural EXPLAIN, also pass
the existing view context explicitly:
`clickhouse_settings: { max_threads: 1, join_use_nulls: 1, enable_materialized_cte: 1 }`.
Use the existing [ClickHouse client query interface](https://clickhouse.com/docs/integrations/javascript#query-method)
without changing generic clients or global settings. Stored view settings alone
did not bound outer execution in the pinned empty-model fixture; the actual
default-caller failure remains in the [incident baseline](production-incident-baseline.md).
The natural invocation gate validates this required UUID/context contract.
Retain independent [workload-specific lane/memory measurements](https://clickhouse.com/resources/engineering/high-concurrency-sizing-user-analytics);
this context is coverage-specific and does not prove materialized CTE reuse.
Preparation A activates no production coverage consumer. Reader B must supply
and independently test this context at its canonical production typed boundary.
Verify pinned canonical dbt initial create and replacement, discovery,
parameterized DESCRIBE, schema/contracts, docs, artifacts, tests and SQLFluff
for both `activity_sensor_processing_coverage` and
`activity_sensor_key_verification` before adopting the preparation source.
Each `activity_sensor_key_verification` read also takes explicit user UUIDs and
user/activity pairs and the same 1/1/1 query context; empty input means no
work. No custom materializer or bypass is
approved. Verify EXPLAIN/read rows/memory/time with the existing semantic
settings; user row scope and total query/worker memory are independent gates.
The prior ordinary view read unrelated-user sources, and its approximately
550 MB query memory remains a separate concern; see the
[incident baseline](production-incident-baseline.md).

Reader release B requires independently reviewed A source/image and verified
population, complete exact twelve-duration pace markers, one current HR marker
per activity, and disappearance/deletion/processed-empty coverage. Its finite
captured catchup uses at most 32 exact user/activity/source pairs per compact
writer invocation through the existing dbt [project variables](https://docs.getdbt.com/docs/build/project-variables).
It runs the canonical build once and finishes captured work before registered
warming. Model success or a run ID alone cannot authorize current cache status.
Per-path generation evidence includes actual request context and live HR
profile/RHR inputs, with matching snapshots checked after warming.

Measure full source-to-visible lag and resource cost for stable backlog and
source arrival during draining/warming against the original reader/cache
baseline and the existing fifteen-minute contract. New source operations stay
pending; an older verified snapshot cannot complete them. A finite capture
does not guarantee arbitrary-churn latest-input parity. Any failed freshness,
scope or resource gate blocks B cutover and requires direction. No extra release,
timer, retry, TTL extension, optimizer override or raw-reader fallback is part
of this rollout. Source implementation approval is not production permission.
See the [implementation plan](superpowers/plans/2026-10-02-subsecond-page-loading.md#task-6-serve-compact-pacehr-results-and-prove-freshness).

Inspect the deploy with `gh`:

```bash
gh run view <run-id> --repo Asherlc/dofek --json status,conclusion,url,jobs
gh run view <run-id> --repo Asherlc/dofek --job <job-id> --log
```

The important deploy steps are:

1. `Run migrations`
2. `Deploy stack`
3. `Wait for PeerDB`
4. `Configure ClickHouse CDC`

If the job times out, identify the last active step and inspect both GitHub
logs and server state before retrying.

## Activity sensor replay timestamp rollout

[Migration 0138](../src/db/clickhouse-migrations/0138_activity_sensor_replay_at.ts)
adds nullable `sensor_replay_at` to `analytics.deduped_activities`. The
[web-stack workflow](../.github/workflows/deploy-web-stack.yml) drains the
scheduled analytics writer and the other migration publishers. The
[quiescence check](../scripts/wait-migration-quiescence.ts) verifies their old
tasks have stopped before migrations run. Keep manual dbt writers paused across
this boundary as well. With the
[pinned dbt-clickhouse append path](https://github.com/ClickHouse/dbt-clickhouse/blob/v1.10.3/dbt/include/clickhouse/macros/materializations/table.sql#L376),
the old model's SELECT supplies fewer columns than the updated target expects.
Start both models from the same new image after the migration. If application
readers roll back, retain the additive column and keep analytics stopped until
a schema-compatible writer is available.

Legacy rows use the general refresh timestamp until a sensor timestamp is
known. The migration leaves legacy rows untouched, so replaying the failed
December 11 window can still select the original 1,246-group cohort and time
out. Any one-time seed requires separate approval, exact current and
predecessor versions, and verified equality of their sensor inputs. Preserve
legitimate work in the lookback. Use the existing
[owner recovery procedure](incidents/2026-11-10-sentry-remediation.md#analytics-recovery-and-prevention)
and verify both batches, the downstream cycling phase, and subsequent admission
before declaring recovery.

## Known Failure: New PeerDB Table Added Before Its Migration

For DOFEK-SERVER-3B, [deploy 37873586628](https://github.com/Asherlc/dofek/actions/runs/37873586628)
added `fitness.provider_field_priority` during `Prepare PeerDB CDC contract`,
before Postgres migration `0144` created it. The first fatal PeerDB activity
reported that the table was missing from `peerdb_raw_analytics_publication`.
The fitness mirror entered `STATUS_SNAPSHOT`,
its existing slot became inactive, and the failed deployment left ClickHouse
consumers quiesced. Catalog `flows.status = 1` alone did not reflect the stuck
workflow; [PeerDB's status handler](https://github.com/PeerDB-io/peerdb/blob/v0.36.19/flow/cmd/mirror_status.go)
queries Temporal for the current state.

The durable boundary is: prepare reconciles and validates existing mapping
identities against the old schemas; tracked migrations create new source and
destination tables; CDC setup configures publication membership and reconciles
the full mapping contract. Finalize/verify then prove exact causal markers
before the final canonical deploy restores consumers. See
[contract deployment](../src/db/peerdb/mirror-deployment.ts),
[CDC setup](../src/db/clickhouse-cdc.ts), and
[deployment order](processing-status-runbook.md#deployment-order).

### Reviewable recovery procedure

This procedure is prepared for an operator; it does not authorize production
mutation. SSH shell diagnostics remain read-only. Execute the cancellation only
as a separately approved remote Docker API operator action, then use the fixed
canonical CI deployment
for migrations, CDC setup, marker verification, and consumer restoration.

PeerDB `v0.36.19` supports
`POST /v1/flows/cdc/cancel_table_addition` in `STATUS_SETUP` or
`STATUS_SNAPSHOT`. It restores the pre-addition catalog mapping set plus any
completed QRep additions, checks catalog source OIDs before updating the
catalog or replacing the workflow, and starts CDC without setup/snapshot.
It preserves the slot and destination data; its publication cleanup skips an
explicit user publication such as `peerdb_raw_analytics_publication`.
These behaviors come from the pinned
[request/response definition](https://github.com/PeerDB-io/peerdb/blob/v0.36.19/protos/route.proto#L518-L529),
[handler](https://github.com/PeerDB-io/peerdb/blob/v0.36.19/flow/cmd/cancel_table_addition.go),
[workflow](https://github.com/PeerDB-io/peerdb/blob/v0.36.19/flow/workflows/cancel_table_addition_flow.go), and
[activities](https://github.com/PeerDB-io/peerdb/blob/v0.36.19/flow/activities/cancel_table_addition_activity.go).

1. Preserve the failing step, log reporting missing publication membership, API
   workflow state, slot state, and current consumer replica counts. Verify the deployed PeerDB image
   is still `v0.36.19`. Require the existing slot's `wal_status` to be `reserved`
   or `extended` and `restart_lsn` to be non-null; `unreserved` or `lost`
   requires fresh recovery review. Stop if the workflow has changed or evidence
   names a different failure. Slot fields are documented in
   [PostgreSQL replication slots](https://www.postgresql.org/docs/current/view-pg-replication-slots.html).
2. Decode the catalog's `flows.config_proto` with established protobuf tooling
   and the pinned [FlowConnectionConfigs definition](https://github.com/PeerDB-io/peerdb/blob/v0.36.19/protos/flow.proto#L50-L102).
   Require exactly the incident-specific baseline: ten mappings for `fitness.activity`,
   `sleep_session`, `sleep_stage`, `daily_metrics`, `provider`,
   `provider_connection`, `provider_priority`, `device_priority`,
   `processing_flow_marker`, and `user_profile`; each destination has the same
   unqualified table name. The pending addition is
   `fitness.provider_field_priority` to `provider_field_priority`. Preserve all
   live mapping properties, including the existing sleep/daily exclusions.
   Review catalog baseline mappings separately from API/workflow mappings: the
   [status handler](https://github.com/PeerDB-io/peerdb/blob/v0.36.19/flow/cmd/mirror_status.go)
   replaces catalog mappings with workflow mappings when available. Require
   Temporal evidence that the pending `AddTablesToPublication` activity names
   only `fitness.provider_field_priority`. Stop for any different activity or
   table set. Do not substitute a newly rendered contract or remove a baseline
   table.
3. Run the source and catalog queries below through the existing read-only
   database operator connections, without exporting credentials. Decode each
   baseline destination's `table_schema_mapping.table_schema` with the pinned
   [TableSchema definition](https://github.com/PeerDB-io/peerdb/blob/v0.36.19/protos/flow.proto#L236-L245).
   Require every stored `table_oid` to be nonzero and exactly equal to its live
   source relation OID, every baseline table to belong to the publication, and
   no completed pending addition. Print only source/destination identifiers,
   exclusions, OIDs, and equality results; never the whole config or `env` map.
   Catalog schema names alone are insufficient. The endpoint rejects a missing
   catalog schema or zero catalog OID before mutation, but its
   [OID lookup](https://github.com/PeerDB-io/peerdb/blob/v0.36.19/flow/activities/cancel_table_addition_activity.go)
   does not compare stored OIDs with the live source. A completed addition is
   retained by the endpoint and requires fresh review rather than this
   baseline-only recovery.

```sql
-- Source Postgres: all ten baseline rows must have nonzero OIDs and published=true.
SELECT source_table, to_regclass(source_table)::oid AS source_oid,
  EXISTS (SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'peerdb_raw_analytics_publication'
      AND schemaname || '.' || tablename = source_table) AS published
FROM unnest(ARRAY['fitness.activity', 'fitness.sleep_session', 'fitness.sleep_stage',
  'fitness.daily_metrics', 'fitness.provider', 'fitness.provider_connection',
  'fitness.provider_priority', 'fitness.device_priority',
  'fitness.processing_flow_marker', 'fitness.user_profile']) AS expected(source_table);
SELECT slot_name, active, wal_status, restart_lsn,
  pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) AS retained_wal_bytes
FROM pg_replication_slots
WHERE slot_name = 'peerflow_slot_dofek_fitness_raw_analytics';

-- PeerDB catalog: decode each baseline schema's stored table_oid separately.
SELECT table_name FROM public.table_schema_mapping
WHERE flow_name = 'dofek_fitness_raw_analytics' ORDER BY table_name;
SELECT count(*) AS pending_runs,
  count(*) FILTER (WHERE consolidate_complete) AS completed_pending_runs
FROM peerdb_stats.qrep_runs
WHERE parent_mirror_name = 'dofek_fitness_raw_analytics'
  AND source_table = 'fitness.provider_field_priority';
```

4. After operator approval, submit the following supported request. It rereads
   live mappings, preserves their full objects, and leaves the removal override
   false. Keep the same recorded idempotency key if the client disconnects;
   inspect the cancellation workflow and mirror state before resubmitting.
   The handler's idempotency key selects the Temporal cancellation workflow,
   while its state precondition rejects a mirror that already resumed. Choose
   the exact running web container ID with `docker --host ssh://dofek-server ps`,
   using the [configured production SSH alias](../deploy/README.md#ssh-access-debugging-only); Node
   reaches the internal Flow API through its existing overlay network. Print
   only selected status fields, never the full config or its `env` map.

```bash
web_task='<reviewed-running-web-container-id>'
docker --host ssh://dofek-server exec -i --workdir /app "$web_task" node --input-type=module <<'NODE'
const flow = 'dofek_fitness_raw_analytics';
const api = 'http://peerdb-flow-api:8113/v1';
const post = async (path, body) => {
  const response = await fetch(`${api}/${path}`, {method: 'POST',
    headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
  const result = await response.json();
  if (!response.ok) throw new Error(`PeerDB HTTP ${response.status}: ${result.message ?? 'request rejected'}`);
  return result;
};
const status = await post('mirrors/status',
  {flow_job_name: flow, include_flow_info: true, exclude_batches: true});
if (!['STATUS_SETUP', 'STATUS_SNAPSHOT'].includes(status.currentFlowState))
  throw new Error(`Recovery precondition changed: ${status.currentFlowState}`);
const config = status.cdcStatus.config;
console.log(JSON.stringify({state: status.currentFlowState,
  publication: config.publicationName, mappings: config.tableMappings,
  snapshots: status.cdcStatus.snapshotStatus}, null, 2));
const expected = ['activity', 'sleep_session', 'sleep_stage', 'daily_metrics',
  'provider', 'provider_connection', 'provider_priority', 'device_priority',
  'processing_flow_marker', 'user_profile', 'provider_field_priority'];
if (config.publicationName !== 'peerdb_raw_analytics_publication' ||
    config.tableMappings.length !== expected.length ||
    expected.some(name => !config.tableMappings.some(mapping =>
      mapping.sourceTableIdentifier === `fitness.${name}` && mapping.destinationTableIdentifier === name)))
  throw new Error('Live mappings differ from the reviewed incident baseline');
if (status.cdcStatus.snapshotStatus.clones.some(copy =>
    copy.sourceTable === 'fitness.provider_field_priority' && copy.consolidateCompleted))
  throw new Error('Pending addition completed a snapshot; review recovery again');
const result = await post('flows/cdc/cancel_table_addition', {
  flow_job_name: flow, currently_replicating_tables: config.tableMappings,
  idempotency_key: 'DOFEK-SERVER-3B-2026-10-08', assume_table_removal_will_not_happen: false,
});
console.log(JSON.stringify({flow: result.flowJobName, runId: result.runId,
  mappings: result.tablesAfterCancellation}, null, 2));
NODE
```

5. Recheck API `STATUS_RUNNING`, the same active slot with non-null `restart_lsn`
   and `wal_status` still `reserved` or `extended`, and the ten baseline mappings.
   Run the existing health command in
   the running `cdc-health` container:
   `node --experimental-strip-types scripts/check-clickhouse-cdc.ts`.
   Require a fresh passing monitor result and inspect normalization progress
   with the [CDC health runbook](clickhouse-cdc-health-runbook.md).
6. Deploy the tested fix through canonical CI. Require migrations, full CDC
   setup, finalize, and exact marker verification to succeed before the final
   stack deploy restores consumers. The [workflow](../.github/workflows/deploy-web-stack.yml)
   then checks five consumers and three R2 archives serially, requiring each
   service's same task to remain converged for 60 seconds. Confirm
   `provider_field_priority` exists
   on both databases, belongs to the publication, and is mirrored. An active
   slot or successful cancellation alone does not prove that new mapping or
   analytics freshness. Record the recovery evidence in the
   [incident baseline](production-incident-baseline.md).

## Known Failure: PeerDB Destination Validation

Symptom:

```text
invalid mirror: rpc error: code = FailedPrecondition desc = failed to validate destination connector ... not all PeerDB columns found in destination table <table>
```

Cause:

The ClickHouse destination table does not match the columns PeerDB expects. For
Postgres-to-ClickHouse mirrors, every mirrored raw table must include the PeerDB
metadata columns used by the mirror:

- `_peerdb_synced_at`
- `_peerdb_is_deleted`
- `_peerdb_version`

Fix pattern:

1. Add the missing columns to the ClickHouse raw mirror DDL.
2. Add or update tests that assert the mirror table includes PeerDB metadata.
3. Rerun the deploy; do not bypass CDC setup.

## Known Failure: Missing Activity Ends Become Epoch Timestamps

Compare source `fitness.activity.ended_at IS NULL` with the same IDs in
`postgres_fitness.activity FINAL`. A non-nullable destination converts missing
timestamps into defaults; this can produce negative durations and corrupt load
analytics. PeerDB documents [nullable column mapping](https://clickhouse.com/blog/postgres-to-clickhouse-data-modeling-tips).

CDC setup persists `PEERDB_NULLABLE=true` in the PeerDB catalog's
`public.dynamic_settings`; no application environment variable is required.
PeerDB resolves this catalog setting after mirror-specific overrides, and its
application mode is new mirrors: [versioned configuration implementation](https://github.com/PeerDB-io/peerdb/blob/v0.36.19/flow/internal/dynamicconf.go).
Migration 0101 restores nullable raw and deduplicated activity end columns;
the deployment schema validator rejects a non-nullable activity end column.
Changing the type does not repair existing defaults: [ClickHouse Nullable](https://clickhouse.com/docs/sql-reference/data-types/nullable).

For an existing mirror, capture exact mismatched source IDs, restore only those
raw values from Postgres, and confirm a subsequent CDC update preserves NULL.
Then rebuild the affected activity source records, deduplicated activities,
summary rows, and daily endurance load. Use the existing user/activity refresh
scope for activity models; do not put historical repair in runtime setup.
Run operator dbt rebuilds in a separate one-shot container using the deployed
image and normal ClickHouse credentials. Do not start a second dbt process
inside a busy analytics worker: both processes share its memory limit. For a
read-only project mount, put `--log-path` and `--target-path` in writable
temporary directories. Remove temporary credential files after the rebuild.
Docker documents [container memory limits](https://docs.docker.com/engine/containers/resource_constraints/#memory)
and dbt documents [log-path](https://docs.getdbt.com/reference/global-configs/logs#log-path)
and [target-path](https://docs.getdbt.com/reference/global-configs/json-artifacts#target-path).
Verify unknown ends remain NULL, no active duration is negative, obsolete load
rows are tombstoned, and registered chart caches are recomputed. Missing ends
are excluded from duration/load totals; the bounded sensor search window must
not become a fabricated duration. dbt supports [incremental model execution](https://docs.getdbt.com/docs/build/incremental-models).

If the mirror preserves NULL but a compatibility view reports a long workout,
inspect `SHOW CREATE TABLE analytics.v_activity` and compare the reported bounds
with the active source members. Existing installations keep the stored view
definition until a forward migration replaces it. After
[migration 0132](../src/db/clickhouse-migrations/0132_activity_measured_workout_view.ts),
check a group containing both a timed workout and point-only climbing logs.
Its measured end should come from the timed source. In this view, a group
without any recorded end has a NULL end. See
[ClickHouse `SHOW CREATE TABLE`](https://clickhouse.com/docs/sql-reference/statements/show#show-create-table).

## Known Failure: Deploy Migration Timeout

Symptom:

```text
Migration exceeded 3300s
```

Possible causal SQL:

```sql
CREATE OR REPLACE VIEW fitness.v_daily_metrics AS ...
```

Diagnosis:

Check for blocked DDL and lock queues on Postgres. SSH is allowed for reading
logs and state only; do not edit server config manually.

Useful read-only checks:

```sql
SELECT pid,
       wait_event_type,
       wait_event,
       state,
       now() - query_start AS age,
       left(query, 250) AS query
FROM pg_stat_activity
WHERE state <> 'idle'
ORDER BY query_start;

SELECT blocked.pid AS blocked_pid,
       blocked_activity.query AS blocked_query,
       blocking.pid AS blocking_pid,
       blocking_activity.query AS blocking_query
FROM pg_locks blocked
JOIN pg_stat_activity blocked_activity ON blocked_activity.pid = blocked.pid
JOIN pg_locks blocking
  ON blocking.locktype = blocked.locktype
 AND blocking.database IS NOT DISTINCT FROM blocked.database
 AND blocking.relation IS NOT DISTINCT FROM blocked.relation
 AND blocking.page IS NOT DISTINCT FROM blocked.page
 AND blocking.tuple IS NOT DISTINCT FROM blocked.tuple
 AND blocking.virtualxid IS NOT DISTINCT FROM blocked.virtualxid
 AND blocking.transactionid IS NOT DISTINCT FROM blocked.transactionid
 AND blocking.classid IS NOT DISTINCT FROM blocked.classid
 AND blocking.objid IS NOT DISTINCT FROM blocked.objid
 AND blocking.objsubid IS NOT DISTINCT FROM blocked.objsubid
 AND blocking.pid <> blocked.pid
JOIN pg_stat_activity blocking_activity ON blocking_activity.pid = blocking.pid
WHERE NOT blocked.granted
ORDER BY blocked_activity.query_start;
```

Fix pattern:

1. Remove deploy-time Postgres view DDL for hot read models.
2. Move the read model to ClickHouse if it belongs to the fitness analytics
   path.
3. Keep Postgres migrations forward-only and cheap.
4. Rerun the deploy from the branch after local validation.

## Known Failure: `provider_stats` Current-State Scan Timeout

Symptom:

```text
Code: 159, e.displayText() = DB::Exception: Timeout exceeded: elapsed ...
```

The analytics worker logs the model name and the ClickHouse query log records
the authoritative duration, rows, bytes, and exception code. ClickHouse's
[`system.query_log`](https://clickhouse.com/docs/operations/system-tables/query_log)
is the source of truth for this diagnosis; do not infer the cause from the
worker's retry cadence.

Capture service state and the first fatal log line without changing production
state. The deploy runbook uses the OCI host in the `ORACLE_SERVER_HOST`
GitHub Actions variable ([production host configuration](../deploy/README.md)):

```bash
oracle_host=$(gh variable get ORACLE_SERVER_HOST --repo Asherlc/dofek)
ssh ubuntu@"$oracle_host" 'docker service ps --no-trunc dofek_analytics-worker'
ssh ubuntu@"$oracle_host" 'docker service logs --since 2h --raw --timestamps dofek_analytics-worker 2>&1'
```

Inspect the exact model query and its resource footprint from the ClickHouse
container:

```bash
ssh ubuntu@"$oracle_host" 'bash -s' <<'REMOTE'
set -euo pipefail
clickhouse=$(docker ps --format '{{.Names}}' | grep dofek_clickhouse | head -1)
test -n "$clickhouse"
docker exec -i "$clickhouse" sh -lc 'clickhouse-client --password "$CLICKHOUSE_PASSWORD"' <<'SQL'
SELECT
  event_time,
  type,
  query_duration_ms,
  read_rows,
  formatReadableSize(read_bytes) AS read_bytes,
  memory_usage,
  exception_code,
  left(exception, 240) AS exception,
  query_id
FROM system.query_log
WHERE event_time >= now() - INTERVAL 6 HOUR
  AND positionCaseInsensitive(query, 'model.dofek_analytics.provider_stats') > 0
  AND type IN ('ExceptionWhileProcessing', 'QueryFinish')
ORDER BY event_time DESC
LIMIT 50;
SQL
REMOTE
```

Check whether the current-state projection is present on every active raw
table part. A newly created projection is maintained for new inserts, but
existing parts require an explicit
[`MATERIALIZE PROJECTION`](https://clickhouse.com/docs/data-modeling/projections#filtering-on-columns-which-arent-in-the-primary-key)
operation:

```bash
ssh ubuntu@"$oracle_host" 'bash -s' <<'REMOTE'
set -euo pipefail
clickhouse=$(docker ps --format '{{.Names}}' | grep dofek_clickhouse | head -1)
docker exec -i "$clickhouse" sh -lc 'clickhouse-client --password "$CLICKHOUSE_PASSWORD"' <<'SQL'
SELECT
  countIf(NOT has(projections, 'by_provider_current_state')) AS missing_projection_parts,
  count() AS active_parts
FROM system.parts
WHERE active
  AND database = 'ingest'
  AND table = 'metric_stream';

SELECT
  name,
  rows,
  formatReadableSize(bytes_on_disk) AS bytes_on_disk,
  has(projections, 'by_provider_current_state') AS has_current_state_projection
FROM system.parts
WHERE active
  AND database = 'ingest'
  AND table = 'metric_stream'
ORDER BY rows DESC
LIMIT 20;

SELECT
  source_state.user_id,
  source_state.provider_id,
  source_state.changed_at,
  watermark.refreshed_at
FROM
(
    SELECT
      user_id,
      provider_id,
      max(changed_at) AS changed_at
    FROM analytics.provider_change_state
    GROUP BY user_id, provider_id
) AS source_state
INNER JOIN
(
    SELECT
      user_id,
      provider_id,
      max(refreshed_at) AS refreshed_at
    FROM analytics.provider_change_watermark FINAL
    GROUP BY user_id, provider_id
) AS watermark
  ON watermark.user_id = source_state.user_id
 AND watermark.provider_id = source_state.provider_id
WHERE source_state.changed_at > watermark.refreshed_at
ORDER BY source_state.changed_at ASC
LIMIT 50;
SQL
REMOTE
```

This compares the live provider-change source with the watermark's last
refresh time. Comparing the watermark row's own `changed_at` with
`refreshed_at` would be tautologically clean because that row is written from
the source during the refresh.

Interpret the evidence in this order:

1. If active parts are missing `by_provider_current_state`, materialize that
   projection as an approved maintenance operation, monitor the mutation to
   completion, and rerun the same query. The existing projection rollout is
   documented in [clickhouse-metric-stream.md](clickhouse-metric-stream.md).
2. If the projection is present but `provider_stats` still reads tens of
   millions of current-state IDs before reaching the existing execution
   boundary, the projection is working but is not a compact per-provider
   count. The exact count remains proportional to the dirty provider's
   current record cardinality. This is a read-model design problem, not a
   reason to raise `max_execution_time`, add retries, or force a larger memory
   budget; ClickHouse documents that setting as an execution limit, not a
   query optimization ([`max_execution_time`](https://clickhouse.com/docs/operations/settings/settings#max_execution_time)).
3. Record the model-specific failure fingerprint and leave the dirty watermark
   visible until the dbt-owned `provider_metric_stream_daily` source is caught
   up and validated against tombstones and replacements. The rollout and
   readiness checks are documented in the remediation section below.

Never mark the refresh successful merely because the worker retries. Verify
the next `QueryFinish` row, the analytics processing marker, and the affected
read-model freshness before closing the incident.

## Provider metric-count remediation (migration 0068)

The durable remediation is the bounded daily model documented in
[`clickhouse-metric-stream.md`](clickhouse-metric-stream.md#daily-provider-metric-count-rollout).
Migration `0068_provider_metric_stream_daily_counts` creates the day-change
invalidation state and the covering
`by_provider_current_state_recorded_at` projection. The deploy migration does
not materialize the projection or bootstrap historical keys; those are explicit
operator actions because `MATERIALIZE PROJECTION` rewrites existing parts
([ClickHouse projection maintenance](https://clickhouse.com/docs/data-modeling/projections#filtering-on-columns-which-arent-in-the-primary-key)).

Use this stop-gated sequence after the migration succeeds:

1. Materialize `by_provider_current_state_recorded_at`. Stop on any non-empty
   `latest_fail_reason`, and do not continue until the relevant mutation has
   `is_done = 1` with an empty `latest_fail_reason`.
2. Verify that `system.parts` reports at least one active
   `ingest.metric_stream` part and that every active part has the projection.
3. Bootstrap `analytics.metric_stream_day_change` from
   `ingest.metric_stream` in explicit provider/date windows, forcing
   `by_provider_current_state_recorded_at` for each bounded batch. Record the
   last completed window as the resume checkpoint; never use an unrestricted
   historical `GROUP BY`. Then observe the bounded
   `provider_metric_stream_daily` batches.
4. Keep the provider watermark dirty until the day-marker readiness query is
   empty; do not publish a partial provider count.
5. Confirm a successful `provider_stats` `QueryFinish`, analytics processing
   success, and provider-inventory freshness.

If raw metric-stream rows still appear in the `provider_stats` query after the
daily model is deployed, stop and capture the rendered dbt SQL and
`system.query_log` evidence. Do not raise execution limits, add retries, or
turn the daily model into a warning-only step. dbt's incremental model contract
keeps the serving transformation bounded and stateful:
[dbt incremental models](https://docs.getdbt.com/docs/build/incremental-models).

## Inventory provider-change repair (migration 0141)

Migration [`0141_inventory_provider_changes`](../src/db/clickhouse-migrations/0141_inventory_provider_changes.ts)
is schema-only: it installs the prior-owner views for `food_entry`,
`health_event`, and `clinical_record` into `analytics.provider_change_state`
and performs no historical backfill. Keys whose owner changed before 0141 —
including ids whose only later row is a zero-user tombstone — are repaired
explicitly with [`repair-inventory-provider-changes.sql`](../scripts/repair-inventory-provider-changes.sql).

Before creating the views, the migration adds a
[Bloom filter skipping index](https://clickhouse.com/docs/optimize/skipping-indexes)
on `id` in each inventory table. The `inventory_id_bloom` index uses
granularity 1 and a target false positive rate of 0.001. A false positive
costs an extra read. Existing parts remain unindexed until rewritten.

Run the repair only after 0141 has deployed and the new readers are live.
Preview the affected keys read-only by running the repair distinct-key
SELECT. Retain the distinct `(user_id, provider_id)` pairs privately plus
their count. Use the retained pairs for completion checks. The count alone
is not enough.

The distinct-key selection considers all versions per id. Its per-id
`HAVING` counts distinct owner pairs across every version and excludes the
zero user from the selected pairs. A zero-user tombstone can therefore mark
an id as changed-owner.

Run both the preview and the repair with an authorized ClickHouse client.
Set `max_threads=1`, `max_memory_usage=400000000` and
`max_execution_time=12` for both queries. Stop on any error or resource
limit.

Submit the SQL file once while sequencing it with publication and erasure
work. No reader should publish from partially repaired state. Rerunning the
file re-adds the same keys and advances their `changed_at` values. The keys
themselves stay unchanged.

Check the retained pairs against the following list of outstanding keys. Other keys may remain in flight. A retained pair with no target needs investigation.

```sql
SELECT
  state.user_id,
  state.provider_id,
  state.changed_at,
  stats.refreshed_at
FROM
(
  SELECT user_id, provider_id, max(changed_at) AS changed_at
  FROM analytics.provider_change_state
  GROUP BY user_id, provider_id
) AS state
LEFT JOIN analytics.provider_stats AS stats FINAL
  ON stats.user_id = state.user_id
  AND stats.provider_id = state.provider_id
WHERE stats.refreshed_at IS NULL
  OR state.changed_at > stats.refreshed_at
SETTINGS join_use_nulls = 1
```

Require that none of the retained pairs is outstanding in that list before
considering the repair complete. Absence from the outstanding list alone
does not prove the provider totals are correct. Totals published before
0141 can be wrong without being outstanding. Verify the historical repair
completed for the retained pairs. Verify the corrected totals were
published. Verify the original keys are deleted or corrected.

Cache evidence must come after the corrected publication. Accept a
successful post-publication warmer event. Direct observation of the
corrected cache entry also counts when no new operation ran. An earlier
recompute cannot count. It may reflect the wrong totals.

Do not delete raw rows or reset offsets to force the repair.

## Overview oxygen and temperature cutover

`daily_health_sensor` replaces request-time raw-event decoding for oxygen and
WHOOP temperature. The shared API still applies the caller's timezone and source
priorities to typed samples. See the [model](../analytics/models/read_models/daily_health_sensor.sql)
and its [real-engine regressions](../packages/server/src/repositories/daily-health-sensor.integration.test.ts).

Prepare this model **before rolling the API onto its new reader**:

Keep the reader PR unmerged while preparation is outstanding: successful main
CI can request an automatic release. The existing [build-only workflow](../.github/workflows/build-docker.yml)
supports a manual candidate-image build without rolling the API; run that
image's dbt project in the authorized production operator runtime for the
preparation below. See the [release procedure](../deploy/README.md#deployment).

1. Apply schema-only migration `0111_daily_health_sensor` through the approved
   deployment migration procedure. It creates an empty serving table and performs
   no historical backfill.
2. Follow the existing [channel-projection preparation gate](clickhouse-metric-stream.md#daily-heart-rate-source-access).
   Verify complete `by_user_channel_recorded_at` coverage, normal candidate
   projection selection, and outer `FINAL` primary-key pruning. Materializing the
   existing projection is an explicit capacity-reviewed operator action, because
   the raw table has one historical partition. Do not bypass this gate with
   optimizer forcing or larger timeouts. ClickHouse documents [projection
   maintenance](https://clickhouse.com/docs/sql-reference/statements/alter/projection)
   and [query plans](https://clickhouse.com/docs/sql-reference/statements/explain).
3. Verify historical day-marker coverage using the existing
   [provider/day bootstrap procedure](clickhouse-metric-stream.md#daily-provider-metric-count-rollout).
   Use the candidate image's dbt project in the approved production operator
   environment to run `dbt run --project-dir analytics --profiles-dir analytics
   --threads 1 --select daily_health_sensor`. Each run processes at most 32 dirty
   source days. Repeat bounded runs while checking the query below. Do not start
   an unrestricted raw-history query or put a backfill into migrations.
4. Hold API cutover until `missing_days = 0` and `dirty_days = 0`. Then follow the
   normal release procedure, verify an uncached overview request, and compare
   tRPC duration and ClickHouse rows read with the incident baseline. Confirm
   both web and mobile reads and scheduled cache warming.

```sql
WITH source_days AS (
  SELECT user_id, provider_id, recorded_date, max(changed_at) AS changed_at
  FROM analytics.metric_stream_day_change
  GROUP BY user_id, provider_id, recorded_date
)
SELECT
  countIf(served.recorded_date IS NULL) AS missing_days,
  countIf(served.recorded_date IS NULL OR source_days.changed_at > served.source_changed_at) AS dirty_days
FROM source_days
LEFT JOIN analytics.daily_health_sensor AS served FINAL
  ON served.user_id = source_days.user_id
  AND served.provider_id = source_days.provider_id
  AND served.recorded_date = source_days.recorded_date
SETTINGS join_use_nulls = 1;
```

The existing processing pipeline records a successful dbt invocation, which does
not establish that every bounded model has drained its backlog. For imports
spanning more than one batch, use these source-to-target watermarks as the
freshness evidence; do not infer complete oxygen/temperature coverage solely
from a successful processing banner. See [analytics processing](../src/processing/analytics-processing.ts)
and [incremental model behavior](https://docs.getdbt.com/docs/build/incremental-models).

## Activity history cutover

The canonical reader ships in the same release as the schema and dbt changes.
Staged dbt runs still use the
[build-only candidate image](../.github/workflows/build-docker.yml) pattern from
the [daily health sensor preparation](#overview-oxygen-and-temperature-cutover),
but do not roll the API until every serving gate below passes.

1. Drain the incompatible activity analytics worker before the schema change;
   coordinate quiescence through the [release procedure](../deploy/README.md#deployment).
2. Apply all four schema-only migrations in order: `0128_active_member_activity_ids`
   adds `active_member_activity_ids Array(UUID) DEFAULT []` to `deduped_activities`;
   `0129` adds the activity-location summary source version, `0130` adds the
   sensor summary source version, and `0131` adds the final summary source version
   and recreates the compatibility view. None backfills; historical rows keep
   empty member sets and version `0`, and fail closed until dbt publishes them.
3. After CDC catch-up, run the candidate image's normal dbt command for
   `deduped_activities` with the existing scoped activity refresh variables.
   Repeat bounded runs for the affected users; do not run unrestricted history.
4. Compare the scoped `(user_id, group id, sorted active member IDs)` sets from
   `fitness.v_activity_group` intersected with live `fitness.activity` rows
   against `analytics.deduped_activities FINAL` from the candidate. The ClickHouse
   side must use the same canonical version the reader will authorize.

```sql
SELECT toString(user_id) AS user_id, toString(activity_id) AS group_id,
  arraySort(arrayMap(member -> toString(member), active_member_activity_ids)) AS active_members
FROM analytics.deduped_activities FINAL
WHERE is_deleted = 0 AND user_id IN {user_ids:Array(UUID)}
ORDER BY user_id, group_id;
```

After the schema migrations and CDC catch-up, refresh the matching projections in
dependency order with bounded scopes: canonical activity membership, then a
bounded `activity_sensor_sample` replay for groups whose active members or
activity window changed, then scalar and location summaries, then the final
activity summary. The full-refresh selector intentionally excludes
`activity_sensor_sample`, so this replay is a separate required stage for
historical membership changes. Do not start a later step while an earlier one
still has uninitialized live rows.

In routine incremental runs, `activity_sensor_sample` uses the current daily
batch's canonical refresh window to revisit published keys for changed groups.
This lets the batch retract or restore a historical sample after a membership
change even when its sensor source receives no new event.
[dbt microbatch bounds](https://docs.getdbt.com/reference/dbt-jinja-functions/model#batch-properties-for-microbatch-models).

Require zero unexplained mismatches between the PostgreSQL and ClickHouse
active-member sets, and a valid source version for every covered group with a
known measurement, before allowing serving. Report groups with no usable
observations separately from mismatches; an empty observation set is not a
failed parity check. Preserve only eligible active-member evidence and the
existing same-user policy for legitimately unlinked samples; do not add new
provider-generation fields or change provider-wide ambient deletion behavior.
No production action is authorized by this document.

## Activity sensor parts blocked by missing projections

For `activity_sensor_sample: PARTIAL SUCCESS`, inspect the batch's first fatal
ClickHouse message before choosing a repair. The October 21 recurrence of
[DOFEK-SERVER-6B](https://east-bay-software.sentry.io/issues/7743140686/)
was `Code: 252 TOO_MANY_PARTS`, rather than the earlier timeout. Lightweight
replacement deletes left fully masked parts without a projection. ClickHouse's
[merge predicate](https://github.com/ClickHouse/ClickHouse/blob/v26.6.1.1193-stable/src/Storages/MergeTree/Compaction/MergePredicates/MergeTreeMergePredicate.cpp#L43)
rejects adjacent parts with different projection sets.

The bounded append model prevents further replacement deletes. It does not
repair existing parts. Projection rematerialization alone did not repair the
fully masked part in the isolated reproduction. Do not raise part limits or
put a cleanup mutation into the recurring worker.

The following is an operator maintenance procedure, requiring separate approval
and the append release ready for rollout. Coordinate quiescence and restoration
through the [production release procedure](../deploy/README.md#deployment).
Keep analytics writers stopped until cutover and the append release are ready;
resuming the old delete-and-insert model recreates the defect. Use a separate
operator process, not an extra dbt process inside the analytics worker.

1. Capture the source `SHOW CREATE TABLE`, database engine, pending mutations,
   dependent views, active part counts, free disk, and current query load. Require
   `analytics` to use `Atomic`, no remaining writer or pending mutation, and
   enough disk for a separate copy. Resolve any materialized-view dependency
   before proceeding. Record the source logical row count and existing tombstone
   count. ClickHouse documents [Atomic databases](https://clickhouse.com/docs/engines/database-engines/atomic),
   [parts](https://clickhouse.com/docs/operations/system-tables/parts), and
   [mutations](https://clickhouse.com/docs/operations/system-tables/mutations).
2. Create a new candidate with the existing schema and projections. An existing
   candidate name must fail and be inspected rather than silently reused:

   ```sql
   CREATE TABLE analytics.activity_sensor_sample_repair
   AS analytics.activity_sensor_sample;

   INSERT INTO analytics.activity_sensor_sample_repair
   SELECT * FROM analytics.activity_sensor_sample FINAL
   SETTINGS max_threads = 1, max_memory_usage = 1073741824;
   ```

   Preserve every logical row, including `is_deleted = 1`; do not retimestamp
   rows or copy hidden `_row_exists` masks. This uses
   [CREATE TABLE AS](https://clickhouse.com/docs/sql-reference/statements/create/table)
   and [ReplacingMergeTree FINAL](https://clickhouse.com/docs/engines/table-engines/mergetree-family/replacingmergetree).
   The one-thread/1-GiB bounds apply only to this operator query. Stop on failure
   with the original table intact.
3. Require zero row differences in both directions, and require every active
   candidate part to have `by_activity_source_refresh_version`:

   ```sql
   SELECT count() AS differences
   FROM (
     (SELECT * FROM analytics.activity_sensor_sample FINAL
      EXCEPT ALL SELECT * FROM analytics.activity_sensor_sample_repair FINAL)
     UNION ALL
     (SELECT * FROM analytics.activity_sensor_sample_repair FINAL
      EXCEPT ALL SELECT * FROM analytics.activity_sensor_sample FINAL)
   )
   SETTINGS max_threads = 1, max_memory_usage = 1073741824;

   SELECT count() AS active_parts,
     countIf(has(projections, 'by_activity_source_refresh_version')) AS projected_parts
   FROM system.parts
   WHERE active AND database = 'analytics'
     AND table = 'activity_sensor_sample_repair';
   ```

   Also compare the logical row/tombstone counts with preflight. `EXCEPT ALL`
   retains duplicate-sensitive comparison semantics:
   [ClickHouse EXCEPT](https://clickhouse.com/docs/sql-reference/statements/select/except).
4. With writers still stopped, atomically exchange names:

   ```sql
   EXCHANGE TABLES analytics.activity_sensor_sample
   AND analytics.activity_sensor_sample_repair;
   ```

   [EXCHANGE TABLES](https://clickhouse.com/docs/sql-reference/statements/exchange)
   provides atomic name exchange for Atomic databases. Verify the serving name's
   schema, logical rows, tombstones, projections, and dependent view reads. Before
   any new writes, exchanging the names again restores the original table; after
   writers resume, the retained original is stale and must not be swapped back.
5. Resume only with the append release. Require a successful normal analytics
   cycle and cache warm, then a second successful cycle without missing-projection
   part growth or skipped dependent models. Verify affected activity reads on
   both clients' shared API. Remove `analytics.activity_sensor_sample_repair`
   after successful cutover validation so no long-lived duplicate remains, and
   record release, pre/post counts, checks, and cleanup in the incident baseline.

The copy, duplicate-sensitive parity query, and atomic exchange were validated
with a tiny isolated ClickHouse fixture containing a masked row, a replacement
version, and an explicit tombstone. Production capacity, dependency review,
execution, and end-to-end readback remain gates for the approved maintenance.

## Activity source-version projection rollout (migration 0073)

Migration `0073_activity_sensor_summary_source_version` registers
`by_activity_source_refresh_version`, but the deploy migration intentionally
does not rewrite existing `analytics.activity_sensor_sample` parts. ClickHouse
requires an explicit
[`MATERIALIZE PROJECTION`](https://clickhouse.com/docs/reference/statements/alter/projection)
operation to populate a newly added projection on historical parts.

After the migration and dbt model deploy succeed, run this stop-gated sequence
from the production ClickHouse client:

```sql
SELECT
  countIf(NOT has(projections, 'by_activity_source_refresh_version')) AS missing_projection_parts,
  count() AS active_parts
FROM system.parts
WHERE active
  AND database = 'analytics'
  AND table = 'activity_sensor_sample';

ALTER TABLE analytics.activity_sensor_sample
MATERIALIZE PROJECTION by_activity_source_refresh_version
SETTINGS mutations_sync = 0;

SELECT
  mutation_id,
  command,
  is_done,
  parts_to_do,
  latest_fail_reason
FROM system.mutations
WHERE database = 'analytics'
  AND table = 'activity_sensor_sample'
  AND command LIKE '%MATERIALIZE PROJECTION by_activity_source_refresh_version%'
ORDER BY create_time DESC;
```

`mutations_sync = 0` submits a server-side mutation without waiting for
completion; the operation continues if the client disconnects. Identify it
with the `system.mutations` query and treat the latest row as the resume
checkpoint. Do not submit a duplicate while `is_done = 0`.
Stop on any non-empty `latest_fail_reason`. If no mutation is running and the
initial command was never accepted, rerun it once; otherwise resume by
monitoring the existing mutation.

After `is_done = 1`, rerun the `system.parts` query and require
`missing_projection_parts = 0`. Then observe one successful analytics-worker
cycle and verify the stale activity-summary count reaches zero before declaring
the rollout complete. Do not force the summary refresh before projection
materialization completes.

## Route source-freshness projection rollout (migration 0097)

Migration `0097_activity_route_source_freshness_projections` replaces the sensor
`by_activity_source_refresh_version` definition with both `max(refresh_version)`
and `maxIf(refreshed_at, channel = 'altitude')`. It also adds location
`by_activity_location_source_refresh`, matching
`max(greatest(source_refreshed_at, refreshed_at))`. Both retain deleted rows in
their freshness aggregates so later tombstones invalidate routes. dbt carries
the same definitions when recreating targets. The migration changes schema
only; replacing the sensor definition removes its old historical projection
coverage. Newly inserted parts maintain projections automatically, while old
parts require explicit materialization ([ClickHouse projections](https://clickhouse.com/docs/concepts/features/projections/projections)).

Historical materialization requires a separate approved maintenance window and
the approved CI or remote database operator channel. The SQL below is a
reviewable operator procedure, not permission to mutate production over SSH;
production SSH remains read-only under the repository deployment policy.
Inventory the work first using [system.parts](https://clickhouse.com/docs/operations/system-tables/parts):

```sql
SELECT table, partition_id, sum(rows) AS rows, sum(bytes_on_disk) AS bytes,
  countIf(NOT has(projections, if(table = 'activity_sensor_sample',
    'by_activity_source_refresh_version', 'by_activity_location_source_refresh')))
    AS missing_projection_parts
FROM system.parts
WHERE active AND database = 'analytics'
  AND table IN ('activity_sensor_sample', 'activity_location_sample')
GROUP BY table, partition_id
ORDER BY table, partition_id;
```

Also capture the per-part inventory below before and after the part-filtered
empty-row checks. Compare exact part names and delete-mask/projection flags;
the grouped totals alone cannot detect a replaced part.

```sql
SELECT table, partition_id, name AS part_name, has_lightweight_delete,
  has(projections, if(table = 'activity_sensor_sample',
    'by_activity_source_refresh_version',
    'by_activity_location_source_refresh')) AS has_expected_projection
FROM system.parts
WHERE active AND database = 'analytics'
  AND table IN ('activity_sensor_sample', 'activity_location_sample')
ORDER BY table, partition_id, part_name;
```

Agree on maximum partition rows/bytes and available disk/memory before writing.
Process one reviewed partition of one table at a time; substitute its exact
`partition_id` below. Both source tables currently have no partition key,
so each table's single `all` partition is its smallest native materialization scope.
If either partition exceeds the approved capacity bounds, stop and review the
operation with the owner; a time filter cannot subdivide native projection
materialization. ClickHouse supports partition-scoped
[`MATERIALIZE PROJECTION`](https://clickhouse.com/docs/reference/statements/alter/projection).

```sql
ALTER TABLE analytics.activity_sensor_sample
MATERIALIZE PROJECTION by_activity_source_refresh_version
IN PARTITION ID '<reviewed-partition-id>' SETTINGS mutations_sync = 0;

-- Run separately, after the sensor partition completes and capacity is checked.
ALTER TABLE analytics.activity_location_sample
MATERIALIZE PROJECTION by_activity_location_source_refresh
IN PARTITION ID '<reviewed-partition-id>' SETTINGS mutations_sync = 0;

SELECT table, mutation_id, command, is_done, parts_to_do, latest_fail_reason
FROM system.mutations
WHERE database = 'analytics'
  AND table IN ('activity_sensor_sample', 'activity_location_sample')
  AND command LIKE '%MATERIALIZE PROJECTION%'
ORDER BY create_time DESC;
```

Record each accepted mutation as the resume checkpoint. Do not resubmit while
it is running, and stop on a non-empty `latest_fail_reason`; these progress
fields are documented in [system.mutations](https://clickhouse.com/docs/operations/system-tables/mutations).
Require completion and zero uncovered query-visible rows before selecting the
next partition. Every active part must have the expected projection or be
separately verified as fully masked and empty. For each projection-less part,
require `has_lightweight_delete = 1` in `system.parts` and run a part-filtered
query that reads a base column, substituting the exact table and part name:

```sql
SELECT count() AS visible_rows, min(recorded_at), max(recorded_at)
FROM analytics.activity_sensor_sample
WHERE _part = '<uncovered-part-name>';
```

Require `visible_rows = 0` for every such part. Record the inventory before and
after these queries; if the projection-less part names change, repeat the
verification against the new inventory. An absent projection alone is never
evidence that a part is empty. ClickHouse's
[lightweight-delete mask](https://clickhouse.com/docs/reference/statements/delete#how-lightweight-deletes-work-internally-in-clickhouse)
hides rows before later merges remove them physically, and
[system.parts](https://clickhouse.com/docs/reference/system-tables/parts)
reports whether a part has that mask. This exception concerns internal delete
masks; application `is_deleted` tombstone rows remain query-visible and must
retain projection coverage so they invalidate routes.

After all partitions are covered, verify natural selection with
`EXPLAIN projections = 1` for the two exact aggregates above, and observe an
unscoped incremental route build. Require both projection names in its
`system.query_log.projections`, bounded read rows, successful route/tombstone
output, and a successful analytics-worker cycle. Query-log projection evidence
is documented in [ClickHouse's projection verification example](https://clickhouse.com/docs/concepts/features/projections/projections#filtering-on-columns-which-arent-in-the-primary-key).
Do not force a build before coverage completes or compensate for incomplete
coverage with retries, higher timeouts, or forced optimizer settings.

Run the separate aggregate checks without projection preference or force
settings. A scheduled build may retain previously deployed query settings;
record those settings with its query-log evidence rather than describe that
build as having no optimizer hints. Distinguish compact freshness reads from
the remaining indexed geometry work, and retain query-log, readiness, and live/tombstone
output snapshots together for recovery review. ClickHouse documents projection
selection in the [query-log verification example](https://clickhouse.com/docs/concepts/features/projections/projections#filtering-on-columns-which-arent-in-the-primary-key).

## Deduped sensor day-version projection rollout (migration 0099)

Migration [`0099_activity_sensor_day_versions`](../src/db/clickhouse-migrations/0099_activity_sensor_day_versions.ts)
sets the `rebuild` projection modes on `analytics.deduped_sensor` and adds the
`by_user_channel_day_refresh` definition only. This avoids a deploy-time
historical rebuild. New parts get the projection automatically. Old parts do
not get it until an operator materializes it
([ClickHouse projections](https://clickhouse.com/docs/concepts/features/projections/projections)).
The shared `activity_sensor_key_state` macro reads the per-day
`max(refresh_version)` aggregate that this projection serves. That aggregate
feeds the compact writers, `activity_sensor_processing_coverage` and
`activity_sensor_key_verification`. Do not let a reader rely on the projection
until all three gates below pass.

Historical materialization requires a separate approved maintenance window and
the approved CI or remote database operator channel. The SQL below is a
reviewable operator procedure, not permission to mutate production over SSH.

1. **Bounded capacity review.** Record the inventory below with free disk,
   memory, active mutations and current workload. The table has no partition
   key, so its single `all` partition is the smallest native materialization
   scope. Agree on the maximum rows/bytes before writing. If the partition is
   larger than the approved bounds, stop and review the operation with the owner.

   ```sql
   SELECT partition_id, count() AS active_parts, sum(rows) AS rows,
     sum(bytes_on_disk) AS bytes,
     countIf(NOT has(projections, 'by_user_channel_day_refresh')) AS missing_projection_parts
   FROM system.parts
   WHERE active AND database = 'analytics' AND table = 'deduped_sensor'
   GROUP BY partition_id;

   SELECT mutation_id, command, is_done, parts_to_do, latest_fail_reason
   FROM system.mutations
   WHERE database = 'analytics' AND table = 'deduped_sensor' AND is_done = 0;
   ```

2. **Mutation outcome.** Submit one server-side mutation for the reviewed
   partition, then monitor it. Record the accepted mutation as the resume
   checkpoint. Do not resubmit while `is_done = 0`. Stop on a non-empty
   `latest_fail_reason`. ClickHouse documents
   [`MATERIALIZE PROJECTION`](https://clickhouse.com/docs/reference/statements/alter/projection)
   and the [system.mutations](https://clickhouse.com/docs/operations/system-tables/mutations)
   progress fields.

   ```sql
   ALTER TABLE analytics.deduped_sensor
   MATERIALIZE PROJECTION by_user_channel_day_refresh
   IN PARTITION ID '<reviewed-partition-id>' SETTINGS mutations_sync = 0;

   SELECT mutation_id, command, is_done, parts_to_do, latest_fail_reason
   FROM system.mutations
   WHERE database = 'analytics' AND table = 'deduped_sensor'
     AND command LIKE '%MATERIALIZE PROJECTION by_user_channel_day_refresh%'
   ORDER BY create_time DESC;
   ```

3. **Active-part coverage.** After `is_done = 1` with no failure reason, rerun
   the step 1 inventory. Require at least one active part and
   `missing_projection_parts = 0` ([system.parts](https://clickhouse.com/docs/operations/system-tables/parts)).
   Then confirm natural selection with `EXPLAIN projections = 1` on the day
   aggregate and with `system.query_log.projections` for one bounded selector
   run. Do not add optimizer forcing settings to compensate for missing coverage.

Record the mutation ID, inventories and query-log evidence with the Release A
population evidence. Any failed gate blocks Release B cutover and any coverage
consumer activation.

## Activity sensor summary queue-depth check

Use this read-only check to confirm the `activity_sensor_summary_rows`
dirty-key backlog has drained. It reports the activities whose sensor samples
are newer than their stored summary, which is the model's `changed_sample`
dirty set.

```sql
SELECT count() AS dirty_keys
FROM (
    SELECT s.activity_id AS activity_id, s.user_id AS user_id
    FROM (
        SELECT activity_id, user_id, max(refresh_version) AS source_refresh_version
        FROM analytics.activity_sensor_sample
        GROUP BY activity_id, user_id
    ) AS s
    INNER JOIN (
        SELECT activity_id, user_id
        FROM analytics.deduped_activities
        GROUP BY activity_id, user_id
    ) AS c ON c.activity_id = s.activity_id AND c.user_id = s.user_id
    LEFT JOIN (
        SELECT activity_id, user_id, argMax(source_refresh_version, refresh_version) AS sv
        FROM analytics.activity_sensor_summary_rows
        GROUP BY activity_id, user_id
    ) AS e ON e.activity_id = s.activity_id AND e.user_id = s.user_id
    WHERE e.activity_id IS null OR s.source_refresh_version > e.sv
);
```

Do **not** wrap the inner aggregation in a `MATERIALIZED` CTE. The sample
subquery is served by the `by_activity_source_refresh_version` projection;
`MATERIALIZED` forces full-table materialization and is what makes this check
expensive. Verified production cost on 2026-09-16: ~200 ms, ~6.5 million rows
read, ~8 MiB peak memory, with projection
`analytics.activity_sensor_sample.by_activity_source_refresh_version` in use.

The value is a bounded freshness backlog, not an error count: it is the number
of activities whose sensor samples were refreshed since their last summary
write. It normally stays small (tens) because each unscoped summary cycle
processes the 100 oldest dirty keys and drains them within that cycle.

Do not treat 100 as a queue-depth ceiling. The `LIMIT 100` bounds the keys one
cycle selects, not the keys that can be dirty; arrivals between cycles can push
the count above 100 without indicating a regression. Judge health by trend and
by the age of the oldest dirty key: a backlog that keeps growing across cycles,
or an oldest dirty key that keeps aging, indicates a regression.

## Local Validation

Start dependencies before integration tests:

```bash
pnpm compose:up
pnpm compose -- ps db redis clickhouse redpanda
```

Run the normal gates:

```bash
pnpm lint
pnpm test:changed
pnpm typecheck
pnpm test:changed:all
```

ClickHouse-heavy integration tests create isolated raw mirror databases and
refresh read models. If local ClickHouse starts returning `socket hang up`
during concurrent setup, verify the test configuration is not running those
files in parallel and restart ClickHouse only after preserving the first fatal
test command.

## Cycling polarization elapsed-time cutover

The [polarization model](../analytics/models/read_models/activity_polarization_zones.sql)
writes integer microseconds to `analytics.activity_cycling_polarization`.
The legacy release uses its own sample-count table. Prepare the new table
before API activation, following the [candidate-image procedure](#overview-oxygen-and-temperature-cutover).

1. Apply schema-only ClickHouse migration `0117_cycling_polarization_elapsed_seconds`
   in the authorized operator runtime.
2. Run the candidate image's normal `analytics` command under the existing
   serialized analytics owner and production resource limits. The worker
   drains `activity_polarization_zones` in batches of up to 32 changed rides and
   finishes when a pass writes no rows. The model processes new rides and
   recalculates rides whose sensor version, ride bounds, or profile HRmax
   changed. A previously served ride that loses eligibility is retired in the
   same process.
   [dbt incremental models](https://docs.getdbt.com/docs/build/incremental-models)
3. Compare eligible activity keys to live rows in the new table. Require
   zero missing keys before enabling the new reader. A cycling activity with
   a completed positive-duration ride and positive profile HRmax has a live
   row even when its covered time is zero.
4. Follow the normal release procedure and verify the polarization endpoint.
   Preserve the old table through the rollback window. Once neither the deployed
   nor rollback release references it, retire it through a forward ClickHouse migration.

```sql
SELECT countIf(served.activity_id IS NULL) AS missing_rides
FROM analytics.activity_summary_rows AS ride FINAL
INNER JOIN postgres_fitness.user_profile_current AS profile
  ON ride.user_id = profile.id
LEFT JOIN (
  SELECT user_id, activity_id
  FROM analytics.activity_cycling_polarization FINAL
  WHERE is_deleted = 0
) AS served ON ride.user_id = served.user_id AND ride.activity_id = served.activity_id
WHERE ride.is_deleted = 0 AND ride.canonical_type = 'cycling'
  AND ride.ended_at > ride.started_at AND profile.max_hr > 0
SETTINGS join_use_nulls = 1;
```

## Deploy Retry

After committing and pushing the fix branch:

```bash
gh workflow run "Deploy" --repo Asherlc/dofek --ref <branch> -f target=web-stack
gh run watch <run-id> --repo Asherlc/dofek --interval 20 --exit-status
```

Successful evidence must include:

- Docker image build success.
- `Run migrations` success.
- `Deploy stack` success.
- `Configure ClickHouse CDC` success.
- Production health check:

```bash
curl -fsS https://dofek.fit/healthz
```

Record the incident in `docs/production-incident-baseline.md` with symptoms,
impact, evidence, root cause, fix, remaining risk, and follow-up work.

## Recording-origin rollout

Apply PostgreSQL `0152_activity_origin` and ClickHouse `0104_activity_origin`
before deploying readers that require the origin columns. The
[PostgreSQL function](../drizzle/_views/00_activity_origin.sql) resolves current
group members; the [dbt selector](../analytics/macros/activity_origin.sql) derives
ClickHouse origin independently from field representatives.

Pause activity analytics refresh using the existing deployment drain procedure before the serving-column migration. Resume it with the matching release so an older writer cannot insert the former column shape.

Run the normal dependency-ordered incremental activity build after migrations.
For an operator-approved historical repair, record the owner UUID, activity
group UUID, and resource bounds. Set `user_id` to the owner UUID and
`activity_ids_base64` to the group UUID encoded as canonical base64 of packed
16-byte UUIDs. Generate the encoded value from the repository checkout with
the [canonical encoder](../analytics/README.md#scoped-activity-input).

After CDC mirrors the repaired observations, set both variables in the
authorized dbt operator environment and run the command below. dbt refreshes
the source records before recomputing the group's origin in
`deduped_activities`. [dbt run](https://docs.getdbt.com/reference/commands/run)

```bash
dbt run --project-dir analytics --profiles-dir analytics --threads 1 \
  --select activity_source_records deduped_activities \
  --vars "{\"activity_refresh_user_id\":\"${user_id:?Set the owner UUID}\",\"activity_refresh_activity_ids_base64\":\"${activity_ids_base64:?Set the packed group UUID}\"}"
```

Never trigger a full historical refresh from a web request.

Before refresh, existing ClickHouse rows retain their field representative but
have no proven primary provider, so cards omit the primary logo. Verify the three
Garmin → Strava → Apple Health availability cases and confirm that provenance-only
changes leave merged values and group IDs unchanged. Inspect `origin_evidence`
for supporting fields and `origin_candidate_member_ids` when attribution remains
unresolved. Preserve Apple Health `sourceBundle` in the existing raw workout payload
on subsequent native syncs; do not fabricate identifiers for historical rows.

### Strong, Hang Ten, and Apple Watch attribution

The [PostgreSQL resolver](../drizzle/_views/00_activity_origin.sql) and
[ClickHouse selector](../analytics/macros/activity_origin.sql) treat Strong,
Hang Ten, and Apple Watch as initiating sources within an existing matched activity group. This is
an explicit product assumption, not evidence that WHOOP imported their records.
Strong documents [sharing workouts through Apple Health](https://help.strongapp.io/article/147-sync-with-apple-health),
and Hang Ten documents [saving completed sessions to Apple Health](https://apps.apple.com/us/app/hang-ten-training/id6797141761).
Neither source establishes a transfer chain for a particular WHOOP workout.

Prefer a Strong CSV member over its Apple Health copies. Otherwise, select the
single Apple Health member labeled Strong, Hang Ten, Hang Ten Training, or Apple Watch.
Watch recognition accepts personalized source names such as `Asher’s Apple Watch`,
case differences, and nonbreaking spaces between words. This rule interprets the
retained [HealthKit source name](https://developer.apple.com/documentation/healthkit/hksource/name)
as an initiating-source product policy; it does not establish a transfer edge to
WHOOP or Peloton. Both clients use the shared
[source-logo mapping](../packages/providers-meta/src/providers.ts) to show a watch
icon with the Apple Health badge.
Multiple initiating candidates, conflicting provenance, and cycles remain
unresolved. The rule changes recording attribution only; field selection,
sensor priorities, grouping, and evidenced copy edges retain their existing behavior.

Apply `0162_apple_watch_activity_origin` (which extends `0159_recording_app_origin`)
and build the incremental activity models with
the matching release. Existing ClickHouse rows require recomputation before
clients receive the updated origin; use the established scoped refresh procedure
above when validating a specific activity. Both clients consume the shared origin
contract, including Apple Health source-app logos.

### BoardSesh session reference backfill

Migration [`0199_boardsesh_activity_origin`](../drizzle/0199_boardsesh_activity_origin.sql)
installs the `fitness.resolve_activity_origin` resolver and `fitness.v_activity`
view. Normal BoardSesh sync writes `raw.sourceSessionId` on tick observations.
Use the batch below to backfill older ticks. The batch trims the same
characters as the BoardSesh importer. [ECMAScript trim](https://tc39.es/ecma262/multipage/text-processing.html#sec-string.prototype.trim)

The batch fills missing IDs and repairs padded values that match the earlier
space-only trim of the same tick. [PostgreSQL UPDATE](https://www.postgresql.org/docs/18/sql-update.html)

Save the SQL block as `boardsesh_source_session_backfill.sql`. Set
`activity_group_id` to the approved group UUID before running the batch.

```sql
WITH pending AS (
  SELECT observation.id,
    normalized.source_session_id
  FROM fitness.activity AS observation
  JOIN fitness.activity_group AS target_group
    ON target_group.id = observation.group_id
   AND target_group.user_id = observation.user_id
  JOIN fitness.climbing_log_entry AS entry
    ON entry.user_id = observation.user_id
   AND entry.provider_id = observation.provider_id
   AND entry.activity_id = observation.id
   AND entry.external_id = observation.external_id
  CROSS JOIN LATERAL (
    SELECT NULLIF(BTRIM(
      entry.raw ->> 'sessionId',
      U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'
    ), '') AS source_session_id
  ) AS normalized
  WHERE target_group.id = :'group_id'::uuid
    AND observation.provider_id = 'boardsesh'
    AND observation.provider_type = 'climbing_log'
    AND observation.deleted_at IS NULL
    AND observation.provider_absent_at IS NULL
    AND (observation.raw IS NULL OR JSONB_TYPEOF(observation.raw) = 'object')
    AND entry.provider_absent_at IS NULL
    AND JSONB_TYPEOF(entry.raw -> 'sessionId') = 'string'
    AND normalized.source_session_id IS NOT NULL
    AND (
      observation.raw ->> 'sourceSessionId' IS NULL
      OR (
        observation.raw ->> 'sourceSessionId' = TRIM(entry.raw ->> 'sessionId')
        AND observation.raw ->> 'sourceSessionId' <> normalized.source_session_id
      )
    )
  ORDER BY observation.id
  LIMIT 100
  FOR UPDATE OF observation
)
UPDATE fitness.activity AS observation
SET raw = COALESCE(observation.raw, '{}'::jsonb)
       || JSONB_BUILD_OBJECT('sourceSessionId', pending.source_session_id)
FROM pending
WHERE observation.id = pending.id;
```

```bash
psql -X "$DATABASE_URL" -v ON_ERROR_STOP=1 -v group_id="$activity_group_id" -f boardsesh_source_session_backfill.sql
```

Each run commits its batch and releases the row locks. Repeat with the same
group UUID until psql reports `UPDATE 0`. If interrupted, restart with that UUID.
After CDC mirrors the updated observations, recompute the group and verify its
origin using the scoped refresh in [Recording-origin rollout](#recording-origin-rollout).
