# Database Backup Freshness and Recovery

This runbook covers the production PostgreSQL backups created by Databasus and
stored in the private `dofek-db-backups` Cloudflare R2 bucket.

## Recovery Contract

Production is healthy only when all of these conditions hold:

- The `dofek_databasus` Swarm service has one desired replica and one running
  task.
- Every snapshot tied at the most recent embedded `startedAt` in
  `dofek-db-backups` is complete — a nonempty payload object plus its matching
  nonempty `.metadata` companion. The snapshot start and both objects'
  `LastModified` times must be less than 24 hours old. No managed object can
  have a future snapshot start or modification time.
- A real restore verification has succeeded after a backup-system incident or
  configuration change.

Fresh object metadata is necessary but does not prove that a backup can be
restored. Current Databasus releases make the same distinction and provide
restore verification that restores the latest backup into a throwaway database
and compares it with the source:
<https://databasus.com/restore-verification>.

Maintenance / Backup freshness is scheduled every six hours, but actual runs
may be less frequent. GitHub notes that scheduled workflows run from the
default branch and can be delayed during periods of high Actions load, so the
production deploy workflow runs the same check after every successful
full-stack rollout:
<https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule>.

The [scheduled job](../.github/workflows/database-backup-freshness.yml) uses
the [Sentry cron monitor](https://docs.sentry.io/platforms/javascript/guides/node/crons/)
`database-backup-freshness`. Verify the first check-in and alert route after
rollout. Investigate explicit failures immediately. An 18-hour interval plus
30 minutes of grace allows for delayed runs. If a check-in is missed, check
the latest backup independently and follow the restore drill below.

## Freshness Check

Run the same check locally with Infisical-provided R2 credentials:

```bash
pnpm tsx scripts/with-env.ts -- pnpm check:database-backup-freshness
```

The command lists every page in `dofek-db-backups` and groups objects by
Databasus snapshot key (`Health-YYYYMMDD-HHmmss-<uuid>`, named from the UTC
snapshot start:
<https://github.com/databasus/databasus/blob/v3.32.1/backend/internal/features/backups/backups/core/model.go#L50-L58>).
The checker samples the clock once after the final page so objects written
during pagination can be evaluated against the same reference time. It rejects
missing snapshots, invalid calendar dates, missing or invalid modification
times, and future timestamps. It checks every snapshot tied for the newest
start against the recovery contract above and omits object keys from logs.
A `.metadata` file,
a `manual/...dump` operator snapshot, or any other stray object is never
accepted as a payload.
Databasus uploads through S3 multipart upload and completes to the single
snapshot object
(<https://github.com/databasus/databasus/blob/v3.32.1/backend/internal/features/storages/models/s3/model.go>),
so `.partNNNNNN` chunk objects and the `.parts` manifest count as companions
of the same snapshot but do not by themselves satisfy payload or metadata
completeness. R2 implements the S3 `ListObjectsV2` operation, including
continuation tokens:
<https://developers.cloudflare.com/r2/api/s3/api/#implemented-object-level-operations>.
The AWS SDK returns at most 1,000 objects per request, so the continuation loop
is required even when the bucket is currently small:
<https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-client-s3/Class/ListObjectsV2Command/>.

Any non-zero result is an incident. Do not convert it to a warning, add retries,
or increase the 24-hour threshold.

## Scheduled Backup Frequency

- Have an authorized operator verify the existing Databasus Cron schedule
  ([deployment ownership](../deploy/README.md), [v3.32.1 backup editor](https://github.com/databasus/databasus/blob/v3.32.1/frontend/src/features/backups/ui/EditBackupConfigComponent.tsx#L358-L408),
  [schedule interpretation](https://github.com/databasus/databasus/blob/v3.32.1/backend/internal/features/intervals/model.go#L256-L274)),
  correct it only if needed, then reopen it to confirm the saved value.
  The target is `0 6,18 * * *`, for starts at 06:00 and 18:00 UTC. Databasus
  shows “Next run” in local time, so convert it to UTC before confirming.
- Keep Databasus retention at `WEEK`. Before changing frequency, check added
  database load and R2 storage costs. At equal snapshot sizes, storage is
  roughly doubled before pruning. Check that pruning works and preserve the
  21-day R2 lifecycle and deploy-time sweep, along with
  [account-erasure boundaries](account-erasure-runbook.md#backup-and-restore-behavior).
- After the change, verify distinct backup starts in both UTC slots. After
  each completion and before the next scheduled start, compare the existing
  [freshness check](#freshness-check)'s reported UTC start with that backup's
  actual start in Databasus. If the scheduled job does not cover a slot, an
  authorized operator can run the same read-only check in that window. An
  older passing snapshot pair does not prove the slot. A missing matching pair
  is an incident. If a newer snapshot has overtaken the intended start, perform
  a separate read-only R2 verification that the intended snapshot has a
  nonempty payload and matching nonempty metadata under the recovery contract.
  Keep object keys private.
- Verify a restore in isolation using
  [Prove the Backup Can Restore](#prove-the-backup-can-restore). An incomplete
  newest snapshot, including any snapshot tied for the newest start, remains a
  failure.

## Triage a Stale or Missing Backup

1. Inspect the freshness workflow and retain its first fatal line:

   ```bash
   gh run list --workflow database-backup-freshness.yml --limit 10
   gh run view <run-id> --log-failed
   ```

2. Confirm the scheduler's desired and running state without printing its
   environment:

   ```bash
   ssh dofek-server 'docker service ls --filter name=dofek_databasus'
   ssh dofek-server 'docker service ps dofek_databasus --no-trunc'
   ssh dofek-server 'docker service logs --raw --timestamps --tail 200 dofek_databasus'
   ```

3. If the service is `0/0`, inspect the deployed stack and Oracle override in
   source. Fix the desired state through the normal stack deployment; do not
   manually scale production as the permanent repair.

4. If the service is `1/1`, open the Databasus UI and verify that its existing
   database, schedule, and S3-compatible R2 storage target are present.
   Databasus stores those settings and its encryption material under the
   service's `/databasus-data` directory; production bind-mounts that directory
   from `/mnt/dofek-data/databasus`. Databasus documents that its internal
   `pgdata` and `secret.key` are both required to recover the full UI state:
   <https://databasus.com/faq#how-to-backup-databasus-itself>.

5. If a backup fails with an application restart while `pg_dump` is running,
   compare the kernel OOM timestamp with the service's memory limit. A
   `1/1` task does not rule out a memory-cgroup kill during backup. Databasus
   lists 500 MB RAM as its minimum
   ([installation requirements](https://databasus.com/installation/)); this
   stack assigns it `512M`. The memory fix alone is not recovery evidence:
   local synthetic backup/restore tests validate only their fixture. After
   deployment, require a fresh production backup, the freshness check, and an
   isolated restore of that backup.

6. Trigger a backup from Databasus. Re-run the freshness command and require a
   successful result before declaring the recovery point current.

Never inspect or print a Swarm service's environment. Use the authorized
Infisical workflow to verify credential presence.

## Recover Databasus Administrator Access

Databasus manages its users in its own persistent database; the service's
presence in infrastructure code does not provision its administrator password.
Retrieve the current credential privately from Infisical's `prod` environment:
`DATABASUS_ADMIN_PASSWORD` and account name `DATABASUS_ADMIN_EMAIL` (currently
the legacy `admin` account). These are operator credentials, not
application-service environment inputs.

With the owner's explicit approval, first use `GET /api/v1/users/me` over HTTPS
to verify that the authenticated account matches the intended administrator
from `DATABASUS_ADMIN_EMAIL`; retain its user ID for the subsequent identity
check ([profile endpoint](https://github.com/databasus/databasus/blob/v3.32.1/backend/internal/features/users/controllers/user_controller.go#L274-L295)).
Then use `PUT /api/v1/users/change-password` over HTTPS. This endpoint changes
the authenticated user's password. The pinned `v3.32.1` API accepts
the new password as JSON field `newPassword`, with Bearer authentication
([controller](https://github.com/databasus/databasus/blob/v3.32.1/backend/internal/features/users/controllers/user_controller.go#L189-L232),
[request schema](https://github.com/databasus/databasus/blob/v3.32.1/backend/internal/features/users/dto/dto.go#L38-L40)).
Use an HTTP client that reads the password and token from private memory or
protected files; do not place either value in command arguments, URLs, chat,
shell history, request traces or logs. After a successful change, verify sign-in
with the replacement and confirm the same administrator ID with `/users/me`.
Only then save the replacement privately in Infisical.

Without an authenticated session, the supported email recovery flow is
`POST /api/v1/users/send-reset-password-code`, followed by
`POST /api/v1/users/reset-password` with `email`, `code` and `newPassword` in
the JSON request body. It requires working mail delivery and a valid account email;
the placeholder `admin` does not satisfy the email validation
([pinned routes](https://github.com/databasus/databasus/blob/v3.32.1/backend/internal/features/users/controllers/user_controller.go#L399-L485),
[request schemas](https://github.com/databasus/databasus/blob/v3.32.1/backend/internal/features/users/dto/dto.go#L98-L107)).
Do not assume this flow is configured on the production instance.

The legacy CLI is not a private-input alternative: its
[`--new-password` flag is the only password input](https://github.com/databasus/databasus/blob/v3.32.1/backend/cmd/main.go#L135-L169),
with no supported stdin, environment-variable or password-file mode. Passing
the flag through `docker exec` places the password in Docker's exec event
arguments ([Docker implementation](https://github.com/moby/moby/blob/06db1734267bf7770914b417bff6556d835bf8cc/daemon/exec.go#L151-L154)).
Starting an interactive shell first does not remove it from the reset process's
arguments. If neither supported HTTP path is available, stop for an explicit
owner decision; do not promise that the CLI keeps the password out of process
arguments or event records, and do not invent an unsupported input option.

The supported password update changes the hash and time at which it was set,
without replacing backup keys, schedules or stored backups
([pinned implementation](https://github.com/databasus/databasus/blob/v3.32.1/backend/internal/features/users/repositories/user_repository.go#L55-L61)).

## Prove the Backup Can Restore

Never test a restore against production.

1. Record the selected backup identifier and R2 last-modified timestamp.
2. If the deployed Databasus version exposes restore verification, use it on
   an isolated host with Docker and enough space for the encrypted backup,
   restored database, and safety margin. The official verification flow
   downloads the latest backup, restores it into an ephemeral database
   container, compares table row counts, and tears the container down:
   <https://databasus.com/restore-verification>. Otherwise, use the documented
   manual recovery path below to restore into an isolated scratch database.
3. Require the restore command to exit successfully. Record the restored
   PostgreSQL version, table-count comparison, and representative application
   sanity queries without recording credentials or health data.
4. Destroy the scratch database and any decrypted temporary files.
5. Attach the verification evidence to the incident or deploy record.

If the Databasus UI is unavailable, manual recovery requires the encrypted
backup object, its matching `.metadata` object, and the original
`databasus-data/secret.key`. Databasus documents decrypting the pair and using
`pg_restore` for a logical PostgreSQL backup:
<https://databasus.com/how-to-recover-without-databasus>.
Stop and escalate if any of those three inputs is missing; an object timestamp
alone is not a recoverable database.

## Completion Checklist

- `dofek_databasus` is stable at `1/1`.
- The freshness checker reports a recovery point under 24 hours old.
- The real restore verification passes in isolation.
- The incident baseline records symptoms, evidence, root cause, fix,
  validation, remaining risk, and follow-up work.
- The next scheduled freshness workflow completes successfully.
