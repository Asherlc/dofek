# BLE Probe

Interactive BLE reverse engineering tool for macOS, optimized for WHOOP straps.

## Features
- **Scanning**: Scan for all BLE devices or focus specifically on WHOOP straps.
- **Service Discovery**: Explore all GATT services and characteristics.
- **Subscribing**: Real-time notification monitoring for specific characteristic suffixes (e.g., `0005` for WHOOP data).
- **Command Injection**: Send individual command bytes or raw hex frames to the `CMD_TO_STRAP` characteristic.
- **Frame Parsing**: Built-in support for parsing WHOOP binary frames and packet types.
- **Statistics**: Track notification counts by packet type (e.g., REALTIME_DATA, REALTIME_RAW).

## Technical Details
- **Platform**: Swift (macOS) with `CoreBluetooth`.
- **Supported WHOOP Hardware**: Gen4/Harvard, Maverick/Goose, Puffin.
- **Key WHOOP Service UUIDs**:
  - Gen4: `61080001-8d6d-82b8-614a-1c8cb0f8dcc6`
  - Maverick: `fd4b0001-cce1-4033-93ce-002d5875f58a`

## Usage (REPL)
Run the probe:
```bash
./run.sh
```

Typical WHOOP reverse engineering workflow:
1. `whoop` - Find the strap.
2. `connect <UUID>` - Connect.
3. `discover` - List characteristics.
4. `subscribe 0003` - Watch command responses.
5. `subscribe 0005` - Watch the main data stream.
6. `cmd 6a` - Send `TOGGLE_IMU_MODE` to start high-rate IMU data streaming.

## Apple Watch handoff diagnostic

The [standalone Watch diagnostic](watchos/WhoopWatchDiagnostic.xcodeproj)
connects directly to a WHOOP strap with the existing WhoopBLE Swift package.
It displays the sample count, latest strap and receipt times, and longest
observed gap for raw accelerometer and gyroscope readings.

From the repository root, build for a generic watchOS device without signing:

```sh
xcodebuild -project packages/ble-probe/watchos/WhoopWatchDiagnostic.xcodeproj \
  -scheme WhoopWatchDiagnostic -destination 'generic/platform=watchOS' \
  CODE_SIGNING_ALLOWED=NO build
```

To run on a physical Watch, open the project in Xcode, select a development
team in Signing & Capabilities, and choose the Watch as the run destination.
See [Apple's device setup guide](https://developer.apple.com/documentation/xcode/managing-your-simulated-and-physical-devices-in-device-hub).

Keep the phone's existing WHOOP pairing for the round trip.

1. Verify that Dofek receives fresh WHOOP motion samples on the iPhone.
2. Break the phone's Bluetooth link by taking it out of range or turning
   Bluetooth off in Settings. On the Watch, tap **Start streaming**. Stop
   the trial if prompted to pair the strap. A successful takeover requires
   raw samples with strap timestamps from the Watch's capture window.
3. With the Watch receiving motion, record the wrist-down interval. Check
   that timestamped diagnostic logs show fresh samples arriving during it.
   Compare strap times with receipt times to identify replay. A stale final
   receipt indicates a stall even if the displayed longest gap is short.
   Record background continuity separately from foreground takeover.
   [Apple's watchOS Bluetooth guidance](https://developer.apple.com/documentation/watchkit/using-background-tasks)
4. Tap **Disconnect** on the Watch and restore the iPhone's Bluetooth link.
   Verify that fresh WHOOP motion resumes on the phone without re-pairing.

Record the strap model and firmware, the Watch model and watchOS version,
the iOS version, the time of each transition, and any gaps or pairing prompts.
