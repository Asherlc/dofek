# GitHub Actions

Workflow names group the Actions sidebar by purpose. Filenames remain stable so
CLI commands and links keep working. GitHub uses the top-level
[`name`](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#name)
as the workflow label; `Reusable / …` identifies helpers called by other workflows.
These are labels, not folders or hidden workflows.

## Entry points

- **CI** (`ci.yml`): validation, build artifacts, and the existing required check
  names for pull requests and main pushes. It does not deploy production.
- **Release / Production** (`deploy-web.yml`): automatic server and OTA
  publication after a completed main-push CI run, iOS App Store submission
  after a successful main-push CI run, and the single
  manual production release entry point. Dispatch from `main`; select `web`
  (the default), `web-stack`, `ios`, `ota`, `infra`, or coordinated `all`.
  App targets publish through the stack workflow only. Terraform remains an
  explicit `infra` operation, with changed-root evidence checked before a
  server publication intent is recorded.
  For [registry access recovery](../../deploy/README.md#refresh-registry-access)
  only, select `refresh-registry` and leave both optional inputs blank.
  An optional `image_tag` selects the immutable image's source before manual
  validation. See the [deployment runbook](../../deploy/README.md#flow-diagram).
- **Release / …**: npm package publication, npm version PRs, Swift packages,
  and the Zepp store release. These retain their existing triggers and gates.
- **Build / …**: manually runnable server, ML, OTA-server and Pulsar image builds.
- **Operations / Terraform**: explicit Terraform plan/apply; manual runs default
  to a read-only plan. Production infrastructure-only releases use the `infra`
  target in Release / Production.
- **Preview / …**, **Security / …**, **Maintenance / …**, and **Automation / …**:
  preview, analysis, housekeeping and agent workflows.
- **Reusable / …**: check, build, reporting and deployment helpers. Their
  individual job names remain stable; start with CI or Release / Production.

## Workflow validation

The [repository check](check-repository.yml) builds Actionlint from the
pinned commit of [upstream PR 654](https://github.com/rhysd/actionlint/pull/654).
The [1.7.12 release rejects the concurrency queue field](https://github.com/rhysd/actionlint/issues/657).
Use the CI revision for local validation so invalid queue values and
incompatible cancellation policies fail the same checks.

## Workflow identities

The production [Infisical OIDC identity](https://infisical.com/docs/documentation/platform/identities/oidc-auth/github)
requires repository ID `1177459554`, repository `Asherlc/dofek`, ref
`refs/heads/main` and an approved [workflow_ref](https://docs.github.com/en/actions/reference/security/oidc).
The allowed entry points are `ci`, `build-docker`, `deploy-web`, `deploy-terraform`,
`version-npm`, `release-swift-packages`, `database-backup-freshness`,
`publish-previews` and `cleanup-pr-r2` under `.github/workflows/` on main.
Review the issuer policy before renaming one. Comment-triggered automation
requires its own identity with access only to its own keys.
The OCI workflow has its own identity and additional workflow and event restrictions.

### OpenCode comment automation

Owners and collaborators can use `/oc` or `/opencode` in an issue or pull
request conversation. [Automation / OpenCode](opencode.yml) runs on new
[conversation comments](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#issue_comment)
on the default branch. GitHub runs [inline review events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request_review_comment)
against a PR merge ref, so inline comments cannot trigger this job.

The [Infisical OIDC identity](https://infisical.com/docs/documentation/platform/identities/oidc-auth/github)
requires this repository and its ID, `issue_comment`, `refs/heads/main` and
the exact `opencode.yml` workflow ref on main. It has viewer access only to
Dofek OpenCode. Keep `OPENCODE_API_KEY` as the project's only secret, in the
root of `prod`. After changing the identity or workflow, verify an authorized
conversation command reaches the OpenCode step and an ordinary comment
skips the job.

## Exact source and artifact handoff

The iOS CI archive, signed release archive, and TestFlight export use
Xcode 27.2 on GitHub's `xcode-27` runner. Update their pins together when
upgrading the release toolchain. See the [runner software inventory](https://github.com/actions/runner-images/blob/main/images/macos/xcode-27-arm64-Readme.md#xcode)
and [App Store submission requirements](https://developer.apple.com/app-store/submitting/).

The unsigned and signed iOS archives share a small CocoaPods cache for Sentry's
locally built framework and source metadata. CocoaPods runs the podspec's
preparation command to build `Sentry.xcframework` from its pinned source tree.
Its exact key includes the selected
Xcode build, CocoaPods version, runner architecture, and the contents of
`packages/mobile/plugins/Sentry.podspec`. Unrelated JavaScript lockfile changes
do not invalidate it. The signed archive still runs `pod install` every time.
The cache uses the exact-key behavior of
[`actions/cache`](https://github.com/actions/cache#inputs) without a fallback
key. CocoaPods stores downloaded pod sources under its
[Pods cache directory](https://github.com/CocoaPods/CocoaPods/blob/1.16.2/lib/cocoapods/downloader/cache.rb)
and resolves cached requests through its
[downloader request cache](https://github.com/CocoaPods/CocoaPods/blob/1.16.2/lib/cocoapods/downloader/request.rb).
Manual builds of older revisions skip only this cache step when its local action is absent.

Matching workspace `DerivedData` paths in the [signed](build-ios-release.yml)
and [unsigned](build-mobile.yml) archives let ccache reuse matching compiler
work. ccache documents misses caused by [compiling in different
directories](https://ccache.dev/manual/4.14.1.html). The signed job starts with
fresh build products and does not restore or save a DerivedData cache. Both
archive commands request Xcode's [build timing summary](https://developer.apple.com/documentation/xcode/improving-the-speed-of-incremental-builds)
to distinguish compiler time from build-script work.

CI uploads its native dependency results and outputs as
`release-inputs-<run_attempt>` for main pushes. Release / Production is triggered
by [`workflow_run`](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)
completion, downloads that exact run/attempt artifact, and checks the source
against the upstream `head_sha`. It accepts only this repository's completed
main-push CI runs. It does not check out or execute artifact contents.

The completion trigger waits for all CI jobs, including queued builds. Server
and OTA publishers retain their independent validation gates. The iOS release
requires green main CI and downloads the signed archive by ID from its exact CI
attempt. The iOS publisher uploads that archive to App Store Connect, records
the upload, then submits the processed build for automatic publication after
Apple approval. If Apple is reviewing another version, the next green main
merge tries with its own build.
[App Store release options](https://developer.apple.com/help/app-store-connect/manage-your-apps-availability/select-an-app-store-version-release-option/).
Missing or expired inputs block publication. Artifacts are retained for seven
days. After expiry, rebuild the signed archive from its originating CI run or
use a manual TestFlight release. GitHub documents
[cross-workflow artifact downloads](https://github.com/actions/download-artifact#download-artifacts-from-other-workflow-runs-or-repositories).

Manual requests retain the checks and source/image resolution in reusable
`deploy.yml`. They do not use an automatic CI handoff or bypass target gates.
GitHub's [manual workflow guide](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)
explains the **Run workflow** button and CLI invocation.

Historical and GitHub-managed workflow entries are left intact; this change
does not delete run history or change repository settings.

### Preview trust boundary

[CI](ci.yml) builds pull request artifacts without publication credentials.
[Publish previews](publish-previews.yml) runs on the default branch after a successful
same-repository PR run. It checks the current PR head and base and downloads the
named artifacts by run ID. Storybook copies static files to the PR prefix.
Mobile uses the trusted Expo config and an existing CI export. A different
native fingerprint requires a compatible preview client. The package runner
only substitutes the export because the pinned eoas publisher always invokes
that command. Never evaluate PR config, scripts or dependencies in these jobs.

The [close signal](preview-closed.yml) runs on `pull_request` closed with
no token permissions, checkout or artifacts. Closed runs can lack an
associated PR in the run metadata, so the signal carries the PR number in
its [run name](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#run-name).
The default-branch [publisher](publish-previews.yml) handles the signal via
[`workflow_run`](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)
and skips publication. It treats the number as untrusted.

Both paths share the `previews-<number>`
[concurrency group](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#concurrency).
[Cleanup](cleanup-pr-r2.yml) checks the live PR with read-only access.
Only a matching, closed, same-repository PR targeting `main` authorizes
loading credentials and deleting the verified PR's preview prefixes.
This protects reopened PRs. CI completions also run the final check after
failed or skipped publication to catch closes during publication.
GitHub can skip the [close signal for a PR with merge conflicts](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request).
Every six hours the [scheduled publisher](publish-previews.yml) also
checks unmerged PRs closed since the last successful scheduled run began.
It starts with the preceding seven days when no prior success is available.
Each candidate acquires the same PR lock and goes through live verification
before deletion. Failed sweeps leave the previous successful cutoff intact.
GitHub can [delay scheduled runs](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule).
