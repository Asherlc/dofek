# Package publishing

Dofek publishes reusable TypeScript packages from this monorepo and mirrors
native packages into dedicated SwiftPM repositories. Automatic npm releases
use the commit that passed CI on `main`, even if another merge lands during
the build.

## npm architecture

pnpm remains the workspace and publishing package manager. Lerna is used only
for the part pnpm does not provide: detecting changed release packages,
independently patch-versioning them, updating workspace dependency versions,
and updating the package manifests. The version workflow commits those
manifest changes, and `release-npm.yml` creates and pushes release tags after
successful publication. Lerna recommends letting the package manager own
workspace installation and supports independent versions
([Lerna workspace guidance](https://lerna.js.org/docs/getting-started#adding-lerna-to-an-existing-repo),
[version and publish](https://lerna.js.org/docs/features/version-and-publish)).
pnpm rewrites supported `publishConfig` fields when packing, which lets local
workspace exports resolve TypeScript source while npm tarballs export compiled
JavaScript and declarations
([pnpm `publishConfig`](https://pnpm.io/package_json#publishconfig)).

The automatic path is:

1. Both npm workflows accept successful [CI runs](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)
   for pushes to this repository's `main` branch. They [check out the tested SHA](https://github.com/actions/checkout#usage)
   from `workflow_run.head_sha`. Manual runs use the SHA selected at dispatch
   on `main`. This keeps [untrusted PR code](https://docs.github.com/en/actions/reference/security/secure-use#mitigating-the-risks-of-untrusted-code-checkout)
   out of privileged release jobs.
2. `.github/workflows/version-npm.yml` mints a short-lived GitHub App token.
   It defers a bump if package manifests or `lerna.json` changed on `main`
   after the tested commit. It also skips when any current package
   version is absent from the npm registry (a release is already in flight).
   The guard queries exact package versions with `npm view`, which is the npm
   CLI's registry-inspection command ([npm view](https://docs.npmjs.com/cli/v11/commands/npm-view)).
3. The workflow [compares each package directory](https://git-scm.com/docs/git-diff)
   with its own `<name>@<version>` tag. It includes a package if its files
   changed or the tag is outside the current commit's history. If any tag
   is missing, the batch waits for publication to finish. After the tags
   arrive, the next successful CI run on main checks again. To check sooner,
   run `version-npm.yml` manually on main.
   This catches changes that landed before another package's more recent
   release, which [Lerna's shared comparison point](https://github.com/lerna/lerna/blob/v10.1.3/libs/core/src/lib/collect-updates/collect-project-updates.ts)
   can miss. The workflow passes those names to
   [`lerna version patch --force-publish`](https://github.com/lerna/lerna/blob/v10.1.3/libs/commands/version/README.md#--force-publish).
   Lerna includes dependent packages and updates internal references. The
   workflow pushes the manifest changes to a `release/npm-*` branch and
   enables squash auto-merge after required checks pass. Publication and
   tagging happen separately.
4. After the version pull request merges and `CI` succeeds again,
   `.github/workflows/release-npm.yml` uses the same commit for the native
   build and publication. It builds every package in `lerna.json`,
   runs the public-package unit suite, and checks for newer stable releases
   with a [registry version range](https://docs.npmjs.com/cli/view/).
   If a package already has a higher stable version, the run skips publication
   and tagging to protect the [`latest` tag](https://docs.npmjs.com/cli/dist-tag/).
   Otherwise, `pnpm --recursive publish` publishes missing public versions.
5. npm authenticates the publish job with a short-lived GitHub OIDC credential
   and automatically records provenance. No npm write token is stored in
   GitHub. After a successful publish, the workflow creates and pushes only the
   `<name>@<version>` tags for packages that were not already tagged.

npm requires Node 22.14 or newer, npm 11.5.1 or newer, `id-token: write`, a
GitHub-hosted runner, and an exact trusted-publisher workflow filename. It also
requires a package to exist before its trusted publisher can be configured
([npm trusted publishing](https://docs.npmjs.com/trusted-publishers/),
[`npm trust`](https://docs.npmjs.com/cli/v11/commands/npm-trust/)).

### Release-tag provenance

Lerna uses [git describe](https://git-scm.com/docs/git-describe), which
considers annotated tags by default. The workflow creates
[annotated tags](https://git-scm.com/docs/git-tag) on the first-parent commit
introducing each manifest version. This keeps changes made during a delayed
publication eligible for the next version PR. To verify the build revision,
compare the SHA in the release run's `oura-ble-ios-<sha>` artifact name with
the triggering CI commit. A [workflow_run event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)
can have a newer default-branch SHA than the tested checkout. The publish
command passes the verified checkout SHA to the [provenance generator](https://github.com/npm/cli/blob/latest/workspaces/libnpmpublish/lib/provenance.js)
as `GITHUB_SHA` for that process only. The source digest in
[npm provenance](https://docs.npmjs.com/generating-provenance-statements)
should match the build revision.

### Recovering a failed release

If npm rejects the OIDC token exchange, check the affected package’s trusted
publisher status. An expired connection must be recreated and
[validated by publishing within two days](https://docs.npmjs.com/trusted-publishers/).

A failed registry upload is recoverable with `workflow_dispatch` on
`release-npm.yml`: pnpm publishes workspace versions that are not yet in the
registry, and the tagging step is a no-op for versions already tagged. It does
not rewrite an existing tag target, so verify release artifacts, npm versions,
and release-tag targets after publishing.

The private Garmin client, `@dofek/garmin-connect`, is retired from this
repository and its automated release paths. It is excluded from the current
[workspace](../pnpm-workspace.yaml), [release package list](../lerna.json), and
[public-package test command](../package.json). Its
[historical package manifest](https://github.com/Asherlc/dofek/blob/585bfa7d2e9417bc77e9cef751a2ef5901fdbd7d/packages/garmin-connect/package.json)
is retained in Git history. Repository retirement does not unpublish existing
npm versions; registry removal is a separate npm operation
([npm unpublish](https://docs.npmjs.com/cli/v11/commands/npm-unpublish)). See the
[Garmin guide](garmin.md) for the official integration.

### Adding another npm package

A public package must:

- live in the pnpm workspace;
- have a unique scoped name, stable version, `license`, `repository`,
  `homepage`, `bugs`, `engines`, `files`, `exports`, and
  `"publishConfig": { "access": "public" }`;
- ship compiled JavaScript and declarations rather than TypeScript source;
- use source paths in the local `exports` map and compiled paths in
  `publishConfig.exports`;
- include standalone `README.md`, `LICENSE`, and agent-only `AGENTS.md`
  documentation, with `CLAUDE.md` and `GEMINI.md` symlinked to `AGENTS.md`;
- use `workspace:` references for other Dofek packages so pnpm and Lerna can
  maintain the local graph;
- be listed in `lerna.json` and the `release:npm:test` package paths; and
- pass a clean tarball installation before its first publication.

Include the package in the Docker-free mutation test collection and both Stryker
source lists as well. Verify related-test discovery with
`pnpm exec vitest related --config vitest.config.mutation.ts --run <source>` before
opening the PR; mutation runs cannot use database-backed integration suites.
See the [test tiers](testing.md#integration-dependencies) and
[Stryker Vitest configuration](https://stryker-mutator.io/docs/stryker-js/vitest-runner/).

The first version must be published by an npm owner with 2FA because npm cannot
attach a trusted publisher to a package that does not yet exist. After that
one-time bootstrap, configure `Asherlc/dofek` and `release-npm.yml` as the
package's GitHub Actions trusted publisher. Subsequent releases require no
registry credential or maintainer action.

If an authenticated `npm publish` on macOS requires a one-time password but
does not offer interactive authentication through `rtk`, run it under `script`
to preserve a terminal for npm:

```sh
rtk proxy script -q /dev/null npm publish /path/to/package.tgz --access public
```

First confirm `npm whoami` succeeds; use `npm login --auth-type=web` if it returns
401. npm's [interactive authentication implementation](https://github.com/npm/cli/blob/v11.19.0/lib/utils/auth.js)
requires both stdin and stdout to be terminals before starting its OTP flow.
Use an already verified pnpm tarball so compiled export overrides are retained.
After upload, wait for registry processing and verify with `npm view` and a fresh
installation before declaring the package available; see [npm view](https://docs.npmjs.com/cli/v11/commands/npm-view).

### Climbing catalogue extraction

[`@dofek/climbing-catalogue`](../packages/climbing-catalogue/README.md) starts
at 0.1.0 with standalone search, matching, and provider adapters. The corresponding
`@dofek/training` 0.2.0 release removes generic catalogue exports; follow its
[import migration guide](../packages/training/README.md#climbing-catalogue-evidence).
The explicit training version records this incompatible pre-1.0 change rather
than letting the automatic patch workflow version it; the existing pending-version
guard leaves unpublished manifest versions for the release workflow. See the
[version workflow](../.github/workflows/version-npm.yml) and
[SemVer's initial-development rule](https://semver.org/spec/v2.0.0.html#spec-item-4).

The [0.1.0 registry release](https://www.npmjs.com/package/@dofek/climbing-catalogue/v/0.1.0)
was bootstrapped on 2026-11-02, verified through a clean registry installation,
and configured to trust `Asherlc/dofek` / `release-npm.yml` for subsequent releases.

## SwiftPM architecture

`.github/workflows/release-swift-packages.yml` is shared by every native
package. `.github/swift-packages.json` supplies its dynamic job matrix. Each
entry declares:

- a stable package ID and display name;
- the canonical Swift package path in this repository;
- the public distribution repository (`<owner>/<repo>`); and
- a TypeScript exporter that accepts the checked-out mirror directory.

Write access to each distribution repository comes from a short-lived GitHub
App installation token minted by `actions/create-github-app-token`, scoped to
the owner and repository parsed from that entry's `repository` field. No
per-package token secret is stored in the configuration.

For each entry, the workflow:

1. tests the canonical package with `swift test` on a GitHub-hosted macOS
   runner;
2. mints an App installation token for the distribution repository owner and
   checks out that repository;
3. exports the canonical source while preserving the mirror's `.git`
   directory;
4. skips the release when the exported tree is unchanged; and
5. otherwise creates the next patch tag, atomically pushes the mirror commit
   and tag, and creates a GitHub release.

SwiftPM resolves package releases from semantic-version Git tags. Swift's
package release guidance recommends semantic versioning and creating a new tag
for each release
([Swift package releases](https://docs.swift.org/swiftpm/documentation/packagemanagerdocs/releasingpublishingapackage/)).

The WHOOP BLE entry exports to
[`Asherlc/whoop-ble-swift`](https://github.com/Asherlc/whoop-ble-swift). Its
exporter intentionally omits the Expo bridge while retaining the standalone
`WhoopBLE` product, public facade, tests, license, README, and protocol
documentation.

### Adding another Swift package

Create or identify the public distribution repository, install the release
GitHub App on that repository (or its owner), add an exporter that follows the
`<target-directory>` contract, and add one entry to
`.github/swift-packages.json`. Do not create another release workflow. The App
installation must be able to push commits and tags and create releases in the
distribution repository.

### Cycling power release

`@dofek/cycling-power` participates in the shared version/build/test/publish path
through [lerna.json](../lerna.json), the root release test command, and the public
package manifest. Version 0.1.0 was bootstrapped manually on 2026-11-02. Its npm
trusted publisher authorizes `Asherlc/dofek`, workflow `release-npm.yml`, with direct
publishing enabled; later source fixes are released through the normal patch
version PR. The trust was created with `npm trust github @dofek/cycling-power
--file release-npm.yml --repo Asherlc/dofek --allow-publish --yes`. npm requires
separate two-factor authentication for this configuration operation
([npm trust](https://docs.npmjs.com/cli/v11/commands/npm-trust/),
[trusted publishers](https://docs.npmjs.com/trusted-publishers/)).

A clean install of the published initial package verified all five public module
exports and its registry checksum. The shared release build and 1,512 release
tests also passed before PR review fixes; subsequent CI verifies the final tree.
