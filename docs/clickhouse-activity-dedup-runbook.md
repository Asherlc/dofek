# ClickHouse Activity Dedup Runbook

Activity-facing ClickHouse read models must use canonical activity IDs from the
persisted activity groups. Do not build final activity rows directly from
`postgres_fitness.activity`; that table intentionally stores raw provider rows,
including overlapping duplicates from multiple providers or devices.

Activity titles follow the recording origin resolved by the
[origin selector](../analytics/macros/activity_origin.sql), separately from the
analytics representative. Preserve a missing primary title as null and expose
`primary_canonical_type` as recording provenance. Unresolved groups retain their
existing field-priority title selection. The
[Postgres view](../drizzle/_views/01_v_activity.sql) and
[ClickHouse model](../analytics/models/read_models/deduped_activities.sql) apply
the same rule.

A user-confirmed cross-type merge stores its original recording in
`activity_group.confirmed_recording_activity_id`; `fitness.v_activity_group`
projects it only while that member is still an active member of the group, and
the `activity_group_type` bridge (migration
`0139_confirmed_recording_activity_id`) carries it to ClickHouse. When the
confirmed member is in the group's active members, `deduped_activities` uses it
ahead of the inferred recording origin for canonical time, local-time context,
name, and primary source; otherwise it falls back to the existing inference.
A same-type merge after an active confirmed recording stores
`manual_merge_canonical_type` to retain the chosen classification. While that
decision is set, both read models serve the full group span. An active
confirmed recording still takes precedence. The bridge carries the manual
type to ClickHouse. The group type and modality come from
`fitness.v_activity_group`. The analytics
build reads those values through the `activity_catalog.activity_group_type`
source and publishes them in `analytics.deduped_activities`. Detail, history,
sport filters, and analytics use the resolved group type. Sensor selection uses
the group's source samples. See the [ClickHouse source migration](../src/db/clickhouse-migrations/0137_activity_group_type.ts)
and [PostgreSQL table engine](https://clickhouse.com/docs/reference/engines/table-engines/integrations/postgresql).

The [deduped activities model](../analytics/models/read_models/deduped_activities.sql)
joins the live Postgres group catalog by owner and group ID. When a group is
deleted or merged in Postgres, dbt writes a tombstone for its previously
published ClickHouse row. The [legacy view](../src/db/clickhouse-activity-origin.ts)
honors that tombstone while raw CDC catches up. Before the first publication
of a group, the legacy view exposes its members and title with null
`canonical_type` and `modality`.

When an activity card and detail page disagree on the sport, compare
`canonical_type` and `modality` by owner and group ID in `fitness.v_activity_group`
and `analytics.deduped_activities FINAL`. For a lagging projection, check the last
successful analytics build and its source connection.

Activity title search indexes the same group type. A canonical replay
restarts bounded publication using the existing checkpoint document and
preserves readiness for established indexes. Search sport filters can lag
until replay reaches those records. Fresh indexes become searchable when
their initial publication finishes. Account erasure uses the same
checkpoint throughout. See the [publisher](../src/activity-search/publisher.ts)
and [Activities search setup](../deploy/README.md#activities-search).

### Rotating the Postgres source-table connection

Use a new versioned ClickHouse migration to replace
`postgres_fitness.activity_group_type`. The [migrator](../src/db/run-migrate.ts)
passes the runtime `DATABASE_URL` to ClickHouse migrations. Follow
[migration 0137](../src/db/clickhouse-migrations/0137_activity_group_type.ts)
to turn that URL into PostgreSQL table-engine arguments.

1. If the rotation must keep both credentials usable during the swap (for
   validation and rollback), provision a separately authorized Postgres login
   through committed configuration/migration before the swap and keep the old
   login usable. A role has a single password
   ([ALTER ROLE](https://www.postgresql.org/docs/current/sql-alterrole.html)),
   so changing one role's password in place cannot overlap old and new
   credentials. Point the runtime `DATABASE_URL` at the new login for the
   migration; never hard-code credentials in the migration module.
2. In the next numbered migration registered in
   [`registry.ts`](../src/db/clickhouse-migrations/registry.ts), first read
   `comment` from [`system.tables`](https://clickhouse.com/docs/reference/system-tables/tables)
   for the live name before creating, dropping, or validating the staged
   table. If the live table carries this migration's nonsecret marker,
   return immediately. The prior attempt already completed the exchange and
   the staged name now holds the retained old definition.
3. Create the replacement as `postgres_fitness.activity_group_type_next` in
   the same Atomic database. Keep the live source columns and point the
   PostgreSQL engine at `fitness.v_activity_group` through the new connection.
   Set its table `COMMENT` to the migration's marker. Verify that its shape
   matches the live source and that a bounded read returns the expected
   owner-scoped rows. A failed validation leaves the live table in place. After
   verification, exchange the table names atomically.

   ```sql
   EXCHANGE TABLES postgres_fitness.activity_group_type
   AND postgres_fitness.activity_group_type_next;
   ```

   [EXCHANGE TABLES](https://clickhouse.com/docs/reference/statements/exchange)
   swaps the names atomically in an Atomic database.
4. Deploy through the normal migrator, then run the scoped analytics build
   and verification for a known group from the
   [read-model runbook](clickhouse-read-model-deploy-runbook.md#recording-origin-rollout)
   (owner-scoped inputs per the
   [canonical encoder](../analytics/README.md#scoped-activity-input)): the
   group in `analytics.deduped_activities FINAL` must match
   `fitness.v_activity_group` for the same owner and group ID.
5. After the scoped build succeeds, remove the retired definition with a
   committed cleanup migration. Retire the old login after its other
   consumers have moved. For a generic credential rotation that keeps the
   same column shape, if the scoped analytics verification fails after
   the exchange and before cleanup, restore the old runtime `DATABASE_URL`
   and deploy a compensating migration. Use its own marker and the same
   retry guard to exchange the live table with the retained old definition.
   Repeat the scoped build.

   Migration [`0139_confirmed_recording_activity_id`](../src/db/clickhouse-migrations/0139_confirmed_recording_activity_id.ts)
   is additive: it exchanges the six-column staged bridge into place and
   leaves the retired four-column definition staged as
   `postgres_fitness.activity_group_type_next`. Do not drop that retained
   definition in 0139 or on a marker retry; remove it only in a later
   committed cleanup migration after the step 4 known-group scoped analytics
   verification passes.

   An additive 0139 rollback must not reuse that generic rotation path on
   its own. The current `deduped_activities` model selects
   `confirmed_recording_activity_id` and `manual_merge_canonical_type`
   unconditionally, so a compensating exchange that restores the four-column
   bridge leaves the current analytics writer incompatible. Keep analytics
   stopped after the exchange. Before resuming analytics or repeating the
   scoped verification in step 4, deploy a compatible analytics writer
   through the [deployment procedure](../deploy/README.md#deployment). Use a
   revision from before 0139 that includes the 0138 `sensor_replay_at`
   behavior — for example, the verified main revision immediately after
   #3673. Image rollback does not undo already-applied Postgres or
   ClickHouse schemas, so retain them, especially `sensor_replay_at`.
   Scoped verification can proceed only after that compatible writer is
   deployed. Do not remove the retained definition during the compensating
   exchange or the writer rollback; cleanup remains gated on successful
   known-group scoped verification and a later committed cleanup migration.

## Required Shape

- PostgreSQL [group reconciliation](../src/db/activity-group-reconciliation.ts)
  owns `fitness.activity.group_id`; ClickHouse receives that identity through
  [activity source records](../analytics/models/read_models/activity_source_records.sql).
- Activity sample and location membership models should map raw rows through
  [deduplicated members](../analytics/models/read_models/deduped_activity_members.sql).
- Final activity-facing models, especially `analytics.activity_summary_rows`,
  must emit one row per persisted group ID; see
  [deduplicated activities](../analytics/models/read_models/deduped_activities.sql).
- Raw `postgres_fitness.activity` rows may be used as dirty-key triggers, but
  not as the final identity source.

## Symptom

`https://dofek.fit/activities` shows duplicate cards with the same start
time and overlapping durations. Some duplicates have metrics and others have
empty or partial metrics.

## Diagnosis

Run read-only checks against ClickHouse:

```sql
WITH activities AS (
  SELECT
    activity_id,
    user_id,
    started_at,
    coalesce(ended_at, started_at + INTERVAL 12 HOUR) AS ended_at
  FROM analytics.activity_summary
  WHERE started_at >= now() - INTERVAL 84 DAY
    AND ended_at IS NOT NULL
)
SELECT count() AS overlapping_pairs
FROM activities AS left_activity
INNER JOIN activities AS right_activity
  ON left_activity.user_id = right_activity.user_id
 AND toString(left_activity.activity_id) < toString(right_activity.activity_id)
WHERE dateDiff(
    'second',
    greatest(left_activity.started_at, right_activity.started_at),
    least(left_activity.ended_at, right_activity.ended_at)
  ) / nullIf(dateDiff(
    'second',
    least(left_activity.started_at, right_activity.started_at),
    greatest(left_activity.ended_at, right_activity.ended_at)
  ), 0) > 0.8;
```

If this returns many rows while Postgres `fitness.v_activity` groups the same
IDs under one `member_activity_ids` array, the ClickHouse final summary is using
raw activity identity somewhere.

### Late HealthKit Copies

For late HealthKit copies, compare raw `provider_id`, `source_name`, workout
UUIDs, and `group_id` before investigating analytics freshness. A WHOOP workout
can arrive directly and through Apple Health with a different UUID while still
reporting WHOOP as its source. The [HealthKit workout processor](../packages/server/src/routers/health-kit-sync-processors.ts)
runs provider presence and shared group reconciliation in one transaction,
acquiring the per-user grouping lock before updating presence. User queries are
invalidated after commit, including empty uploads. All raw
source records remain stored. The [router integration tests](../packages/server/src/routers/health-kit-sync.integration.test.ts)
cover a late WHOOP-sourced copy joining the original group. If both database
projections expose separate groups, inspect this ingestion boundary before
changing overlap thresholds or rebuilding ClickHouse models.

Run this comparison in a read-only transaction with the affected account and
workout window supplied privately. It reports whether the direct WHOOP record
and its HealthKit copies share a persisted group, alongside their overlap:

```sql
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
WITH records AS (
  SELECT id, group_id, provider_id, source_name, started_at, ended_at
  FROM fitness.activity
  WHERE user_id = '<user-uuid>'::uuid
    AND started_at >= '<window-start>'::timestamptz
    AND started_at < '<window-end>'::timestamptz
    AND deleted_at IS NULL AND provider_absent_at IS NULL
)
SELECT origin.provider_id AS origin_provider,
       copy.provider_id AS copy_provider,
       origin.group_id = copy.group_id AS same_group,
       round(
         extract(epoch FROM least(origin.ended_at, copy.ended_at)
                            - greatest(origin.started_at, copy.started_at))
         / nullif(extract(epoch FROM greatest(origin.ended_at, copy.ended_at)
                                    - least(origin.started_at, copy.started_at)), 0),
         3
       ) AS overlap_iou
FROM records AS origin
JOIN records AS copy ON origin.provider_id = 'whoop'
  AND copy.provider_id = 'apple_health' AND copy.source_name = 'WHOOP'
  AND origin.started_at < copy.ended_at AND copy.started_at < origin.ended_at;
ROLLBACK;
```

The incident comparison found both an already-grouped pair and later ungrouped
pairs with overlap rounding to `1.000`. Compare the corresponding raw and
canonical groups using the queries below, and check successful upload requests
with `docker service logs --raw --timestamps --since 30m --tail 2000 dofek_web`.
Follow the [deployment diagnostics](../deploy/README.md) to select the live
service before reading logs. The [workout processor](../packages/server/src/routers/health-kit-sync-processors.ts)
and [synthetic router regressions](../packages/server/src/routers/health-kit-sync.integration.test.ts)
define the write path and executable reproduction.

The grouping lock is acquired before row updates to preserve consistent lock
ordering with normal canonical commits. The [shared lock helper](../src/db/activity-group-reconciliation.ts)
uses a transaction-level advisory lock; acquiring that lock again from the same
transaction succeeds, and commit or rollback releases it. PostgreSQL documents
[consistent lock ordering and advisory lock ownership](https://www.postgresql.org/docs/current/explicit-locking.html).

After a provider removal, inspect persisted membership separately from visible
activity counts: the [canonical view](../drizzle/_views/01_v_activity.sql)
excludes groups containing an effective tombstone, even when reconciliation
has separated the remaining active records into different groups.

### Grouping Query Cost

Before changing reconciliation scope, inspect measured query cost with
[PostgreSQL statement diagnostics](../deploy/README.md#postgres-statement-diagnostics):

```sql
SELECT calls,
       round(mean_exec_time::numeric, 2) AS mean_ms,
       round(max_exec_time::numeric, 2) AS max_ms
FROM pg_stat_statements
WHERE query ILIKE '%overlap_edges%'
  AND query ILIKE '%manual_merge_anchor_id%'
ORDER BY calls DESC;
```

The incident review found two matching query shapes with cumulative mean times
of about 2.5 and 3.2 seconds and maxima below 6.8 seconds. These statement times
do not bound the entire HTTP request or prove an upload timeout. Preserve
transitive group edges, splits, and alias ownership from the [shared resolver](../src/db/activity-group-reconciliation.ts)
when considering any measured optimization; an upload-window filter alone does
not establish a complete affected component.

## Missing Primary Source Label

When a card shows only “Sources,” inspect `source_providers`,
`primary_activity_id`, `primary_provider_id`, `origin_candidate_member_ids`, and
`origin_evidence` for the same group in PostgreSQL `fitness.v_activity` and
ClickHouse `analytics.v_activity`. Compare those results with active raw member
rows and their source/device metadata. A retained provider with null primary
fields indicates unresolved origin; it does not by itself establish a sync
failure. The [origin resolver](../drizzle/_views/00_activity_origin.sql),
[dbt selector](../analytics/macros/activity_origin.sql), and
[source disclosure](../packages/web/src/components/ActivitySourceDisclosure.tsx)
define these fields and the collapsed label.

Distinguish an exported copy from a parallel recording: transfer evidence can
link one provider's record to another, while an independent WHOOP recording
does not establish a transfer from the workout's initiating device. Check the
shared [origin fixtures](../src/test-fixtures/activity-origin.json) before
changing the policy. Agreement between both database projections helps
separate origin policy from stale analytics; disagreement needs a CDC or
read-model investigation using the [rollout runbook](clickhouse-read-model-deploy-runbook.md).

Run the shared real-engine origin regressions through the
[integration tier](testing.md#integration-dependencies):

```bash
pnpm test:integration -- src/db/activity-origin.integration.test.ts src/db/activity-origin-read-model.integration.test.ts --maxWorkers 1 --no-file-parallelism
```

## Fix Pattern

Update the read model so persisted group identity drives output. Keep raw
activity changes only as dirty-key inputs:

- canonical rows: from `deduped_activities`
- changed raw rows: used to find overlapping canonical rows to refresh
- stale rows: existing summary IDs no longer present in canonical
  activity groups, emitted as deletion tombstones

After deploy, let `analytics-worker` run the safe dbt model set. For urgent
cleanup, run the same safe dbt command used by the worker rather than editing
server files manually.

## Propagated Record Identity And Absence

Before changing type mappings or overlap thresholds, compare source metadata
and external IDs. The [copy identity function](../drizzle/_views/00_activity_copy_identity.sql)
recognizes the observed WHOOP-to-Peloton transfer: both `raw.platform` and
`raw.deviceType` identify WHOOP, and the Peloton external ID is a valid WHOOP
UUID, optionally without hyphens. An exact identity links the records even
when timing or broad activity categories differ. Titles and time overlap alone
do not prove propagation. PostgreSQL and ClickHouse share executable
[origin fixtures](../src/test-fixtures/activity-origin.json).

Inspect the affected user's raw PostgreSQL activities, retaining tombstones:

```sql
SELECT a.id, a.group_id, a.provider_id, a.external_id,
       a.canonical_type, a.started_at, a.ended_at,
       a.provider_absent_at, a.absence_provider_id, a.deleted_at,
       copy.provider_id AS origin_provider, copy.external_id AS origin_external_id
FROM fitness.activity AS a
LEFT JOIN LATERAL fitness.activity_copy_identity(
  a.provider_id, a.external_id, a.raw
) AS copy ON true
WHERE a.user_id = '<user-uuid>'::uuid
  AND a.started_at >= '<window-start>'::timestamptz
  AND a.started_at < '<window-end>'::timestamptz
ORDER BY a.started_at;
```

[Absence reconciliation](../src/db/provider-activity-absence.ts) propagates a
confirmed origin absence to copies with that exact identity. Confirmation is
an explicit delete or a complete authoritative origin list covering the record's
start time; a missing local origin row alone is insufficient. Ambiguous empty
lists do not count. The existing tombstone timestamp preserves raw records;
`absence_provider_id` records which provider confirmed the absence. A downstream
list can restore its own absence without an imported origin. An origin-caused
tombstone requires authoritative confirmation that the origin has reappeared,
followed by confirmation that the downstream record is present. Importing an
origin row alone does not release that evidence. Upserts cannot clear either tombstone field; see the
[shared writer](../src/db/provider-activity-sync.ts).

The [presence predicate](../src/db/provider-activity-absence.ts) recognizes upstream
ID spelling aliases only when an explicit copy identity proves the relationship
for the same user and provider. Restoration and absence use that same predicate,
so an authoritative return cannot immediately be undone by a stale alias.
Raw IDs and unrelated opaque provider IDs retain exact matching semantics.

Deploy PostgreSQL migration `0158_activity_copy_identity` and pre-CDC ClickHouse
migration `0105_activity_absence_provider` through the normal
[deployment procedure](../deploy/README.md#deployment). Subsequent completed
provider syncs reconcile existing records and persist group changes. Verify the
PostgreSQL result, mirrored tombstones and group IDs, then the affected
ClickHouse rows and caches using the
[read-model rollout runbook](clickhouse-read-model-deploy-runbook.md).
Historical records outside the source's authoritative sync window need a bounded
source sync covering that interval. No historical full refresh or deletion
ledger is installed by these migrations; WHOOP's current path confirms absence
through its [authoritative list sync](../src/providers/whoop/sync-workouts.ts).
