# Device motion replay

Move Sensor rotation to the end of the activity details on web and iOS. Use the same activity motion interface for every device and keep device name and device type as separate values. The name identifies the recording device in the picker and status panel. The type identifies the hardware family and selects the artwork when a matching model exists.

Show a processing card for the selected device while an accepted raw motion upload for that device and activity is still working its way into replay. Keep other devices selectable. Refresh the status while it is processing and switch to playback when the data is available. Existing recordings with usable orientation or tilt can play when there is no known raw upload in progress. Present the existing unavailable and error states when appropriate.

Use recorded device identities and the existing WHOOP Bluetooth peripheral correlation to associate the same strap across its orientation and raw motion sources. Keep unknown or unrelated identities distinct. Use the high-rate samples for playback when they are ready. Use a modeled WHOOP strap with a neutral sensor pod, band and clasp for identified straps. Use a neutral sensor model for other hardware. Preserve the timeline, angle readouts and orientation method labels.

## Approaches

A read-model watermark can show delays after ClickHouse has ingested samples. The production example also had a broker backlog. The approved approach tracks accepted raw motion to the activity replay projection, with evidence scoped by device and activity. The UI displays the server's state and selects artwork from device metadata. Keep batches and samples in their existing ingestion pipeline. Store only the processing evidence needed to establish readiness and reuse the existing account, retention and deletion rules.

Acceptance includes a broker-accepted upload waiting for ClickHouse, a staged upload waiting for the replay projection, a ready recording, an orientation-only recording, a second ready device alongside a pending one, and two equally named devices that remain distinct. Validate the layout and previews on both clients.
