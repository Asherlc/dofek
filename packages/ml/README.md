# Dofek ML

Offline model training and evaluation for Dofek.

## Wearable event detection

The fused CNN takes ordered physiological and motion
samples, learns one class per minute, and converts consecutive predictions into
sleep and workout episodes. Sleep and nap references teach the same sleep
state. Evaluation reports overnight sleep and 10–20 minute naps separately.
Missing readings carry an observation mask. The model learns normalization and
class weights from labeled training minutes. [PyTorch documentation](https://docs.pytorch.org/docs/stable/generated/torch.nn.Conv1d.html)

Prepare private Parquet shards from reconciled Redpanda R2 or ClickHouse
sensor data. Resolve duplicates, revisions and deletions before writing
Parquet. Use one sensor source per stream within a timeline. Each file has
`recorded_at_ms` as a nonnegative UTC Unix timestamp in milliseconds and wide
numeric sensor columns. For delayed or derived readings, set `available_at_ms`
to the time the reading became available, at or after `recorded_at_ms`. The
trainer uses that timestamp for alignment. Each file's Parquet metadata must
include `dofek_account` and `dofek_stream` matching the manifest. Use each
account's ID or a stable alias as its timeline ID, once per account.
Use chronological, disjoint minute ranges across
shards within an account. Keep shard sizes bounded, for example one account
and UTC day per shard. The trainer reads one shard at a time. It averages
multiple readings in a sample slot and preserves missing slots and minutes.

The private manifest lists accounts eligible for the run, their reference
files, and available shard streams. Parquet paths are relative to the
manifest. The `metric` branch uses 1 Hz, and additional named branches use
their configured sample rate of at least 2 Hz. Keep each stream's sensor
units, device placement and axes consistent. Supply independent power and
cadence when a sensor records them outside logged-workout imports. Keep
IDs, activity-derived fields and target labels out of the sensor columns.

```json
{
  "cutoff_minute": 29928000,
  "streams": {
    "metric": {
      "rate_hz": 1,
      "channels": ["sensor_heart_rate", "sensor_skin_temperature"]
    },
    "whoop": {
      "rate_hz": 50,
      "channels": ["sensor_acceleration_x", "sensor_acceleration_y", "sensor_acceleration_z"]
    }
  },
  "timelines": [
    {
      "id": "eligible-account",
      "references": "reference-events.json",
      "shards": [{"metric": "metrics.parquet", "whoop": "motion.parquet"}],
      "evaluation_only": false
    }
  ]
}
```

Reference files are JSON objects with `account` matching the timeline ID and
an `events` array. Each event has `kind`, `start_minute` and `end_minute`.
Use UTC epoch minutes and an exclusive end. Use `overnight`,
`nap`, `quiet_awake`, or the activity label. Supply only observed labels.
Unlabeled or conflicting training minutes are left out. The cutoff divides
whole reference intervals into earlier training and later evaluation.
Set `evaluation_only` for an account to keep its entire timeline out of fitting
and score the observed minutes at and after the cutoff.

Run from the repository root. Choose a new output directory each time.

```sh
rtk proxy uv run --project packages/ml --locked --extra training \
  python -m dofek_ml.event_detection_pipeline /private/corpus.json /private/wearable-run
```

Use `--device` to select an accelerator supported by the installed PyTorch.
The locked Linux build uses CPU.
The output directory is private. It holds `model.pt` with weights, stream
layout, class names and normalization, plus `evaluation.json` with coverage,
matches, missed events, candidate intervals and boundary errors by account.
Sensor coverage counts observations by channel. Observed holdout minutes
count the minutes with at least one channel that also appeared in training.
The evaluator matches episodes one-to-one with at least 80% reference
coverage and at least 0.5 intersection over union. Low-confidence predictions
and missing minutes break bouts. Sleep bouts can start at eight minutes.
Recall is unavailable for classes with zero covered references.

Pass an earlier run's `model.pt` through `--encoder-checkpoint` to train a
classifier on frozen CNN features. Keep older checkpoints alongside their
original `evaluation.json` so the trainer can check the cutoff and evaluation-only accounts.
New checkpoints store the encoder's original training cutoff and account roster with its weights.
Use the same stream layout for both runs. This mode keeps the source encoder's
normalization and shuffles labeled features across training accounts before
forming batches. It runs the classifier on CPU and uses the selected device
to encode waveforms.

`--context-minutes` includes the current minute and up to that many total
contiguous minutes from the same account and split. Missing history is masked.
Use one minute for a control. `--class-weight-power` controls how strongly the
classifier weights rare classes. The default of one uses inverse frequency.
With `--workout-threshold`, the evaluation groups minutes by the combined
workout probability and assigns each resulting bout a type using its mean
class probabilities. Sleep and quiet awake retain their own probabilities.

`--sensor-summaries` adds the mean, standard deviation and observation
fraction of each channel, plus rhythm features from three-axis acceleration
when available. Summary normalization uses earlier labeled minutes.

```sh
rtk proxy uv run --project packages/ml --locked --extra training \
  python -m dofek_ml.event_detection_pipeline /private/corpus.json /private/context-run \
  --encoder-checkpoint /private/wearable-run/model.pt --context-minutes 5 \
  --batch-size 256 --class-weight-power 0.5 --workout-threshold 0.75
```

The context checkpoint also saves the context classifier's weights and
settings. Choose context lengths and thresholds using an earlier development
split, then score the chosen settings on a separate later split.

### Prepare the corpus from R2

The archive exporter performs read-only R2 operations and writes local
files. Run it in a private directory. Use the archive prefix for the
intended time range or `metric-stream/v1/` for the retained history.
The snapshot records object ETags and sizes. The scan checks both before
retaining events. Completed groups carry checksums bound to the source,
inventory and account roster. Rerun the same scan command to resume.
[Metric-stream archive layout](../../docs/metric-stream-redpanda-r2-runbook.md#r2-object-layout)

Prepare three private JSON inputs for the same account roster.

- `eligible-accounts.json` is an array of current account UUIDs. Exclude
  accounts with an active erasure request.
- `generations.json` is an array of records with `account`, `provider` and
  `generation` from the active provider generation table.
- `references.json` is an array of `account`, `kind`, `start_minute` and
  `end_minute` records from canonical sleep and completed activities.

```sh
rtk proxy mise exec -- infisical run --env=prod -- rtk proxy pnpm exec tsx \
  scripts/offline-wearable-archive.ts snapshot metric-stream/v1/ /private/archive.ndjson
rtk proxy mise exec -- infisical run --env=prod -- rtk proxy pnpm exec tsx \
  scripts/offline-wearable-archive.ts scan /private/archive.ndjson \
  /private/eligible-accounts.json /private/chunks
rtk proxy uv run --project packages/ml --locked --extra training \
  python -m dofek_ml.wearable_corpus reconcile /private/eligible-accounts.json \
  /private/generations.json /private/samples.duckdb /private/chunks
rtk proxy uv run --project packages/ml --locked --extra training \
  python -m dofek_ml.wearable_corpus export /private/samples.duckdb \
  /private/references.json /private/corpus \
  --cutoff-minute 29921760 --end-minute 29936074
```

Reconciliation also accepts multiple completed scan directories. The export
writes `/private/corpus/corpus.json` and separate sensor shards and labels for
each account. Each CNN input window and its labels come from that same
account. It includes only independent measurements in the model inputs
and uses 20 ms bins for the six-axis Apple Motion stream. It aligns interval
readings by their reported availability and chooses the device with the most
readings within each account, source and day. Reconciliation checks every
revision of each identity that could contribute a model input and applies
the same input filter to the surviving versions. It stops if it cannot
establish the deletion order for an identity that could affect the model.

For inventories containing the retired direct Postgres backfill, pass
`--historical-ranges /private/historical-ranges.ndjson` to reconciliation.
List unique objects of the form
`{"topic":"metric-stream-v1","partition":0,"firstOffset":"0","lastOffset":"123"}`
for the verified historical ranges in the frozen inventory. These indices
restart within each UTC hour. Confirm that the supplied ranges identify
only historical objects, including when multiple historical objects share
a range. Reconciliation treats the snapshot rows as preceding live changes.
[Historical metric-stream export](../../docs/metric-stream-postgres-retirement.md#historical-backfill-postgres--r2-direct-export)

A scan may attach an optional top-level `skinTemperature` object
(`{"value": <degrees Celsius>, "measuredAt": <ISO timestamp>}`) to a chunk
envelope beside the original validated event, as in the
[skin-temperature design](../../docs/superpowers/specs/2026-11-15-whoop-skin-temperature-design.md).
Reconciliation keeps the original event's ID, channel and recorded time for
revision order, scope matching and tombstones. Only after those filters does a
surviving projection become a `skin_temperature` sample: `scalar` is the
temperature, `vector` is null, `recorded_at` is `measuredAt`, and `available_at`
is the later of receipt and `measuredAt`. Provider, device and account are
unchanged and `wearable_samples` keeps its existing columns, so chunks without
the projection and existing reconciled databases still work.

Enriched chunks change the scan format. Give an enriched scan a fresh, empty
scan destination and checkpoint rather than resuming a plain scan, so a
checkpoint cannot mix the two formats.

Use a cutoff before the snapshot end and recheck account eligibility before
fitting. Both values in the command are UTC epoch minutes.

## Offline climbing send forecasts

From the repository root, export one owner's climb-days with the existing
TypeScript runtime. Point `DATABASE_URL` at an authorized database using a
read-only role.

To work from a production backup without a production connection, restore it to
an isolated scratch database by following
[Prove the Backup Can Restore](../../docs/database-backup-recovery-runbook.md#prove-the-backup-can-restore),
which also covers destroying the scratch database and decrypted temporary files.
Set `DATABASE_URL` for that restored database and use the export below.

```bash
rtk proxy pnpm tsx scripts/export-climbing-forecast-observations.ts \
  "$climbing_owner_id" America/Los_Angeles 2025-01-01 2025-12-31 > climb-days.json
```

The export keeps provider-scoped climb identity, source log IDs, local date,
setting, style, assigned grade, and a known whole-climb outcome. A day with a
known clean send counts once. A day with exclusively known unsuccessful
outcomes counts once as unsuccessful. Shared grades are current catalogue
values, with the snapshot date recorded as `capturedOn`.

Evaluate one owner, setting, style, and native grade system at a time.
Encode grades using the corresponding [author-supplied grade encoding](https://github.com/alexeid/climbing-grades/blob/f4ffdc1efd69882aa55489475202a0b2845d1c4a/R/grades.R)
and [configuration](https://github.com/alexeid/climbing-grades/blob/f4ffdc1efd69882aa55489475202a0b2845d1c4a/R/config.csv).
`ClimbDay.grade_known_on` identifies when the assigned grade was available.
`split_holdout` withholds records without pre-cutoff grade evidence by default.
Use `retrospective=True` only for a retrospective analysis of frozen grades and
label the resulting evidence accordingly.

`build_model_data` prepares input for `climbing_forecast.stan`. Sample with
[CmdStan](https://mc-stan.org/cmdstanpy/), then pass the posterior `slope` and
`ability` draws to `score_holdout`. This reports Brier score, log loss, observed
send rate, mean predicted probability, and a 90% posterior interval for the
mean prediction. It compares the same held-out days with the earlier observed
send rate and returns separate scores for climbs familiar and unfamiliar at
the cutoff. Repeat across chronological cutoffs to assess calibration stability.

The likelihood and monthly ability process follow
[Drummond and Popinga](https://doi.org/10.1515/jqas-2026-0040). Continuing the
monthly random walk into future months is Dofek's prospective adaptation.

## Offline cross-source matching

`dofek-match` implements four independent research approaches: Splink probabilistic
linkage with name-frequency adjustments, Dedupe learned field comparisons and
active learning, transformer text-pair fine-tuning, and HMM GPS map matching.
These tools run locally and do not update application identities or production
matching. The reference tasks are catalogue identity and GPS-to-network matching;
activity occurrence and nutrition contribution selection remain separate problems.
See the [cross-source evaluation](../../docs/cross-source-matching-evaluation.md).

The implementations use [Splink](https://moj-analytical-services.github.io/splink/),
[Dedupe](https://docs.dedupe.io/en/latest/API-documentation.html),
[Transformers sequence classification](https://huggingface.co/docs/transformers/tasks/sequence_classification),
and [Leuven DistanceMatcher](https://leuvenmapmatching.readthedocs.io/en/latest/usage/introduction.html).
The transformer is inspired by [Ditto](https://arxiv.org/abs/2004.00584); it does not
claim to reproduce Ditto's augmentation or published benchmark results.

Run these commands from `packages/ml`:

```bash
uv sync --locked --extra matching
uv run --extra matching dofek-match train splink examples/matching/catalogue.json /tmp/matching-splink --prior 0.01
uv run --extra matching dofek-match predict splink examples/matching/catalogue.json /tmp/matching-splink /tmp/splink-scores.json
uv run --extra matching dofek-match evaluate examples/matching/catalogue.json /tmp/splink-scores.json /tmp/splink-report.json --lower 0.2 --upper 0.8

uv run --extra matching dofek-match train dedupe examples/matching/catalogue.json /tmp/matching-dedupe
uv run --extra matching dofek-match predict dedupe examples/matching/catalogue.json /tmp/matching-dedupe /tmp/dedupe-scores.json
uv run --extra matching dofek-match evaluate examples/matching/catalogue.json /tmp/dedupe-scores.json /tmp/dedupe-report.json --lower 0.2 --upper 0.8
uv run --extra matching dofek-match uncertain examples/matching/catalogue.json /tmp/matching-dedupe /tmp/next-label.json

uv run --extra matching dofek-match acquire distilbert/distilbert-base-uncased 12040accade4e8a0f71eabdb258fecc2e7e948be /tmp/matching-pretrained
uv run --extra matching dofek-match train transformer examples/matching/catalogue.json /tmp/matching-transformer --pretrained /tmp/matching-pretrained --epochs 1
uv run --extra matching dofek-match predict transformer examples/matching/catalogue.json /tmp/matching-transformer /tmp/transformer-scores.json
uv run --extra matching dofek-match evaluate examples/matching/catalogue.json /tmp/transformer-scores.json /tmp/transformer-report.json --lower 0.2 --upper 0.8

uv run --extra matching dofek-match map examples/matching/trace.json /tmp/map-report.json
```

Training and acquisition require a new output directory and publish it only after
success. Failed attempts discard their private staging directory, so the same
output path can be retried. Inference uses saved
models and local files, without implicit training or downloads. `acquire` is the
explicit network operation; it requires a full revision SHA and downloads only
configuration, tokenizer, and safe tensor files from the selected model repository,
including sharded weights and their index. Missing weights or referenced shards
fail acquisition before an output artifact is published.
The example checkpoint is [DistilBERT at the pinned revision](https://huggingface.co/distilbert/distilbert-base-uncased/tree/12040accade4e8a0f71eabdb258fecc2e7e948be).
Transformers supports [local-only loading and safe tensor weights](https://huggingface.co/docs/transformers/main_classes/model).

### Dataset and evaluation contract

[`catalogue.json`](examples/matching/catalogue.json) is deliberately synthetic.
It contains 15 training entities, three validation entities, and three held-out
entities, each represented by two sources. Some training observations deliberately
disagree on names, hierarchy text, or kind. Train/validation/test use independent
entities; the labels are constructed fixture truth, not independently reviewed
production examples. Its small size makes it suitable for executable examples,
not calibration or model selection.

Inputs are JSON with `domain`, `relationship`, `records`, `pairs`, and `labels`:

- Records have `id` (`provider:external-id`), `provider`, `name`, `entity_group`,
  and `split` (`train`, `validation`, or `test`). Optional `context`, `kind`, and
  paired `latitude`/`longitude` preserve missing values as null. Pair classifiers
  currently use name, context and kind; the transformer also serializes available
  coordinates. Splink/Dedupe do not claim spatial evidence from these fields.
- Candidate `pairs` have `left` and `right` record IDs. Each pair joins different
  providers within one split. Reversed duplicates are rejected.
- `labels` have `left`, `right`, `label` (`same`, `different`, `unresolved`), and
  `provenance`. Labels need not occur in the candidate set: this preserves known
  retrieval misses. `same` labels require shared entity groups. Groups and records
  cannot cross splits; unresolved labels never train a negative class.

All three pair engines score the supplied candidates, rather than silently
replacing retrieval with their own blockers. Dedupe's blocker participates in
its active-learning procedure. Candidate recall in the report measures the
supplied candidates, not learned-blocker recall. See
[Dedupe's learning process](https://docs.dedupe.io/en/latest/how-it-works/Matching-records.html).

Splink learns nonmatch frequencies from random cross-source training comparisons
and match frequencies from positive training labels; its required population
prior is an experiment assumption, not the labeled class balance. This sampling
assumes random pairs are predominantly nonmatches. Training fails if a nonnull
comparison level remains unestimated rather than using an implicit default.
Provide agreement and disagreement examples for each compared field. See
[Splink parameter estimation](https://moj-analytical-services.github.io/splink/topic_guides/training/training_rationale.html).
Dedupe requires exactly two training providers and at least five positive and
five negative labels for its cross-validation. Its saved settings use Python
serialization; load only trusted local artifacts, as explained by
[Dedupe's static matcher API](https://docs.dedupe.io/en/latest/API-documentation.html).

For an active-learning round, review `/tmp/next-label.json`, add the pair's label
and provenance to the dataset's `labels`, and train a **new** Dedupe artifact.
Request its next uncertain pair. Changed training records or resolved labels require
a new artifact before requesting another queue. Leave validation/test labels unchanged and retain
prior dataset/artifact files for reproducibility. The queue excludes resolved
training labels; an exhausted queue is empty.

Choose lower/upper decision thresholds before held-out evaluation. Scores at or
above the upper threshold match; scores at or below the lower threshold differ;
the middle region and missing scores abstain. Reports include candidate recall,
labeled precision/recall, false-positive links, missed positives, abstentions,
unresolved truth, per-source counts, pair decisions, and fixture disagreements.
Source-pair dictionary keys encode the sorted provider names as compact JSON arrays,
so provider names containing punctuation cannot merge separate source-pair counts.
Recall counts all labeled positives, including retrieval misses and abstentions.
Undefined rates are null; relevant denominator counts accompany them. Scores are
not claimed to be calibrated probabilities or cluster-accuracy measurements.

Model metadata records training provenance, engine version, seed and settings.
Prediction files carry dataset/artifact fingerprints; the artifact fingerprint
covers a sealed manifest of metadata, native model settings/weights, tokenizer,
and training output files. Inference verifies each manifested file before loading
the model, detecting changed or missing model content. Evaluation refuses a
different dataset. Saved-model inference also checks domain, relationship, library
version, and overlap with recorded training IDs/groups. The caller must label
entity groups correctly: invented group IDs cannot prove real-world separation.
Sealed model directories are immutable: added files also invalidate their
fingerprint, since tokenizer/model loaders may consult additional configuration.
Write prediction and evaluation reports outside the model directory.

### GPS input and result

[`trace.json`](examples/matching/trace.json) supplies a directed graph, WGS84
nodes, increasing numeric observation timestamps, and expected edges. Coordinates
are latitude then longitude. Supply your own permitted network with its
provenance; this tool does not download a map or infer a network from the trace.
The result includes ordered edges/nodes, matched-observation coverage, and
`complete` or `unresolved`. Completion requires full observation coverage and
valid directed progress. Partial coverage or backwards projected progress beyond
the configured 20 m observation-noise tolerance remains unresolved; the latter
sets `direction_conflict`. Edge indexing finds traces that start inside long edges
without requiring a nearby endpoint, while results preserve caller node IDs.
Expected-edge
recall, when truth is supplied, is independent of pairwise classifier metrics.
The HMM uses a 100 m search radius, 20 m observation/distance noise and lattice
width 10; these are explicit experiment settings, not calibrated route confidence.
See [Leuven's distance and pruning parameters](https://leuvenmapmatching.readthedocs.io/en/latest/usage/introduction.html).

The edge index uses [Rtree](https://rtree.readthedocs.io/en/stable/) through
[Leuven's edge-index support](https://github.com/wannesm/LeuvenMapMatching/blob/master/leuvenmapmatching/map/inmem.py).

### Dependencies and verification

The matching extra pins the algorithm libraries and `uv.lock` pins resolution.
Linux uses CPU Torch wheels through an explicit PyTorch index, following
[uv's PyTorch integration guidance](https://docs.astral.sh/uv/guides/integration/pytorch/).
Normal tests build a tiny local transformer and never fetch pretrained weights.
The explicit pretrained smoke above is separate from those mechanics tests.

**Approved dependency exception:** BTrees is pinned to 6.4 because Dedupe 3.0.3
calls `byValue()` on a float-valued bucket. BTrees 6.5 removed that method;
the actual training test reproduced the resulting `AttributeError`. Its release
also addresses a crash in object-valued buckets. This constraint is an explicit
user-approved exception to the latest-version policy, not an advisory ignore.
See [BTrees release notes](https://btrees.readthedocs.io/en/latest/changes.html)
and [Dedupe's float-valued canopy code](https://github.com/dedupeio/dedupe/blob/v3.0.3/dedupe/canopy_index.py).

```bash
uv run --locked --extra matching ruff check src/ tests/
uv run --locked --extra matching ruff format --check src/ tests/
uv run --locked --extra matching mypy src/ tests/
uv run --locked --extra matching pytest --cov
```

Python CI executes the matching extra, including real minimal algorithm fits and
save/load cycles. No engine is substituted with mock scores; synthetic examples
and a one-epoch pretrained smoke cannot establish production accuracy.

Observed smoke results on 2026-10-30 using the committed
[catalogue fixture](examples/matching/catalogue.json), seed 42, thresholds
0.2/0.8, Splink prior 0.01, and one transformer epoch:

| Engine | Same decisions | Different decisions | Abstentions |
| --- | ---: | ---: | ---: |
| Splink | 3 | 1 | 0 |
| Dedupe | 0 | 0 | 4 |
| Pretrained DistilBERT after fine-tuning | 0 | 0 | 4 |

The held-out fixture has three positives and one negative. The
[GPS fixture](examples/matching/trace.json) matched all five observations and
both expected directed edges. These observations demonstrate executable paths;
the abstentions do not justify relaxing thresholds using held-out outcomes.
