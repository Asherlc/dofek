# WHOOP BLE Protocol

<!-- cspell:words todatetime toint tobool -->

Reverse-engineered BLE protocol for WHOOP fitness straps (Gen 4 Harvard, Maverick/Goose, Puffin generations). Findings from APK decompilation (v5.439.0), PacketLogger captures, and live device probing (March 2026).

## GATT Services

| Hardware Gen | Service UUID |
|---|---|
| Gen 4 (Harvard) | `61080001-8d6d-82b8-614a-1c8cb0f8dcc6` |
| Maverick/Goose | `fd4b0001-cce1-4033-93ce-002d5875f58a` |
| Puffin | `11500001-6215-11ee-8c99-0242ac120002` |

## Characteristics

All generations use the same suffix pattern — replace the `0001` in the service UUID:

| Suffix | Name | Direction | Properties |
|---|---|---|---|
| `0002` | CMD_TO_STRAP | Phone → Strap | Write, WriteNoResponse |
| `0003` | CMD_FROM_STRAP | Strap → Phone | Notify |
| `0004` | EVENTS_FROM_STRAP | Strap → Phone | Notify |
| `0005` | DATA_FROM_STRAP | Strap → Phone | Notify |
| `0007` | MEMFAULT | Strap → Phone | Notify |

## Battery status

Battery percentage and charging are local connection facts, not health samples.
The native module discovers the optional standard Battery Service (`180F`),
reads Battery Level (`2A19`), and subscribes when the characteristic supports
notifications. Accept exactly one byte in the range 0–100. The Bluetooth SIG
defines the [Battery Level characteristic's behavior](https://www.bluetooth.com/wp-content/uploads/Files/Specification/HTML/BAS_v1.1/out/en/index-en.html).
A [WHOOP MG service capture](https://github.com/megablocks/openwhoop/blob/main/whoop-mg-protocol-analysis.md#1-gatt-service-map)
observed this characteristic with read/notify properties; its absence on another
device does not prevent sensor capture.

Only use the standard level after this connection's WHOOP service has identified
the family. Harvard/WHOOP 4 is excluded: the pinned upstream
[battery-source evidence](https://github.com/ryanbr/noop/blob/2a1de7609843b095505274ad6fc811757210be80/android/app/src/main/java/com/noop/ble/BatterySource.kt#L17-L30)
records its standard characteristic reporting 81% while the vendor report showed
39.2%. The current acquisition does not add the Harvard-specific command or
frame decoder, so unsupported Harvard battery readings remain unavailable.

The standard level does not establish charging. Subscribe separately to the
WHOOP event characteristic (suffix `0004`) and decode supported, CRC-validated
`EVENT` (`0x30`) frames. In the eight-byte Maverick/Puffin envelope:

| Field | Offset within inner payload | Meaning |
|---|---|---|
| Event number | 2 | 3 = battery level; 7/8 = charging on/off |
| Event body length | 10–11 | Little-endian length of the body beginning at byte 12 |
| Battery level in event 3 | 13–14 | Little-endian decipercent; divide by 10, valid 0–1000 |
| Charging in event 3 | 22 | Bit 0; set means charging |

These offsets refer to the packet payload, excluding the eight-byte frame
header. The existing native frame object retains the four-byte CRC32 trailer,
so length checks must exclude that trailer before accessing event fields.
The pinned upstream [WHOOP 5 event evidence](https://github.com/ryanbr/noop/blob/2a1de7609843b095505274ad6fc811757210be80/Packages/WhoopProtocol/Tests/WhoopProtocolTests/Whoop5EventTests.swift)
includes a real packet reporting 49.9%, not charging; its
[protocol reference](https://github.com/ryanbr/noop/blob/2a1de7609843b095505274ad6fc811757210be80/docs/PROTOCOL.md)
documents the charging bit and on/off event numbers. Regression mutations that
set the bit or change an event number are synthetic test inputs, not additional
hardware captures. This addition does not add Harvard frame transport support.

Standard level updates preserve an observed charging state, and charging-only
events preserve an observed percentage. Charging remains unknown until reported.
Malformed packets cannot introduce new values. The connection manager clears
both facts and event fragments on disconnect or peripheral replacement, and
optional battery channels do not participate in required sensor readiness.
The iPhone includes available `batteryPercentage`, `isCharging`,
`fullHistoryRecordingEnabled`, and `fullHistoryRecordingStatus` values in
[`capture_snapshot`](../packages/mobile/lib/whoop-ble-diagnostics.ts) logs.
Missing values stay absent. The recording preference and the strap’s response
are separate, so enabling the setting alone does not establish that recording
started.

During an active sync session,
[`device_status_changed`](../packages/mobile/lib/background-whoop-ble-sync.ts)
logs the first known reading and changes to those four fields, along with the
current connection state. Buffer updates alone do not trigger a log. When all
four readings become unknown, the listener silently resets, so the next known
reading is logged anew. The app exports these events through existing telemetry
without additional Bluetooth polling or settings changes. Readings reflect what
the phone observed and cannot reconstruct battery levels while the strap was out
of range.

## Frame Format

### Maverick/Puffin (8-byte header, confirmed)

```
[SOF: 0xAA] [version: 0x01] [payloadLen: u16 LE] [role1: u8] [role2: u8] [headerCRC16: u16 LE]
[command/data payload: payloadLen - 4 bytes]
[payloadCRC32: u32 LE]
```

- **Header CRC16**: CRC16-MODBUS (polynomial 0xA001, init 0xFFFF) of the first 6 header bytes, stored as u16 LE at bytes 6-7
- **Payload CRC32**: Standard IEEE 802.3 CRC32 (`java.util.zip.CRC32`) of the command/data bytes only (NOT including the CRC32 itself), stored as u32 LE at the end of the payload
- `payloadLen` **includes** the 4-byte CRC32 trailer
- `role1` = 0x00, `role2` = 0x01 for command frames (from `AbstractC15395a` in APK)
- Source: `dm0/C15399e.java` (MaverickPacketFrame) in decompiled APK

**Verified**: built frames match PacketLogger capture byte-for-byte. Example:
```
Header:  aa 01 0c 00 00 01 e7 41   (CRC16 of aa010c000001 = 0x41E7)
Payload: 23 f1 6a 01 01 00 00 00   (TOGGLE_IMU_MODE, seq=0xF1)
CRC32:   58 e9 61 fc               (CRC32 of payload = 0xFC61E958)
```

### Gen 4 Harvard (5-byte header)

```
[SOF: 0xAA] [version: u8] [payloadLen: u16 LE] [headerCRC8: u8]
[payload: payloadLen bytes]
```

- CRC8 table in `C28184c.f111541c` in decompiled APK
- Source: `dm0/C15397c.java` (Gen4PacketFrame)

## Packet Types

From `cm0/AbstractC6476c.java` in decompiled APK:

| Byte | Decimal | Name | Description |
|---|---|---|---|
| 0x23 | 35 | COMMAND | Command sent to strap (Gen4/Maverick) |
| 0x24 | 36 | COMMAND_RESPONSE | Strap's response to a command |
| 0x25 | 37 | PUFFIN_COMMAND | Command sent to Puffin straps |
| 0x26 | 38 | PUFFIN_COMMAND_RESPONSE | Puffin command response |
| 0x28 | 40 | REALTIME_DATA | Real-time HR + orientation quaternion (~1Hz) |
| 0x2B | 43 | REALTIME_RAW_DATA | Raw IMU data (Maverick R21 format) |
| 0x2F | 47 | HISTORICAL_DATA | Historical data replay during sync |
| 0x30 | 48 | EVENT | Event notifications |
| 0x31 | 49 | METADATA | Metadata packets |
| 0x32 | 50 | CONSOLE_LOGS | Firmware debug console output (ASCII) |
| 0x33 | 51 | REALTIME_IMU | Real-time IMU stream |
| 0x34 | 52 | HISTORICAL_IMU | Historical IMU replay |
| 0x35 | 53 | RELATIVE_PUFFIN_EVENTS | Puffin-specific events |
| 0x36 | 54 | PUFFIN_EVENTS_FROM_STRAP | Puffin events |
| 0x37 | 55 | RELATIVE_BATTERY_PACK_CONSOLE_LOGS | Battery pack logs |
| 0x38 | 56 | PUFFIN_METADATA | Puffin-specific metadata |

## Command Bytes

From `cm0/EnumC6478e.java` in decompiled APK:

| Byte | Decimal | Name |
|---|---|---|
| 0x01 | 1 | LINK_VALID |
| 0x02 | 2 | GET_MAX_PROTOCOL_VERSION |
| 0x03 | 3 | TOGGLE_REALTIME_HR |
| 0x07 | 7 | REPORT_VERSION_INFO |
| 0x0A | 10 | SET_CLOCK |
| 0x0B | 11 | GET_CLOCK |
| 0x0E | 14 | TOGGLE_GENERIC_HR_PROFILE |
| 0x13 | 19 | RUN_HAPTIC_PATTERN_MAVERICK |
| 0x14 | 20 | ABORT_HISTORICAL_TRANSMITS |
| 0x16 | 22 | SEND_HISTORICAL_DATA |
| 0x17 | 23 | HISTORICAL_DATA_RESULT |
| 0x1A | 26 | GET_BATTERY_LEVEL |
| 0x22 | 34 | GET_DATA_RANGE |
| 0x23 | 35 | GET_HELLO_HARVARD (Gen4 only) |
| 0x33 | 51 | SET_DP_TYPE |
| 0x3F | 63 | SEND_R10_R11_REALTIME |
| 0x4F | 79 | RUN_HAPTICS_PATTERN |
| 0x51 | 81 | START_RAW_DATA |
| 0x52 | 82 | STOP_RAW_DATA |
| 0x53 | 83 | VERIFY_FIRMWARE_IMAGE |
| 0x54 | 84 | GET_BODY_LOCATION_AND_STATUS |
| 0x60 | 96 | ENTER_HIGH_FREQ_SYNC |
| 0x61 | 97 | EXIT_HIGH_FREQ_SYNC |
| 0x62 | 98 | GET_EXTENDED_BATTERY_INFO |
| 0x69 | 105 | TOGGLE_IMU_MODE_HISTORICAL |
| 0x6A | 106 | TOGGLE_IMU_MODE |
| 0x6C | 108 | TOGGLE_OPTICAL_MODE |
| 0x73 | 115 | START_DEVICE_CONFIG_KEY_EXCHANGE |
| 0x74 | 116 | SEND_NEXT_DEVICE_CONFIG |
| 0x75 | 117 | START_FF_KEY_EXCHANGE |
| 0x76 | 118 | SEND_NEXT_FF |
| 0x78 | 120 | SET_FF_VALUE |
| 0x80 | 128 | GET_FF_VALUE |
| 0x7A | 122 | STOP_HAPTICS |
| 0x7B | 123 | SELECT_WRIST |
| 0x91 | 145 | GET_HELLO (Maverick/Puffin) |

## Haptic alarms

The Swift client supports format-1 alarm controls on WHOOP 5.0 and MG over the
`fd4b0001` service. A scheduled wake is an absolute timestamp in the strap's
clock domain. The strap checks the time and can fire autonomously. Use a
clock-synchronized strap and confirm the stored wake time through readback.
[WHOOP alarm reference](https://github.com/ryanbr/noop/blob/2a1de7609843b095505274ad6fc811757210be80/docs/PROTOCOL_ALARMS.md) · [Official-app HCI capture findings](https://github.com/OpenStrap/edge/pull/194)

| Command | Swift client request |
| --- | --- |
| `SET_ALARM_TIME` (66) | Revision 4, slot 1, little-endian epoch seconds, fractional ticks, and a haptic pattern. The client uses zero fractional ticks. |
| `GET_ALARM_TIME` (67) | Revision 4, slot 1. A successful, recognized reply contains the alarm record. The firmware can return a zero time for an empty record or a storage read fallback. |
| `DISABLE_ALARM` (69) | Revision 2, slot 1. Clears the scheduled alarm in that slot. |
| `STOP_HAPTICS` (122) | Revision 1. Await the final command response to stop an active vibration. |

The client matches responses to the command and originating sequence. Every
command has a fixed five-second deadline measured from the write. A result-2
reply is nonterminal and leaves that deadline in effect. A timeout means the
strap's state is unknown. The strap may finish after the client reports a
timeout. Setting an alarm requires a matching nonzero readback. A zero-time read
returns an explicit unknown alarm state. Clearing requires a correlated
successful revision-2 acknowledgement, and a wake time still reported
afterward raises a verification error. The zero-time reply cannot
independently confirm erasure. Clients can read back the reported schedule to
see which wake time the strap currently holds. These checks cannot measure
when the haptic motor physically runs.
[Format-1 response contract](https://github.com/ryanbr/noop/blob/2a1de7609843b095505274ad6fc811757210be80/docs/PROTOCOL_TRANSPORT.md#responses-and-correlation) · [Alarm command reference](https://github.com/ryanbr/noop/blob/2a1de7609843b095505274ad6fc811757210be80/docs/PROTOCOL_ALARMS.md)

On the supported service, the `0004` event stream reports double taps (14),
alarm scheduling (56), alarm firing (57), alarm cleared (59), haptic start
(60), and haptic termination (100). The Swift client's
`alarmEventsAvailable` reports the current subscription status. One
WHOOP MG capture reports a double tap and haptic termination in the same
second while an alarm was active. The tap alone also occurs outside alarms.
[Event layout](https://github.com/ryanbr/noop/blob/2a1de7609843b095505274ad6fc811757210be80/docs/PROTOCOL_IMPLEMENTATION.md#4-eventnumber-event-type-48) · [WHOOP MG capture](https://github.com/ryanbr/noop/pull/864#issuecomment-5406370698)

### Skipping a wake-up in the official app

Static inspection of the WHOOP Android 5.479.1 app found a temporary override
in the early-wake flow. The app sends `disable_until` as today's scheduled
local wake time converted to UTC, with `triggered_at` null, to
`PUT /smart-alarm-service/v1/smartalarm/override`. After a successful response
it refreshes its alarm info and sends `DISABLE_ALARM` to the strap. For the
revision-2 transport, the official app uses the all-slots sentinel `0xff`.
The Swift client exposes the strap operation for its own slot. The calling
application owns the schedule override and programming later occurrences.
[WHOOP early-wake action](https://support.whoop.com/s/article/The-Haptic-Alarm-Dashboard?language=en_US) · [Inspected Android build](https://www.apkmirror.com/apk/whoop/whoop/whoop-5-479-1-release/whoop-5-479-1-2-android-apk-download/)

## Command Payload Format

```
[packetType: 0x23 or 0x25] [seqNum: u8] [commandByte: u8] [params...]
```

- `0x23` for COMMAND (Gen4/Maverick)
- `0x25` for PUFFIN_COMMAND
- `seqNum` increments per command sent
- `params` vary by command — e.g., TOGGLE_IMU_MODE uses `[revision=0x01, enable=0x01, 0x00, 0x00, 0x00]`

The captured session contains two acknowledged `TOGGLE_IMU_MODE` requests
with `enable=0x01` and a later acknowledged request with `enable=0x00`.
The iOS motion watchdog retries the same enable request used at stream startup.
[Enable requests](../packages/mobile/modules/whoop-ble/Tests/fixtures/imu-activation-capture.tsv#L7-L15) ·
[Disable request](../packages/mobile/modules/whoop-ble/Tests/fixtures/imu-activation-capture.tsv#L344-L346)

The command payload (including params) is followed by a CRC32 trailer to form the full frame payload.

## R21 Raw Data Format

WHOOP 5/MG capture confirms this layout for live `0x2B` and historical `0x2F`
records. Each captured frame is 1,244 bytes including the eight-byte header
and four-byte payload checksum, with 100 accelerometer and 100 gyroscope samples.

| Payload Offset | Size | Field |
|---|---|---|
| 0 | 1 | Packet type (`0x2B` live, `0x2F` historical) |
| 1 | 1 | Record type (21 = 0x15) |
| 2 | 1 | Marker `0x80` on the captured frames |
| 16 | 2 | countA — accelerometer sample count (u16 LE, typically 100) |
| 20 | 200 | ax samples (100 × i16 LE) |
| 220 | 200 | ay samples (100 × i16 LE) |
| 420 | 200 | az samples (100 × i16 LE) |
| 622 | 2 | countB — gyroscope sample count (u16 LE) |
| 632 | 200 | gx samples (100 × i16 LE) |
| 832 | 200 | gy samples (100 × i16 LE) |
| 1032 | 200 | gz samples (100 × i16 LE) |

- Sensor range: ±8g (1g ≈ 4096 LSB)
- Sample rate: ~50-100 Hz (100 samples per frame, frames at ~1Hz)
- Accelerometer and gyroscope arrays are stored separately (not interleaved)

[Captured historical R21 replay](production-incident-baseline.md#2026-12-09-utc--whoop-reconnect-replay-omitted-historical-imu)

## Standard Sync Sequence

The WHOOP app performs this sequence on connection:

1. `GET_HELLO (0x91)` — handshake (or `GET_HELLO_HARVARD (0x23)` for Gen4)
2. `START_FF_KEY_EXCHANGE (0x75)` — begin feature flag exchange
3. `GET_FF_VALUE (0x76)` × N — read feature flags (`enable_r22_packets`, `enable_r22_v2_packets`, etc.)
4. `START_DEVICE_CONFIG_KEY_EXCHANGE (0x73)` — begin device config exchange
5. `SEND_NEXT_DEVICE_CONFIG (0x74)` × N — push config values
6. `GET_DATA_RANGE (0x22)` — ask strap what data it has stored
7. `SEND_HISTORICAL_DATA (0x16)` — request historical data replay
8. Strap streams `HISTORICAL_DATA (0x2F)` + `REALTIME_RAW_DATA (0x2B)` + `CONSOLE_LOGS (0x32)` packets
9. App sends `HISTORICAL_DATA_RESULT (0x17)` ACKs for each chunk
10. Concurrent: strap streams `REALTIME_DATA (0x28)` with HR + orientation quaternion at ~1 Hz

### WHOOP iOS history request timing

Static inspection of `com.whoop.iphone` 5.81.0 (build 797255, Mach-O UUID
`0C16DFB3-623E-3F12-AA0C-97D14DE9C12D`) found several ways to start a pull.
The initialized Bluetooth path calls the history manager at `0x1000dd61c`.
On the foreground timer path, the app schedules an `NSTimer` for 300 seconds
at `0x100385cb0`. Its `startSyncWhileActive` callback reaches the same pull
entry, and the app cancels the timer when it enters the background. The fetch
path at `0x100476768` skips a fetch within 900 seconds of history completion. A
separate last-sync validation at `0x10037fac4` uses a 1,200-second threshold.
The manager can decline a new request when disconnected or when a pull is
already running.

The iOS ATT capture shows `GET_DATA_RANGE (0x22)` followed by
`SEND_HISTORICAL_DATA (0x16)` and `HISTORY_START`. The IPA decodes a raw oldest
page and timestamp in the range response. Its command table names
`ToggleHistoricalIMUData`. Its legacy raw recording selector uses the separate
`TurnOffOnRawDataCollectionRecording` command case. The captured pulls contain
zero `0x69` writes. On the independently inspected
WHOOP 5/MG firmware, `0x69` controls session saving and `0x6A` controls live
delivery. Raw IMU must be retained on the strap during the outage to be replayed
after reconnect.
[Retained iOS ATT capture](../packages/mobile/modules/whoop-ble/Tests/fixtures/imu-activation-capture.tsv#L344-L355)
[WHOOP 5/MG collection controls](https://github.com/ryanbr/noop/blob/2a1de7609843b095505274ad6fc811757210be80/docs/PROTOCOL_CONFIGURATION.md#collection-storage-and-live-transport)

### Full-resolution motion history recording

The iOS device settings offer **Record full-resolution motion history** for
WHOOP 5.0 and MG straps on the `fd4b0001` service. The experimental setting is
off by default and stored locally per strap and account. Enabling it sends
format-1 command `0x69` with body `01 01 00 00 00` on the current connection
and after reconnect. Disabling it sends body `01 00 00 00 00`, or queues that
write for the next connection. The app waits for a successful strap response
with the matching command and sequence before showing confirmation.
Signing out or clearing app data removes the saved preference. If the strap
was enabled, the firmware state after that cleanup is unknown.

The recording switch controls session saving on the strap. The separate
managed-history switch controls whether Dofek requests and acknowledges a
transfer. The raw replay capture establishes that MG firmware `50.44.1.0`
can return R21 motion records. Recording through a physical Bluetooth outage
with the switch enabled still needs verification.
[WHOOP MG enable, replay, and disable capture](production-incident-baseline.md#2026-12-09-utc--whoop-reconnect-replay-omitted-historical-imu)

### Historical offload checkpoint

The March 29, 2026 WHOOP iOS PacketLogger capture shows the app reading the
strap's `GET_DATA_RANGE (0x22)` and starting an offload with
`SEND_HISTORICAL_DATA (0x16)`. Both requests carry a single `00` command-data
byte. The strap brackets historical records with `METADATA (0x31)` subtypes
`HISTORY_START (0x01)` and `HISTORY_END (0x02)`. With the captured eight-byte
header, `HISTORY_END` carries an eight-byte token at frame offsets 21–28
(payload offsets 13–20). The app echoes `01` followed by that exact token in
`HISTORICAL_DATA_RESULT (0x17)` using an ATT Write Request. The strap returns
a command response and advances to the next chunk. See the [retained ATT
fixture](../packages/mobile/modules/whoop-ble/Tests/fixtures/imu-activation-capture.tsv#L347-L620)
and the [independent WHOOP 5.0 offload experiments](https://github.com/ryanbr/noop/blob/2a1de7609843b095505274ad6fc811757210be80/docs/BLE_REVERSE_ENGINEERING.md#whoop-50-historical-offload).

The later MG capture includes mixed R18, R21, and R26 chunks. R18 and R21 can
share a record index. R26 can follow either with an earlier index. Dofek
checks ordering within each layout and counts every retained frame against
the chunk total before acknowledging it. R26 remains an opaque sensor record
with its source clock used for erasure.
[Mixed WHOOP MG replay capture](production-incident-baseline.md#2026-12-09-utc--whoop-reconnect-replay-omitted-historical-imu)

Reassembling captured ATT values by characteristic and checking the WHOOP
payload CRC32 yielded five acknowledged chunks containing 71 `0x2F` R18
records. The first little-endian word of the token advanced from `116403`
through `116405`, `116406`, `116407`, and `116408`. The strap then emitted
`HISTORY_COMPLETE (0x03)`. The next `GET_DATA_RANGE` response reported
`116408` in all three range fields where the earlier response carried
`116402`, `116407`, and `116402`. The app sent `0x16` with `00` again. The strap
returned a `HISTORY_END` token of eight `FF` bytes with zero historical
records, and the app sent `ABORT_HISTORICAL_TRANSMITS (0x14)`.
[Packet decoder reference](https://www.wireshark.org/docs/man-pages/tshark.html).

The range change and identical requests support a strap-owned checkpoint.
The capture spans one uninterrupted WHOOP link. The expected behavior on
reconnect is a fresh offload request that starts at the strap's unacknowledged
history. To verify that, capture a disconnect before a chunk acknowledgment
and another after the strap confirms one. Compare the first returned chunk
with the last acknowledged token, and use source timestamps to establish
whether records cover the time the link was down. This capture establishes
stored R18 replay. Availability of samples from the separate high-rate IMU
stream during a disconnect remains unverified.

Dofek saves replayed samples from WHOOP sync by default. The optional
**Dofek-managed history** setting appears in the iPhone's Bluetooth device
details for a supported strap. Enable it when Dofek is the strap's sole sync
client. You can revoke WHOOP's Bluetooth permission on this iPhone in
**Settings → Privacy & Security → Bluetooth**. Enabling takes effect when
capture starts on the next connection. Disabling stops future Dofek history
requests and acknowledgments on the current connection. The setting is bound
to the strap and local upload account. Sign-out and account erasure clear it.
[Apple Bluetooth permissions](https://support.apple.com/en-us/102267).

The [reconnect handler](../packages/mobile/modules/whoop-ble/ios/WhoopBleModule+ConnectionManagerDelegate.swift)
restores live stream activation and starts the optional offload after
notification readiness. The offload accepts the captured format-1 response
and R18 history layout. The chunk count at `HISTORY_END` payload bytes 9–12
matched the number of history records, event frames and console frames in all
five captured chunks. Dofek checks that count and waits for the notification's
SQLite commit before sending a trim acknowledgment. Ambiguous, missing or
unsupported historical records leave the chunk unacknowledged. The active
mode has fixture and simulator coverage. Physical reconnect behavior and
coverage of an actual outage still require a hardware trace.

### Reconnect history telemetry

When a previously streaming link reaches notification readiness, the native
module observes a two-minute window. It records one metadata-only
`history_reconnect_summary` event in the existing bounded connection journal,
even when no history arrives. The window closes on the BLE queue at its original
deadline or earlier on disconnect, peripheral replacement, or capture failure;
account suspension and erasure discard an in-flight window without emitting a
summary. Late notifications close an expired window before processing begins.
Notifications that start within the window include their durable append result.
Disabling uploads and changing the account or server remove retained reconnect
summaries. A whole-account purge clears the full connection journal.

Outside a reconnect window, a validated history marker, a captured R18 frame,
or a correctly framed historical IMU packet (`0x34` or `0x2F` R21) opens an
`observedTransfer` window for up to two minutes. A correctly framed packet
counts toward packet totals even if it yields zero decoded samples.
`wireCompletion` closes an observed window when a confirmed history start
precedes `HISTORY_COMPLETE` in that window and the full notification has been
processed and persisted. Restored readiness closes any active observed
window before opening the reconnect window.

The request flag and terminal status report the offload state for the link as
of the end of the window. Use the marker counts and end reason to interpret
completion of an individual observed window.

JavaScript replays each journal entry once by its stable `eventId` on the next
diagnostics snapshot after the window closes, such as a foreground resume or
background refresh. It flattens the optional nested
`historySummary` into primitive `native_connection_event` metadata. Old native
payloads without the nested object remain valid and still emit only their
original primitive fields; the zod boundary drops unknown nested keys, so a
pending event from an older build cannot carry sample values into Axiom. No
sample values, packet bytes, acknowledgment tokens, or new device identifiers
are emitted.

If an optional history summary fails validation, Dofek reports the error to
Sentry and keeps the valid connection, capture, queue, and upload diagnostics
from the same snapshot.

Axiom stores the following fields in `attributes.custom` on the
`history_reconnect_summary` native connection event.

| Field | Meaning |
| --- | --- |
| `historyReconnectWindowStartedAt`, `historyReconnectWindowEndedAt`, `historyReconnectDurationMs` | Native window bounds; duration never exceeds 120,000 ms. |
| `historyReconnectManagedHistorySupported`, `historyReconnectManagedHistoryEnabled` | Link capability and resolved preference on this connection; neither implies a request. |
| `historyReconnectRequestAttempted` | Dofek sent `SEND_HISTORICAL_DATA (0x16)` on the link. The preliminary query uses `GET_DATA_RANGE (0x22)`. |
| `historyReconnectReplayTerminalStatus` | `completed` requires a verified wire `HISTORY_COMPLETE` or the known empty all-FF terminal. An ordinary `HISTORY_END` closes a chunk. `failed` includes failures during the preliminary range query. `unresolved` means the link has yet to reach a terminal outcome. |
| `historyReconnectEndReason` | `deadline`, `disconnect`, `replacement`, `captureFailure`, or `wireCompletion`. A new link or a reconnect window can replace the current observation. |
| `historyReconnectObservationSource` | `reconnectWindow` begins at restored readiness. `observedTransfer` begins on historical activity outside that window. Older journals omit this field. |
| `historyReconnectStartMarkerCount`, `historyReconnectEndMarkerCount`, `historyReconnectCompleteMarkerCount` | Counts of validated history start, end, and completion markers seen in the window. |
| `historyReconnectBiometricFrameCount` | Validated captured R18 `0x2F` frames. |
| `historyReconnectHistoricalImuPacketCount` | Historical IMU packets from the `0x34` stream or the verified `0x2F` R21 layout, including frames that decode to zero samples. A `0x34` frame needs a full stream header to open an `observedTransfer` window. |
| `historyReconnectDecodedSampleCount` | IMU samples decoded from historical packets. |
| `historyReconnectQueuedSampleCount`, `historyReconnectQueuedOldestTimestamp`, `historyReconnectQueuedNewestTimestamp` | Historical IMU samples accepted by the durable inbox after erasure filtering, with source-time bounds when any were queued. Confirm upload, broker publication, and R2 arrival separately. |
| `historyReconnectBiometricRecordedOldestTimestamp`, `historyReconnectBiometricRecordedNewestTimestamp` | Device-clock bounds of captured R18 frames with a valid recorded time after the device erasure cutoff and a receipt time also after it, matching durable staging's `min(receipt, source)` erasure. |
| `historyReconnectHistoricalImuRecordedOldestTimestamp`, `historyReconnectHistoricalImuRecordedNewestTimestamp` | Device-clock bounds of decoded historical IMU samples with a valid recorded time after the device erasure cutoff. Each timestamp includes the sample's fractional position within its frame. |

Set `ACCOUNT_ID` to the authorized account under investigation before running
the query. The event ID deduplicates journal replay across JavaScript lifetimes.

```apl
['dofek-logs']
| where _time > ago(7d)
| where ['service.name'] == 'dofek-mobile'
| extend d = ['attributes.custom']
| where tostring(d['userId']) == 'ACCOUNT_ID'
| where tostring(d['event']) == 'native_connection_event' and tostring(d['nativeEvent']) == 'history_reconnect_summary'
| extend eventId = tostring(d['eventId'])
| summarize arg_max(_time, d) by eventId
| project emittedAt = _time, occurredAt = todatetime(d['nativeOccurredAt']),
    windowStart = todatetime(d['historyReconnectWindowStartedAt']), windowEnd = todatetime(d['historyReconnectWindowEndedAt']),
    reason = tostring(d['historyReconnectEndReason']), status = tostring(d['historyReconnectReplayTerminalStatus']),
    attempted = tobool(d['historyReconnectRequestAttempted']), observation = tostring(d['historyReconnectObservationSource']),
    startMarkers = toint(d['historyReconnectStartMarkerCount']), endMarkers = toint(d['historyReconnectEndMarkerCount']),
    completeMarkers = toint(d['historyReconnectCompleteMarkerCount']),
    r18 = toint(d['historyReconnectBiometricFrameCount']),
    imuPackets = toint(d['historyReconnectHistoricalImuPacketCount']),
    decoded = toint(d['historyReconnectDecodedSampleCount']), queued = toint(d['historyReconnectQueuedSampleCount']),
    oldest = todatetime(d['historyReconnectQueuedOldestTimestamp']), newest = todatetime(d['historyReconnectQueuedNewestTimestamp']),
    r18RecordedOldest = todatetime(d['historyReconnectBiometricRecordedOldestTimestamp']),
    r18RecordedNewest = todatetime(d['historyReconnectBiometricRecordedNewestTimestamp']),
    imuRecordedOldest = todatetime(d['historyReconnectHistoricalImuRecordedOldestTimestamp']),
    imuRecordedNewest = todatetime(d['historyReconnectHistoricalImuRecordedNewestTimestamp'])
| sort by occurredAt desc
```

For an `observedTransfer` window, use the marker counts and end reason to
interpret the wire activity. Compare `r18RecordedOldest` and
`r18RecordedNewest` with the missing interval to check standard biometric
history. Use `imuRecordedOldest` and `imuRecordedNewest` to check decoded
raw motion. The queued bounds show which motion reached the durable inbox.
Identifying a request sent by the WHOOP app requires a Bluetooth trace.

A completed replay with zero historical IMU packets means the phone observed a wire
completion and parsed zero historical IMU frames during the window. Check
frame parser errors before drawing conclusions about delivery. An unresolved
replay leaves retained motion coverage inconclusive. A new native build is
required to collect the summary. After the first physical reconnect on that
build, compare the `oldest` and `newest` source times with the outage.

### Receiver and live-versus-historical capture telemetry

Each native connection journal event now includes `receiver` (`iphone` on the
Dofek iPhone app, `apple_watch` on the standalone Watch diagnostic) and the
existing native `occurredAt` time. Use `connect_requested` as the attempt,
`state_transition` into `ready` or `streaming` as success, `handshake_aborted`
as failure, and `disconnected` as disconnect. These fields identify which
receiver observed the Bluetooth lifecycle. They do not prove that the other
device was idle.

Live IMU uses the verified packet types `0x33` and live R21 (`0x2B` record 21).
Historical IMU uses `0x34` and historical R21 (`0x2F` record 21). The native
[capture diagnostics](../packages/mobile/modules/whoop-ble/ios/WhoopBleCaptureDiagnostics.swift)
count packets and decoded samples for each class and record source-time and
receipt-time bounds. `getDataPathStats()` exposes the running totals so ordinary
streaming snapshots can show live evidence before a disconnect. On disconnect
the journal records one `capture_kind_summary` with the same metadata. Existing
[`history_reconnect_summary`](#reconnect-history-telemetry) events remain the
reconnect and observed-transfer history record.

The [reporter](../packages/mobile/lib/whoop-ble-diagnostics.ts) flattens
`receiver` and the capture-kind fields into `native_connection_event` and
`capture_snapshot`. `capture_snapshot` includes `receiver` (`iphone` on the
Dofek iPhone app). Summaries contain counts and timestamps only. They omit
heart rate, IMU values, packet bytes, and new device identifiers. Missing
source or receipt bounds are omitted rather than stored as null.

The production Apple Watch app still has no WHOOP Bluetooth client. Watch
evidence requires the [standalone diagnostic](../packages/ble-probe/README.md#apple-watch-handoff-diagnostic)
and its local OSLog. The diagnostic observes the existing
`WhoopBleConnectionEvent` notifications and logs `disconnected` or
`intentionallyDisconnected` with `receiver=apple_watch` and native time.
Compare iPhone Axiom events with those Watch logs by native time. Missing Watch
logs can mean the diagnostic was not run, or that local OSLog entries were lost;
they do not prove the Watch never connected.
Continuous stored WHOOP samples with only iPhone connection events remain
consistent with strap buffering and later iPhone replay. Watch takeover during
an iPhone gap requires a Watch `connect_succeeded` and a positive increase in
Watch `liveSamples` whose receipt times fall inside that gap. Overlapping
cumulative receipt bounds alone are not enough, because an earlier session can
leave a wide bound that still covers a later gap.

```apl
['dofek-logs']
| where _time > ago(7d)
| where ['service.name'] == 'dofek-mobile'
| extend d = ['attributes.custom']
| where tostring(d['userId']) == 'ACCOUNT_ID'
| where tostring(d['event']) == 'native_connection_event'
| extend eventId = tostring(d['eventId'])
| summarize arg_max(_time, d) by eventId
| project occurredAt = todatetime(d['nativeOccurredAt']),
    receiver = tostring(d['receiver']), nativeEvent = tostring(d['nativeEvent']),
    livePackets = toint(d['liveImuPacketCount']), liveSamples = toint(d['liveImuSampleCount']),
    historicalPackets = toint(d['historicalImuPacketCount']),
    liveReceiptNewest = todatetime(d['liveImuReceiptNewestAt']),
    historicalSourceOldest = todatetime(d['historicalImuSourceOldestAt']),
    historicalSourceNewest = todatetime(d['historicalImuSourceNewestAt'])
| sort by occurredAt desc
```

## Authentication / Bonding

The strap requires BLE bonding before accepting any commands:

- **Unbonded connections** (e.g., macOS ble-probe): All commands return `PUFFIN_COMMAND_RESPONSE (0x26)` with error code `0x049c` (1180 decimal), regardless of command type, format, or CRC
- **Bonded connections** (iOS piggybacking on WHOOP app): Commands are accepted (0x24 ACK). The WHOOP app establishes the bond during initial strap setup. iOS shares the bond across all apps at the OS level.
- **Bonding is at the OS level** on iOS — `retrieveConnectedPeripherals(withServices:)` returns the strap when the WHOOP app has connected it

## Passive Data Capture (No Command Needed)

R21 raw data (type 0x2B) flows passively during the WHOOP app's normal sync session. Our app can capture accelerometer data by:

1. Finding the strap via `retrieveConnectedPeripherals` (requires WHOOP app to be connected)
2. Calling `connect()` to establish our own logical connection (shares the bonded BLE link)
3. Subscribing to `DATA_FROM_STRAP (0005)` notifications
4. Parsing incoming R21 frames

No `TOGGLE_IMU_MODE` command is needed for this approach. The IMU is already active during sync.

## Compact REALTIME_DATA (0x28, 24-byte payload, record type 2)

The strap continuously streams compact 0x28 packets at ~1 Hz, even outside sync sessions. Decoded from live device capture (March 2026):

| Payload Offset | Size | Field | Notes |
|---|---|---|---|
| 0 | 1 | Packet type (`0x28`) | |
| 1 | 1 | Record type (`0x02`) | |
| 2-5 | 4 | Timestamp (u32 LE) | Unix epoch seconds. **Different offset from other packet types** (which use offset 7). |
| 6-7 | 2 | Sub-sequence / flags | Varies per session |
| **8** | **1** | **Heart Rate (bpm)** | Confirmed 60-62 bpm in resting capture. 0 when strap has no reading. |
| **9** | **1** | **R-R interval count** | Zero intervals does not invalidate the independently reported BPM. |
| **10-11** | **2** | **R-R interval (u16 LE, ms)** | Beat-to-beat timing. ~900-1050 ms at resting HR. 0 when count=0. |
| 12-17 | 6 | Reserved (zeros) | |
| 18 | 1 | Constant `0x01` | |
| 19 | 1 | Constant `0x00` | |
| 20-23 | 4 | CRC32 / checksum | Changes every packet |

The retained [PacketLogger capture](../packages/mobile/modules/whoop-ble/Tests/fixtures/imu-activation-capture.tsv)
contains 52 compact packets, including 38 with positive BPM and zero intervals.
WHOOP's [research FAQ, page 4](https://sensorlab.arizona.edu/sites/default/files/2023-05/WHOOP%20Unite%20Research%20FAQs_0.pdf#page=4)
explains that its heart-rate estimate can remain available without an R-R
estimate, particularly during movement. The native buffer therefore exports
`heartRateBpm` independently of `rrIntervalMs`; see the
[capture regressions](../packages/mobile/modules/whoop-ble/Tests/WhoopBleSampleSerializerTests.swift).

## Full REALTIME_DATA (0x28, 116-byte payload)

During active sync sessions, the strap sends a larger 116-byte variant:

| Payload Offset | Size | Field | Notes |
|---|---|---|---|
| 22 | 1 | Heart Rate (bpm) | Validated 66-89 range in PacketLogger capture |
| 23-40 | 18 | Optical/PPG data | Partially understood, raw preserved |
| 41-44 | 4 | Quaternion W (float32 LE) | Strap's own sensor fusion |
| 45-48 | 4 | Quaternion X (float32 LE) | |
| 49-52 | 4 | Quaternion Y (float32 LE) | |
| 53-56 | 4 | Quaternion Z (float32 LE) | |

The full format only appears during active sync (when the WHOOP app sends `SEND_HISTORICAL_DATA`). Outside sync, only the compact 24-byte format streams.

## HISTORICAL_DATA (0x2F, 116-byte payload, record type 18)

Historical data replayed during sync. Contains the same sensor data as the compact 0x28 but with a longer header and additional fields:

| Payload Offset | Size | Field | Notes |
|---|---|---|---|
| 0 | 1 | Packet type (`0x2F`) | |
| 1 | 1 | Record type (`0x12` = 18) | |
| 2 | 1 | Record marker | |
| 3-6 | 4 | Record index (u32 LE) | |
| 7-10 | 4 | Unix seconds (u32 LE) | |
| 11-12 | 2 | Fractional clock ticks (u16 LE) | 1/32768 second per tick in the retained capture. |
| 13 | 1 | Header padding | |
| **14** | **1** | **Heart Rate (bpm)** | Confirmed from capture (values 60-73) |
| **15** | **1** | **R-R interval count** | Zero intervals can accompany positive BPM. |
| **16-23** | **8** | **Up to four R-R words (u16 LE)** | The current parser retains the first interval. |
| 24-25 | 2 | Metadata flags | |
| 26-27 | 2 | Changing data | |
| 28 | 1 | Session marker | |
| **29** | **1** | **Smoothed HR (bpm)** | Tracks ~2-3 bpm below byte 14 |
| 30-32 | 3 | Padding | |
| **33-36** | **4** | **Dynamic acceleration (float32 LE)** | Gravity-removed acceleration in g |
| **37-40** | **4** | **Gravity X (float32 LE)** | Gravity vector in g |
| **41-44** | **4** | **Gravity Y (float32 LE)** | |
| **45-48** | **4** | **Gravity Z (float32 LE)** | |
| 49-115 | 67 | Config/metadata | Partially decoded |

[Capture-backed R18 field reference](https://github.com/ryanbr/noop/blob/2a1de7609843b095505274ad6fc811757210be80/docs/PROTOCOL_SENSORS.md#r18-biometric-summary)

For captured R18 and R21 records, combine the timestamp as
`unix_seconds + fractional_ticks / 32768`, before adding any IMU sample offset.
In the [capture](../packages/mobile/modules/whoop-ble/Tests/fixtures/imu-activation-capture.tsv),
the fractional word `14090` means approximately `0.43` seconds. Treating it as
milliseconds incorrectly adds `14.09` seconds. The
[serialization regressions](../packages/mobile/modules/whoop-ble/Tests/WhoopBleSampleSerializerTests.swift)
verify matching captured live/history readings. The independently maintained
[R21 protocol reference](https://github.com/ryanbr/noop/blob/main/docs/PROTOCOL_SENSORS.md#inertial-record-timestamps)
documents the same fractional clock scale.

The [native serializer](../packages/mobile/modules/whoop-ble/ios/WhoopBleSampleSerializer.swift)
preserves device time without replacing early or future readings with phone-clock
bounds. The [server timestamp filter](../packages/server/src/routers/sample-validation.ts)
drops individual samples more than five minutes ahead of server time. Filtered
samples are processed as part of the acknowledged batch and are removed from the
native queue; this does not recover readings from a bad device clock. The policy
retains CRC checks while avoiding timestamp identities manufactured by clamping.

## Persistent Config Keys (from firmware console logs)

The WHOOP app pushes 17 persistent config keys to the strap during sync via `SEND_NEXT_DEVICE_CONFIG (0x74)`:

| Index | Key | Value | Purpose |
|---|---|---|---|
| 0 | `general_ab_test` | 2 | A/B test group |
| 1 | `enable_r22_packets` | 2 | R22 optical data format v1 |
| 2 | `enable_r22_v2_packets` | 2 | R22 optical data format v2 |
| 3 | `enable_r22_v3_packets` | 2 | R22 optical data format v3 |
| 4 | `enable_r22_v4_packets` | **1** | R22 optical data format v4 (only one set to 1) |
| 5 | `enable_r22_v5_packets` | 2 | R22 optical data format v5 |
| 6 | `enable_r22_v6_packets` | 2 | R22 optical data format v6 |
| 7 | `enable_r22_v8_packets` | 2 | R22 optical data format v8 (no v7) |
| 8 | `make_hrfm_visible` | 2 | HR frequency measurement visibility |
| 9 | `disable_pip_r26_packets` | ? | Pulse information packets |
| 10 | `wear_detect_bias` | ? | Wear detection sensitivity |
| 11 | `enable_pdaf_walk_det` | ? | Walk detection |
| 12 | `enable_maverick_model` | 1 | Maverick hardware model |
| 13 | `hr_ch_switching` | 2 | HR channel switching |
| 14 | `ir_hw_switching` | ? | IR hardware switching |
| 15 | `enable_passive_strap_fit_gen5` | ? | Passive strap fit detection |
| 16 | `enable_sig11_during_sleep` | 2 | Signal 11 during sleep |

**R22 = optical sensor data packets.** The firmware logs show "No active optical data collection sources" during the retained daytime capture. This does not establish a universal collection schedule. Skin temperature has a separate sensor; see [WHOOP's specifications](https://www.whoop.com/us/en/press-center/introducing-4-0-whoop-body-any-wear-technology/).

## Commands for Enhanced Data Capture

| Command | Byte | Purpose |
|---|---|---|
| TOGGLE_REALTIME_HR (0x03) | Sent on connect | Continuous 1 Hz HR streaming beyond sync |
| TOGGLE_OPTICAL_MODE (0x6C) | Sent on connect | Enable raw PPG data in 0x28 packets |
| TOGGLE_IMU_MODE (0x6A) | Sent on streaming start | Raw IMU streaming |
| SEND_R10_R11_REALTIME (0x3F) | Sent on connect | Request full realtime data (did not upgrade to 116-byte format in testing) |

All commands are sent automatically when the iOS app connects to the strap and are ACK'd (0x24 response).

## What We Currently Capture

| Data | Packet | Rate | Status |
|---|---|---|---|
| Heart Rate (bpm) | 0x28 compact, byte 8; 0x2F R18, byte 14 | 1 Hz | **Stored** as the strap-reported `heart_rate`, independently of interval availability |
| R-R Interval (ms) | 0x28 compact, bytes 10-11 | 1 Hz | **Stored** in metric stream `rr_interval_ms` channel |
| Accelerometer (3-axis) | Live `0x2B` and historical `0x2F` R21 | ~100 Hz | **Stored** in `inertial_measurement_unit_sample` |
| Gyroscope (3-axis) | Live `0x2B` and historical `0x2F` R21 | ~100 Hz | **Stored** in `inertial_measurement_unit_sample` |
| Dynamic acceleration and gravity vector | 0x2F R18, bytes 33-48 | ~1 Hz | **Decoded** from the retained packet in the sensor snapshot |
| Historical R-R | 0x2F R18, bytes 16-17 | During sync | **Stored** in metric stream `rr_interval_ms` channel alongside reported heart rate |

Activity charts prefer reported BPM at the same provider priority and timestamp.
The [upload repository](../packages/server/src/repositories/whoop-ble-sync-repository.ts)
retains positive `heartRateBpm` values even when the packet has no beat intervals;
zero or omitted BPM remains an unavailable measurement. This follows WHOOP's
[documented distinction between heart-rate estimation and beat-interval availability](https://sensorlab.arizona.edu/sites/default/files/2023-05/WHOOP%20Unite%20Research%20FAQs_0.pdf#page=4).

For interval-only observations, activity charts derive instantaneous heart rate from retained positive, finite
beat intervals as `60000 / rr_interval_ms`; this is the reciprocal method
described by [PhysioNet](https://archive.physionet.org/tutorials/hrv/), rather than
the strap's smoothed BPM field. The [sensor projection](../analytics/models/staging/sensor_scalar_sample.sql)
emits `heart_rate` samples with `measurement_kind = 'estimated'`, retaining the
original timestamps, source-record IDs, provider, device, and nullable activity
links. Raw intervals remain canonical. Web and mobile source controls, charts,
and zones consume that shared server projection without filling recording gaps.
Reported BPM wins over an interval-derived reading at the same timestamp when
their provider and configured priority are equal; see the [deduplication model](../analytics/models/read_models/deduped_sensor.sql).
Invalid intervals and deletion tombstones retract their derived readings.
For history outside the normal ingestion-time microbatch lookback, use the
[bounded sensor replay procedure](../analytics/README.md#microbatch-start-bounds-and-historical-backfills).

### Independent upload streams and retention

The [native sample store](../packages/mobile/modules/whoop-ble/ios/WhoopBleSampleStore.swift)
commits realtime and IMU samples to SQLite, bound to one authenticated account,
server origin, and generation. Samples survive process recreation. Each stream
reserves at most 500 rows from one peripheral; the reservation identity and body
remain stable until acknowledgment. SQLite provides [atomic transactions](https://sqlite.org/isolation.html).
No JavaScript uploader competes with the native queue, and the former in-memory
overflow limits no longer discard unacknowledged samples.

The [background uploader](../packages/mobile/modules/whoop-ble/ios/WhoopBleBackgroundUploader.swift)
uses independent native transfers for the two streams. Actual BLE arrivals
coalesce scheduling checks to five seconds. Full batches are eligible immediately
at a scheduling check; partial batches are eligible after 30 seconds, or an
authenticated configuration/foreground/refresh flush. Submission failures and
transient transport failures retain the reservation and delay capture-triggered reattempts by
30 seconds to avoid a per-notification retry loop. Explicit lifecycle flushes
may retry sooner. Authentication failures block the affected stream until new
configuration; a restored task with unknown credentials may retry the currently
configured token once, then blocks if that attempt is rejected.

The [URLSession adapter](../packages/mobile/modules/whoop-ble/ios/WhoopURLSessionTransport.swift)
uses file-backed uploads on an ordinary session to the existing authenticated
tRPC routes. Each attempt requests a [finite UIKit execution window](https://developer.apple.com/documentation/uikit/extending-your-app-s-background-execution-time).
Denial or expiration cancels an unfinished attempt and retains its SQLite
reservation. A successful completion already queued can still acknowledge it.
A transport file is a disposable projection of the reserved SQLite rows. The
uploader writes the body when it submits a reservation and cancels orphan tasks
during reconciliation. A successful HTTP response must also contain the valid
tRPC result before the exact reservation is acknowledged.
The existing routers filter invalid/future samples, and a realtime sample can
produce several metric rows; `inserted` is therefore not a prefix length or a
promise that every source sample produced a row. See the
[realtime writer](../packages/server/src/repositories/whoop-ble-sync-repository.ts)
and [IMU router](../packages/server/src/routers/inertial-measurement-unit-sync.ts).

For `sensorRecords`, a newer server returns an optional `receipt` echoing the
validated request `batchId` and `bufferInstanceId` after broker publication of
the full nonempty input. The server emits the receipt when `inserted` equals
the submitted sample count and the count is positive.
See the [sensor-records router](../packages/server/src/routers/whoop-ble-sync.ts).
The native uploader accepts the receipt during a `-1005` completion
(`NSURLErrorNetworkConnectionLost`) at HTTP 200 from the configured origin on
the exact percent-encoded route with no query or fragment when the
acknowledgment parses completely, both identifiers match the reserved batch,
and `inserted` equals the reserved sample count. Acceptance retires the
reservation through the existing transaction. The uploader keeps diagnostics
for lost connections (`-1005`) and offline transfers (`-1009`) without sending
Sentry errors. Upload timeouts (`NSURLErrorTimedOut`) increment
`whoop.upload.timeout` and likewise send no Sentry error. Only pending
batches retry. Only a matching complete sensor receipt under `-1005` can
retire the reservation. Unexpected transport errors and cleanup failures
still report.
A missing, malformed, mismatched, or wrong-origin/path/status/stream receipt
leaves the reservation pending. A different transport error or a missing
response body also leaves the reservation pending. Clean success without a
receipt keeps the existing acknowledgment path, including with an older server.

The previous [background session](https://developer.apple.com/documentation/foundation/downloading-files-in-the-background)
continues to reconcile pre-upgrade tasks. The native app-delegate subscriber
can acknowledge a restored task before React supplies credentials. When
configuration replaces a restored task, the transport waits for its terminal
callback and those of any duplicate tasks before uploading the reservation on
the ordinary session. Session
tokens remain in application memory. Canonical server routes must serve
directly, and a final origin mismatch prevents local acknowledgment.

Sign-out and account/server changes cancel captured old task identities, rotate
the generation, and purge old rows, projections, and account counters. Late
callbacks cannot consume a replacement account's rows. Account erasure preserves
the monotonic device cutoff across reconfiguration. Ordinary BLE disconnection
and app suspension preserve the queue. Queue storage and transport projections
are excluded from backups and use locked-device-accessible
[file protection](https://developer.apple.com/documentation/foundation/fileprotectiontype/completeuntilfirstuserauthentication).
Unexpected storage failures stop capture, report to Sentry, and emit a capture
error to the authenticated app; there is no memory-only fallback.

### Diagnosing capture, upload, and visibility

Use a bounded UTC incident window and the authenticated account ID. The
[mobile telemetry boundary](../packages/mobile/lib/telemetry.ts) supplies the
account and app/runtime versions. Follow the
[native diagnostics contract](../packages/mobile/modules/whoop-ble/index.ts)
and [reporter](../packages/mobile/lib/whoop-ble-diagnostics.ts):

| Evidence | Fields and events | Interpretation |
| --- | --- | --- |
| Connection | `native_connection_event`, `nativeOccurredAt`, `nativeSessionId`, `processId`, error domain/code, subscription/handshake state | Retained native events can arrive later. Deduplicate by event ID and distinguish native occurrence from export time. Retained connection history has unknown account provenance. |
| Capture | `capture_snapshot`, notification/parsed/valid-heart-rate timestamps and counts | A connected state alone does not establish new valid heart rate. Compare observations and the activity window. |
| Durable queue | `bufferInstanceId`, stream counts, oldest/newest timestamps, received/confirmed/erased/cleared counters | The generation persists across ordinary app recreation; a new account/server binding rotates it. `bufferCreatedAt` describes the current native uploader instance and `checkpointAt` the snapshot time. |
| Native delivery | `activeUploadCount`, `blockedUploadStreams`, `lastUploadError` | A growing queue and no active task differs from a server-rejected stream. Inspect the reported error and native Sentry event before choosing remediation. |
| Server | `upload_received`, `upload_published`, `upload_failed`, `batchId`, accepted/filtered sample bounds, `boundary` | A stable batch UUID joins the request to the reservation. Broker publication is distinct from downstream chart visibility. |

Use the live service names and `attributes.custom` map documented in the
[Axiom runbook](axiom-observability-runbook.md). Server publication includes
`telemetry.batchId` from the native body and the authenticated account/device.
Published row counts can exceed source sample counts because one realtime
sample produces several channels. The
[server helper](../packages/server/src/lib/sensor-upload-telemetry.ts) defines
these fields; KafkaJS documents the producer's
[acknowledgment boundary](https://kafka.js.org/docs/producing#producing-messages).

For a failed WHOOP search, look for `nativeEvent=find_finished` and read
`reason` with `centralState`. `bluetooth_unavailable` means Bluetooth stayed
unavailable while the search was waiting or became unavailable during scanning.
`scan_timeout` means the filtered scan ended without picking a peripheral.
`cancelled` means the search was interrupted, for example by an intentional disconnect.
A successful find reports `active_connection`, `retained_peripheral`,
`system_connected`, or `scan`. A retained peripheral can still be reconnecting.
Join that entry to any `handshake_aborted` by native session, peripheral ID,
and occurrence time.
Automatic WHOOP sync reads the journal when its search or subsequent connection
attempt settles, tagged `initial_settled` or `foreground_settled`.

`scanServiceUUIDs` records the scan's filter. For a selected scan result,
`advertisedWhoopServiceUUIDs` contains the supported UUIDs from the received
advertisement.
`advertisedWhoopServiceCount=0` means those fields arrived without a supported
UUID. An absent count means Core Bluetooth did not supply the fields or the
scan selected no device.
[Core Bluetooth advertisement fields](https://developer.apple.com/documentation/corebluetooth/advertisement-data-retrieval-keys).

Compare fresh pairing and foreground reconnect on the same iPad and strap.
Record the strap model and firmware, and use a local unfiltered Bluetooth scan
or full service inventory to investigate UUIDs outside the app's filter.

Older mobile builds used memory-only queues and emitted `previous_buffer_checkpoint`,
JavaScript `worker_started`/`upload_started`/`buffer_confirmed` events.
Those historical events do not describe the native durable queue. Consult the
incident's app/runtime version before applying either interpretation. The
[October 28 incident](production-incident-baseline.md#2026-10-28--missing-whoop-bluetooth-heart-rate-for-afternoon-ride)
records the transition and validation limits.

#### Correlating an interrupted upload

For live uploads from builds with attempt IDs, filter Sentry Logs on
`operation:whoop_upload_attempt`. Use `uploadAttemptId` to join the failure
log with the origin response and publication in Axiom. The first retry that
retires the same reservation in the same app process includes
`recoveredFromUploadAttemptId`. For background tasks restored from an older
build, read `whoop_upload.batchIdentity` from the Sentry error event. Split
`generation.batch` into Axiom's `bufferInstanceId` and `batchId` for
the lookup. These fields also join retries across app restarts.

```apl
['dofek-logs']
| where tostring(['attributes.custom']['uploadAttemptId']) == 'replace-with-attempt-uuid'
| project _time, body, trace_id,
    responseOutcome = tostring(['attributes.custom']['responseOutcome']),
    httpStatus = ['attributes.custom']['httpStatus'],
    cfRay = tostring(['attributes.custom']['cfRay']),
    batchId = tostring(['attributes.custom']['batchId']),
    boundary = tostring(['attributes.custom']['boundary']),
    publishedRowCount = ['attributes.custom']['publishedRowCount']
| sort by _time asc
```

Compare the device's request and response timings, bytes transferred, and
background execution end with the origin response. The path change fields
describe the latest device path transition observed within the task's measured
lifetime. Request and response times, byte counts, and the cellular flag come
from the last URLSession transaction. The same attempt ID can appear on
several origin requests when URLSession makes multiple transactions for one task.
The origin can finish writing a response while the client still reports no
response bytes. An `upload_published` event with `boundary=redpanda` confirms
the broker accepted `publishedRowCount` rows. The `no_metric_rows` boundary
records an upload that produced zero publishable metric rows. The client's
validated acknowledgment and outbox retirement confirm the device applied the
response. Check publication on both sides of the error timestamp before counting
repeat publications or missing samples.

The attempt log also carries the final transaction's connection phases as Unix
milliseconds. `domainLookupStartedAtMs`/`domainLookupEndedAtMs`,
`connectStartedAtMs`/`connectEndedAtMs`, and
`secureConnectionStartedAtMs`/`secureConnectionEndedAtMs` cover those phases.
`requestHeaderBytesSent` and `responseHeaderBytesReceived` give header totals
for that same final transaction. These follow Apple's
[transaction metrics](https://developer.apple.com/documentation/foundation/urlsessiontasktransactionmetrics).

`networkPathStatusAtSubmission` records the latest status already observed by
the native path monitor when a new live task is submitted. It is separate from
`networkPathStatus`, which remains the current status in the last path change
observed during the task's measured lifetime. A missing submission status means
the monitor had not supplied one. Older builds omit this field. Neither field
proves the task was waiting for connectivity or that its destination was
reachable. Apple's
[waitsForConnectivity](https://developer.apple.com/documentation/foundation/urlsessionconfiguration/waitsforconnectivity)
controls whether a session waits for connectivity. The
[`urlSession(_:taskIsWaitingForConnectivity:)` delegate callback](https://developer.apple.com/documentation/foundation/urlsessiontaskdelegate/urlsession(_:taskiswaitingforconnectivity:))
requires that opt-in. This ephemeral session does not enable connectivity
waiting by default, and this transport does not implement the callback.

Header totals are only available for attempts with final transaction metrics on
new builds. They include header bytes even when the body is absent or the
count is `0`. A phase timestamp is omitted when the final transaction did not
report it.

On a new connection the fetch can precede domain lookup and the secure
handshake is nested within the connect interval. On a reused connection the
lookup, connect, and secure phases are normally absent. If `connectStartedAtMs` is present but `connectEndedAtMs` and
`requestStartedAtMs` are both missing, the phone recorded setup starting
without recording a request start.

A request end with no response start means the phone recorded no first response byte.
Check the origin logs for a matching receipt or publication.
A missing match is inconclusive.

Only the last transaction is described. When `transactionCount` exceeds 1,
earlier transactions for the same attempt are neither reported nor summed into
the header totals. Ordinary successful uploads emit no attempt log.

In Sentry, filter timed-out attempts with the numeric tag syntax
`tags[transportErrorCode,number]:-1001` and connection-loss attempts with
`tags[transportErrorCode,number]:-1005`. Correlate `uploadAttemptId` with the
origin response times, Ray ID, and publication events before attributing a
stall to DNS, connection establishment, TLS, or the server. The client phases
alone cannot make that attribution.

For `NSURLErrorDomain` / `NSURLErrorSecureConnectionFailed`, inspect the
bounded `secureConnectionPhase` and `secureConnectionErrorCategory` labels.
The phase is the last milestone reported by the final URLSession transaction.
`missing_transaction` means transaction metrics were unavailable, while
`no_phase` means metrics existed without any observed milestone. The
`closed_without_notify` category means the immediate CFNetwork error carried
the SSL stream domain and `errSSLClosedNoNotify` code. Other categories remain
coarse labels and do not identify the cause. In the attempt log, filter the
native error with `tags[transportErrorCode,number]:-1200`. Compare the matching
attempt with origin timing and recovery/retirement evidence. The native report
removes the original user info for this error before reporting it.

Apple documents [URLSession task metrics](https://developer.apple.com/documentation/foundation/urlsessiontaskmetrics)
and [transaction metrics](https://developer.apple.com/documentation/foundation/urlsessiontasktransactionmetrics).
See Apple's [secure connection failed error](https://developer.apple.com/documentation/foundation/urlerror/secureconnectionfailed).

When Cloudflare request logs are available, use the Ray ID recorded at the
origin to look up the edge and origin response statuses. The origin can only
record requests that reach it. Traefik access logs cover server errors.
[Cloudflare HTTP request fields](https://developers.cloudflare.com/logs/logpush/logpush-job/datasets/zone/http_requests/) ·
[Traefik access log configuration](../deploy/docker-compose.yml) ·
[Apple URLSession transaction metrics](https://developer.apple.com/documentation/foundation/urlsessiontasktransactionmetrics).

#### Diagnosing WHOOP upload authentication rejections

For HTTP 401 WHOOP upload rejections, filter Sentry Logs on
`operation:whoop_upload_auth` and read the `event` attribute. These events
carry no credential values, URLs, or sample payloads:

| Event | Source | Meaning |
| --- | --- | --- |
| `restored_cached` | JavaScript | A restored token had a cached user at startup. It does not prove server acceptance. |
| `verified` | JavaScript | The server accepted the current token on login or recheck. |
| `rejected` | JavaScript | The server rejected the current token on login or recheck. |
| `logout` | JavaScript | Logout is beginning, just before native session clearing. |
| `configured` | Native uploader | The uploader accepted a token; `configurationDisposition` is `first`, `same`, or `changed` versus the previous token value. |
| `unauthorized` | Native uploader | A validated 401 for this batch; `credentialDisposition` is `current`, `superseded`, or `unknown`, and `streamDisposition` is `blocked` or `retrying`. |
| `retry_submitted` | Native uploader | A tracked batch was accepted by the transport for another attempt. |
| `retired` | Native uploader | A tracked batch received a validated server acknowledgment and its reservation was removed. This also covers a restored upload acknowledged before the first reconciliation snapshot completes. |
| `purged` | Native uploader | Logout or account erasure removed this reservation locally after the store purge succeeded. |
| `account_rotated` | Native uploader | An account/server binding change removed this reservation locally after the binding change succeeded. |

Joins are anonymous: `diagnosticId` is a random per-credential UUID from
JavaScript ([auth context](../packages/mobile/lib/auth-context.tsx),
[session helper](../packages/mobile/lib/whoop-upload-session.ts)) that rotates
on token change, clears on logout, and is not persisted — a new process mints
a new one even for the same token. `batchIdentity` is the durable reservation
identity across restarts; `uploadAttemptId` joins one in-process attempt to
the server logs above. The native allowlist and attribute mapping live in
[WhoopBleUploadRuntime.swift](../packages/mobile/modules/whoop-ble/ios/WhoopBleUploadRuntime.swift)
and [WhoopUploadAuthLog.swift](../packages/mobile/modules/whoop-ble/ios/WhoopUploadAuthLog.swift).
Last verification is the latest `verified` timestamp for the matching
`diagnosticId` — never `restored_cached`, which requires a cached user.
`configured` with `configurationDisposition=changed` and a new `diagnosticId`
marks a token change; `same` is the same token reconfigured.

For `unauthorized`, `current` means the batch was submitted under the
configuration current when the 401 arrived. `superseded` means it was
submitted under an earlier uploader configuration — which may be the same
token reconfigured — and carries that submission's `diagnosticId`. `unknown`
means this process has no submission record (for example, a task restored
after a restart) and carries no `diagnosticId`.

`purged` and `account_rotated` are local removals attributed to the previous
credential's `diagnosticId`; a local purge establishes neither server
acceptance nor non-acceptance of the batch. `retired` requires a validated
acknowledgment and carries the submitting `diagnosticId` when known.
`retry_submitted` and `retired` are emitted only for tracked batches — those
receiving a 401 in this process, plus those pending at the first queue
reconciliation — so normal successful traffic stays quiet. A restored upload
acknowledged before that first reconciliation snapshot completes also emits
`retired`, without attributing it to the currently configured credential.
Tracking is in-process only and trimmed as reservations leave the pending set.

On the server, a rejected WHOOP upload log may carry `sessionRejectionReason`
on a sent 401 with an upload attempt ID
([session.ts](../packages/server/src/auth/session.ts),
[whoop-upload-encoding.ts](../packages/server/src/routes/whoop-upload-encoding.ts)):

- `missing`: no session was presented.
- `expired`: a session row exists but its expiry has passed.
- `unrecognized_or_revoked`: no session row exists. Revocation deletes rows,
  so revoked and never-issued sessions are indistinguishable.

Only builds emitting these events produce them. Missing events for an
earlier incident that predates this telemetry are inconclusive: they cannot
attribute that incident or establish its batches' final disposition.

#### Diagnosing validated HTTP 409 upload rejections

A validated HTTP 409 outcome carries one finite `conflictEvidence` value in
the existing Sentry upload outcome and attempt log.

| Value | Interpretation |
| --- | --- |
| `cloudflare_dns_1001` | Paired Cloudflare error markers with a nonblank `cf-error-origin` and `cf-error-type` exactly `1001`. |
| `cloudflare_error` | Paired nonblank Cloudflare error markers with another type. |
| `trpc_conflict` | An exact bounded tRPC conflict envelope (`code` `CONFLICT`, integer `httpStatus` 409, bare `path` matching the submitted route) on the exact request URL, with no Cloudflare marker. |
| `unknown` | Signals were missing, partial, blank, conflicting, or malformed. |

Cloudflare documents these error headers and HTTP 409 responses in
[Cloudflare error headers](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-error-headers/)
and [Error 409](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-409/).
The bounded classification is implemented in
[WhoopUploadResponse.swift](../packages/mobile/modules/whoop-ble/ios/WhoopUploadResponse.swift).
Read `conflictEvidence` beside `stage=http_status_rejected`, `statusCode`,
`responseOriginValidated`, the outbox state, and the blocked stream. For
`trpc_conflict`, check the existing origin `upload_response` for a matching
409 to corroborate the tRPC conflict. For `cloudflare_dns_1001`,
investigate DNS. Use the label as a clue. It cannot explain earlier
incidents. An oversized transport error omits the field. No raw header
values, response bodies, or URLs are stored. The reservation stays pending
and delivery behavior is unchanged.

### Verify six-axis motion on fresh recordings

Record UTC intervals for a workout, a phone lock, and a real Bluetooth
interruption on the physical phone and strap. Check that parsed IMU advances
during the locked interval and resumes after reconnect while other strap traffic
continues. Use the actual device and sample timestamps to verify the recorded
interval.

1. In `capture_snapshot`, use `lastParsedImuAt` for parse progress,
   `imuReceivedCount` and `imuCount` for durable queue progress, and
   `imuConfirmedCount` for acknowledged rows. Compare the same account, device,
   and `bufferInstanceId`. Check `bufferCreatedAt` and `checkpointAt` when
   interpreting process-local timestamps. `lastParsedImuAt` is the phone's
   observation time before persistence. Queue counters cover all devices in
   that generation.
2. Split the snapshot's `uploadBatchIdentity` into `bufferInstanceId` and
   `batchId` at the dot. The snapshot retains the latest outcome. For a matching
   IMU batch, `uploadOutcomeStage=outbox_retired` and
   `uploadAcknowledgmentValidated=true` establish local acknowledgment. Join
   those UUIDs and the device ID to `upload_received` and `upload_published`
   with `stream=imu`. Compare accepted, filtered, and published counts and sample
   time bounds. Publication confirms broker acceptance. The R2 archive retains
   IMU vectors, which the ClickHouse sink skips.
3. Freeze the archive inventory and record its cutoff. Reconcile the required
   recorded-time slices for the account, including revisions and deletions.
   For WHOOP motion, match the device under provider `apple_motion` and channel
   `imu`. Compare sample bounds and distinct event IDs, since a retry can repeat
   an archive event. Check the [R2 object layout](metric-stream-redpanda-r2-runbook.md#r2-object-layout)
   and [archive consumer progress](metric-stream-redpanda-r2-runbook.md#freshness-checks).

When iOS supplies metrics for a completed IMU task, its outcome includes task
creation and the first observed fetch and request starts in Unix milliseconds.
Look for `uploadTaskCreatedAtMs`, `uploadFetchStartedAtMs`, and
`uploadRequestStartedAtMs` in `capture_snapshot`. The `longestImuUpload*`
fields retain the batch, task, and dates for the longest observed delay from
creation to request start in the current account-bound uploader lifetime.
Match that batch to server receipt. Compare each milestone to task creation.
For tasks with multiple transactions, the first fetch and first request can
come from different transactions. Unfinished tasks and missing timestamps
remain unmeasured.
[Apple URLSession task metrics](https://developer.apple.com/documentation/foundation/urlsessiontaskmetrics).

A missing snapshot leaves capture or queue progress unverified. An interval
with no matching rows in a complete inventory is absent as of that cutoff.
Compare the same recording window at a later inventory cutoff when delivery
or archival is pending. R2 prefixes follow broker time, so late uploads can
land under later prefixes. Carry forward earlier slices if the newer export
starts inside the verification window, applying the latest revisions and
deletions across the combined inventory.

Filter reconciled rows by the account and verified device before exporting
motion Parquet. Point the DuckDB glob at a private directory containing only
that device's shards. The query returns one row per minute with at least one
aligned 20-second clip containing all 200 distinct 100 ms ticks with finite
acceleration and gyroscope fields. The clip gate counts these archived fields,
including zeros supplied for missing gyroscope values by the
[R21 decoder](../packages/mobile/modules/whoop-ble/ios/WhoopBleFrameParser.swift).
To verify physical axis measurements, check the source frame provenance.
The query uses feature availability in the export, including its output bin
end, to require the same recorded and available minute. Evaluate archive
arrival separately using the inventory cutoff.

```sql
WITH complete_clips AS (
  SELECT recorded_at_ms // 20000 AS clip
  FROM read_parquet('/private/verified-whoop-motion/*.parquet')
  WHERE recorded_at_ms // 60000 = available_at_ms // 60000
    AND isfinite(sensor_acceleration_x)
    AND isfinite(sensor_acceleration_y)
    AND isfinite(sensor_acceleration_z)
    AND isfinite(sensor_gyroscope_x)
    AND isfinite(sensor_gyroscope_y)
    AND isfinite(sensor_gyroscope_z)
  GROUP BY clip
  HAVING count(DISTINCT recorded_at_ms // 100) = 200
)
SELECT DISTINCT clip // 3 AS epoch_minute
FROM complete_clips
ORDER BY epoch_minute;
```

Use the diary's half-open workout intervals on the epoch-minute clock for
both the numerator and denominator. The motion gate requires at least 80
percent coverage in at least 90 percent of logged workouts. Apply the same
80 percent threshold to each local midnight-to-midnight interval, using the
actual day length across daylight-saving transitions. At least 12 of 14
consecutive complete days must qualify. The historical five-minute replay
also requires populated pulse and motion features in all five consecutive
minutes around each scored center minute.

### Native background refresh evidence

When the retained queue grows without an upload attempt, inspect the separate
`background-refresh` log category before changing uploader behavior. The
[native journal](../packages/mobile/modules/background-refresh/README.md#native-refresh-diagnostics)
retains 64 metadata events plus overflow, replayed through authenticated mobile
telemetry on setup, foreground, and handler receipt/settlement. It records
registration, schedule submission, launch, listener changes, bridge dispatch,
JavaScript receipt, completion, and expiration. Scheduling failures include
`errorDomain`, `errorCode`, and `errorDescription`; schedule events include
`backgroundRefreshStatus`, `lowPowerModeEnabled`, and `earliestBeginAt`.

Use native `eventId` to deduplicate replay across JavaScript lifetimes, and
`nativeSessionId`, `processId`, and `taskId` to follow a launch. Sort by
`nativeOccurredAt`, because `_time` is telemetry emission time after replay.
`diagnosticAccountProvenance=unknown` means `userId` identifies the authenticated
replaying session, not proven ownership when a native event occurred. Account
erasure clears the native history through the existing cleanup lease. These
metadata writes use asynchronous [UserDefaults persistence](https://developer.apple.com/documentation/foundation/userdefaults);
missing events and overflow cannot establish that iOS never ran a task.

In Axiom, first confirm the live dataset and service fields using the
[observability runbook](axiom-observability-runbook.md). The examples below use
`dofek-logs`, `service.name`, and the current `attributes.custom` object emitted
by the [Axiom exporter](../packages/telemetry/src/axiom-log-exporter.ts).
Set a bounded UTC incident window in the explorer; widen the emission window
if native history was replayed after the incident. Replace `ACCOUNT_ID` with the
account whose app is replaying the journal. Native occurrence filtering remains
independent of replay time:

```apl
['dofek-logs']
| where ['service.name'] == 'dofek-mobile'
| extend d = ['attributes.custom']
| where tostring(d['event']) == 'native_background_refresh_event'
| where tostring(d['userId']) == 'ACCOUNT_ID'
| extend eventId = tostring(d['eventId'])
| summarize arg_max(_time, d) by eventId
| extend nativeAt = todatetime(d['nativeOccurredAt'])
| where nativeAt >= datetime(2026-10-24T08:00:00Z) and nativeAt < datetime(2026-10-25T08:00:00Z)
| project nativeAt, emittedAt=_time, nativeEvent=d['nativeEvent'], taskId=d['taskId'],
    nativeSessionId=d['nativeSessionId'], processId=d['processId'], success=d['success'],
    reason=d['reason'], backgroundRefreshStatus=d['backgroundRefreshStatus'],
    lowPowerModeEnabled=d['lowPowerModeEnabled'], earliestBeginAt=d['earliestBeginAt'],
    errorDomain=d['errorDomain'], errorCode=d['errorCode'], errorDescription=d['errorDescription'],
    historyOverflowCount=d['historyOverflowCount'], diagnosticAccountProvenance=d['diagnosticAccountProvenance']
| sort by nativeAt asc
```

To count boundaries or isolate scheduler failures, keep the query through the
native-time filter, then replace the final `project`/`sort` with:

```apl
| summarize events=count() by nativeEvent=tostring(d['nativeEvent']), reason=tostring(d['reason'])
```

Or use `| where tostring(d['nativeEvent']) == 'schedule_failed'` before the original
projection. Axiom documents [extend](https://axiom.co/docs/apl/tabular-operators/extend-operator)
and [summarize](https://axiom.co/docs/apl/tabular-operators/summarize-operator),
including [explicit arg_max fields](https://axiom.co/docs/apl/aggregation-function/arg-max),
for these projections and grouped event counts.

Interpret the last observed boundary conservatively:

- `schedule_succeeded` confirms submission; it does not guarantee execution.
  Apple's [`earliestBeginDate`](https://developer.apple.com/documentation/backgroundtasks/bgtaskrequest/earliestbegindate)
  is a lower bound, and Dofek keeps its existing 15-minute request.
- `task_launched` followed by `task_completed` with `reason=missing_listener`
  exposes the existing cold-start listener policy. A native launch with
  `bridge_dispatched` but no `js_received` narrows the missing boundary to the
  event bridge/JavaScript lifetime, subject to retained-history gaps.
- `completion_requested` records the JavaScript result. `task_completed` records
  the coordinator's winning completion decision. `task_expired` and
  `no_pending_task` distinguish expiry from a later ignored completion;
  expiration does not cancel existing JavaScript work.
- `nativeOccurredAt` timestamps the diagnostic call. The
  [coordinator](../packages/mobile/modules/background-refresh/ios/BackgroundRefreshTaskCoordinator.swift)
  records after releasing its state lock, so simultaneous transitions can appear
  out of decision order. Use task IDs and completion reasons together; timestamp
  order alone does not establish causality between concurrent records.
- A complete refresh without native upload activity or server receipt requires
  looking at the WHOOP connection, durable queue, blocked-stream state, and last
  upload error; refresh completion alone does not establish sample publication
  or chart visibility.

The additive bridge requires a new native build. Keep the existing Expo
fingerprint runtime policy so updates target compatible binaries
([Expo runtime versions](https://docs.expo.dev/eas-update/runtime-versions/)).
SwiftPM validates the journal/coordinator; an iOS build validates the Expo-bound
scheduler/bridge. Verify real OS scheduling, expiration, and BLE recovery on a
physical iPhone; simulator evidence does not establish those hardware paths
([Expo simulator limitations](https://docs.expo.dev/workflow/ios-simulator/#limitations)).

For a disconnection alert, first correlate the native disconnect with the
[notification coordinator's](../packages/mobile/modules/background-refresh/ios/CollectionNotificationCoordinator.swift)
five-minute grace period, then check for a native reconnect or handshake failure.
The absence of an alert does not establish continuous heart-rate capture or
successful upload. The [notification coordinator](../packages/mobile/modules/background-refresh/ios/CollectionNotificationCoordinator.swift)
cancels the warning on a connected event; it does not inspect sample freshness,
queue age, or upload acknowledgments. A short reconnection can therefore cancel
the warning even when no new valid heart rate has been observed. Compare the
capture and upload evidence separately. The app-closure warning is best effort
because iOS may omit the [termination callback](https://developer.apple.com/documentation/uikit/uiapplicationdelegate/applicationwillterminate(_:));
neither warning proves notification authorization or delivery without direct
evidence of those outcomes.
If the background outcome has not reached the log service, open Dofek briefly
to allow the [reporter](../packages/mobile/lib/whoop-ble-diagnostics.ts) to export
retained native history. Correlate `nativeSessionId`, sort by `nativeOccurredAt`,
and deduplicate by `eventId`; ingestion time describes the later export.
Then verify a newer `lastDataNotificationAt`, `lastParsedRealtimeAt`, and
`lastValidHeartRateAt` to establish resumed heart-rate capture. A foreground
recovery does not establish sustained background recovery or historical
completeness, as illustrated by the
[October 24 evidence](incidents/2026-10-24-whoop-connection-evidence.md#foreground-replay-confirms-the-recovery-failure).

Automatic recovery leaves a pending Bluetooth connection intact instead of
expiring it after ten seconds. The
[handshake lifecycle](../packages/mobile/modules/whoop-ble/ios/WhoopBleConnectionManager+Handshake.swift)
keeps explicit connection requests bounded and times out service discovery and
notification subscription after a passive connection succeeds. Discovery/retry
preserves pending peripheral ownership. Apple documents that
[connection requests do not time out](https://developer.apple.com/documentation/corebluetooth/cbcentralmanager/connect(_:options:))
and that [restored peripherals can be connected or pending](https://developer.apple.com/documentation/corebluetooth/cbcentralmanagerrestoredstateperipheralskey).
The existing delayed alert still reports loss of collection while a reconnect
remains pending; a native rebuild and physical background test are required to
validate this behavior on a strap.

The [connection journal](../packages/mobile/modules/whoop-ble/ios/WhoopBleConnectionDiagnostics.swift)
persists the latest 64 metadata events at native lifecycle boundaries, including
while JavaScript is suspended. UserDefaults writes update memory immediately and
persist asynchronously, so the final write is not guaranteed after abrupt
termination: [Apple UserDefaults](https://developer.apple.com/documentation/foundation/userdefaults).
Its reads are nondestructive. The [reporter](../packages/mobile/lib/whoop-ble-diagnostics.ts)
logs each retained event once per JavaScript diagnostics lifetime, retaining
stable IDs across later replays. `connectionHistoryOverflowCount` identifies
history truncation; a gap does not establish why the app stopped or prove a
successful reconnection. Account erasure clears this history through the
[native bridge](../packages/mobile/modules/whoop-ble/ios/WhoopBleModule.swift).

Use the [Axiom map-field paths](axiom-observability-runbook.md) for updated mobile
logs. Bound the query by ingestion time wide enough to include the next app
startup, then filter `nativeOccurredAt` to the actual incident window; native
background events may be reported later. A Bluetooth disconnect alone is not a
cloud authorization failure. The [CoreBluetooth delegate callback](https://developer.apple.com/documentation/corebluetooth/cbcentralmanagerdelegate/centralmanager(_:diddisconnectperipheral:error:))
and the journal's application handshake events describe different boundaries.
These native diagnostics require a [new native build](https://docs.expo.dev/workflow/customizing/);
an existing installation cannot gain them from a JavaScript-only update.

After `upload_published` with `boundary=redpanda`, follow the existing
[consumer-lag and freshness checks](metric-stream-redpanda-r2-runbook.md#freshness-checks).
Then compare account/device/time coverage in raw and serving storage. Replace
the example account, device, and UTC bounds below with the incident scope:

```sql
SELECT
    channel,
    count() AS row_count,
    min(recorded_at) AS first_sample_at,
    max(recorded_at) AS last_sample_at
FROM ingest.metric_stream FINAL
WHERE user_id = toUUID('00000000-0000-0000-0000-000000000000')
    AND provider_id = 'whoop_ble'
    AND device_id = 'REPLACE_WITH_DEVICE_ID'
    AND recorded_at >= toDateTime64('2026-10-22 14:53:00', 6, 'UTC')
    AND recorded_at < toDateTime64('2026-10-22 15:51:00', 6, 'UTC')
    AND channel IN ('heart_rate', 'rr_interval_ms')
    AND is_deleted = 0
GROUP BY channel;
```

Repeat the same bounded query against `analytics.sensor_scalar_sample FINAL`,
using `_peerdb_is_deleted = 0` in place of `is_deleted = 0`. The
[scalar projection](../analytics/models/staging/sensor_scalar_sample.sql)
derives heart rate from intervals, so compare timestamp coverage and source
identity rather than expecting identical channel counts. Published data missing
from raw storage requires sink/consumer investigation; raw data present but
absent from the scalar projection requires analytics freshness investigation.
If both contain the samples, inspect the activity source selection and response.
These checks do not provide an exact batch receipt in the sink: the upload UUID
is log correlation metadata, not a stored sensor-row key.

The expanded native bridge requires a new native build; an OTA update cannot add
native code. The app uses the fingerprint runtime policy in
[app.json](../packages/mobile/app.json).
Follow Expo's [runtime compatibility guidance](https://docs.expo.dev/eas-update/runtime-versions/)
and verify a real device's version/build before interpreting absent new fields.
The telemetry does not establish what happened before that build was installed.

### Investigating Bluetooth/cloud differences

Compare readings from the same activity window at nearby timestamps before
comparing whole-window summaries. Missing intervals can concentrate in moving
or higher-heart-rate periods, so different coverage changes the summary even
when overlapping readings agree. WHOOP documents that interval estimates can
be unavailable during sport in its [research FAQ](https://sensorlab.arizona.edu/sites/default/files/2023-05/WHOOP%20Unite%20Research%20FAQs_0.pdf#page=4).

Check the reported-BPM and interval channels independently, retain the provider
and device identities, and compare live/history copies for timestamp shifts.
Use captured packets to distinguish an absent interval from an absent BPM;
the [native capture regressions](../packages/mobile/modules/whoop-ble/Tests/WhoopBleSampleSerializerTests.swift)
exercise the absent-interval case. The [server chart regression](../packages/server/src/repositories/activity-metric-sources-repository.integration.test.ts)
executes the reported-BPM path through an interval gap against ClickHouse.

## Background thermal and optical records

WHOOP has a dedicated skin-temperature sensor, separate from its optical LEDs;
see the [manufacturer specifications](https://www.whoop.com/us/en/press-center/introducing-4-0-whoop-body-any-wear-technology/).
The retained [PacketLogger fixture](../packages/mobile/modules/whoop-ble/Tests/fixtures/imu-activation-capture.tsv)
contains 71 complete 124-byte R18 frames passing header CRC16 and body CRC32.
Their unsigned thermal word at **full-frame offset 73** (payload offset 65)
ranges from 3216 to 3222. Dividing by 100 matches the skin-temperature encoding
documented in the independently maintained
[5/MG R18 reference](https://github.com/ryanbr/noop/blob/2a1de7609843b095505274ad6fc811757210be80/docs/PROTOCOL_SENSORS.md#r18-biometric-summary).
This corroborates the encoding, not physical calibration or the identity of
the auxiliary thermal words. Do not apply WHOOP 4 ADC conversions to MG.
The [server decoder tests](../packages/server/src/services/whoop-sensor-decoder.test.ts)
exercise all 71 captured records and distinguish source time from reception time.

The native [serializer](../packages/mobile/modules/whoop-ble/ios/WhoopBleSensorRecord.swift)
preserves complete CRC-valid full type-40 realtime and type-43/type-47 sensor
records. It also retains live `0x33` and `0x2B/21` and historical `0x34` and
`0x2F/21` IMU packets, even when their payload produces zero decoded samples.
Full realtime records retain their opaque optical region instead of discarding
it at the ingestion boundary. Each record has a stable capture identity and observed
device-information strings. Records enter the existing SQLite outbox as
`sensorRecords`; reservations contain at most 16 records and 262144 encoded bytes.
The native uploader sends them through `whoopBleSync.pushSensorRecords`,
independently of IMU/realtime delivery. The
[durability tests](../packages/mobile/modules/whoop-ble/Tests/WhoopBleSampleStoreTests.swift)
verify reopening, byte bounds and erasure.
For captured R18 records and IMU packets with a complete source clock, device
erasure uses the earlier of reception and source time. This prevents a delayed
historical offload from restoring a packet dated before the deletion cutoff.
Packets without a usable source clock use reception time.

The [router](../packages/server/src/routers/whoop-ble-sync.ts) validates complete
frames before publishing through the existing metric-stream path. IMU packets
use the R2 archive channel `imu_packet`. Each event contains the exact wire frame,
including its header and checksums, in `metadata.frameHex`. `recordedAt` and
`metadata.timestamp` give the phone's receipt time for the notification that
completes the frame. The source clock remains in
the packet for inspection. The ClickHouse sink excludes `imu_packet`. Per-sample
motion continues on `imu`. Roll out server support before releasing the native
iOS build that queues these packets.

To investigate a motion gap, select archived `imu_packet` events by account,
device, and phone receipt time, then compare the source clock in `frameHex`
against the receipt clock. Include later archive partitions if the phone uploaded
after a delay. The archive partitions by Kafka record time.

The [repository](../packages/server/src/repositories/whoop-sensor-repository.ts)
projects R18 temperature at query time, groups replayed source timestamps once,
and uses measurement dates for daily source selection without writing a derived
Postgres value. Both clients inspect uploaded records on the WHOOP BLE provider
detail screen.

R20/R22/R26 remain opaque until reproducible captures support their layouts.
Retain bytes without assigning unverified wavelengths, sample timing, SpO2
percentages or respiratory rates. Existing optical activation commands remain
unchanged; this change does not force persistent feature flags or initiate
historical trimming. Actual availability requires a physical strap check. An
overnight capture is the next evidence needed for additional optical maps; the
[upstream reference](https://github.com/ryanbr/noop/blob/2a1de7609843b095505274ad6fc811757210be80/docs/PROTOCOL_SENSORS.md)
distinguishes documented layouts from device-validated behavior.

## Tools

- `packages/ble-probe/` — macOS CLI for interactive BLE probing (Swift, CoreBluetooth)
- `scripts/parse-whoop-ble-capture.ts` — PacketLogger `.pklg` capture parser

## References

- APK decompilation: WHOOP Android v5.439.0, decompiled with `jadx --deobf`
- BLE library: Nordic Semiconductor `no.nordicsemi.android.ble` (BleManagerHandler)
- PacketLogger: Xcode Additional Tools, requires Bluetooth logging profile from Apple
