# December 11, 2026 — DOFEK-SERVER-83 analytics ownership and recovery

**Observed impact.** From 03:13:40.960 through 05:28:40.545 UTC, ten replacement
workers refused analytics admission on the deployed release. The preceding
build partially published, recorded 13 failed datasets, and skipped the
downstream cycling model. At 05:38:58 UTC, Kafka reported 1,310,550 records of
lag for the live ClickHouse sink and 516 for the live R2 archive. Sentry
recorded zero users for the issue. The affected-user count and whether any
data was lost remain unknown. [First refusal](https://east-bay-software.sentry.io/issues/7838431803/events/31e0e7420e7d47b28352558e7a99ecc5/)
· [Last refusal in the observed window](https://east-bay-software.sentry.io/issues/7838431803/events/5aa1370a9f3b4a63b2a2b6b9bb08c867/)
· [Production release](https://github.com/Asherlc/dofek/actions/runs/48696580761).

**Ownership evidence.** ClickHouse recorded the failing INSERT ending at
03:07:58.731357 UTC with code 159 and zero rows written. Earlier INSERTs in the
same build succeeded. The paired dbt child and build failures in SERVER-8N and
SERVER-8M followed, and Docker's journal recorded deletion of the original
worker task at 03:11:25.964818 UTC. At 05:35 UTC, PostgreSQL still held the
original `analytics-build` reservation. It was nonquiescent and nonterminal,
with its backend absent and its query ID unset. The deployed guard deliberately
retains ownership on a nonzero dbt exit because that exit does not establish
termination of every remote request. The existing native dbt regression
covers this behavior. The corrective code belongs to the sensor replay defect
in SERVER-8M. [Incident baseline](../production-incident-baseline.md#2026-12-11-utc--activity-sensor-sample-timeout-after-classification-rollout)
· [Paired failures](https://east-bay-software.sentry.io/explore/traces/trace/b18b00e3f5d547cb84e850677b1632dd)
· [Deployed owner](https://github.com/Asherlc/dofek/blob/5d0df5890541c8df6be89e0a002afe0d2f088b37/src/analytics/analytics-query-owner.ts#L170-L185)
· [Native dbt regression](../../src/analytics/dbt-build.integration.test.ts#L172).

**Initial recovery checkpoint.** Read-only checks found no active ClickHouse
writes or queued write work while publishers were still running. Recovery
remained unverified during the initial investigation. Separately authorized
recovery requires a controlled publisher pause, verified executor and request
termination, and preservation of the pending intent and original reservation.
Accept recovery when the December 11 batch and its downstream analytics and
cache work succeed, the pending intent retires, and sink offsets advance.
Reconcile the 13 recorded dataset failures separately because scheduled
selection excludes datasets already marked failed.
[Verified recovery procedure](2026-11-10-sentry-remediation.md#analytics-recovery-and-prevention)
· [Dataset selection](../../src/processing/processing-event-store.ts#L366).

**Production recovery.** After the approved owner handoff, both sensor
batches and the downstream cycling phase passed. The retained intent retired.
The next analytics and cache cycle reported healthy at 18:47:49 UTC on
December 11. The live ClickHouse sink resumed consumption. At the 18:50 UTC
checkpoint, Kafka still had about 6.88 million records queued and five
Peloton and Withings dataset pairs awaited metric-stream receipts.
[Approved recovery and verification](../production-incident-baseline.md#approved-recovery-on-december-11)
· [Production rollout](https://github.com/Asherlc/dofek/actions/runs/48833632794).
