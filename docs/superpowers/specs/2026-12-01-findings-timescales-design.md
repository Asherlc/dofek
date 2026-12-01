# Timescales for Insights findings

Insights should surface sustained changes in weight and body fat. The [current feed](../../../packages/server/src/services/insights-findings.ts) compares the latest body-fat reading with a historical average. It smooths weight first, then compares the latest smoothed value with the average of the smoothed series. Both checks can surface temporary fluctuations as findings.

## Approach

Use one server-side detector for sustained changes, with a shared window policy for weight and body fat. Choose the shortest eligible timescale based on what a finding is meant to describe. Overnight readings can describe a night, daily totals need a completed local day, and body measurements need repeated readings over weeks. Historical variation sets the threshold within a timescale. Weight and body fat are the first callers. Steps and overnight findings are outside this first change.

Increasing the existing single-reading cutoff would be a smaller change and would suppress some cards. It would still allow one sufficiently large reading to trigger a body finding. A shared comparison of dated windows gives both metrics the same persistence check and produces evidence that the feed can explain in calendar terms.

## Weight and body-fat findings

- Use actual daily measurements from the existing body analytics source, with at most one observation per local date per metric. Missing readings and interpolated chart points provide no evidence. Anchor windows to the evaluation date in the account timezone, so stale readings age out of the recent window. Respect the existing access window.
- Evaluate a 14-day window first and include 28 days as a calibration candidate. Divide the recent window into two consecutive halves and require enough distinct measurement dates in each. Both half-window medians must move in the same direction relative to the baseline. Use the median of the entire recent window to report the change.
- Compare the recent median with the median of prior non-overlapping window medians. The absolute change must meet or exceed both the person's historical variation threshold and a minimum change in the metric's units. Share the window, coverage, and persistence rules. Keep the metric label, unit, and minimum change as data. If there is too little comparable history or recent coverage, omit the finding. The [initial settings](../plans/2026-12-01-findings-timescales.md#initial-settings-and-calibration) specify the coverage counts, windows, variation multiplier, and metric floors.
- Keep the current weight-goal behavior by applying the existing goal intent to the trend comparison. Return the compared date ranges, medians, signed change, and measurement counts. Use the shared web and iOS formatting path to describe a trend across those dates. The body charts and dashboard status cards keep their existing behavior.

## Calibration and acceptance

Replay the 14- and 28-day candidates with only observations dated at or before each evaluation date. Where historical ingestion timestamps are available, respect those as well. Count consecutive firing dates as one episode. Compare episodes during stable periods, time to detect a sustained shift, and the share of dates with enough data. Prefer the shorter candidate that keeps stable-period findings rare and still detects sustained shifts reliably. Record the sample, coverage, and resulting settings. Synthetic stable, spike, and shift fixtures can verify behavior and supplement real examples. Report the limits of the evidence if representative history is unavailable. [Rolling evaluation](https://otexts.com/fpp3/tscv.html)

Start with failing tests through the Findings service. Verify that a single spike, sparse or stale readings, alternating weekly medians, and ordinary variability produce no finding. Verify that a sustained upward or downward change can qualify for both metrics through the shared detector. Include threshold boundaries, measurement coverage, date boundaries, restricted access, and goal-aligned weight movement. Check that web and iOS render the same trend evidence and units.
