# DOFEK-SERVER-8N — dbt child exit and publication recovery

## Production evidence

All four 8N events came from the dbt input phase. In each case the `dbt`
child-process breadcrumb recorded exit code `1` four milliseconds before the
8N exception. Each 8M event shared its corresponding 8N trace and recorded
`activity_sensor_sample` failing or partially succeeding. The dependent
`cycling_activity_power_metrics` model was skipped. The dataset counts below
are processing failures. Sentry recorded zero user IDs, so the number of
affected users is unknown. [8N issue][8n] · [8M issue][8m].

| Date (UTC) | 8N event | 8M event | Failed datasets | First subsequent 83 admission refusal |
| --- | --- | --- | ---: | --- |
| 2026-11-30 | [22:20:31.813][8n-nov30] | [22:20:33.045][8m-nov30] | 6 | [22:23:23.274][83-nov30] |
| 2026-12-01 | [23:27:45.066][8n-dec01] | [23:28:11.988][8m-dec01] | 376 | [23:42:31.060][83-dec01] |
| 2026-12-02 | [08:56:31.887][8n-dec02] | [08:56:33.344][8m-dec02] | 7 | [09:01:33.387][83-dec02] |
| 2026-12-11 | [03:10:51.992][8n-dec11] | [03:10:53.965][8m-dec11] | 13 | [03:13:40.960][83-dec11] |

The December 2 refusal shared the original trace and worker. The other
refusals came from replacement workers. The December 1 replacement also ran
a different release. The `dbt` breadcrumb establishes the child process exit.
The admission refusal records a later attempt to acquire ownership. The
original Swarm task exit status is unverified for the four runs.
[December 2 trace][dec02-trace] · [83 issue][83].

## Ownership and remote completion

The runner waits for the dbt child's `close` event. The owner registers the
child before spawn and marks it terminal only after exit `0` and validation of
fresh build artifacts. For exit `1`, the wrapper reports 8N and preserves the
exit code for the build failure reported in 8M. The owner retains the durable
`quiescent=false` and `query_terminal=false` state, with a null `query_id` for
the child registration. That state blocks subsequent publication through 83.
All four affected releases and the investigated main revision contain the same
runner, wrapper, and owner code. The fence behaved as designed.
[Node `close` event][node-close] · [Deployed runner][runner] ·
[Deployed wrapper][wrapper] · [Deployed owner][owner].

On December 11, the preceding `deduped_activities` insert wrote 1,246 rows at
03:03:04.249 UTC. The `activity_sensor_sample` insert
`00637ccf-db6b-4c9e-a60b-21e4133c3508` reached terminal ClickHouse error 159 at
03:07:58.731 UTC after reading 956,221,028 rows and writing zero. That terminal
record covers one remote request. At 05:37 UTC, read-only checks found the
original owner still blocked, its Postgres backend absent, and zero active dbt
requests, unfinished mutations, queued distributed writes, or buffered
asynchronous inserts. The checks ran with publishers active. The first
ClickHouse error for December 1 remains unverified because the retained query
log starts December 5. [December 11 incident baseline][baseline] ·
[ClickHouse query log][query-log].

## Fix and recovery status

8M tracks the sensor replay correction. The initial investigation recorded a
refusal at 05:28:40.545 UTC, and the original owner was still blocked at the
05:37 UTC snapshot. The later [SERVER-83 recovery][83-recovery] restored
analytics and ClickHouse publication. Kafka catch-up remained in progress at
that checkpoint. The existing procedure requires isolating publishers, proving
executor and request termination, and replaying the retained intent and
ingestion reservation. A successful build and retirement of that intent are
the recovery checks. The 8N investigation
found no separate defect in child termination or failure reporting.
[Last refusal in the initial window][83-latest] · [Verified recovery procedure][recovery].

[8n]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-8N
[8m]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-8M
[83]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-83
[83-recovery]: 2026-12-11-dofek-server-83.md
[8n-nov30]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-8N/events/e00742fb8cd248c3aa58dfe011c68d0a/
[8n-dec01]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-8N/events/9e3150ecfea74082a4407b4bf6670934/
[8n-dec02]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-8N/events/2aee0434d57d4c49a34abc7cb196ab43/
[8n-dec11]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-8N/events/53b02689deb64d5eb7bf4a177c55c6c8/
[8m-nov30]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-8M/events/b6dd0fa988a64cb18a497d354a350ff9/
[8m-dec01]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-8M/events/c1a783db2ff04994a09ce0ddb32257fc/
[8m-dec02]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-8M/events/498c836454af402a8c6ec4ff86823889/
[8m-dec11]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-8M/events/fabc9aa5ed13494d9a786190e38b4af2/
[83-nov30]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-83/events/a422644e90dd458189fb2e41c766e2cc/
[83-dec01]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-83/events/51e7b619054443f3adb4c6c51498302c/
[83-dec02]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-83/events/18eaefadaeb24c388ed9ca93b91813ad/
[83-dec11]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-83/events/31e0e7420e7d47b28352558e7a99ecc5/
[83-latest]: https://east-bay-software.sentry.io/issues/DOFEK-SERVER-83/events/5aa1370a9f3b4a63b2a2b6b9bb08c867/
[dec02-trace]: https://east-bay-software.sentry.io/explore/traces/trace/af586fcc74a84a74975398b35fe6b303
[node-close]: https://nodejs.org/api/child_process.html#event-close
[runner]: https://github.com/Asherlc/dofek/blob/5d0df5890541c8df6be89e0a002afe0d2f088b37/scripts/run-analytics-build.ts#L276
[wrapper]: https://github.com/Asherlc/dofek/blob/5d0df5890541c8df6be89e0a002afe0d2f088b37/src/analytics/dbt-build.ts#L19
[owner]: https://github.com/Asherlc/dofek/blob/5d0df5890541c8df6be89e0a002afe0d2f088b37/src/analytics/analytics-query-owner.ts#L170
[baseline]: ../production-incident-baseline.md#2026-12-11-utc--activity-sensor-sample-timeout-after-classification-rollout
[query-log]: https://clickhouse.com/docs/reference/system-tables/query_log
[recovery]: 2026-11-10-sentry-remediation.md#analytics-recovery-and-prevention
