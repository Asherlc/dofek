<!-- cspell:words getschema todouble -->

# Axiom logs, traces, and field limits

## Strength findings latency

For slow `insights.findings` requests, inspect `insights.findings.strength_timing`
in `dofek-logs`. When a node-postgres pool is available, `checkoutMs` and
`queryDriverMs` split pool checkout from post-checkout Drizzle/driver execution;
both are subintervals of `dbMs`. The fields are omitted when the interval is
unknown. Compare multiple events before drawing conclusions: these measurements
do not establish a cause or imply a speed improvement. See the timing code in
[`strength-progression-repository.ts`](../packages/server/src/repositories/strength-progression-repository.ts).

## Dataset contract

Application and infrastructure logs go to `dofek-logs`; spans go to
`dofek-traces`. Both datasets retain data for 29 days. The collector routes each
signal separately, and the environment wrapper generates signal-specific
headers for direct exporters. Axiom requires a dedicated dataset for each
OpenTelemetry signal: [OTel ingestion](https://axiom.co/docs/send-data/opentelemetry).
See the [collector configuration](../deploy/otel-collector-config.yaml),
[environment wrapper](../scripts/with-env.ts), and
[processor retention verification](../src/account-erasure/processor-retention.ts).

Log exporters group metadata into a nested OTLP attribute named `custom`, stored
as the `attributes.custom` map in Axiom. The shared exporter wraps only Axiom's
export path on Node and mobile; the collector also groups metadata from its
OTLP and Docker receivers. Grouping preserves an already-mapped record. This
covers direct mobile exports and infrastructure logs without changing PostHog's
metadata shape. See the [shared exporter](../packages/telemetry/src/axiom-log-exporter.ts)
and [collector transform](../deploy/otel-collector-config.yaml).

`dofek-logs` configures `attributes.custom` as a map field. Setting the parent
`attributes` as a map alone did not group scalar attributes on the OTLP path in
the [October 23 investigation](production-incident-baseline.md#2026-10-23--axiom-log-attributes-approached-the-field-limit).
Validate the actual wire format; do not infer success from a configuration API
response. Map keys lose schema autocomplete and can cost more to query than
indexed fields:
[map fields and their trade-offs](https://axiom.co/docs/apl/data-types/map-fields).

## Queries

Discover the live schema before choosing filters. Use the authenticated Axiom
CLI; these commands do not print credentials:
[CLI reference](https://axiom.co/docs/reference/cli).

```bash
axiom query "['dofek-logs'] | getschema" --format json
axiom query "['dofek-traces'] | getschema" --format json
```

Log metadata uses map access. Fields such as `body`, `severity_text`,
`service.name`, and `trace_id` remain outside the custom map:
[map property access](https://axiom.co/docs/apl/data-types/map-fields#access-properties-of-nested-maps).

```apl
['dofek-logs']
| where _time > ago(1h)
| where ['service.name'] == 'dofek-mobile'
| project _time, body, severity_text,
    operation = tostring(['attributes.custom']['operation']),
    route = tostring(['attributes.custom']['route'])
| sort by _time desc
| limit 50
```

Trace semantic attributes retain their normal indexed paths. Axiom stores
custom span attributes in its built-in `attributes.custom` map:
[custom trace attributes](https://axiom.co/docs/apl/data-types/map-fields#custom-attributes-in-tracing-datasets).

```apl
['dofek-traces']
| where _time > ago(1h)
| where name == 'clickhouse.queue_wait'
| project _time, trace_id,
    wait_ms = todouble(['attributes.custom']['clickhouse.queue.wait_ms']),
    queue = tostring(['attributes.custom']['clickhouse.queue.name'])
```

Use the [loading monitor specifications](../scripts/loading-performance-monitors.ts)
and [loading runbook](performance/loading-performance-runbook.md) for performance
investigation. Run monitor queries against the live datasets before creating
monitors; their configuration is not automatically applied.

## App Store purchase attempts

The mobile client generates a `purchaseAttemptId` UUID for each Subscribe
action. Use it to join mobile and server logs and find the native Sentry
event by its `purchase_attempt_id` tag. Restore and transaction updates run
independently of these attempts. If the mobile session changes during checkout,
later JavaScript records retain the attempt ID without a user attribution.

- Mobile logs use the `app-store-billing` category and carry `event`,
  `outcome`, and `durationMs`. `purchase_lookup` records the latest
  Settings preflight lookup on the first attempt that follows it.
  Unavailable or failed lookups also emit a standalone record.
  `purchase_native` measures the full native call, including the internal
  product lookup on a cache miss. `purchase_finish` records elapsed time
  through transaction finishing and any cache invalidation. The mobile
  billing cache is invalidated after StoreKit finishes the transaction.
- Server logs record `app_store_purchase_context` and `app_store_verify`
  with the validated attempt ID. A successful verification includes the
  environment reported by the verified transaction. A failure includes
  the tRPC `errorCode`.
- Native Sentry failures include `app_store_billing` context with the
  typed error, NSError domain and code, a bounded chain of allowlisted
  domain and code pairs, and scene state at purchase start. Product load
  starts a separate probe for the app transaction environment. Until a
  verified result is available, the environment is `unknown` and a later
  product load can try again. [Apple's app transaction documentation](https://developer.apple.com/documentation/storekit/apptransaction/shared).

Count one terminal `purchase_attempt` event per Subscribe action.
`verified` indicates completed checkout. `failed` identifies a purchase
context or native purchase failure. `verification_failed` identifies a server
verification failure. `post_verification_failed` identifies a finish or
cache failure after successful verification. StoreKit also reports `cancelled`
and `pending` as distinct outcomes.
[Apple's purchase result documentation](https://developer.apple.com/documentation/storekit/product/purchaseresult).

Use this query to reconstruct an attempt.

```apl
['dofek-logs']
| where _time > ago(1d)
| where tostring(['attributes.custom']['purchaseAttemptId']) == '<attempt-uuid>'
| project _time, service = ['service.name'],
    event = tostring(['attributes.custom']['event']),
    outcome = tostring(['attributes.custom']['outcome']),
    duration_ms = todouble(['attributes.custom']['durationMs']),
    error_code = tostring(['attributes.custom']['errorCode']),
    environment = tostring(['attributes.custom']['environment']),
    body
| sort by _time asc
```

Use this query to count attempts and completed checkouts by day.

```apl
['dofek-logs']
| where _time > ago(7d)
| where tostring(['attributes.custom']['event']) == 'purchase_attempt'
| summarize attempts = count(),
    completed = countif(tostring(['attributes.custom']['outcome']) == 'verified')
    by day = bin(_time, 1d)
```

If a failure still exposes only a generic StoreKit case, record the exact time,
how the iPhone installed the app (TestFlight or App Store), and what appeared on
screen. Capture a device sysdiagnose immediately afterward using the
Instructions entry under [Sysdiagnose for iOS/iPadOS](https://developer.apple.com/feedback-assistant/profiles-and-logs/?name=sysdiagnose&platform=ios).
Use [Feedback Assistant](https://developer.apple.com/feedback-assistant/) to submit
the capture to Apple. See the [incident record](production-incident-baseline.md#2026-12-07--storekit-subscription-failure-reported-twice).

## HealthKit auth rejection correlation

For an allowlisted `healthKitSync.*` procedure rejected as `UNAUTHORIZED`,
the server creates a `healthKitRejectionId` UUIDv4.
The server returns the ID in tRPC error data.
The server logs `healthkit_auth_rejected` with the procedure.
The log includes `healthKitAuthRejectionReason` with values
`missing_credential`, `expired`, and `unknown_or_revoked`.
The log includes `healthKitAuthSessionSource` with values `cookie`,
`bearer`, and `none`.
The reason and source stay in the server log.
[server telemetry boundary](../packages/server/src/trpc.ts)

The mobile client reads the ID from error data at the HealthKit sync
boundary.
The client logs `healthkit_auth_rejected` in the `health-kit-auth` category.
The log carries the operation, `durationMs`, `dispatchSignInStatus`, and
`settlementSignInStatus`.
The telemetry layer marks each mobile correlation event as anonymous.
The tracker stores the latest rejection per operation in memory.
If the same account signs back in, the app can still match a later success to
that rejection. Restarting the app or switching accounts clears the match. A
late failure from an old client creates no pending entry.

For that account, the next verification outcome logs
`healthkit_auth_pending_outcome`. The app logs `healthkit_auth_recovered` with
`pendingAgeMs` when the same operation starts after the rejection and finishes
without reported errors in the session where it started. This confirms a later
success. Delivery of individual records remains unknown. Uploads and
`recordSync` have separate entries.
`pendingVerification` means saved-login verification is running.
`verificationUnavailable` means verification ended in error.
The saved session stays available for a later retry.
`verified` means verification confirmed the session.
`rejected` means verification returned the session as unauthenticated.
`signedOut` means there is no usable local session, including during deferred
restore or after explicit sign-out.
`superseded` marks a replaced session client or settlement under a
different account or session lifetime.
[mobile rejection tracker](../packages/mobile/lib/health-kit-auth-rejection.ts)

Query by `healthKitRejectionId` in `attributes.custom` to join the mobile
and server records for one rejection.
Log metadata uses map access.
[map property access](https://axiom.co/docs/apl/data-types/map-fields#access-properties-of-nested-maps)

```apl
['dofek-logs']
| where _time > ago(1d)
| where tostring(['attributes.custom']['healthKitRejectionId']) == '<rejection-uuid>'
| project _time, service = ['service.name'],
    event = tostring(['attributes.custom']['event']),
    procedure = tostring(['attributes.custom']['procedure']),
    operation = tostring(['attributes.custom']['operation']),
    dispatch_sign_in_status = tostring(['attributes.custom']['dispatchSignInStatus']),
    settlement_sign_in_status = tostring(['attributes.custom']['settlementSignInStatus']),
    duration_ms = todouble(['attributes.custom']['durationMs']),
    pending_age_ms = todouble(['attributes.custom']['pendingAgeMs']),
    reason = tostring(['attributes.custom']['healthKitAuthRejectionReason']),
    source = tostring(['attributes.custom']['healthKitAuthSessionSource']),
    outcome = tostring(['attributes.custom']['outcome'])
| sort by _time asc
```

## Production latency dashboard

In Axiom, open **Dofek Production Latency** to rank provider sync attempts,
provider API hosts, tRPC query procedures, and Postgres statement fingerprints.
The default range is seven days. Read the sample count alongside p95 and use
total time to identify operations that accumulate latency through repeated
calls. The tRPC, Postgres, and ClickHouse tables include the trace ID of the
slowest observation in each group.

The [provider worker](../src/jobs/sync-provider-execution.ts) emits one
`provider.sync_attempt` log for each executed attempt, with `provider` and
`duration_ms` in `attributes.custom`. Retries and continuations are measured
individually. The timer covers worker execution and result handling. Queue
wait, cooldown before execution, and downstream analytics jobs fall outside
that interval. The provider API table uses outbound HTTP spans grouped by
host. The ClickHouse HTTP and queue panels report client request duration and
instrumented queue wait.

The **ClickHouse model runtimes (dbt)** table ranks completed model runs such
as `daily_sleep` and `resting_heart_rate_sleep_window`. After an owned dbt
invocation validates its artifacts and completes, the runner logs
`analytics.dbt_model` with the model name and dbt's `execution_time` converted
to milliseconds.
Repeated bounded passes each contribute a sample.
[Dofek dbt runner](../src/analytics/dbt-build.ts) ·
[dbt run results](https://docs.getdbt.com/reference/artifacts/run-results-json).

After deploying the worker, confirm that a completed sync attempt appears in
the provider table under its provider ID. After the analytics worker completes
a successful build, confirm that the dbt table lists its model runtimes. Use the
[Axiom table](https://axiom.co/docs/dashboard-elements/table)
and [custom log fields](https://axiom.co/docs/apl/data-types/map-fields)
documentation when editing the panel.

## Provider failure metrics

The Oracle web and worker services export OpenTelemetry metrics to the Swarm
collector. The Fly worker exports through its existing WireGuard tunnel.
The collector forwards the following application counters to
`dofek-host-metrics`. See the [Swarm configuration](../deploy/docker-compose.yml),
[Fly configuration](../deploy/fly-runner/main.tf), and
[Axiom OpenTelemetry metrics ingestion](https://axiom.co/docs/send-data/opentelemetry).

| Counter | Dimensions | Counts |
| --- | --- | --- |
| `external.http.server_errors` | `service`, `operation`, `status_code` | External HTTP operations with a confirmed 500–599 response. |
| `sync.errors.total` | `provider`, `data_type`, `failure_kind`, `origin` | Recorded sync failure causes. Retries and multiple failed steps can each contribute. |
| `sync.operations.total` | `provider`, `data_type`, `status` | Recorded success and error outcomes. Recorded provider deferrals count as errors. |
| `sync.records.total` | `provider`, `data_type`, `status` | Records reported at finalization, including partial results with errors. Results that throw before reporting contribute no records. Continued runs report an accumulated total. |
| `provider.http.authorization_rejections` | `provider`, `status_code` | Upstream HTTP 401 and 403 responses. |
| `provider.http.timeouts` | `provider` | Requests classified as provider timeouts. |
| `provider.auth.events` | `provider`, `event` | Credential lifecycle events. Filter for `sign_in_failed` or `refresh_failed` to see failures. |
| `whoop.alarm.network.failures` | `phase` | Confirmed WHOOP alarm transport failures. `phase` is `queue` or `worker`. |

Count confirmed 5xx responses when an external HTTP operation fails. The
shared provider fetch wrapper treats each request as an operation and records
its terminal response. R2 and Stripe record after SDK retries. WHOOP defers
recording until its retrying client returns a failure. Recovered attempts within
those operations are excluded. A later job retry starts a new operation. Use
stable labels and omit URLs, request bodies, and identifiers. An integration
may replace an error to remove sensitive content while retaining its recorded
failure provenance. Confirmed
upstream failures stay out of exception tracking. Unclassified exceptions and
mixed failures still report to error tracking.
[Upstream metric recording](../src/lib/upstream-http-metrics.ts)
· [R2 client](../src/r2-storage.ts)
· [AWS SDK middleware lifecycle](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-smithy-types/Interface/HandlerOptions).

The app exporters send delta values. Use `sum` over the selected interval to
count recorded increments. An empty panel means the query found no samples in
that interval. See the [OTLP temporality setting](https://opentelemetry.io/docs/languages/sdk-configuration/otlp-exporter/#otel_exporter_otlp_metrics_temporality_preference)
and [Axiom metrics queries](https://axiom.co/docs/query-data/metrics).

### Dofek Provider Health

The attempt volume and duration panels in
[Dofek Provider Health](https://app.axiom.co/asherlc/dashboards/uid/dofek-provider-failures)
read `provider.sync_attempt` worker logs, including retries and continuations.
The timer covers worker execution and result handling. Queue wait, cooldown,
and downstream analytics jobs fall outside that interval.

The outcome, record, and failure panels use native metrics. Success rate is
successful operations divided by all recorded successes and errors from
`sync.operations.total` with `data_type` set to `sync`. Attempts that retry
before an outcome is recorded count in attempt volume and fall outside the
success-rate denominator. The operation and record counters start at deployment.

After releasing a change that moves a provider outcome from Sentry to metrics,
find an observed occurrence in the production logs and verify the matching
counter and dimensions in Axiom for that release and time window. Record the
query and sample with the release evidence. This checks delivery from the
provider code through the deployed exporter and collector to Axiom.
See the [provider failure reporting policy](sentry.md#provider-sync-failures).

## PostgreSQL pool gauges

The collector forwards the web and worker pools' `postgres.pool.connections.total`,
`postgres.pool.connections.idle`, and `postgres.pool.requests.waiting` gauges to
`dofek-host-metrics`. In Axiom Metrics Builder, inspect `service.name` and
`service.instance.id` across the same time window. Compare the samples with
[PostgreSQL session counts](../deploy/README.md#postgres-connection-diagnostics)
and the database's connection limit during peak load and rollouts before tuning
a pool. The session counts also include other services and the worker's
separate advisory-lock pool.
[Pool instrumentation](../src/db/pool-metrics.ts) ·
[PostgreSQL session statistics](https://www.postgresql.org/docs/18/monitoring-stats.html#MONITORING-PG-STAT-ACTIVITY-VIEW).

After rollout, confirm that all three gauges and the existing provider counters
appear for the running web and worker instances in Axiom. See
[Metrics Builder](https://axiom.co/docs/query-data/explore#query-metrics).

## Session lookup timing

For a lookup without a recording span that takes at least 100 ms, find
`session.slow_lookup` in `dofek-logs`. Compare `durationMs` in
`attributes.custom` with `beforeStatementMs` plus `statementElapsedMs`
when a row matched. High `eventLoopActiveMs` means the loop was busy during
the lookup. It can overlap database time and does not measure a stall directly.

When a pool is available, zero `poolIdleAtStart` and positive
`poolWaitingAtStart` show contention at the start of the lookup. These
[pool counts](../src/db/pool-metrics.ts) are snapshots, not per-request queue
measurements. The unsampled slow event also includes numeric `checkoutMs`,
`handoffSchedulingMs`, and `freshConnection` (1 or 0). Checkout duration runs
from immediately before the explicit pool checkout call until its continuation
resumes, including when checkout rejects. `freshConnection` (1 new, 0 reused)
and handoff scheduling are available only after a client is assigned. Handoff
measures from the pool's `acquire` event until that same continuation resumes,
so it is included in checkout. The time before
`acquire` cannot overlap handoff scheduling. Event loop activity may overlap
either interval. `durationMs - checkoutMs` is the post-checkout remainder,
including query execution, result parsing, and other lookup overhead. A fresh
connection can include queueing and connection setup. A reused connection does
not imply the pool was uncontended. These measurements separate intervals but
do not prove a cause. The [public `pg.Pool` events](https://node-postgres.com/apis/pool)
expose connection, acquisition, and release lifecycle events.

Find the enclosing span in `dofek-traces` and compare it with the
`pg-pool.connect` and PostgreSQL query spans on the same trace. These
[session timings](../packages/server/src/auth/session.ts) are milliseconds.
Use the custom trace attribute syntax above.

When available, `session.pool.checkout_ms` measures the explicit checkout
through continuation resumption, including a rejected checkout.
`session.pool.handoff_scheduling_ms` measures from the pool's `acquire` event
through that same continuation and is already included in checkout.
`session.pool.fresh_connection` is numeric 1 for a new client and 0 for a
reused client. Checkout minus handoff is the interval until acquire and may
include connection setup. The pre-acquire interval, handoff interval, and
post-checkout remainder (`lookup duration - checkout`) are disjoint portions
of lookup time. The remainder includes query execution and result projection.
Event-loop activity can overlap any of these intervals, and database time can
overlap the lookup intervals. After checkout rejection,
handoff and fresh-connection values are unavailable and are omitted. Missing
measurements are not emitted; measured zero remains numeric zero.

- `session.lookup.duration_ms` covers the application lookup, including pool checkout.
- For a matching row, add `session.db.before_statement_ms` and
  `session.db.statement_elapsed_ms` to estimate the database time through row
  projection. The first interval runs from the transaction start to the latest
  command. On the standalone lookup it can include a wait during parsing or
  binding. Inside an explicit transaction it also includes earlier work. The
  second interval runs from the latest command to row projection. Neither
  identifies a particular wait. [PostgreSQL clocks](https://www.postgresql.org/docs/18/functions-datetime.html#FUNCTIONS-DATETIME-CURRENT)
  and [extended query protocol](https://www.postgresql.org/docs/18/protocol-flow.html#PROTOCOL-FLOW-EXT-QUERY)
- `session.event_loop.active_ms` covers all work on this Node.js event loop
  during the lookup. `session.event_loop.max_tick_lateness_ms` measures the
  largest observed delay beyond the 25 ms sampling interval, including the
  final gap. A large delay with short database timings points to a possible
  server pause. The intervals can overlap. [Node.js performance hooks](https://nodejs.org/api/perf_hooks.html)
  and [timer scheduling](https://nodejs.org/api/timers.html#scheduling-timers)

## Slow tRPC requests

The server writes at most one `trpc.slow_request` record per HTTP request
to `dofek-logs`. Count records per HTTP request. A batch can contain several
procedures. Several HTTP requests can share one trace. On a normal finish, a
request at 150 ms or more writes a record. A request that finishes in the
101–149 ms range writes one only when it contained at least one query
procedure. That query flag is a proxy for interactive work and includes
polling queries, and that query flag alone carries no visibility signal. A
mutation-only request under 150 ms writes no record on a normal finish.
Read these fields in `attributes.custom` when tracing skipped the request.
See [request-local timing](../packages/server/src/trpc-timing.ts).

- `totalMs` measures time from the HTTP request logger to response finish,
  or to connection close when `closedBeforeFinish` is present (below).
  Shared setup takes `contextMs`, including `sessionMs` for session lookup.
  `accessWindowMs` is present only when an authenticated session attempted
  access-window resolution. It measures that awaited call, including failures;
  zero is a measured zero-duration call. Compute remaining setup as
  `contextMs - sessionMs - accessWindowMs`. These sequential timers can differ
  by clock granularity and scheduling. The measurement does not establish
  visible wait or a speedup.
- If the connection closes before the response finishes, the server writes
  its one record at close instead, but only past 100 ms with at least one
  started query procedure. The close listener runs only while the response
  is unfinished and keeps the request trace context, so the record stays on
  the same trace. Fast requests and mutation-only requests write no
  early-close record, and an early-close record suppresses any later finish
  record for that request. `closedBeforeFinish: true` marks these records.
  They carry no `tailMs` because there is no finish time to measure a tail
  from, and a close-time gap must not be read as post-completion work.
  Parse `pendingProcedures` as JSON for query invocations still in flight
  at close, up to 32. Each entry gives `procedure` and `offsetMs` from
  request start, and repeated invocations of one name stay separate.
  `pendingOmittedCount`, present only when positive, counts started
  invocations still pending past the retained 32. An invocation leaves the
  pending list when it completes, so an overflow invocation that finishes
  before close no longer counts as pending. `procedures` keeps its usual
  meaning for invocations completed before close, and `pendingReadCount`
  still counts reads started but not yet recorded. See
  [`TrpcTiming.finish`](../packages/server/src/trpc-timing.ts) and
  [`traceProcedure`](../packages/server/src/trpc.ts). A `closedBeforeFinish`
  record proves the server saw the connection close before finishing the
  response and shows which queries were in flight then. It does not prove
  who closed the connection, why, or that a pending query caused the close.
- For a batch containing `sync.providers` and either
  `dailyMetrics.trends` or `dailyMetrics.hrvBaseline`, `transportMode` is the
  fixed `buffered` or `streamed` classification derived from tRPC request
  metadata. Compare each procedure's `offsetMs` and `durationMs` to see its
  interval and completion order. This reports server transport mode. It does
  not establish a client's render or individual UI wait.
- Parse `procedures` as JSON. Each entry gives the registered `procedure`,
  its `offsetMs` from request start, `durationMs` and `outcome`. Separate
  invocations of the same procedure name remain separate entries, listed
  in completion order. Compare intervals because calls can overlap. The
  first 32 completions appear and `omittedCount` counts the rest.
- A procedure entry can carry optional numeric `clickhouseReads` intervals
  recorded through the [limited ClickHouse store](../packages/server/src/repositories/limited-activity-sensor-store.ts).
  Read intervals are listed in completion order. Each interval has
  `offsetMs` from that procedure's start to enqueue, `waitMs` spent waiting
  for a limiter slot, and `postAdmissionMs`, the elapsed time from just
  before the delegate operation until it succeeds or fails.
  `postAdmissionMs` includes network, downstream processing, and parsing
  inside the delegate. It is not CPU time.
- At most 32 read intervals are retained across the whole request.
  `omittedReadCount`, present only when positive, counts intervals that
  had completed by the record snapshot but were not retained in the
  emitted procedures, including intervals on procedures omitted after the
  first 32 completions because those procedures do not appear.
- For each `sync.syncStatus` call, the [status handler](../packages/server/src/routers/sync.ts)
  measures the queue search (`lookupMs`), progress read (`progressMs`) and
  terminal cache invalidation (`invalidateMs`). It records `status` only
  after verifying ownership and reading the job state. A failed job can
  have a successful status check. The [timing serializer](../packages/server/src/trpc-timing.ts)
  places these fields under `syncStatus` and omits skipped steps.
  No identifiers, progress values or messages are added.
- A `sync.providers` entry has `providerCache.hit` and `providerCache.lookupMs`
  after its cache lookup completes. Resolver timing fields are absent on cache
  hits. On a miss, `syncProvidersTiming` reports registration, grouped reads,
  cooldown lookup, and per-read elapsed times. Individual stages are omitted
  when they did not run. These stages can overlap. Compare them with the
  procedure interval rather than summing them. They are recorded below the
  separate 500 ms `sync.providers.timing` log threshold too.
- `sync.activeSyncs` summaries may include a numeric `activeSyncs` object with
  `queueMs` and `progressMs`. `queueMs` covers parallel queue enumeration
  through completion. `progressMs` sums progress reads for owned jobs and is
  absent when there are no reads. Failed phases are measured too. Compare the
  sum of `queueMs` and `progressMs` with the procedure's `durationMs`. The
  remainder is other work, subject to rounding. These fields contain no job
  identifiers or progress data.
- Slow `calendar.weekListV2` summaries may include a `weekListV2` JSON object
  in `procedures`, with numeric stage durations from the
  [calendar repository](../packages/server/src/repositories/activities-calendar-repository.ts).
  `selectionMs` measures deduplication, sorting and page selection.
  `activeRowsMs` includes `visibilityMs`. Active rows and hidden rows run
  concurrently, as do the active and hidden grouping stages. Within
  `activeGroupsMs`, route previews, source locations (including a saved grade
  preference lookup only when map-pin details are needed), and log sessions
  run concurrently. `mapReadinessMs` follows those
  three enrichment steps. Durations overlap and should not be added to estimate
  request time. Fields for unrun hidden branches are omitted. No activity
  identifiers or input data are recorded.
- `pmc.chart` summaries may include a numeric `pmcChart` object with
  `parametersMs`, `countMs`, `activitiesMs`, `visibilityMs`, `powerMs`,
  `currentThresholdMs`, and `buildMs`. `activitiesMs` includes the first
  ClickHouse read. `powerMs` covers the
  PostgreSQL lookup and only the second ClickHouse read, with its corresponding
  [`clickhouseReads`](../packages/server/src/repositories/limited-activity-sensor-store.ts)
  intervals. These durations are request-local stage measurements. Read
  intervals can overlap and are not additive. No activity identifiers or
  query inputs are included.
- `mobileDashboard.dashboardV2` summaries may include a numeric
  `dashboardV2Read` object for the generic ClickHouse query. `queryOffsetMs`
  measures from procedure start to query dispatch. `queryMs` measures from the
  client query call until response headers arrive; it includes driver, server,
  and transport time. `clickHouseElapsedMs` is the server-side snapshot from
  `X-ClickHouse-Summary` and can overlap `queryMs`. `bodyAndJsonMs` measures
  waiting for and decoding the response body. `mapRowsMs` covers row
  validation. The object appears only when this procedure dispatches a query;
  missing summary values and phases that do not complete are omitted. The
  request timing may also include numeric `requestCreatedOffsetMs`,
  `socketAssignedOffsetMs`, `requestFinishedOffsetMs`, and `responseOffsetMs`,
  each measured from the start of that sensor query using Node's
  [`http.client.request.created` diagnostics channel](https://nodejs.org/api/diagnostics_channel.html#event-httpclientrequestcreated)
  and one-shot [`ClientRequest` events](https://nodejs.org/api/http.html#class-httpclientrequest).
  Compare adjacent offsets in event order to localize preparation, socket
  assignment, request sending, and response wait. `queryMs - responseOffsetMs`
  estimates driver continuation between the response event and query promise
  completion. The fields contain numbers only, with no SQL, parameters,
  headers, or rows.
  These are ongoing slow-request indicators for regressions in driver
  scheduling, connection, and response phases, independent of this incident.
  They remain fields in existing slow-request summaries emitted by the slow
  threshold; they add no logs and do not depend on sampling. They do not
  establish a visible client wait or a latency improvement.
- A coarse allowlisted `trainingScreen` request field can identify `training`,
  `activity-detail`, `hidden`, or `other` dispatch context for a streamed batch
  containing `activity.byId` and `pmc.chart` or `training.weeklyVolume`.
  `training` means the exact Training overview route, with an optional trailing
  slash. `activity-detail` means an activity route with one identifier segment.
  This hint contains no URL, parameter, or identifier and does not prove a
  refetch or visible wait. Compare aggregate PostHog
  `client_display_wait` observations for `training-chart` and
  `training-weekly-volume` above 100 ms. `waiting` means focused without usable
  data, `refresh` means focused with usable data, and `inactive` means unfocused.
  Focus changes can split an ongoing fetch. Do not join client events to
  individual server requests. See the [PMC repository](../packages/server/src/repositories/pmc-repository.ts),
  [tRPC request handler](../packages/server/src/trpc.ts),
  [web tRPC client](../packages/web/src/lib/trpc.ts),
  [Training route](../packages/web/src/routes/training/index.tsx), and
  [Training insights panel](../packages/web/src/components/TrainingInsightsPanel.tsx).
- `overviewScreen` is attached only to streamed batches containing the three
  Dashboard trend, baseline, and compute procedures, or the compute and findings
  pair. It preserves the visible `overview`/`other` and `hidden` classifications;
  `/sleep` can be classified as `sleep` for the compute and findings pair. The
  consent-gated `x-overview-demand` request header is a fixed four-character
  status vector in trends, baseline, compute, findings order. `w` means the
  query was visible and focused with no usable data at dispatch; `r` means
  usable data was present, including placeholder data; `-` means absent. The
  slow-request `procedures[]` entries expose this separately as
  `overviewDemand: "waiting"`, `"refresh"`, or absent, attached only to the
  matching unique procedure. It uses only local query operation
  context, so prefetches or unrelated observers do not supply state. These
  dispatch snapshots contain no query inputs or identifiers and do not prove
  that content was blocked. After rollout, compare multiple slow requests with
  per-procedure durations, resolver timing, and response tails; keep aggregate
  client display waits separate and do not join them to individual requests.
  See the
  [web tRPC client](../packages/web/src/lib/trpc.ts),
  [dashboard route](../packages/web/src/routes/dashboard.tsx), and
  [server timing](../packages/server/src/trpc-timing.ts).
- A `processingDemand` field is added only when one standalone
  `processing.status` call carries a valid client hint. `waiting` means the
  displayed query had no usable status and was loading at dispatch; `cached`
  means it had usable cached status, including background interval polls when
  the ready widget renders nothing. `cached` does not imply visible content or
  that a timer initiated the request. The web client sends the hint only for a
  visible document when PostHog capture is enabled.
  Missing or invalid values, hidden documents, opted-out capture, mixed batches,
  and unrelated procedures omit the field. Omission means the request had no
  accepted demand hint; it does not establish that no user waited. The field is
  present only on an existing slow-request record and does not establish user
  impact or a latency cause. See the [web tRPC client](../packages/web/src/lib/trpc.ts),
  [processing-status hook](../packages/web/src/hooks/useProcessingStatus.ts),
  and [server timing](../packages/server/src/trpc-timing.ts).
- `activity.route` may include numeric `activityRoute.identityResolutionMs`
  and `activityRoute.sensorWindowMs`, plus
  `activityRoute.joinedWindow: true` when it joined an existing shared window
  promise. The durations measure the caller's remaining
  wait for shared identity resolution and the owned visible sensor window,
  respectively. A caller joining after identity resolution has no identity
  duration. The intervals can overlap across procedures, and only elapsed
  durations are recorded. Use them to distinguish identity/window waiting
  from ClickHouse read timing. They do not establish that a screen was blocked
  or that a release improved page speed. Follow up with comparable post-release
  mixed-request samples and retained traces before attributing user impact.
- `activity.powerZones` may include numeric elapsed durations in
  `activityPowerZones`: `activityLookupMs` for the Postgres activity lookup
  and summary enrichment,
  `thresholdActivityMs` for the Postgres activity and dated FTP query,
  `normalizedPowerMs` for the ClickHouse normalized-power read,
  `activityWindowMs` for resolving the visible activity sensor window, and
  `zoneReadMs` for the ClickHouse power-zone read and mapping. A phase is
  omitted when its conditional work is skipped. Durations are recorded when
  the awaited phase completes or fails. They do not identify query contents,
  activity IDs, or health values. Compare their summed elapsed duration with
  the procedure duration. Each sequential phase includes its own
  `clickhouseReads` intervals, so compare those fields and never add them to
  the phase duration. Elapsed phase measurements can include synchronous work
  after an awaited operation and do not by themselves establish a user-visible
  delay or production improvement.
  See [activity power-zone instrumentation](../packages/server/src/routers/activity.ts),
  [threshold reads](../packages/server/src/repositories/cycling-threshold-repository.ts),
  and [request timing serialization](../packages/server/src/trpc-timing.ts).
- `climbing.volumeOverTime` may include numeric elapsed durations in
  `climbingVolumeOverTime`: `repositorySetupMs` covers repository creation,
  including grade preference loading, and `weeklyReadMs` covers the awaited
  volume query. These measure elapsed time, not SQL execution time alone.
  Missing fields indicate work was skipped or not reached after a failure.
  When both fields are present, `durationMs` minus their sum is an approximate
  residual for other procedure work and measurement overhead. A rejection still
  records the attempted stage duration. These fields do not establish user wait
  or user-visible delay. See
  [climbing volume instrumentation](../packages/server/src/routers/climbing.ts)
  and [request timing serialization](../packages/server/src/trpc-timing.ts).
- The record is a snapshot taken at HTTP response finish, or at connection
  close for a `closedBeforeFinish` record. It does not wait
  for reads that are still outstanding, and a read that completes after
  finish (or after close) adds no extra record. `pendingReadCount`, present only when
  positive, counts reads started but not yet recorded at finish. Pending
  reads are not counted as omitted.
- `tailMs` measures time from the last completion to response finish, or
  from the end of setup if no procedure completed. It excludes client delivery.
- On a normal finish, that tail can be split at the first `writeHead` entry.
  [`writeHead`](https://nodejs.org/api/http.html#responsewriteheadstatuscode-statusmessage-headers)
  may be explicit or implicit, including on the first write or `end`.
  [`finish`](https://nodejs.org/api/http.html#event-finish-1) is Node's response
  completion event.
  `beforeWriteHeadMs` measures from the last completion (or setup end) to the
  first entry. `writeHeadToFinishMs` measures from that entry to `finish`. Both
  timestamps have millisecond precision. A split appears only when the first
  entry falls inside the tail, endpoints included. If its timestamp is earlier
  than the final completion timestamp, the split is omitted. Timestamps in the
  same millisecond can tie. Missing timing also omits the split. A missing pair
  is inconclusive. Only the timestamp is retained. The hook runs before the
  underlying `writeHead`
  call. It does not measure when headers reach the network or when the client
  receives the response. This server-side split does not identify work in
  serialization or compression or attribute the gap to a cause.

Match `clickhouse.queue_wait` logs by `trace_id` in the same dataset.
Check `procedure` and `waitMs` to see which call waited for a slot.
Intervals can overlap each other and other waits, so never add overlapping
read or procedure durations together as elapsed time. Coalesced reads have
one acquisition by the owner read. Joining callers get no extra queue log
or read interval. Procedure time includes work outside the database.

After a release containing this instrumentation, check the 101–149 ms query
band for one record per candidate HTTP request. Compare each retained
interval with the matching `clickhouse.queue_wait` record by trace and
procedure. Confirm that mutation-only requests in that band produce no
record and that requests finishing at 150 ms or more produce one. When both
fields are present, check that they are numeric and add up to `tailMs`. For
early closes, filter on
`closedBeforeFinish` and confirm at most one record per HTTP request,
`totalMs` measured at close, no `tailMs` or phase fields, and any queries
still in flight under `pendingProcedures`.

For `calendar.activityOverview`, match queue `stage` values `totals` and
`types` to the stage timings where available. Compare `waitMs` with the
matching stage time. Visibility uses Postgres. Only the acquiring read gets
a queue log. Coalesced and unlabeled reads cannot be split by stage. Match
within the same trace and procedure. A repeated stage may be ambiguous.

After a committed [activity merge](../packages/server/src/routers/activity.ts),
compare `activity.merge.timing` with `trpc.slow_request` on the same trace.
The application adds only numeric durations to the existing log. In
`attributes.custom`, `transactionEntryMs` includes connection acquisition and
`BEGIN`, ending before fence SQL. `fenceMs` measures from transaction entry to
the merge operation after the account-erasure fence. `groupLockMs` includes
repository setup and the merge lock query. `visibleSelectionMs`, `membersMs`, `writesMs`,
and `aliasesMs` attribute their repository stages. `decisionMs` covers mixed-type
preview or same-type stored decisions.
`completionMs` measures from completion of alias work through transaction
resolution. `transactionMs` independently measures the full transaction,
including entry, fence, repository work, and commit. `refreshSchedulingMs`
measures cache invalidation and scheduling, even if scheduling times out. The
server does not wait for the worker to finish. The record contains no activity
identifiers or raw data. Transaction stage durations are rounded independently
and exclude `refreshSchedulingMs`, so their sum may differ from `transactionMs`.

### Correlating timed Sleep and Overview reads

Timed `sleep.lateWorkouts`, `recovery.sleepAnalytics`,
`recovery.sleepConsistency`, and `sleep.stagesByDate` entries, and
`mobileDashboard.dashboardV2` reads, can include `clickhouseReads[].queryId`.
It matches ClickHouse's `query_id` for the owning read. Coalesced callers
share that read and do not create another interval. The request-wide timing
record retains at most 32 read intervals.

For `sleep.lateWorkouts`, timing attribution remains provisional until the
matched database `query_duration_ms` is compared with the read's
`postAdmissionMs`. A large gap can be time outside the database, including
transport or client decoding. Do not infer a speed change from this
correlation.

When requested, the optional duration read in `dailyMetrics.trends` also
includes `clickhouseReads[].queryId`. The matching numeric
`dailyMetricsTrends.sleepDurationRead`
phases appear only when the duration query was dispatched. `queryOffsetMs`
measures from procedure start to dispatch. `queryMs` runs from the client query
call until response headers arrive and includes driver, server, and transport
time. `clickHouseElapsedMs` is the server-side snapshot from
`X-ClickHouse-Summary` and can overlap `queryMs`. `bodyAndJsonMs` measures
waiting for and decoding the response body, and `mapRowsMs` covers row
validation. These header and phase semantics match `mobileDashboard.dashboardV2`.
The [daily metrics trends router](../packages/server/src/routers/daily-metrics.ts)
scopes this correlation to the owning timed optional duration read.

The same `dailyMetrics.trends` timing also reports `trendsSourceMs` for source
CTE preparation (including a sensor-store read when used) and `trendsQueryMs`
for the final PostgreSQL repository read, plus an optional
`trendsPostgresRead` with numeric pool dispatch, checkout, pool counts, and
held-client durations. `heldMs` includes the driver round trip through client
release. It is not PostgreSQL execution time. Its `dispatchOffsetMs` is
relative to the final query stage. The procedure-level dispatch offset has a
different reference point.
These fields appear only when the scoped read was recorded.
`insights.findings.timing` has corresponding
`healthStatusTrendsSourceMs`, `healthStatusTrendsQueryMs`, and
`healthStatusTrendsPostgresRead` fields. Compare the intervals to classify
queueing versus the rest of the read; overlap and round-trip duration do not
establish SQL execution cost or a speedup.

Use exact ID equality and the event day of completion in the ClickHouse server
timezone. Keep the lookup diagnostic only and do not inspect or export raw SQL,
query parameters, or result rows.

```sql
SELECT
    type,
    query_id,
    event_time,
    query_duration_ms,
    ProfileEvents['QueryAnalysisMicroseconds'] / 1000 AS analysis_ms,
    ProfileEvents['SynchronousReadWaitMicroseconds'] / 1000 AS synchronous_read_wait_ms,
    arrayCount(table -> startsWith(table, '_temporary'), tables) AS temporary_table_count
FROM system.query_log
WHERE query_id = {read_id:String}
  AND event_date = {event_day:Date}
  AND type IN ('QueryFinish', 'ExceptionBeforeStart', 'ExceptionWhileProcessing')
```

Compare analysis and synchronous read wait separately. Synchronous read wait
is not total read cost. Some failed reads may have no query-log entry.
The [ClickHouse JavaScript client documentation](https://clickhouse.com/docs/integrations/javascript)
describes query options, and the [query log reference](https://clickhouse.com/docs/operations/system-tables/query_log)
describes retained query metadata.

### Activity Detail chart reads

The server emits one `activity.chart_read` log for each attempted final chart store read in
`activity.stream`, `activity.hrZones`, and `activity.heartRateContext`. Each record carries
`procedure` and `durationMs` for the interval from immediately before the awaited read until it
resolves or rejects. The duration includes queue wait and result decoding. A failed read is logged and
still rejects unchanged. Source discovery runs outside the timer. No source means no context read.
[Chart read helper](../packages/server/src/repositories/activity-chart-read-timing.ts) · [Stream and zone reads](../packages/server/src/repositories/activity-sensor-repository.ts) · [Context read](../packages/server/src/repositories/activity-heart-rate-context.ts)

The `activity.stream` and `activity.heartRateContext` reads share `getStream`, which adds optional
numeric `queryMs`, `bodyAndJsonMs`, `mapRowsMs`, and `clickHouseElapsedMs` fields. `activity.hrZones`
also reports the bounded `zoneReadKind` (`default` or `sourceSpecific`) and the same optional timing
fields. `sourceSpecific` means a source ID was supplied; either client may send the catalogue's
preselected source by default, so it does not identify a manual user choice. `queryMs` runs from the client query call until response
headers arrive, so it includes driver, server, and transport time. `bodyAndJsonMs` measures waiting
for and decoding the JSON body. `mapRowsMs` covers row validation and timestamp normalization.
`clickHouseElapsedMs` comes from the `elapsed_ns` value in ClickHouse's `X-ClickHouse-Summary`
response header, captured with the response headers. It is a server-side snapshot that can overlap
`queryMs` and need not represent the full query execution. Malformed, missing, or unsafe summary
values are omitted. These measurements cannot isolate network time or CPU time and do not establish
a visible client wait. Only completed phases are logged when a read fails. See [ClickHouse HTTP
interface](https://clickhouse.com/docs/interfaces/http), [stream implementation](../packages/server/src/repositories/clickhouse-activity-sensor-store.ts), and [timing field scope](../packages/server/src/repositories/activity-chart-read-timing.ts).

```apl
['dofek-logs']
| where _time > ago(1d)
| where ['service.name'] == 'dofek-web'
| where body startswith 'activity.chart_read'
| project _time, trace_id,
    procedure = tostring(['attributes.custom']['procedure']),
    duration_ms = todouble(['attributes.custom']['durationMs']),
    query_ms = todouble(['attributes.custom']['queryMs']),
    body_and_json_ms = todouble(['attributes.custom']['bodyAndJsonMs']),
    map_rows_ms = todouble(['attributes.custom']['mapRowsMs']),
    clickhouse_elapsed_ms = todouble(['attributes.custom']['clickHouseElapsedMs']),
    zone_read_kind = tostring(['attributes.custom']['zoneReadKind'])
| sort by _time asc
```

Match each record by `trace_id` and `procedure` against the parsed `trpc.slow_request` summary
and the queue attribution in [#3712](https://github.com/Asherlc/dofek/pull/3712). Subtract a queue
wait from a chart read duration only when that wait is uniquely matched to that read. Context
source discovery can also queue before the timer starts. Coalesced reads share one queue
acquisition.

A missing record is inconclusive. It may reflect a cache hit or a denied request before the store
read, an older serving build, or missing logs.

## Traefik server-error access logs

Traefik sends only `500`–`599` access-log records as OTLP logs to `dofek-logs`
through the unsampled `logs/app` pipeline. All fields and headers default to
`drop`, so no path, host, client identity, header, or query string is exported.
The collector moves the retained fields into `attributes.custom`; `StartUTC` and
`Duration` are integer nanoseconds. Configuration:
[Traefik access logs](https://doc.traefik.io/traefik/observability/access-logs/),
[collector config](../deploy/otel-collector-config.yaml).

```apl
['dofek-logs']
| where _time > ago(1h)
| where ['service.name'] == 'traefik'
| project _time,
    router = tostring(['attributes.custom']['RouterName']),
    service = tostring(['attributes.custom']['ServiceName']),
    method = tostring(['attributes.custom']['RequestMethod']),
    status = toint(['attributes.custom']['DownstreamStatus']),
    origin_status = toint(['attributes.custom']['OriginStatus']),
    duration_ms = todouble(['attributes.custom']['Duration']) / 1000000.0
| sort by _time desc
| limit 100
```

Because only `5xx` records are exported, an empty result does not prove the
export is healthy; confirm the path with a deliberate `5xx` during acceptance.
`RequestPath` is intentionally absent, so Sentry is the source for the failing
endpoint.

`DownstreamStatus` is the response Traefik sent to the client. `OriginStatus`
is captured around the service handler; a nonzero value can also be a `502` or
`504` generated by Traefik after a connection failure or timeout. Corroborate it
with proxy diagnostics and backend logs before attributing the response to the
backend. Zero means no upstream HTTP response was recorded and does not identify
a specific cause. Service fields can be absent when no backend was selected.
See the [Traefik 3.6.25 field middleware](https://raw.githubusercontent.com/traefik/traefik/v3.6.25/pkg/middlewares/accesslog/field_middleware.go)
and [proxy error handler](https://raw.githubusercontent.com/traefik/traefik/v3.6.25/pkg/proxy/httputil/proxy.go).

## Traefik request counts

Traefik exports native OTLP metrics over HTTP to
`http://collector:4318/v1/metrics`. The collector forwards
`traefik_router_requests_total` to `dofek-host-metrics`. Its Traefik filter
keeps only that counter, which avoids creating metric series from incoming
Host headers used by the HTTP duration histogram.
[Traefik metric labels](https://doc.traefik.io/traefik/v3.6/reference/install-configuration/observability/metrics/#router-metrics)
· [HTTP duration source](https://github.com/traefik/traefik/blob/v3.6.25/pkg/middlewares/observability/semconv.go#L59-L74)
· [Collector filter](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.165.0/processor/filterprocessor/README.md).

In Axiom Metrics Builder, select `dofek-host-metrics` and
`traefik_router_requests_total`. Use `align` with `prom::rate` to see how fast
the cumulative counter changes over the selected window. Filter by
`router="web-unavailable@file"` and `code="503"` for outage responses.
`router="web@swarm"` shows requests handled by the regular web router. These
counters measure traffic that reaches Traefik. An outage without matching
requests can leave no series for that window.
[Axiom Metrics Builder](https://axiom.co/docs/query-data/explore#query-metrics).

## Post-deploy acceptance

- Traefik errors: drive one request that returns `5xx`; within one collector
  batch (5 seconds) plus ingestion delay, `dofek-logs` has a
  `service.name=traefik` record whose `attributes.custom` lacks the path,
  client address, host, and headers.
- An empty result alone cannot distinguish no matching server errors from a
  delivery/query problem, even after acceptance. Check exporter diagnostics and
  the query window; when needed, verify delivery with an approved deliberate
  `5xx`.

## Field-limit investigation

Count schema fields rather than distinct field values. Start with `getschema`,
then read dataset metadata and map configuration through the documented
[dataset API](https://axiom.co/docs/restapi/endpoints/getDataset),
[field API](https://axiom.co/docs/restapi/endpoints/getFieldsForDataset), and
[map-field API](https://axiom.co/docs/restapi/endpoints/getMapFields). Use an
authorized account; the ingestion token may not have dataset-read permissions.
Keep credentials out of terminal output.

Check all ingestion paths, including mobile's direct OTLP exporter. Inspect
collector logs for rejected records and distinguish field-limit failures from
other partial-success responses. Verify a schema change with synthetic events
containing distinct attribute keys: both keys must remain queryable inside
`attributes.custom`, without adding corresponding flattened schema fields.

Grouping affects future ingestion from updated exporters. It does not collapse
historical flattened fields. Logs from older exporters use paths such as
`['attributes.operation']`; updated exporters use
`['attributes.custom']['operation']`. Historical traces remain in `dofek-logs`
until their retention period ends. Dated incident queries intentionally retain their
original paths: [map and flattened field behavior](https://axiom.co/docs/apl/data-types/map-fields#map-fields-and-flattened-fields).

Vacuum only when dataset metadata reports reclaimable fields. Vacuum removes
fields that no longer occur in retained events; it does not rewrite retained
data. Deleting fields makes historical values inaccessible, so field deletion
is not part of this procedure:
[vacuuming and field deletion](https://axiom.co/docs/reference/datasets#vacuum-fields).

Collector changes must use a new Swarm config-object version and the normal
validated deployment workflow. Swarm config objects are immutable:
[Docker configs](https://docs.docker.com/engine/swarm/configs/),
[deployment procedure](../deploy/README.md).

## Slow Overview nutrition reads

Filter `dofek-logs` for `insights.nutrition_read`. The flat numeric fields
`dispatchOffsetMs`, `checkoutMs`, `heldMs`, `idleCount`, and `waitingCount`
describe the main nutrition read. `dispatchOffsetMs` runs from read entry until
pool checkout dispatch. `checkoutMs` runs from dispatch until the pool callback,
including a failed checkout. `heldMs` runs from client assignment through
release and can include driver and server work. It can be absent when checkout
fails or release has not completed. `idleCount` and `waitingCount` are pool
snapshots at dispatch.

`databaseDurationMs` is the query's server-reported elapsed time from
transaction start to `clock_timestamp()` and overlaps `heldMs`. Do not add the
two. Subtract `dispatchOffsetMs`, `checkoutMs`, and `heldMs` from `durationMs`
for an approximate remainder that can include scheduling and validation.
`heldMs` minus `databaseDurationMs` includes driver, transfer, and server tail.
Neither remainder proves a particular cause.

After a read remains pending for 750 ms, the repository attempts one
nonblocking snapshot only when the pool has an idle connection and no queued
requests ([pool counters](https://node-postgres.com/apis/pool)). The bounded
`postgresWaitCategory` is emitted only on success when the unrounded
`databaseDurationMs` is at least 750 ms; values are `lock`, `io`, `lwlock`,
`other_wait`, `no_reported_wait`, `unmatched`, and `unavailable`. `unavailable`
includes skipped attempts, a still-pending probe, and probe failure. The
snapshot matches the read by backend PID and transaction start; those
identifiers are not emitted. A `no_reported_wait` result does not prove CPU
execution, and a snapshot can miss a transient wait. `pg_stat_activity` is a
point-in-time view, not a historical wait profile
([official documentation](https://www.postgresql.org/docs/current/monitoring-stats.html#MONITORING-PG-STAT-ACTIVITY-VIEW)).

After release, inspect several slow events and compare the category with the
query duration and request completion. Treat categories as a point-in-time
diagnostic; use database traces or query plans to establish execution cost.

## Connected provider and processing reads

For slow cache misses to `sync.providers`, `sync.logs`, `providerDetail.logs`,
`processing.status`, and `processing.alerts`, the procedure record can include
`postgresReads` and `eventLoop`. `dailyMetrics.hrvBaseline` also includes those
fields and a numeric `baselineRowProcessingMs`. This measures from completion
of the database execute call through row schema mapping and requested-date
filtering. A `postgresReads` item contains numeric
`dispatchOffsetMs`, `checkoutMs`, `heldMs`, `idleCount`, and `waitingCount`. At
most eight records are retained per procedure in dispatch order.
`dispatchOffsetMs` is relative to cache-miss resolver start. The pool counts are
sampled at dispatch. `checkoutMs` is elapsed time from dispatch until the
callback, including a failed checkout. It alone does not prove a client was
acquired. `heldMs` is the driver's client-use interval through release, not pure
SQL execution time. An absent `heldMs` can mean no client was acquired or that
release happened after the response snapshot. Concurrent checkout and release
intervals can overlap, and scheduling can delay callbacks. Do not sum these
durations as elapsed request time or attribute them to SQL alone.
`eventLoop` contains `durationMs`, `activeMs`, and `maxTickLatenessMs` sampled
during the resolver miss. Cache hits and other procedures do not receive these
measurements. The baseline row-processing duration does not include pool or
driver time. See the node-postgres [Pool client acquisition and release
contract](https://node-postgres.com/apis/pool#releasing-clients).

Compare checkout delays and pool counts with resolver duration, then compare
the overlapping intervals with the event-loop sample. These fields do not
isolate database execution, establish a cause, or prove a speedup. Missing
values mean the stage was not recorded or the slow-request snapshot occurred
before it completed.
Records contain numeric timing and pool state only; they omit SQL, parameters,
rows, client identities, and errors.
