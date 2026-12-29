# Dofek Zepp

Zepp OS mini program that captures raw accelerometer (and optional gyroscope) samples on the watch, buffers them to a watch-side binary file, and exports the file to the phone over BLE. It also uploads daily totals and timestamped heart-rate, body-surface-temperature, and blood-oxygen history through the phone-side Side Service. Zepp documents Side Service as the phone-side runtime; this app uses `@zeppos/zml` messaging between the watch app and Side Service, and the Side Service uses Fetch API for Dofek server calls ([Side Service intro](https://docs.zepp.com/docs/guides/framework/side-service/intro/), [Fetch API](https://docs.zepp.com/docs/reference/side-service-api/fetch/), [HeartRate history](https://docs.zepp.com/docs/reference/device-app-api/newAPI/sensor/HeartRate/), [BodyTemperature history](https://docs.zepp.com/docs/reference/device-app-api/newAPI/sensor/BodyTemperature/), [BloodOxygen history](https://docs.zepp.com/docs/reference/device-app-api/newAPI/sensor/BloodOxygen/)).

The normal watch app also pulls completed workout start times and durations through Zepp's official [`Workout.getHistory()`](https://docs.zepp.com/docs/reference/device-app-api/newAPI/sensor/Workout/) API. A separately packaged Workout Extension captures the richer live metrics exposed by [`getSportData()`](https://docs.zepp.com/docs/reference/device-app-api/newAPI/app-access/getSportData/) on API_LEVEL 3.6+ devices. See the [capability matrix and physical-watch audit](../../docs/zepp-capture-audit.md) for automation limits, cloud-access prerequisites and hardware acceptance checks.

## Target devices

The app targets Zepp OS devices whose official Latest API_LEVEL is 3.0 or newer. This boundary comes from the APIs the app uses: file transfer, app service startup, and permission querying all start at API_LEVEL 3.0.

| Requirement | Value | Source |
|---|---|---|
| Device family | Zepp OS devices with Latest API_LEVEL >= 3.0 | [Zepp OS device list](https://docs.zepp.com/docs/reference/related-resources/device-list/) |
| Required API_LEVEL | 3.0+ | [TransferFile](https://docs.zepp.com/docs/reference/device-app-api/newAPI/transfer-file/TransferFile/), [app-service start](https://docs.zepp.com/docs/reference/device-app-api/newAPI/app-service/start/), [queryPermission](https://docs.zepp.com/docs/reference/device-app-api/newAPI/app/queryPermission/) |
| Screen targets | Round 480/466/454/416/360, square 432/390/320 widths | [Zepp OS device list](https://docs.zepp.com/docs/reference/related-resources/device-list/) and [app.json target docs](https://docs.zepp.com/docs/watchface/app-json/) |

Configured in `app.json` as screen-width target groups.

## Architecture

```
┌──────────────────── Watch ────────────────────┐
│ Device App page (page/index.ts)               │
│  • user-started foreground motion recorder    │
│  • automatic gyro capability detection        │
│  • dual files permit record/transfer overlap  │
├───────────────────────────────────────────────┤
│ App Service (app-service/health_service.ts)   │
│  • persists low-power health each minute      │
│  • reconciles completed workout history       │
│  • CANNOT access IMU sensors (platform limit) │
├───────────────────────────────────────────────┤
│ Workout Extension (separate package)          │
│  • automatic focused motion segments          │
│  • live system Workout metrics                │
└───────────────────────┬───────────────────────┘
                        │ ZML chunks + TransferFile backups
                        ▼
┌──────────────────── Phone ────────────────────┐
│ Side Service (app-side/index.ts)              │
│  • durably registers received motion files    │
│  • uploads health and bounded motion chunks   │
│  • pairs QR/short code or password login      │
│ Settings App (setting/index.ts)               │
│  • deliberate start/stop, preferences, export │
│  • Dofek URL, QR/short code, login, token     │
└───────────────────────────────────────────────┘
```

The separately packaged Workout Extension runs inside Zepp's system Workout app on API_LEVEL 3.6+ devices. While its widget is focused, it automatically captures accelerometer data, gyroscope data when available, and live values exposed by `getSportData()`—speed, pace, distance, duration, cadence, altitude, ascent, vertical speed, and supported count/downhill fields—plus current heart rate. It intentionally excludes device-estimated calories. Live metric samples are durably batched once per minute and retried after transient phone/network failures. Motion data uses the same collector, binary format, display lease, persisted transfer manifest, phone outbox, and BLE file receiver as the normal app, with separate alternating files so one completed segment can transfer while the next records. Zepp pauses extension callbacks while its page is not focused, so the extension stops its motion segment on pause and starts a new one on resume ([Workout Extension lifecycle](https://docs.zepp.com/docs/guides/workout-extension/quick-start/), [`getSportData()`](https://docs.zepp.com/docs/reference/device-app-api/newAPI/app-access/getSportData/)).

### Background collection

The normal watch app starts a continuously running App Service after the user grants `device:os.bg_service`. The service uses `Time.onPerMinute()`—which Zepp supports even though ordinary `setTimeout`/`setInterval` calls are unavailable—to persist minute-level heart rate, blood oxygen, body temperature, and completed workout history. The foreground app uploads the durable rolling seven-day buffer; stable sample identifiers make repeated catch-up uploads idempotent. On API_LEVEL 4.0+ watches, `reload: true` also asks Zepp to restart the service after system restarts, power-mode changes, app updates, and related system-state changes; API_LEVEL 3.x watches restart collection whenever Dofek is reopened. Accelerometer, gyroscope, and geolocation remain foreground-only because Zepp explicitly blocks high-power sensors in App Service ([App Service capabilities and limitations](https://docs.zepp.com/docs/guides/framework/device/app-service/), [App Service `start`](https://docs.zepp.com/docs/reference/device-app-api/newAPI/app-service/start/)).

### Why TransferFile instead of BLE messaging?

Bulk IMU logs are megabytes, while BLE messaging is oriented toward bounded payloads and manual framing. **TransferFile** (API 3.0+) provides queued file transfer, progress events, and completion/error states for a redundant binary backup. Each completed file slot is committed to a durable watch manifest with a temporary write and rename before transfer, restored on restart, and retained through failed or canceled transfers until the phone confirms that it registered the received path. During a connected session, the shared collector also commits each small versioned chunk as an independent watch-side record before requesting delivery. Each chunk carries the stable server/account binding resolved when Dofek verifies the connection; bearer tokens are never stored with sensor records. The watch removes a chunk only after the phone acknowledges persistence and replays pending records after resume or restart. The phone stores chunk payloads as independent Settings records behind a compact queue index, updates only the bounded upload batch during failures, and retains them until the server acknowledges persistence. Legacy queues without an account binding require the user to assign them to the currently verified account in Zepp Settings. The binary file remains a local backup rather than depending on an undocumented Side Service file-reading API ([TransferFile](https://docs.zepp.com/docs/reference/device-app-api/newAPI/transfer-file/TransferFile/), [`readdirSync`](https://docs.zepp.com/docs/reference/device-app-api/newAPI/fs/readdirSync/), [`renameSync`](https://docs.zepp.com/docs/reference/device-app-api/newAPI/fs/renameSync/), [Side Service Fetch API](https://docs.zepp.com/docs/v2/reference/side-service-api/fetch/)).

### Documented platform limits (called out in code)

1. **App Service cannot use Accelerometer/Gyroscope** — high-power sensors are blocked in background service ([App Service guide](https://docs.zepp.com/docs/guides/framework/device/app-service/)). IMU sampling runs only in the visible Device App page or focused Workout Extension widget; App Service collects only supported low-power health sensors and completed workout history.
2. **App Service has no ordinary JavaScript timers** — `setTimeout` / `setInterval` are unavailable. Background collection uses the supported `Time.onPerMinute()` sensor callback instead ([App Service guide](https://docs.zepp.com/docs/guides/framework/device/app-service/)).
3. **App Service `@zos/fs` writes** are only guaranteed when the screen is off or in AOD; the foreground recorders perform normal chunked flushes while logging.
4. **Sample rate is not specified in Hz by Zepp docs** — only `FREQ_MODE_LOW | NORMAL | HIGH`. The app selects the highest mode ≤ user preference and records the **measured delivered rate** from `onChange` callbacks.
5. **`onChange` delivery** — treated as one sample per callback (per API examples). The header stores measured Hz; verify on hardware.
6. **Background IMU** — when the mini program UI is destroyed or the Workout Extension loses focus, sensor access stops. Continuous off-body/screen-off high-rate IMU is not supported by the platform ([App Service capabilities and limitations](https://docs.zepp.com/docs/guides/framework/device/app-service/)).

`configVersion` is **v3** because `app-service` module registration requires v3 schema, while APIs used are Zepp OS 2.0+ `@zos/*` modules.

## Dofek pairing and login

The normal Zepp app and Dofek Workout Extension each maintain their own Dofek
connection. Pair both packages if you use both; connecting one no longer
disconnects the other. Dofek web and mobile Settings list the two connections
separately and can revoke either one.

Update both Zepp packages to the current release before pairing. Older packages
do not identify whether a request comes from the normal app or Workout
Extension, so Dofek rejects those ambiguous requests instead of risking one
package disconnecting the other.

Each package supports the following ways to connect its phone-side Side Service:

| Flow | Where it starts | Where it finishes | Notes |
|---|---|---|---|
| QR from watch | Watch app | Dedicated Dofek Zepp pairing page | The watch renders a Zepp `QRCODE` widget with the Dofek verification URL. Zepp documents this widget for API_LEVEL 2.0+ ([QRCODE](https://docs.zepp.com/docs/reference/device-app-api/newAPI/ui/widget/QRCODE/)). |
| QR from Zepp iOS app | The installed package's Zepp Settings page | Dedicated Dofek Zepp pairing page | Tap **Create pairing code**. The Settings App displays the server-generated QR image, short code, and a same-phone **Open Dofek to finish pairing** link. |
| Short code | Watch or Zepp Settings | Dofek web or mobile Zepp pairing page | Enter the six-character code on the dedicated pairing screen. The server claim endpoint completes the connection for the polling Side Service. |
| Dofek email/password | Zepp mini program Settings | Zepp Side Service | The Side Service exchanges credentials through Dofek's password-login endpoint. |
| Dofek email/password | Watch app | Zepp Side Service | The watch asks the Side Service to log in after collecting text with Zepp's system keyboard. `SYSTEM_KEYBOARD` starts at API_LEVEL 4.0, so older watches keep the other pairing flows ([SYSTEM_KEYBOARD](https://docs.zepp.com/docs/reference/device-app-api/newAPI/ui/widget/SYSTEM_KEYBOARD/)). |

Pairing challenges expire after ten minutes. After pairing, the Zepp Settings
page displays the server-verified connection state and offers **Check
connection** and **Disconnect**. Both packages use the same Settings layout:
connection and pairing first, package-specific controls next, delivery status
next, and server/device details under **Advanced**. Delivery errors remain visible
while disconnected. Zepp rerenders the page after Settings Storage changes, as described by its
[Settings App lifecycle](https://docs.zepp.com/docs/guides/framework/app-settings/register/).
Dofek Settings also displays whether
**Zepp app** and **Workout extension** are connected and can disconnect either
package independently. On the normal watch app, the connection button changes
to **Disconnect Dofek** as soon as pairing completes, so the normal app can also
be revoked without the phone Settings page. The Side Service notifies the open
Device App through Zepp's documented messaging channel, then the watch reloads
the stored connection state ([overall architecture](https://docs.zepp.com/docs/v2/guides/architecture/arc/)).
The Zepp Side Service uses Zepp's object-form Fetch API to call Dofek and poll
for completion ([Fetch API](https://docs.zepp.com/docs/reference/side-service-api/fetch/)).

### Add the Workout Extension to a workout

Installing Dofek Workout does not automatically add its widget to every
workout. On the watch:

1. Open the system **Workout** app and choose the workout you want to configure.
2. Open that workout's settings.
3. Select **Motion Extensions**.
4. Add **Dofek Workout**.

Zepp documents Workout Extensions as widgets that users add to individual
workouts through Motion Extensions ([Workout Extension introduction](https://docs.zepp.com/docs/guides/workout-extension/intro/),
[quick start](https://docs.zepp.com/docs/guides/workout-extension/quick-start/)).

## Build & install

Requires Node ≥ 26. The Zeus CLI is installed from this package's dev dependencies:

```bash
cd packages/zepp
pnpm install
```

The package scripts invoke the local `@zeppos/zeus-cli` dependency through `tools/zeus.ts`; no global Zeus install is required.

CI seeds Zeus's `~/.zepp/.zeus_devices` cache from [`ci/zeus_devices.json`](./ci/zeus_devices.json) so builds do not depend on the Amazfit/Zepp device CDN ([Zeus CLI](https://docs.zepp.com/docs/guides/tools/cli/)). After upgrading `@zeppos/zeus-cli`, refresh that file (`version` must match the new CLI) by running a successful local `pnpm build` and copying `~/.zepp/.zeus_devices`.

### Simulator

```bash
pnpm dev
```

Choose a simulator profile matching one of the supported target widths. Validate both a round and square target, plus the independent Workout Extension package. Simulator sensor values are synthetic and cannot prove physical sensor availability, delivered Hz, BLE reliability with the phone app suspended, or battery draw; those require a paired watch.

### On-device (Developer / Bridge mode)

1. Enable Developer Mode in the Zepp mobile app.
2. Connect a supported Zepp OS API_LEVEL 3.0+ device via Bridge.
3. Build and install:

```bash
pnpm preview
# or
pnpm build
```

4. Open **Dofek Zepp** on the watch and grant accelerometer + background service permissions when prompted. Motion recording starts while the page remains open and finalizes for transfer when it closes.

## Release (Zepp Store)

After CI succeeds for a push to `main`, [Release / Zepp store](../../.github/workflows/release-zepp.yml)
creates a GitHub Release and submits both packages separately for Zepp review.
Manual runs of the release workflow create the GitHub Release only.

### Builds and credentials

Set the repository variable `ZEPP_WORKOUT_EXTENSION_APP_ID` to the numeric ID
provisioned for the [independent Workout Extension](https://docs.zepp.com/docs/guides/workout-extension/quick-start/).
The workflow builds both packages with the local Zeus wrapper, keeps the workflow
artifacts for 90 days and attaches both `.zab` files to the GitHub Release.

The artifacts are:

- `dofek-zepp-app-zab` — the normal API_LEVEL 3.0+ watch app.
- `dofek-zepp-workout-extension-zab` — the independent API_LEVEL 3.6+ Workout Extension.

CI versions each build as `0.0.<unix-timestamp>` with code `<timestamp>`, so version files do not need manual updates.

Successful CI runs from trusted pushes to `main` also create a Zepp cloud
preview for the Workout Extension. The release includes a public QR image for
installing **Dofek Workout Extension** on an Amazfit T-Rex 3. Enable Developer
Mode in the Zepp app and scan the QR there. When the US2 Zeus session expires,
update the repository secrets `ZEPP_APP_TOKEN` and `ZEPP_USER_ID` to keep
preview generation working. Zepp preview QR codes expire after seven days, so
use the QR from the latest release and refresh it with another successful push
to `main`. Manual workflow runs and other CI events do not create a preview QR
([release workflow](../../.github/workflows/release-zepp.yml),
[pinned preview action](https://github.com/Asherlc/zepp-os-publish/tree/2c47b51e61e07d5871845d5efa4ef4df436fb778)).

Before enabling automatic submissions, authorize
`Asherlc/dofek/.github/workflows/release-zepp.yml@refs/heads/main` in the
[production Infisical OIDC policy](../../.github/workflows/README.md#workflow-identities).
Each publish job validates its artifact and loads only `ZEPP_DEVELOPER_EMAIL`
and `ZEPP_DEVELOPER_PASSWORD` from `prod`.

### Check a submission

[Zepp OS Publish v1.0.0](https://github.com/Asherlc/zepp-os-publish/tree/975542e27f7a0be23355179fb603cb662ffa66be)
uses Zepp's unofficial API. Check each job summary separately. A submitted
update is pending review. The action skips a listing with a pending review,
an unchanged or older version, or no remaining quota. The next successful
`main` push checks eligibility again with its own build.

If a submission fails, check both listings in the [Zepp console](https://console.zepp.com/)
before retrying. For a [manual submission](https://docs.zepp.com/docs/distribute/),
download the affected package from the intended GitHub Release and upload it
to its corresponding listing.

### Store review checklist

Before merging changes that affect either listing:

1. Open its Settings page in the Zepp mobile app and verify that the complete
   page renders, including input labels and the pairing QR image. Settings Apps
   render only the components documented by Zepp's
   [Settings App UI API](https://docs.zepp.com/docs/reference/app-settings-api/ui/).
   Call injected components such as `Image` directly. The
   [Settings renderer](https://zepp-os.zepp.com/app-settings/v1.0.1/app-settings.global.1767162754628.prod.js)
   supplies them as local bindings and shadows unsupported globals, including
   `Reflect` and `globalThis`; looking up components through those globals
   throws during rendering.
2. Upload three or more device-appropriate images from `store-screenshots/`,
   as Zepp recommends. Each preview must be a 360×360 PNG. Keep the canvas
   outside the round or rounded-rectangular device display transparent, and
   maximize the display within the canvas as required by Zepp's
   [App Introduction Screenshots specification](https://docs.zepp.com/docs/distribute/#app-introduction-screenshots).
3. Use a separate 240×240 store icon in the Console. Do not upload the 248×248
   system icon from `assets/`; Zepp specifies different dimensions for
   [system and store icons](https://docs.zepp.com/docs/guides/faq/icon-faq/#q3-what-sizes-do-icon-applications-need-to-output).
4. Verify both packages build successfully. After merging, check the submission
   status of each package in the release workflow.

## Output file location

After export, the Side Service stores the received file path in Settings Storage key `last_export_path`. On the phone this is under the mini program's Side Service data sandbox, typically:

```text
data://export/imu_<ISO-timestamp>.bin
```

The Settings UI shows the resolved path once transfer completes. Exact host filesystem mapping depends on Zepp App version/OS; use the displayed path from Settings or pull via Zepp developer tooling.

Watch-side recording slots and durable transfer manifests are separate for each package; see [storage paths](src/storage-keys.ts):

```text
data://imu/normal_a.bin
data://imu/normal_b.bin
data://imu/workout_a.bin
data://imu/workout_b.bin
```

## Binary format

| Section | Size | Contents |
|---|---|---|
| Header | 32 bytes | magic `IUM1` (LE bytes of `0x314D5549`), version (uint8), flags (uint8), reserved (uint16), session start unix ms (uint64), sample count (uint32), accel freq mode (uint8), gyro freq mode (uint8), measured Hz×100 (uint16), padding |
| Chunk | 4 + N×record | `uint16 count`, reserved `uint16`, records |
| Record (version 2) | 20 bytes | `uint32 t_ms`, `uint32 sensor` (0 = accelerometer, 1 = gyroscope), `float32 x`, `float32 y`, `float32 z` |

Each accelerometer or gyroscope callback produces its own timestamped vector. Units are accelerometer cm/s² and gyroscope deg/s ([Accelerometer](https://docs.zepp.com/docs/reference/device-app-api/newAPI/sensor/Accelerometer/), [Gyroscope](https://docs.zepp.com/docs/reference/device-app-api/newAPI/sensor/Gyroscope/)). The [decoder](../../src/providers/zos-app/decode.ts) also reads historical version 1 files, whose 16-byte acceleration records optionally append 12 bytes of cached gyroscope data; those files cannot recover independent gyroscope timing.

`t_ms` is the callback's `Date.now()` offset from the file header start; rotation rebases offsets to the new file start. This wall clock is not a hardware sensor timestamp or a guaranteed monotonic clock. See [session controller](src/imu-session-controller.ts) and [collector](src/imu-collector.ts).

## Decode to CSV

```bash
pnpm tsx tools/decode-imu.ts /path/to/recording.bin -o imu.csv
```

The script writes one row per vector with relative time, absolute time, sensor identity and raw axes; see [decoder CLI](tools/decode-imu.ts).

## Project layout

```text
zepp/
  app.json              # Zepp OS API_LEVEL 3.0+ targets + modules
  app.ts                # app entry
  page/index.ts         # watch UI + sensor collector
  app-service/health_service.ts
  workout-extension/    # independently packaged live Workout app extension
  app-side/index.ts     # phone BLE receiver
  setting/index.ts      # phone controls
  src/                  # library modules (codec, collector, file flush, tests)
  tools/decode-imu.ts
```

## Operational notes

- The normal app's advanced recorder stays idle until the user starts a session from the watch or phone Settings. Settings sends the command through the Side Service, so the Dofek watch app must be open ([Overall Architecture](https://docs.zepp.com/docs/guides/architecture/arc/)). The Workout Extension starts and stops its own focused motion segments automatically with its widget lifecycle.
- Stop finalizes and transfers the active session before another session can start. Manual export retries a finalized session when needed.
- BLE throughput varies with connection quality; large sessions may take minutes to transfer.
- If the gyroscope is absent (`checkSensor(Gyroscope) === false`), records contain accelerometer fields only; there is no user-facing gyro toggle.
