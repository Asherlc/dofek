---
name: diagnose-cdc
description: "Use when PeerDB Postgres-to-ClickHouse CDC or ClickHouse-backed analytics look stale, partial, or wrong-owner, including processing markers that match while inventory rows, provider totals, or caches disagree. Covers the three flows in mirror-contracts.ts, per-flow marker, business-ID, latest-version, and tombstone comparison, plus separate Kafka metric-stream and backup-restore evidence. Read-only diagnosis only; recovery follows the linked runbooks."
---

# Diagnose CDC

Use this skill to record read-only evidence and identify the layer where
Postgres, the PeerDB mirror, the derived read models, and the caches diverge.
Recovery is owned by the linked runbooks and the canonical production deploy;
this skill does not drop slots, resync mirrors, truncate destinations,
direct-insert rows, reset offsets, or run ad-hoc builds.

## Resolve the active flows first

Do not trust a remembered flow list. Derive the mirrors, marker destinations,
and expected slots from
[`mirror-contracts.ts`](../../../src/db/peerdb/mirror-contracts.ts) and
[`clickhouse-cdc-health.ts`](../../../src/db/clickhouse-cdc-health.ts) at
diagnosis time. The health check expects one logical replication slot per
contract, named `peerflow_slot_<flow>`.

| PeerDB flow | Expected slot | Marker destination in ClickHouse |
| --- | --- | --- |
| `dofek_fitness_raw_analytics` | `peerflow_slot_dofek_fitness_raw_analytics` | `postgres_fitness.processing_flow_marker` |
| `dofek_provider_inventory_raw_analytics` | `peerflow_slot_dofek_provider_inventory_raw_analytics` | `postgres_fitness.processing_flow_marker_provider_inventory` |
| `dofek_sensor_priority_raw_analytics` | `peerflow_slot_dofek_sensor_priority_raw_analytics` | `postgres_fitness.processing_flow_marker_sensor_priority` |

The canonical table mappings and exclusions live in the contracts file; read
the entries for the affected flow there instead of maintaining a second copy
here. Both the fitness and inventory mirrors copy the shared Postgres marker
table, so the destination table matters: a marker row seen in another flow's
destination does not prove this flow crossed its fence. See the exact-marker
queries in the
[processing-status runbook diagnosis](../../../docs/processing-status-runbook.md#diagnosis).

## Separate paths that are not PeerDB CDC

- **Kafka metric stream.** `metric_stream` is not stored in Postgres and is
  not a PeerDB mirror. Sensor samples travel Redpanda/Kafka to
  `ingest.metric_stream` in ClickHouse and to the R2 archive. There is no
  metric-stream PeerDB flow or slot to check, recreate, or recover here; the
  [CDC health runbook metric-stream section](../../../docs/clickhouse-cdc-health-runbook.md#metric-stream-freshness)
  states the same boundary. Prove this path with its own signals in the
  [metric-stream freshness checks](../../../docs/metric-stream-redpanda-r2-runbook.md#freshness-checks):
  committed consumer-group offsets against the topic head, oldest record age,
  newest R2 archive object, newest `ingest.metric_stream.recorded_at`, and
  the dependent published models and cache visibility, each checked
  separately. Record age is not committed lag, and committed lag is not
  serving freshness.
- **Database backup and restore.** Backup freshness and the last successful
  isolated restore are separate evidence from live CDC health. A fresh R2
  snapshot does not prove the backup restores, and a restorable backup does
  not prove CDC is current. Use the
  [recovery contract](../../../docs/database-backup-recovery-runbook.md#recovery-contract)
  and [restore proof](../../../docs/database-backup-recovery-runbook.md#prove-the-backup-can-restore)
  sections; never test a restore against production.

## Triage order

Work layer by layer and stop at the first divergence. Do not use a later
signal to overrule an earlier missing row.

### 1. Confirm the Postgres source

Check that the source rows exist in Postgres for the affected operation,
user, provider, or business IDs, using the source tables named in the
contracts file. If the source is not current, this is an ingest or provider
sync problem, not CDC.

### 2. Check PeerDB catalog evidence, not flow status alone

Run the bounded check locally with production secrets, or read the
`cdc-health` service result it records every five minutes:

```bash
pnpm check:clickhouse-cdc
```

The check behind
[`check-clickhouse-cdc.ts`](../../../scripts/check-clickhouse-cdc.ts) fails on
a normalization cursor that stays pending after a newer synced batch, a
missing, lost, or inactive required slot, retained WAL at or above 32 GiB,
and stale `_peerdb_synced_at` on checked mirrors; it warns at or above
16 GiB retained WAL. See the
[CDC health runbook triage](../../../docs/clickhouse-cdc-health-runbook.md#triage)
for the read-only slot and `peerdb_stats.cdc_batches` queries and for the
monitor state file that distinguishes a failing check from a stopped
monitor. `flows.status` saying a mirror is running does not prove
normalization caught up, and a present slot is supporting evidence only; it
does not prove the exact operation marker arrived or that business rows are
correct.

### 3. Check per-flow marker parity

For the affected operation, compare the Postgres
`fitness.processing_flow_marker` row with a non-deleted row in the marker
destination assigned to that flow, matching operation, dataset, batch, and
source watermark.

Exception for `dofek_sensor_priority_raw_analytics`. Do not assume a normal
sensor marker is fresh. Prove freshness only with the canonical deploy
canary marker in its assigned destination
(`processing_flow_marker_sensor_priority`). The canary must match the exact
operation, dataset, flow, batch, and watermark. It must also have been
written after the relevant change. Deploy verification writes that canary.
The processing operation’s external correlation key is
`peerdb-deploy-canary:<batch UUID>`. Do not write a canary marker by hand
to create freshness evidence.

If no newer canary exists, verify the business rows independently using
step 4. An older canary does not prove freshness for a later change. A stale
row, an unrelated maximum timestamp, or another flow marker cannot satisfy
this check. Matching markers prove only that the flow crossed that fence.
They do not prove the business rows, provider totals, or caches for that
operation are correct.

### 4. Compare business IDs, latest versions, and tombstones

Counts and `max(_peerdb_synced_at)` are coarse supporting evidence only.
For each affected mirror table, compare the actual rows between Postgres and
the ClickHouse destination, scoped to the affected business IDs or
user/provider:

- the business ID sets (`id` present on each side);
- for the same ID, the `user_id` and `provider_id` carried on the latest
  version row, where latest means the greatest `_peerdb_version`, following
  the `ORDER BY _peerdb_version DESC LIMIT 1 BY id` pattern used for the
  inventory tables in
  [`provider_stats.sql`](../../../analytics/models/read_models/provider_stats.sql);
- the per-ID latest `_peerdb_version` and `_peerdb_synced_at` values;
- the deletion marker `_peerdb_is_deleted` on that latest ClickHouse row,
  distinguished from a row that is simply absent.

When an owner change is suspected, scope the ClickHouse comparison by
business ID. Filtering the latest-version pick by the current
`user_id`/`provider_id` can hide the prior owner's row entirely.

Scope the comparison to columns the mirror actually carries. In particular,
`sensor_provider_priority` has no `id` and no `user_id`; its actual business
key is `(provider_id, channel)`. For that mirror compare by
`(provider_id, channel)` using only available columns (for example
`priority`, `_peerdb_version`, `_peerdb_is_deleted`, and `_peerdb_synced_at`
where present) instead of inventing an id/user comparison.

### 5. For inventory, also compare provider totals and caches

Apply step 4 to each of the three provider-inventory sources,
`fitness.food_entry`, `fitness.health_event`, and `fitness.clinical_record`,
mirrored to the same-named `postgres_fitness` tables. Even when the
inventory flow marker matches, verify the derived totals:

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

Check the affected pairs against this outstanding list; other keys may
remain in flight, and a listed pair with no `provider_stats` target needs
investigation rather than being read as caught up. Absence from the
outstanding list does not prove the provider totals are correct. Totals
published before migration 0141 can be wrong without the pair being
outstanding. Verify the historical repair actually ran and completed for
the affected pairs before trusting the totals.

`provider_stats` exposes `refreshed_at`, not a `changed_at` column. Compare
the state's `max(changed_at)` with `refreshed_at` as above. This is the
verification query from the
[inventory provider-change repair section](../../../docs/clickhouse-read-model-deploy-runbook.md#inventory-provider-change-repair-migration-0141).
Follow that section for the repair itself.

Cache evidence must come after the corrected `provider_stats` publication.
Use the operation `cache_refresh` stage events in the
[processing-status diagnosis](../../../docs/processing-status-runbook.md#diagnosis).
Accept a successful post-publication warmer event. Direct observation of
the corrected cache entry also counts when no new operation ran. A cache
event from before the corrected publication cannot count. It may reflect
the wrong totals. Do not assume a fresh total is already visible.

### 6. Branch to Kafka only for metric-stream symptoms

If the activity row is present through PeerDB but sensor aggregates are
empty, treat that as the separate Kafka path above, not as a fourth PeerDB
flow. Likewise, check the dependent dbt models' `refreshed_at` values and
the analytics stage events before concluding the mirror is at fault. Do not
run an ad-hoc build from this skill; bounded refreshes run through the
analytics worker and the procedures in the linked runbooks.

## What each signal does not prove

- A running flow status does not prove normalization is caught up.
- An active slot does not prove the exact marker arrived.
- A matching marker does not prove business IDs, latest `user_id`/
  `provider_id`, tombstones, provider totals, or caches are correct.
- Current `max(_peerdb_synced_at)` does not prove the latest version of any
  individual ID is present or carries the right owner.
- A caught-up Kafka committed offset does not prove serving rows, published
  models, or caches are current; record age, archive freshness, serving
  freshness, and cache visibility stay separate checks.
- A fresh backup snapshot does not prove an isolated restore succeeds.

## Record and escalate

Record, per affected flow, the slot evidence, PeerDB catalog and
normalization cursors, marker parity result, business-ID/latest-version/
tombstone differences, outstanding `provider_change_state` pairs, Kafka
signals where relevant, read-model `refreshed_at` values, and the first
fatal log line from the relevant service. Append the incident to
[`production-incident-baseline.md`](../../../docs/production-incident-baseline.md)
with symptoms, evidence, root cause or unresolved status, and follow-up.

State the layer where the evidence diverges, then hand recovery to the
linked runbook and canonical deploy procedure. If the evidence does not
isolate a layer, report that and the missing check rather than recreating
mirrors, forcing refreshes, or guessing a cause.
