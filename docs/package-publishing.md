# Package publishing

Dofek publishes public workspace packages to npm and mirrors native packages
into dedicated SwiftPM repositories. The npm workflows run on pushes to
`main` or a manual dispatch on `main`. Each uses the [event commit](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#push).
The version pull request still needs the usual repository checks. After
merge, publication has its own package checks and does not wait for the
application deployment or a signed iOS archive.

## npm architecture

### Selecting versions

[Version npm packages](../.github/workflows/version-npm.yml) compares each
public package in [lerna.json](../lerna.json) with its own
`<name>@<version>` Git tag. This catches changes that predate another
package’s release. [Git path exclusions](https://git-scm.com/docs/gitglossary#Documentation/gitglossary.txt-aiddefpathspecapathspec)
skip documentation and tests. Source, package manifests and native build
inputs within the package remain eligible.

A missing tag indicates pending publication. The workflow holds that package
and its [workspace dependencies](https://lerna.js.org/docs/api-reference/commands#include-dependencies)
back so a dependency bump cannot cause a second bump of the pending package.
Other packages can proceed. If main advances during publication, the
[completion event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)
triggers another check of main so edits made while a tag was missing
remain eligible. A stale run defers when newer manifests have landed.

[Lerna independent versioning](https://lerna.js.org/docs/features/version-and-publish)
applies patch bumps to the selected packages and their dependents.
The workflow [ignores the shared diff and supplies the changed names](https://github.com/lerna/lerna/blob/v10.1.3/libs/commands/version/README.md)
so an unrelated documentation edit cannot re-enter the set. For example,
a climbing-catalogue change also bumps training and the packages that use
training. An Oura update has no effect on that chain. The release app opens
one version PR, enables squash auto-merge and reuses the open PR if one exists.

### Publishing packages

[Release npm packages](../.github/workflows/release-npm.yml) checks the exact
manifest tags before installing dependencies. A tagged version needs no work.
The workflow uses a [matrix with fail-fast disabled](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/run-job-variations#handling-failures)
to run TypeScript packages on Linux and native packages on macOS. Only an
untagged Oura version needs the Rust and iOS library build. WHOOP runs its
Swift tests separately.

[pnpm filters](https://pnpm.io/filtering) select the pending packages.
[Recursive execution](https://pnpm.io/cli/recursive) orders dependencies
first and lets unrelated packages continue after a failure. The
[package publisher](../scripts/publish-npm-package.ts) checks the release
tags of local runtime dependencies before publishing a dependent. Each
package runs its own Vitest suite and builds through its `prepack` script.
[pnpm publish](https://pnpm.io/cli/publish) packs the local directory and
[rewrites workspace references](https://pnpm.io/workspaces#publishing-workspace-packages)
for registry consumers.

Publication uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
on GitHub-hosted runners with `id-token: write` and the registered
`release-npm.yml` filename. No npm write token is stored in GitHub.
Check [npm provenance](https://docs.npmjs.com/generating-provenance-statements)
for the build revision.

### Release-tag provenance

Each successful publication gets an [annotated tag](https://git-scm.com/docs/git-tag)
on the first-parent commit introducing its manifest version. This keeps
later edits eligible for the next version PR even when publishing takes
time. An already published version with a missing tag can recover the tag
without uploading the package again. A newer stable registry release
prevents an older run from moving [latest](https://docs.npmjs.com/cli/dist-tag/)
backward.

### Recovering a failed release

If npm rejects the OIDC token exchange, check the affected package’s trusted
publisher status. An expired connection must be recreated and
[validated by publishing within two days](https://docs.npmjs.com/trusted-publishers/).

After fixing a failed upload, dispatch `release-npm.yml` on `main`. Check
the affected package on npm and verify its Git tag. Existing tags are
preserved. If the automatic follow-up check fails, dispatch
`version-npm.yml` on `main` to check for another bump.

The private Garmin client, `@dofek/garmin-connect`, is retired from this
repository and its automated release paths. It is excluded from the current
[workspace](../pnpm-workspace.yaml) and [release package list](../lerna.json). Its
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
- be listed in `lerna.json` and have a package-scoped Vitest suite and build script; and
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
