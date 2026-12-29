# Evaluating the wearable workout model

<!-- cspell:words convolutional -->

The collection plan covers walking, climbing, and strength with a bicep-worn
WHOOP. It measures whether the offline convolutional neural network (CNN) can
find workout intervals and identify their types. Use this plan to decide when
to resume personal-model experiments and how to judge the next result.

## Workout collection targets

| Milestone | Fit and tune per workout type | Test per workout type | Total across three types |
| --- | ---: | ---: | ---: |
| Minimum to retry | 20 | 10 | 90 |
| Target for a stronger personal evaluation | About 50 | 30–50 | 240–300 |

The retry threshold uses the usable-clip coverage rule below. The larger
collection target calls for full-workout inertial measurement unit (IMU)
recordings with verified labels. It is a planning estimate. Keep counts by type
so an abundance of one activity cannot hide a shortage of another.

Collect ordinary awake time on the same recording days and retain it for
evaluation. Spread sessions across days and across the usual workout settings
and intensities. Reserve at least 14 consecutive complete days for the first
prospective comparison and extend collection until each type meets its test
quota. Keep whole days together, with fitting and threshold selection on
earlier days. A claim about new wearers requires evaluation on entirely
held-out people. Record device and placement for that evaluation.

## IMU coverage

Use the reconciled R2 archive for the verified account and device. Fix the
recording window, retain its archive cutoff, and revisit the same window at a
later cutoff if uploads are still arriving. Apply revisions and deletions and
deduplicate samples before counting. Follow the
[WHOOP motion verification runbook](whoop-ble-protocol.md#verify-six-axis-motion-on-fresh-recordings)
to trace capture with the phone locked and recovery after a physical Bluetooth
reconnect. Use source frame provenance to verify that all three accelerometer
and all three gyroscope axes were measured.

- **Usable-clip coverage.** A minute qualifies when it contains at least one
  complete aligned 20-second clip with all 200 distinct 100 ms bins populated by
  finite six-axis values. The retry threshold is at least 80% qualifying minutes
  in at least 90% of logged workouts, and at least 80% qualifying minutes on 12
  of 14 consecutive complete days.
- **Full-workout coverage.** For the larger collection target, measure occupied
  bins against expected bins and the longest gap across the entire logged
  interval, including gaps at either boundary. Record the expected cadence for
  the device and capture mode. The minimum density and maximum allowable gap
  are unresolved. Set both from verified recordings before reporting a
  qualifying workout count. Until then, report density and gap length alongside
  the usable-clip count.

## Labels and scoring

Require a clear workout type, start time, and end time with traceable source
evidence. Flag conflicting types and estimated bounds before fitting or
scoring. The retry threshold is at least 90% of logged workouts meeting all
three label requirements. For confirmed complete diary days, observed awake
time outside logged workouts supplies non-workout examples. Track sensor gaps
as missing and keep ambiguous reference intervals out of scored labels.

Score the candidate and the frozen detector on the same untouched days and
archive snapshot. Require at least 80% unambiguous observed reference coverage
and an intersection over union of at least 0.5 for a pair to qualify. Choose
the one-to-one assignment that matches the most workouts, then maximizes the
sum of their overlaps measured by intersection over union. Sort predictions
and references by start time, then end time. Keep the scorer and its
dependencies fixed for reproducible tie handling. Report coverage and excluded
counts, detection with and without requiring the correct type, precision and
recall by type, start and end errors, and false workout calls with the amount
of observed ordinary awake time. The initial workout target is at least 80%
precision and 80% recall.

Ten held-out sessions per type can support an initial comparison. Even 9 of
10 matches gives a 95% interval of about 60–98% for recall under an
independent-session assumption. Repeated recordings from the same wearer or
day can be correlated. Report counts and uncertainty alongside percentages.
[NIST guidance on proportion confidence intervals](https://itl.nist.gov/div898/handbook/prc/section2/prc241.htm)

## Evidence from the December 2026 pause

These are historical results from one wearer on dates already used for model
comparisons. The counts use the usable-clip rule and the reference definitions
in effect for each audit.

| Check | Historical result |
| --- | --- |
| Workout motion | 46 of 329 workouts met the 80% usable-clip threshold. All five logged entries in the December 1–2 follow-up met it. Two entries overlap by one minute. |
| Daily motion | 8 of 14 complete days met the 80% daily threshold in the November 19–December 2 audit. At most 7 days could meet that threshold when qualifying inputs required pulse and usable motion clips across five consecutive minutes. |
| Training examples | At the audited cutoff, 7 walks, 4 climbs, and 16 strength sessions met the 80% workout coverage threshold. |
| Workout labels | 233 of 329 had an unambiguous type and one source supporting both endpoints. |
| Prospective test | No qualifying fresh test set had been verified. Physical locked-phone and reconnect checks were still outstanding at the pause. |
| Frozen detector | 171 of 329 logged workouts matched (52% recall) and 171 of 328 predictions matched (52% precision). |

One publication pause later recovered usable clips for all 24 affected minutes.
That finding supports comparing identical windows at successive archive
cutoffs. Historical motion gaps can still reflect missing capture or delivery,
and the sensitivity of each workout type to richer motion remains an empirical
question.

Keep the overnight sleep logs for the same complete days when evaluating the
joint model. Its separate initial targets are at least 95% of nights matched,
both boundaries within 30 minutes on at least 80% of nights, and at most 2% of
observed awake minutes called sleep. Short naps are outside this collection plan.
