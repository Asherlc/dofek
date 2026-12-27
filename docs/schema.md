# Database Schema

Canonical source-of-truth tables live in the `fitness` Postgres schema. The source of
truth is the domain modules under `src/db/schema/` (Drizzle generates migrations from
them through `src/db/drizzle-schema.ts`). Rebuildable read models live outside
`fitness`, currently in the `analytics` schema.

Tracking storage is retired by [migration 0139](../drizzle/0139_remove_tracking.sql):
journal entries and questions, daily subjective check-ins and symptoms,
injury events, and body-region references are dropped with their data. PostgreSQL
[`DROP TABLE`](https://www.postgresql.org/docs/current/sql-droptable.html) removes
the tables and their indexes and constraints. The provider-statistics projection is
rebuilt first; [ClickHouse migration 0100](../src/db/clickhouse-migrations/0100_remove_tracking.ts)
removes the journal mirror and derived statistics. Use the existing
[deployment sequence](../deploy/README.md#deployment) to reconcile PeerDB mappings
before migrations. [Migration 0140](../drizzle/0140_remove_tracking_mcp_scope.sql)
removes the retired injury-write permission while preserving other token and grant
permissions.

Personal experiments and life events were retired by [migration 0137](../drizzle/0137_remove_personal_experiments.sql)
and [migration 0138](../drizzle/0138_remove_life_events.sql), respectively.

## Data Model Philosophy: Raw Data Only

We only store raw, non-derivable data. If a value can be computed from other stored data, it should not have its own column. This keeps the schema honest and avoids stale or inconsistent derived values.

### What counts as "raw"

A column is raw if the data originates from a sensor or external system and **cannot** be recomputed from other columns we store.

### Columns we intentionally do NOT store

| Removed column | Why it's derivable |
|---|---|
| `metric_stream.distance` | Retired with the Postgres metric-stream table. **Outdoor** distance is computable from GPS lat/lng via haversine. **Indoor** distance is synthetic from virtual speed models, not a direct measurement. |
| `metric_stream.calories` | Retired with the Postgres metric-stream table. Device calories are computed from HR, power, body weight, and proprietary algorithms, not direct sensor readings. |
| `activity_interval.avg_heart_rate` | Computable from sensor_sample where channel='heart_rate' within the interval's time range. |
| `activity_interval.max_heart_rate` | Same — `MAX(scalar)` over the interval window. |
| `activity_interval.avg_power` | Same — `AVG(scalar)` where channel='power' over the interval window. |
| `activity_interval.max_power` | Same — `MAX(scalar)` where channel='power' over the interval window. |
| `activity_interval.avg_speed` | Same — `AVG(scalar)` where channel='speed' over the interval window. |
| `activity_interval.max_speed` | Same — `MAX(scalar)` where channel='speed' over the interval window. |
| `activity_interval.avg_cadence` | Same — `AVG(scalar)` where channel='cadence' over the interval window. |
| `activity_interval.distance_meters` | Same — computed from GPS within the interval. |
| `activity_interval.elevation_gain` | Same — computed from altitude deltas within the interval. |
| `daily_metrics.mindful_minutes` | Never populated by any provider. Dead column removed in migration 0042. |
| `daily_metrics.environmental_audio_exposure` | Apple Health stores raw audio exposure readings in sensor_sample (channel='audio_exposure') — daily averages can be derived from there. No provider ever populated this column. Removed in migration 0042. |
| `daily_metrics.headphone_audio_exposure` | Same as environmental — raw readings in sensor_sample, never aggregated to daily. Removed in migration 0042. |
| `daily_metrics.resting_hr` | Derived from low-percentile sleep-window heart-rate samples. Removed in migration 0007. |
| `daily_metrics.vo2max` | Derived from qualifying activity-level estimates using transparent public equations. Removed in migration 0007. |
| `daily_metrics.cycling_distance_km` | Derivable from activity distance/routes/sensor streams instead of stored as a duplicate daily total. Removed in migration 0046. |
| `daily_metrics.stress_high_minutes`, `daily_metrics.recovery_high_minutes`, `daily_metrics.resilience_level` | Provider-derived stress and resilience classifications. Removed in migration 0074. |
| `sleep_session.sleep_need_*` | Provider-derived sleep-need components. Removed in migration 0074. |
| `daily_metrics.active_energy_kcal` | Provider/device estimate rather than an observation. Application ingestion and reads are retired; the nullable physical column remains temporarily for deployment compatibility. |
| `daily_metrics.basal_energy_kcal` | Formula-based provider/device estimate rather than an observation. Application ingestion and reads are retired; the nullable physical column remains temporarily for deployment compatibility. |
| `dexa_scan.resting_metabolic_rate_kcal` | Formula-based provider estimate rather than an observation. Application ingestion and reads are retired; the nullable physical column remains temporarily for deployment compatibility. |
| `dexa_scan.resting_metabolic_rate_raw` | Dedicated storage for formula estimates rather than opaque provider provenance. Application ingestion and reads are retired; the nullable physical column remains temporarily for deployment compatibility. |

The ClickHouse `analytics.activity_summary` read model computes these values from mirrored raw sensor data, including total distance (haversine over GPS points) and elevation gain/loss (altitude deltas).

### Columns we DO store and why they're not derivable

#### `daily_metrics`

| Column | Why it's raw |
|---|---|
| `hrv` | RMSSD/SDNN computed from R-R intervals during sleep. We don't store beat-to-beat R-R data. |
| `spo2_avg` | Pulse oximeter reading. Raw infrared/red light sensor data is not stored. |
| `respiratory_rate_avg` | Derived from accelerometer + PPG during sleep. Raw sensor streams unavailable. |
| `steps` | Accelerometer-counted throughout the day. We don't store raw accelerometer data. |
| `distance_km` | All-day walking/running distance from step count + stride length. Includes non-activity movement we don't track. |
| `flights_climbed` | Barometric altimeter counts. Raw pressure data not stored. |
| `exercise_minutes` | Device-determined from sustained HR elevation. Proprietary threshold logic. |
| `walking_speed`, `walking_step_length`, etc. | Apple Health walking analysis from phone accelerometer + gyroscope during daily walking. Raw IMU data not stored. |
| `skin_temp_c` | Skin temperature sensor (WHOOP, Oura ring). Raw thermistor data unavailable. |

### Derived cardio metrics

Resting heart rate and VO2 Max are derived server-side. Resting heart rate comes from low-percentile sleep-window heart-rate samples. VO2 Max is averaged from qualifying activity-level estimates based on transparent public equations. Provider VO2 Max values are ignored for canonical scoring.

#### `sensor_sample` — unified time-series table

The `sensor_sample` table uses a "medium layout" — one row per (timestamp, channel) with a `scalar` column for single values and a `vector` (real[]) column for multi-axis data.

| Channel type | Example channels | Column used |
|---|---|---|
| Scalar | `heart_rate`, `power`, `cadence`, `speed`, `lat`, `lng`, `altitude`, `spo2`, etc. | `scalar` (real) |
| Vector | `imu` [x,y,z,gx,gy,gz], `accel` [x,y,z], `orientation` [w,x,y,z] | `vector` (real[]) |

**Why this layout?** Different sensors sample at different rates (GPS at 1Hz, IMU at 50Hz, HR from BLE at variable rates). The medium layout handles any sample rate without schema changes. New sensor types just add a new channel name — no migrations needed.

**Dedup strategy:** `analytics.deduped_sensor` is activity-agnostic. For each
`(user_id, channel, recorded_at)` key, the best scalar sample wins according to
the mirrored `fitness.sensor_provider_priority` and
`fitness.sensor_device_priority` tables, with deterministic tie-breakers.
Activity readers apply activity time windows when they query the table.

**Source type:** The `source_type` column ('ble', 'file', 'api') is informational — for debugging and auditing. It is NOT used for dedup priority.

See `src/db/sensor-channels.ts` for the full list of channel constants.

## Tables

### Human record ledger foundation

`human_record_identity` stores stable user-owned source identities;
`human_record_change` stores commands; `human_record_target` stores their
append-only predecessor chains. Food identities use the `nutrition.food`
domain, the source provider ID as their namespace, and either
`external:<external_id>` or `row:<food_entry.id>` as their source key. External
identities survive provider row replacement and are modifiable. Row identities
are readable but deliberately unmodifiable because they have no stable
provider key. The command check requires
`undo_change_id` exactly when `kind = 'undo'`; its foreign key also requires the
referenced command to belong to the same user. The target change lookup index
supports foreign-key checks during account erasure. See the
[schema](../src/db/schema/record-modifications.ts),
[migration](../drizzle/0110_human_record_ledger.sql), and PostgreSQL's
[constraint documentation](https://www.postgresql.org/docs/current/ddl-constraints.html).

The head, field, and visibility views are read-only projections, not additional
stored state. `human_food_nutrient_decision` stores append-only, normalized
per-target nutrient decisions. Its `set` operation accepts a non-negative amount
or explicit `NULL`; `clear` must have a null amount and resumes following the
raw source nutrient. `v_human_food_nutrient_decision` walks the current target
chain and selects the nearest decision for each nutrient. See the [record
projection definitions](../drizzle/0111_human_record_projections.sql) and
[food nutrient decision migration](../drizzle/0112_human_food_nutrient_decisions.sql).

### Reference

| Table | Purpose |
|-------|---------|
| `fitness.provider` | Global data-source catalog (wahoo, strava, etc.); `user_id` is a deprecated rollback-only field and is not authoritative. |
| `fitness.provider_connection` | Per-user provider connections, keyed by `(user_id, provider_id)`; this is the authoritative configured/connected relationship. |
| `fitness.exercise` | Canonical exercise library (provider-agnostic) |
| `fitness.exercise_alias` | Maps provider-specific exercise names to canonical exercises |

OAuth tokens and user-scoped webhook subscriptions reference the same
`(user_id, provider_id)` connection, so deleting one user's connection cascades
only that user's credentials. The deploy migration creates the catalog and
connection structures additively; after the new application version converges,
the resumable `backfill:provider-connections` command derives connections from
the legacy owner, OAuth tokens, and every raw child table, validates the
composite foreign keys, and removes the obsolete application-wide webhook
uniqueness index. PostgreSQL documents this `NOT VALID` then `VALIDATE
CONSTRAINT` cutover pattern for adding foreign keys without holding the
validation scan's stronger lock during the initial constraint addition:
<https://www.postgresql.org/docs/current/sql-altertable.html>.

### Activities

| Table | Purpose |
|-------|---------|
| `fitness.activity` | Any timed activity (type, times, raw JSONB summary from provider) |
| `fitness.activity_interval` | Laps/intervals with time ranges (metrics computed at query time from sensor_sample) |
| `fitness.sensor_sample` | Time-series sensor data (TimescaleDB hypertable) — all channels at any frequency |
| `fitness.finger_loading_entry` | Finger-loading protocols with raw edge, grip, load, bodyweight, laterality, set, hold, rest, RPE, and note values; existing rows remain read-only in the application |
| `fitness.area` | Current user/provider-owned location hierarchy and native coordinates |
| `fitness.climb` / `fitness.pitch` | Shared physical climbing definitions and identified pitches |
| `fitness.climb_grade` / `fitness.pitch_grade` | Ordered published grade components owned by their definitions |
| `fitness.climbing_log_entry` | Source occurrence, independent source date, notes, provenance, experience context and optional Activity |
| `fitness.climbing_log_entry_grade` | Ordered separately reported grade components |
| `fitness.climbing_attempt` | Scoped occurrences with original source result labels and independent nullable execution facts |

Climb references Area; Pitch references Climb. Historical logs display current
shared definitions. Verified source identities are user/provider scoped;
unverified names do not merge objects. Coordinates are native PostgreSQL
points with longitude as x and latitude as y. See the
[climbing schema](../src/db/schema/climbing.ts), [model guide](climbing-context.md)
and [PostgreSQL geometric types](https://www.postgresql.org/docs/current/datatype-geometric.html).

Attempts record whole-Climb or pitch scope, nullable raw source result labels, and independent
rope method, solo, protection, aid, fall/hang, dab, beta and history facts.
Pitch attempts may identify a Pitch and an established parent whole-Climb
attempt. `fitness.v_climbing_attempt` computes completion through the
[canonical result function](../drizzle/0148_compute_climbing_attempt_outcome.sql),
and `fitness.v_climbing_log_entry` derives current paths, owned grades,
scoped counts and compatible free-rock labels without storing duplicate
summaries. See the [writer](../src/db/climbing-log-sync.ts) and PostgreSQL's
[view semantics](https://www.postgresql.org/docs/current/sql-createview.html).

`climbed_on` remains independent of attachment. Same-day suggestions include
active unattached logs for eligible climbing or hiking Activities. Attachment
preserves the source date; deleting an Activity unlinks its logs. Undated logs
remain accessible through provider records. See the
[association rules](../packages/server/src/repositories/climbing-log-entry-associator.ts).
Finger-loading effective load is derived as bodyweight plus signed external
load; see the [finger-loading schema](../src/db/schema/activity.ts).

### Daily Metrics

| Table | Purpose |
|-------|---------|
| `fitness.daily_metrics` | Device-reported daily health data — HRV, steps, SpO2, walking biomechanics |

### Continuous Aggregates

Use Timescale continuous aggregates for straightforward time-bucket rollups where the query is grouped by time and stable dimensions. Keep deduplication-heavy analytics in ClickHouse read models so deploys do not rebuild hot Postgres projections.

| View | Purpose |
|------|---------|
| `fitness.cagg_sensor_daily` | Daily stats per (user, channel) from sensor_sample |
| `fitness.cagg_sensor_weekly` | Weekly rollup from daily cagg |

### Derived Read Models

ClickHouse `analytics.*` contains rebuildable derived tables. These tables are
not source of truth and may be dropped or rebuilt from Postgres `fitness.*` raw
tables through ClickHouse replication.

| Table | Purpose |
|-------|---------|
| `analytics.deduped_sensor` | Activity-agnostic best scalar sensor sample per user, channel, and timestamp for stream and zone reads. |
| `analytics.activity_summary` | Pre-computed per-activity aggregates (avg/max HR, power, GPS distance, elevation) from deduped sensor samples. |
| `analytics.activity_trend_daily` | Daily activity trend rollup from deduped sensor samples; weekly trend endpoints roll this up at query time. |
| `analytics.activity_training_summary` | Per-activity training summary and histograms used by app analytics. |
| `analytics.activity_rollup_dirty` | Work queue for activity projection refresh. |

### Other Tables

| Table | Purpose |
|-------|---------|
| `fitness.strength_workout` | Workout sessions |
| `fitness.mcp_oidc_adapter` | Canonical OAuth artifacts, including opaque access tokens, refresh tokens, authorization codes, and grants; nullable account ownership supports erasure and grant activity tracking ([adapter](../packages/server/src/mcp/oidc/adapter.ts)) |
| `fitness.mcp_access_token` | Manually created personal MCP tokens, stored as hashes with scopes, expiry, and revocation state ([schema](../src/db/schema/account.ts)) |
| `fitness.strength_set` | Individual sets (exercise, weight, reps, RPE) |
| `fitness.sleep_session` | Sleep sessions with nullable provider-reported measurements and an explicit `staging_available` quality flag; see the [historical repair runbook](sleep-quality-backfill-runbook.md) |
| `fitness.food_entry` | Raw food items and nutrition samples, including their ingestion grain |
| `fitness.food_entry_nutrient` | Row-based food-entry nutrient amounts |
| `fitness.human_food_nutrient_decision` | Append-only normalized nutrient decisions attached to human record targets |
| `fitness.v_human_food_nutrient_decision` | Nearest effective decision per food identity and nutrient |
| `fitness.v_food_entry_effective` | Raw food scalar fields overlaid with current human field and visibility decisions |
| `fitness.v_food_entry_effective_nutrient` | Raw normalized nutrient rows overlaid with current human nutrient decisions and provenance |
| `fitness.v_nutrition_provider_daily` | Raw per-provider daily nutrient totals for provenance and provider inspection |
| `fitness.v_nutrition_daily_resolution` | Per-user/date canonical contribution decision and selected/excluded source provenance |
| `fitness.v_nutrition_canonical_nutrient` | Nutrient rows from the resolved contribution set |
| `fitness.v_nutrition_daily` | Canonical daily totals; overlapping ambiguous sources produce explicit unavailable rows |
| `fitness.v_nutrition_display_entry` | Itemized entries and meal aggregates shown once as editable food cards; daily aggregates and ambiguous samples remain totals-only provider data |
| `fitness.lab_result` | Clinical lab results (from Apple Health / FHIR) |
| `fitness.health_event` | Generic health events catch-all |

Supplement schedules, definitions, nutrients, and dose history are removed by
[migration 0141](../drizzle/0141_remove_supplements.sql). Food entries and food
nutrients remain canonical; nutrition views project only the resolved food
contribution set. The migration drops dependent views explicitly before their
tables, following [PostgreSQL view dependency rules](https://www.postgresql.org/docs/current/sql-dropview.html).

### Body measurements and trends

The [body measurement model](../analytics/models/read_models/body_measurement.sql)
attributes a combined reading to the source supplying the weight when one
exists. Each channel uses the highest-priority source reporting that channel,
breaking ties by measurement ID. The [daily model](../analytics/models/read_models/daily_body_measurement.sql)
preserves cleared body-fat values during incremental refreshes.

The [weight trend](../packages/server/src/repositories/body-analytics-repository.ts)
fits smoothed values on calendar days. Interpolation fills gaps but contributes
no observations to the evidence count. The weekly rate requires eight readings
in the last 14 days ending at the latest observation. The four-week rate
requires 29 reading days in the 35-day query. With neither rate available,
the direction is unknown.

### Daily Nutrition vs Food Entries

`fitness.food_entry` plus `fitness.food_entry_nutrient` is the raw source of truth
for nutrition. `food_entry.nutrition_grain` records whether a writer supplied
itemized foods, meal aggregates, or daily aggregates. Existing rows remain nullable and are
classified conservatively from their stored shape rather than rewritten.
Providers that have itemized foods store named food entries. Providers that
only have nutrient samples store unnamed food entries with timestamps/source
metadata and nutrient rows.

Meal aggregates retain one raw meal record and its nutrient totals, even when
the provider payload contains display-only item descriptions. Those items do
not create nutrient-bearing food rows. Nullable `food_entry.source_account_key`
identifies the upstream account for source resolution; nonblank account keys
take precedence over source names and never become display labels. See the
[canonical schema](../src/db/schema/nutrition.ts) and
[migration 0124](../drizzle/0124_meal_aggregate_nutrition_sources.sql).

**Apple Health** provides numerical `HKQuantitySample` records with units,
timestamps, and source revision metadata. Dofek's nutrition import has no
itemized food identity for those samples, so they become unnamed
`daily_aggregate` food entries with associated nutrient rows. See Apple's
[`HKQuantitySample`](https://developer.apple.com/documentation/healthkit/hkquantitysample),
[`HKSample`](https://developer.apple.com/documentation/healthkit/hksample), and
[`HKSourceRevision`](https://developer.apple.com/documentation/healthkit/hksourcerevision)
documentation.

During an [Apple Health XML replay](../src/providers/apple-health/import.ts),
the UTC date of the cutoff selects the first complete source calendar day to
replace for daily totals and food. Timestamped samples use the exact instant.
A single oxygen or wrist temperature record can therefore contribute to a
recomputed daily average even when its stream sample predates the cutoff.
Replay requires an export covering the complete replacement days.
The importer validates quantity timestamps needed for selection and storage
before replacing data. It groups daily totals by source across XML batches
so that stand minutes are rounded to hours only once per day.

The [XML conversion rules](../src/providers/apple-health/unit-conversion.ts)
apply before replacement and again when writing samples. They normalize
body mass, height, waist, body and wrist temperature, walking and wheelchair
distance, and dietary quantities before aggregation or rounding. Unsupported
declared units for those quantities stop the import before replacement.
Untagged values retain their existing input conventions. Food records keep
the source unit and value. [Body sample identities](../src/providers/apple-health/db-insertion.ts)
include the source name and timestamp so simultaneous readings from
different scales stay separate.

**Cronometer CSV** writes `itemized` foods into `food_entry` and
`food_entry_nutrient`. Daily totals are derived from those rows instead of
inserted separately.

**FatSecret** and manual food logging write `itemized`
entries through the normalized food path.

[Nutrition analytics](../packages/server/src/repositories/nutrition-analytics-repository.ts)
use the account's local day as the inclusive upper bound unless a historical
end date is supplied. A macro split requires all three macronutrients and a
positive total. Protein per kilogram requires recorded protein and a positive
weight within the account's accessible history through its current day.
A recorded zero remains zero. Each adaptive expenditure estimate
requires measured weights 28 days apart and at least 20 usable intake days
in the interval. Smoothing across gaps does not create new observations.

Serving code reads `fitness.v_nutrition_daily` and
`fitness.v_nutrition_canonical_nutrient`. Selection prefers itemized sources,
then meal-aggregate sources, then daily-aggregate sources. Multiple sources at
the selected tier or mixed ambiguous legacy rows return
`source_conflict` with null totals and selected/excluded provenance rather than
silently double-counting or choosing by row order. PostgreSQL views provide
these query-time projections without duplicating raw storage; see
[PostgreSQL `CREATE VIEW`](https://www.postgresql.org/docs/current/sql-createview.html).

Provider details, provider statistics, and exports continue to use raw
`food_entry` / `food_entry_nutrient` data. Itemized and meal-aggregate rows each
appear once in editable food cards and meal counts. Daily-aggregate and
ambiguous rows are excluded from those cards, but are not deleted; see
[the display-view migration](../drizzle/0124_meal_aggregate_nutrition_sources.sql).

Human edits are overlay decisions rather than changes to provider facts.
`fitness.v_food_entry_effective` applies the current scalar and deletion
decisions to the latest raw row resolved by stable identity.
`fitness.v_food_entry_effective_nutrient` takes the union of raw and decided
canonical nutrient IDs: a numeric `set` replaces the effective amount, `set
NULL` represents an explicit unknown value, and `clear` follows the current raw
amount. Both views retain the source entry and provider attribution. Effective
fields are defined in
[migration 0124](../drizzle/0124_meal_aggregate_nutrition_sources.sql) and
effective nutrients are defined in
[migration 0210](../drizzle/0210_nutrition_nutrient_identity.sql), using
PostgreSQL views so the overlay does not duplicate the raw source of truth
([PostgreSQL `CREATE VIEW`](https://www.postgresql.org/docs/current/sql-createview.html)).

Canonical nutrition applies effective visibility, dates, scalar classification,
and nutrients before choosing the contributing source set. A deletion therefore
removes the item from serving totals, a restore contributes it again, and a
corrected nutrient contributes exactly once under the existing overlap rules.
`fitness.v_nutrition_provider_daily` remains the raw per-provider projection for
provenance and inspection. The effective projections do not snapshot historical
provider facts; the append-only history records commands and decisions, while a
read resolves them against the current provider row.

## Deduplication

Provider-sourced tables use unique external-ID indexes as appropriate for each
source's identity scope. When supplied, `(user_id, provider_id, external_id)`
identifies a climbing source log for idempotent upserts. Climb identity is
separate from occurrence identity; repeated source occurrences remain separate.
Cross-provider overlap is resolved at query time while retaining attribution.
See the [source identity index](../src/db/schema/climbing.ts) and
[observation selection](../packages/server/src/repositories/climbing-repository.ts).

Every metric-stream ingestion path must publish Redpanda events with a stable `external_id`. Provider-supplied IDs are preferred; when the source does not expose a sample ID, ingestion derives a deterministic ID from provider, activity/source, channel, and timestamp. Metric stream events use `(user_id, provider_id, external_id, channel, recorded_at)` as the logical idempotency key so failed syncs can be retried without duplicating raw samples in ClickHouse.

Daily metrics use per-category dedup priority (see `src/db/dedup.ts`) to prefer the most accurate source for each metric when multiple providers report the same data.

Sensor sample dedup: ClickHouse selects one scalar sample per
`(user_id, channel, recorded_at)` key using sensor provider and device priority
tables with deterministic tie-breakers. Activity queries apply their own time
windows afterward; sample counts per activity do not choose the winning source.

## Storage and Ingestion Policy

These are the application storage and analytics invariants. Follow them when changing schemas, providers, ingestion, queries, or read models; source paths in inline code are repository-relative.

- **Provider-agnostic**: The schema and sync framework must not be coupled to any specific provider. Providers implement a plugin interface. Application code, analytics, and UI must consume data through shared, normalized contracts; interpret provider-specific fields, units, and labels at the provider or import boundary, expose new information through the shared contract, and preserve provider identity and raw payloads for provenance. Provider adapter tests may exercise raw inputs.
- **Food DB must stay provider-agnostic**: `fitness.food_entry` and `fitness.food_entry_nutrient` must store food/nutrition facts and generic provider references only. Never add Slack-specific (or any source-implementation-specific) fields to these core food tables.
- **One canonical nutrient storage path**: Store nutrient rows in `fitness.food_entry_nutrient` with definitions in `fitness.nutrient`; never add wide/per-nutrient or duplicate daily tables. Serve totals through `fitness.v_nutrition_daily` or `fitness.v_nutrition_canonical_nutrient` for query-time source resolution. `fitness.v_nutrition_provider_daily` is raw provenance only. These are projections, not stored sources of truth; see [schema](../src/db/schema/nutrition.ts) and [PostgreSQL views](https://www.postgresql.org/docs/current/sql-createview.html).
- **Isolated & modular providers**: Keep each provider self-contained under `src/providers/`, implementing `Provider` from `types.ts`. Keep its types, parsing, API client, and sync logic within its own file; providers must not depend on other providers.
- **Raw data only, no duplicate sources of truth**: Store raw or structural data, never derivable averages, totals, durations, or start/end times. Keep exactly one canonical storage location; no mirror/shadow writes or long-term transitional duplicate tables/columns. Migrations must backfill the new location, update every reader/writer, remove old storage, and delete obsolete schema/types/docs/tests. Read-only compatibility views over canonical storage are allowed.
- **Never use provider-estimated calorie expenditure**: Never ingest, normalize, store, serve, analyze, or display provider/device expenditure estimates: workout calories, active/basal energy, or derived balances. Allow only logged nutrition intake and estimates from observed weight change (adaptive TDEE or implied surplus/deficit). Opaque upstream payloads may retain vendor fields for provenance; application code must not consume them.
- **Do not sync sensor-derived analytics back into Postgres app state**: Keep sensor-derived values in ClickHouse queries/read models. Never populate canonical Postgres app state such as `fitness.user_profile` from `metric_stream`, `analytics.*`, or derived Postgres models. Postgres profile state is raw user-entered/provider-supplied data.
- **Deduplicate at query time, not insert time**: Preserve every raw record and its source attribution during ingestion. Resolve provider overlap/source priority in queries or materialized views, never by filtering, merging, discarding, or summing overlapping sources at insertion.
- **Activity sensor analytics must use deduped ClickHouse data**: Read `analytics.deduped_sensor` or derived ClickHouse models such as `analytics.activity_summary`, never raw `ingest.metric_stream`, including in tests/CI fixes. Apply provider overlap and source-priority rules.
- **ClickHouse read models are dbt-owned incremental models**: Put expensive analytics in incremental `.sql` dbt models under `analytics/models/`. Never embed transformation SQL in TypeScript, add naive materialized views that recompute on read, full-refresh in serving/deploy, or refresh history from web/worker requests. Keep `pnpm lint:analytics-policy` enforced. Full refresh/backfill needs explicit operator intent, bounded resources, and a runbook.
- **Name analytics serving tables by domain and grain**: Name new ClickHouse/dbt tables for domain and row grain (`daily_recovery`, `daily_strain`, `daily_sleep`). Avoid architectural suffixes `_read_model`, `_summary`, `_aggregate`, `_table`, and `_model`.
- **Expensive sensor calculations belong in ClickHouse read models**: Compute costly sensor/location operations (centroids, distance, elevation, per-activity aggregates, time-series summaries) in ClickHouse dbt/read models over deduped data, not per request in TypeScript. Preserve canonical provider-agnostic raw inputs.

### Running race results

`fitness.running_race_result` stores one finish per owner, provider, and source
activity ID. It preserves the source race name, sport label, and date-time text
(including the source offset when supplied), plus official distance in meters
and elapsed finish time in seconds. Runalyze supplies both measurements in the
same race-result record. Unsuccessful inventory reads leave the current
snapshot intact. [Runalyze Supporter OpenAPI](https://runalyze.com/doc/api/supporter)
