# Testing Notes

## CI check ownership

This map records the owner of every check that currently gates merges or
releases. Ownership labels describe extraction boundaries:
**Repository safety**, **Server/web**, **Mobile JavaScript**, **Native mobile**,
**Infrastructure**, **Other packages**, and **Shared prerequisite**. A shared
prerequisite still combines lanes and must remain wired to every caller until an
equivalent partition is verified. No check may disappear when the mixed `Test`,
`Build Mobile`, and `CI` workflows are split; see
[the release-gates design](superpowers/specs/2026-11-14-independent-release-gates-design.md#release-units-and-gate-ownership).

### Protected merge contexts

Classic branch protection and the active `Required CI checks` ruleset both
require GitHub Actions contexts (`app_id` 15368). The merge-blocking set is their
union. `Build Mobile / Mobile Build Gate` appears only in classic branch
protection today, so removing either protection source without a verified
replacement would narrow the required set.

| Check context | Protection source |
| --- | --- |
| `SAST Scan` | Classic branch protection and ruleset |
| `CodeQL Analysis (javascript-typescript)` | Classic branch protection and ruleset |
| `CI Gate` | Classic branch protection and ruleset |
| `Test / Lint & Static Analysis` | Classic branch protection and ruleset |
| `Test / Security & Dependencies` | Classic branch protection and ruleset |
| `Test / Unit & Integration Tests` | Classic branch protection and ruleset |
| `Test / E2E Tests (Web)` | Classic branch protection and ruleset |
| `Test / Mutation Testing` | Classic branch protection and ruleset |
| `Build Mobile / Mobile Build Gate` | Classic branch protection only |

### Current workflow groups

The [Actions entry-point guide](../.github/workflows/README.md) describes sidebar
names and manual operations. CI retains validation and builds; automatic
production publication runs in `Release / Production` (`deploy-web.yml`) after
the originating CI run completes. Its selection step verifies the exact source
and original per-target prerequisites from an attempt-scoped artifact; it does
not treat the overall CI conclusion as a substitute for those gates. Executable
fixtures in `deploy-web.test.ts` cover source/run rejection and independent target
failures. Cross-workflow downloads use the originating run and artifact ID, as
documented by [download-artifact](https://github.com/actions/download-artifact#download-artifacts-from-other-workflow-runs-or-repositories).

`check-repository.yml`, `check-shared.yml`, `check-server.yml`, and
`check-mobile.yml` are reusable workflows called independently by `ci.yml`.
Each lane receives and checks the caller's full commit SHA. The server lane
keeps the existing full unit and integration coverage merge; the shared lane
adds an independently thresholded shared-package unit and coverage run for
mobile consumers, while server consumers retain the original aggregate.

| Reusable workflow | Owned checks |
| --- | --- |
| `check-repository.yml` | Repository security, dependency, license, workflow, infrastructure, and general repository checks |
| `check-shared.yml` | Shared package typechecks and unit tests, import-boundary and review-scenario policies, shared TypeScript mutation checks |
| `check-server.yml` | Root/server/web typechecks, database-free root plus server SQL/regression lint, full unit/integration coverage, FIT/CDC/Pulsar/BookKeeper, web E2E, image scan, server TypeScript mutation |
| `check-mobile.yml` | Mobile typecheck, telemetry/route policies, mobile tests, SwiftLint/Periphery/Swift tests, native mutation campaign |
| `test.yml` | Compatibility reporting jobs under the existing protected `Test / …` names; it does not rerun checks |
| `ci.yml` | Change detection, lane/build orchestration, and the existing `CI Gate` status |

The inventory below preserves the original job IDs and check names from before
extraction, so reviewers can map the historical combined workflow to its new
owners. The protected merge contexts remain listed above.

### Knip

The Knip job runs two required checks against the same candidate commit.
`pnpm knip` examines the full workspace, including tests, stories and development
dependencies. `pnpm knip --production` traces runtime imports from the
production entry points, including the server, workers, migrations and Expo
routes. In [knip.json](../knip.json), suffix custom production entry and project
patterns with `!`. Keep test fixtures in test support paths so production mode
can identify source code that has lost its runtime callers.
[Knip production mode](https://knip.dev/features/production-mode)

### Historical job inventory

Before extraction, `test.yml` owned most test, lint, and policy jobs. This
inventory preserves those original job IDs and their owner assignments.

| Original workflow | Job ID | Displayed check | Owner |
| --- | --- | --- | --- |
| `test.yml` | `secret-scan` | Secret Scan | Repository safety |
| `test.yml` | `audit` | Dependency Audit | Repository safety |
| `test.yml` | `license-check` | License Check | Repository safety |
| `test.yml` | `action-pinning` | Action Pinning | Repository safety |
| `test.yml` | `image-scan` | Image Vulnerability Scan | Server/web |
| `test.yml` | `security-gate` | Security & Dependencies | Shared prerequisite (aggregate; repository safety plus server image scan) |
| `test.yml` | `actionlint` | Actionlint | Repository safety |
| `test.yml` | `lint` | Lint | Shared prerequisite (database-free root lint plus server SQL/regression checks) |
| `test.yml` | `stylelint` | Stylelint | Server/web |
| `test.yml` | `yamllint` | YAMLLint | Repository safety |
| `test.yml` | `openapi-lint` | OpenAPI Lint | Server/web |
| `test.yml` | `dotenv-lint` | Dotenv Lint | Repository safety |
| `test.yml` | `tflint` | TFLint | Infrastructure |
| `test.yml` | `sqlfluff` | SQLFluff | Server/web |
| `test.yml` | `typecheck-discover` | Discover packages to typecheck | Shared prerequisite |
| `test.yml` | `typecheck` | Typecheck (`<package>`) | Shared prerequisite (root plus every package typecheck, including mobile) |
| `test.yml` | `sherif` | Sherif | Repository safety |
| `test.yml` | `knip` | Knip | Repository safety |
| `test.yml` | `spellcheck` | Spell Check | Repository safety |
| `test.yml` | `import-boundaries` | Import Boundaries | Shared prerequisite (cross-client dependency policy) |
| `test.yml` | `python-checks` | Python Checks | Other packages (ML) |
| `test.yml` | `hadolint` | Dockerfile Lint | Infrastructure |
| `test.yml` | `terraform-validate` | Terraform Validate | Infrastructure |
| `test.yml` | `check-dns-records` | DNS Record Coverage | Infrastructure |
| `test.yml` | `swiftlint` | SwiftLint | Native mobile |
| `test.yml` | `periphery` | Periphery | Native mobile |
| `test.yml` | `quality-gate` | Lint & Static Analysis | Shared prerequisite (aggregate) |
| `test.yml` | `test-unit` | Unit Tests | Shared prerequisite (root/shared/server and other package units; excludes mobile) |
| `test.yml` | `test-fit-decoder` | Native FIT Decoder | Server/web |
| `test.yml` | `test-integration` | Integration Tests (`<shard>`/5) | Server/web |
| `test.yml` | `test-peerdb-integration` | PeerDB CDC Integration | Server/web |
| `test.yml` | `coverage` | Coverage | Shared prerequisite (unit plus integration; excludes mobile) |
| `test.yml` | `test-bookie-evacuation` | Native BookKeeper Evacuation | Server/web |
| `test.yml` | `test-gate` | Unit & Integration Tests | Server/web (aggregate; coverage remains shared) |
| `test.yml` | `test-e2e-web` | E2E Tests (Web) | Server/web |
| `test.yml` | `check-mobile-changes` | Check Mobile Changes | Mobile JavaScript |
| `test.yml` | `test-mobile` | Mobile Tests | Mobile JavaScript |
| `test.yml` | `test-swift` | Swift Tests | Native mobile |
| `test.yml` | `mutation-prep` | Mutation Prep | Server/web (TypeScript discovery; mobile paths excluded) |
| `test.yml` | `mutation` | Stryker (`<shard>`) | Server/web (TypeScript) |
| `test.yml` | `mutation-swift-prep` | Prepare Swift mutation shards | Native mobile |
| `test.yml` | `mutation-swift` | Swift Mutation Testing (`<file>`, shard `<n>`) | Native mobile |
| `test.yml` | `mutation-swift-merge` | Verify complete Swift mutation campaign | Native mobile |
| `test.yml` | `mutation-gate` | Mutation Testing | Shared prerequisite (aggregate) |
| `test.yml` | `migration-lint` | Migration Lint | Server/web |
| `test.yml` | `test-all-gate` | Test Gate | Shared prerequisite (aggregate) |
| `build-mobile.yml` | `build-metro-bundle` | Metro Bundle | Mobile JavaScript |
| `build-mobile.yml` | `build-ios-native` | iOS Native Build | Native mobile |
| `build-mobile.yml` | `build-watchos` | watchOS Build | Native mobile |
| `build-mobile.yml` | `lint-ios-podspecs` | iOS Podspec Lint | Native mobile |
| `build-mobile.yml` | `mobile-gate` | Mobile Build Gate | Native mobile (aggregate) |
| `ci.yml` | `detect-changes` | Detect Changes | Shared prerequisite |
| `ci.yml` | `build-mobile` | Build Mobile | Mobile JavaScript and Native mobile |
| `ci.yml` | `build-web` | Build Web | Server/web |
| `ci.yml` | `build-zepp` | Build Zepp | Other packages (Zepp) |
| `ci.yml` | `test` | Test | Shared prerequisite (calls the mixed `test.yml`) |
| `ci.yml` | `ci-gate` | CI Gate | Shared prerequisite (aggregate) |
| `ci.yml` | `build-docker` | Build Docker | Server/web |
| `ci.yml` | `build-ota` | Build OTA | Server/web (OTA hosting image) |
| `ci.yml` | `build-docker-ml` | Build Docker ML | Other packages (ML) |
| `ci.yml` | `build-storybook` | Build Storybook | Server/web |
| `ci.yml` | `build-storybook-mobile` | Build Mobile Storybook | Mobile JavaScript |
| `ci.yml` | `storybook-preview` | Storybook Preview | Shared prerequisite (selects web and mobile Storybook) |
| `semgrep.yml` | `scan` | SAST Scan | Repository safety |
| `codeql.yml` | `analyze` | CodeQL Analysis (javascript-typescript) | Repository safety |

### Root lint subcommands

`pnpm lint` is not a single owner. Keep these commands with their current lanes
when the monolithic `Test / Lint` job is split.

| Command | Owner |
| --- | --- |
| `pnpm lint:sandbox` | Shared prerequisite (aggregate) |
| `pnpm lint:exact-versions` | Repository safety |
| `biome check .` | Repository safety |
| `pnpm lint:suppressions` | Repository safety |
| `pnpm lint:workflow-downloads` | Repository safety |
| `pnpm lint:analytics-policy` | Server/web |
| `pnpm provider-derived-metric-policy` | Server/web |
| `pnpm lint:mobile-telemetry` | Mobile JavaScript |
| `pnpm lint:web-stories` | Server/web |
| `pnpm lint:review-scenarios` | Shared prerequisite (selects web and mobile) |
| `pnpm check:mobile-app-routes` | Mobile JavaScript |
| `pnpm lint:css` | Server/web |
| `pnpm lint:openapi` | Server/web |
| `pnpm lint:analytics-sql` | Server/web |
| `pnpm lint:migrations` | Server/web |

The `lint` job also reruns three targeted TypeScript tests for ClickHouse
migration ordering and deduped activity payloads; those remain server-owned SQL
behavior and must not be dropped with the database-free commands.

### Source, test, coverage, and mutation ownership

- **Unit tests**: `vitest run --project unit` includes root `src`, `analytics/models`,
  `.github/workflows`, `entrypoint.test.ts`, `packages/*/src` except
  `packages/mobile`, the explicit Zepp package trees, and `scripts`. Mobile has a
  separate `--project mobile` from [`packages/mobile/vitest.config.ts`](../packages/mobile/vitest.config.ts).
  `unit-shared` selects the complete package-source suites outside server, web,
  and mobile; mobile changes run that suite alongside the full mobile project.
  The server lane retains the full original `unit` suite, including shared and
  tooling tests, rather than replacing it with a changed-file subset.
- **Integration tests**: the `integration` Vitest project requires real
  PostgreSQL/ClickHouse/Redis fixtures and runs as six duration-balanced shards.
  PeerDB and Pulsar/BookKeeper suites are separate projects and jobs. All remain
  server/web owned.
- **Coverage**: the server `coverage` job merges `coverage-unit` with all six
  `coverage-integration-*` artifacts and enforces lines 93.5%, branches 89%,
  functions 94.5%, statements 93.5%, plus 80% diff coverage on changed lines.
  The shared check separately applies those same global floors and the same 80%
  changed-line floor to the shared package source selection. Mobile coverage is
  not merged or thresholded. The server aggregate remains the authoritative
  combined report for server changes.
- **TypeScript mutation**: `check-shared.yml` and `check-server.yml` use
  `prepare-mutation-shards.ts` to partition the existing changed-line Stryker
  campaign by source owner. Both use the original break 75 and high/low 100/90
  thresholds and exclusions; the shared campaign uses the complete `unit-shared`
  test project. Mobile changes select the shared lane, while Swift mutation
  remains in the native mobile campaign.
- **Native mutation and tests**: Swift mutation plans and shards run per owning
  package; `Swift Tests` separately runs Background Refresh, Core Motion, WHOOP
  BLE, HealthKit coverage, and Watch transfer tests. HealthKit coverage requires
  90% lines and functions for the three listed Swift sources. Native FIT decoder
  `ctest` and native BookKeeper evacuation stay with server/web.

### Baseline timing sample

These are representative run totals (`createdAt` to `updatedAt`) from
2026-11-14–15 UTC, not an SLA. Queue time is the delay before the first job
starts; active time excludes that queue.

| Lane | PR run | Main CI | Production run |
| --- | --- | --- | --- |
| Mobile ([#3346](https://github.com/Asherlc/dofek/pull/3346)) | [2998s, 104s queue](https://github.com/Asherlc/dofek/actions/runs/43656086404) | [1638s](https://github.com/Asherlc/dofek/actions/runs/43660305552) | [2127s](https://github.com/Asherlc/dofek/actions/runs/43662538842) |
| Server ([#3341](https://github.com/Asherlc/dofek/pull/3341)) | [1287s](https://github.com/Asherlc/dofek/actions/runs/43560142510) | [1923s, 440s queue](https://github.com/Asherlc/dofek/actions/runs/43562021205) | [1945s](https://github.com/Asherlc/dofek/actions/runs/43564535570) |
| Shared/infra ([#3339](https://github.com/Asherlc/dofek/pull/3339)) | [1091s, 40s queue](https://github.com/Asherlc/dofek/actions/runs/43555905294) | [1063s](https://github.com/Asherlc/dofek/actions/runs/43557566903) | [2193s](https://github.com/Asherlc/dofek/actions/runs/43558976976) |
| Shared dependency ([#3336](https://github.com/Asherlc/dofek/pull/3336)) | [6509s, 774s queue](https://github.com/Asherlc/dofek/actions/runs/43519854210) | not observed | not observed |

The dominant job is usually `Build Mobile / iOS Native Build` (1213–1462s),
including on the server-only #3341 PR, where the current change detector maps the
root server package to mobile through the workspace dependency graph and runs the
full mobile build. Integration shards reach 842–894s. The production stack
job reaches 1714–1778s. Terraform and TestFlight deployment records add
independent timestamps: #3346 recorded Terraform 01:19:34–01:19:52 and
TestFlight 01:52:09–01:54:45; #3341 recorded Terraform 06:04:45–06:05:07 only;
#3339 recorded Terraform 04:55:19–04:55:41 and TestFlight 05:28:31–05:31:36.

The PR-open to deployed-release loop separates into review, main validation, and
rollout. For these samples, PR open to merge took 23m (#3341), 27m (#3339), and
1h07m (#3346); that span includes human review and the PR run, which the run
timestamps alone cannot separate. Merge to main CI start was 3–4s, main CI took
17m43s–32m03s, and main CI completion to production start was 2–3s. The
production run then took 32m25s–36m33s through Terraform and, where present,
TestFlight finalization. Deployment records end at the named environment/task,
not at App Store tester availability.

Baseline limitations: one representative run per lane; totals include queue and
runner setup; job durations include dependency installation and artifact
transfer; deployment totals include whichever Terraform/TestFlight records that
commit produced; sampled run history is bounded and timings drift with runner
capacity and cache state. The dependency PR had no observable main CI or deploy
run, so it contributes no release pairing. Raw evidence remains in the
implementation workspace, not this runbook.

### Independent release validation snapshot (2026-11-15)

PR #3348's last completed pre-Task-7 workflow run was [CI run
43728671501](https://github.com/Asherlc/dofek/actions/runs/43728671501) on
`c02d5b35c59cee60f1ba586b730beb52bd660d1a`. It completed 84 jobs: 74
succeeded and 10 expected jobs were skipped; none failed or were cancelled.
All nine protected merge contexts listed above passed. The run took 29m11s
from creation to completion, including 1m25s before its first job and 27m45s
from first job start to last job completion. Its server unit/integration,
coverage, E2E, mobile, native, lint, and security jobs provide actual PR-run
evidence for this revision.

The run's PR-side GitHub navigation was checked in the native UI: PR Checks →
CI → exact run → rendered release summary → artifacts → the `Build Mobile / iOS
Native Build` producer job. The summary linked the candidate merge revision to
PR #3348 and correctly marked server, OTA, and TestFlight production as not
applicable on a pull request. The producer-job link is
[here](https://github.com/Asherlc/dofek/actions/runs/43728671501/job/132856778332).
No signed archive is built on the PR path, so archive navigation was not
verified there.

This is validation evidence, not a measured release improvement. The run's
29m11s duration falls within the historical 17m43s–32m03s main-CI range; it
does not establish a faster full PR-to-deployment path. No post-merge main
publisher or production rollout has run for this change. The existing baseline
keeps queue, CI, rollout, and PR-open-to-merge timing separate; the historical
23m–1h07m PR-open-to-merge spans include both automated validation and human
review, so review time cannot be isolated from those samples. This draft PR has
no measured human-review-to-merge interval or after-deployment timing.

The implementation retains explicit shared dependencies: the repository
safety lane, including its secret and dependency checks, gates the affected
publishers; SAST and CodeQL remain required PR merge contexts. Shared TypeScript
mutation still gates mobile, the full server unit/integration/coverage path
remains, and the existing `Build Mobile / Mobile Build Gate` remains required by
mobile publishers. These are residual validation costs, not proof of complete
lane isolation. Main-branch partial-failure, mobile-only/server-only/shared release,
and live supersession examples remain pending an authorized merge and safe
initialization of the existing server and OTA live-baseline receipts. Do not
manufacture production failures or bypass those baseline guards to create
examples. Task 6's executable fixtures cover rendered partial-success,
blocked, failure, unchanged, and superseded summary outcomes; workflow gate and
publication fixtures cover selected failure/cancellation/unexpected skip,
empty selections, ordering, and recovery without production writes.

## Native Swift mutation testing

Run the [native mutation runner](../scripts/run-swift-mutation.ts) from the
repository root with Xcode's Swift toolchain on macOS ARM64. Install the
checksum/provenance-pinned MutantKit declared in [mise.toml](../mise.toml)
and [mise.lock](../mise.lock):

```bash
mise install --locked github:juntaki/mutantkit
mise exec -- pnpm tsx scripts/run-swift-mutation.ts --base origin/main
```

The base comparison uses Git's merge base with `HEAD`, so unrelated commits on
main and uncommitted-only paths are not selected. MutantKit tests the working
copy of each selected package. For each changed Swift file, the
runner finds the owning `Package.swift`, reads SwiftPM's compiled source
inventory, and keeps non-test Swift targets. Test files, manifests and excluded
Expo bridge files do not become mutation inputs. See the
[Git comparison contract](https://git-scm.com/docs/git-diff) and
[SwiftPM describe command](https://github.com/swiftlang/swift-package-manager/blob/main/Sources/Commands/PackageCommands/Describe.swift).

The [canonical configuration](../packages/mobile/mutantkit.yml) is shared by
package-local symlinks. Each run derives an exact source scope while retaining
the owning package's full tests. The runner validates source with the official
Swift compiler and matches the plan's complete source inventory and hashes.
The runner rechecks those hashes immediately after execution. Zero-candidate
plans must retain the complete pinned default operator catalogue.
An official verified plan with zero candidates is reported as not applicable,
without a mutation score; its compiler, source and verification evidence is
retained. Missing or malformed selected source still fails. See MutantKit's
[planning interface](https://github.com/juntaki/mutantkit/blob/1e345263e36e1658adeed6ae919b7f5875a2601b/Sources/CLI/Commands/PlanCommand.swift)
and [configuration loading](https://github.com/juntaki/mutantkit/blob/1e345263e36e1658adeed6ae919b7f5875a2601b/Sources/CLI/ConfigurationLoader.swift).

Zero-candidate mutation classification does not replace the owning package's
required functional baseline. The separate `Swift Tests` CI job runs the full
WHOOP BLE package with `swift test`, alongside Background Refresh, Core Motion,
HealthKit coverage and Watch transfer tests; see the
[functional baseline job](../.github/workflows/test.yml) and
[WHOOP BLE package tests](../packages/mobile/modules/whoop-ble/Package.swift).

Preparation (`--base origin/main --prepare`) writes a commit-bound campaign
manifest and full per-file plans under `reports/swift-mutation/`. The pinned
tool's [official sharding](https://github.com/juntaki/mutantkit/blob/1e345263e36e1658adeed6ae919b7f5875a2601b/Sources/MutationPlanner/PlanSharding.swift)
partitions every candidate into workers of at most twelve candidates. Uneven
hash partitions are reshaped by increasing the shard count, never by removing
candidates. Workers (`--job '{"file":"<repository-relative.swift>","shard":0}'`)
retain the full owning-package tests and the existing 30-minute step timeout.

Keep every plan, derived configuration, report, verification output and raw
evidence archive. The required merge (`--merge`) revalidates every shard archive
and uses the [official merge command](https://github.com/juntaki/mutantkit/blob/1e345263e36e1658adeed6ae919b7f5875a2601b/Sources/CLI/Commands/MergeCommand.swift)
against the original full plan. Missing, duplicate or changed candidate IDs,
stale sources and failed baselines fail. A shard may contain only unviable
mutants, but each nonempty full-file campaign requires positive measured work.
The required CI aggregate includes preparation, every selected worker and the
full-plan merge, including reverification of zero-candidate files. Inspect
individual matrix outcomes as well as the aggregate; see [CI wiring](../.github/workflows/test.yml) and official
[report reverification](https://github.com/juntaki/mutantkit/blob/1e345263e36e1658adeed6ae919b7f5875a2601b/Sources/MutationModel/ReportReverification.swift).

Each recorded command retains separate `.command.stdout.log` and
`.command.stderr.log` files; `.command.json` holds their paths and the command's
status, signal and startup error when present. File-descriptor recording avoids
the captured-output limit, while human diagnostics replay in bounded chunks
after synchronous completion. Machine verification JSON remains separate; see
[Node subprocess stdio](https://nodejs.org/api/child_process.html#optionsstdio)
and the [runner](../scripts/run-swift-mutation.ts).

Review surviving mutants and add tests for real coverage gaps. Assertion kills,
confirmed crashes/timeouts, survivors, compile failures and inconclusive outcomes
remain distinct under the official
[outcome model](https://github.com/juntaki/mutantkit/blob/1e345263e36e1658adeed6ae919b7f5875a2601b/Sources/MutationModel/MutationOutcome.swift).
Nonempty plans retain the existing positive-work policy without a numeric
threshold; having candidates but no measurable outcomes still fails. Default optional independent assertion confirmation can
remain unverified; that status does not establish named-test attribution.
Native unit tests, app builds and Simulator checks remain separate;
physical background reconnection and capture still require a device.

For queue query tests, seed persisted SQLite rows directly instead of replaying
ingestion for every fixture and isolated mutation. SQLite supports bounded
set-based fixtures through [recursive CTEs](https://www.sqlite.org/lang_with.html#recursive_query_examples).
The [WHOOP store tests](../packages/mobile/modules/whoop-ble/Tests/WhoopBleSampleStoreTests.swift)
retain 10,000-row instruction-budget fixtures and cross the former 86,400-row
queue boundary through public append after restoring a persisted backlog. They
check actual stored rows as well as lifecycle counters. Keep public ingestion,
acknowledgment, erasure and failure paths under test; fixture setup must not
replace the behavior being verified. This reduces repeated fixture cost while
retaining the full mutation suite and existing CI deadlines.

## CI build caches

Docker layers use the existing central GHCR registry caches:
`ghcr.io/asherlc/dofek:server-buildcache`, `ghcr.io/asherlc/dofek:e2e-buildcache`,
and `ghcr.io/asherlc/dofek-ml:buildcache`. PR checks import these caches without
exporting; trusted main and manual builds publish them. See the
[image builds](../.github/workflows/build-docker.yml),
[ML build](../.github/workflows/build-docker-ml.yml),
[PR checks](../.github/workflows/test.yml), and
[manual builds](../.github/workflows/deploy.yml).
The E2E producer and consumers use matching `DEPENDENCY_CACHE_BUST` inputs.
Native build and dependency caches remain in GitHub Actions; its
[storage limits and least-recently-used eviction](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#usage-limits-and-eviction-policy)
make restored entries expendable. Docker's [registry cache backend](https://docs.docker.com/build/cache/backends/registry/)
keeps layer caches separate from published images and permits builds without a cache hit.
Caches are optional accelerators; successful cached builds do not establish cold-build
correctness or completion within CI deadlines. Validate cold builds separately.

## Integration Dependencies

### ClickHouse version parity and early CI feedback

Local Compose pins ClickHouse to the same exact version and image digest used
by the CI lint job. Keeping these engines aligned makes local checks exercise
the database version that CI uses. See [ClickHouse Docker version tags](https://clickhouse.com/docs/get-started/setup/self-managed/docker#versions).

Before the broader lint policies, that job runs three focused regressions
against its existing ClickHouse service: the migration column-order unit test,
the deduped-activity read-model integration test, and the payload dbt microbatch
tombstone integration test. The full lint step and all other required CI jobs
remain unchanged as merge gates. GitHub Actions runs steps in the order they
are declared, so these focused checks report failures earlier in the same job;
see [workflow step ordering](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idsteps).

If an existing local ClickHouse volume was created by a newer engine, keep that
volume and its data intact. Create a fresh Compose project suffix for the pinned
engine so it gets a separate volume; [Compose project names isolate environments](https://docs.docker.com/compose/how-tos/project-name/):

```bash
pnpm compose:env -- --project-suffix analytics-feedback --write
pnpm compose -- --project-suffix analytics-feedback up -d --wait clickhouse
set -a
source .env.analytics-feedback.local
set +a
pnpm exec vitest run --project unit src/db/clickhouse-migrations/0067_repair_local_time_column_order.test.ts --retry=0
pnpm exec vitest run --project integration src/db/deduped-activities-read-model.integration.test.ts --retry=0
pnpm exec vitest run --project integration src/db/activity-payload-dbt-microbatch.integration.test.ts -t "does not append payload-free tombstones across an unchanged production dependency slice" --retry=0
```

Run the source and test commands in the same shell so the focused checks use
the generated suffix environment and its ClickHouse endpoint. Do not use the
default full integration wrapper to qualify this suffix: it selects the
default workspace environment. These focused checks supplement the full CI
merge gates; they do not replace them.

The default and changed-test commands are intentionally Docker-free:

```bash
pnpm test
pnpm test:changed
pnpm test:coverage
```

Use an explicit integration command when database behavior is under test:

```bash
pnpm test:integration
pnpm test:integration -- src/db/db.integration.test.ts
pnpm test:peerdb-integration
pnpm test:all
pnpm test:changed:all
pnpm test:coverage:all
```

These commands start the current workspace's Postgres, ClickHouse, Redis, and
Redpanda services through `pnpm compose:up` and wait for their Compose health
checks before Vitest starts. Docker documents the `--wait` health-gated startup
behavior in its [Compose startup-order guide](https://docs.docker.com/compose/how-tos/startup-order/).
The command loads `.env.local` and sets `TEST_DATABASE_URL` to the workspace
Postgres URL. Redpanda-backed integration
tests receive the generated workspace-local `REDPANDA_BROKERS` value so they
cannot connect to another workspace's broker. `setupTestDatabase()` fails
immediately when the Postgres URL is absent; it never creates an unbounded
generic Testcontainers instance. Within a Vitest process it creates one
migrated template database and clones an isolated database for each test file.

### Native Pulsar qualification

The `:all` commands select the unit, mobile and integration projects; they do
not include `pulsar-integration`. See the [test command implementation](../scripts/run-tests.ts)
and [Vitest project configuration](../vitest.config.ts). Run the native tier explicitly:

```bash
pnpm exec vitest run --project=pulsar-integration src/metric-stream/bookie-evacuation.pulsar.integration.test.ts
```

This [fixture](../src/metric-stream/bookie-evacuation.pulsar.integration.test.ts)
requires a Linux Docker daemon with at least 2,816 MiB `MemAvailable` and a JDK.
It starts its own isolated `docker-compose.bookie-evacuation.yml` topology;
do not start `docker-compose.pulsar.yml` beforehand. The
[native CI job](../.github/workflows/test.yml) supplies the pinned tools.
Vitest documents [explicit project selection](https://vitest.dev/guide/projects).

### PeerDB CDC integration

`pnpm test:peerdb-integration` is the end-to-end CDC contract tier. It adds the
pinned PeerDB/Temporal stack from `docker-compose.peerdb.yml`, runs only
`*.peerdb.integration.test.ts`, and removes the current workspace's disposable
containers and volumes when it finishes. The suite builds the current
ClickHouse raw schema directly, creates mirrors from the checked-in production
contract, and proves that Postgres rows normalize through PeerDB while excluded
source columns remain absent from ClickHouse. This tier intentionally does not
replay heavyweight historical ClickHouse backfills. PeerDB documents table
mapping column exclusions in its
[CREATE MIRROR reference](https://docs.peerdb.io/sql/commands/create-mirror).

The stack runs PeerDB's catalog migration command before starting the API,
workers, and SQL server, following the upstream
[migration service ordering](https://github.com/PeerDB-io/peerdb/blob/v0.37.12/docker-compose.yml).
On startup or test failure, the runner prints container status and service logs
before teardown, preserving evidence from failed initialization services; see
[Compose logs](https://docs.docker.com/reference/cli/docker/compose/logs/).

The Vitest projects remain separate in CI: unit, mobile, six database integration
shards, and the PeerDB CDC integration tier are invoked explicitly. Stryker uses the Docker-free mutation config and
must not collect `*.integration.test.ts` files. CI mutation discovery therefore
only sends changed TypeScript files with a colocated `.test.ts` or `.test.tsx`
unit suite to Stryker; integration-only implementations are covered by the
integration shards instead of being counted as uncovered Docker-free mutants.
Use `pnpm test:integration` for integration behavior and `pnpm test:mutation`
for mutation quality; do not mix the two execution models.

For dbt first-build schema tests, execute the adapter's actual
[`CREATE TABLE ... EMPTY AS` path](https://github.com/ClickHouse/dbt-clickhouse/blob/v1.10.3/dbt/include/clickhouse/macros/materializations/table.sql),
then compare the created table's complete schema with the canonical table and
verify inserted rows. On pinned ClickHouse 26.6.1.1193,
[`DESCRIBE TABLE (SELECT ...)`](https://github.com/ClickHouse/ClickHouse/blob/v26.6.1.1193-stable/src/Interpreters/InterpreterDescribeQuery.cpp#L155-L173)
can build unexecuted materialized CTE plans that retain source tables and block
synchronous cleanup; the [incident record](production-incident-baseline.md#2026-10-28--describe-subquery-retained-cadence-source-tables-during-ci-teardown)
documents the executable reproduction and ownership evidence.

Sources:

- PostgreSQL `CREATE DATABASE` template option: https://www.postgresql.org/docs/current/sql-createdatabase.html
- Vitest test projects: https://vitest.dev/guide/projects
- Vitest `--shard` option for splitting CI test runs: https://vitest.dev/guide/cli.html#shard
- Stryker Vitest runner configuration: https://stryker-mutator.io/docs/stryker-js/vitest-runner/
- Redpanda Kafka API compatibility: https://docs.redpanda.com/current/develop/kafka-clients/

### S3 fixture allocation

The [shared SeaweedFS fixture](../src/account-erasure/test-helpers.ts) configures
`master.volume_growth.copy_1 = 1` for its small, single-node test collections.
The pinned release otherwise defaults to [seven volumes per single-copy growth](https://github.com/seaweedfs/seaweedfs/blob/4.47/weed/command/scaffold/master.toml)
and an [eight-volume server cap](https://github.com/seaweedfs/seaweedfs/blob/4.47/weed/command/server.go).
Allocating one at a time keeps multiple test buckets writable without raising
that cap. Real S3 operations, multipart uploads and signed-upload identity
configuration remain exercised by the fixture's integration consumers.

If an S3 fixture returns `InternalError`, run the affected file alone with
`pnpm test:integration <file>`. While its container is running, identify it with
`docker ps` and capture `docker logs <container-id>` before test teardown removes
it. Inspect master/volume errors such as `No writable volumes and no free
volumes left` before changing storage settings or retry behavior. See
[Docker container logs](https://docs.docker.com/reference/cli/docker/container/logs/)
and the [reproduced allocation incident](production-incident-baseline.md#2026-10-31--pr3177-seaweedfs-fixture-volume-exhaustion-unresolved).

### Duration-balanced integration shards

The six integration jobs use one committed measured baseline,
[`scripts/integration-test-timings.json`](../scripts/integration-test-timings.json).
The [sequencer](../scripts/integration-test-sequencer.ts) allocates discovered
files by descending duration to the least-loaded shard, with stable path and
shard tie breaks. It preserves every discovered specification, existing serial
execution, coverage and the 12-minute test-step limit. New or renamed files use
the baseline's positive-duration median and appear explicitly as estimates.
Removed files are never rediscovered from timing data. Other projects retain
Vitest's allocation; see the [public sequence extension](https://v4.vitest.dev/config/sequence).

Do not restore independent result caches as allocation input. All jobs must use
the same checked-in baseline. Preserve the historical runner version that
measured it; a runner upgrade can consume those weights, while all artifacts
in a new complete refresh must match one current runtime. Each job records its
assignment and checks the public per-specification cache before execution. The
[timing reporter](../scripts/integration-timing-reporter.ts) publishes an owned
artifact only after a successful complete run of exactly the assigned files,
with current-run timestamps and matching assignment identity. The export command
validates this artifact before publishing `results.json`; Vitest's internal
cache filename and disk schema are not part of the contract.
The public cache records whole-suite duration, including suite hooks, rather than JSON
reporter intervals between individual tests; import, collection and coverage
overhead remain outside that estimate. See Vitest's
[per-specification cache](https://vitest.dev/api/advanced/vitest#cache)
and [reporter API](https://vitest.dev/api/advanced/reporters).

In the failed shard's job log, open “Capture runner pressure snapshot before
integration tests” and “Capture runner pressure snapshot after integration
tests” on either side of Vitest. These steps also run on passing shards.
For CPU, I/O and memory, subtract the earlier `some` total from the later one
and divide by elapsed microseconds to get the fraction of time with at least
one stalled task. See [Linux PSI](https://docs.kernel.org/accounting/psi.html).
For the CPU steal fraction, divide the change in field 8 after `cpu` by the
sum of changes in the first eight fields, excluding duplicate guest time.
See [proc_stat(5)](https://man7.org/linux/man-pages/man5/proc_stat.5.html).
Compare with a passing run of the same files and the module and hook timings.
Runner-wide counters alone cannot establish what caused a slowdown.

For a serial integration file, use its `module.queued` and `module.end` (or
`module.failed`) events as boundaries. The single Linux `worker.cpu` event
between those boundaries identifies that file's worker measurement by position.
Divide `workerTicks` and `childTicks` by `ticksPerSecond` to estimate worker and
waited-child CPU seconds, then compare their sum with `elapsedMs / 1000`. Compare
the difference in `controllerCpuUs` between the module events separately as
coordinator CPU microseconds. Worker counters use Linux
[`/proc/<pid>/stat`](https://man7.org/linux/man-pages/man5/proc_pid_stat.5.html)
accounting. Coordinator CPU uses Node's
[`process.cpuUsage()`](https://nodejs.org/api/process.html#processcpuusagepreviousvalue).
These readings omit children still running or not yet reaped, separate database
services, and parallel CPU work outside this worker. The file being executed may
be incomplete on timeout. CPU versus elapsed time does not precisely measure
waiting, so subtraction cannot identify wait time.

After a complete successful CI run, download `integration-timings-1` through
`integration-timings-6` from the same run attempt into six separate directories.
Refresh and review the committed baseline with:

```bash
pnpm tsx scripts/update-integration-test-timings.ts merge scripts/integration-test-timings.json <shard1-directory> <shard2-directory> <shard3-directory> <shard4-directory> <shard5-directory> <shard6-directory>
```

The command requires coherent revision, run, attempt, runtime, baseline and
inventory provenance, with an exact disjoint union of successful results. Invalid
or incomplete input leaves the old file intact. The existing coverage job also
publishes `integration-timings-complete` after its coverage gates; committing a
baseline update remains an explicit reviewed change. Refresh when suite costs
change materially or allocation diagnostics show skew or new-file estimates.
See the [refresh implementation](../scripts/update-integration-test-timings.ts)
and [CI wiring](../.github/workflows/check-server.yml).

For Vitest 4.1.11, `list --filesOnly --shard` bypasses the sequencer and reports
the full inventory; it does not prove shard membership. Verify allocation through
actual runtime assignment manifests and their six-way union. A lightweight
operator probe may use public `createVitest`, discovered specifications and the
configured sequencer without collecting database suites; see Vitest's
[files-only listing path](https://github.com/vitest-dev/vitest/blob/v4.1.11/packages/vitest/src/node/cli/cli-api.ts)
and [advanced API](https://v4.vitest.dev/advanced/api/).

### Integration request interception

The integration project starts its single [MSW server](../src/test/early-msw-setup.ts)
before test modules load, so retained provider clients capture an intercepted
fetch function. Integration setup owns listening and closing; fixtures select
their handler baselines and unhandled-request policies without opening another
server. Resets must restore each fixture's baseline, and teardown must clear its
handlers and policy before the next file. MSW recommends [one global or individual
server pattern](https://mswjs.io/api/setup-server/), and documents the
[client-construction ordering requirement](https://github.com/mswjs/msw/issues/2180).
Vitest documents [setup-file execution with cached modules](https://vitest.dev/config/setupfiles).
The guarded lifecycle regression checks early capture, exactly-once request
effects, strictness, baseline restoration and independent cleanup across real
runner files without external traffic.

### Hosted ClickHouse Failure Diagnostics

Integration progress diagnostics supplement the default reporter with immediate
module, suite, case and hook events through Vitest's [public reporter API](https://v4.vitest.dev/api/advanced/reporters).
Start events are emitted before completion, so an unmatched start identifies the
last active operation in a partial log. Events identify code by repository file,
task ID and source location; dynamic test titles and fixture values are excluded.
Failed module, suite and case events include bounded error metadata immediately,
so a hard stop need not erase the original failure before the final summary.
Fixture statement stages identify pending drop/create/seed awaits; bootstrap
events record the child's [spawn](https://nodejs.org/api/child_process.html#event-spawn)
and [close](https://nodejs.org/api/child_process.html#event-close) metadata without
printing commands, arguments or environment. Correlate a missing end event with
the failure events before deciding whether an operation stalled or rejected.

The integration setup also observes Node's [HTTP request diagnostic channels](https://nodejs.org/download/release/v26.7.0/docs/api/diagnostics_channel.html#built-in-channels).
Local request failures include a fixed method and operation bucket with the
canonical sanitized error fields; successful traffic contributes only numeric
summary counts. Dynamic routes, queries, headers, bodies and exception messages
are excluded. A Docker-shaped operation identifies a matching route, not a
proven server or Unix socket: classification uses documented request fields and
does not infer Unix versus TCP. Match a request error to the surrounding setup
events before assigning a transport cause. Reproductions should record the exact
Node version and operating system used by the failing job.

Seed-container diagnostics use Testcontainers' [documented lifecycle callbacks](https://node.testcontainers.org/features/containers/#lifecycle-callbacks).
These bracket runtime/image resolution, creation, start/inspection and readiness;
they do not identify an internal failing operation by themselves. Error events
retain allowlisted codes, syscalls, observed status/abort metadata and bounded
causal stack locations. They exclude raw error messages, request options, URLs,
headers, credentials, SQL, bodies and environment. Raw [debug namespaces](https://node.testcontainers.org/quickstart/logging/)
are outside this contract. Query-log observations retain only correlation IDs,
row presence and field presence; missing evidence does not prove a query failed.

On an integration-test failure, CI runs the
[ClickHouse diagnostics collector](../scripts/collect-clickhouse-ci-diagnostics.ts)
before GitHub removes the job's [service containers](https://docs.github.com/en/actions/tutorials/use-containerized-services/use-docker-service-containers).
The `clickhouse-diagnostics-<shard>` artifact uploads even if the collector fails;
the original test failure remains a failure. Inspect `manifest.json` first for
capture failures and collection bounds, then correlate query IDs and timestamps
across the snapshots and actual server log tails. ClickHouse's
[query log](https://clickhouse.com/docs/reference/system-tables/query_log) records
query starts, finishes and exceptions; [dropped tables](https://clickhouse.com/docs/reference/system-tables/dropped_tables)
identifies Atomic tables awaiting physical removal. A synchronous drop can wait
for table users, as described by the [Atomic engine](https://clickhouse.com/docs/reference/engines/database-engines/atomic#dropdetach-table);
a client timeout alone does not establish that cause.

The collector uses Docker's [formatted inspection](https://docs.docker.com/reference/cli/docker/container/inspect/)
to select identity, image, state, health status and resource limits without Env,
health commands or health output. It collects resource stats, the last 4,000
lines of Docker/server/error logs, and bounded read-only process, query-log,
drop, merge, mutation, active-DROP raw-stack and settings snapshots. The stack
query selects at most 100 active DROP thread IDs before sampling, retaining raw
addresses without enabling symbolization settings; see the
[pinned stack-table implementation](https://github.com/ClickHouse/ClickHouse/blob/v26.6.1.1193-stable/src/Storages/System/StorageSystemStackTrace.cpp).
An empty snapshot can mean the query finished before capture. Each subprocess is capped at 15
seconds and 8 MiB per output stream; native queries additionally have execution,
memory, row and connection bounds. The query-log window covers 20 minutes, with
separate drop/error records so a busy shard's recent queries do not crowd out
the drop evidence. Capture errors remain explicit and do not suppress the
test failure. These are diagnostic bounds; test and cleanup timeouts are unchanged.

Before artifact writes, known credential values from the existing URL,
credential URLs, authorization values, labeled secrets and recognized SQL log
payloads are redacted at their structural boundaries, including leading dbt
comments and `EXPLAIN`. Query-text columns are omitted, while structured query
IDs, timestamps, error codes and stack fields remain available. Redaction can
remove context and cannot guarantee detection of unknown sensitive free text;
the manifest records this limitation. Use these artifacts for CI diagnosis,
and do not add raw environment/config dumps or unredacted SQL to extend them.
Known prerequisite failures identify usage, container ID or `CLICKHOUSE_URL`
without echoing supplied values; unexpected errors keep a generic message and
safe telemetry.

### Isolated browser end-to-end stack

Use the repository Compose wrapper with the `e2e` project suffix for every
browser E2E command. The wrapper resolves that to `<workspace>-e2e`, which is
stable within the workspace and distinct from the normal `<workspace>` project:

```bash
pnpm compose -- --project-suffix e2e -f docker-compose.e2e.yml up -d --build --wait --wait-timeout 180
pnpm compose -- --project-suffix e2e -f docker-compose.e2e.yml ps -a
if ! pnpm e2e:web:run; then
  pnpm compose -- --project-suffix e2e -f docker-compose.e2e.yml ps -a
  pnpm compose -- --project-suffix e2e -f docker-compose.e2e.yml logs --no-color
  pnpm compose -- --project-suffix e2e -f docker-compose.e2e.yml down -v
  exit 1
fi
pnpm compose -- --project-suffix e2e -f docker-compose.e2e.yml down -v
```

The isolated topology includes Redpanda and explicit metric-stream producer
configuration. Server startup connects the producer before opening the HTTP
listener, and Compose waits for both broker health and `/readyz`; Docker
documents health-gated dependency startup in its
[startup-order guide](https://docs.docker.com/compose/how-tos/startup-order/).

Use the `e2e` suffix for startup, reuse, service inspection, logs, and teardown.
Docker documents project-name isolation and precedence here:
<https://docs.docker.com/compose/how-tos/project-name/>.

The failure branch preserves container state and complete service logs before
teardown. Both paths remove only this isolated project's containers and fresh
volumes.

The default Compose service uses a bounded ClickHouse review profile: a 1536
MiB container ceiling and a 1280 MiB `max_server_memory_usage` setting. The
isolated E2E service uses its own bounded profile: a 2048 MiB container ceiling
and a 1792 MiB `max_server_memory_usage` setting. The E2E profile is larger
because the CI browser stack runs the complete seeded analytics build, not just
the small review fixture; both profiles retain an explicit server cap and a
256 MiB outer headroom gap. Docker documents `mem_limit` as the Compose service
memory ceiling ([service reference](https://docs.docker.com/reference/compose-file/services/#mem_limit));
ClickHouse documents `max_server_memory_usage` in its
[server settings reference](https://clickhouse.com/docs/operations/server-configuration-parameters/settings#max_server_memory_usage).

If a review analytics build reaches the tracked limit, treat the ClickHouse
memory error as a fixture/profile sizing failure and collect the rendered
Compose config plus container inspection before changing the profile. Do not
add retries or waits to the review workflow.

This topology currently validates browser paths. It is not a complete mobile
write-path environment; that confirmed gap is tracked in
[#1806](https://github.com/Asherlc/dofek/issues/1806).

### Native FIT Decoder

Wahoo, Coros, and Suunto integration tests invoke the native FIT decoder at
`.build/fit-decoder/bin/dofek-fit-decoder`. If they report `Unable to start the
native FIT decoder`, first verify that the file exists and matches the host
architecture:

```bash
file .build/fit-decoder/bin/dofek-fit-decoder
```

The `fit-decoder-linux` CI artifact is an ELF executable and cannot run on
macOS. On macOS, build a native decoder with the repository's pinned vcpkg
toolchain:

```bash
VCPKG_ROOT=/path/to/full/vcpkg/checkout pnpm build:fit-decoder
```

Use the vcpkg commit and bootstrap sequence from
[`test.yml`](../.github/workflows/test.yml); the project uses vcpkg manifest
mode as documented by Microsoft:
<https://learn.microsoft.com/vcpkg/concepts/manifest-mode>.

### Docker Address-Pool Exhaustion

If `pnpm compose:up` fails with `all predefined address pools have been fully
subnetted`, inspect networks before changing daemon configuration:

```bash
docker network ls
docker network inspect NETWORK_NAME --format '{{json .Labels}} {{len .Containers}}'
```

Resolve the owning workspace from the Compose labels. Obtain explicit approval
before removing another workspace's network, then recheck that it has zero
attached containers immediately before `docker network rm NETWORK_NAME`.
Never disconnect live containers to make a network removable. Docker documents
[network inspection](https://docs.docker.com/reference/cli/docker/network/inspect/)
and requires connected containers to be disconnected before
[network removal](https://docs.docker.com/reference/cli/docker/network/rm/).
After freeing an approved unused network, rerun `pnpm compose:up` from the
current workspace; do not replace its generated service ports while running.

If all existing networks are occupied and the current workspace's default
network is absent, create only that network with an explicitly chosen subnet.
From the repository root, obtain the project and default-network names through
the [workspace Compose wrapper](../scripts/compose-command.ts), which uses the
physical workspace directory rather than inherited shell configuration:

```bash
pnpm --silent compose -- config --format json | jq '{project: .name, defaultNetwork: .networks.default.name}'
docker network ls --quiet | xargs docker network inspect --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}'
```

Check host and VPN destination ranges as well: use `netstat -rn -f inet` on
macOS or `ip -4 route show table all` on Linux, with the relevant VPN connected.
Choose a private CIDR that overlaps none of the Docker subnets or host/VPN
destination ranges, excluding default routes. Do not copy a subnet from a
previous incident; it may now be allocated. Docker requires non-overlapping
subnets and supports explicit allocation through
[`network create --subnet`](https://docs.docker.com/reference/cli/docker/network/create/).

Confirm the reported default network is still absent with
`docker network inspect CURRENT_WORKSPACE_DEFAULT_NETWORK`, then replace all
three placeholders below with the checked subnet and the wrapper's reported
names:

```bash
docker network create --driver bridge --subnet CHECKED_UNUSED_PRIVATE_CIDR \
  --label com.docker.compose.project=CURRENT_WORKSPACE_PROJECT \
  --label com.docker.compose.network=default \
  CURRENT_WORKSPACE_DEFAULT_NETWORK
```

The labels match [Compose's network metadata](https://docs.docker.com/reference/compose-file/networks/#labels).
Inspect the created network's labels and subnet, then rerun the original
command unchanged through the workspace wrapper. Preserve every occupied
network and other workspace's containers and volumes. This operator action
does not expand the daemon's default address pools; future workspaces need
their own checked-unused subnet or a separately approved pool change.

### Shared Docker VM Resource Pressure

When independent services restart or database setup times out, collect capacity
and usage evidence before increasing timeouts:

```bash
docker info --format 'CPUs={{.NCPU}} Memory={{.MemTotal}} Running={{.ContainersRunning}}'
docker ps --format '{{.ID}} {{.Names}} {{.Label "com.docker.compose.project"}}'
docker stats --no-stream
```

Inspect CPU, memory, and process/thread counts together. Docker's
[`stats` documentation](https://docs.docker.com/reference/cli/docker/container/stats/)
explains that `PIDS` includes kernel threads, not just processes. Start with
current-workspace cleanup. If resource relief requires another workspace to
stop, obtain explicit approval from that workspace's owner and record the
approved container IDs before using `docker stop CONTAINER_ID` with those
inspected identifiers. Without that approval, preserve its running services.
Preserve containers and volumes rather than deleting state; the
[`stop` command](https://docs.docker.com/reference/cli/docker/container/stop/)
signals the running process and may forcibly terminate it after its grace
period. Warn active users before interrupting their services.

Measure capacity again, verify current-workspace service health, and rerun the
exact failed command unchanged. Record what was stopped so those workspaces
can restart their services when needed. The September 7 recovery evidence is in
the [incident baseline](production-incident-baseline.md#2026-09-07--local-docker-capacity-blocked-modification-system-validation).

### Docker Disk Recovery

If a required validation command fails with `No space left on device`, inspect usage before
deleting anything:

```bash
docker system df -v
```

Remove disposable containers created by the current workspace while retaining
named database volumes, then prune the build cache, which Docker can recreate:

```bash
pnpm compose -- down --remove-orphans
docker builder prune -af
```

Compose retains named volumes when `down` runs without `--volumes`; see Docker's
[`down` documentation](https://docs.docker.com/reference/cli/docker/compose/down/).

If that does not reclaim enough space, prune images that are not used by any container:

```bash
docker image prune -af
```

Preserve running containers belonging to other workspaces and all named database volumes. Do not run
`docker volume prune` or `docker system prune --volumes` unless the user explicitly approves
deleting unused cross-workspace data. Docker documents which object types each prune command
removes in its [resource pruning guide](https://docs.docker.com/engine/manage-resources/pruning/).

Paseo teardown and Conductor archive share the
[workspace archive command](../scripts/workspace-archive.ts). It shuts down
the default `<workspace>`, isolated `<workspace>-e2e`, and
`<workspace>-peerdb-integration` projects from the archived workspace's physical
directory, including all profiles and PeerDB's declared volumes, then any
additional wrapper suffix projects discovered from containers labeled with that
exact working directory. See the
[workspace lifecycle and verification procedure](development-environment.md#workspace-setup-and-archive)
and Docker Compose's documented
[`down --volumes` behavior](https://docs.docker.com/reference/cli/docker/compose/down/).

Router integration tests that exercise activity sensor analytics use ClickHouse-backed
test stores. The test helper isolates ClickHouse databases per test database, creates
the current ClickHouse schema/read models directly, syncs the seeded Postgres fixtures,
and drops the isolated databases during test cleanup.

Fixture build commands use `max_threads=1`, matching the bounded dbt build
policy in the [analytics models](../analytics/README.md). Their temporary
join/aggregation buffers must not scale with the developer machine's core
count inside the small local ClickHouse profile. Read queries keep their
caller-supplied settings. ClickHouse documents the relationship between
[query parallelism and per-thread buffers](https://clickhouse.com/resources/engineering/clickhouse-query-optimisation-definitive-guide).

Sensor fixtures use the ClickHouse client's
[`insert` API with `JSONEachRow`](https://clickhouse.com/integrations/nodejs)
instead of constructing SQL `VALUES` expressions for every sample. This follows
the production metric-stream sink's bulk-insert path and avoids parsing large
SQL expressions during fixture setup.

The local [logging override](../deploy/clickhouse/config.d/z-local-logging.xml)
disables new metric-log collection. Fresh local databases therefore do not have
`system.metric_log`. The procedure below applies only to retained metric-log
tables in existing volumes, or environments where metrics logging is enabled;
first inspect which tables exist, and skip it when none remain.

The shared [ClickHouse memory profile](../deploy/clickhouse/config.d/memory-limits.xml)
allows vertical merges for small `system.metric_log` parts. This table has
thousands of columns; merging them together can exhaust the local ceiling even
when the test query itself is small. Vertical merges trade throughput for lower
memory use; see ClickHouse's
[`vertical_merge_algorithm_min_rows_to_activate` setting](https://clickhouse.com/docs/reference/settings/merge-tree-settings/vertical-merge#vertical_merge_algorithm_min_rows_to_activate).
The memory profile preserves the existing memory ceiling; the local logging
override separately controls metric-log collection. Query-plan integration
checks use processor profiles rather than debug text messages, so normal local
text logging can remain at warning level.

For an existing local volume, apply the table setting **before restarting**
ClickHouse with the new profile:

```bash
pnpm compose -- exec -T clickhouse clickhouse-client --max_query_size 1048576 \
  --query 'ALTER TABLE system.metric_log MODIFY SETTING vertical_merge_algorithm_min_rows_to_activate = 0'
```

If ClickHouse has already restarted, inspect `SHOW TABLES FROM system LIKE
'metric_log%'` and apply the same `ALTER` to each retained `metric_log_N` table.
Changing the configured engine settings can rotate the old table rather than
alter it; see [ClickHouse's log-table preparation](https://github.com/ClickHouse/ClickHouse/blob/26.9/src/Interpreters/SystemLog.cpp#L788-L901).

The command's metadata-size allowance accommodates this unusually wide table;
it does not change the server's runtime query or memory limits. ClickHouse
documents [system-log table settings](https://clickhouse.com/docs/operations/server-configuration-parameters/settings#metric_log)
and [`max_query_size`](https://clickhouse.com/docs/operations/settings/settings#max_query_size).
When diagnosing another ceiling failure, compare `system.processes` with
`system.merges` and `system.part_log` before attributing it to the foreground query.

Do not make router integration setup call the tracked production ClickHouse migration
runner. Historical one-off migrations and backfills should not be replayed by broad
test suites; tests should validate application behavior against the current schema.

## Web E2E

Use the full reset command when Dockerfiles, migrations, analytics models, or seeded
state changed:

```bash
pnpm e2e:web
```

For repeated local runs after the E2E image and volumes already exist, reuse the
stack instead:

```bash
pnpm e2e:web:reuse
```

`pnpm e2e:web:reuse` starts the existing E2E compose services with `--no-build`,
waits for migrations and analytics setup, keeps volumes after Cypress exits, and
passes extra flags through to Cypress. Both commands use the isolated
`<workspace>-e2e` Compose project:

```bash
pnpm e2e:web:reuse -- --spec cypress/e2e/dashboard.cy.ts
```

CI runs Cypress specs in one job because the Docker build, service startup,
migrations, analytics setup, and server startup dominate the runtime. Manual
spec sharding on GitHub-hosted runners repeats that setup for each shard.
Cypress's built-in `--parallel` orchestration requires recorded Cypress Cloud
runs, so the workflow does not use Cloud orchestration either.

Source: Cypress parallelization requirements: https://docs.cypress.io/cloud/features/smart-orchestration/parallelization

## Chain-Mock Assertions (`values(...)`)

When testing DB write paths that use chainable mocks (`insert().values().onConflict...`), assert on the recorded payloads directly from `db.values.mock.calls`.

### Pattern: collect `values(...)` arguments

```ts
function getValuesCallArgs(db: ReturnType<typeof makeChainableMock>): unknown[] {
  return db.values.mock.calls.map((call: unknown[]) => call[0]);
}
```

### Pattern: assert a specific inserted record exists

```ts
const valuesCallArgs = getValuesCallArgs(db);
const exerciseInsert = valuesCallArgs.find(
  (arg) =>
    arg &&
    typeof arg === "object" &&
    !Array.isArray(arg) &&
    "name" in arg &&
    (arg as { name?: string }).name === "Bench Press",
);
expect(exerciseInsert).toBeDefined();
```

### Pattern: assert no empty batch insert happened (`values([])`)

Use this when code should skip `insert(...).values(setRows)` if `setRows.length === 0`.

```ts
const insertedEmptyBatch = db.values.mock.calls.some(
  (call: unknown[]) => Array.isArray(call[0]) && call[0].length === 0,
);
expect(insertedEmptyBatch).toBe(false);
```

### Pattern: assert an alias/write was not attempted

```ts
const valuesCallArgs = getValuesCallArgs(db);
const aliasInsert = valuesCallArgs.find(
  (arg) =>
    arg &&
    typeof arg === "object" &&
    !Array.isArray(arg) &&
    (arg as { providerExerciseId?: string }).providerExerciseId === "NOT_FOUND",
);
expect(aliasInsert).toBeUndefined();
```

### Cycling signal coverage fixtures

Cycling fixtures must distinguish an absent channel (`undefined`) from an explicit
missing observation (`null`): null terminates observed coverage, while zero watts
is measured recovery. Paired activity/full-span interval cases should produce the
same NP, IF and power TSS through the shared resampler. Keep consumer-only
ClickHouse fixtures on the current canonical schema; exercise legacy upgrades in
the dedicated migration fixtures rather than rebuilding the legacy bridge for
every repository case. See the [algorithm contract](../packages/cycling-power/README.md),
[coverage regressions](../packages/cycling-power/src/resample-signal.test.ts) and
[cutover checks](cycling-power-cutover.md).

## Test Policy

These repository policies apply to contributors and agents. Paths in inline code are relative to the repository root. Use the [integration tiers](#integration-dependencies) for service-backed behavior and [Vitest projects](https://vitest.dev/guide/projects) for explicit project selection.

- **TDD**: Write a failing test before implementing a feature/provider or fixing a bug. Add tests for changed behavior even when the touched code was previously untested. SQL/query bugs require real-database integration tests.
- **Test database behavior with executable database tests**: Execute SQL/dbt behavior against the real engine with minimal fixtures, including nullability, coercion, `FINAL`, joins, maps/arrays, and incremental output. SQL substring assertions are only for static policy that cannot meaningfully be executed.
- **Do not test the absence of a feature**: On deletion, update/remove tests of the deleted behavior; do not add assertions that code, routes, or fields are gone. Negative assertions for active conditional behavior or a real regression remain valid.
- **Do not test static config files**: Do not add or run dedicated unit tests for declarative JSON, XML, YAML, TOML, manifests, or metadata without meaningful runtime logic. Verify with schema-aware tooling, builds, lint, or diff review.
- **Do not replay heavyweight historical backfills in tests**: Do not require broad integration/mutation coverage for one-off production backfills or historical migration bodies. Create current ClickHouse schema/read models directly, then seed/sync minimal fixtures. Do not invoke a tracked migration runner from tests when it replays expensive history.
- **Production code drives, tests adapt**: Never add production hacks, indirection, lazy connections, test-only environment branches, or runtime flags just for tests. Use test mocks or dependency injection; production refactoring for testability must also improve production design.
- **No exports just for testability**: Every export needs a production consumer. Test internal behavior through the public interface.
- **No test/optional-only branches**: Keep production-required dependencies required in types and constructors; test helpers supply stubs. Do not add unreachable production guards or benign empty-result fallbacks that hide infrastructure failures. Runtime precondition failures must be explicit errors.
- **Shared test utilities**: Share mocks, data, and setup through a local `test-helpers.ts`, never through production exports or another `*.test.ts` file.
- **Colocated unit tests**: Use `<source>.test.ts` next to its source, never `__tests__/`. Integration tests use `*.integration.test.ts` where appropriate. Mobile route tests belong under `packages/mobile/app-tests/` to avoid route discovery.
- **Test files map 1:1 to source files**: Each unit test file tests one source file. Split oversized production responsibilities into focused modules and colocated tests; do not split tests by arbitrary scenarios while retaining a monolith.
- **Test separation**: Unit tests (`*.test.ts`) must not require external services. Integration tests (`*.integration.test.ts`) must not use module-level `vi.mock`. Mock third-party services at the network boundary with [MSW](https://mswjs.io/) `setupServer` from `msw/node`, never injected fetch or `vi.spyOn(globalThis, "fetch")`.
- **Approved PowerSync test exception (2026-11-11)**: Only `src/lib/climbing-board-account.integration.test.ts` may mock the `@powersync/node` database boundary. The [SDK uses its own Undici WebSocket](https://github.com/powersync-ja/powersync-js/blob/main/packages/node/src/sync/stream/NodeRemote.ts), while [MSW intercepts the global WebSocket](https://github.com/mswjs/interceptors/blob/main/src/interceptors/WebSocket/index.ts). Keep REST on MSW and PostgreSQL real; retain separate adapter unit coverage and read-only SDK acceptance. This is the user-approved exception for that suite, not a general relaxation of test separation.
- **Use explicit test tiers**: Use [the testing guide](testing.md#integration-dependencies) for Docker-free unit/mobile versus real-database commands and workspace dependencies. Keep CI unit, mobile, integration-shard, and mutation commands explicit; never silently omit a tier. See [Vitest projects](https://vitest.dev/guide/projects).
- **Keep mutation tests Docker-free**: The Stryker Vitest config must exclude `*.integration.test.ts`. Never broaden mutation collection to integration suites; run integration behavior and mutation quality as separate strict gates. See the [Stryker Vitest runner configuration](https://stryker-mutator.io/docs/stryker-js/vitest-runner/).
- **Mutation testing (Stryker)**: High coverage is a baseline, but the goal is to kill every mutant. When the `Test / Stryker` job fails, check the logs for surviving mutants even if unit/integration tests pass. Add targeted test cases to cover the exact branch, operator, or boundary that survived.
- **No coverage exclusions for convenience**: Improve coverage with tests; never exclude source merely to preserve thresholds. Exclusions are limited to test files, test helpers, fixtures, and `node_modules/`, subject to the transitional-code exception below.

- **Transitional code**: Code solely for a migration with an explicit deletion milestone may be exempt from mutation scores, coverage quotas, and additional automated-test requirements. Retain migration integrity, erasure, and recovery validation. Classify by actual lifetime and callers: permanent behavior is not transitional merely because a migration introduced it, and mixed modules get no blanket exemption. Reuse existing test-tool exclusions rather than creating a new exemption framework.
