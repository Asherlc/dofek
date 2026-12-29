# Sleep chart local paired benchmark, 2026-12-28

These measurements use synthetic fixtures from the [sleep episode range integration test](../../packages/server/src/repositories/sleep-episode-range.integration.test.ts). Both versions used [the sleep episode query builder](../../src/db/clickhouse-sleep-episodes.ts). The temporary local paired test compared the original revision `4085fcbfc` with the changed grouping in `ff6182934`. It ran 16 repetitions per version for bounded chart reads with and without an access window and bounded wake reads with an access window, alternating which version ran first from pair to pair. Returned rows matched in all 48 pairs.

The aggregates use ClickHouse `system.query_log` rows with `QueryFinish` status. Each timing uses `medianExact`. The `db` value is `query_duration_ms` in milliseconds. The `analysis` value is `QueryAnalysisMicroseconds` divided by 1000. The `cpu` value is `UserTimeMicroseconds` divided by 1000. The `n` value is the number of measurements per version. Chart rows combine both chart cases. These are local synthetic measurements and do not establish production impact.

```jsonl
{"family":"chart","version":"after","n":32,"db":112,"analysis":55.806,"cpu":101.09}
{"family":"chart","version":"before","n":32,"db":127,"analysis":67.693,"cpu":118.378}
{"family":"scoped_wake","version":"after","n":16,"db":98,"analysis":45.002,"cpu":94.186}
{"family":"scoped_wake","version":"before","n":16,"db":99,"analysis":46.197,"cpu":94.315}
```
