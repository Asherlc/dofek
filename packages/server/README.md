# Dofek Server

Climbing details, attachment suggestions, and MCP session output expose
ClimbingLogEntry records with current shared Area, Climb, and Pitch definitions,
separate published and reported grades, and scoped attempt facts. See the
[canonical contract](src/contracts/climbing-log-contracts.ts).

Shared climb identity consolidation and cross-provider area grouping live in
[`@dofek/climbing-catalogue/matching`](../climbing-catalogue/src/matching.ts)
(`groupClimbs` and `groupCatalogueAreas`). The server keeps SQL, KAYA session
preprocessing, hydration, and application-specific tag/link/photo/annotation
merging in its repositories.

The backend API and background job processor for Dofek. Built with Node.js, Express, tRPC, and Drizzle ORM.

The [mobile dashboard overview](src/services/dashboard-overview.ts) serves
recorded sleep, and the [recovery router](src/routers/recovery.ts) retains
baseline and descriptive workload analytics. Custom recovery, 0–21 strain,
sleep-performance/need, and dependent daily recommendation APIs are retired;
see the [removal scope](../../docs/superpowers/specs/2026-11-03-remove-daily-scores-design.md).
The [sleep.stagesByDate query](src/routers/sleep.ts) returns the latest recorded
night by default or the stages for one exact sleep date, using the existing
overlapping-session selection in the [sleep repository](src/repositories/sleep-repository.ts).
Parsed sleep-stage responses include elapsed `duration_seconds` for interval
details on both clients. The repository derives it from the recorded timestamps;
no additional duration is stored.
The stage endpoints apply the same response schema to cache hits, so retained
responses also include duration seconds after deployment.

The web `sleep.list` and mobile `recovery.sleepAnalytics` charts show one
canonical episode per chart day, calculated by shifting the UTC start six hours
earlier. Each row includes the selected session, contributing session IDs,
nullable sleep onset evidence, and overlapping source records for Source Review.
The account's chart-day access bounds apply before reconciliation. Requested
dates filter the resulting episodes so a shorter range retains the same
episode identity and onset evidence.
[Episode reader](src/repositories/sleep-episode-analysis.ts) ·
[Chart projection](src/repositories/clickhouse-sleep-repository.ts)

`sleep.latest`, `sleep.latestStages`, and `sleep.stagesByDate` use the same
nightly projection and cache results within the account's access window. Stage
detail can draw recorded intervals from an authorized overlapping source.
[Sleep repository](src/repositories/sleep-repository.ts) ·
[Sleep router](src/routers/sleep.ts)

The [climbing](src/routers/climbing.ts) and [strength](src/routers/strength.ts)
weekly volume queries provide the charts with attempt counts, working sets,
weight multiplied by repetitions, and recorded activity duration. The
[climbing repository](src/repositories/climbing-repository.ts) applies climbing
filters and sums available recorded attempt counts, even when other activities
in the week have no logs. Conflicting counts remain unknown and do not hide
other recorded attempts; weeks with no known counts stay null, following
[PostgreSQL aggregate semantics](https://www.postgresql.org/docs/current/functions-aggregate.html). The
[strength repository](src/repositories/strength-repository.ts) reports unknown
set or weight totals when a workout or a working set lacks the required data.

The Climbing callouts on web and iOS use [`insights.findings`](#current-insights-findings).
The existing [`climbing.volumeIncrease` and `climbing.attemptIncrease` queries](src/routers/climbing.ts)
share their detectors. The [repository](src/repositories/climbing-volume-repository.ts) counts each
canonical group with recorded workout bounds once. It compares the last seven
account-local dates with the weekly average of the previous 28 dates. An
increase of at least 25 percent and 60 minutes triggers the callout when the
account has access to the full window and timed workouts in at least two
baseline weeks. See the [design and evidence](../../docs/superpowers/specs/2026-11-17-climbing-volume-alert-design.md).

The attempt detector uses recorded whole-climb attempts. A 25 percent and 10-attempt increase triggers
its own callout. The comparison requires attempt counts on at least 70 percent
of recorded climbing days in each period, with coverage within 15 percentage
points. Dated climb logs can contribute attempts without a timed workout.

The [`training.sportVolume` query](src/routers/training.ts) extends weekly volume
to the other recorded sports. Its [shared metric definitions](../training/src/sport-volume.ts)
offer time for every sport, distance and elevation for applicable sports, and
power-derived mechanical work for cycling. The
[repository](src/repositories/sport-volume-repository.ts) reads existing activity
and sensor projections, respects local weeks and activity access limits, excludes
indoor/virtual cycling distance, and retains missing totals as unknown. Cycling
work uses the [shared power integration and coverage calculation](../training/src/cycling-workout-metrics.ts),
with incomplete power coverage withheld from weekly totals.

## Architecture

The [activity sensor rotation router](src/routers/activity-sensor-rotation.ts)
lists devices whose motion is playable or processing in the caller's activity window. It serves
continuous replay in two-minute pages from the [incremental motion projection](../../analytics/models/read_models/sensor_motion_sample.sql),
using bounded reads ordered by timestamp and channel to preserve dense motion. The inventory
advertises continuous replay and returns each device's name, type and replay status. The
standalone 30-second replay endpoint remains available to older clients. Bluetooth WHOOP orientation and raw motion
share a device slot when their peripheral IDs agree. The
[motion upload writer](../../src/metric-stream/activity-motion-delivery.ts) records the last acknowledged
sample for each matching completed activity member and device. The inventory shows processing until the
sample revision reaches replay. If activity scope excludes that sample during ingestion, the device waits
for any earlier staged motion to reach replay. Older uploads become playable as their samples reach the
projection.
[Replay frames](src/services/sensor-rotation.ts)
use recorded orientation when available, estimate rotation from gyroscope
and acceleration samples, and show tilt alone from acceleration. Continuous replay carries
the estimate across pages and resets it after a recording gap. The standalone endpoint
starts a new estimate for each request and carries recent recorded orientation and tilt
across the window boundary. Heading can drift without an
external heading reference, as described in the [Fusion documentation](https://github.com/xioTechnologies/Fusion).
For recordings uploaded before the activity was available, see the
[archived IMU replay procedure](../../docs/metric-stream-redpanda-r2-runbook.md#replay-archived-imu-for-an-activity).

Ride detail and training-load consumers resolve the user's dated manual cycling
FTP in Postgres and combine it with normalized power from the
[cycling power analytics](../../src/analytics/README.md). Missing FTP or NP
keeps cycling stress unavailable while preserving the ride in load totals;
FTP remains available to power zones when NP is missing. `power.ftpSuggestions`
reads bounded precomputed power curves and returns separate reference-curve and
95% 20-minute options with evidence and limitations; selecting an option does
not change settings. Heart-rate-derived TSS and its learned conversion are
removed. The TSS-derived ramp-rate and monotony charts are retired; the separate
analytical HR-zone-load channel retains its descriptive summaries. See the
[evidence review](../../docs/tss-evidence-review-2026-11-02.md) for the distinction
between a load index and validated recovery prediction.

Release this API retirement with the matching mobile client. Older builds that
call the retired ramp-rate or monotony procedures need to update; those routes
do not return fabricated empty datasets. See the [router](src/routers/cycling-advanced.ts)
and [mobile training screen](../mobile/app/strain.tsx).

- **tRPC API**: The primary interface for both web and mobile clients. Defined in `src/router.ts`.
- **Express Server**: Hosts the tRPC middleware and supplementary REST routes for webhooks, file uploads, and authentication.
- **Maintenance Webhooks**: Includes internal REST endpoints that run background maintenance asynchronously.
- **BullMQ**: Manages distributed background jobs for data synchronization, imports, and exports.
- **Drizzle ORM**: Type-safe database interactions with TimescaleDB.
- **Repositories**: Data access layer encapsulated in `src/repositories/`, abstracting SQL logic.
- **Climbing data access**: [`ClimbingRepository`](./src/repositories/climbing-repository.ts)
  serves grade analytics and session summaries, and delegates activity detail hydration and
  cross-provider entry consolidation to
  [`ClimbingActivityLogEntryRepository`](./src/repositories/climbing-activity-log-entry-repository.ts).
  Entry hydration returns `mapLocation` from native Climb coordinates, otherwise
  the nearest coordinate-bearing Area in the selected source graph; consolidation
  retains that graph's map ownership. See the [map contract](../training/src/climbing-map.ts).
  The [location resolver](src/services/climbing-location-resolution.ts) groups
  indoor gyms using names and coordinates and outdoor Areas using local
  ancestry and available coordinates. It fills missing indoor log locations
  only from an unambiguous exact source session. It computes the
  existing response grouping, path and map fields without writing source facts
  or adding a display label; see [location rules](../../docs/climbing-context.md#ownership-and-location).
  Both use the same [grade display conversion](./src/repositories/climbing-grade-display.ts).
  The [`climbing.locationMap` query](./src/routers/climbing.ts) serves dated,
  filtered canonical logs as server-computed circle clusters for web and mobile.
  Its [map contract](../training/src/climbing-location-map.ts) retains each log's
  source-owned location and labels native climb versus area coordinates; pitch
  observations count once per selected log in the [repository](./src/repositories/climbing-repository.ts).
  The [`climbing.attachmentActivities` query](./src/routers/climbing.ts) lists
  active, user-owned climbing and hiking activity groups for one displayed
  calendar day. It uses the same date expression as the
  [attachment gate](./src/repositories/climbing-log-entry-associator.ts),
  returns local start times, and respects the caller's activity access window.
  Rock metrics select one compatible published grade per target and derive free-send
  evidence from its recorded attempts, through the [shared projection](src/repositories/climbing-rock-observations.ts).
  Whole-climb and pitch attempts remain separately scoped; unknown facts remain unknown.
  Attempt outcomes come from `fitness.v_climbing_attempt`, which computes them
  from retained source labels through the [canonical SQL function](../../drizzle/0148_compute_climbing_attempt_outcome.sql).
  The [API contract](src/contracts/climbing-log-contracts.ts) continues returning
  `completed`, `failed`, or null to web, mobile, and MCP clients.
  The [attempt view](../../drizzle/0166_openbeta_tick_completion.sql)
  treats Mountain Project whole-route top-rope ticks with no separate result
  label as successful completions. It defaults only missing aid/fall flags;
  explicit labels and execution facts remain authoritative, and raw storage
  is unchanged. Unlabeled OpenBeta ticks also count as completed; explicit
  failures retained only in raw JSON by older adapters remain unsuccessful.
  Explicit aid/fall/dab facts still prevent a clean free send. See the
  [OpenBeta interpretation](../../docs/openbeta.md#stored-records).
- **Climbing grade progression**: The [builder](src/repositories/climbing-grade-progression.ts)
  pools the graded observations selected by page filters into one stack per
  period. A recorded date counts once across climbing types, rope methods, and
  settings. The server computes grade counts, sends per recorded day, stack
  positions, and axes; both clients render the [shared contract](../training/src/climbing-progression.ts).
  The permanent `climbing.gradeProgressionV2` and `mobileDashboard.trainingV2`
  procedures serve this combined chart. The original procedures retain their
  complete [V1 lane contract](../training/src/climbing-progression-v1.ts), projected
  from the same raw observations by the [V1 builder](src/repositories/climbing-grade-progression-v1.ts).
  Each request runs one observation query for its selected version; the
  [climbing router](src/routers/climbing.ts) and [mobile router](src/routers/mobile-dashboard.ts)
  keep the response schemas and caches separate.
- **Climbing strengths**: The protected cached `climbing.strengths` query serves
  [display-ready panels](../training/src/climbing-strengths.ts) for both clients.
  Its [repository](src/repositories/climbing-strengths-repository.ts) reuses the
  owned, dated canonical climbing projection while retaining all source trait
  evidence before [distinct-climb consolidation](src/services/climbing-strengths.ts).
  The [strength profile](src/services/climbing-strength-profile.ts) compares each style’s observed sends with expected sends from its known-result grade mix. For each grade, the reference rate is the same selected-context baseline sends divided by known outcomes; expected sends are the sum of grade-specific known counts multiplied by those rates. The difference is 100 times (observed minus expected sends) divided by known style outcomes, rounded to one decimal point. This adapts the expected-event weighting described in [UKHSA standardisation guidance](https://fingertips.phe.org.uk/static-reports/public-health-technical-guidance/Standardisation/Overview_standardisation.html); it is a relative description of recorded results, not a causal estimate of ability. Unknown results contribute no score weight. Fewer than five known outcomes is limited, and no known outcomes leaves the score null. Values are computed at request time and never stored.
  Repeated attempts count once per identified climb and semantic context;
  known sends take precedence over failures. Unknown-only outcomes remain in
  total climb counts and grade lists; success rates use known outcomes only.
  Conflicting grades remain excluded.
  Coverage reports unidentified/missing-grade observation records separately from
  distinct-climb trait and outcome coverage. Recorded degree values are shown
  literally and source categories retain their labels; missing units and
  contradictory traits remain unknown. A climb contributes once to each recorded
  grip and once to its grade baseline; see the
  [shared trait contract](../../docs/climbing-context.md#enums).
  Gradeless source observations contribute only when the same identified climb and
  semantic lane have one recognized grade-system context; ambiguous contexts stay
  excluded. The optional `endDate` input anchors an inclusive calendar-day window,
  resolving omitted dates in the caller's timezone through the
  [router](src/routers/climbing.ts). The same explicit window reaches the
  [repository](src/repositories/climbing-strengths-repository.ts) and
  [aggregation](src/services/climbing-strengths.ts). Each panel supplies clipped
  calendar-month progress using whole-window identity, grade, context and trait
  resolution. Outcomes resolve from each month's original observations: a later
  send does not erase an earlier month's failure, and globally conflicting grades
  remain excluded. Each climb counts once overall and once per observed month;
  unknown-only months retain their recorded counts and null rates; months with
  no recorded attempts retain zero counts. All view metrics
  are supplied by this server response, as defined in the
  [shared strengths contract](../training/src/climbing-strengths.ts).
  Its additive `tagPanels` collection exposes every observed recorded tag
  category while leaving the original `panels` dimensions unchanged. Tags keep
  provider/category/source identity; repeated observations contribute one climb
  per tag. The [source decoder](../../src/climbing-tags.ts) reads existing raw
  payloads without a migration. Cached, identity-checked catalogue route/area
  evidence can additionally supply missing trait dimensions, as described below.
  The [aggregation](src/services/climbing-strengths.ts) supplies one panel per
  breakdown dimension for the selection made by the existing page filters.
  It retains semantic context and display grade system in same-grade radar
  baselines within the selected view. Display grades omit
  grading-system names and the redundant Bouldering qualifier for V grades;
  meaningful rope-method and attempt qualifiers remain when contexts are mixed.
  The same contract supplies a separate `allGrades` profile with pooled counts,
  rates, comparisons and monthly outcomes from the selected consolidated climbs. Missing
  aid use joins free climbing; explicit aid stays separate. `days: null` queries
  accessible history through `endDate`, and progress starts at its earliest
  observation. See the [repository](src/repositories/climbing-strengths-repository.ts)
  and [aggregation](src/services/climbing-strengths.ts).
  The [catalogue-setting view](../../drizzle/0164_climbing_catalogue_setting.sql)
  assumes missing Mountain Project/OpenBeta rock settings are outdoor for reads
  and global filters. Explicit settings take precedence; imported raw catalogue
  rows are unchanged. Other missing settings appear as Unknown setting.
- **Climbing catalogue enrichment**: Strengths loads authorized log seeds in bulk,
  groups repeated source facts by the user-scoped v4 cache key, and queues missing
  context through the existing catalogue worker. Provider HTTP requests run in
  that worker; the chart request consumes cached observations and exposes pending
  and error states. See the [enrichment repository](src/repositories/climbing-strengths-enrichment-repository.ts),
  [bulk seed query](../../src/db/climbing-catalogue-seed.ts),
  [cache service](../../src/climbing-catalogue.ts) and [worker](../../src/jobs/climbing-catalogue-job.ts).
  The [trait projection](src/services/climbing-catalogue-traits.ts) accepts route
  evidence only after identity, kind/setting and conflict checks. Area context may
  come from that accepted ancestry or an independently corroborated recorded
  local area; a possible route match alone does not establish route traits.
  Recorded wall/hold facts retain precedence across repeated observations;
  descriptions, statistics and tag counts never supply measured route values.
  `includeAreaMetadata: false` excludes area-sourced contributions. The
  [aggregation](src/services/climbing-strengths.ts) computes metrics on the server
  and preserves source attribution in the [shared contract](../training/src/climbing-strengths.ts).
  Paired [web](../web/src/components/ClimbingStrengths.tsx) and
  [mobile](../mobile/components/ClimbingStrengths.tsx) views place a source tree
  beside the chart; individual catalogue details keep area prose/statistics in
  disclosures through the [web catalogue view](../web/src/components/ClimbingCatalogueContext.tsx)
  and [mobile catalogue view](../mobile/components/ClimbingCatalogueContext.tsx).
- **Provider climbing records**: The [provider detail repository](src/repositories/provider-detail-repository.ts)
  lists retained logs, including undated records and provider-absence tombstones,
  and loads the full owned graph for a selected record. The [sync repository](src/repositories/sync-repository.ts)
  adds user/provider-scoped PostgreSQL log counts to existing provider statistics.
- **Climbing response versions**: The existing `climbing.activityLogEntries`,
  `climbing.unattachedClimbingLogEntries`, and `providerDetail.recordDetail`
  procedures accept `responseVersion: 1 | 2 | 3 | 4 | 5 | 6`, defaulting to `1`. Version `1`
  projects supported scalar grips and numeric angles; version `2` serves complete
  plural grips and categorical angles. Version `3` adds attributed recorded
  source tags, version `4` adds `areaPath`, version `5` adds `areaGroupId`,
  and version `6` adds recorded FIT climbing split timing, fall count and outcome evidence.
  Earlier versions omit the fields introduced by subsequent versions. Canonical repositories remain plural.
  Updated web/mobile activity climbing clients request `6` and strictly decode all supported
  wire shapes. Publish the version-6 API before these clients because a server
  accepting only versions `1` through `5` rejects version `6`. Raw request inputs
  separate server cache entries; mobile keeps persisted-cache contract `20` with
  versioned query keys. See the
  [serializers and decoders](src/contracts/climbing-log-contracts.ts),
  [shared version policy](../training/src/climbing-log-response.ts), and
  [full compatibility contract](../../docs/climbing-context.md#response-versions-and-independent-releases).
  tRPC documents [input and output validation](https://trpc.io/docs/server/validators),
  and Zod documents [unknown-key handling](https://zod.dev/api#objects).
- **Running response versions**: The existing `running.dynamics` array and
  `running.dynamicsV2` wrapper accept `responseVersion: 1 | 2`, defaulting to `1`.
  The historical projection includes only rows with finite cadence, pace and
  distance, preserving genuine zeros and the exact old fields. Version `2`
  retains nullable measurements and cadence basis/coverage; its wrapper has
  separate cadence availability. Canonical repository selection remains complete. Both clients
  request `2` and validate the [shared wire contract](../training/src/running-response.ts)
  before rendering. The [router](src/routers/running.ts) uses a new cache
  namespace and raw request versions separate entries. Its
  [transport tests](src/routers/running.test.ts) cover cold omitted-version
  requests and both cache ordering directions, following the existing
  [climbing version policy](../training/src/climbing-log-response.ts).
- **Insights Engine**: Complex data analysis and correlation logic located in `src/insights/`.
- **Machine Learning**: Predictive modeling (e.g., weight prediction, activity features) in `src/ml/`.

## Key Implementation Details

### Late workouts and sleep

The protected Sleep procedure and MCP sleep tools use the same episode reader
as the charts. Completed Polar records can supply a provider-detected onset.
Any source with a recorded asleep stage inside the session can supply an onset
estimate, including WHOOP and Apple Health. Onset evidence identifies its source
session and method. A bare session start remains available as recording context.
[Polar sleep API](https://www.polar.com/accesslink-api/#schemasleep) ·
[Apple HealthKit sleep categories](https://developer.apple.com/documentation/healthkit/hkcategoryvaluesleepanalysis) ·
[WHOOP stage importer](../../src/providers/whoop/sync-sleep.ts)

The workout matcher compares finish times with the night's onset and a
local-time reference for the same month and day type. The account's access
window applies to the displayed nights, reference nights, preceding wakes, and
workouts. Timing stays available when heart-rate load is unavailable. Workout
bounds come from one owned, live group member with a finished positive interval.
The canonical primary member takes precedence. When it has no usable bounds,
the complete member bounds must agree. Load requires a
complete, current one-second heart-rate recording for each workout in the bout,
irrespective of provider or device. The response retains generic sensor provider,
device and member provenance; legacy FIT-only rows without that provenance are
withheld. Missing, partial, stale, deleted, or conflicting evidence produces an
actionable reason rather than a zero score. The score uses a profile maximum
heart rate or a labeled age estimate.
[Design and study rules](../../docs/superpowers/specs/2026-11-21-late-workouts-and-sleep-design.md)

- **Activity hardware**: `activity.hardware` resolves owned, visible activity
  members through the [activity repository](src/repositories/activity-repository.ts)
  and reads raw provider payloads and FIT observations from Postgres through the
  [hardware repository](src/repositories/activity-hardware-repository.ts).
  [Normalization](src/models/activity-hardware.ts) consolidates repeated FIT
  observations only at read time, preserving partial identity and latest reported
  battery facts. Explicit device indices remain distinct despite serial-number
  collisions; unindexed serial evidence merges only with a unique compatible
  manufacturer/identity. FIT file creators are qualified separately from
  provider-reported recording devices, since a creator may be an export platform
  ([Garmin activity files](https://developer.garmin.com/fit/articles/file-types/activity.html)).
  Source apps and equipment categories do not establish an original recorder.
  Metric-source enrichment changes labels only; source IDs,
  ordering, defaults, priorities, and measurement classification remain unchanged.
  Existing retained API metadata is immediately available; newly retained FIT,
  Polar, HealthKit, and BLE metadata requires reimport, resync, or new capture.
  Both clients render the [shared contract](../providers-meta/src/activity-hardware.ts)
  through the [shared source-tree presentation](../providers-meta/src/activity-source-hardware.ts).
  Equipment names use the [shared device resolver](../providers-meta/src/device-names.ts).
  One Sources control reveals firmware, personal device names, and specific models
  beneath device nodes; reported hardware nests under its reporting provider.
  Product codes and raw Apple model identifiers stay in retained source data.
  The disclosure follows the
  [WAI disclosure pattern](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/).

- **Hangboarding details**: The [repository](src/repositories/hangboarding-repository.ts)
  accepts the displayed activity group ID and provider member IDs. Both lookups
  retain user ownership, canonical hangboard type, and access-window restrictions;
  interval data comes from the group's Hang Ten member.

- **Safe SQL**: Uses `executeWithSchema` (in `src/lib/typed-sql.ts`) which combines Drizzle's `sql` template literal with Zod schema validation to ensure runtime type safety and catch schema drift.
- **Caching**: Implements a [query-cache middleware](src/trpc.ts) for tRPC procedures, with per-user isolation and configurable TTLs. Typed cached climbing queries supply their existing output schema for cache-hit validation. Invalid derived cache entries are reported, evicted, and rebuilt through the normal source-query path, matching the [cache's malformed-JSON policy](../../src/lib/cache.ts).
- **Nutrition AI Parsing**: `food.analyzeWithAi` estimates one entry, while `food.analyzeItemsWithAi` parses a natural-language meal into multiple itemized entries for client-side logging flows.
- **Food Record Mutations**: [`FoodRecordService`](./src/services/food-record-service.ts) is the single mutation boundary for MCP and future food-record clients. It validates commands, applies account-erasure fencing and optimistic versions, writes the append-only record ledger through [`FoodRecordRepository`](./src/repositories/food-record-repository.ts), and invalidates nutrition caches only after a new committed operation. New creates require known calories, protein, carbohydrate, and fat; new create/update results receive transactional nutrition validation, including unchanged nutrients and source-clears. Zero-calorie outcomes require explicit source evidence retained in the description. A conservative protein/fat lower bound preserves label calories and allows rounding, based on [USDA Handbook 74](https://www.ars.usda.gov/ARSUserFiles/80400525/Data/Classics/ah74.pdf) and [21 CFR 101.9(c)](https://www.ecfr.gov/current/title-21/section-101.9#p-101.9(c)); the full policy is in the [MCP contract](../../docs/mcp.md). Callers must not update or delete provider rows directly.
- **Authentication**: Supports session-based auth with cookie-based persistence for web and Bearer tokens for mobile. See `src/auth/` and `src/routes/auth/`.
- **Redis pairing store**: Companion pairing uses Lua scripts over related Redis keys and is intended for the single-node Redis deployment used by Dofek. Redis Cluster requires every key touched by one Lua script to be in the same hash slot; supporting Cluster mode would require redesigning the pairing key names with Redis hash tags. See the Redis Cluster scaling and hash tag documentation: https://redis.io/docs/latest/operate/oss_and_stack/management/scaling/ and https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/#hash-tags.
- **Monitoring**: Integrated with Sentry for error tracking and Prometheus for performance metrics (`src/lib/metrics.ts`).

### Activity identity and filters

Activity-list [filtering](src/repositories/activities-calendar-repository.ts) and
[overview filter options](src/repositories/activity-overview-repository.ts) use
the resolved primary activity type, falling back to the representative type when
primary identity is unresolved. This matches web and mobile card icons while
preserving the representative's sensor and metric responsibilities.

### Activity map readiness contract

`calendar.weekList` and activity lists use the shared
[`ActivityLocation` contract](src/contracts/activity-location.ts). A renderable recorded GPS or
climbing-source map takes precedence. Otherwise, `{ kind: "processing" }` indicates that ingested
location data is newer than the route model, or route points are waiting for their summary centroid.
`null` means there is no currently evidenced map for that record. Provider-absent source records
finish processing when their canonical route checkpoint catches up; another source's GPS does not
imply that the absent record is awaiting a new summary. The
[batched readiness query](src/repositories/activity-route-preview.ts) uses member location ingestion
timestamps and canonical route checkpoints; clients render this state without guessing from the
activity type, distance, or overall sync status.

Release this response change together with compatible web and mobile clients: older clients assume
every non-null location has map preview data. See the [web map renderer](../web/src/components/ActivityMapTile.tsx)
and [mobile map renderer](../mobile/components/ActivityMapTile.tsx).

The [map preview projection](src/lib/map-preview.ts) returns a geographic center,
MapLibre zoom, reference viewport dimensions, and projected route/source overlays.
Raster tile URLs are removed. Publish this API contract with the matching web and
new native mobile build; the mobile cache contract is incremented to discard old
previews. The renderers use the shared [MapLibre style](../training/src/map-style.ts);
MapLibre documents its [camera coordinate and zoom conventions](https://maplibre.org/maplibre-gl-js/docs/API/classes/Map/).

### Activity training-stress availability contract

Ride detail shows the ride-wide power Training Stress Score, including zero,
from [`activity.powerZones`](src/routers/activity.ts). All power-zone sources for
the same ride return its canonical score. [Activity list responses](src/routers/calendar.ts)
retain `tss: null` and `stats: []` for released clients.

The retirement of heart-rate-derived scores and calibration cards advanced the
[personalization-status](src/routers/personalization.ts) cache version and the
[mobile persisted-query contract](../mobile/lib/mobile-query-persistence.ts).

### Exercise-volume trend evidence contract

`strength.progressiveOverload` is the canonical web and mobile response for exercise-volume
trends. It preserves each recorded week and fits the slope against actual elapsed calendar weeks,
so an unrecorded week is not silently treated as either an adjacent observation or zero volume.
Each result identifies the exercise, observed period, observation count, elapsed-week count,
server-authored neutral interpretation, and the limitation that volume alone cannot identify a
planned deload.

When at least four recorded weeks contain residual variation, the server reports a deterministic
95% residual circular moving-block interval with the recorded week positions held fixed. Otherwise
it reports a specific reason that uncertainty is unavailable. This reflects fixed-regressor
block-bootstrap methods for weakly dependent time-series errors
([Lahiri et al.](https://doi.org/10.1080/01621459.2011.646929)). Clients only render and
unit-format this evidence; they do not calculate slopes, intervals, or interpretations.

The shared web and mobile `strength.loggedSetComparison` query compares observed loads at matching
rep counts within the selected timestamp range and request access window. It counts canonical,
deduplicated sets with positive normalized load and reps that pass the existing working-volume
quality checks, excluding warm-ups, rests, missing values, and ambiguous or conflicting observations.
The [comparison repository](src/repositories/strength-progression-repository.ts) groups confirmed
exercise aliases before consolidating mirrored sets. It matches explicitly recorded equipment and
preserves movement qualifiers such as seated. Session and set evidence retain provider attribution,
and first/latest comparisons require distinct local dates. Each live comparison includes a
required `history` with the date and weight of the heaviest set on each local date, in
chronological order. For cached snapshots that lack history, clients use the first and latest
observations. The logged-set `estimateTrend` takes each workout’s highest estimate across rep
counts. It uses the actual load for a single and the Epley estimate (load × (1 + reps / 30))
for multiple reps. It returns the logged set, a trailing average starting at workout three
and the highest estimate in range. Estimates assume similar effort. The separate
`estimatedStrength` benchmark still requires qualifying sets with a recorded failure tag.
The response includes context from the
[Schoenfeld et al. trial](https://pmc.ncbi.nlm.nih.gov/articles/pmid/30153194/), which used supervised
sets to failure and tested squat and bench-press strength, without prescribing set targets or
inferring personal causation.

### Health-status evidence contract

Health-status values are interpreted only by
[`src/services/health-status.ts`](./src/services/health-status.ts). Each result includes a semantic
`statusToken`, a short `statusLabel`, the exact server-evaluated `evaluationRule`, and a
metric-specific `explanation`. Web and iOS render those fields directly and may map the semantic
token to an icon or color, but they do not infer a classification from the numeric value, baseline,
or deviation. Recovery classifications use the 30-day baseline in `baselineRelative`; its separate
7-day-versus-prior-28-day comparison is context and does not determine the status, as defined by
[`baseline-relative-metrics.ts`](./src/contracts/baseline-relative-metrics.ts).

When a finite baseline has at least three varied observations but the current value is missing
and no processing blocker takes precedence,
the server identifies the missing reading and asks only for that reading; historical coverage stays
available in Details. Steps reports `Steps missing for this day` and asks for that day's step count.
The [web dashboard](../web/src/pages/Dashboard.tsx) and
[mobile Recovery screen](../mobile/app/recovery.tsx) automatically request today's local
date; historical API requests refer to their supplied end date. Steps requires an observation on
that date so an older daily total does not appear as current progress. See the
[status builder](./src/services/health-status.ts),
[baseline requirements](./src/services/baseline-progress.ts), and
[selected-date database regression](./src/routers/daily-metrics.integration.test.ts).

The dashboard's optional `includeSleepDuration` input on `dailyMetrics.trends` adds a
`sleep_duration` health status. The
[reader](./src/services/sleep-duration-status.ts) attributes sleep episodes to their local wake
date, excludes naps and unfinished nights, and keeps the longest recorded duration per date.
Apple Health and Fitbit readings use recorded asleep-stage minutes. The card shows the reading for
the current wake date. The prior 30 nights provide the mean and sample deviation, with at least
three varied prior nights required to classify the status. The response uses the neutral status
rules and the shared compact duration formatter. Cached responses are scoped by billing access
window. When the reading is missing and a sleep sync is active or failed, the card shows
`Sleep duration sync in progress` or `Sleep duration sync failed`. In other missing-reading cases,
it shows "No sleep recorded for last night". See the
[real-engine regression](./src/routers/daily-metrics-sleep-duration.integration.test.ts).

### Current insights findings

`insights.findings` returns current findings and their typed evidence for the
authenticated account. Call it without input for the dashboard, or pass
`{ category }` with `sleep`, `climbing`, `recovery`, `body`, or `strength`.
Findings use the configured home timezone when available and fall back to the
validated request timezone. The response includes the evaluation time and zone.
[Insights router](src/routers/insights.ts) · [Response contract](src/contracts/insights-findings.ts)

Sleep compares medians from the latest seven wake dates with the preceding
28. A change needs five recent observations and 20 baseline observations for
that metric, access to the full window, and a shift of at least 30 minutes.
The sleep reader uses completed canonical main episodes and observed time
asleep, onset, and wake evidence. Climbing increases, daily anomalies,
notable baseline deviations, and qualified strength statuses reuse their
existing detection rules. [Sleep evaluator](src/repositories/sleep-change-findings.ts) ·
[Findings service](src/services/insights-findings.ts)

Weight and body-fat findings share a 14-day evaluator. It compares the median
of the latest 14 local dates with the median of up to four earlier
non-overlapping 14-day windows. Each window needs at least three measured dates
in each half, at least three baseline windows must be comparable, and the full
70-day access window is required. Both recent halves must sit on the same side
of the baseline, and the change must clear both a metric floor (1 kg or 1
percentage point) and three times the unscaled median absolute deviation of the
baseline window medians. An explicit weight goal suppresses movement toward
that goal; the two metrics are read independently, with body fat from canonical
body-composition rows even when weight is null. The feed adds typed trend
evidence without changing existing finding ids or removing legacy fields, and
web and iOS share the same formatter. Calibration used synthetic stable,
one-off spike, and sustained-shift replays of 224 daily observations; both
14- and 28-day candidates produced no stable or spike findings, while the 14-day
candidate detected a sustained shift sooner. Representative real history was
unavailable, so the 14-day default is provisional.
[Design](../../docs/superpowers/specs/2026-12-01-findings-timescales-design.md) ·
[Trend evaluator](src/services/body-trend-finding.ts)

### Overview relationship evidence

[Overview Insights](src/routers/insights.ts) joins data in the selected date
window and evaluates predefined group comparisons, predefined correlations, and
exploratory correlations. Each of these test families applies the
Benjamini–Hochberg correction to every test with enough samples and a defined
p-value. Effect size, confidence, and duplicate suppression govern which
corrected results the engine returns. A comparison's observed effect can
therefore change its own display eligibility without changing how many tests
enter the correction. The web and iOS Overview omit the relationship card
when a completed calculation has no qualifying relationship. [Insight engine](src/insights/engine.ts) ·
[Exploratory correlations](src/insights/discovery.ts) ·
[Research on filtering before correction](https://pmc.ncbi.nlm.nih.gov/articles/PMC2906865/).

### Correlation evidence contract

Current web and mobile clients use the versioned `correlation.computeV2` endpoint. The endpoint
reports paired-calendar-day coverage, Spearman rho, linear slope/$R^2$, and a 95% circular
moving-block interval; `correlation.compute` remains an exact legacy compatibility projection.
Both endpoints share the source pipeline in
[`correlation-repository.ts`](./src/repositories/correlation-repository.ts).
Both endpoints reject a comparison of a metric with itself. V2 also returns a
server-authored interpretation warning because measurements that persist from one day to the
next or share a time trend can appear strongly related without a direct relationship, the
classic spurious-regression problem described by
[Granger and Newbold (1974)](https://doi.org/10.1016/0304-4076(74)90034-7).

Nutrition inputs come from the canonical `fitness.v_nutrition_daily` available-resolution
rows. Activity-duration inputs come from the deduplicated ClickHouse
`analytics.activity_summary` read model, and its activity date is projected in the user's
timezone before joining. ClickHouse documents `toTimeZone` as changing the displayed
timezone/timezone metadata without changing the underlying point in time
([ClickHouse date-time functions](https://clickhouse.com/docs/en/sql-reference/functions/date-time-functions#totimezone)).
The interval design and primary statistical references are documented in
[`@dofek/stats`](../stats/README.md#dependence-aware-uncertainty).

### Estimated strength evidence contract

`strength.estimatedOneRepMax` returns the raw estimated-max observations together with a
server-authored first-to-latest change direction, summary, non-negative kilogram magnitude, and
exact date bounds for each exercise. Web clients may convert the kilogram values into the selected
display unit and format dates, but they render the supplied direction and summary without inferring
a trend from the observations. The responsive chart selects one exercise at a time so long exercise
lists stay readable without hiding the time axis.

### Strength exercise order evidence

`strength.exerciseHistory` pairs each exercise's estimated-strength observations with optional Crimpd order evidence in one selected-range response, and keeps order-only lifts when no estimate exists. The repository reads only active, user-scoped Crimpd member workouts, verifies the raw `ACTIVITY_ORDER`, `SET_ORDER`, and `LOG_ID` positions, and requires completed sets with finite recorded `RESISTANCE` and `WEIGHT_UNIT` (`KG` or `LBS`) values. Loads stay in their recorded unit. The contract is defined in [strength-exercise-history.ts](src/contracts/strength-exercise-history.ts); source fields follow the [Crimpd set export](https://crimpd.com/docs/data-export/#setscsv).

### Training progression status

The web and iOS home screens show qualifying strength results through
[current findings](#current-insights-findings). Strength and cycling Activity
Detail read results from the [training progression router](src/routers/training-progression.ts).
Strength compares canonical sets from the last 56 days. Repeated same-load rep
improvements at comparable recorded effort can show **Ready to progress**.
When effort is unavailable, completed-set evidence can still show the rep
improvement. A flat set of comparable strength estimates can show **Stagnating**
when it covers at least six dates and spans at least 28 days. The 2.5% range
limit is an application rule for the recorded benchmark.

Cycling compares two authorized rides with comparable provider-recorded work
intervals, directly measured power, and imported whole-ride Session effort.
It searches the previous 56 days in batches from newest to oldest and leaves
the status empty when evidence is incomplete. The iOS HealthKit lookup was
rolled back in [#3459](https://github.com/Asherlc/dofek/pull/3459), and saved
ratings are still eligible. Each progression request reads the current data,
so completed activity edits and removals are reflected on the next request.
The [strength](src/contracts/training-progression-strength.ts) and
[cycling](src/contracts/training-progression-cycling.ts) contracts include the
dated observations that support each result.

### MCP activity and cycling analytics

The read-only MCP keeps the existing `get_activity_streams` and
`get_cycling_performance` contracts and adds bounded analytical primitives. MCP tools publish
input and output schemas so clients can validate calls and structured results
([MCP tools specification](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)).

`get_activity_timeseries` requires `activity:read`. It accepts selected streams, `raw`, `1s`, `5s`,
`10s`, `30s`, or `60s` resolution, optional linear filling, and a cursor. Raw pages default to 500
timestamps and every page is capped at 2,000. Values, states, and source indexes are parallel arrays:
missing values remain `null`, measured zero remains zero, and measured, aggregated, interpolated,
and missing states are explicit.

`get_cycling_power_curve` also requires `activity:read` and an inclusive `start_date`/`end_date`.
Optional filters are `durations_seconds`, activity `modalities`, and source `providers`. It accepts at
most 32 unique durations from 1 through 21,600 seconds. Defaults are 1, 5, 15, 30, 60, 120, 300,
600, 720, 1,200, 1,800, 2,400, 3,600, and 5,400 seconds. Range bests are always compact;
per-activity rows are returned only with `include_activity_curve: true` and are cursor-paginated with
a default page size of 100 and maximum of 500.

Each effort includes its canonical and merged member activity IDs, UTC start, local activity date,
start offset, power measurement kind, provider/device contributors, sample coverage, median
resolution, largest gap, and continuity tolerance. W/kg is calculated only from a valid directly
measured body weight: the
same local day is preferred, otherwise two measurements within 14 days on both sides are linearly
interpolated, otherwise the nearest measurement within 30 days is used. The complete weight evidence
is returned. When no weight qualifies, both W/kg and the weight value are `null` with an explicit
reason; smart-scale body-composition estimates are not substituted for body weight.

Standard durations read the deduplicated `analytics.activity_power_curve` model. Arbitrary durations
are calculated in one bounded ClickHouse query over deduplicated activity sensor samples, rather than
returning raw samples to the model. Formula and historical-refresh details are documented in
[`analytics/README.md`](../../analytics/README.md#cycling-power-duration-semantics-and-refresh).

`get_cycling_power_profile` uses the same inclusive date inputs and `activity:read` scope.
It returns the best demonstrated 5-second, 1-minute, and 5-minute efforts plus cycling FTP
configured as of the selected end date. The profile uses
[Coggan's four inputs](https://www.trainingpeaks.com/blog/power-profiling/) and reports
maximal test status as unverified. It prefers directly measured power, uses recorded
power with unknown measurement method when needed, and excludes known estimates.
It ranks the existing per-ride curve winners and exposes supporting ride and weight
record IDs. The `cycling.powerProfile` query serves the same profile to the apps.

`get_threshold_history` requires `activity:read`, a date range and cursor pagination.
It returns the canonical computed eFTP history, including the supporting effort,
effective time, model version and unquantified physiological uncertainty.

`estimate_cycling_threshold` reads the same ongoing computed estimate applicable
to the requested range end. It exposes no selectable alternative estimator or
configured-value fallback. W/kg uses nearby body-weight evidence. CP exploration
remains separately named and cannot supply another FTP for zones or load.
See the [pure algorithms package](../cycling-power/README.md) and the
[application projector](../../src/analytics/README.md).

`get_cycling_training_metrics` requires `activity:read`, an inclusive date range, and the
ClickHouse analytics store. It returns newest-first pages of at most 25 canonical cycling
activities and supports modality/provider filters plus a cursor. Each activity is calculated from
deduplicated power, heart-rate, and cadence samples on the server; raw samples are not copied into
the MCP response. Standard best-power durations may be selected independently, and the default set
runs from 1 second through 120 minutes.

The response labels sample-derived values `calculated_from_samples`, reports per-stream observed,
covered, missing, and measured-zero seconds, and preserves merged activity IDs, providers, devices,
power measurement kinds, timezone evidence, and a longitudinal-comparison quality assessment.
Provider aggregate read-model values remain visible separately and do not override the
sample-derived metrics. Computed eFTP is resolved independently for each activity;
intensity factor, power TSS and power zones remain unavailable with an explicit
reason when supported eFTP evidence is missing. Effective-dated sport settings
continue to supply heart-rate and custom-zone configuration.

Recorded interval boundaries from any merged member activity take precedence and exact duplicate
boundaries are consolidated while retaining their member activity IDs. When no recorded boundary
exists, the server may label work and intervening recovery intervals using the documented Dofek
heuristic; inferred intervals never receive invented targets or completion scores. Normalized
power, work, variability index, aerobic efficiency, cardiac drift, TSS, and interval formulas and
coverage prerequisites are documented in
[`@dofek/training`](../training/README.md#cycling-workout-metrics). Normalized power follows the
[TrainingPeaks calculation](https://help.trainingpeaks.com/hc/en-us/articles/204071804-Normalized-Power).

For a cycling lap explicitly linked to a timed Workout Step in the same FIT Activity file,
`get_cycling_training_metrics` can return a `planned_comparison`. The comparison preserves a
point or range in watts, planned duration, recorded lap timer duration, and the gap-aware average
of available power samples. The activity detail clients read the same evidence through
`intervals.plannedByActivity`. Conflicting plans are omitted from the comparison and retained
in the source evidence. See the [FIT import requirements](../../src/fit/README.md#structured-cycling-intervals).

Set `test_protocol` to `lamberts_submaximal_cycle_test` to compare recorded Lamberts tests
in the selected dates. Eligibility requires a named FIT cycling workout whose prescribed stages
and linked laps match the original protocol, including calibration and recovery. The range uses
the date of the recorded test start in the analysis timezone. The comparison uses the earliest
and latest eligible tests across the entire range, even when they are on different pages.
[Original LSCT study](https://pubmed.ncbi.nlm.nih.gov/19622525/),
[Garmin FIT activity files](https://developer.garmin.com/fit/file-types/activity/).

Stage means omit the first minute of each stage. Heart-rate recovery uses the final 16 seconds
of stage 3 and seconds 44–60 after it, with cadence evidence of no pedaling during that first
recovery minute. Incomplete sensor evidence leaves the corresponding measure `null`.
Maximum heart rate is reported as a FIT configuration value when available, with measurement
method `unknown`. Trainer, sensor source, and indoor/outdoor details are context. Eligible rides
can be compared across trainers. [LSCT recovery method](https://doi.org/10.1007/s00421-023-05385-z).

`get_training_load` preserves its original response when `detail` is omitted. With
`detail: "analytical"`, it returns a complete daily date spine with six independent load channels:
cycling power TSS, threshold-heart-rate weighted zone-minutes, session-RPE minutes, recorded
climbing attempts, effective finger-load kg-seconds, and validated strength kg-reps. It never sums
those units into a total: `total_daily_load.value` is explicitly `null` because cardiovascular,
climbing, finger/tendon, and strength exposures are not biologically interchangeable.

Power TSS is `elapsed_hours × (normalized_power / effective_FTP)² × 100`; FTP is resolved from the
computed history for each ride, and absent eFTP or normalized power produces `null`, not zero.
The heart-rate channel sums covered minutes in configured threshold-HR zones multiplied by the
one-based zone number. Its weighting resembles Edwards-style zone load, but it is deliberately
named `heart_rate_zone_load` because Dofek uses the athlete's configured threshold-HR boundaries,
not Edwards' original fixed percentages of maximum HR. Sample spans are capped at ten seconds so
dropouts are not silently treated as continuous exposure.

Session-RPE load is session duration in minutes multiplied by recorded RPE, following Foster's
method ([Foster 1998](https://pubmed.ncbi.nlm.nih.gov/9662690/)). Climbing exposure counts recorded
whole-Climb attempts from eligible known-rock logs, including ungraded records. Pitch attempts
remain separately scoped; completion does not establish a free send or complete lifetime history.
See the [analytical query](src/repositories/analytical-training-load-repository.ts).
Finger effective load is `bodyweight_kg + external_load_kg`, preserving signed assistance.
Exact kg-second volume would additionally require `hang_seconds × repetitions × sets`; the
analytical channel returns it as unavailable because the raw schema lacks repetitions per set.
Strength volume includes non-warmup/non-rest sets only when
weight is greater than zero and at most 500 kg and reps are 1–100. Excluded sets remain visible in
coverage and anomaly counts rather than contaminating volume.

Every channel reports source activity IDs/providers, supported versus contributing record counts,
first observed date, and `available`, `partial`, `unavailable`, or `not_observed` state. Dates before
source coverage are `null`; established rest/no-exposure days are measured as zero. Rolling values
are calculated separately per channel: acute load is the complete seven-day sum, chronic load is
the complete 28-day sum divided by four, and workload ratio is acute divided by chronic. Monotony is
the seven-day mean divided by population standard deviation, and strain is the seven-day sum times
monotony, matching the descriptive definitions in Foster's work. Zero variance returns `null`
rather than infinity. These series expose formulas and evidence for analysis; they do not apply
"risk zones" or diagnose injury. ACWR has substantial conceptual and causal limitations
([Impellizzeri et al. 2020](https://pubmed.ncbi.nlm.nih.gov/32502973/)).

`get_recovery_training_series` pages through selected fields by local day or by reconciled main
sleep. The daily series aligns health, sleep, weight, analytical load, activity exposure, and
canonical nutrition. The main-sleep series can join canonical workouts from the preceding main
wake to sleep onset and aggregate overlapping elapsed time. Activity coverage distinguishes
missing records, incomplete intervals, and zero recorded exposure for the requested filter. Scope and
storage dependencies follow the requested fields and filters. See the [MCP contract and examples](../../docs/mcp.md#relationship-analysis-examples).

`compare_performances` requires `activity:read` and performs server-side, equivalence-constrained
longitudinal comparisons. Supply a canonical `reference_activity_id` or an explicit identity:
`provider_workout` and `provider_route` accept any provider namespace; `segment`, `climb`, and
`standardized_test` accept a namespace and value; `canonical_route` accepts a discovery anchor
activity ID or stored fingerprint; and `user_defined_benchmark` selects an owned benchmark group.
Normalized `activity_name`, the `provider_workout_id` alias, provider-scoped route/test name and
type inputs, exact climb composites, and normalized strength exercise IDs remain supported. See
the [tool input contract](src/mcp/performance-comparison-tool.ts).

Reference derivation prefers exact over strongly inferred recorded identity and can use valid
cycling route geometry when no recorded identity qualifies. Exact climb composites and a single
normalized strength exercise remain supported. Conflicting exact values or ambiguous namespaces
on the reference or eligible candidates require an explicit namespaced value; candidate evidence
is validated before nonmatching identities are discarded. Canonical selection uses
`fitness.v_activity`, with user-scoped identity and route evidence fenced by authorized activity
membership. See the [comparison repository](src/repositories/performance-comparison-repository.ts)
and [identity resolution](src/repositories/performance-comparison-identity.ts).

Every comparison and performance reports identity kind, namespace, value, strength, basis,
method, confidence, and assumptions. Level A is exact identity; Level B is strong inference,
including geometry; Level C is caller assertion, including names and owned benchmark membership;
Level D is weak similarity (`activity_name.asserted: false`) and has `comparable: false`.
Route evidence includes direction, overlap, distance/endpoints, elevation similarity, and
confidence when geometry can be compared. Route `quality` and `anchor_quality`, coverage, gaps,
and source/device provenance remain available for partial or unavailable geometry, with a
specific `geometry_unavailable_reason`. Incomplete geometry never establishes a geometric match
or rejection, and does not downgrade an exact provider-route identity. See the
[identity evidence implementation](src/repositories/performance-comparison-identity.ts) and
[strict output schema](src/mcp/performance-comparison-output.ts).

Cycling values and candidate-minus-baseline deltas use the
[shared cycling effort metrics](src/repositories/cycling-effort-metrics.ts): deduplicated sensor
samples, historical threshold and weight evidence, intervals, observed best powers, environment
and movement metrics, stream quality, provenance, and explicit unavailable reasons.
Each activity uses its own computed threshold; later rides cannot rewrite it. Ordinary workout
bests are lower-bound observations, not maximal capacity; identity alone does not establish
maximal intent or justify a fitness-decline conclusion. Segment/climb identity does not imply
segment-specific sensor boundaries: metrics describe the containing activity. These limitations
are returned in the [comparison assumptions](src/repositories/performance-comparison-identity.ts).

The result retains provider-reported moving-duration evidence, timezone/source evidence, and
reference-bound keyset pagination. Cross-provider duplicate climbing/set records are consolidated;
conflicts are surfaced and excluded from metrics. Incomplete climbing observations never produce
exact attempt/send deltas, and strength deltas require complete coverage on both sides. Fuzzy near
matches are not searched and no causal claim is made. Evidence arrays are capped at 100 while
preserving full counts and truncation flags. See the
[comparison repository](src/repositories/performance-comparison-repository.ts) and
[modality-specific consolidation](src/repositories/performance-comparison-modality-metrics.ts).

`get_climbing_progression` requires `activity:read` and an inclusive date range. It calculates
whole-range daily and grade aggregates while cursor-paginating only the detailed sessions, so an
analyst does not need to fetch every climbing activity individually. Optional provider,
location, grade-system, and shared climbing filters apply to both aggregates and coverage. Kind,
scope, rope method, solo, actual protection, advertised protection, and setting remain independent.
Grade analysis selects compatible published components; ungraded known-rock logs remain eligible
for participation. See the [projection](src/repositories/climbing-rock-observations.ts). The response
includes session frequency, rest and consecutive days, trailing 7/28-day exposure days, grade
distribution, observed send rate, attempts per send, hardest send/flash/onsight evidence, and a
descriptive `volume_below_range_hardest_send` measure. The latter means known attempts on grades
below the hardest observed send in the requested range; it is not presented as physiological
intensity. The server reads the preceding 27 days plus the uninterrupted pre-range streak when
calculating the first returned rolling/streak value; lookback sessions do not leak into requested-
range grade, volume, coverage, or detail totals.

Recorded attempts and confirmed free-rock sends are counted per attempt at the selected scope.
Send rate divides confirmed sends by attempts with a known free-send result; unknown execution
facts remain outside that denominator. Explicit failures are separate from completed aid climbs
or dabs. Attempts per send remains unavailable when required outcome coverage is incomplete.
Hardest send, flash and onsight evidence uses compatible published grades and recorded facts.
Progression lanes preserve independent kind, scope, rope method, solo and aid values, plus grade
system. See the [progression repository](src/repositories/climbing-progression-repository.ts) and
[wire contract](src/mcp/climbing-progression-output.ts).

`get_activity_details`, `get_climbing_sessions`, and `get_climbing_progression`
accept `response_version: 1 | 2 | 3`, defaulting to `1` for older consumers. Version
projection happens before `jsonToolResult` builds text and structured content.
Progression log entries use scalar `hold_type` for version `1` and plural
`hold_types` for versions `2` and `3`; activity/session version `3` also includes
recorded source tags. Numeric `wall_angle_degrees` retains its existing
meaning. See the [activity](src/mcp/activity-details-tool.ts),
[sessions](src/mcp/climbing-sessions-tool.ts), and
[progression](src/mcp/climbing-progression-tool.ts) tool contracts.

Canonical activity groups count as one session. Exact matching entry observations from different
member activities/providers are consolidated once while retaining every contributing entry,
activity, and provider ID. Conflicting cross-provider observations with the same climb identity
remain in session detail, receive a `possible_overlapping_climbing_entries` quality flag, and are
excluded from aggregates rather than being silently reconciled or double-counted. Each session
also returns its stored named timezone or UTC offsets. Calendar dates use authoritative provider,
device, GPS, or home-zone context when available and use the user's analysis timezone only when
the source context is unknown. The versioned session cursor is bound to the user, exact request
filters, date range, and normalized-grade preference and uses keyset comparison, so malformed or
mismatched cursors fail and deletion of the prior cursor row does not lose subsequent sessions.

`get_finger_loading_progression` requires `activity:read` and an inclusive date range. Optional
provider and protocol filters apply to both coverage and results; detailed sessions use a
versioned, request-bound keyset cursor while daily and whole-range aggregates remain complete.
Every entry returns the recorded protocol, grip, edge, signed external load, body weight,
laterality, sets, hang/rest durations, RPE, notes, and source activity/provider evidence. Positive
external load is separately labeled added weight, negative external load is separately labeled
assistance, and effective load remains the transparent calculation
`bodyweight_kg + original_external_load_kg`.

Repetitions within each set are `null` with `not_recorded_by_canonical_schema`, because the current
raw entry schema does not contain that observation. Consequently, exact time under tension and
kg-second exposure are also `null` with an explicit reason rather than silently assuming one
repetition per set. Exact matching entries on different provider members of one canonical activity
are consolidated while retaining every contributing entry, activity, and provider ID. Conflicting
cross-provider entries with the same protocol/grip/edge/laterality identity remain in detail, are
flagged, and are excluded from load and high-intensity aggregates. Dates use the same stored named-
timezone/UTC-offset precedence as climbing progression, and unknown source time context is
explicitly flagged as assumed from the user's analysis timezone.

Pain is likewise returned as `null` with `not_recorded_by_canonical_schema`; free-text notes are
preserved but are not reclassified as pain observations. Entry provenance lists source-recorded
and server-calculated fields separately so body weight or protocol input is not mislabeled as a
server calculation, and derived load values are not mislabeled as source measurements.

High-intensity classification is unavailable unless the caller supplies at least one effective-
load, load-to-bodyweight, or RPE threshold. With thresholds, an entry matches when it meets any
configured threshold, and the response echoes the thresholds used. Consecutive exposure-day counts
are descriptive only. A separate calendar-day union reports climbing-or-finger exposure and its
consecutive-day streak without combining their numeric loads. Each component and the union use
`observed`, `not_observed`, or `unavailable`; confirmed absence and numeric streaks begin only when
both channels have coverage. Finger loading remains its own channel and is never summed with or
treated as biologically interchangeable with climbing, cycling, or generic strength load.

`get_strength_progression` requires `activity:read` and an inclusive date range. Optional provider
and normalized exercise-ID filters apply to both detail and aggregates. The response returns
canonical exercise identity, ordered set history, set type, warm-up/working classification, load,
repetitions, RPE, duration/distance, notes, frequency, daily maximum load and volume, e1RM observations, and PR
evidence. RIR is `null` with `not_recorded_by_canonical_schema`; it is never inferred from RPE.
Detailed sessions use a request-bound keyset cursor while exercise summaries cover the complete
requested range. PR classification is seeded from anomaly-safe history before `start_date`; each
in-range PR includes the preceding best's value and source evidence rather than treating the first
returned set as an automatic lifetime record.

Strong and WHOOP imports retain each provider's original per-set JSON alongside normalized values.
Legacy rows without that evidence report original values as unavailable. Exact normalized set
matches from distinct members of one canonical activity are consolidated once while all
source set/activity/provider records remain listed. Conflicting overlapping sets remain visible,
are flagged, and are excluded from aggregates rather than silently reconciled.

Set volume is `weight_kg × repetitions`. Estimated 1RM uses the named Epley formula
`weight_kg × (1 + 0.0333 × repetitions)`, one of the prediction equations evaluated by
[LeSuer et al. (1997)](https://doi.org/10.1519/00124278-199711000-00001). Eligible sets have
2–10 completed reps of barbell bench press, squat, back squat, or deadlift, verified units,
and a Strong text-share Failure tag. RPE does not establish fatigue. Recorded singles
remain in workout history. Warm-ups, rests, missing load/repetitions, and suspicious
records do not contribute to volume, estimates, or PRs.
Records with negative values, more than 100 repetitions, load above 500 kg, RPE outside 0–10, or a
high-repetition/low-load pattern consistent with reversed fields or import corruption remain
unchanged in detail with quality flags. These bounds are validation policy, not silent corrections
or claims that a set is physiologically impossible.

`get_body_metrics` reconciles weight, body-fat percentage, and BMI independently by configured body
source priority and retains all provider-attributed observations. A finite positive body weight is
labeled direct. The current canonical sample does not retain composition measurement method, so
body-fat values remain `unknown` and derived lean mass is
`calculated_from_unknown_composition`; DEXA and consumer BIA are not conflated by assumption. Invalid
weights remain in provenance but cannot win reconciliation or enter rolling calculations. Each returned measurement date includes trailing 7- and 28-calendar-day arithmetic
means over observed daily direct weights and the observation count for each window. Missing days are
not interpolated or converted to zero. Cycling W/kg calculations continue to use the shared nearby-
weight policy: same-day direct weight, bounded 14-day interpolation, or nearest direct weight within
30 days, with the chosen evidence returned to the caller.

`get_nutrition_summary` returns a complete requested date spine. Logged days are
`unknown_completeness` because no connected source currently supplies an explicit daily complete or
partial observation; no-log days are `no_logging`. Energy and macros remain null on no-log days, so a sparse day cannot be mistaken for a
known deficit and a 150-calorie day is not silently classified as partial. Nutrition source resolution
is reported independently through the canonical `fitness.v_nutrition_daily` contribution set.
The [MCP nutrition contract](../../docs/mcp.md#relationship-analysis-examples) also reports contributing
entry counts, recorded meal labels, consumption time coverage, and missing nutrient inputs.
Dense nutrition
responses are capped at 366 inclusive days. `get_training_load` with `detail: "analytical"` and
`include_nutrition: true` returns this canonical nutrition spine beside, rather than collapsed into,
the modality-specific load channels and requires both read scopes.


## Development

```bash
cd packages/server && pnpm dev   # Start the Express server in development mode
pnpm test                        # Run repo-wide Vitest suites from the repo root
pnpm lint                        # Run Biome from the repo root
```

## Production Deployment

The server is packaged as a Docker image (target `server`) and handles both API requests and static asset serving for the SPA.

Weekly/monthly reports and report sharing are retired. Deploy the server, web,
and mobile removal together: older clients can no longer call the report APIs.
[Migration 0143](../../drizzle/0143_remove_shared_reports.sql) removes
`fitness.shared_report` and its stored snapshots. PostgreSQL's
[`DROP TABLE`](https://www.postgresql.org/docs/current/sql-droptable.html)
also removes that table's indexes and constraints.

## Activity metric sources

`hiking.activityComparison` groups complete recorded GPS routes with the existing
[bounded route matcher](src/repositories/route-equivalence.ts), keeping activity
type and modality separate. Names label groups rather than establish identity.
The [repository](src/repositories/hiking-repository.ts) returns chronological,
identified attempts and nullable pace through the
[shared response schema](../training/src/route-comparison.ts). Insufficient GPS
cannot establish a repeated route, and route identity alone does not establish
equivalent effort or conditions. The endpoint versions its response cache when
replacing the former name-based contract; see [the router](src/routers/hiking.ts).

The [source contract](../providers-meta/src/activity-metric-source.ts) separates
the complete source label from its compact display name, provider identity, and
known Apple Health, cloud, or Bluetooth attribution. Clients render these fields
without parsing labels or source IDs. The [metric-source route](src/routers/activity.ts)
versions its response cache when this contract changes; the
[mobile persistence boundary](../mobile/lib/mobile-query-persistence.ts) also
invalidates cached responses from the older contract.

Activity views offer independent source controls for heart rate, power, speed,
cadence, elevation, and skin temperature. Skin temperature comes from the
already-decoded `analytics.daily_health_sensor FINAL` samples, uses strap
measurement time and provider/device identity, and remains separate from generic
ambient temperature. Its selected source uses the same owned activity window
and stream, with its measurement timestamp retained independently from other
channels. Heart rate prefers sources explicitly linked to a member
activity or matching its reported recording device. Within that tier, or when
no direct recording is evidenced, it prefers the most distinct valid sample
timestamps in the activity window, using provider priority to break ties.
Duplicate timestamps count once through ClickHouse's
[`uniqExact`](https://clickhouse.com/docs/sql-reference/aggregate-functions/reference/uniqexact).
The [source repository](src/repositories/activity-metric-sources-repository.ts)
applies this rule for both web and mobile. Other controls preselect their priority winner
without an Auto option. Choices distinguish providers and devices and apply
only to the current view; saved priorities are unchanged. Heart-rate and power
zones follow their respective selected sources.

`activity.metricSources` lists available sources in the owned activity window,
including standalone recordings and canonical member activities. `activity.stream`
accepts a `sources` map; zone endpoints accept their metric's source ID.
Temperature samples are filtered by decoded `measured_at`, not by their
reception day. Cloud daily summaries do not become activity stream points.
For climbing detail charts, `activity.heartRateContext` returns a separate window
with five minutes before the recorded activity start and after its recorded end,
plus downsampled observations from the selected HR source. The
[context repository](src/repositories/activity-heart-rate-context.ts)
reuses the same user/member isolation and source selection. This display window
does not change the activity, its summaries, or its zone calculations.
The [source repository](src/repositories/activity-metric-sources-repository.ts) retains zero power, speed, and cadence samples
and negative elevations, excludes invalid heart-rate samples, and preserves
activity ownership and stream downsampling.

`activity.powerWork` accepts the activity ID and optional `powerSourceId`, returning
mechanical work in kJ plus recorded-power coverage. Its
[loader](src/repositories/activity-metric-sources-repository.ts) resolves full samples
within the owned canonical activity window and reuses the
[power-work summary](../training/src/cycling-workout-metrics.ts), including
the shared cycling gap policy. The summary allocates buckets proportional to native power
observations rather than elapsed duration, preserving sparse multi-day rides. It keeps zero
power distinct from missing power. Chart downsampling
does not affect this calculation. Watts are joules per second
([NIST](https://www.nist.gov/glossary-term/34606)); this endpoint does not estimate
metabolic calorie expenditure.

WHOOP Bluetooth uploads retain the strap's reported BPM independently of beat
intervals through the [upload repository](src/repositories/whoop-ble-sync-repository.ts).
Reported BPM takes precedence over an interval-derived reading at the same
timestamp and priority in the shared web/mobile chart and zone path; the
[ClickHouse regression](src/repositories/activity-metric-sources-repository.integration.test.ts)
covers a reported-heart-rate stream across a gap in beat intervals. WHOOP
describes independent heart-rate and interval availability in its
[research FAQ, page 4](https://sensorlab.arizona.edu/sites/default/files/2023-05/WHOOP%20Unite%20Research%20FAQs_0.pdf#page=4).

### Repeated cycling workout decoupling

The in-app repeat-ride view adapts the published power-to-heart-rate
decoupling equation for imported workouts. A matching workout identity
establishes that the workout was repeated. Steady effort and test conditions
are unverified. See the [training calculation](../training/README.md#cycling-power-to-heart-rate-decoupling)
for the equation source and coverage rules.

The protected `cycling.decoupling` query uses the selected Cycling date range
and the user's activity entitlement. It reads up to 25 recent canonical cycling
ride candidates from exact provider workout identities associated with current
activity members. It evaluates canonical power and heart-rate samples inside
each ride's recorded elapsed interval. The query excludes known estimated
signals, including Strava power explicitly flagged as estimated on the
contributing member, and retains unknown measurement provenance.

The result contains the most recent qualifying workout series with at least
two rides and reports each ride's local date, modality, elapsed duration,
decoupling, paired means, and coverage. Sparse or missing signals, insufficient
repeats, and the candidate limit can leave the result empty.

### Third-party activity uploads

The [activity API](src/routes/activity-api.ts) accepts OAuth tokens for the separate `/api/v1` resource. It shares the [authorization server](src/mcp/oidc/config.ts) with MCP. Active developer registrations with `activity:write` use exact HTTPS callbacks. The [upload queue](src/routes/queue-activity-fit.ts) associates the app provider with each upload so retries and status are scoped to the account and app. The [import worker](../../src/jobs/process-import-job.ts) retains the source name. See the [developer guide](../web/src/public/activity-api.html) and [contract](../web/src/public/activity-api.openapi.yaml).

### Upload a FIT activity with a personal bearer token

`POST /api/activities/fit` accepts one complete, single-segment FIT activity file as the raw
`application/octet-stream` request body, up to 16 MiB. Concatenated or chained FIT segments
are rejected, including intact chains. The request must carry
`Authorization: Bearer <token>` for the account that owns the activity.
In Dofek web Settings, open **Advanced → MCP**, create a personal token named
for the integration, deselect the default MCP permissions, and select
**Upload FIT activities** (`activity:write`). Copy the token when it is shown,
store it in the client, and revoke it from the same settings when access is no
longer needed. Set an expiry when creating the token if desired. See
[personal token management](../../docs/mcp.md#create-a-token).

```sh
curl --request POST "$DOFEK_URL/api/activities/fit" \
  --header "Authorization: Bearer $DOFEK_UPLOAD_TOKEN" \
  --header 'Content-Type: application/octet-stream' \
  --data-binary @activity.fit
```

The response is JSON with `uploadId` and `state`. HTTP 202 means queued or
processing. An identical file submitted again for the same user returns the
existing upload ID and state without decoding or creating another upload, including HTTP 200
for a completed upload and HTTP 409 for a failed import. The endpoint checks the
account's creation quota before decoding and again within the durable upload transaction.
New uploads require a clean native activity decode and a valid session start time.
The authenticated request limit is 30 requests per minute per account and server process.
The existing creation quota allows 10 new uploads per minute per account.
Valid files enter the durable upload pipeline;
activity ingestion and original retention run in the existing import worker.
Refer to [FIT decoding and retention](../../src/fit/README.md). HTTP 400 means
invalid or non-activity FIT data, 401 means missing, invalid, revoked or expired
personal bearer token, 403 means the token lacks `activity:write`, 409 means account deletion is
active or the matching upload failed, 413 means the file exceeds the size limit, 415 means unsupported
request media type or content encoding, 429 means the request or creation quota was reached,
500 means token validation failed, and 503 means a decoder or other operational failure.
The existing file upload processing status is
available to the authenticated Dofek client using the returned upload ID.
