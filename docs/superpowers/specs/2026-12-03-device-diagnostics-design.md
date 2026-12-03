# Device Diagnostics

## Purpose

Help a person see when Dofek has heart-rate and motion (IMU) data from each source during a local calendar day. A person troubleshooting a device can compare gaps across sources and see whether recorded samples appeared in Dofek later.

## Screen

- Open Device Diagnostics from Settings → Data Sources on web and iOS. Show today by default and allow selecting earlier dates. Use one clock axis for all tracks and account for local days with 23 or 25 hours.
- Group tracks by provider and known device, with separate Heart rate and Motion rows. Use provider attribution when device identity is unavailable. Keep distinct sources visible when they overlap. Show a track when the source supplied that signal on or before the selected day, within the user's accessible history. This includes known sources with a fully silent day and sources that have since disconnected. Dates before a source first supplied a signal omit that track.
- Mark a minute as **Samples recorded** if it contains at least one qualifying sample. Mark an elapsed minute with no samples in the available evidence as **No samples in Dofek**. Give **Coverage unavailable** its own appearance when Dofek lacks evidence for the source or period. Leave future time unclassified. One sample establishes presence in a minute. Time between samples is unknown.
- Selecting an interval shows its local recording time, source, signal, and when samples appeared in Dofek, if the stored data supports that timestamp. Name the boundary accurately. Existing ClickHouse `ingested_at` is the time the sink processed a row and can change on replay. Label it **Processed by Dofek**. Keep details accessible by keyboard, screen reader, and touch.

## Data approach

Use a shared, signed-in, single-day query over the current versions of the user's recorded sensor data. Heart-rate coverage requires a valid timestamped heart-rate sample. Motion coverage requires recorded accelerometer or gyroscope data. The existing ClickHouse sensor stream serves named accelerometer and gyroscope channels and the `accel` channel. Treat provider summaries and derived metrics as separate evidence. Preserve provider and device attribution throughout. The server returns the day bounds, intervals and availability for both clients. [Current heart-rate reader](../../../packages/server/src/repositories/heart-rate-repository.ts) · [Existing motion writer](../../../packages/server/src/repositories/inertial-measurement-unit-sync-repository.ts) · [Zepp motion writer](../../../packages/server/src/routes/ingest-zos-imu.ts)

The shared motion uploader receives a device type from iPhone, Apple Watch, and WHOOP but currently assigns the same `apple_motion` storage provider. Capture the supplied type as diagnostic provenance for new uploads. Keep the storage identity used for deduplication and deletion. Show WHOOP motion and Bluetooth heart rate under the same device when the account and verified WHOOP device identifier match. Use an unknown device label when older data lacks that evidence. [WHOOP upload envelope](../../../packages/mobile/modules/whoop-ble/ios/WhoopBleSampleStore.swift) · [Shared motion writer](../../../packages/server/src/repositories/inertial-measurement-unit-sync-repository.ts)

The six-axis `imu` channel goes to the archive. The recommended approach records compact coverage evidence for new events on that channel in the existing ingestion flow and uses it alongside the queryable sensor channels. Keep raw six-axis vectors in the archive. Validate throughput, retry behavior, corrections and erasure before choosing how to persist the coverage evidence. The projection must observe the existing write fences, deletion scopes and provider generations, including on replay. Record the availability boundary. For affected devices, a queryable accelerometer sample proves the minute has motion data. A blank minute remains unknown if that device's six-axis archive could contain samples for it. Older samples arriving through the new flow can establish recorded coverage at their original timestamp. [Metric stream retirement](../../metric-stream-postgres-retirement.md#p2--delete-imu-debug-pages-resolved-delete-not-repoint) · [ClickHouse sink](../../../src/metric-stream/clickhouse-sink.ts) · [Account erasure runbook](../../account-erasure-runbook.md)

Two alternatives were considered. An initial ClickHouse-only screen would require less ingestion work and would leave six-axis gaps permanently unknown. A bounded historical archive replay could cover older six-axis samples, but it requires reading mixed-user objects and honoring correction and deletion events. The recommendation covers six-axis from the new evidence flow and leaves historical replay for a separately approved scope. No archive scan runs during a page request.

## Acceptance checks

- A day with overlapping sources shows corresponding tracks side by side and shows each source's gaps independently. A completely empty day differs from a day with unavailable evidence.
- A delayed batch appears at its original recording time, with later processing time in details. Validate midnight boundaries, daylight saving time transitions, and future time.
- An archive-only minute prior to the coverage boundary shows unavailable unless positive evidence was indexed. Retries preserve presence, and replacements, deletions and account erasure remove the corresponding coverage. Test tenant isolation and version handling with the real data engine.
- Both clients use the same server contract and show equivalent loading, error, empty and populated states. Validate the timeline in Storybook and exercise keyboard and touch inspection. Run the repository's required application checks.
