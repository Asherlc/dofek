# Dofek (דופק)

[![CI](https://github.com/Asherlc/dofek/actions/workflows/ci.yml/badge.svg)](https://github.com/Asherlc/dofek/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/Asherlc/dofek/graph/badge.svg)](https://codecov.io/gh/Asherlc/dofek)
[![Knip](https://img.shields.io/badge/Knip-enabled-4F46E5)](https://knip.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Biome](https://img.shields.io/badge/Biome-60a5fa?logo=biome&logoColor=white)](https://biomejs.dev/)
[![pnpm](https://img.shields.io/badge/pnpm-F69220?logo=pnpm&logoColor=white)](https://pnpm.io/)

Provider-agnostic fitness and health data ingestion, analytics, and
visualization. Dofek connects fitness, sleep, nutrition, body-composition, and
training sources to a shared data model served by web and iOS clients.

## Start Here

- [Documentation index](docs/README.md): architecture, product flows, provider
  research, and operational runbooks.
- [Database model](docs/schema.md): canonical storage rules and schema.
- [Provider guide](docs/adding-a-provider.md): provider interfaces,
  authentication, ingestion, and tests.
- [Testing guide](docs/testing.md): test tiers, Docker dependencies, and local
  recovery.
- [Development environment](docs/development-environment.md): pinned tools,
  cloud initialization, Dev Containers, CodeGraph, and RTK.
- [Deployment guide](deploy/README.md): production topology, release flow,
  secrets, and diagnostics.
- [Analytics guide](analytics/README.md): dbt-owned ClickHouse models and
  bounded builds.
- [Processing-status runbook](docs/processing-status-runbook.md): end-to-end
  ingestion and analytics evidence.
- [Database backup runbook](docs/database-backup-recovery-runbook.md):
  Databasus health, R2 freshness, and isolated restore verification.

## Architecture

```text
API and import providers ──> sync/import workers ──> Postgres (fitness.*)
                                  │                       │
                                  │                       └─ PeerDB CDC
                                  │                              │
High-volume sensor samples ──────┴─> Kafka ────────────────────> ClickHouse
                                        │                         │
                                        └─> Cloudflare R2 archive │
                                                                  │
                          Web app and iOS app <── Express + tRPC ──┘
                                              │
                                              └─ Redis + BullMQ
```

- Postgres owns relational application state and lower-volume raw health data.
- High-volume `metric_stream` events bypass Postgres. Kafka is the ingest log
  with tiered storage in Cloudflare R2; ClickHouse is the serving copy. See the
  [Kafka retention audit](deploy/kafka/retention-policy.md).
- PeerDB mirrors lower-volume `fitness.*` tables into `postgres_fitness.*` in
  ClickHouse.
- Incremental dbt models under `analytics/models/` produce expensive derived
  analytics outside request paths. The serialized analytics worker also calls
  the pure [`@dofek/cycling-power`](packages/cycling-power/README.md) algorithms
  through its [bounded projector](src/analytics/README.md); dbt inputs precede
  projection and the dependent activity-power model follows it. Dated manual FTP
  is combined with normalized power by the server; estimates run only on request
  beside the FTP setting. Derived sensor analytics
  are never written back to Postgres.
- Express and tRPC serve both clients. BullMQ workers use Redis for scheduled
  syncs, imports, exports, post-sync work, and analytics cleanup.

See [the metric-stream architecture](docs/clickhouse-metric-stream.md),
[the schema guide](docs/schema.md), and
[the deployment architecture](deploy/README.md) for the detailed contracts.

## Prerequisites

- [mise](https://mise.jdx.dev/getting-started.html) at the minimum version
  declared in [`mise.toml`](mise.toml). mise installs Node, pnpm, Python, uv,
  Infisical, CMake, Ninja, CodeGraph, RTK, and the remaining portable CLI tools
  from the reviewed checksums in [`mise.lock`](mise.lock).
- Docker with Compose.
- Outside the Dev Container: Git, a C/C++ compiler, and a bootstrapped vcpkg
  checkout exposed through `VCPKG_ROOT`. The container supplies these from its
  pinned [`Dockerfile`](.devcontainer/Dockerfile); vcpkg documents its
  [bootstrap process](https://learn.microsoft.com/vcpkg/get_started/get-started).
- Infisical CLI access to this repository's linked project. Local commands that
  need application secrets fail if `infisical export --env=prod` cannot run;
  see [Infisical CLI documentation](https://infisical.com/docs/cli/overview).

## Quick Start

```bash
MISE_LOCKED=1 mise install --locked
mise exec -- infisical login
mise run cloud:init
```

`mise run cloud:init` installs workspace dependencies, initializes CodeGraph,
verifies RTK, starts Postgres, ClickHouse, Redis, and Redpanda on
workspace-specific local ports and writes those ports to `.env.local`.
It then loads the checked-in environment plus Infisical secrets,
applies Postgres migrations, and applies ClickHouse migrations.
See [the development-environment guide](docs/development-environment.md) for
cloud prebuilds, non-interactive authentication, and the macOS/iOS profile.

For the complete local CDC topology, start the PeerDB Compose overlay and
configure its mirrors:

```bash
pnpm compose -- -f docker-compose.yml -f docker-compose.peerdb.yml up -d
pnpm clickhouse-cdc
```

Always invoke Compose through `pnpm compose --`; the wrapper pins the physical
workspace, project name, and project directory so concurrent Conductor
workspaces remain isolated. Docker documents the same isolation controls in
[project names](https://docs.docker.com/compose/how-tos/project-name/) and
[`--project-directory`](https://docs.docker.com/reference/cli/docker/compose/).

## Development

Run the main processes in separate terminals:

```bash
# Provider sync runner
pnpm dev

# Express + tRPC API
pnpm --dir packages/server dev

# Vite web app
pnpm --dir packages/web dev

# Expo mobile app
pnpm --dir packages/mobile start
```

Useful repository commands:

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm test:integration
pnpm test:all
pnpm test:changed
pnpm test:changed:all
pnpm storybook:web
pnpm storybook:mobile
```

Before `pnpm lint`, start the workspace's ClickHouse service with
`pnpm compose -- up -d --wait clickhouse`. For a new workspace, initialize
`.env.local` first with `pnpm compose:env --write`. Full lint includes
[dbt-templated analytics SQL checks](analytics/.sqlfluff); see
[integration dependencies](docs/testing.md#integration-dependencies).

`pnpm test` and `pnpm test:changed` are Docker-free unit/mobile tiers.
Database-backed tests run through the integration or `:all` commands, which
start the workspace's Compose dependencies. See [docs/testing.md](docs/testing.md)
before running or changing integration tests.

## Repository Map

```text
.
├── src/                    Root package: providers, sync, queues, and DB access
├── packages/server/        Express + tRPC API
├── packages/web/           Vite + React web client
├── packages/mobile/        Expo + React Native iOS client and native modules
├── packages/               Shared domain packages and provider clients
├── analytics/              Incremental dbt models for ClickHouse
├── drizzle/                Forward-only Postgres migrations
├── native/fit-decoder/     C++ Garmin FIT streaming decoder
├── scripts/                TypeScript repository and operational tooling
├── cypress/                Browser end-to-end tests
├── deploy/                 Terraform and Docker Swarm production configuration
└── docs/                   Architecture, research, runbooks, and history
```

[`pnpm-workspace.yaml`](pnpm-workspace.yaml) is the canonical package list.
Package-local READMEs describe public responsibilities and usage; adjacent
`AGENTS.md` files contain agent-only implementation guidance.

Shared cross-client logic belongs in domain packages such as
`@dofek/format`, `@dofek/scoring`, `@dofek/nutrition`, `@dofek/training`,
`@dofek/stats`, `@dofek/onboarding`, and `@dofek/providers`. Web and mobile
clients render server-computed metric values rather than recomputing them.

[`@dofek/climbing-catalogue`](packages/climbing-catalogue/README.md) is an
independent public library for climbing route discovery and identity evidence.
Dofek's [catalogue service](src/climbing-catalogue.ts) supplies application cache
policy; [source composition](src/climbing-catalogue-sources.ts) supplies credentials
and rate-limited transport.

The worker defaults to theCrag's browser JSON search without credentials.
Set `THECRAG_CATALOGUE` to `browser` for that default, `disabled` to opt out,
or `{"environment":"production","applicationKey":"..."}` for approved API access.
The worker counts failed searches by mode and keeps other providers' results
available. Check access and cache permissions before deploying. See the
[catalogue runbook](docs/thecrag.md#informational-catalogue) and
[theCrag's application API terms](https://www.thecrag.com/article/API).

## Data and Provider Contracts

- Providers implement the interfaces in
  [`src/providers/types.ts`](src/providers/types.ts) and register through the
  provider registry.
- API, credential, OAuth, config, and import-only providers are cataloged in
  [`src/providers/README.md`](src/providers/README.md); this code-adjacent
  catalog is authoritative instead of a duplicated count in this file.
- Apple Health upload/import and native WHOOP BLE capture enter through
  web/mobile ingestion paths outside the scheduled provider registry.
- Raw records retain provider and source attribution. Deduplication happens in
  queries and read models, never by discarding records during ingestion.
- Nutrients use row-based canonical storage in `fitness.food_entry_nutrient`. `fitness.v_nutrition_provider_daily`
  retains raw per-provider totals; serving totals derive from
  `fitness.v_nutrition_daily`, which resolves one contribution set at query
  time and reports ambiguous overlaps explicitly. See the
  [canonical nutrition schema](src/db/schema/nutrition.ts).

## Connect to Dofek

Third-party apps can [register an integration](https://dofek.fit/developer-integrations) and request permission to post activity summaries or FIT files. See the [developer guide](https://dofek.fit/activity-api.html), [OpenAPI contract](packages/web/src/public/activity-api.openapi.yaml) and [authorization flow tests](packages/server/src/mcp/oidc.integration.test.ts).

## Authentication and Secrets

The clients support email/password authentication, configured Google or Apple
identity providers, and eligible data-provider login flows. The server
advertises the available methods through `/api/auth/providers`; see
[the app-password guide](docs/app-password-auth.md) and
[`src/auth/README.md`](src/auth/README.md).

Garmin connects through the approved application's OAuth flow and receives new
data through official push delivery. Existing history and account-export ZIP
imports remain available; users with legacy private tokens must reconnect.
See the [Garmin guide](docs/garmin.md) for Starter limits, required application
configuration, and the deployment checks before releasing portal delivery
([provider implementation](src/providers/garmin/provider.ts),
[authorization migration](drizzle/0156_garmin_official_authorization.sql)).

Committed `.env` files contain non-secret configuration. Infisical contains
secrets such as client secrets, tokens, private keys, and encryption keys.
Production CI exports those values to a short-lived runner file; it does not
store them on the server. Follow
[the production-secrets runbook](deploy/README.md#production-secrets) when
adding or rotating a secret.

## Schema and Migrations

- `drizzle/0000_baseline.sql` is the fresh-Postgres baseline; later migrations
  are forward-only and tracked by `drizzle/meta/_journal.json`.
- ClickHouse migrations are ordered TypeScript modules in
  `src/db/clickhouse-migrations/`.
- `pnpm setup-db` is the canonical fresh-database bootstrap.
- `pnpm generate` creates a Drizzle migration and regenerates schema diagrams.
- Deploy migrations must remain schema-only. Large backfills and read-model
  refreshes require bounded, resumable operational tooling and a separate
  runbook.

See [docs/schema.md](docs/schema.md) and the
[ClickHouse read-model deploy runbook](docs/clickhouse-read-model-deploy-runbook.md).

## Deployment

The production image uses Node 26 and contains the Express server, built web
assets, migrations, workers, sync entrypoints, and the native FIT decoder.
GitHub Actions deploys the application image as a single Docker Swarm release
to the OCI host. Terraform is an explicit infrastructure operation; server
release admission checks apply evidence when Terraform declarations change.

Do not deploy production manually from this overview. Follow
[`deploy/README.md`](deploy/README.md) for migration ordering, Infisical
injection, health gates, rollback boundaries, and diagnostics.

To check when production last deployed or why merged changes have not released,
follow [Checking the Latest Production Deployment](deploy/README.md#checking-the-latest-production-deployment).
Inspect Release / Production's server job and correlate it with the running image; the procedure
also checks whether automatic deployment is disabled.

## Documentation Policy

`docs/README.md` separates current reference documentation from dated design
and incident records. Update active docs whenever behavior, commands, or
operations change. Preserve historical plans and incident evidence as records;
do not treat them as current instructions.
