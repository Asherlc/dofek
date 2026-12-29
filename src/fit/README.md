# FIT decoding

## Original-file retention

All current FIT input paths retain the complete original bytes before native
decoding through the [shared importer](../jobs/process-fit-file-import-job.ts)
and [provider artifact storage](../provider-artifact-storage.ts):

| Input path | Original-file retention |
| --- | --- |
| Official Garmin activity-file delivery | The [Garmin activity handler](../providers/garmin/activities.ts) archives the download first. The shared importer validates and reuses that owned object. |
| Wahoo, COROS and Suunto downloaded FIT | The [provider FIT staging path](../jobs/enqueue-fit-file-import.ts) retains the original before parsing. Local staging remains temporary. |
| Manual FIT upload | The original FIT is archived before decoding; the [upload import job](../jobs/process-file-upload-import-job.ts) can delete the transient source upload after success. |
| Garmin export ZIP | Each extractable FIT member is retained through the shared importer. The full export ZIP and extracted local files remain temporary. |

New local sources use
`provider-artifacts/{userId}/{providerId}/{sha256-of-file-bytes}.fit`. Reimporting
the same bytes under the same user/provider reuses that object; different bytes
under the same filename are retained separately. Existing official Garmin
objects keep their callback-derived identifiers. Archiving never changes
`originalPath`, which is also an input to existing import identities. See the
[storage implementation](../provider-artifact-storage.ts) and
[FIT external identity](external-id.ts).

Malformed and unsupported FIT files are retained too. An archive failure fails
the import before decoding. A Garmin FIT with an invalid companion summary
still proceeds using its own metadata, while preserving the summary error in
the [ZIP import result](../providers/garmin-dump.ts). Entries that cannot be
extracted within existing safety limits remain import failures; complete source
ZIPs are not part of the FIT archive.

If R2 retention fails for a provider download, the received bytes and exact
import payload remain on worker disk under
`JOB_FILES_DIR/provider-fit/{userId}/{providerId}/{sha256}/{logicalFilename}/`,
as `input.fit` and `import.json`. These are pending retry sources, separate from
the durable R2 archive. A resync of the same source reuses the pending path;
successful retention/import removes that source's directory. Provider/account
erasure removes the corresponding owned staging prefix even if queue discovery
is unavailable. The [staging boundary](../jobs/provider-fit-staging.ts) validates
ownership, and [provider FIT ingestion](../jobs/enqueue-fit-file-import.ts)
controls the lifetime.

For operator recovery after restoring R2 access, validate the adjacent
`import.json` with `fitFileImportJobDataSchema`, then submit it to the existing
`getFitFileImportQueue().add("fit-file-import", data)`. The queued processor
preserves the original owner/provider, original path and activity summary, and
cleans its owned pending source after retention and processing. The
[queue contracts](../jobs/queues.ts) and
[processor](../jobs/process-fit-file-import-job.ts) define this payload; operator
code must close queue resources when finished.

From a configured worker/repository environment, enqueue one pending source
without printing its payload:

```sh
fit_metadata_path='/absolute/path/to/import.json'
pnpm tsx -e '
import { readFile } from "node:fs/promises";
import { fitFileImportJobDataSchema, getFitFileImportQueue, closeAllQueueResources } from "./src/jobs/queues.ts";
void (async () => {
  try {
    const metadataPath = process.argv[1];
    if (!metadataPath) throw new Error("Pass the pending FIT import.json path");
    const data = fitFileImportJobDataSchema.parse(JSON.parse(await readFile(metadataPath, "utf8")));
    const job = await getFitFileImportQueue().add("fit-file-import", data);
    console.info(`Queued FIT recovery job ${job.id}`);
  } finally {
    await closeAllQueueResources();
  }
})();' "$fit_metadata_path"
```

ZIP children record their retained artifact key before decoding. If any child
cannot be retained, the parent keeps its extracted source and upload working
directory for retry instead of reporting a terminal parsed-data failure. Such
pending upload sources remain owned by the file-upload workflow and are removed
by successful retry or account erasure; the
[ZIP workflow](../jobs/process-garmin-dump-import-job.ts) and
[upload wrapper](../jobs/process-file-upload-import-job.ts) implement that
lifetime. Active upload/child archive writes share the provider-deletion lock in
the [worker boundary](../jobs/worker-queues.ts).

Retrying only a failed ZIP parent does not restart its failed children. Restore
archive access, then recover the failed FIT/batch work explicitly or submit a
fresh upload. Preserved source files provide recovery input; this change adds
no automatic background recovery scanner.

The configured R2 seven-day expiration applies to `imports/`, while Garmin's
`provider-artifacts/` prefix has no age-based rule in the
[storage configuration](../../deploy/storage.tf). Cloudflare documents
[prefix-scoped lifecycle rules](https://developers.cloudflare.com/r2/buckets/object-lifecycles/).
Provider-data deletion and account erasure remove the corresponding retained
provider artifacts through the
[deletion boundary](../jobs/provider-data-deletion-dependencies.ts). Owned
archives also qualify for [provider-data deletion](../../packages/server/src/repositories/provider-detail-repository.ts)
when parsing produced no canonical records. Disconnect and individual activity
soft deletion retain their existing behavior.

The storage interface can materialize an archived object for reprocessing. This
policy applies to files received after deployment; it cannot recover older
originals already removed by transient import paths.

The [metric-stream R2 archive](../../deploy/redpanda/metric-stream-r2-archive.connect.yml)
contains extracted event JSON, not original FIT bytes. It cannot recover FIT
messages discarded before ingestion. The original-file archive preserves those
bytes independently of which fields the current parser consumes.

Dofek decodes FIT files with a separate C++ executable built from Garmin's official
[FIT C++ SDK](https://github.com/garmin/fit-cpp-sdk). The native project lives in
[`native/fit-decoder`](../../native/fit-decoder/README.md) and uses CMake plus manifest-mode vcpkg.

## Incomplete activity recovery

Garmin documents [recovering complete messages from damaged activity files](https://developer.garmin.com/fit/articles/cookbook/isfit_checkintegrity_read.html).
The decoder can recover a single-segment declared activity when at least one complete,
timestamped record precedes a decoding failure. It keeps normal header and footer
handling, so checksum bytes cannot become the tail of an incomplete record.
Damaged chained inputs, weight files, unsupported files, unusable activities,
and I/O or protocol failures remain errors. Intact chained files retain normal
SDK decoding. The [native contract](../../native/fit-decoder/README.md#protocol)
defines the required recovery metadata and unchanged streaming bounds.

Recovery does not repair the archived original or establish that all source data
is intact. The [importer](../jobs/process-fit-file-import-job.ts) stores the source
failure in the nullable `activity.fit_recovery_error` metadata column and reports
it as a handled warning. Ordinary provider-payload updates preserve that status.
The [activity detail API](../../packages/server/src/models/activity.ts) exposes a
plain warning when any active member source was recovered; both clients display
that warning on activity details. A later intact import clears the marker.
Imports still require a valid start time from a decoded session or provider
summary; recovery does not invent a missing session.

## Structured cycling intervals

During a clean FIT Activity import, Dofek can match laps to timed workout steps when the file
is a single, unchained FIT with one cycling Session, one Workout whose `num_valid_steps` is
positive, and an unambiguous link from the Lap's `wkt_step_index` to a Workout Step's
`message_index` below that declared count. A custom absolute target can be a point or range in
watts. Relative targets require the FTP or zone settings used for the recorded plan. Dofek stores
the matched intervals with their provider attribution,
planned time, and any recorded lap timer time. Elapsed time sets the boundaries for reading
power samples. See Garmin's [Activity file](https://developer.garmin.com/fit/file-types/activity)
and [Workout file](https://developer.garmin.com/fit/file-types/workout) references.

## Data flow

1. The native decoder reads the file in a metadata-only first pass. It reports the
   FIT file type, first raw `file_id` (or `null`), activity session, and nullable
   recovery error without retaining record messages.
2. The Node adapter classifies the file as an activity or weight file and initializes the
   corresponding database writes.
3. The decoder makes a second pass and emits newline-delimited JSON batches bounded to 250
   messages and 512 KiB. Raw `device_info` messages stream as `devices` batches, preserving repeated
   observations and their order alongside record and weight batches. Structured activities can also
   stream raw workout, step, lap, zone-target and split observations as `workout-structure` batches,
   including when splits are present without a Workout message.
4. Node validates and persists one batch, then writes `continue` to the child process. The decoder
   does not resume until it receives that acknowledgement.

This protocol bounds both native and JavaScript working sets independently of the total number of
records in a file. Node's standard child-process streams provide the process boundary and pipes;
see the official [`child_process.spawn()` documentation](https://nodejs.org/api/child_process.html#child_processspawncommand-args-options).

Consumers receive the raw `file_id` through `FitStreamMetadata.fileId` and raw device observations
through the required asynchronous `onDeviceInfoBatch(messages)` callback. The optional
`onWorkoutStructureBatch(messages)` callback receives tagged workout, step, lap, zone-target and split
observations. These raw fields
retain the SDK's snake-case names and numeric enums. The final `messageCount` includes entries in
every batch. The adapter waits for each installed callback before acknowledging its batch. See the
[adapter implementation](stream-decoder.ts) and [native protocol](../../native/fit-decoder/README.md#protocol).
Garmin distinguishes the file creator from device observations in its
[activity file specification](https://developer.garmin.com/fit/articles/file-types/activity.html).

### Recorded Lamberts Submaximal Cycle Test intervals

The activity importer preserves the original FIT workout, step, lap and zone-target evidence in
provider-recorded activity intervals when one cycling workout names the test and its five recorded
laps match the prescribed 17-minute protocol. It checks the three custom targets of 60%, 80% and
90% of maximum heart rate, with the 30-second calibration interval and 90-second recovery. Each lap
must link to its workout step, match the prescribed elapsed and timer time, and be contiguous with
the other test laps. The test may sit within a longer ride. A configured maximum from FIT
`zones_target` keeps its original provenance. The recording alone may leave how the maximum was
measured and whether the athlete sat upright during recovery unknown.

Only complete FIT activity files with unambiguous workout evidence can supply these intervals.
Each successful reimport replaces the previous FIT test intervals for that source. The original
archive supplies this evidence when a retained file is reimported. See the
[original study](https://pubmed.ncbi.nlm.nih.gov/19622525/),
[Garmin FIT Activity](https://developer.garmin.com/fit/file-types/activity/) and
[Garmin FIT Workout](https://developer.garmin.com/fit/file-types/workout/) specifications.

## Key files

- `stream-decoder.ts`: protocol validation, process lifecycle, acknowledgement backpressure, and
  activity/weight normalization.
- `parser.ts`: pure normalization of already-decoded session and record fields.
- `records.ts`: conversion from normalized FIT records to provider-agnostic metric rows.
- `fixtures/`: non-user FIT fixtures used by native and TypeScript tests.

The decoder has a 120-second idle timeout. An unrecoverable malformed file, invalid protocol
message, oversized native message, or stalled child process fails the import instead of relaxing
the memory bound.
Providers that download FIT files stage them in the shared job-files directory and wait on the
same `fit-file-import` queue used by uploaded Garmin dumps. The import job owns decoding, activity
replacement, retry classification, and cleanup of provider-staged files.

## Climbing activities

Rock climbing, indoor climbing and bouldering FIT sessions import as climbing activities.
The importer stages active `split` messages in bounded batches and attaches one recorded
climbing log entry and attempt per active split to the imported activity. Rest splits
and lap summaries do not create extra entries. Source identities use the activity ID and
the one-based active split ordinal, so replaying identical bytes preserves entry and attempt
identities. Raw split timing, falls, status and grade fields remain on the source log entry.
The [Garmin FIT profile](https://developer.garmin.com/fit/protocol/) supplies enum labels;
grades are recorded only when recognized by Dofek's grade validation. Missing or contradictory
completion evidence remains unknown and recorded completion supplies no free-send or flash facts.
Complete activity reimports reconcile only that activity's FIT-generated entries in one
transaction, marking missing splits absent and restoring those observed again. Recoverable
partial files upsert observed splits while retaining prior entries that may be beyond the
damaged portion.

When the discipline is known, [Crux](https://github.com/Asherlc/Crux/blob/main/common/fit.js) writes `crux_discipline` on the active split. Dofek maps `lead` and `top-rope` to the attempt's `lead` and `top_rope` rope methods. Other or missing values leave the rope method unset.
