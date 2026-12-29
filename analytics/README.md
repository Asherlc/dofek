# ClickHouse Analytics Models

Overview oxygen and WHOOP temperature use the incremental
[`daily_health_sensor`](models/read_models/daily_health_sensor.sql) model. It
rebuilds at most 32 changed user/provider/receipt-day keys per invocation using
existing day markers and indexed raw replacement-key lookup. Typed measurement
timestamps preserve caller timezone grouping and delayed offload dates without
request-time raw-frame decoding. The [cutover procedure](../docs/clickhouse-read-model-deploy-runbook.md#overview-oxygen-and-temperature-cutover)
requires schema preparation, projection coverage and backlog initialization
before API release. See [dbt incremental models](https://docs.getdbt.com/docs/build/incremental-models)
and [ClickHouse projections](https://clickhouse.com/docs/data-modeling/projections).

[`daily_health_measurement`](models/read_models/daily_health_measurement.sql)
builds one row per user and UTC measured date from `daily_health_sensor`
`FINAL` only. It rebuilds at most 32 dirty user-days per invocation,
matching the `daily_health_sensor` per-cycle capacity: a day is dirty when
its sorted contributor array `(provider_id, recorded_date, refresh_version)`
differs from the previous `FINAL` row, or when the day disappeared (emitted
once as an empty replacement). Expansion reads only the dirty days'
contributing receipts, deduplicates samples exactly with `argMin(value, id)`
per channel, effective provider, source, and measured timestamp
(temperature is always `whoop_ble`), then emits `sum`/`count` tuples per
day: past temperature samples bucket to the UTC minute, while future
temperature and all SpO2 samples stay exact so readers keep the
`now64(3) + 5 minute` temperature cutoff. Each scheduled cycle invokes the
model once, so a larger backlog drains only across later cycles; there is no
automatic backfill and no repeated drain within a cycle. The integration
fixture passes `health_measurement_day_batch_size` 8 explicitly through the
model var so its bounded-batch cases stay small; production uses the
model default of 32.
Before switching readers, verify coverage for each user and measured date:
the upstream day markers are complete, `contributor_versions` match the exact
current contributor set, per-source counts and sums match the same grouping
over `argMin(value, id)`-deduped `daily_health_sensor FINAL` samples, and
disappeared days carry their single empty replacement.

After readers switch, a measured day already in the table keeps its last
completed value until its dirty day is rebuilt. Days that have never been
built are missing from reads until their first build. Corrections and removals
can lag several cycles when the backlog exceeds one batch. The build interval
is configurable through `ANALYTICS_BUILD_INTERVAL_SECONDS` in the
[worker configuration](../deploy/docker-compose.yml), verified at 900 seconds
in production. The
[overlay regression](../packages/server/src/repositories/daily-health-sensor-overlay.integration.test.ts)
covers the pending and completed states.

This directory is a dbt project. Files under `analytics/models/` are not imported by
TypeScript directly; dbt discovers them by path and runs them as models.

Analytics tooling supports Python 3.12 and 3.13, as declared in
[`pyproject.toml`](pyproject.toml). The locked `dbt-core==1.11.12`
[requires `mashumaro<3.15`](https://pypi.org/pypi/dbt-core/1.11.12/json);
that stack [fails during import on Python 3.14](https://github.com/Asherlc/dofek/actions/runs/39216065605/job/117940398476).
uv [uses the project's Python requirement](https://docs.astral.sh/uv/concepts/python-versions/#project-python-versions)
when choosing an interpreter for commands such as
`uv run --project analytics dbt --version`.

The call sites are:

- `pnpm analytics:build` for local/manual runs.
- `entrypoint.sh` `migrate`, `sync`, `worker`, and `analytics` modes, which
  build the ordered activity and sleep/dashboard model groups with one dbt
  thread.
- `entrypoint.sh` `analytics-worker` mode, which delegates the scheduled build
  loop to `scripts/run-analytics-worker.ts`. The worker exposes loopback
  `/readyz` state for the current step, last failure, and last successful
  cycle. A failed first cycle is unhealthy immediately; after a prior success,
  health becomes unavailable when that success is older than the configured
  build interval plus retry delay. Production keeps the bounded retry delay as
  a recovery path, while Docker health reflects refresh progress independently.
  Docker documents that healthcheck command exit status determines container
  health: <https://docs.docker.com/reference/dockerfile/#healthcheck>.

Model dependencies are declared with dbt `ref()` calls. `sensor_scalar_sample`
stages scalar metric samples, `deduped_sensor` reads `sensor_scalar_sample`, and
`activity_vo2max_estimate` reads group-keyed `activity_sensor_sample` to keep the
expensive VO2 max activity/sample joins out of web/API requests. `deduped_activities` materializes
persisted PostgreSQL activity groups, and `deduped_activity_members` exposes canonical
activity/member aliases for downstream models. `activity_duplicate_matches`
retains overlap evidence for integrity diagnostics; `activity_duplicate_groups`
projects `activity_source_records.group_id` without deriving identity from those
edges. `activity_effort_identity` projects current evidence at
`(user_id, source_activity_id, kind, namespace, normalized_value, source_field)`
grain: it joins every current `activity_source_records` member to
`deduped_activity_members`, so a representative never hides a contributing
source's route, workout/template/class, segment, standardized-test, or weak
name evidence. Its explicit v1 raw-field map is `pelotonClassId`, `templateId`,
`workoutTemplateId`, and `classId` for provider workouts; `routeId` and
`courseId` for provider routes; `segmentId` for segments; and
`standardizedTestId` and `testId` for standardized tests. `external_id` stays
provider-instance provenance and is never emitted as a reusable identity.
Names are emitted only as `activity_name` with `weak_similarity`. Evidence is a
bounded map of the classified raw field/value and source-record identifiers.
The append-incremental model uses source/member sync timestamps plus canonical
membership changes for invalidation; routine upstream `refreshed_at` changes do
not dirty identity rows. Explicit user/activity refresh scopes include current
and prior source members. It writes a `ReplacingMergeTree` tombstone when an emitted
identity disappears or its source is no longer current. This follows dbt's
[incremental-model lifecycle](https://docs.getdbt.com/docs/build/incremental-models)
and preserves the structured source evidence consumed by MCP tools under the
[MCP specification](https://modelcontextprotocol.io/specification/2026-07-28).
The [activity model](models/read_models/deduped_activities.sql) uses the
group UUID as `activity_id` and the chosen member UUID as `primary_activity_id`.
It takes the group's `canonical_type` and `modality` from the
`activity_catalog.activity_group_type` source using the owner and group UUID.
[Migration 0137](../src/db/clickhouse-migrations/0137_activity_group_type.ts)
exposes those columns from `fitness.v_activity_group` through the
[ClickHouse PostgreSQL engine](https://clickhouse.com/docs/reference/engines/table-engines/integrations/postgresql).
Scoped refreshes filter the source by owner. The legacy `analytics.v_activity`
view reads the classification from the latest live materialized group.
For a unique recording-app match that accounts for the group's full time span,
the model uses the original member's recorded times and local time context.
It records the inferred match in `origin_evidence` and
retains the original source memberships and sensor representative.
Representative selection orders deduped sensor presence, sample count, elevation
presence, specific canonical type, provider-type refinement, provider priority,
then member UUID. Samples count toward a member only when the winning sample's
nullable `source_activity_id` equals that member's UUID and its timestamp lies
within the inclusive normalized window; overlapping same-provider members do not
share payload credit. The group's served sample union accepts unlinked ambient
samples and samples linked to any current member, never only the representative.
Those presence, count, and elevation inputs now come from the
[member sensor counts model](models/read_models/activity_member_sensor_counts.sql),
read as `FINAL` live rows at `(user_id, activity_id)` grain. For each eligible
member — active, non-climbing, with a non-null `user_id` and `started_at`, and
a normalized window end at or after `started_at` — it stores the latest row
for the member's inclusive window from `started_at` through the ended time
(or start plus twelve hours when no end is recorded), counting live latest
`deduped_sensor` samples whose
`source_activity_id` equals the member and whose timestamp lies inside that
window. Change detection compares an ordered signature of
`(recorded_date, channel, source_refresh_version)` tuples for the
user/channel/day combinations present on the calendar days the window
touches, where the version is the maximum `deduped_sensor.refresh_version`
for that day and channel. That aggregation includes tombstone versions, so a
deleted day/channel whose tombstone carries a newer version changes the
signature and forces a recount even when no live sample remains. A sensor
correction likewise changes the signature only when it advances the maximum
`refresh_version` for its user, channel, and day, so sensor corrections must
advance that maximum to trigger a recount. Unchanged members append no row.
A changed member appends a row whose `refresh_version` is the greater of the
existing version plus one and the
current clock, so every correction strictly advances and
`ReplacingMergeTree(refresh_version)` retains it as latest. An eligible member
with no qualifying samples emits a live zero count with no elevation. A
member that is no longer eligible emits a zeroed tombstone with `is_deleted`
set and an advanced version, which the live read then excludes. Counts,
signature days, and joins are all scoped by `user_id`, and a scoped refresh
limits every side to that one user. The model sets
[`full_refresh=false`](https://docs.getdbt.com/reference/resource-configs/full_refresh),
which takes precedence over `--full-refresh`, so, once the table exists,
later runs append only changed and removed members instead of dropping the
table. The first build on an empty target is therefore the expensive one
because it expands every member day by day and counts every member window.
Verify that initial population has produced a live row for every eligible
member of every user before releasing a `deduped_activities` build that reads
it, because a missing row for an eligible member is coalesced to zero and
silently flattens representative ordering to the later criteria. Ineligible
members have no row by design.
The [activity model](models/read_models/deduped_activities.sql) takes a resolved
recording origin's nullable title and exposes its `primary_canonical_type` as
recording provenance.
When origin is unresolved, it selects a nonblank display name by field priority.
It selects each non-null note by the provider's field priority when present,
then by the existing generic source priority and source activity ID. Canonical
provider and type selection, and raw provenance, retain their separate rules.
For unresolved strength groups, nonblank Strong titles take precedence over other
names: native strong-csv imports and Apple Health records with source name
Strong qualify. Missing or blank Strong titles fall back to the normal name
ordering. Notes and primary-record selection retain their own ordering. The
[Postgres view](../drizzle/_views/01_v_activity.sql) and the
[ClickHouse activity model](models/read_models/deduped_activities.sql) implement
this rule.
Names containing only spaces are absent candidates; if no named source remains,
the model returns `null` so web and mobile display the activity type. The name
condition uses [ClickHouse conditional aggregation](https://clickhouse.com/docs/reference/functions/aggregate-functions/combinators#-if)
with a nullable argument, preserving [argMin's null handling](https://clickhouse.com/docs/reference/functions/aggregate-functions/argMin).
Incremental `deduped_activities` builds compare the complete current group row
with the latest target state. Target-equivalent rows are not appended and keep
their lifecycle version; membership, representative, display, ranking, sensor,
absence, or other served-content transitions append a strictly newer version.
That version is the causal watermark used by downstream activity payload models,
while [`ReplacingMergeTree`](https://clickhouse.com/docs/en/engines/table-engines/mergetree-family/replacingmergetree)
uses it to retain the latest state for each activity group. Full refreshes still
emit the complete current state.
Location payload and
relational strength sets are not available to this upstream scalar projection.
Missing persisted membership fails the build. Existing deployments must apply
[migration 0079](../src/db/clickhouse-migrations/0079_stable_activity_group_id.ts)
and deliver PostgreSQL membership through CDC before refreshing these models;
the migration only adds nullable columns, using ClickHouse's
[ADD COLUMN](https://clickhouse.com/docs/reference/statements/alter/column#add-column)
without inventing membership for existing rows.
[Migration 0080](../src/db/clickhouse-migrations/0080_sensor_source_activity_id.ts)
adds nullable source-activity columns to existing scalar and deduped sensor tables.
Reprocess the required sensor history through `sensor_scalar_sample` and then
`deduped_sensor` before rebuilding activity representatives; old projected samples
remain unlinked until that refresh and must not be credited by provider/time inference.
The [staging model](models/staging/sensor_scalar_sample.sql) preserves the latest
nullable link, and the [deduplication model](models/read_models/deduped_sensor.sql)
keeps it with the winning sample using tuple-valued
[argMin](https://clickhouse.com/docs/sql-reference/aggregate-functions/reference/argmin).
The [scalar projection](models/staging/sensor_scalar_sample.sql) also derives
instantaneous `heart_rate` from valid raw `rr_interval_ms` samples using
`60000 / interval_ms`, following [PhysioNet's reciprocal method](https://archive.physionet.org/tutorials/hrv/).
Derived rows are labeled `estimated`, retain source and device provenance, and
use the configured heart-rate priorities. Raw intervals remain unchanged.
Reported heart rate wins a same-provider, same-priority timestamp tie over an
estimate. Invalid or deleted intervals emit tombstones. Sensor deduplication
uses the ingestion-time microbatch to identify changed timestamp keys, then
selects the latest version of every candidate at those keys with
`ORDER BY _peerdb_version DESC LIMIT 1 BY id`. This preserves reported BPM even
when a matching interval arrives in a later ingestion batch. The model uses
the referenced [Relation's `render()` method](https://github.com/dbt-labs/dbt-adapters/blob/main/dbt-adapters/src/dbt/adapters/base/relation.py)
for that bounded current-state read; the normal `ref()` remains filtered for
changed-key discovery. Replacement follows the source version semantics of
[ReplacingMergeTree](https://clickhouse.com/docs/engines/table-engines/mergetree-family/replacingmergetree).
`activity_sensor_sample` is a bounded microbatch intermediary over source
refresh time. It uses the adapter's `inserts_only=true` path so each daily batch
appends replacements and explicit tombstones to `ReplacingMergeTree(refresh_version)`
without lightweight deletes. The adapter [documents `inserts_only` as deprecated](https://clickhouse.com/docs/integrations/dbt/materializations#configurations)
in favor of `incremental_strategy='append'`; this model retains it because dbt-core
requires `incremental_strategy='microbatch'` for [native daily scheduling](https://docs.getdbt.com/docs/build/incremental-microbatch), bookmarks,
lookback, and bounded historical replay. The pinned [adapter implementation](https://github.com/ClickHouse/dbt-clickhouse/blob/v1.10.3/dbt/include/clickhouse/macros/materializations/incremental/incremental.sql)
bypasses delete and schema-change dispatch for insert-only writes; future column
changes need explicit schema migrations. Aggregating readers resolve current
versions before filtering tombstones using [FINAL](https://clickhouse.com/docs/engines/table-engines/mergetree-family/replacingmergetree)
or an explicit latest-version selection. Existing projectionless deleted parts
need the separately approved [operator repair](../docs/clickhouse-read-model-deploy-runbook.md#activity-sensor-parts-blocked-by-missing-projections).
During incremental replay, ClickHouse evaluates the historical replay rows,
combined batch samples, and fallback candidates once per statement. The live
and stale sample branches reuse the fallback candidates. The model opts in
to materialized CTEs through its dbt `query_settings`.
[ClickHouse materialized CTEs](https://clickhouse.com/blog/clickhouse-release-26-03).
Scoped incremental replay bounds the daily sensor input by the selected user
and the union of current activity dates and dates with already-published
samples in the scope. The published dates keep stale keys eligible for
tombstones when an activity moves or is deleted.
`activity_location_sample` is an append-incremental current-state
reconciliation: changed activity, membership, and scoped repair keys identify
affected stable groups, then provider selection reads each affected group's
complete current tracks before replacing or tombstoning route points. `body_measurement` incrementally rebuilds only users whose body samples
or priority inputs changed, and `analytics.v_body_measurement` is a thin
active-row view over that dbt-owned canonical table. Insert-triggered
materialized views reduce provider changes to compact `(user_id, provider_id)`
arrival markers; `provider_change_watermark` reads only that compact state.
Existing deployments must apply
[migration 0083](../src/db/clickhouse-migrations/0083_activity_location_source_refresh.ts)
before the next incremental `activity_location_sample` build. It adds the
model's `source_refreshed_at` lifecycle watermark to targets created by the
older schema and initializes legacy rows from their existing `refreshed_at`
watermark. The migration is safe when dbt has not created the target yet and
uses ClickHouse's idempotent
[`ADD COLUMN IF NOT EXISTS`](https://clickhouse.com/docs/sql-reference/statements/alter/column#add-column)
operation when the target exists.
[Migration 0084](../src/db/clickhouse-migrations/0084_activity_location_source_refresh_default.ts)
makes that legacy default null-safe because older targets allowed nullable
`refreshed_at` values. `activity_location_sample` compares each stable group's
latest location and lifecycle timestamps with that group's persisted
`source_refreshed_at` watermark. [Migration
0086](../src/db/clickhouse-migrations/0086_activity_location_member_change.ts)
backfills a compact per-member location freshness index once and installs an
incremental materialized view that advances it for new source inserts. The
index retains whether a member has ever had a live location sample so a later
all-deleted history can still emit target tombstones. ClickHouse incremental
materialized views process inserted blocks as they arrive, shifting recurring
aggregation from query time to ingestion time:
<https://clickhouse.com/docs/materialized-view/incremental-materialized-view>.
Its `AggregatingMergeTree` combines the per-member maximum timestamp and live
history flag during background merges:
<https://clickhouse.com/docs/engines/table-engines/mergetree-family/aggregatingmergetree>.
Unscoped builds join this member-cardinality index to current group membership,
select the 100 oldest dirty groups, and only then read complete raw tracks for
those groups; later builds keep selecting dirty groups until the backlog is
empty. Explicit activity repair scopes retain their caller-supplied bounds.
Per-group watermarks make the bounded progression safe: completing a newer
group cannot hide an older group that has not run yet. New groups with no
historical live point are excluded because they have no target state to change;
groups with historical live samples remain eligible so a later all-deleted
source state can write the required tombstones. The one-use raw-track CTE
remains streaming so it is
aggregated without buffering a second full copy; reused bounded key and result
CTEs are materialized. Each raw location version is resolved with one
tuple-valued `argMax`, keeping all fields from the same latest row while
maintaining one aggregate state instead of one state per field. ClickHouse
documents tuple arguments as the way to return associated columns from the row
selected by
[`argMax`](https://clickhouse.com/docs/sql-reference/aggregate-functions/reference/argmax).
`activity_route_identity` follows `activity_location_sample` at canonical
activity grain for cycling, walking, hiking, and trail running (`running` with
`modality = 'trail'`), as defined by the
[route model](models/read_models/activity_route_identity.sql). It reads `deduped_activities FINAL`, selected
`activity_location_sample FINAL` rows, `activity_effort_identity FINAL`, and
selected `altitude` rows from `activity_sensor_sample FINAL`, preserving explicit provider route/course
claims separately from a deterministic, 64-point coordinate-quantized ordered
polyline and its reverse fingerprint. Its route distance, time-gap coverage,
provider/device provenance, and lifecycle watermark refresh only when an
activity, deduplicated location state, altitude evidence, or explicit route evidence changes; a
route whose live geometry disappears emits a `ReplacingMergeTree` tombstone.
Scoped builds resolve `activity_refresh_user_id` and
`activity_refresh_activity_ids_base64` (packed canonical or member IDs; see
[scoped activity input](#scoped-activity-input)) before reading route
points, and include scoped prior route keys so removed activities can be
tombstoned. Unscoped incremental builds discover dirty keys from activity,
location, altitude, and identity watermarks through per-activity source
versions, then use `FINAL` only for the selected geometry. See the
[route model](models/read_models/activity_route_identity.sql) and the shared
[activity scope macros](macros/activity_refresh_scope.sql). The server's
[route matcher](../packages/server/src/repositories/route-equivalence.ts) returns
`left_quality` and `right_quality` on both accepted and rejected complete
comparisons: geometry status, coverage percentage (0–100), and largest gap in
seconds. Missing quality observations remain null; coverage describes the
observed location interval, not the entire activity duration.
The bounded elevation profile is derived from available `altitude` sensor
samples and remains unavailable when those samples do not exist. Geometry is Level B
`strong_inferred` only when the server matcher accepts overlap at least 90%,
both endpoints within 250 m, relative distance difference at most 10%, and
elevation similarity at least 0.85 when both profiles are available. dbt
documents the incremental rebuild contract in its
[incremental model guide](https://docs.getdbt.com/docs/build/incremental-models),
and ClickHouse documents `ReplacingMergeTree` lifecycle replacement in its
[engine reference](https://clickhouse.com/docs/engines/table-engines/mergetree-family/replacingmergetree).
Its model-local
`enable_materialized_cte` setting prevents those reused intermediates from
being re-evaluated across current-row and tombstone branches; ClickHouse
introduced this explicit single-evaluation behavior in
[version 26.3](https://clickhouse.com/blog/clickhouse-release-26-03).
`activity_step_cadence_rows` materializes one observed step rate per canonical
run from workout-associated raw `step_count` intervals. It selects at most 100
oldest dirty activity keys before reading raw histories, resolves every child's
associations against all current user-owned workout mappings, and rejects
cross-group ambiguity and sources containing overlapping intervals (including
nested overlaps). Each raw child contributes once across member associations;
distinct raw parents retain their identities through overlap validation. One provider and
source bundle wins by configured cadence priority, disjoint observed duration,
then stable source identity. Rates use the ratio of total steps to observed
seconds, retaining zero counts. These are derived values in ClickHouse only.

All actual device names retained in a source bundle participate in priority
selection. Each name uses its most-specific configured rule; the best configured
priority across names wins, with stable lexical name/rule ties. Provider/default
fallback applies only when no retained name has a configured match. Missing-name
bundles keep nullable provenance and existing empty-name matching; the raw source
grain remains unchanged. See the [model](models/read_models/activity_step_cadence_rows.sql)
and [executable cases](models/read_models/activity_step_cadence_rows.integration.test.ts).

The [activity-integrity repair runner](../src/db/activity-data-integrity-dbt.ts)
retains historical aliases and verifies finite, exact cadence batches before
dependent summaries. It uses the same 100-key ceiling without treating one
successful dbt invocation as completion of an expanded scope. See the
[repair rebuild contract](../docs/activity-data-integrity-repair-runbook.md#cadence-completeness-during-rebuild)
for scope bounds, empty-target behavior and failure states. Ordinary analytics
cycles retain their existing dirty-key selection.

Each row independently consumes its raw day watermark, stable activity lifecycle
watermark, per-user membership signature, and active cadence-priority signature.
Routine source-row build timestamps do not trigger work. Processed-empty rows
consume inputs; removals emit tombstones, and restores become eligible again.
The shared summary atomically publishes `avg_cadence`, `cadence_basis`,
`cadence_observed_seconds`, and `cadence_coverage_percent`, preferring finite
positive direct cadence. Apply [migration 0107](../src/db/clickhouse-migrations/0107_running_step_cadence.ts)
before the next build. This follows [dbt's incremental contract](https://docs.getdbt.com/docs/build/incremental-models)
and uses [ReplacingMergeTree with FINAL](https://clickhouse.com/docs/engines/table-engines/mergetree-family/replacingmergetree)
for replacement and tombstone reads. Raw step intervals bypass point-sensor
deduplication, and requests read only the shared summary. Historical raw
observations still require an authorized bounded device sync; rebuilding
analytics cannot recreate missing ingestion.

`provider_metric_stream_daily` then recomputes at most 32 dirty
`(user_id, provider_id, recorded_date)` keys per build from exact latest metric
state, including replacements, tombstones, resurrection, and late arrivals.
`provider_stats` sums those daily rows and keeps a provider dirty while any day
marker is newer than its daily row, so provider inventory work cannot publish a
partial count. The daily model's selected-day raw scan prefers the covering
`by_provider_current_state_recorded_at` projection and retains tuple-valued
`argMax` resolution as the correctness contract. ClickHouse projections are
optimizer support structures maintained for new inserts:
<https://clickhouse.com/docs/data-modeling/projections>. A separate insert-triggered view
reduces heart-rate arrivals to user/day markers. `sleep_heart_rate_window`
uses those markers to process at most 32 exact sleep windows, including
processed-empty and lifecycle rows, before `sleep_heart_rate_sample` reads
canonical deduped samples only for the selected sleep keys. ClickHouse
documents that incremental materialized views process newly inserted blocks
and shift repeated computation from query time to insert time:
<https://clickhouse.com/docs/materialized-view/incremental-materialized-view>.
dbt documents incremental models as
transforming only the rows selected by the model's incremental filter:
<https://docs.getdbt.com/docs/build/incremental-models>.
`resting_heart_rate_sleep_window` aggregates the
sleep sample intermediary, while `activity_sensor_summary_rows` and
`activity_location_summary_rows` aggregate the activity sample intermediaries
before `activity_stream_points`, `activity_heart_rate_zones`, and
`activity_summary_rows` join or aggregate those compact per-activity samples.
`activity_sensor_sample` expands each activity into its inclusive UTC calendar
dates and joins samples on `(user_id, recorded_date)` before applying the exact
activity timestamp bounds. This preserves overlapping and cross-midnight
activity membership without generating cross-day sample/activity candidates;
ClickHouse recommends reducing the volume entering a join:
<https://clickhouse.com/blog/common-getting-started-issues-with-clickhouse#joins>.
Incremental stale-row reconciliation reads only target rows whose
`(user_id, channel, recorded_at)` keys appear in the current microbatch, then
selects the current `ReplacingMergeTree` version with
`ORDER BY refresh_version DESC LIMIT 1 BY ...` instead of applying query-wide
`SETTINGS final=1`. The microbatch `deduped_sensor` input uses the same
`LIMIT 1 BY` pattern because dbt wraps that `ref()` in a filtered subquery where
table-level `FINAL` is unsupported. That keeps logical current-state correctness
while avoiding a full-table `FINAL` scan of the multi-tens-of-millions-row target
on every day batch. ClickHouse documents that `FINAL` forces query-time
replacement and that `LIMIT BY` keeps the first rows per key after ordering:
<https://clickhouse.com/docs/engines/table-engines/mergetree-family/replacingmergetree>,
<https://clickhouse.com/docs/sql-reference/statements/select/limit-by>.
Stale sample reconciliation uses the full `(user_id, activity_id)` group key.
The tuple and two separate equality predicates match the same rows. With
separate predicates, ClickHouse 26.11 planned an intermediate join between
batch samples and activity groups on user ID alone. The tuple plan uses both
group key columns in one join condition. The integration regression measures
the executed insert's join output in the
[ClickHouse processor profile](https://clickhouse.com/docs/reference/system-tables/processors_profile_log).
`activity_sensor_summary_rows` enables ClickHouse materialized CTE execution
for its reused dirty-key, latest-sample, and cumulative-power stages so each
stage is evaluated once per build instead of being inlined into every aggregate
branch. ClickHouse introduced materialized CTEs for exactly this shared-result
reuse and requires `enable_materialized_cte`:
<https://clickhouse.com/blog/clickhouse-release-26-03>.
Unscoped incremental builds process at most 100 dirty activities per cycle,
ordered by the oldest source refresh version first. This bounds catch-up work
while ensuring older backlog cannot be starved by newly refreshed activities;
explicitly scoped repair builds and full refreshes remain complete and bypass
the limit. dbt incremental models are designed to transform only the rows
selected by their incremental filter:
<https://docs.getdbt.com/docs/build/incremental-models>.
The activity sample, sensor summary, location summary, activity summary, and
VO2 max models use the persisted activity-group UUID as their lifecycle key.
Member and alias UUIDs are accepted only as dirty lookup inputs and resolve to
both the current group and any superseded group row that must be tombstoned.
Scalar channels are unioned from deduplicated samples across every member;
location selects one coherent provider track for the group so overlapping
routes are not combined. Consequently, changing the display representative
does not change the group's heart rate, GPS, elevation, or other populated
summary values. `source_activity_id` remains nullable sample provenance used
to rank payload-bearing representatives and to remove samples whose linked member
leaves the group. A null source stays eligible as ambient sensor data; a non-null
source is eligible for every group that currently contains that member.

The TypeScript bootstrap views use the same persisted group identity contract.
[Migration 0081](../src/db/clickhouse-migrations/0081_stable_activity_read_views.ts)
recreates pre-dbt activity views so an upgraded deployment cannot retain the
older dynamic/minimum-member identity behavior. Apply ClickHouse migrations
before refreshing dbt models.
The serving-facing `analytics.activity_summary` object is a thin ClickHouse view
over `analytics.activity_summary_rows FINAL`; the expensive activity/sample
joins belong in incremental dbt models, not in web/API requests. Complex
offline ClickHouse models can set dbt `query_settings` locally and use
`max_threads=1` so offline builds do not compete with request traffic.
`hiking_activity` materializes the per-activity hiking/walking/trail-running
fields used by the hiking training page so its grade-adjusted pace, elevation,
and route-comparison procedures do not repeatedly scan the broad activity
summary view at request time.
`cycling_activity` materializes the per-ride fields used by cycling activity
cards, variability, aerobic-efficiency, and ascent charts. `daily_cycling`
groups the activity-level inputs needed by the cycling performance contract so
fitness, fatigue, form, threshold-power trend, and power summaries do not fan
out across request-time sensor queries. Both models use dbt incremental
materializations and explicit row lifecycle handling; see dbt's official
[incremental model documentation](https://docs.getdbt.com/docs/build/incremental-models).
For loading-performance work, follow
[`docs/performance/loading-performance-runbook.md`](../docs/performance/loading-performance-runbook.md)
before adding or changing analytics models. A new route-facing model is allowed
only after fresh Axiom or recorded incident evidence names a request-time
ClickHouse bottleneck, and the model should materialize the domain/grain needed
by that route instead of becoming a generic `_summary`, `_aggregate`, or
`_read_model` table.
`daily_recovery`, `daily_strain`, and `daily_sleep` are the named dashboard
serving models. They build on compact ingredient models such as
`daily_recovery_inputs` and `daily_activity_load` so dashboard, recovery, stress,
and sleep routes do not recompute broad windows at request
time. `provider_stats` materializes provider record counts for the sync
provider inventory route so the API does not compute all-provider counts on
request.
`daily_recovery_inputs` and `daily_activity_load` are compact serving models over daily
metrics, sleep, activity summaries, and bounded activity samples for dashboard,
recovery, stress, and sleep routes. Healthspan scoring and its derived models
are retired; [migration 0112](../src/db/clickhouse-migrations/0112_remove_healthspan.ts)
drops their stored tables while preserving source measurements.

## Cycling power-duration semantics and refresh

`activity_power_curve` computes rolling power against elapsed time, not sample
count. Samples are treated as a left-continuous step function. For samples
`(t_i, P_i)`, segment energy is `P_i * (t_(i+1) - t_i)` and a candidate of
duration `d` is `(E(t + d) - E(t)) / d`. Energy at a fractional endpoint uses
the containing segment, so irregular samples are time-weighted correctly and
do not require a sample exactly at `t + d`. Native zero watts contributes zero
energy; it is never converted to missing. ClickHouse documents the array and
cumulative-array functions used by the model in its
[array-functions reference](https://clickhouse.com/docs/sql-reference/functions/array-functions).

For each activity, the median positive sample interval defines the source
resolution. Durations shorter than that resolution are unavailable. A gap
larger than `max(5 seconds, 2 * median interval)` marks a discontinuity, and no
winning window may cross it. Active rows preserve the winning start offset,
observed sample count, coverage, median interval, largest gap, selected
providers/devices, and direct/estimated/unknown power evidence. Request-time
custom durations use the same semantics over bounded
`analytics.activity_sensor_sample` input.

Per-activity MCP workout metrics intentionally do not add another stored source of truth. The
server pages canonical rows from `cycling_activity`, resolves identity and timezone evidence from
`deduped_activities`, and reads only power, heart-rate, and cadence channels for those selected
activity IDs from `activity_sensor_sample FINAL`. It joins standard-duration evidence from
`activity_power_curve FINAL`, canonical normalized-power observations and dated manual FTP at request time. This
bounded fan-out keeps native samples out of the LLM payload while preserving missing-time and
measurement-kind evidence. The duplicate test fixture inserts the same ride through two source
members and verifies that canonical activity duration and work are calculated once.

Normalized power and stress arithmetic use the
[pure numerical package](../packages/cycling-power/README.md). The
[application projector](../src/analytics/README.md) persists normalized power
with source/version checks; the activity-power model follows projection.
Server consumers resolve the applicable user-entered FTP from existing dated
sport-settings snapshots, independently of chart grouping dates, then calculate
intensity factor and power stress. Reference-curve and 20-minute suggestions run
only after explicit invocation in settings and never apply themselves. See the
[manual FTP design](../docs/superpowers/specs/2026-11-15-manual-cycling-ftp-design.md)
and [coordinated cutover](../docs/cycling-power-cutover.md).

Heart-rate-derived TSS is retired. The daily endurance-load and dependent weekly
ramp-rate/monotony dbt models are removed; [migration 0109](../src/db/clickhouse-migrations/0109_remove_heart_rate_tss.ts)
drops their stored tables. Canonical normalized power and applicable manual FTP
supply power TSS. See the [TSS evidence review](../docs/tss-evidence-review-2026-11-02.md).

The paired [PostgreSQL migration 0176](../drizzle/0176_remove_heart_rate_tss_parameters.sql)
removes retired calibration fields from personalization settings and marks the
release for the existing maintenance deployment path. The
[deployment selector](../scripts/migration-deployment.ts) reads that marker before
rollout; [migration execution](../src/db/run-migrate.ts) applies PostgreSQL changes
before ClickHouse changes. Old web replicas must stop before migration 0109
drops their former query inputs, as described in the
[deployment procedure](../deploy/README.md#implementation-details).

Because `activity_power_curve` is append-incremental, a formula or
standard-duration change does not rewrite unchanged historical activities.
Before rebuilding, record the active row/activity count, oldest activity, and
duration inventory:

```sql
SELECT
    countIf(is_deleted = 0) AS active_curve_rows,
    uniqExactIf(activity_id, is_deleted = 0) AS active_activities,
    minIf(started_at, is_deleted = 0) AS oldest_activity,
    arraySort(groupUniqArrayIf(duration_seconds, is_deleted = 0)) AS durations
FROM analytics.activity_power_curve FINAL;
```

Then run a monitored, model-only full refresh from the production analytics
environment. Do not add this historical operation to deploys, scheduled
workers, request paths, or test setup:

```sh
pnpm tsx scripts/with-env.ts -- env \
  DBT_TARGET=prod \
  UV_PROJECT_ENVIRONMENT=../.venv-analytics \
  uv run --project analytics dbt build \
  --project-dir analytics \
  --profiles-dir analytics \
  --threads 1 \
  --full-refresh \
  --select activity_power_curve
```

Repeat the preflight query after success. Verify the retained activity range is
unchanged unless the maintenance record explains a source-data delta, and
verify the duration inventory includes `1, 5, 15, 30, 60, 120, 180, 300, 420,
600, 720, 1200, 1800, 2400, 3600, 5400, 7200` where source resolution and
activity length support them. dbt recommends a full refresh when incremental
model logic changes because existing rows retain the old transformation
([dbt incremental model guidance](https://docs.getdbt.com/docs/build/incremental-models#how-do-i-rebuild-an-incremental-model)).

`cycling_durability_effort` keeps each completed outdoor ride's best measured
power candidates at 10, 60, 300, and 1200 seconds. It uses the recorded outdoor,
road, mountain, gravel, and cyclocross modalities. It stores elapsed offsets,
average watts, work in joules before each effort, and power-source evidence.
Each build takes at most 32 dirty rides before reading their power samples.
The duration-zero row records completed processing even when a ride has no
eligible efforts. Date access, body weight, and the selected work level are
applied when serving the comparison.

For historical processing, build the canonical activity, member, and sensor
models first. Use the dbt invocation above with
`--select cycling_durability_effort` and omit `--full-refresh` so each run
continues from the previous batch. The dbt variable
`cycling_durability_dirty_key_batch_size` can lower the batch size when
processing long recordings. A single first build processes only one batch.
Keep advancing incrementally so completed ride checkpoints are retained.

Production `DBT_SAFE_MODELS` currently selects `sensor_scalar_sample`,
`deduped_sensor`, `sensor_motion_sample`, `activity_source_records`, `activity_duplicate_matches`,
`activity_duplicate_groups`, `activity_member_sensor_counts`,
`deduped_activities`, `deduped_activity_members`,
`activity_effort_identity`, `activity_route_identity`,
`provider_metric_stream_daily`, `provider_change_watermark`, `sleep_heart_rate_window`,
`sleep_heart_rate_sample`, `resting_heart_rate_sleep_window`,
`daily_sleep`, `daily_recovery_inputs`, `daily_recovery`, `activity_sensor_sample`,
`activity_heart_rate_coverage`, `activity_location_sample`,
`activity_sensor_summary_rows`, `activity_location_summary_rows`,
`activity_stream_points`, `activity_heart_rate_zones`, `activity_summary_rows`,
`hiking_activity`, `body_measurement`, `activity_vo2max_estimate`,
`activity_aerobic_efficiency`, `activity_polarization_zones`,
`activity_power_curve`, `activity_pace_curve`, `activity_heart_rate_distribution`,
`cycling_activity`, `cycling_durability_effort`, `daily_cycling`, `provider_stats`,
`daily_activity_load`, and `daily_strain`. `activity_pace_curve` reads canonical `deduped_sensor FINAL`
speed samples within each canonical activity's inclusive temporal window, using
the exact effective end (`ended_at`, or start plus twelve hours). Eligible types
are cycling, running, swimming, walking and hiking; only positive live speeds
contribute, regardless of their nullable source activity link. The model preserves
the existing pace query's sample-count semantics: the rounded elapsed seconds
divided by positive sample count minus one gives an interval of at least one
second; each duration's rounded duration/interval gives a window of at least one
sample. Cumulative-sum differences divided by that window count produce the raw
best speed. It requires at least two positive samples and enough samples for the
window. ClickHouse documents Float64 ties-to-even rounding in its
[rounding reference](https://clickhouse.com/docs/sql-reference/functions/rounding-functions#round).

`activity_heart_rate_distribution` uses the same bounded dirty-key selection for
heart-rate samples. It resolves `deduped_sensor FINAL` before filtering live,
non-null values, preserving exact fractional Float64 values and UInt64 counts in
`Array(Tuple(heart_rate Float64, sample_count UInt64))`. Samples are eligible for
each endurance activity's inclusive window, including its twelve-hour fallback,
regardless of source activity links; zero and negative values remain eligible.
It applies no resting/max-heart-rate baseline or zone assignment. Each selected
user/activity emits one row with complete activity/sensor versions and structural
window/type state: live empty activities retain an empty array, while deleted or
ineligible activities emit tombstones. Training owns this model without changing
its fifteen-minute freshness target. The existing `activity_heart_rate_zones`
model is unchanged. See ClickHouse's
[Tuple type](https://clickhouse.com/docs/sql-reference/data-types/tuple) and
[ReplacingMergeTree current-state semantics](https://clickhouse.com/docs/engines/table-engines/mergetree-family/replacingmergetree).

`activity_heart_rate_coverage` supplies the Late workouts and sleep card with
the number of complete elapsed seconds at each recorded heart rate. It verifies
coverage separately for each identifiable recording and selects a complete
stream by the configured source priority. A reading supplies the heart rate for
its one-second interval within the workout. If no stream has complete and
consistent readings, the card can still show workout timing. See the
[Sleep API contract](../packages/server/README.md#late-workouts-and-sleep).
The [heart-rate refresh watermark](./models/read_models/deduped_sensor.sql)
tracks each UTC date a workout touches, including changes to readings outside
the chart's selected source.

The shared `activity_sensor_dirty_keys` macro selects at most 32 unique
user/activity keys on both first and incremental builds. Every selected key emits
all twelve durations (`5,15,30,60,120,300,600,1200,1800,3600,5400,7200` seconds),
including nullable unavailable speeds and deleted/ineligible tombstones. Rows
persist the canonical type, start/effective end, complete source activity/sensor
version pair and processing clock, so empty work completes and unchanged builds
append nothing. Replacement is keyed by user, activity and duration, following
[ReplacingMergeTree](https://clickhouse.com/docs/engines/table-engines/mergetree-family/replacingmergetree).
The training dataset owns this model and the `durationCurves` cache family;
sensor-only corrections participate in its existing fifteen-minute freshness
contract. Reused bounded keys, date windows, cumulative samples and durations use
model-local materialized CTEs with one thread, as described in the
[ClickHouse WITH reference](https://clickhouse.com/docs/sql-reference/statements/select/with#materialized-common-table-expressions).

`activity_sensor_processing_coverage` is being validated as a parameterized
read-only view ordered
after both compact writers. It reports every pending user/activity/source pair
per user and model, including prior-only disappearance keys and users with zero
pending keys. The shared selector reads actual prior state for this view without
the writer's 32-key limit. The pace writer and coverage use one canonical
twelve-duration inventory; missing or mixed lifecycle markers remain dirty and
can be rebuilt. Noncanonical durations expose `invalid_duration_keys` as a hard
preparation/integrity blocker requiring a canonical rebuild; append repair does
not remove corrupt extra rows. Internal captured dbt batches restrict at most 32 exact
user/activity/version pairs before ordering and LIMIT; routine invocations keep
the same bounded selection. Variables use dbt's existing
[project-variable interface](https://docs.getdbt.com/docs/build/project-variables).

The view retains the existing required null-join/materialized-CTE semantics.
It stores a query, not duplicate computed state, under dbt
[view materialization](https://docs.getdbt.com/reference/resource-configs/materialized)
and ClickHouse [CREATE VIEW](https://clickhouse.com/docs/reference/statements/create/view).
The approved interface requires a UUID user set at every source entry before
aggregation/materialization. Callers obtain that set from explicit processing/
cache targets and registered changed-path keys, retaining enumeration and
snapshot evidence; they do not scan source history to discover users. Empty
targets perform no coverage work, never an all-user scan. Subsequent and
non-targeted changes remain pending. ClickHouse documents the required
parameter invocation and lack of ordinary schema metadata in
[parameterized views](https://clickhouse.com/docs/reference/statements/create/view#parameterized-view).
Each typed coverage read, parameterized DESCRIBE and natural EXPLAIN also requires
`clickhouse_settings: { max_threads: 1, join_use_nulls: 1, enable_materialized_cte: 1 }`
at its query boundary, matching the view's existing values through the
[ClickHouse client query settings](https://clickhouse.com/docs/integrations/javascript#query-method).
Stored view settings alone did not govern outer execution in the pinned engine's
initial empty-model fixture; actual default-caller failures and required-context
measurements are preserved in the [incident baseline](../docs/production-incident-baseline.md).
The supported natural invocation uses both the UUID parameter and this fixed
coverage-only context. Generic clients retain their defaults; this is not a
universal dashboard thread profile. CTE reuse remains unproved, and
[workload-specific parallelism/memory measurements](https://clickhouse.com/resources/engineering/high-concurrency-sizing-user-analytics)
remain necessary. B must supply this context through its actual typed consumer;
A activates no production coverage consumer.
Pinned canonical dbt create/replace, discovery, parameterized DESCRIBE, schema/
contract inspection, docs, artifacts, tests and SQLFluff compatibility remain
validation gates. No custom materializer or bypass is approved. User row scope
and total memory capacity must pass separately on the actual engine; the prior
ordinary-view scope failure and approximately 550 MB query memory are recorded
in the [incident baseline](../docs/production-incident-baseline.md).

The additional approved preparation support is the dbt-owned parameterized
`activity_sensor_key_verification` metadata view, sharing canonical state with
the dirty selector. Required user UUIDs and at most 32 distinct user/activity
pairs enter current/prior branches before aggregation and restrict derived
window/day work. Each request returns strict evidence for both models, with
explicit presence, lossless version clocks and precise lifecycle timestamps.
Empty input means no work. Its existing 1/1/1 execution context is required at
both view and typed caller boundaries. [Native parameterized views](https://clickhouse.com/docs/reference/statements/create/view#parameterized-view)
store queries rather than data; [typed parameters](https://clickhouse.com/docs/reference/syntax#defining-and-using-query-parameters)
do not certify pinned-engine compatibility or physical pruning. Canonical
create/replace, strict subquery DESCRIBE and natural resource gates remain
required. The initial finite sweep reuses both model rows per identity; total
requests, elapsed work and retained capture memory need separate evidence from
the per-request bound. This support is not yet populated or activated in production.

The approved rollout remains two releases. Preparation A adds this support and
repairs canonical versioned cache replay while preserving old request readers
and worker/processing coverage behavior. Reader B adds compact serving,
finite same-cycle captured work and per-path cache generation checks only after
A population is verified. A successful bounded write is insufficient evidence
of complete coverage. Stable backlog and source arrival during draining/warming
must meet both the original reader/cache freshness baseline and the existing
fifteen-minute contract before B cutover; a finite snapshot is an as-of check,
not a guarantee under arbitrary source churn. See the
[approved implementation plan](../docs/superpowers/plans/2026-10-02-subsecond-page-loading.md#task-6-serve-compact-pacehr-results-and-prove-freshness)
and [deployment runbook](../docs/clickhouse-read-model-deploy-runbook.md).
Historical priority corrections still require the explicit bounded canonical
sensor replay below; formula changes require an approved historical rebuild
because [incremental models retain prior output](https://docs.getdbt.com/docs/build/incremental-models#how-do-i-rebuild-an-incremental-model).

Scalar activity sample models use dbt's `microbatch`
incremental strategy with daily batches and a one-batch lookback, so routine
cycles process the previous and current freshness days instead of repeatedly
replaying older historical refreshes. `deduped_sensor` still refreshes
`refresh_version` and source freshness on those lookback replays, but it keeps a
dedicated per-row `heart_rate_changed_at` stamp for heart-rate payload and
deletion changes only. Non-heart-rate rows keep the epoch default.
[Migration 0119](../src/db/clickhouse-migrations/0119_heart_rate_changed_at.ts)
appends that column and rewires
`analytics.heart_rate_day_change_ingest` with
[`ALTER TABLE ... MODIFY QUERY`](https://clickhouse.com/docs/sql-reference/statements/alter/view)
so day markers aggregate `max(heart_rate_changed_at)` and skip epoch-only
groups. Sleep heart-rate invalidation therefore follows logical heart-rate
changes. Activity
stream staging uses the `metric_stream_freshness` source alias and batches by
`_peerdb_synced_at`; downstream activity sample membership models
(`activity_sensor_sample`) use upstream source freshness as their microbatch
event time so late provider stream syncs and late activity dedupe changes can
reattach older workout samples outside the normal recorded-time lookback.
Newly ingested historical measurements carry current ingestion freshness and
therefore enter a current batch; corrections that retain older freshness require
the explicit bounded backfill procedure below. dbt defines `lookback` as the
number of prior microbatches to reprocess and provides explicit event-time bounds
for historical repair:
<https://docs.getdbt.com/docs/build/incremental-microbatch#backfills>.
Location reconciliation deliberately is not event-time microbatched: its
provider counts must see complete current tracks for affected groups, and its
target reconciliation is limited to those groups. Dirty discovery aggregates
source freshness at group cardinality before the bounded group selection, and
point-level latest-version reconstruction runs only for the selected batch.
Selected groups that resolve to no live points write a deleted checkpoint row
so their persisted watermark advances without exposing a synthetic live
sample; see the
[`activity_location_sample` model](./models/read_models/activity_location_sample.sql).
`deduped_activities` and `deduped_activity_members`
materialize canonical activity identity once, but incremental runs only rebuild
activity groups affected by scoped member or group IDs; provider/device priority
changes can change representative selection globally while persisted group IDs
remain stable. The final resting heart rate, activity
aggregate, and activity summary models use dirty keys from those intermediates
and `max_threads=1` to keep the offline aggregate work out of web/API requests.
`activity_vo2max_estimate` also uses dirty activity/user keys and
`max_threads=1`; it materializes reusable per-activity VO2 max estimates, not
final API responses. `daily_recovery`, `daily_strain`,
and `daily_sleep` are the final route-facing dashboard models; the
lower-level recovery and activity-load models remain internal
ingredients. `provider_stats` remains the route-facing provider inventory model
so request paths do not recompute provider counts from raw source tables.

## Microbatch start bounds and historical backfills

The production analytics runner and `pnpm analytics:build` resolve one lower
bound for scalar sensor models and one for location models from the earliest
relevant `ingest.metric_stream.ingested_at` value. When a source group is
empty, its bound is the current UTC day, so a fresh database schedules only the
current daily batch. Direct dbt invocations have the same current-day fallback
in the four model configs. dbt documents `begin` as the initial/full-refresh
starting point and notes that it does not discover the earliest event timestamp
from the data automatically:
<https://docs.getdbt.com/reference/resource-configs/begin>.

Historical replay must be an explicit, bounded operator action. Supply both
`--event-time-start` and `--event-time-end`, select only the required
microbatch models, and monitor ClickHouse capacity while the run is active.
Routine scalar sensor cycles intentionally cover only the previous and current
freshness days; do not expand their configured lookback to perform a repair.
For stable activity-group repair, use the ordered procedure below: its bounded
microbatch command intentionally runs only after stable identity and membership
have been rebuilt.

For a microbatch replay, choose the smallest interval that contains the data
being repaired and advance long backfills in separately observed windows. This
bounded replay guidance does not define the retention boundary for the full
`activity_summary_rows` rebuild below. dbt's microbatch documentation defines
these flags as the supported historical backfill controls and recommends
providing both bounds:
<https://docs.getdbt.com/docs/build/incremental-microbatch#backfills>.

When activity grouping or an `activity_sensor_summary_rows`,
`activity_location_summary_rows`, `activity_summary_rows`, or
`activity_vo2max_estimate` field changes, existing append-incremental rows are
not rewritten by the model change alone. Use this order and stop when an
earlier verification fails:

1. From a one-shot container built from the target release, with that
   environment's `DATABASE_URL` and `CLICKHOUSE_URL` injected, run the standard
   migration entrypoint:

   ```sh
   ./entrypoint.sh migrate
   ```

   It applies pending migrations in registry order. Verify migrations
   `0079_stable_activity_group_id`, `0080_sensor_source_activity_id`, and
   `0081_stable_activity_read_views` are present in
   `analytics.schema_migrations` before continuing. See the standard
   [`entrypoint.sh`](../entrypoint.sh) and ordered
   [migration registry](../src/db/clickhouse-migrations/registry.ts).

   ```sql
   SELECT id
   FROM analytics.schema_migrations
   WHERE id IN (
       '0079_stable_activity_group_id',
       '0080_sensor_source_activity_id',
       '0081_stable_activity_read_views'
   )
   ORDER BY id;
   ```

   The query must return exactly those three rows.
2. Run `pnpm check:clickhouse-cdc`, then query
   `postgres_fitness.activity FINAL` for the repaired member IDs. Compare every
   mirrored `id` and `group_id` with the PostgreSQL `fitness.v_activity` result
   already verified by the repair runbook. Do not start dbt until all expected
   members are present under the expected persisted group ID.

   ```sql
   SELECT id, group_id, _peerdb_synced_at
   FROM postgres_fitness.activity FINAL
   WHERE user_id = toUUID('<user-uuid>')
     AND id IN (
         toUUID('<member-uuid-1>'),
         toUUID('<member-uuid-2>')
     )
     AND _peerdb_is_deleted = 0
   ORDER BY id;
   ```

3. Rebuild stable identity and membership before any sensor-to-activity
   association. This selection includes the source and duplicate-evidence
   inputs needed by `deduped_activities`, the member sensor counts it reads
   for representative selection, followed by its member projection:

   ```sh
   pnpm tsx scripts/with-env.ts -- env \
     DBT_TARGET=dev \
     UV_PROJECT_ENVIRONMENT=../.venv-analytics \
     uv run --project analytics dbt build \
     --project-dir analytics \
     --profiles-dir analytics \
     --threads 1 \
     --full-refresh \
     --select "activity_source_records activity_duplicate_matches activity_duplicate_groups activity_member_sensor_counts deduped_activities deduped_activity_members"
   ```

4. Run the bounded sensor microbatch for the affected historical interval:

   ```sh
   pnpm tsx scripts/with-env.ts -- env \
     DBT_TARGET=dev \
     UV_PROJECT_ENVIRONMENT=../.venv-analytics \
     uv run --project analytics dbt run \
     --project-dir analytics \
     --profiles-dir analytics \
     --threads 1 \
     --event-time-start "2025-01-01" \
     --event-time-end "2025-02-01" \
     --select "sensor_scalar_sample deduped_sensor activity_sensor_sample"
   ```

   Replace both dates with the smallest interval containing the affected
   samples. The dependency order is `sensor_scalar_sample`, `deduped_sensor`,
   then `activity_sensor_sample`. The replay is required for historical
   membership changes and for provenance written before migration 0077; a
   normal incremental run processes only recent batches.

5. Before the downstream full refresh, calculate `required_lookback_days`
   below. The value must cover every retained activity that should remain in
   the rebuilt identity, payload, and summary tables. dbt recommends rebuilding an
   incremental model when its logic changes because historical transformations
   remain in the target table, using `--full-refresh` for the rebuild:
<https://docs.getdbt.com/docs/build/incremental-models#how-do-i-rebuild-an-incremental-model>.

Before starting, query the oldest active activity in ClickHouse and use the
larger of the returned age and the configured retention window as the minimum
lookback. The query includes a one-day safety margin; do not silently accept
the model default of 120 days:

```sql
SELECT
    count() AS active_activity_count,
    min(started_at) AS oldest_active_activity,
    dateDiff('day', toDate(min(started_at)), toDate(now('UTC'))) + 1
        AS required_lookback_days
FROM postgres_fitness.activity FINAL
WHERE _peerdb_is_deleted = 0
    AND provider_absent_at IS NULL
    AND deleted_at IS NULL;
```

Record the chosen lookback and the preflight row count/oldest date with the
maintenance change. The `3650` value below is an example only; replace it with
the verified retention-covering value when it is smaller or larger. Do not put
this full refresh in a deploy, scheduled worker, request path, or test:

The command below uses the local `dev` dbt target. For a production repair,
run the same arguments from the production analytics environment with its
`DBT_TARGET=prod` credentials; never point a local target at production by
accident.

```sh
pnpm tsx scripts/with-env.ts -- env \
  DBT_TARGET=dev \
  UV_PROJECT_ENVIRONMENT=../.venv-analytics \
  uv run --project analytics dbt build \
  --project-dir analytics \
  --profiles-dir analytics \
  --threads 1 \
  --full-refresh \
  --vars '{"initial_lookback_days": 3650}' \
  --select "activity_member_sensor_counts deduped_activities deduped_activity_members activity_location_sample activity_sensor_summary_rows activity_location_summary_rows activity_stream_points activity_summary_rows activity_vo2max_estimate"
```

The lookback is a full-refresh retention boundary, not just the scope of the
semantic change. A full refresh drops rows older than
`initial_lookback_days`, and later incremental runs will not re-add those
unchanged activities. The nine selected models must all report `PASS` with
no warnings or errors before the operator treats the rebuild as complete.
`activity_sensor_sample` is intentionally absent because it sets
`full_refresh=false`; the bounded microbatch in step 4 is its historical
rebuild path. `activity_member_sensor_counts` is selected before
`deduped_activities`, but it also sets `full_refresh=false`, so the flag
above does not drop it. Once its table exists, this run appends only members
whose window or ordered day/channel signature changed during the replay,
plus tombstones for removed members, and `deduped_activities` then reads
those corrected counts through its `ref()`. `activity_source_records` and
the duplicate projections are not rebuilt twice. `deduped_activities` and
`deduped_activity_members` are
intentionally refreshed again because representative sensor richness consumes
the newly replayed `deduped_sensor` provenance. dbt then orders those models
before their location, stream, summary, and VO2 max consumers through their
`ref()` dependencies.

The `cycling_activity` modality normalization requires the same explicit
operator action for existing append-incremental rows. Before the repair, record
the retained rows that still contain an empty modality:

```sql
SELECT
    count() AS active_cycling_rows,
    countIf(modality = '') AS empty_modality_rows,
    min(started_at) AS oldest_active_activity
FROM analytics.cycling_activity FINAL
WHERE is_deleted = 0;
```

Run the model-only full refresh from the production analytics environment after
reviewing that preflight count; do not put this command in deploys, the
scheduled worker, request paths, or tests:

```sh
pnpm tsx scripts/with-env.ts -- env \
  DBT_TARGET=prod \
  UV_PROJECT_ENVIRONMENT=../.venv-analytics \
  uv run --project analytics dbt build \
  --project-dir analytics \
  --profiles-dir analytics \
  --full-refresh \
  --select cycling_activity
```

After the build succeeds, repeat the query and verify `empty_modality_rows = 0`.
Verify that `active_cycling_rows` matches the preflight count, unless the
maintenance record documents and justifies an expected delta. Record both
checks, verify that `oldest_active_activity` matches its preflight value unless
the maintenance record documents and justifies the expected change, and record
all three checks with the model run result before treating the maintenance
change as successful. This
bounded, operator-invoked rebuild follows dbt's guidance for rewriting existing
incremental rows after a model semantic change:
<https://docs.getdbt.com/docs/build/incremental-models#how-do-i-rebuild-an-incremental-model>.

While the build is active, watch the analytics-worker/dbt output and the
currently running ClickHouse queries. `system.processes` exposes the active
query's elapsed time, rows/bytes read, and memory usage:
<https://clickhouse.com/docs/operations/system-tables/processes>.

```sql
SELECT
    query_id,
    elapsed,
    read_rows,
    read_bytes,
    memory_usage,
    query
FROM system.processes
WHERE query ILIKE '%activity_sensor_summary_rows%'
    OR query ILIKE '%activity_location_summary_rows%'
    OR query ILIKE '%activity_summary_rows%'
ORDER BY elapsed DESC;
```

After the build, inspect completed and failed statements in
`system.query_log`, then compare the post-build counts and oldest date with the
preflight evidence. `system.query_log` records finished and failed query
metadata:
<https://clickhouse.com/docs/operations/system-tables/query_log>.

```sql
SELECT
    count() AS active_summary_rows,
    min(started_at) AS oldest_summary_activity,
    countIf(elevation_loss_m IS NULL) AS unavailable_elevation_loss_rows,
    countIf(elevation_loss_m = 0) AS measured_zero_elevation_loss_rows
FROM analytics.activity_summary_rows FINAL
WHERE is_deleted = 0;
```

If ClickHouse memory/CPU pressure, a failed model, or a stale worker health
signal appears, stop and capture the first fatal dbt/ClickHouse query before
rerunning the bounded procedure. Do not compensate with a larger timeout,
unbounded lookback, or silent retry. Once the three-model build and semantic
checks pass, continue with the normal cache-warm step below.

After both safe dbt build groups succeed, `scripts/warm-query-cache.ts` replays
every live query key registered in Redis with its original user, timezone,
procedure path, and input. Refresh mode bypasses the old value and overwrites it
only after a successful procedure call, so an individual refresh failure does
not destroy the last successful cached response. Redis key expiry remains the
source of truth for which registered queries are live; see Redis's official
[expiration documentation](https://redis.io/docs/latest/commands/expire/).

Append-incremental models backed by `ReplacingMergeTree(refresh_version)` must
handle row lifecycle explicitly. A model that can lose a previously emitted row
at its `ORDER BY` grain must emit a newer tombstone row with `is_deleted = 1`,
and serving queries must read `FINAL` plus `is_deleted = 0`. Downstream dbt models
that read another append table must first choose the latest row for the upstream
grain with `ORDER BY refresh_version DESC LIMIT 1 BY ...`, then filter
`is_deleted = 0`; filtering before selecting the latest row can preserve stale
active rows until ClickHouse background merges finish. This follows ClickHouse's
documented `ReplacingMergeTree` behavior, where replacement occurs during merges
and `FINAL` forces query-time replacement:
<https://clickhouse.com/docs/engines/table-engines/mergetree-family/replacingmergetree>.

## Scoped activity input

Scoped models accept the user UUID and one `activity_refresh_activity_ids_base64`
value. Generate that value with the [canonical encoder](../src/db/activity-refresh-scope.ts),
which validates and packs complete UUIDs in network byte order. For a small
reviewed scope, replace the placeholder UUID and run from the repository root:

```sh
pnpm tsx -e 'import { encodeActivityRefreshScope } from "./src/db/activity-refresh-scope.ts"; console.log(encodeActivityRefreshScope(["<activity-or-group-uuid>"]));'
```

Use the printed value in the `activity_refresh_activity_ids_base64` variable of
the small direct-dbt examples. The old UUID-list variable is no longer accepted.
The encoding uses the standard [Node Buffer API](https://nodejs.org/api/buffer.html);
models decode UUIDs with explicit big-endian
[UUIDNumToString](https://clickhouse.com/docs/reference/functions/regular-functions/uuid-functions#UUIDNumToString).
Each scoped model contains the packed payload once, retaining existing user
fencing and related HealthKit workout expansion.

The [operational repair runner](../src/db/activity-data-integrity-dbt.ts) transports
all scopes through a private native dbt project, preserving the 10,000-ID limit
without a large command-line argument. The inline examples above are for small
scopes; a maximum-size scope must use that private-project transport. See the
[repair procedure](../docs/activity-data-integrity-repair-runbook.md#cadence-completeness-during-rebuild),
[dbt project variables](https://docs.getdbt.com/docs/build/project-variables) and
[Linux argument limits](https://man7.org/linux/man-pages/man2/execve.2.html).

## Activity recording origin

Dofek treats Kaya sync (`kaya`) and file-import (`kaya-export`) sessions as
initiating activity sources in the [origin selector](macros/activity_origin.sql).
A single Kaya session can establish the primary identity alongside non-initiating
wearables such as WHOOP and their copies. Multiple initiating records, including
Apple Watch recordings, remain unresolved under the existing policy; this does not invent transfer edges or
change sensor selection. The [shared real-engine fixtures](../src/test-fixtures/activity-origin.json)
cover the policy in PostgreSQL and ClickHouse.

The [origin selector](macros/activity_origin.sql) resolves the closest available
record using supported source-app and recording-device evidence within an existing
activity group. It never consults field priorities or sensor counts. Primary member
and provider IDs are nullable when origin is unresolved; candidate IDs and evidence
remain available. A singleton is primary without claiming that it is the original.

The [selector](macros/activity_origin.sql) treats native Peloton bikes with
normalized `platform=home_bike` and `deviceType=bike` or `home_bike_plus` as
initiating recordings. Strava's normalized `Peloton Bike` source/device label
adds a Peloton-to-Strava evidence edge; independent WHOOP-to-Apple Health
evidence remains separate. Incomplete or contradictory metadata and competing
initiating recordings remain unresolved, as exercised by the
[shared real-engine fixtures](../src/test-fixtures/activity-origin.json).

The [activity model](models/read_models/deduped_activities.sql) retains its
sensor-bearing representative as `representative_activity_id`. The recording
origin supplies the title. The published group type and modality come from
the Postgres classification source.
The [legacy view projection](../src/db/clickhouse-activity-origin.ts) retains its
existing field derivation and joins the same materialized origin result. Historical
migration builders retain their inputs so fresh databases migrate in order.

BoardSesh can establish the primary activity identity when an Apple Health
workout from `com.boardsesh.app` carries a `BoardseshSessionId` matching a
BoardSesh tick in the same activity group. The
[origin selector](macros/activity_origin.sql) treats ticks with that session ID
as one candidate. An exact match establishes the BoardSesh to Apple Health
transfer and preserves any independently evidenced WHOOP to Peloton transfer.
Migration [0199](../drizzle/0199_boardsesh_activity_origin.sql) installs only the
resolver and view. Normal BoardSesh sync writes the recorded session reference,
and older rows can be filled by the operator
[BoardSesh session reference backfill](../docs/clickhouse-read-model-deploy-runbook.md#boardsesh-session-reference-backfill)
before the scoped activity refresh resolves them.
