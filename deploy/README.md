# Infrastructure and Deployment

Infrastructure-as-code and deployment configuration for Dofek.

Kafka serves the production ingest log with upstream Aiven tiered storage to
Cloudflare R2. A November 12 broker audit observed remote storage enabled on all
six metric-stream topics and successful copy/delete operations in its bounded
log sample; it does not establish an exact activation date. The subsequent
canonical release applied explicit local-retention limits, and fresh consumers
read remote-only offsets after native local eviction. See the
[production observation](kafka/retention-policy.md#production-observation-november-12-november-13-utc)
and [topic policy](kafka/topic-policy.json). The old Redpanda contents
were retired on November 12 after archive-range verification; its original
directory and read-only worker mount remain. Existing service/environment names retain their
legacy Redpanda spelling. Shared application deployment and old-data retirement
retain their own review boundaries.

## Architecture

Dofek production is deployed as a **single-node Docker Swarm** stack on an
Oracle Cloud Infrastructure (OCI) Ampere A1 host, with **Cloudflare** for DNS,
R2 storage, and CDN. Hetzner-backed production, staging, and PR review-app
infrastructure has been retired.

- **Compute**: Production runs on an OCI Ampere A1 ARM64 host provisioned by `deploy/oracle-free/` and addressed through the `ORACLE_SERVER_HOST` GitHub Actions variable. The server runs `dockerd` initialized as a single-node swarm manager and has no deploy scripts or secrets on disk.
- **Storage**:
  - **PostgreSQL**: Managed via TimescaleDB with PostGIS enabled for geospatial metric data.
  - **ClickHouse**: Runs in the swarm as the stored analytics read-model service for heavy activity stream reads. The raw `metric_stream` copy is populated by the Kafka ClickHouse sink for Kafka-first sources and remains compatible with tracked ClickHouse migrations and chunk-range backfills. See [docs/clickhouse-metric-stream.md](../docs/clickhouse-metric-stream.md).
  - **Kafka**: Runs internally in the swarm as the hot ingest log for high-volume `metric_stream` events. Separate legacy, live, and history ClickHouse sink services consume their designated topics, and matching Redpanda Connect services archive them to R2. Use the current [phase-1 route/command record](kafka/operator-proposal.md); the [legacy route contract](../docs/metric-stream-redpanda-r2-runbook.md#required-services) explains the retained service names.
  - **PeerDB**: Runs internally in the swarm as the Postgres-to-ClickHouse CDC service for lower-volume raw fitness tables into `postgres_fitness.*`.
  - **Volume**: Production uses the OCI data volume mounted at `/mnt/dofek-data`.
  - **DB data path**: The `db` service bind-mounts Postgres data to `/mnt/dofek-data/postgres`.
  - **Operational UI state**: Databasus remains enabled because it owns the
    PostgreSQL backup schedule. CloudBeaver and the other optional management
    UIs are scaled to zero by the Oracle production override. The explicitly
    enabled [Pipedash dashboard](pipedash/README.md) uses its own named volume
    for SQLite state and saved workflow views.
  - **S3 (R2)**: Cloudflare R2 buckets for training data
    (`dofek-training-data`), private direct file imports (`dofek-imports`), web
    build assets (`dofek-web-assets`), OTA updates (`dofek-ota-releases`), Storybook
    (`dofek-storybook`), scheduled PostgreSQL backups
    (`dofek-db-backups`), and the durable metric-stream archive
    (`dofek-metric-stream-archive`).
- **Networking**:
  - **Firewall**: OCI security lists allow production SSH/HTTP/HTTPS.
  - **DNS**: Cloudflare manages multiple zones: `dofek.fit`, `dofek.live`, and subdomains on `asherlc.com`.
  - **Reverse Proxy**: Traefik handles SSL termination via Let's Encrypt (DNS-01 challenge) and routes traffic based on `Host()` rules declared in `deploy.labels` on each swarm service. Traefik's `providers.swarm` watches the Docker API for service changes.
- **Observability**:
  - **OpenTelemetry**: `otel-collector` gathers traces, logs, and metrics.
  - **Axiom**: Primary destination for structured logs and metrics via OTLP.
  - **Sentry**: Receives application errors only from `web` and `worker`
    deployments whose explicit `DEPLOY_ENVIRONMENT` is `prod` or `production`.
    Local processes do not initialize Sentry even if they inherit a DSN. The
    SDK sends the explicit `production` environment value documented in
    [Sentry's Node configuration options](https://docs.sentry.io/platforms/javascript/guides/node/configuration/options/).
    Production images also set `SENTRY_RELEASE` to the full source commit SHA,
    matching the release used by the browser build. After the complete Swarm
    rollout converges, the deploy workflow records that release as deployed to
    `production` for both `dofek-web` and `dofek-server`; Sentry treats a deploy
    as an environment-specific instance of a release, and requires the release
    identifier to match the SDK event:
    [Sentry Release Action](https://github.com/getsentry/action-release#usage),
    [Create a Deploy API](https://docs.sentry.io/api/releases/create-a-deploy/).
  - **Netdata**: Defined in the base stack but disabled by the Oracle
    production override. Host and application telemetry must be inspected
    through the active collector/Axiom path or direct diagnostics.
- **Secrets**: Managed via **Infisical**. CI logs in with OIDC machine identity, renders `.github/templates/infisical-dotenv.tmpl` via `infisical export --template`, and writes a temporary environment-specific `.env.<env>` file on the runner for `docker stack deploy`. The server never stores secrets on disk.

## AWS capacity options

Pricing and limits checked November 23, 2026.

- **EC2 Graviton** can run the existing [ARM64 production image](../.github/workflows/build-docker.yml).
  The `t4g.small` has 2 vCPUs, 2 GiB RAM, and credit-based CPU bursts. AWS includes up to
  750 instance hours per month through December 31, 2026, across eligible
  regions including Frankfurt. Budget separately for EBS, public IPv4, and
  surplus CPU credits. A pilot with one Kafka-to-R2 archive consumer can
  measure consumer lag, CPU credits, and transfer before committing to a host
  at its post-trial price. [T4g specs](https://aws.amazon.com/ec2/instance-types/t4/),
  [trial terms](https://aws.amazon.com/ec2/faqs/), [EBS pricing](https://aws.amazon.com/ebs/pricing/),
  [IPv4 pricing](https://aws.amazon.com/vpc/pricing/#Public_IP_Address).
- **Lambda Event Functions with EventBridge Scheduler** fit external checks
  and bounded jobs that can finish within the 30-minute on-demand invocation
  limit. Lambda's recurring free tier includes 1 million requests and 400,000
  GB-seconds per month. EventBridge Scheduler includes 14 million invocations
  per month. [Lambda pricing](https://aws.amazon.com/lambda/pricing/),
  [invocation timeout](https://docs.aws.amazon.com/lambda/latest/dg/configuration-timeout.html),
  [Scheduler pricing](https://aws.amazon.com/eventbridge/pricing/).

## Implementation Details

### Terraform (`*.tf`)

- `oracle-free/`: Separate Terraform root for the OCI production host. The reserved public IP is copied into the `ORACLE_SERVER_HOST` GitHub Actions variable and into the main `deploy/` root as `var.oracle_server_host`.
- `dns.tf`: Configures Cloudflare DNS records. Root domains (`dofek.fit`,
  `dofek.live`) are proxied (CDN enabled). DNS records for management
  subdomains still exist. Databasus remains active for backup operations; the
  other management services are disabled in Oracle production.
- `storage.tf`: Manages Cloudflare R2 buckets, lifecycle rules, the `assets.dofek.fit` bucket-level custom domain, and the CORS policy required for browser module loads from that cross-origin asset hostname. Cloudflare documents R2 custom domains as bucket-level domain bindings, not ordinary origin `CNAME` records, and documents that custom domains return CORS headers only when the bucket has a matching CORS policy: https://developers.cloudflare.com/r2/buckets/public-buckets/#custom-domains and https://developers.cloudflare.com/r2/buckets/cors/#use-cors-with-a-custom-domain. The `storybook.dofek.fit` custom domain is still configured manually in the Cloudflare dashboard.
  It also manages the private `dofek-imports` bucket. Its CORS policy permits only
  production application origins to make `PUT` requests and exposes `ETag` for
  multipart completion. Raw objects expire after seven days and incomplete
  multipart uploads after one day. Cloudflare's presigned URL flow still requires
  bucket CORS for browsers: https://developers.cloudflare.com/r2/buckets/cors/#use-cors-with-a-presigned-url.
  The `assets.dofek.fit` custom domain was first restored manually during the
  2026-07-10 production incident, so the first Terraform apply after this
  resource was added must either import/adopt that existing Cloudflare object if
  the provider supports it or remove and recreate it in a controlled apply;
  creating the same R2 custom domain twice returns Cloudflare error `10052`
  (`Domain already in use`).

### Server Configuration (`server/`)

- `cloud-init.yml`: Installs Docker CE, configures Docker log rotation (10m, 3 files), and idempotently runs `docker swarm init`. No deploy helpers, no Infisical CLI.

### Swarm Stack (`docker-compose.yml` + `stack.oracle.yml`)

- `docker-compose.yml` defines the complete application, storage, ingest, PeerDB,
  Temporal, observability, OTA, and optional management-service topology.
  Production always applies `stack.oracle.yml` on top of it.
- Dependabot checks the base manifest weekly with a seven-day cooldown. Keep
  its Compose-style filename so Dependabot can discover image references;
  its [Compose file fetcher](https://github.com/dependabot/dependabot-core/blob/main/docker/lib/dependabot/docker_compose/file_fetcher.rb)
  does not recognize `stack.yml`. Application images remain resolved by the
  release workflow through `APP_IMAGE`.
- The [deployment workflow](../.github/workflows/deploy-web-stack.yml) resolves
  Kafka's requested immutable image from the base manifest with the existing
  [image reader](../scripts/stack-service-image.ts). Pre-apply readiness and
  topic probes use the running broker image; post-apply verification and topic
  policy updates use the requested image, so image updates need no duplicated
  workflow digest edits.
- Traefik consumes the swarm provider and routes traffic from labels declared on stack services.
- Zero-downtime updates for `web` and `worker` are configured via `deploy.update_config` (`order: start-first`, `failure_action: rollback`, healthcheck-gated `monitor` window).
- Web startup checks Postgres, ClickHouse, and queue readiness before opening
  its listening socket. Swarm then uses `/healthz` to check process liveness,
  while `/readyz` continues to report dependency readiness. Existing tasks
  can serve unaffected routes during a database restart.
  [Server startup](../packages/server/src/index.ts) and
  [Docker healthchecks](https://docs.docker.com/reference/dockerfile/#healthcheck).
- The BullMQ worker has a 30-minute stop grace period. BullMQ's graceful `Worker.close()` stops accepting new jobs and waits for active jobs, while Docker otherwise sends `SIGKILL` after a 10-second default. Provider HTTP calls have a shared two-minute deadline, and provider-data deletion advances through one durable 1,000-row continuation job per batch, so the grace period covers bounded work instead of masking unbounded requests or multi-hour loops. The initial rollout convergence deadline is 35 minutes so CI can observe the full graceful-drain result. See [BullMQ graceful shutdown](https://docs.bullmq.io/guide/workers/graceful-shutdown), [Docker `stop_grace_period`](https://docs.docker.com/reference/compose-file/services/#stop_grace_period), and [Node.js `AbortSignal.timeout()`](https://nodejs.org/api/globals.html#static-method-abortsignaltimeoutdelay).
- Analytics uses the same 30-minute stop grace so its existing consumer shutdown
  can finish the active dbt/projector cycle and release publication ownership.
  The migration quiescence gate already waits up to 35 minutes; neither that
  deadline nor query/health limits are extended. A forced termination or unknown
  request outcome still requires verified recovery. See the
  [consumer drain](../src/analytics-refresh-queue.ts),
  [quiescence gate](../scripts/wait-migration-quiescence.ts), and Docker's
  [stop-grace behavior](https://docs.docker.com/reference/compose-file/services/#stop_grace_period).
  A grace-period change protects newly created tasks; it does not change an
  existing task's immutable specification. Before the first rollout, establish
  that the old task has no active build, or complete a controlled drain before
  replacing it. Inspect the replacement task's `Spec.ContainerSpec.StopGracePeriod`
  and require `1800000000000` nanoseconds before admitting a recovered build.
  Keep abandoned ownership blocked until executor and request termination are
  verified. See SwarmKit's [task model](https://github.com/moby/swarmkit/blob/master/design/task_model.md)
  and the [verified recovery record](../docs/incidents/2026-11-10-sentry-remediation.md#analytics-recovery-and-prevention).
- The anchored metric-stream ClickHouse sink gives both live and history
  consumers a 30-minute stop grace. Shutdown requests mark readiness unavailable,
  then KafkaJS `consumer.stop()` drains the active `eachBatch` callback before
  the sink closes its database and ClickHouse connections. KafkaJS leaves
  offsets unresolved when `eachBatch` fails. The sink resolves offsets only
  after `handleEvents` succeeds in
  [`redpanda-consumer.ts`](../src/metric-stream/redpanda-consumer.ts); see
  KafkaJS's [consumer batch processing guide](https://kafka.js.org/docs/consuming)
  and Docker's [`stop_grace_period`](https://docs.docker.com/reference/compose-file/services/#stop_grace_period).
  Existing Swarm tasks retain their old stop-grace specification, so before the
  first rollout verify the old sink task has no active owned publication or
  perform a controlled drain before replacement. If a hard kill or unknown
  request outcome occurs, keep publication ownership blocked until Kafka and
  ClickHouse state are verified through the separate recovery gate; the new
  grace period does not establish recovery evidence.
- The worker healthcheck calls the worker process's loopback-only `/readyz` endpoint on port 3001. That endpoint verifies every existing BullMQ Worker's running state and Redis clients; the healthcheck must not start a second Node runtime or construct fresh queue clients inside the worker's 512 MiB cgroup. See the [Docker healthcheck reference](https://docs.docker.com/reference/compose-file/services/#healthcheck) and [BullMQ Worker API](https://api.docs.bullmq.io/classes/v5.Worker.html).
- The `default` overlay network is declared `attachable: true` so CI can run one-shot migration containers on it from a remote Docker context.
- The `db` service has a 2 GiB container memory limit to prevent one PostgreSQL workload from exhausting the single-node host. If it hits that limit, treat it as a query/workload incident rather than increasing the cap by default.
- PostgreSQL runs `timescale/timescaledb-ha:pg18.3-ts2.26.4-all` so TimescaleDB and PostGIS are both available. It is configured with `max_connections=40`, `work_mem=4MB`, `maintenance_work_mem=64MB`, `max_locks_per_transaction=4096` for large Timescale chunk scans, and logical replication settings needed by ClickHouse change-data capture. Production keeps six logical slots/senders and caps each slot at 64 GiB of retained WAL so PeerDB has recovery headroom without allowing an inactive slot to retain unbounded WAL.
- ClickHouse runs the pinned `26.6.1.1193-alpine` stable image with a 13 GiB container memory limit, a 1.5 CPU Swarm limit, and a checked-in `clickhouse_memory_limits_13g` profile with a 13 GiB `max_server_memory_usage` cap so large analytics queries fail or throttle inside ClickHouse instead of triggering host-level OOM kills or CPU-starving SSH/Docker on the single-node host. Version 26.6 is required for the provider-deletion live-candidate projection to stop an ordered read at its batch limit; ClickHouse 26.3 selected the same projection but read the provider's entire qualifying range. The pinned release is published by ClickHouse: <https://github.com/ClickHouse/ClickHouse/releases/tag/v26.6.1.1193-stable>. Docker defines `deploy.resources.limits.cpus` as the maximum CPU allocation: <https://docs.docker.com/reference/compose-file/deploy/#cpus>. The service also loads checked-in server profile settings from `deploy/clickhouse/users.d/` and server settings from `deploy/clickhouse/config.d/`; the production stack mounts these as Docker Swarm configs so app-managed geospatial `Nullable(Point)` columns, bounded memory, and seven-day system-log TTL retention work without manual server changes. Docker Swarm config contents are immutable, so changing a checked-in config file must also rotate the config key in `deploy/docker-compose.yml` (for example `clickhouse_memory_limits_13g`) instead of reusing the same config name with new contents.
- The default ClickHouse profile cancels read-only HTTP queries when their client disconnects and applies a four-minute elapsed-time ceiling to every query. This keeps a timed-out web/dbt client from leaving server work alive across later retry cycles; ClickHouse documents both [`cancel_http_readonly_queries_on_client_close`](https://clickhouse.com/docs/operations/settings/settings#cancel_http_readonly_queries_on_client_close) and the elapsed-time behavior controlled by [`max_execution_time`](https://clickhouse.com/docs/operations/settings/settings#max_execution_time) with `timeout_before_checking_execution_speed=0`.
- All production entrypoint modes that run dbt build the ordered activity and sleep/dashboard model groups with `--threads 1` to avoid concurrent or unsafe ClickHouse model builds on the single-node host. `analytics-worker` also has a 0.5 CPU Swarm limit and currently runs the dbt-native microbatched `sensor_scalar_sample` and `deduped_sensor` models plus the dirty-keyed dashboard and cycling serving models every 15 minutes. `analytics.activity_summary` is served from the incremental `analytics.activity_summary_rows` table through a thin view; `analytics.cycling_activity` and `analytics.daily_cycling` serve the cycling page; and `analytics.daily_recovery`, `analytics.daily_strain`, and `analytics.daily_sleep` serve dashboard recovery, strain, and sleep reads. After both dbt groups succeed, the analytics worker sequentially refreshes every live app query cache key registered in Redis, preserving the previous cached value unless recomputation succeeds. The worker's loopback `/readyz` endpoint exposes the current step, last failure, and last successful cycle; Swarm probes that endpoint instead of process liveness. A first-cycle failure is unhealthy immediately. While idle, a previous success becomes unhealthy when its age exceeds the configured build interval plus retry delay; while a cycle is running, that same budget is measured from the current cycle's start so the normal interval does not consume its execution watchdog. Failed model builds and cache refreshes are captured by Sentry with their failing step before entering the bounded retry path, so retries remain recovery rather than the health signal. Docker documents healthcheck exit-status behavior, dbt documents `build` as running selected models and their tests, Sentry documents captured exceptions, and Redis documents TTL-based key expiration: <https://docs.docker.com/reference/dockerfile/#healthcheck>, <https://docs.getdbt.com/reference/commands/build>, <https://docs.sentry.io/platforms/javascript/guides/node/usage/#capturing-errors>, and <https://redis.io/docs/latest/commands/expire/>. The `cdc-health` service runs `scripts/check-clickhouse-cdc.ts` every five minutes and atomically records the latest result. Its container probe fails after two consecutive failed reports or when the state is more than one interval plus 60 seconds old, so PeerDB slot loss, stale mirrors, and a stuck monitor become visible to Swarm instead of being hidden behind process liveness. Docker documents that a container becomes unhealthy after the configured consecutive probe failures and that Swarm replaces a task whose container fails its healthcheck: <https://docs.docker.com/reference/dockerfile/#healthcheck> and <https://docs.docker.com/engine/swarm/how-swarm-mode-works/services/#tasks-and-scheduling>.
- Reconciled datasets request an immediate analytics build through the shared
  `analytics-refresh` queue. Periodic maintenance requests use that same queue;
  there is no additional interval sleep after a successful build. Pending
  requests combine until processing begins, and requests arriving during a
  build form one subsequent batch. BullMQ's
  [deduplication pattern](https://docs.bullmq.io/patterns/deduplication) and
  [global concurrency](https://docs.bullmq.io/guide/queues/global-concurrency)
  keep these scheduled and immediate builds sequential. See the
  [processing-status runbook](../docs/processing-status-runbook.md).
- The CDC state probe starts the TypeScript runtime inside a service limited to
  0.10 CPU, so its healthcheck allows 15 seconds to complete. Production
  measurements showed the previous 5-second limit repeatedly terminating a
  healthy probe before it could read the state file. This timeout is scoped to
  the probe process; the state-age and consecutive-failure thresholds still
  determine CDC health.
- `cdc-health` owns only the bounded CDC check and its state file. The separate
  `processing-reconciliation` service runs reconciliation synchronously, then
  waits 300 seconds before its next run with its own resource budget; its script
  reports failures to Sentry and its loop logs the nonzero exit before the next
  scheduled retry. A reconciliation failure never changes CDC state.
- Analytics refresh admission uses the existing configured interval as a
  queue-wide rate limit on build starts (15 minutes in production). Startup
  still queues an immediate request; later data-ready requests coalesce into a
  pending follow-up, and periodic jobs perform actual refreshes. Long builds
  can still occupy the entire interval, so catch-up must be measured rather
  than inferred from the setting. Waiting callers complete only when their
  queued refresh finishes. The publication lock is unchanged. BullMQ documents
  [global rate limiting](https://docs.bullmq.io/guide/rate-limiting) and
  [periodic job scheduling](https://docs.bullmq.io/guide/job-schedulers/).
  Before the first admission, health retains its startup deadline; an active
  first cycle receives the same interval-plus-retry watchdog as later cycles,
  measured from its own start. See the [worker health implementation](../src/analytics-worker.ts).
- Netdata has a 768 MiB container memory limit and a checked-in `deploy/netdata/netdata.conf` that bounds dbengine retention to two tiers: one day of per-second data capped at 96 MiB and seven days of per-minute data capped at 128 MiB. The stack mounts this file as a Docker Swarm config, so changing it must also rotate the config key in `deploy/docker-compose.yml` (for example `netdata_db_limits_v2`).
- PeerDB uses an internal catalog Postgres service, Temporal, worker services, and a private SeaweedFS S3 staging bucket (service hostname `peerdb-minio`). Its persistent catalog and staging data live under `/mnt/dofek-data/peerdb-catalog` and `/mnt/dofek-data/peerdb-minio`. The catalog uses the PostgreSQL 18 image layout: mount the host directory at `/var/lib/postgresql`, not `/var/lib/postgresql/data`, so the image can manage its versioned data directory. Production mirrors use 100,000-row CDC batches and single-worker 100,000-row initial snapshot partitions so PeerDB can stay inside its fixed memory limits at the cost of slower catch-up.
  The [stack](docker-compose.yml#L568) pins the catalog to the official
  PostgreSQL 18.7 / Alpine 3.25 image index. The deploy prefetch and catalog
  readiness probe derive that digest from the stack. Runtime preflight checks
  the rendered stack with any caller-supplied override.
  [Workflow contract tests](../.github/workflows/deploy-web-stack-catalog.test.ts)
  protect the literal catalog image in the checked-in apply overlays, including
  ones added after preflight. The literal reference matches the running catalog
  and prevents tag updates from replacing the task during unrelated releases.
  Update the digest explicitly for catalog upgrades.
  [Official image source](https://github.com/docker-library/postgres/tree/d01214e73b32f5c9795c54fc70ee169fbb9ea03d/18/alpine3.25)
  · [Swarm image resolution](https://docs.docker.com/reference/cli/docker/stack/deploy/).
- Kafka stores local `metric_stream` ingest data under `/mnt/dofek-data/kafka-broker/data` and uses R2 for its remote log tier. Redpanda Connect independently archives the three routed source topics to `dofek-metric-stream-archive`; it is not the broker's remote-segment reader. The original `/mnt/dofek-data/redpanda` directory is now an empty read-only worker hold mount. See the [retention and cleanup record](kafka/retention-policy.md) and [Kafka tiering documentation](https://kafka.apache.org/44/operations/tiered-storage/). The ClickHouse sink and R2 archive services must be healthy before any metric-stream writer change is considered deployed safely.
- The historical Postgres `fitness.metric_stream` hypertable has been retired; metric-stream durability is Redpanda plus the R2 archive, and ClickHouse is the serving copy. The `cdc-health` service alerts on remaining PeerDB slot lag at 16 GiB and fails the check at 32 GiB so operators have headroom before Postgres reaches the 64 GiB per-slot WAL cap.
- The Oracle override scales Portainer, CloudBeaver, pgAdmin, PeerDB UI, and
  Netdata to zero. Databasus remains at one replica because it owns the backup
  schedule; its base-stack route is active for backup operations.

### Monitoring (`otel-collector-config.yaml`)

- Uses `filelog` receiver to tail Docker logs from `/var/lib/docker/containers/*/*.log`.
- Parsed with `json_parser` and `regex_parser` (to extract container IDs).
- Filters out noisy Postgres `NOTICE` lines to reduce volume.
- Exports to Axiom via `otlphttp`.
- The Kafka retention change adds stock JMX Exporter 1.7.0 in OTLP-only mode,
  exporting native backlog, error and log-size metrics through the collector to
  the existing `dofek-host-metrics` dataset. No JMX control port or additional
  service is exposed. Verify fresh samples after each release; stored-query
  readback needs query permission. See the [policy and native qualification](kafka/retention-policy.md)
  and [upstream agent configuration](https://prometheus.github.io/jmx_exporter/configuration/opentelemetry/).
- Logs use `dofek-logs`, with metadata grouped into the `attributes.custom` map;
  traces use `dofek-traces`. Axiom requires a dedicated dataset per OTel signal:
  [OTel ingestion](https://axiom.co/docs/send-data/opentelemetry). Both retain
  data for 29 days; see the [Axiom runbook](../docs/axiom-observability-runbook.md)
  for map configuration, query paths, and field-limit diagnosis.

- Traefik forwards only `500`–`599` access logs as OTLP logs with
  `service.name=traefik`, joining the unsampled `logs/app` pipeline. Fields and
  headers default to `drop`; path, query, client identity, and headers are not
  exported. See the [Axiom runbook](../docs/axiom-observability-runbook.md#traefik-server-error-access-logs)
  for fields, types, and queries.
- Traefik returns HTTP 503 from the fallback router when Swarm has no web
  tasks to route. Both routers use the same Compose rule. Bump the immutable
  Swarm config key `traefik_web_unavailable_v1` when the fallback file changes.
  [Traefik fallback routing](https://doc.traefik.io/traefik/getting-started/faq/#xxx-instead-of-404)
  · [Axiom request metrics](../docs/axiom-observability-runbook.md#traefik-request-counts).
- During a scheduled schema change, the release enables the
  `web-maintenance@swarm` router and verifies its HTTP 503 response before
  draining web. It uses the same web host rule with higher priority. The
  responder serves HTML for page requests, a tRPC error envelope under
  `/api/trpc`, and a plain JSON error for other `/api/` paths.
  It sends `Cache-Control: no-store`, `Retry-After`, and
  `X-Dofek-Maintenance: 1`. Bump `web_maintenance_v2` when the response config
  changes. [Traefik router priorities](https://doc.traefik.io/traefik/v3.6/reference/routing-configuration/http/routing/rules-and-priority/)
  · [Swarm configs](https://docs.docker.com/engine/swarm/configs/)
  · [Nginx response headers](https://nginx.org/en/docs/http/ngx_http_headers_module.html)
  · [tRPC error codes](https://github.com/trpc/trpc/blob/v11.18.0/packages/server/src/unstable-core-do-not-import/rpc/codes.ts).

## Deployment

Deployments are push-based from CI, using a remote Docker context over SSH. CI never runs shell scripts on the server — it only calls the Docker API.

### Staging

The old Hetzner staging environment is disabled. The main `deploy/` Terraform
root no longer provisions a staging server, volume, DNS records, or deploy
workflow output; successful main CI and manual deploys update production only.
See [docs/staging.md](../docs/staging.md).

### SSH Access (Debugging Only)

For operational debugging, use SSH host aliases instead of raw IP commands so the correct key and user are used consistently.

`~/.ssh/config` entry:

```sshconfig
Host dofek-server
  HostName <ORACLE_SERVER_HOST>
  User ubuntu
  IdentityFile ~/.ssh/id_ed25519_infisical
  IdentitiesOnly yes

```

Quick checks:

```bash
ssh dofek-server 'hostname && whoami'
ssh dofek-server 'df -h'
ssh dofek-server 'docker system df'
```

If direct SSH fails with `Permission denied`, verify you are using the matching host alias and user (`ubuntu` for production OCI) or pass `-i ~/.ssh/id_ed25519_infisical` explicitly.

#### Production SSH host verification

The [SSH action](../.github/actions/setup-ssh-host/action.yml) pins the production Ed25519 host key.
Obtain a replacement **public** key through the authenticated OCI console of the new instance.
Verify its fingerprint independently with a second operator before updating the action.
Review and land that change before deploying. A mismatched host must fail
[OpenSSH strict checking](https://man.openbsd.org/ssh_config#StrictHostKeyChecking).
Never enroll a key learned solely from the deployment connection.

#### Infrastructure and application releases

[Terraform](../.github/workflows/deploy-terraform.yml) runs from main. Manual plans
and applies use the triggering main SHA. A server release can select its validated
first-parent ancestor for the deploy tree. Credential loaders and the SSH pin come
from the workflow revision.

The first release requires a successful apply. Subsequent routine
releases reuse the newest `terraform-apply`
[deployment record](https://docs.github.com/en/rest/deployments/deployments)
only when that record is successful and the root Terraform files,
lockfile, input files, workflow, server address, Cloudflare account
and Expo app ID match. Never search back for an older successful
record. Use **Operations / Terraform** on main for drift checks,
credential rotations or an explicit apply. If a new root module
reads additional files or external inputs, include them in the comparison.
A failed prerequisite independently rechecks the pending server record against
the source, task, environment, run and attempt before marking it inactive.
If GitHub cannot confirm ownership or pending status, the record stays in
place. Once apply starts, inspect Terraform and Swarm state before recovery.

#### PeerDB credentials

Provision independent random hex values for `PEERDB_CATALOG_PASSWORD`,
`PEERDB_SQL_PASSWORD` and `PEERDB_STAGE_S3_SECRET_ACCESS_KEY` in production Infisical.
Keep them distinct from `POSTGRES_PASSWORD`. The [stack workflow](../.github/workflows/deploy-web-stack.yml)
rejects an older manifest that uses the application password for the catalog
before draining publishers. It checks both rendered stacks. After deployment,
it waits for one running catalog task matching the desired service specification,
then checks that container's configured password and verifies TCP authentication.
For an existing volume with a stale login, it uses the local PostgreSQL socket and
[psql password command](https://www.postgresql.org/docs/current/app-psql.html#APP-PSQL-META-COMMAND-PASSWORD)
before migration and verifies TCP again. On failure, stop and inspect the catalog
task and volume. Never reinitialize the catalog to change a password.
Require successful SQL readiness, CDC verification and the staging lifecycle job
before treating the rotation as complete.

### Release Unit (Important)

- A web deploy is a **single swarm stack release**, not separate app/ML rollouts.
- `IMAGE_TAG` is shared across GHCR images built from main:
  - `ghcr.io/asherlc/dofek:<tag>` (production stack)
  - `ghcr.io/asherlc/dofek-ml:<tag>` (local ML tooling; not deployed to the stack)
- The deployment resolves the requested app tag once to a manifest digest.
  `APP_IMAGE` is the resulting full immutable reference, required when rendering
  the production stack. Asset extraction, migrations, readiness/CDC operations,
  and the requested-image rollouts all consume that reference. Docker documents
  [digest pinning](https://docs.docker.com/reference/cli/docker/image/pull/#pull-an-image-by-digest-immutable-identifier)
  and the [registry manifest descriptor](https://docs.docker.com/reference/cli/docker/buildx/imagetools/inspect/#json-output).
- `docker stack deploy` is the only production rollout command for web deploys. It updates `web` and `worker` together from `deploy/docker-compose.yml`.
- The stack pins the ClickHouse image by digest so the release uses the same
  database image in each phase. [Docker image resolution](https://docs.docker.com/reference/cli/docker/stack/deploy/).
- Swarm rollback is **image rollback only**. It does not roll back database schema changes that were already applied.
- Migrations run after the non-pruning pre-migration stack apply and after the
  existing PeerDB mapping identities have been reconciled and checked against
  the still-old source and destination schemas. Preparation does not add new
  table mappings. After Postgres/ClickHouse migrations and publication setup,
  CDC setup applies the full mapping contract, including newly created tables.
  Deployment then validates the
  final schema and requires exact processing markers to cross every
  marker-bearing mirror before restoring ClickHouse consumers. PeerDB documents
  its pause/edit/resume behavior in the [mirror editing guide](https://docs.peerdb.io/features/edit-mirror)
  and its state-change API in the [state-change reference](https://docs.peerdb.io/peerdb-api/endpoints/change-mirror-state).
  See the [CDC deploy boundary and interrupted-addition recovery procedure](../docs/clickhouse-read-model-deploy-runbook.md#known-failure-new-peerdb-table-added-before-its-migration).

The [main CI workflow](../.github/workflows/ci.yml) resolves the pushed source
revision and runs applicable validation and builds. After CI completes,
[Release / Production](../.github/workflows/deploy-web.yml) starts each publisher
from its own successful prerequisites and the exact tested source. Server production still uses one Swarm
release for web and worker. OTA and TestFlight use their own publication locks
and target receipts. New client API dependencies still require a verified,
additive server release before client activation; shared and repository safety
checks remain common prerequisites. See the
[independent release-gates design](../docs/superpowers/specs/2026-11-14-independent-release-gates-design.md#release-units-and-gate-ownership)
and [check ownership map](../docs/testing.md#ci-check-ownership).

**Cutover evidence snapshot (2026-11-15):** PR #3348 is still a draft and is
not merged. Its PR Actions run verifies validation and GitHub navigation only;
it did not run a main-branch publisher or change production. Before the first
safe server or OTA publication, the owner must initialize the existing live
baseline receipt from verifiable current target identity while retaining the
admission checks. Empty history or a successful workflow alone is not a live
baseline. Do not bypass the guards to initialize it or to produce release
examples. The outstanding credential-exposure incident remains an owner-led
security follow-up. Task 7 accessed no production secret values and did not
change credentials.

### Production Secrets

Production secrets are stored in Infisical and rendered by CI into a temporary
`.env.<env>` control-plane file on the runner; the file is not stored on the
server. CI validates that complete export, then renders mode-`0600` allowlisted
files for `web`, `worker`, `analytics-worker`, `cdc-health`, `collector`, and
all six metric-stream sink/archive services, and one-shot database, CDC, and
R2 operations. Each service or operation receives only its own file; the OTA
service receives its explicit stack environment. Docker documents that `env_file` is set per Compose service, and
Infisical documents templated CLI exports:
[Docker service environment files](https://docs.docker.com/compose/how-tos/environment-variables/set-environment-variables/),
[Infisical CLI export](https://infisical.com/docs/cli/commands/export).
Required app, database, ClickHouse, PeerDB, export, and mobile pipeline keys are
listed in the deploy steps and mobile CI sections below. Missing required keys
must fail the workflow before rollout.

Swarm uses the [GitHub job token for registry login](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).
Keep the app and OTA packages linked to this repository with Actions read
access. Check both private image pulls during the release. Rerunning the
canonical release does not refresh registry authorization for the same
candidate. Server admission in
[deploy-web-environment.yml](../.github/workflows/deploy-web-environment.yml)
returns `unchanged` and skips the stack when the requested source and
digest are already live and verified. A live stack with no verified
identity blocks promotion. An ordinary forward deploy refreshes
authorization during its actual stack apply. For the same image, use
[registry access recovery](#refresh-registry-access).

Keep the server and Expo [Axiom tokens](https://axiom.co/docs/restapi/endpoints/createToken)
separate. Grant the mobile token ingest only on the log dataset. The server
needs ingest on logs, traces and host metrics plus dataset metadata access
for retention verification. Confirm ingestion and retention after release
before retiring the previous token. Existing mobile binaries need a compatible
OTA update or new build to receive the new telemetry configuration.

Other CI credentials come directly from Infisical through
[the shared OIDC action](../.github/actions/load-infisical-secrets/action.yml),
which masks each selected value before exporting it to subsequent steps.
Each consuming job and its reusable-workflow callers require
`id-token: write`; reusable workflows load their own credentials rather than
accepting copies of repository secrets. See
[GitHub OIDC](https://docs.github.com/en/actions/concepts/security/openid-connect)
and [Infisical OIDC authentication](https://infisical.com/docs/documentation/platform/identities/oidc-auth).
The separately managed `CLOUDFLARE_TERRAFORM_R2_API_TOKEN` remains in the
GitHub `terraform` environment, and `GITHUB_TOKEN` is provided by GitHub.
Neither belongs to the production-root secret sync. Keep explicit
`CLOUDFLARE_TERRAFORM_R2_API_TOKEN` declarations and pass-through at every
reusable-workflow layer leading to Terraform: GitHub requires callers to
pass an environment secret even when its value exists only in the called
job's environment. See
[reusable workflow environment secrets](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows#using-inputs-and-secrets-in-a-reusable-workflow).
GitHub also documents
[environment secrets](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets)
and [automatic token authentication](https://docs.github.com/en/actions/concepts/security/github_token).

Do not mirror the entire production root into GitHub: repositories have a
[100-secret limit](https://docs.github.com/en/actions/reference/security/secrets#limits-for-secrets).
To retire an existing mirror, first merge the OIDC consumers, verify their
hosted credential-loading steps, and let runs using the old workflows finish.
Then disable the Infisical GitHub sync before deleting its repository copies
with `gh secret delete <name> --repo Asherlc/dofek`. Compare names from
`gh secret list --repo Asherlc/dofek --json name` with a names-only Infisical
inventory, and delete only confirmed mirror-owned keys. Preserve Infisical
source secrets and the `terraform` environment secret. Historical workflow
reruns can still reference the removed copies; use the current workflow's
dispatch entry point when deploying an older source revision. Infisical
documents [GitHub sync settings](https://infisical.com/docs/integrations/secret-syncs/github).

The renderer also creates `web-pre-migration.env` for the pre-migration
configuration of the previously deployed web image. This artifact
contains the normal web environment plus `METRIC_STREAM_TOPIC` derived strictly
from `METRIC_STREAM_LEGACY_TOPIC`. The workflow selects it with a command-scoped
`WEB_ENV_FILE` assignment during pre-migration applies. Both requested-image
deployment phases use `web.env`, whose producer contract contains only
live/history keys.
The explicit live/history values remain in the migration artifact for clean-slate
deploys that already use the requested image. No generic producer key is required
in Infisical. See the [renderer](../scripts/deploy-service-environment.ts) and
[workflow](../.github/workflows/deploy-web-stack.yml); Bash documents the scope of
[command-prefixed environment assignments](https://www.gnu.org/software/bash/manual/html_node/Environment.html).

The web image build and post-rollout Sentry release step also require the
Infisical Production `SENTRY_AUTH_TOKEN` secret already used for browser source-map
uploads. The token must be able to manage releases for both `dofek-web` and
`dofek-server`; Sentry documents `org:ci` as the scope intended for CI release
and deployment workflows:
[Sentry API permissions](https://docs.sentry.io/api/permissions/).

### Activities search

Keep activity title search disabled. Check the deployed revision. Historical
releases could pass `ACTIVITY_SEARCH_READ_URL` to web and
`ACTIVITY_SEARCH_WRITE_URL` to the analytics worker. Releases containing [the
application retirement](https://github.com/Asherlc/dofek/pull/3867) remove the
title readers and publisher and stop delivering both URLs.

In those releases only the worker receives `ACTIVITY_SEARCH_ERASE_URL` and the
separate read-only `ACTIVITY_SEARCH_RETENTION_TOKEN`. The [deployment
renderer](../scripts/deploy-service-environment.ts) requires both if either is
configured or the legacy `ACTIVITY_SEARCH_ENABLED` flag is true.

[Release isolation](https://github.com/Asherlc/dofek/pull/3859) changes Terraform
ownership only. Application retirement can land independently and provides no
evidence of state transfer or erasure. Until the verified handoff, treat the
`dofek` workspace as the owner. After handoff, the frozen
`deploy/activity-search-legacy` root retains the existing service, index, ACLs,
users and Infisical secrets in `dofek-activity-search-legacy`. The isolated
server root no longer requests `AIVEN_TOKEN`. Keep management access separate
from runtime credentials.

#### State handoff gate

Do not merge PR #3859 until an authorized operator handoff is complete and
reviewed. Before the first live write, require separate explicit authorization,
proof that every historical writer is excluded, both no-destroy/no-replace
plans, and rehearsed forward and reverse recovery from each interruption point
using verified offline copies. If an outage prevents either plan or proof, do
not transfer. Freeze releases and all activity-search writers, including old
release reruns, and cancel or drain queued historical runs.
Capture encrypted snapshots and lineage/serial metadata for source workspace
`dofek` and planned destination `dofek-activity-search-legacy`. Work only from
verified offline copies. Using same-address `terraform state mv`, transfer and
inventory every activity-search
instance: `aiven_opensearch.activity_search`,
`data.aiven_opensearch.activity_search`,
`aiven_opensearch_acl_config.activity_search`, the index template and index,
all three `aiven_opensearch_user.activity_search[...]` instances, all three
`aiven_opensearch_acl_rule.activity_search[...]` instances, and all three
`infisical_secret.activity_search_uri[...]` instances. Reconcile the exact
source and destination address inventories. Verify the destination state is
persisted before updating the source, and preserve unrelated source resources.
Verify neither workspace plan destroys or replaces any resource. Never use
`terraform state rm`, force a state push, or run a live apply for this transfer.
Stop and fail closed if snapshots, lineage, serials, resource inventory,
ownership, or recovery evidence are uncertain. Before merge, review both
no-destroy/no-replace plans and the exact source and destination inventories.
Keep the legacy root frozen. Before unfreezing releases, provide
evidence that historical pre-split workflows and reruns, including queued runs,
are cancelled or drained and cannot regain primary write or import access.
Prove obsolete access is permanently denied or revoked, and that search
management uses separate least-privilege credentials. Hold the freeze if any
proof is unclear. For rollback, retain the release freeze and restore only from
the verified encrypted source snapshot into an isolated review copy, then
reconcile lineage, serial, and the complete address inventory again. Never
force-push a state or use a live workspace as a rollback experiment.

After any interruption, keep the freeze in place. Independently re-read both
live state versions, lineage, and serials, then compare complete resource
inventories and identities with the reviewed checkpoints. Obtain separate
authorization before reconciling from reviewed fresh versions with concurrency
checks. Never push a stale snapshot. If only the destination was written and
both workspaces claim ownership, verify the destination before completing the
source update, or verify the source remains intact before restoring the
destination to its prior inventory. If both were written, verify both states.
Reverse only by restoring source ownership first, verifying it, then restoring
the destination's prior inventory. Before resuming, verify matched
configuration and ownership, unrelated resources, and both plans. There is no
automatic rollback. Never force state, run a live apply, or use `terraform state
rm`. If anything is uncertain, remain frozen.

Historical application-only checks may validate an old image checkout; they do
not authorize an infrastructure apply or state operation.

Keep both worker credentials while historical erasure obligations remain.
Preserve the `activity-search-index` owner, scrub any checkpoint identifying the
account and verify no hits or deleted documents remain on primary shards. The
[account erasure runbook](../docs/account-erasure-runbook.md#activities-search)
requires a successful backup listing with no capture at or before the scrub
timestamp and four days elapsed since scrubbing for service logs. A powered-off
service does not prove deletion.

Terraform state refactors must preserve object identity and state ownership;
follow HashiCorp's [state refactoring guidance](https://developer.hashicorp.com/terraform/language/state/refactor).

Public place lookup on Activities uses `GEOAPIFY_API_KEY` in Infisical
production. The environment renderer passes it to the web service. Verify
setup by looking up a qualified place such as Oakland, California and selecting
the matching result. [Geoapify API key setup](https://apidocs.geoapify.com/docs/geocoding/#getting-an-api-key)

### Flow Diagram

```text
CI pull request -> resolve candidate merge SHA -> detect changes
                -> repository/shared/server/mobile checks and selected builds
                -> existing protected reports aggregate the selected results

CI main push -> resolve exact pushed SHA -> detect changes
             -> repository/shared/server/mobile checks and selected builds run in parallel
             -> upload attempt-scoped job results and immutable build identifiers
             -> CI completes -> Release / Production validates the exact source and attempt
                |-> server: repository + shared + server checks + immutable image
                |   -> deploy-server-production lock -> Terraform -> one web/worker Swarm release
                |      -> verify image, schema/CDC, backups and Sentry receipt
                |-> OTA: repository + shared + mobile checks + OTA build
                |   -> deploy-ota lock -> publish -> verify manifest/assets -> finalize same receipt
                |-> iOS: green main CI + exact signed archive
                    -> deploy-ios lock -> upload -> finalize same receipt
                    -> App Review -> publish automatically after Apple approval
             -> standalone release summary reports each target separately

Manual Release / Production -> resolve selected source/image before checks
              -> web/web-stack: server checks -> server release
              -> ota or ios: target checks and publication without server deployment
              -> all: coordinated server-first sequence, then selected mobile targets
```

Production server deployments are serialized and never cancel an in-progress
deployment. Automatic and manual release jobs route server mutations through the same
environment workflow and target lock, held from admission through receipt
finalization. Admission verifies live web and worker identity and writes a
pending GitHub deployment before Terraform, asset upload, migration, or stack
mutation. The stack workflow does not acquire a nested copy of that lock. OTA
and TestFlight publication use their independent `deploy-ota` and `deploy-ios`
groups. A queued or slow mobile job cannot hold the server lock. GitHub's
default single pending job means new requests replace pending work while the
active deployment finishes. A rollout intentionally quiesces
`analytics-worker`,
all three metric-stream ClickHouse sinks, and `processing-reconciliation` before
migrations and restores all five only after the final stack converges, so a
newer job must wait rather than interrupt that state transition. GitHub documents
[job-level concurrency and pending-job replacement](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency).

Automatic releases run in [Release / Production](../.github/workflows/deploy-web.yml)
after a completed CI push run on this repository's main branch. CI keeps its
validation and build jobs, including signed iOS archives, and uploads native job
results/outputs as `release-inputs-<CI attempt>`. The release workflow downloads
that exact attempt's artifact and requires its resolved source to equal
`workflow_run.head_sha`; it never substitutes a newer default-branch head.
GitHub documents the [workflow_run event and upstream artifacts](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run).

The trigger waits for the whole CI run to finish. Each publisher still requires
its own checks and immutable artifact rather than the overall CI conclusion;
an unrelated target failure does not block a target whose gates passed. Missing,
expired, or mismatched release inputs fail before publication. PR required reports
still aggregate all selected checks. Inspect `Deploy Server Production`,
`Publish Matching OTA`, and `Publish Matching iOS` individually: skipped or
cancelled publisher jobs do not establish that a target changed. A successful
server job deploys one immutable image to web and worker after the target lock,
Terraform, migrations, and existing convergence/receipt checks. GitHub displays
the graph through the [Actions visualization](https://docs.github.com/en/actions/how-tos/monitor-workflows/use-the-visualization-graph).

For a reported stale page, compare the live HTML's `web/<tag>/` asset prefix
with the selected CI source, verify the running Swarm image digest matches the
resolved immutable image, and inspect the exact server publisher job and
deployment record.

### Checking the Latest Production Deployment

Start with [Release / Production](../.github/workflows/deploy-web.yml) for automatic
and manual releases. Inspect the exact target job and its summary; the summary links
its producer, immutable artifact, publisher attempt, and existing deployment
record. Called reusable workflows may appear under the caller run, so inspect
the job groups in that run rather than searching only for child workflow runs;
see GitHub's [reusable workflow documentation](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows).

If a publisher is pending, inspect its exact Release / Production run and the
target's lock group before rerunning. A slow mobile publisher does not hold the
server lock. A server stack release intentionally retains the server lock
through verification and receipt finalization; compare lock groups using
[GitHub's concurrency rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency).

```bash
gh run list --repo Asherlc/dofek --workflow deploy-web.yml --limit 10
gh run view RUN_ID --repo Asherlc/dofek --json jobs
```

If a target publisher is skipped, inspect its selected-check predicates and
exact source/artifact summary before investigating target state. Do not infer
deployment from a green aggregate summary or a successful unrelated publisher.

Confirm the live image and each running web container's revision using read-only
inspection. Print only the selected fields, never the complete container
environment:

```bash
ssh dofek-server 'docker service inspect dofek_web \
  --format "{{.UpdatedAt}} {{.Spec.TaskTemplate.ContainerSpec.Image}}"'
ssh dofek-server 'docker service ps dofek_web --no-trunc'
ssh dofek-server 'docker ps -q --filter label=com.docker.swarm.service.name=dofek_web \
  | xargs -r docker inspect \
  | jq '\''map({startedAt: .State.StartedAt,
    revision: .Config.Labels["org.opencontainers.image.revision"],
    release: [.Config.Env[] | select(startswith("SENTRY_RELEASE="))]})'\'''
```

Container start times and service update times are supporting evidence, not proof
of a completed deployment: tasks can restart and service specifications can
change independently. Correlate the live revision and digest with the
CI run's source commit, server publisher job, and deployment receipt. Report the
server job's completion
time separately from container start times, OTA publication, signed iOS upload,
and the overall run conclusion. Automatic and manual requests both use
[Release / Production](../.github/workflows/deploy-web.yml).
See the [production release jobs](../.github/workflows/deploy-web.yml)
and Docker's [service inspect](https://docs.docker.com/reference/cli/docker/service/inspect/)
and [container inspect](https://docs.docker.com/reference/cli/docker/container/inspect/)
references.

CI starts the [signed iOS build](../.github/workflows/build-ios-release.yml) on
every main push alongside applicable validation and image builds. The builder
uses the tested commit's first-parent count for the patch component in the
`1.2` series and its commit timestamp for the build number. Both values stay
stable when CI reruns that commit. The archive verifies the app, Watch app, and
widget use those values and passes them with the source SHA and artifact ID.
The [iOS publisher](../.github/workflows/deploy-ios.yml) uses the exact archive
from a successful main CI attempt and checks unresolved intents under the
`deploy-ios` lock immediately before upload.
[Apple's bundle version format](https://developer.apple.com/documentation/bundleresources/information-property-list/cfbundleshortversionstring).
GitHub documents [pending-job replacement in concurrency groups](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency).
OTA publication requires its own repository/shared/mobile checks and validated
OTA build. The mobile publishers run independently of server rollout.
These branches use GitHub's
[job dependencies](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idneeds),
[reusable workflow outputs](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows#using-outputs-from-a-reusable-workflow)
and [artifact IDs](https://github.com/actions/download-artifact#download-artifacts-by-id).
The manual path in [Release / Production](../.github/workflows/deploy-web.yml) resolves an
explicit image tag to its immutable digest and source before validation. `ota`
and `ios` release only the selected mobile target and do not implicitly deploy
the server. `all` is the explicit coordinated server-first operation. Manual
mobile publishers check out the selected source; manual iOS builds remain
forced after the unresolved-intent check. A failed selected prerequisite blocks
that target, while an unrelated target's result is reported separately. GitHub
documents reusable workflow
[outputs](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows#using-outputs-from-a-reusable-workflow)
and job [dependencies](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idneeds).

The stack workflow reports that commit from a separate job after the rollout
succeeds, using the same full source SHA that the image resolver requires to
match the immutable image's `SENTRY_RELEASE`. This job does not load deployment
secrets: the deploy runner masks exported dotenv values, and GitHub suppresses
job outputs matching those masks. Both mobile publishers reject an empty or
malformed commit before checkout. For current runs, check the Report deployed
source commit job and its output evaluation. Runs before this fix may instead
show `Skip output 'commit_sha' since it may contain secret` in the deploy job;
see GitHub's
[masking semantics](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#masking-a-value-in-a-log).

After rollout, OTA publication performs one
[manifest validation](../scripts/check-ota-manifest.ts). An unavailable or invalid
manifest stops publication before upload, including when a transient request
failure causes the check to fail. Inspect the failed check and server availability,
address the cause, then rerun the failed publication job; the check does not retry
or conceal an unavailable server. GitHub supports rerunning a
[specific failed job](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs#re-running-a-specific-job-in-a-workflow).

Mobile publisher calls do not inherit repository secrets. Runtime credentials
come from the existing [Infisical OIDC action](../.github/actions/load-infisical-secrets/action.yml);
GitHub automatically supplies the scoped `GITHUB_TOKEN` to reusable workflows,
as documented in its [reusable workflow context](https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations#github-context).

For a manual mobile release, dispatch **Release / Production** (`deploy-web.yml`) from `main` with
target `ota` or `ios`. Without an `image_tag`, the selected source is the main
revision that started the dispatch. Supplying an `image_tag` resolves its full
source SHA from the immutable image's OCI revision and `SENTRY_RELEASE`, then
runs the selected checks and build against that source. Targets `ota` and `ios`
run the selected mobile checks and publisher without server checks, server-image
builds, or server deployment. Target `all` runs the server release first, then
the selected mobile publishers. The OTA, signed iOS, and stack workflows are
reusable only. For a server-only manual rollout, dispatch **Release / Production** with target
`web` (including infrastructure) or `web-stack` (stack only).
Automatic and manual server jobs share the production concurrency group only
until server deployment completes. Mobile publication uses the independent
`deploy-ota` and `deploy-ios` groups, using GitHub's
[job and workflow concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)
and [manual workflow ref selection](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow).

The CI summary reports the exact source commit and validation/build lane results.
The standalone release summary links the originating CI attempt, tested source,
immutable image and iOS archive, publisher attempt, and each target deployment record.
The repository environment-history
link opens the filtered history list; the separate API deployment link names
the exact record ID and returns that record's JSON. GitHub documents the
[deployment REST endpoint](https://docs.github.com/en/rest/deployments/deployments#get-a-deployment)
and the [environment history view](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/view-deployment-history).
Superseded OTA summaries keep the requested candidate source/runtime separate
from the source/runtime/update UUID on the successful record that superseded it.
Each publisher also writes its own attempt summary, so an admission ID and
incomplete verification or receipt remain visible when the parent workflow
cannot receive outputs from a failed reusable workflow. It reports server, OTA,
TestFlight upload, and App Review separately. The manual release path writes the
same per-target
outcome view for the selected targets. These summaries are navigation aids;
they do not admit a release or replace target verification. If cancellation
prevents a summary from being written, inspect the publisher attempt and its
existing deployment status and log URL. GitHub documents
[workflow job summaries](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#adding-a-job-summary),
[deployment history](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/view-deployment-history),
and [deployment status links](https://docs.github.com/en/rest/deployments/statuses#create-a-deployment-status).

Signed iOS builds and uploads run in separate macOS jobs, each with a 30-minute
limit. The archive job packages the signed `.xcarchive` in a tar file to preserve
bundle permissions and symlinks, and retains it for seven days. The upload job
downloads that exact artifact by ID, including on an upload-only rerun, and
exports/uploads it without rebuilding. After artifact expiry, rerun the archive
job and its dependent jobs to create a fresh build; an upload-only rerun cannot
recover an expired archive. GitHub documents
[passing artifacts between jobs](https://docs.github.com/en/actions/tutorials/store-and-share-data#passing-data-between-jobs-in-a-workflow)
and preserving file permissions with a
[tar archive](https://github.com/actions/upload-artifact#permission-loss).

Signed iOS publishing uses GitHub deployments with environment `testflight` and
task `testflight-upload`. Immediately before Xcode export/upload, it creates a
pending deployment for the actual source SHA, build number and original upload
attempt. After the upload succeeds, a separate job marks that same deployment
successful. The uploader checks for unresolved attempts again before creating
its record, including when only that job is rerun. Newer unresolved attempts
block automatic and manual publication, including forced builds; only an
explicitly reconciled `inactive` record is skipped. The
[native release helper](../scripts/testflight-deployment.ts) owns this lifecycle;
GitHub supports multiple statuses on the
[same deployment](https://docs.github.com/en/rest/deployments/statuses#about-deployment-statuses).

The uploader skips a source SHA that already has a successful receipt and skips
an older source superseded by a newer successful upload. The manual `ios` and
`all` targets support signed TestFlight uploads. Apple
[processes uploaded builds](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/)
separately. History reads fetch bounded pages in descending creation order and
inspect each deployment's latest status. See GitHub's
[deployment fields and ordering](https://docs.github.com/en/graphql/reference/deployments#deployment)
and [cursor pagination](https://docs.github.com/en/graphql/guides/using-pagination-in-the-graphql-api).
Receipt reads use `deployments: read`; the uploader and finalizer receive
`deployments: write`. GitHub documents deployment
[creation](https://docs.github.com/en/rest/deployments/deployments#create-a-deployment)
and [status reporting](https://docs.github.com/en/rest/deployments/statuses#create-a-deployment-status).

### App Store submission

After recording a successful automatic upload, **Submit to App Review** checks
for the exact processed Dofek iOS version and build in App Store Connect. It
copies the live listing text, keeps any release notes on the selected draft,
and supplies the required English update notes when missing. It validates the
listing and products, then checks that the App Review draft contains only the
specified version immediately before confirming submission with the automatic
release option. Other items found in the draft block automatic submission.
The check and confirmation are separate requests. Finish manual draft edits
before the submission job runs so those edits cannot race the publisher.
[Apple's required metadata](https://developer.apple.com/help/app-store-connect/reference/app-information/required-localizable-and-editable-properties/)
and [release options](https://developer.apple.com/help/app-store-connect/manage-your-apps-availability/select-an-app-store-version-release-option/).

If another version is in review or awaiting distribution, the job reports a
deferral. The build stays uploaded and the next green main merge attempts
submission with its own version. When the job fails after a successful upload,
open the job linked in the release summary, then use **Re-run all jobs** on that
Release / Production attempt. This rechecks whether the original source has
been superseded before reusing its processed build. If the summary reports a
conflicting draft or a rejected version, review it in App Store Connect before
retrying.
[Apple's app and submission statuses](https://developer.apple.com/help/app-store-connect/reference/app-information/app-and-submission-statuses/).

### Recovering a TestFlight upload

If upload succeeds but finalizing its receipt fails, rerun only **Record
successful TestFlight upload**, using `gh run rerun --job <record-job-id>` or the
job's rerun control. This reuses the original deployment ID and upload evidence;
it does not upload another binary. Finalization preserves an operator's `inactive`
reconciliation and leaves an already-successful record unchanged. GitHub documents
[specific-job reruns](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs#re-running-a-specific-job-in-a-workflow).

If the uploader fails or is cancelled after creating its pending record, inspect
the original run and match its exact version/build number in App Store Connect.
Before changing its receipt manually, wait for or stop the original finalizer
job so reconciliation does not compete with an active status write.
A failed upload command alone does not prove that Apple rejected the binary.
When upload is confirmed, finalize that original deployment as successful.
The [release CLI](../scripts/testflight-deployment-cli.ts) validates its stored
identity before finalization:

```bash
pnpm tsx scripts/testflight-deployment-cli.ts record <owner/repo> <deployment-id> <full-source-sha> <build-number> <original-upload-attempt-url>
```

Only after confirming that upload never occurred, append an `inactive` status
to that deployment with an explanation and the original run URL. Use the
[deployment status endpoint](https://docs.github.com/en/rest/deployments/statuses#create-a-deployment-status)
with `auto_inactive: false`; do not create a replacement record or clear an
uncertain attempt based only on its job conclusion. An unresolved record remains
a visible release blocker until this reconciliation is complete. Absence from
App Store Connect while processing is uncertain does not establish that no upload
occurred; retain the pending record when the evidence is inconclusive.

### Refresh registry access

When a replacement task cannot pull after the
[job token expires](https://docs.github.com/en/actions/concepts/security/github_token),
check package linkage and Actions read access. Registry refreshes and
automatic and manual server releases share one lock with
[`queue: max`](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idconcurrency).
A refresh waits behind pending work. GitHub allows up to 100 pending jobs
in the group and cancels additional arrivals when full.
Dispatch the canonical workflow from `main` with the image tag and recovery
ID blank.

```sh
gh workflow run deploy-web.yml --ref main -f target=refresh-registry
```

The job uses the newest successful server publication on the first-parent
history of `main`. It compares the pinned Swarm service images with the receipt
and the stack file at that revision. This works even with no running tasks.
Both application and OTA pulls and the application's revision label must
verify before any service update.

An interrupted finalizer can leave a single older receipt pending after its
replacement succeeds. Only registry refresh can proceed in that case.
The successful receipt must explicitly identify the pending predecessor
through `recovery_from_deployment_id`. Both identities must validate and the
predecessor must precede the replacement on the first-parent chain. Any
other unresolved publication blocks refresh. Once tasks recover, complete
[receipt finalization](#publication-recovery) before another release.

The job [updates registry authorization](https://docs.docker.com/reference/cli/docker/service/update/)
on all matching services before checking their images again. It reports
replica counts without waiting for convergence. A successful refresh verifies
that Swarm accepted the updates and the pinned images stayed unchanged.
Check for missing replicas and pull errors separately. The job never
forces a restart, deploys the stack, runs migrations, applies Terraform or
writes a receipt.
If interrupted, check which services completed and repeat the same target
after correcting the failure. On any identity mismatch, stop and escalate.
Never change services by hand. The refreshed token also expires.

### Publication Recovery

Server receipts use environment `server-production` and task
`server-stack-publish`; OTA receipts use `ota-production` and task `ota-publish`.
Each publisher reads all pages and each deployment's latest status while holding
its target lock. A pending or otherwise unresolved record blocks later
publication. A successful workflow conclusion alone is not target evidence.

If the full stack job completed and only receipt finalization failed, rerun only
the **Finalize verified server receipt** job from that run. It reruns the live
web and worker image/source checks, then finalizes the same deployment record;
it does not repeat Terraform or stack mutation. If any existing stack
verification failed, keep the intent unresolved until the target is reconciled
and all required verification gates pass. Do not mark it inactive while either
service may be running the candidate.

For one explicitly selected failed live candidate, the canonical `Deploy`
workflow also supports a guarded replacement through its `web-stack` target.
Dispatch from `main` with the exact immutable `image_tag` for a verified strict
descendant image and `recover_failed_deployment_id` set to the one pending
`server-stack-publish` deployment ID. Admission requires that ID to be the sole
unresolved server receipt; its immutable payload must link to a completed failed
server-stack job on the recorded run attempt, the current run must be completed
with failure, and every running web/worker task must match that receipt's source
and image digest. The run's control SHA may differ from the selected image
source when `image_tag` is used; admission checks that control SHA consistently
across the run, attempt, and job, while the deployment payload binds the selected
image source and digest. The replacement candidate must be a strict descendant
of both the failed source and the latest verified success. The `web-stack`
target runs the migration, CDC, API, health, and stack verification gates. It
records the new receipt as pending and links the old deployment ID in its
payload. [Manual deploy workflow](../.github/workflows/deploy.yml).

When a release stops migration readers and writers but its pre-migration web
convergence check fails, GitHub skips migrations and the final stack apply. The
processing services stay at zero replicas while web still serves the last
verified image. Use the same `web-stack` dispatch with
`recover_failed_deployment_id` set to that failed release's sole pending receipt.
The stopped-worker path requires all of the following evidence before it writes
a new deployment status.

- The original job shows success for `Wait for migration readers and writers
  to stop`, failure for `Wait for pre-migration web convergence`, and a skip
  for `Run migrations`. [GitHub workflow job steps](https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run-attempt).
- All running web tasks report the last successful receipt's source and digest.
  Both the web and worker service specs name that exact image. The worker has
  zero desired replicas, zero running containers, and zero tasks with a
  desired state of running. Admission collects this evidence over read-only
  SSH. [Docker service inspection](https://docs.docker.com/reference/cli/docker/service/inspect/)
  · [Docker service tasks](https://docs.docker.com/reference/cli/docker/service/ps/)
  · [Docker containers](https://docs.docker.com/reference/cli/docker/container/ls/).

The replacement release's final stack apply restores the processing services
after the required deployment checks pass.

Only after all stack gates pass and both live web and worker images match the
new immutable candidate does the finalizer mark the new receipt successful and
the replaced receipt inactive. The finalizer is safe to rerun if the new
success write or old inactive write was only partially acknowledged: it
verifies the live identity again, leaves an already successful new receipt
unchanged, and completes the old inactive status only when it names that same
verified replacement. If the recovery deployment itself fails, both receipts
remain unresolved and later publication stays blocked. Retry only failed jobs
in that same workflow run so the original admission outputs and receipt IDs are
preserved. If that run cannot be safely retried, reconcile every receipt only
after checking the current web and worker identities and the complete run
history; do not clear a live candidate or start a second recovery dispatch.
Admission reads GitHub's [workflow run attempt](https://docs.github.com/en/rest/actions/workflow-runs#get-a-workflow-run-attempt)
and [attempt job history](https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run-attempt)
endpoints; finalization uses the existing
[deployment status API](https://docs.github.com/en/rest/deployments/statuses#create-a-deployment-status).

Bootstrap with no successful server receipt is fail-closed whenever a live
web/worker target exists. Matching task labels and image digests establish only
the observed live identity; they do not prove that the prior release passed
CDC, API, health, Sentry, and other deployment gates. Do not retry publication
until an operator verifies the exact source commit and image digest from the
live tasks, establishes from the original release run that every applicable
server verification gate succeeded, and initializes a receipt for that exact
identity. If either identity or verification evidence is unavailable, stop and
keep the target blocked. For a never-deployed server with no live web/worker
tasks and no history, the normal first publication path may create its pending
intent.

Read live metadata without printing container environment values:

```bash
ssh dofek-server 'docker service ps dofek_web dofek_worker --no-trunc'
ssh dofek-server 'docker ps -q --filter label=com.docker.swarm.service.name=dofek_web --filter status=running | xargs -r docker inspect | jq '\''map({revision: .Config.Labels["org.opencontainers.image.revision"], image: .Config.Image, state: .State.Status})'\'''
ssh dofek-server 'docker ps -q --filter label=com.docker.swarm.service.name=dofek_worker --filter status=running | xargs -r docker inspect | jq '\''map({revision: .Config.Labels["org.opencontainers.image.revision"], image: .Config.Image, state: .State.Status})'\'''
```

After recording the evidence above, initialize the existing stock GitHub
deployment record (there is no separate baseline store). GitHub's
[`production_environment` field](https://docs.github.com/en/rest/deployments/deployments#create-a-deployment)
marks whether end users directly interact with the deployment environment;
use `true` for `server-production` and `ota-production`. This request metadata
does not create or modify repository environment protection settings. Set
`REPOSITORY`,
`SOURCE_SHA`, `IMAGE_DIGEST`, `RUN_ID`, `RUN_ATTEMPT`, and `RUN_URL` from the
verified immutable task identity and the original fully verified release run.
The payload ref must equal `source_sha`; record success only after all listed
server verification gates have been confirmed:

```bash
deployment="$(gh api --method POST "repos/$REPOSITORY/deployments" --input - <<JSON
{"ref":"$SOURCE_SHA","environment":"server-production","task":"server-stack-publish","auto_merge":false,"required_contexts":[],"production_environment":true,"payload":{"source_sha":"$SOURCE_SHA","image_digest":"$IMAGE_DIGEST","run_id":"$RUN_ID","run_attempt":"$RUN_ATTEMPT","run_url":"$RUN_URL"}}
JSON
 )"
deployment_id="$(jq -er '.id' <<<"$deployment")"
gh api --method POST "repos/$REPOSITORY/deployments/$deployment_id/statuses" --input - <<JSON
{"state":"success","auto_inactive":false,"log_url":"$RUN_URL","description":"Verified server $SOURCE_SHA"}
JSON
```

Do not create a success receipt from live identity, a green workflow summary
alone, or an unverified previous run. The exact evidence and new receipt must
be reviewed before retrying the blocked publisher.

For OTA, the live manifest exposes an update UUID and runtime but the current
production channel does not expose the source SHA. With no matching success
receipt, publication therefore stops with `Operator initialization required`.
An operator must identify the exact source commit from trustworthy immutable
release provenance, verify the live signed manifest and complete asset set
against the deployed update using `scripts/verify-published-ota.ts`, then create
and finalize an `ota-production` deployment for task `ota-publish` whose ref and
payload record `source_sha`, `update_id`, and `runtime_version`. Use
`auto_inactive: false`; do not infer the source from the workflow that happened
to publish or create repository environments/protection settings. If immutable
provenance cannot establish the source commit, stop and keep publication
blocked. Use two checkouts as the existing
[`deploy-ota.yml` publisher](../.github/workflows/deploy-ota.yml) does:
`SOURCE_ROOT` is an absolute checkout at the exact historical `SOURCE_SHA` and
supplies the mobile app configuration, lockfile, dependencies, and Expo export;
`CONTROL_ROOT="$SOURCE_ROOT/.release-tools"` is a second checkout at the
approved current main workflow SHA (`github.workflow_sha` in Actions) and
supplies the trusted manifest and publication-verification scripts. Use the
trusted `setup-node-pnpm` action from `CONTROL_ROOT` at the `SOURCE_ROOT` working
directory, so dependencies come from the candidate's lockfile; use the trusted
`load-infisical-secrets` action from `CONTROL_ROOT` for the mobile credentials.
Do not execute the new helper from an older source checkout or install the
control checkout's dependencies over the candidate's. With `EXPO_APP_ID`
available in the workflow environment and `RUNTIME_VERSION` taken from that
release, run the manifest check from the candidate package directory as the
publisher does:

```bash
CONTROL_ROOT="$SOURCE_ROOT/.release-tools"
manifest_output="$(mktemp)"
cd "$SOURCE_ROOT/packages/mobile"
GITHUB_OUTPUT="$manifest_output" pnpm tsx "$CONTROL_ROOT/scripts/check-ota-manifest.ts" \
  --app-id "$EXPO_APP_ID" --runtime-version "$RUNTIME_VERSION"
update_id="$(sed -n 's/^manifest_id=//p' "$manifest_output")"
manifest_runtime="$(sed -n 's/^manifest_runtime=//p' "$manifest_output")"
test -n "$update_id" && test "$update_id" != none
test "$manifest_runtime" = "$RUNTIME_VERSION"
EXPO_NO_DOTENV=1 SENTRY_RELEASE="$SOURCE_SHA" EXPO_PUBLIC_SENTRY_RELEASE="$SOURCE_SHA" \
  pnpm expo export --dump-sourcemap \
    --output-dir "$RUNNER_TEMP/dofek-ota-initialization" --platform ios
cd "$SOURCE_ROOT"
pnpm tsx "$CONTROL_ROOT/scripts/verify-published-ota.ts" \
  "$RUNNER_TEMP/dofek-ota-initialization/xprem-update-metadata.json" \
  production "$RUNTIME_VERSION"
test "$(jq -er '.[0].id' "$RUNNER_TEMP/dofek-ota-initialization/xprem-update-metadata.json")" = "$update_id"
```

The installed EOAS publisher passes `--dump-sourcemap`; Expo documents export
and source-map options in its [CLI reference](https://docs.expo.dev/more/expo-cli/)
and [workflow syntax](https://docs.expo.dev/eas/workflows/syntax/).

After independently checking the source SHA against immutable release
provenance, create the deployment and append its success status. The finalizer
status description must preserve the UUID/runtime/source format that workflows
read as the authoritative receipt:

```bash
deployment="$(gh api --method POST "repos/$GITHUB_REPOSITORY/deployments" --input - <<JSON
{"ref":"$SOURCE_SHA","environment":"ota-production","task":"ota-publish","auto_merge":false,"required_contexts":[],"production_environment":true,"payload":{"source_sha":"$SOURCE_SHA","update_id":"$update_id","runtime_version":"$RUNTIME_VERSION"}}
JSON
)"
deployment_id="$(jq -er '.id' <<<"$deployment")"
gh api --method POST "repos/$GITHUB_REPOSITORY/deployments/$deployment_id/statuses" --input - <<JSON
{"state":"success","auto_inactive":false,"log_url":"$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID","description":"OTA verified $update_id"}
JSON
```

Once initialized, rerun the candidate workflow; it compares source ancestry and
exact live UUID/runtime before deciding whether to publish.

If target evidence proves an intent never became live, first stop or wait for
the original publisher and verify the current target identity independently.
Then append an `inactive` status to that exact deployment with an explanation
and the original run URL, using `auto_inactive: false`. If the candidate is live,
recover by rerunning the original workflow so its existing verifier finalizes
the same receipt. If a release must be rolled back, create a new descendant
commit that reverts the undesired changes, then publish that commit through the
normal migration and target identity guards. The older source itself is
superseded by design; never rewrite history or clear a pending intent to make
an older workflow eligible. GitHub documents deployment
[creation](https://docs.github.com/en/rest/deployments/deployments#create-a-deployment)
and [status reporting](https://docs.github.com/en/rest/deployments/statuses#create-a-deployment-status).

1. **Build and release selection**: `ci.yml` resolves the exact pushed SHA and
   uses change selection to start applicable checks and builds concurrently.
   The server publisher requires repository, shared, and server checks plus the
   immutable app image. The standalone trigger waits for CI completion, while
   each target retains its own validation predicates. The server image uses a commit-derived tag (`<tag>`), while all
   deploy steps consume its immutable digest and verify the embedded full source
   SHA. The web build uses
   `VITE_ASSET_BASE_URL=https://assets.dofek.fit/web/<tag>/`, so Vite-generated
   JavaScript and CSS references point at immutable R2-backed CDN assets
   instead of the Express origin; Vite's `base` option controls the public base
   path for built assets: https://vite.dev/config/shared-options.html#base. The
   `ml` image is built only when ML image inputs change. The main CI run uploads
   its attempt-scoped job outputs; Release / Production compares their source
   with `workflow_run.head_sha` before automatic publication. Local reusable workflows use the caller's revision;
   see [reusable workflow revision selection](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows#calling-a-reusable-workflow)
   and [GitHub job concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency).
   Manual Release / Production runs must be dispatched from `main`. To select the historical
   source associated with an immutable image, provide its `image_tag`; source
   resolution uses the OCI revision and full `SENTRY_RELEASE` recorded in that
   image. The workflow rejects a mismatch before any server mutation. Targets
   `ios` and `ota` do not run server checks, build a server image, or deploy the
   server; only target `all` sequences the server release before both mobile
   publishers.
2. **Terraform apply** (if infra changed): updates Cloudflare-managed production DNS and storage. `ORACLE_SERVER_HOST` is required for production DNS and deploy targeting.
3. **Deploy Web Stack** (`deploy-web-stack.yml`):
   1. Install the Infisical CLI, login with OIDC machine identity (`identity-id=46b66f72-0c77-4cfe-be1b-a43395e77be7`), and render `${{ github.workspace }}/.env.<env>` from `.github/templates/infisical-dotenv.tmpl`.
      The template escapes embedded newlines only when `secret.IsMultilineEncodingEnabled` is true.
      After validating the complete export, CI uses
      `scripts/render-deploy-service-env.ts` to create service-scoped files in
      the runner's temporary directory. The complete file remains available
      only to runner-side stack interpolation and control-plane derivation; never
      use it as a service `env_file`.
      - Must include `CREDENTIAL_ENCRYPTION_KEY_BASE64` (base64-encoded 32-byte key).
      - Must include `CLICKHOUSE_PASSWORD` for the ClickHouse service. The deploy workflow URL-encodes it into `CLICKHOUSE_PASSWORD_ENCODED` for app `CLICKHOUSE_URL` interpolation.
      - Must include `POSTGRES_PASSWORD`; PeerDB's catalog database and internal MinIO stage use this existing secret.
      - Must include `PEERDB_UI_NEXTAUTH_SECRET` as a dedicated high-entropy PeerDB UI session-signing secret.
      - Must include `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `STRIPE_PRICE_ID` for Stripe billing checkout, portal, and webhook verification. Public return URLs use the deploy workflow's `PUBLIC_URL`.
      - App Store subscription verification and Notifications V2 require
        `APP_STORE_ISSUER_ID`, `APP_STORE_KEY_ID`, `APP_STORE_PRIVATE_KEY`,
        `APP_STORE_APP_ID`, `APP_STORE_BUNDLE_ID`,
        `APP_STORE_SUBSCRIPTION_PRODUCT_ID`, and
        `APP_STORE_ROOT_CERTIFICATES_PEM` in the web service environment.
        `APP_STORE_SUBSCRIPTION_PRODUCT_ID` must be
        `com.dofek.premium.monthly`; `APP_STORE_APP_ID` is the positive numeric
        Apple ID for the app; and the bundle ID must match the signed app.
        Preserve the In-App Purchase private key and Apple root-certificate
        chain as multiline Infisical values, never checked-in values. Apple
        makes an In-App Purchase private key available for download only once
        and says it must not be stored in a source repository:
        [App Store Server API key setup](https://developer.apple.com/documentation/appstoreserverapi/creating-api-keys-to-authorize-api-requests).
        The server names any missing variable when the App Store configuration
        is loaded; release validation must call an App Store billing path after
        deploy and before attaching the subscription to an App Store review.
      - Configure both the production and sandbox App Store Server
        Notifications URLs as `${PUBLIC_URL}/api/webhooks/app-store`, selecting
        Notifications V2 for each. Apple otherwise sends sandbox notifications
        to the production URL when no sandbox URL is present:
        [enter server URLs for App Store Server Notifications](https://developer.apple.com/help/app-store-connect/configure-in-app-purchase-settings/enter-server-urls-for-app-store-server-notifications).
      - Must include `REDPANDA_BROKERS`, `METRIC_STREAM_LEGACY_TOPIC`,
        `METRIC_STREAM_LIVE_TOPIC`, and `METRIC_STREAM_HISTORY_TOPIC`. Web and
        worker producers receive only the live/history route keys. The renderer
        maps each sink/archive's designated route key to its internal
        `METRIC_STREAM_TOPIC` and sets a distinct `METRIC_STREAM_CONSUMER_GROUP`
        matching its service name. The legacy services retain their existing
        topic and group so committed offsets remain attached to those identities;
        [Redpanda Connect documents group offset resumption](https://docs.redpanda.com/connect/components/inputs/redpanda/#consumer-groups).
        Create and verify all three explicit topic keys in the production
        Infisical environment before deployment; a generic topic cannot satisfy
        a missing route. See the [route table](../docs/metric-stream-redpanda-r2-runbook.md#required-services).
      - Must include `METRIC_STREAM_R2_BUCKET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY` for the Redpanda Connect R2 archive.
      - Must include `ACCOUNT_ERASURE_LEDGER_KEYRING_JSON` as
        `{"activeKeyId":"<id>","keys":{"<id>":"<base64-32-byte-key>"}}`.
        Keep every retained key while restore-ledger objects still reference
        it; rotate by adding the new key, changing `activeKeyId`, deploying,
        and retaining the retired key for the life of the ledger. Web and worker
        startup validate every retained key and reconcile
        the immutable R2 intent ledger before accepting traffic or jobs.
        Terraform locks the `account-erasure/v1/` prefix indefinitely and does
        not apply a lifecycle deletion rule. This narrow deletion ledger keeps
        only a random deletion-request identifier and timestamp, a keyed
        pseudonymous account digest, a key identifier, and the authenticated
        ciphertext needed to recover the status capability. It contains no raw
        account or provider identifiers, email address, health data, or provider
        credentials. Cloudflare documents that R2 bucket locks can prevent
        deletion and overwriting indefinitely, apply to existing and new
        objects, and take precedence over lifecycle deletion:
        [R2 bucket locks](https://developers.cloudflare.com/r2/buckets/bucket-locks/).
      - Must include `BREVO_API_KEY`, `POSTHOG_PERSONAL_API_KEY`, and
        `POSTHOG_PROJECT_ID` so account erasure can delete Brevo transactional
        logs and PostHog persons, events, and recordings. The credentials must
        authorize the documented [Brevo transactional-log deletion API](https://developers.brevo.com/reference/delete-an-smtp-transactional-log)
        and [PostHog Persons API](https://posthog.com/docs/api/persons).
      - Must include `AXIOM_API_TOKEN`, `SENTRY_AUTH_TOKEN`, and `SENTRY_ORG`
        so the final account-erasure phase can verify that processor log
        retention remains within the published 30-day boundary. The Axiom token
        must read dataset configuration, including `retentionDays` and
        `useRetentionPeriod`, and the Sentry token must have `org:read` access:
        [Axiom dataset API](https://axiom.co/docs/restapi/endpoints/updateDataset)
        and [Sentry Retrieve an Organization](https://docs.sentry.io/api/organizations/retrieve-an-organization/).
      - The S3-compatible `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` must have
        Object Read & Write access scoped to all application buckets they use,
        including `dofek-account-erasure-ledger` and `dofek-db-backups`;
        Cloudflare documents that this permission can be scoped to selected
        buckets and permits object reads, writes, and listings:
        <https://developers.cloudflare.com/r2/api/tokens/#permissions>.
      - Optional: `CREDENTIAL_ENCRYPTION_KEY_NAMESPACE` (default `dofek`) and `CREDENTIAL_ENCRYPTION_KEY_NAME` (default `provider-credentials`).
   2. Point Docker CLI at the remote daemon with `DOCKER_HOST=ssh://ubuntu@<host>`.
   3. Login to GHCR on the CI runner.
   4. Resolve `ghcr.io/asherlc/dofek:<tag>` to its registry manifest digest with
      `scripts/resolve-deploy-image.ts`, then pull and inspect that immutable
      reference on the remote Docker daemon. Its full `SENTRY_RELEASE` must
      equal the checked-out commit. The resolver retains the existing web
      service's complete desired digest reference for the pre-migration phase;
      an existing tag-only reference fails instead of being resolved again.
      Docker's [stack deployment](https://docs.docker.com/reference/cli/docker/stack/deploy/)
      normally resolves tags against the registry, so every subsequent command
      receives the selected digest. Stack interpolation sets the derived
      `APP_IMAGE` after loading dotenv, preventing exported configuration from
      replacing it. The workflow then validates the rendered stack files.
      The workflow also ensures pinned third-party stack images exist on the
      host, but skips those pulls when the exact image is already present.
      Image cleanup is controlled by this deploy workflow: it prunes unused
      containers before unused images so stopped task containers cannot retain
      obsolete writable layers or image references, then verifies the remote
      root filesystem has at least 8 GiB free before pulling. Docker documents
      that stopped containers retain writable layers, that container pruning
      removes them, and that `docker image prune -a` removes images unused by
      remaining containers in its
      [resource-pruning guide](https://docs.docker.com/engine/manage-resources/pruning/).
      The workflow prunes obsolete images again after a successful stack deploy.
      Do not run a continuous background image pruner on the production host,
      because newly pulled deploy images are not referenced by a service until
      after migrations complete.
   5. Extract `/app/packages/web/dist` from the pulled deploy image, read the
      `https://assets.dofek.fit/web/<tag>/` prefix embedded in `index.html`,
      and upload every file except `index.html` to
      `s3://dofek-web-assets/web/<tag>/` through the R2 S3-compatible API with
      `Cache-Control: public, max-age=31536000, immutable`. `index.html`
      remains in the server image and is served by Express with `no-cache`; old
      asset prefixes are retained by lifecycle for 90 days so cached HTML can
      still load its hashed chunks and public build files after newer deploys.
      The `dofek-web-assets` bucket must keep Terraform-managed CORS allowing
      cross-origin `GET` and `HEAD` requests, because Vite module scripts and
      module preloads are loaded from `assets.dofek.fit` while the HTML is
      served from domains such as `dofek.fit`. If the CORS policy
      changes while objects are already cached at Cloudflare, purge the
      `assets.dofek.fit` cache hostname so cached asset responses refresh with
      the current `Access-Control-Allow-Origin` header. Cloudflare documents
      this cache behavior for R2 custom-domain CORS here:
      https://developers.cloudflare.com/r2/buckets/cors/#use-cors-with-a-custom-domain.
      Cloudflare documents R2 lifecycle object expiration rules here:
      https://developers.cloudflare.com/r2/buckets/object-lifecycles/.
      Before validating host paths, the production workflow also runs the
      bounded database-backup sweep and verifies that no object older than the
      21-day retention boundary remains.
   6. Validate required host bind-mount directories before the first stack
      apply. Bind sources resolve on the Docker daemon host, not the CI client,
      and Docker's explicit bind-mount syntax errors when a source path is
      absent. The workflow therefore fails before `docker stack deploy` if a
      path such as `/mnt/dofek-data/redis` is missing. See
      [Docker's bind-mount constraints and syntax](https://docs.docker.com/engine/storage/bind-mounts/#syntax).
   7. Apply the stack configuration before migrations with a non-pruning,
      detached `docker stack deploy`, the temporary five-service quiesce
      overlay, and the migration quiesce overlay. For rolling deploys, omit web
      from this apply so Swarm keeps the running web tasks while it updates
      dependencies. Once Kafka is ready, Postgres is writable, and a ClickHouse
      task matching the desired settings answers `/ping` from the overlay network, apply the web
      configuration alone using its existing immutable image and wait for both
      replicas to converge before migrations.
      See [Docker stack deploy](https://docs.docker.com/reference/cli/docker/stack/deploy/).
      Before the dependency apply, the workflow scales deployed migration
      consumers to zero and waits for their tasks to stop. Rolling deployments
      keep web running during the drain. Maintenance deployments include web.
      After the apply, the workflow checks quiescence again before migrations.
      [Deployment workflow](../.github/workflows/deploy-web-stack.yml) and
      [Docker service scaling](https://docs.docker.com/reference/cli/docker/service/scale/).
      The overlays keep `analytics-worker`, all three metric-stream ClickHouse sinks,
      `processing-reconciliation`, and the migration-running `worker` at zero
      replicas during the migration window; see the
      [worker entrypoint](../entrypoint.sh). On clean-slate hosts the
      stack apply uses the requested immutable image so the DB service and overlay network
      exist before readiness checks. After migrations, the workflow deploys the
      requested app image with only the five-service quiesce overlay still applied,
      which restores `worker` using the same image that ran the migrations while
      `analytics-worker`, all three metric-stream ClickHouse sinks, and
      `processing-reconciliation` remain stopped until the final stack deploy.
      Migrations whose first line is `-- dofek: deployment-mode=maintenance`
      also apply `stack.maintenance.yml`, stopping web before the schema changes.
      The [HR-TSS retirement migration](../drizzle/0176_remove_heart_rate_tss_parameters.sql)
      uses this boundary to stop old web readers before
      [ClickHouse migration 0109](../src/db/clickhouse-migrations/0109_remove_heart_rate_tss.ts)
      drops their query inputs. Its settings cleanup uses PostgreSQL's
      [JSON deletion operators](https://www.postgresql.org/docs/current/functions-json.html).
      The [Healthspan retirement boundary](../drizzle/0181_healthspan_retirement_boundary.sql)
      also selects maintenance before [ClickHouse migration 0112](../src/db/clickhouse-migrations/0112_remove_healthspan.ts)
      drops the retired tables. This journal entry coordinates deployment and
      changes no PostgreSQL schema. After that forward-only drop, rerun the
      canonical release with its matching application image if rollout fails;
      an older image still queries those tables for its Recovery response.
      The workflow compares the requested image's journal with the deployed web
      image's journal, so a retry after a committed migration still selects
      maintenance until the app image advances. Missing or divergent image
      histories fail before the stack apply. Fresh stacks use maintenance mode.
      The maintenance apply records the requested journal's final tag in web's
      `dofek.migration-maintenance-target` service label. A subsequent request
      must include that boundary, so an older release cannot restart old readers
      after the database advances. The matching-image apply removes the label;
      rollback restores it with the stopped old specification. Docker documents
      [service labels](https://docs.docker.com/reference/compose-file/deploy/#labels).
      Before any migration, CI verifies zero desired replicas and terminal
      actual task states for every quiesced service, allowing the worker's
      30-minute graceful drain to finish. A desired shutdown alone does not prove
      that a task stopped; see [Swarm task states](https://docs.docker.com/engine/swarm/how-swarm-mode-works/swarm-task-states/).
      The old web and worker specifications remain at zero until migrations
      succeed, so Swarm rollback restores a stopped specification. A maintenance
      rollout failure fails immediately and leaves consumers gated; rerun the
      canonical workflow with the matching release rather than restoring the old
      image. Docker documents [service rollback](https://docs.docker.com/reference/cli/docker/service/rollback/)
      and [stack overlay application](https://docs.docker.com/reference/cli/docker/stack/deploy/).
      The deploy workflow waits explicitly for Postgres and ClickHouse instead
      of keeping a long-lived Docker-over-SSH stack-deploy wait open while the
      single-node host restarts services.
      At convergence, `scripts/verify-deploy-image.ts` checks each app service's
      desired manifest identity, desired replica count, and every running task's
      image reference. An optional tag does not change the repository/digest
      identity; a local image configuration ID is not a manifest digest. Docker
      describes the service/task relationship in
      [Swarm services and tasks](https://docs.docker.com/engine/swarm/how-swarm-mode-works/services/).
   8. Wait until Postgres is writable (`SELECT NOT pg_is_in_recovery()`) and
      ClickHouse answers `/ping`. Wait for the PeerDB catalog, then run its
      stock `/home/peerdb/peer-flow migrate` command using the Flow API service's
      immutable image and only the existing catalog password. This runs before
      API readiness and CDC contract checks so an existing catalog receives
      the migrations required by the selected API version. The upstream
      [migrator](https://github.com/PeerDB-io/peerdb/blob/v0.37.15/flow/db/migrations.go)
      bootstraps the current journal from legacy refinery history; Nexus startup
      migration was removed in [PeerDB PR #4827](https://github.com/PeerDB-io/peerdb/pull/4827).
      Migration failure stops the release with consumers still gated. Wait for
      PeerDB SQL and its Flow API, then
      run `peerdb-cdc-contract prepare` against existing mapping identities
      only. Apply registered additive `pre-cdc` destination migrations and
      preserve existing projection checks; defer every new table mapping until
      its source, destination, and publication membership exist.
   9. Run the requested image's tracked Postgres and ClickHouse migrations in a
      detached one-shot container on `<stack>_default`. CI polls its status and
      logs, removes it on exit, and fails if it exceeds four hours.
   10. Historical exercise-provenance backfills are
       operator-run one-time tasks, not deployment steps. Run them from the
       image with an explicit `DATABASE_URL` only after reviewing their dry-run
       output, and record the completion date, image commit, and operator in
       the deployment change record. They must not be replayed on every deploy.
       Ordinary integration setup creates the current schema directly and does
       not replay either historical scan.
   11. `docker stack deploy -c deploy/docker-compose.yml -c deploy/stack.cdc-quiesce.yml --with-registry-auth --prune --detach=true <stack>` — swarm rolls out the requested app image while keeping `analytics-worker`, all three metric-stream ClickHouse sinks, and `processing-reconciliation` at zero replicas, and CI polls the key services until their desired replicas are running and any update state is complete. The migration-only overlay is used only by the pre-migration apply to keep the old worker from starting against a newer migration journal. The deploy workflow bounds this initial wait at 35 minutes so the worker's 30-minute graceful-drain contract can complete while a wedged Swarm rollback still fails CI. The final rollout restoring `analytics-worker`, all three metric-stream ClickHouse sinks, and `processing-reconciliation` remains bounded at 20 minutes.
      The workflow parses the Infisical dotenv file inside a child process for stack interpolation. Do not append the full dotenv file to `GITHUB_ENV`; GitHub Actions prints step environments and can expose Infisical-only secrets that GitHub does not automatically mask.
   13. After every requested app service converges, wait for Postgres to be
       writable and run the resumable `provider-connection-cutover` one-shot
       command. It backfills
       `fitness.provider_connection` from legacy provider owners, OAuth tokens,
       and child-table ownership, then validates the OAuth/webhook composite
       foreign keys and removes the obsolete application-wide webhook index.
       The additive migration intentionally does not enforce those foreign keys
       before rollout because the old application does not create connection
       rows. PostgreSQL documents the staged `NOT VALID` and `VALIDATE
       CONSTRAINT` operations used by this cutover:
       <https://www.postgresql.org/docs/current/sql-altertable.html>.
   14. Wait for ClickHouse, PeerDB, and Temporal; create the PeerDB Temporal
       `MirrorName` search attribute if absent; then run the one-shot ClickHouse
       CDC setup command. The command loads
       `src/db/peerdb/metric-stream-cdc.sql`, substitutes deployment connection
       values, creates the Postgres and ClickHouse peers if missing, and applies
       the fitness-raw, provider-inventory, and sensor-priority mirrors. It
       configures publication membership before reconciling the full mapping
       contract, including new mappings. Finalize then validates the full schema
       and writes causal markers; verify requires those exact markers in each
       mirror's assigned destination before consumers can resume. See the
       [checked-in CDC setup](../src/db/clickhouse-cdc.ts) and
       [contract deployment](../src/db/peerdb/mirror-deployment.ts).
       Before restoring consumers, reconcile the six existing Kafka topics from
       [`kafka/topic-policy.json`](kafka/topic-policy.json). The workflow uses
       stock incremental SET operations, preserving unrelated overrides, then
       reads back each selected value and its explicit topic-config source.
       This runs only after old sink tasks have exited and the requested image
       and CDC prerequisites have passed. See the [policy ownership and
       qualification](kafka/quarantine-config-correction.md) and
       [Kafka's incremental implementation](https://github.com/apache/kafka/blob/4.4.0/tools/src/main/java/org/apache/kafka/tools/ConfigCommand.java#L558-L564).
   15. Run the final `docker stack deploy -c deploy/docker-compose.yml ...` to restore
       `analytics-worker`, all three metric-stream ClickHouse sinks, and
       `processing-reconciliation` only when every post-quiesce readiness step
       and ClickHouse CDC setup succeeds. If a prerequisite fails, the workflow
       leaves all five services at zero replicas and reports that the operator
       must resolve the failed step and rerun the deployment. After restoration,
       each of the five services and the three metric-stream R2 archive services
       must keep the same Swarm task at `1/1` continuously for 60 seconds. The
       [workflow](../.github/workflows/deploy-web-stack.yml) checks all eight
       services serially, then verifies the selected Kafka policy again to
       detect startup code clearing overrides; a replacement task or any
       replica loss restarts the stability window. Swarm creates a new task when
       a task crashes, so a transient `1/1` sample is not deployment convergence
       ([Docker Swarm tasks and scheduling](https://docs.docker.com/engine/swarm/how-swarm-mode-works/services/#tasks-and-scheduling)).
       GitHub applies `success()` to successful prior steps, while `always()`
       runs even after failures, so critical deploy steps must not use
       `always()` as their status gate ([GitHub Actions status check functions](https://docs.github.com/en/actions/reference/workflows-and-actions/expressions#status-check-functions)).
   16. After the final production stack converges, list the database-backup R2
       bucket and verify that its newest PostgreSQL backup is within the
       configured freshness window.
       Then record the image's full
       `SENTRY_RELEASE` commit SHA as deployed to `production` for
       `dofek-web` and `dofek-server`. Failed, rolled-back, or quiesced
       rollouts never reach this step. The official action requires its
       `release` input to match the SDK release identifier:
       [Sentry Release Action](https://github.com/getsentry/action-release#usage).

When adding a new host bind mount under `/mnt/dofek-data`, update both
`deploy/docker-compose.yml` and the Terraform provisioner that creates the directory. If
the directory is added to an existing `terraform_data` provisioner, bump that
resource's `triggers_replace` value so Terraform actually reruns the remote
`mkdir -p` command on existing servers.

### Rollback Boundary

- A failed swarm rollout can revert service specs and image versions.
- It does **not** revert already-applied database migrations.
- Treat migrations as forward-only production changes.
- Prefer expand/contract for schema changes: deploy additive/backward-compatible
  schema first, then ship dependent code and remove old schema in a later release.
  An approved schema-breaking migration must carry the maintenance marker above
  so the canonical workflow stops old readers and writers before applying it.
  Maintenance includes an availability interruption; do not roll back to the
  removed schema's app image after migration. See Docker's
  [rollback boundary](https://docs.docker.com/reference/cli/docker/service/rollback/).

### ClickHouse Read Models

Deploys do not run Postgres materialized-view sync or refresh maintenance.
Fitness read models that need incremental updates are maintained in ClickHouse,
and dbt is responsible for keeping derived analytics tables current. Do not add
deploy-time Postgres view refreshes or serving-path ClickHouse full refreshes for
normal releases.

### Postgres Connection Diagnostics

Use `pg_stat_activity` to count current client and replication sessions by
application and state. Swarm sets `PGAPPNAME` on Dofek database clients so the
web, worker, analytics, reconciliation, CDC check, and sink sessions can be
attributed. The worker's account-erasure lock pool has its own application
name. Include sessions with an unset application name in the connection
budget. [PostgreSQL session statistics](https://www.postgresql.org/docs/18/monitoring-stats.html#MONITORING-PG-STAT-ACTIVITY-VIEW) ·
[PostgreSQL client environment variables](https://www.postgresql.org/docs/18/libpq-envars.html)

```sql
SHOW max_connections;
SHOW superuser_reserved_connections;
SHOW reserved_connections;

SELECT backend_type,
       coalesce(nullif(application_name, ''), '(unset)') AS application,
       state,
       count(*) AS connections
FROM pg_stat_activity
WHERE backend_type IN ('client backend', 'walsender')
GROUP BY 1, 2, 3
ORDER BY 1, 4 DESC, 2, 3;
```

Collect snapshots during simultaneous web requests, sync and ingestion work,
and a rolling update. Compare client backends with `max_connections` and leave
room for operator connections. PostgreSQL tracks replication senders against
`max_wal_senders`. Compare the snapshots with the
[Axiom pool gauges](../docs/axiom-observability-runbook.md#postgresql-pool-gauges)
to see whether requests queued for a process pool before a rejection. [PostgreSQL connection settings](https://www.postgresql.org/docs/18/runtime-config-connection.html) ·
[Replication settings](https://www.postgresql.org/docs/18/runtime-config-replication.html) ·
[Node-postgres pool sizing](https://node-postgres.com/guides/pool-sizing)

### Postgres Statement Diagnostics

Production Postgres enables two built-in diagnostics to support incident triage:

- `pg_stat_statements` is preloaded at server start and enabled via migration.
- `log_min_duration_statement=1000` logs any SQL statement taking 1 second or longer.

Use them during DB incidents to identify the SQL behind timeouts or OOMs:

```bash
# Top statements by total execution time
ssh dofek-server 'container=$(docker ps --format "{{.Names}}" | grep -E "dofek[_-]db" | head -1); \
  printf "%s\n" "select queryid, calls, round(total_exec_time::numeric, 2) as total_ms, round(mean_exec_time::numeric, 2) as mean_ms, left(query, 250) as query from pg_stat_statements order by total_exec_time desc limit 20;" \
  | docker exec -i "$container" sh -lc '\''PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -U health -d health -P pager=off -f -'\'''

# Statements currently running
ssh dofek-server 'container=$(docker ps --format "{{.Names}}" | grep -E "dofek[_-]db" | head -1); \
  printf "%s\n" "select pid, state, wait_event_type, wait_event, now() - query_start as duration, left(query, 250) as query from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() order by query_start asc;" \
  | docker exec -i "$container" sh -lc '\''PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -U health -d health -P pager=off -f -'\'''

# Recent slow statements from Postgres logs
ssh dofek-server 'docker logs $(docker ps --format "{{.Names}}" | grep -E "dofek[_-]db" | head -1) --since 30m 2>&1 | grep "duration:" | tail -100'
```

### Collector Config Changes

`otel-collector-config.yaml` is a Docker Swarm **config object** (`otel_collector_config` in `docker-compose.yml`) that `docker stack deploy` uploads into the swarm — there is no host file and no Terraform sync. Swarm config objects are **immutable**, so after editing the file you must **bump the config key's version suffix** in `docker-compose.yml` (e.g. `otel_collector_config` → `otel_collector_config_v2`), the same convention as `netdata_db_limits_v2`. A normal `deploy-web-stack` run then creates the new config object and rolls the collector onto it; no `deploy-terraform` needed.

### Mobile CI Secrets (Infisical OIDC)

Mobile/TestFlight workflows now load runtime secrets directly from Infisical via GitHub OIDC using `.github/actions/load-infisical-secrets`.

- Required workflow permission: `id-token: write` (for OIDC token minting).
- Default machine identity: `46b66f72-0c77-4cfe-be1b-a43395e77be7`.
- Default environment: `prod`.

Workflows using this path:

- `.github/workflows/build-mobile.yml`
- `.github/workflows/deploy-ios.yml`
- `.github/workflows/deploy-ota.yml`
- `.github/workflows/mobile-preview-ota.yml`

PR preview uploads and cleanup:

- `.github/workflows/cleanup-pr-r2.yml` waits for the same PR’s mobile publication through [GitHub workflow concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency), loads required identity before deleting, then removes `pr-<number>/` objects from `dofek-storybook` and `<app-id>/pr-<number>/` objects from `dofek-ota-releases` when the PR closes. Both deletions can be rerun safely using [AWS recursive removal](https://docs.aws.amazon.com/cli/latest/reference/s3/rm.html). The historical `dofek-ota` bucket remains untouched.
- R2 lifecycle rules in `deploy/storage.tf` also expire preview prefixes after 14 days as a safety net if a workflow-run cleanup is missed.
- `.github/workflows/storybook-preview.yml` explicitly selects the AWS CLI `classic` S3 transfer client before uploading previews. In a controlled AWS CLI 2.40.0 replay, CRT returned failure after R2's HTTP 429 / `ServiceUnavailable`, while `classic` retried the same response under the default standard retry behavior; the native `classic` upload to R2 also succeeded. The pinned [CRT status classifier](https://github.com/awslabs/aws-c-s3/blob/1e5889547f1bdfd1d950829971503091e2dc91fd/source/s3_meta_request.c#L1808-L1829) and [recoverable error map](https://github.com/awslabs/aws-c-s3/blob/1e5889547f1bdfd1d950829971503091e2dc91fd/source/s3_util.c#L908-L925) explain the observed response handling; the pinned [AWS CLI 2.40.0 standard retry checker](https://github.com/aws/aws-cli/blob/2.40.0/awscli/botocore/retries/standard.py#L502-L527) recognizes an unmodeled HTTP 429. Keep the standard retry mode and attempt budget unchanged. AWS documents the [transfer-client selection](https://docs.aws.amazon.com/cli/latest/topic/s3-config.html#preferred_transfer_client); Cloudflare documents R2's [S3 API compatibility](https://developers.cloudflare.com/r2/api/s3/api/).

Postgres backup status:

- Databasus is an always-on operational service in production, not an optional
  management UI: its process owns the configured backup schedule.
- Databasus stores its own users, storage targets, database definitions, schedules, and backup history in `/mnt/dofek-data/databasus`.
- Terraform creates that directory and performs a one-time copy from the legacy `databasus_data` Docker volume when the bind-mount path is still empty.
- If that path is empty or replaced, Databasus comes up as a fresh install and scheduled DB backups stop even if the `dofek-db-backups` bucket still exists.
- After any Databasus storage or deploy change, verify the latest object in `dofek-db-backups` is less than 24 hours old.
- PeerDB uses its private SeaweedFS S3 bucket (service hostname `peerdb-minio`)
  only as transient staging while loading
  ClickHouse. The bucket is unversioned and its deterministic lifecycle expires
  objects after one day; MinIO applies that expiration to incomplete multipart
  uploads on unversioned buckets as well. Account-erasure completion also lists
  both objects and multipart uploads and fails closed if scanner lag leaves
  anything past the boundary:
  [PeerDB ClickHouse staging](https://docs.peerdb.io/connect/clickhouse/clickhouse),
  [MinIO lifecycle rule patterns](https://docs.min.io/aistor/administration/object-lifecycle-management/lifecycle-rule-patterns/).
  The existing AWS CLI initializer checks the bucket before creating it and
  applies the lifecycle rule after storage is ready. Storage startup does not
  recreate the bucket: SeaweedFS deliberately [rejects duplicate creation](https://github.com/seaweedfs/seaweedfs/pull/11455)
  to preserve its metadata. PeerDB services use the same release cohort, with
  catalog migration owned by the explicit workflow step described above.
- Database-backup objects expire at 21 days. Account-erasure active-store
  verification scrubs the raw user ID, encrypted remote snapshot, checkpoint
  details, and phase progress by day 7; the 21-day backup window plus
  Cloudflare's documented lifecycle delay keeps the 30-day completion boundary
  measurable. Every web-stack deploy also lists and directly deletes objects
  older than 21 days in bounded batches, then performs a full absence
  verification:
  <https://developers.cloudflare.com/r2/buckets/object-lifecycles/#behavior>.
- The scheduled `Database Backup Freshness` workflow and the production deploy
  workflow fail when the latest object in `dofek-db-backups` is not less than
  24 hours old. Cloudflare documents R2's S3 `ListObjectsV2` support, including
  continuation tokens:
  <https://developers.cloudflare.com/r2/api/s3/api/#implemented-object-level-operations>.
- After any Databasus storage or deploy change, verify both freshness and a
  real isolated restore by following
  [the database backup recovery runbook](../docs/database-backup-recovery-runbook.md).

Required Infisical keys for mobile pipelines:

- `EXPO_PUBLIC_SENTRY_DSN`
- `SENTRY_AUTH_TOKEN` (Sentry sourcemap upload for native and OTA mobile releases: [iOS](../.github/workflows/deploy-ios.yml), [OTA](../.github/workflows/deploy-ota.yml))
- `EXPO_PUBLIC_OTEL_ENDPOINT`
- `EXPO_TOKEN` (OTA publish workflows)
- `EXPO_APP_ID` (the [PR preview workflow](../.github/workflows/mobile-preview-ota.yml)
  links each preview channel to this existing Expo project; the OTA server
  also requires the identifier in its
  [application configuration](https://github.com/mercuretechnologies/xprem/blob/main/config/apps.go))
- `APP_STORE_CONNECT_KEY_ID` (TestFlight deploy)
- `APP_STORE_CONNECT_ISSUER_ID` (TestFlight deploy)
- `APP_STORE_CONNECT_KEY_BASE64` (TestFlight deploy)
- `IOS_DISTRIBUTION_CERT_BASE64` (TestFlight deploy)
- `IOS_DISTRIBUTION_CERT_PASSWORD` (TestFlight deploy)

Optional Infisical keys for mobile pipelines:

- `EXPO_PUBLIC_OTEL_HEADERS` (public client-side OTLP headers; use only write-only ingest credentials because Expo inlines `EXPO_PUBLIC_*` values into the app bundle: https://docs.expo.dev/guides/environment-variables/#reading-environment-variables-from-env-files)

Missing keys fail the workflow immediately with an explicit key name.

### Deployment Runbook: Cold-Start and DB Availability

If a deploy is running against a fresh host (or after removing previous non-swarm containers), `<stack>_db` and `<stack>_default` may not exist yet. In that case, waiting for Postgres before any stack deploy will fail forever because there is no DB service to reach.

The [deploy workflow](../.github/workflows/deploy-web-stack.yml) handles this by
always applying the stack configuration before migrations, using the immutable
references selected by the [image resolver](../scripts/resolve-deploy-image.ts):

- On a rolling deploy, the initial non-pruning dependency apply omits web.
  ClickHouse-backed requests can fail briefly during a database restart.
  On a stack whose web healthcheck still uses `/readyz`, first release the
  process healthcheck with the current ClickHouse image.
  After database and Kafka readiness checks, a separate non-pruning apply
  refreshes web configuration with its existing immutable image. The workflow
  verifies both web replicas before migrating. The migration quiesce overlay
  sets `worker` to zero so the old release cannot run its startup migration
  against a database that the requested image will advance. The CDC quiesce
  overlay also sets
  `analytics-worker`, all three metric-stream ClickHouse sinks, and
  `processing-reconciliation` to zero so all five remain stopped until the
  final stack deploy.
- For a pending maintenance-marked schema boundary, the pre-migration apply
  additionally stops web and verifies that all quiesced tasks actually exit.
  When public web is already deployed, the workflow activates the notice
  before the drain starts. It clears the route after the requested web image
  converges and checks the public `/healthz` response. If a rollout fails while
  the notice is active, rerun the canonical release with the requested image
  and a source revision that supports the notice. The retry preserves the
  route until the compatible web replicas are healthy.
  Selection uses the deployed image journal, including when the database already
  committed the migration during an earlier failed deployment. The web service's
  maintenance-target label rejects older release requests until a matching image
  replaces it. See the
  [canonical workflow](../.github/workflows/deploy-web-stack.yml) and Docker's
  [task-state lifecycle](https://docs.docker.com/engine/swarm/how-swarm-mode-works/swarm-task-states/).
- On clean-slate hosts, the pre-migration deploy uses the requested immutable
  image (`APP_IMAGE`) because there is no old release to preserve; the migration quiesce overlay
  still keeps `worker` stopped until the one-shot migration completes, and the
  CDC quiesce overlay keeps `analytics-worker`,
  all three metric-stream ClickHouse sinks, and `processing-reconciliation` stopped.
- After the pre-migration stack apply, the workflow waits for Postgres and
  ClickHouse, runs migrations, and then performs the pruned deploy with the
  requested immutable image (`APP_IMAGE`) while `analytics-worker`,
  all three metric-stream ClickHouse sinks, and `processing-reconciliation` remain
  quiesced. The final stack deploy restores all five.

This preserves migration gating while remaining safe for both warm updates and scratch deployments.

### Deployment Runbook: Traefik Subdomain 404

For a `404 page not found` on an active Traefik route, use:

- `docs/traefik-subdomain-404-runbook.md`

### Deployment Runbook: Stale ClickHouse Body Measurements

If a recent body measurement is missing from ClickHouse-backed reads, use:

- `docs/clickhouse-body-measurement-staleness-runbook.md`

## Management UIs

Pipedash is the enabled GitHub Actions dashboard at the configured hostname
`https://pipedash.dofek.fit`. It uses native password authentication, a dedicated
Dofek-scoped GitHub token and a persistent SQLite volume. The
[Pipedash runbook](pipedash/README.md) covers setup, focused views, credentials,
upgrades and access verification; see the upstream
[self-hosting guide](https://pipedash.app/docs/deployment/docker).

The base stack defines Portainer, Netdata, Databasus, CloudBeaver, pgAdmin, and
PeerDB UI services and routes. Databasus remains active because it owns the
PostgreSQL backup schedule. `deploy/stack.oracle.yml` sets the other management
services to zero replicas in production, so a DNS response or Traefik 404 for
one of their historical hostnames does not mean that UI should be running.

## Activity image storage

Provider activity image originals use the private `dofek-activity-media` R2
bucket declared in `storage.tf`, selected by `ACTIVITY_MEDIA_R2_BUCKET`, which
`docker-compose.yml` sets on web and worker. Provision the bucket through Terraform
before deploying image acquisition. Reuse the existing Infisical credentials
`R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` with the configured `R2_ENDPOINT`.
The media bucket has no
age-based expiry or public domain. Access uses authenticated, five-minute
signed GET URLs; treat those URLs as bearer credentials
([Cloudflare presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)).
Account erasure must remove the user's complete `images/<user-id>/` prefix.
