import CoreBluetooth
import XCTest
@testable import WhoopBLE

final class WhoopBleClientTests: XCTestCase {
    func testRequestedImuRecoversWhenHeartRateContinues() async throws {
        let manager = WhoopBleConnectionManager()
        var current: CFAbsoluteTime = 1_000
        let watchdog = WhoopBleDataWatchdog(queue: manager.bleQueue, now: { current })
        let client = WhoopBleClient(connectionManager: manager, watchdog: watchdog)
        let peripheral = TestWhoopPeripheralConnection()
        let command = CBMutableCharacteristic(
            type: CBUUID(string: "FD4B"), properties: .write, value: nil, permissions: .writeable
        )
        // Compact HR notification from the imu-activation-capture.tsv fixture.
        let heartRate = try XCTUnwrap(Data(hexString: "aa011800010022e128021d45c9690a373c01b00300000000000001000655e2c5"))
        manager.syncOnBleQueue {
            manager.setConnectedPeripheral(peripheral)
            manager.setDiscoveredCharacteristics(
                cmdCharacteristic: command, cmdResponseCharacteristic: nil, dataCharacteristic: nil
            )
            manager.setState(.ready)
        }

        try await client.startImuStreaming()
        manager.syncOnBleQueue {
            let initialWrites = peripheral.writes.count
            current += 10
            client.connectionManager(manager, didReceiveData: Self.imuFrame(type: 0x33))
            current += 6
            client.connectionManager(manager, didReceiveData: heartRate)
            watchdog.checkNow()
            XCTAssertEqual(peripheral.writes.count, initialWrites)

            current += 8
            client.connectionManager(manager, didReceiveData: Self.imuFrame(type: 0x34))
            current += 2
            client.connectionManager(manager, didReceiveData: heartRate)
            watchdog.checkNow()
            XCTAssertEqual(Self.commandPayloads(peripheral, after: initialWrites), [[0x6A, 1, 1, 0, 0, 0]])
        }

        manager.syncOnBleQueue {
            XCTAssertEqual(client.captureKindSummary["liveImuPacketCount"] as? Int, 1)
            XCTAssertEqual(client.captureKindSummary["historicalImuPacketCount"] as? Int, 1)
            XCTAssertEqual(client.captureKindSummary["liveImuSampleCount"] as? Int, 1)
            XCTAssertEqual(client.captureKindSummary["historicalImuSampleCount"] as? Int, 1)
        }

        await client.stopStreaming()
        try await client.startRealtimeStreaming()
        manager.syncOnBleQueue {
            let initialWrites = peripheral.writes.count
            current += 20
            client.connectionManager(manager, didReceiveData: heartRate)
            watchdog.checkNow()
            XCTAssertEqual(peripheral.writes.count, initialWrites)
        }
    }

    func testDisconnectPublishesCaptureKindSummaryWithoutSampleValues() async throws {
        let defaults = UserDefaults(suiteName: UUID().uuidString)!
        let manager = WhoopBleConnectionManager(
            connectionDiagnostics: WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        )
        let client = WhoopBleClient(
            connectionManager: manager,
            watchdog: WhoopBleDataWatchdog(queue: manager.bleQueue)
        )
        let peripheral = TestWhoopPeripheralConnection()
        let command = CBMutableCharacteristic(
            type: CBUUID(string: "FD4B"), properties: .write, value: nil, permissions: .writeable
        )
        manager.syncOnBleQueue {
            manager.setConnectedPeripheral(peripheral)
            manager.setDiscoveredCharacteristics(
                cmdCharacteristic: command, cmdResponseCharacteristic: nil, dataCharacteristic: nil
            )
            manager.setState(.ready)
        }
        try await client.startImuStreaming()
        manager.syncOnBleQueue {
            client.connectionManager(manager, didReceiveData: Self.imuFrame(type: 0x33))
            client.connectionManager(manager, didReceiveData: Self.imuFrame(type: 0x34))
        }

        client.disconnect()
        manager.syncOnBleQueue {
            let events = manager.connectionDiagnostics.payload["events"] as? [[String: Any]] ?? []
            let summaryEvent = events.last { $0["event"] as? String == "capture_kind_summary" }
            XCTAssertEqual(summaryEvent?["receiver"] as? String, "iphone")
            XCTAssertNotNil(summaryEvent?["occurredAt"] as? String)
            let summary = summaryEvent?["captureSummary"] as? [String: Any]
            XCTAssertEqual(summary?["liveImuPacketCount"] as? Int, 1)
            XCTAssertEqual(summary?["historicalImuPacketCount"] as? Int, 1)
            XCTAssertNil(summary?["accelerometerX"])
            XCTAssertFalse(String(describing: events).contains("heartRate"))
        }
    }

    func testUnexpectedDisconnectPublishesCaptureKindSummaryFromNativeCallback() async throws {
        let defaults = UserDefaults(suiteName: UUID().uuidString)!
        let manager = WhoopBleConnectionManager(
            connectionDiagnostics: WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        )
        let client = WhoopBleClient(
            connectionManager: manager,
            watchdog: WhoopBleDataWatchdog(queue: manager.bleQueue)
        )
        let peripheral = TestWhoopPeripheralConnection()
        let command = CBMutableCharacteristic(
            type: CBUUID(string: "FD4B"), properties: .write, value: nil, permissions: .writeable
        )
        manager.syncOnBleQueue {
            manager.setConnectedPeripheral(peripheral)
            manager.setDiscoveredCharacteristics(
                cmdCharacteristic: command, cmdResponseCharacteristic: nil, dataCharacteristic: nil
            )
            manager.setState(.ready)
        }
        try await client.startImuStreaming()
        manager.syncOnBleQueue {
            client.connectionManager(manager, didReceiveData: Self.imuFrame(type: 0x33))
            client.connectionManagerDidDisconnect(
                manager, peripheralId: "11111111-1111-4111-8111-111111111111", error: nil
            )
            let events = manager.connectionDiagnostics.payload["events"] as? [[String: Any]] ?? []
            let summaryEvent = events.last { $0["event"] as? String == "capture_kind_summary" }
            XCTAssertEqual(summaryEvent?["receiver"] as? String, "iphone")
            XCTAssertEqual((summaryEvent?["captureSummary"] as? [String: Any])?["liveImuPacketCount"] as? Int, 1)
        }
    }

    func testConnectionManagerDidBecomeReadyResetsCaptureCounts() async throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: UUID().uuidString))
        let manager = WhoopBleConnectionManager(
            connectionDiagnostics: WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        )
        let client = WhoopBleClient(
            connectionManager: manager,
            watchdog: WhoopBleDataWatchdog(queue: manager.bleQueue)
        )
        let peripheral = TestWhoopPeripheralConnection()
        let command = CBMutableCharacteristic(
            type: CBUUID(string: "FD4B"), properties: .write, value: nil, permissions: .writeable
        )
        manager.syncOnBleQueue {
            manager.setConnectedPeripheral(peripheral)
            manager.setDiscoveredCharacteristics(
                cmdCharacteristic: command, cmdResponseCharacteristic: nil, dataCharacteristic: nil
            )
            manager.setState(.ready)
        }

        try await client.startImuStreaming()
        manager.syncOnBleQueue {
            client.connectionManager(manager, didReceiveData: Self.imuFrame(type: 0x33))
            XCTAssertEqual(client.captureKindSummary["liveImuPacketCount"] as? Int, 1)
        }

        // Capture a summary before disconnect (count = 1).
        manager.syncOnBleQueue {
            client.connectionManagerDidDisconnect(
                manager, peripheralId: "11111111-1111-4111-8111-111111111111", error: nil
            )
        }

        // Simulate reconnect becoming ready with wasStreaming:true.
        manager.syncOnBleQueue {
            client.connectionManagerDidBecomeReady(
                manager, peripheral: peripheral, cmdCharacteristic: command, wasStreaming: true
            )
        }
        manager.syncOnBleQueue {
            // After reset with wasStreaming:true, counts are 0.
            XCTAssertEqual(client.captureKindSummary["liveImuPacketCount"] as? Int, 0)
            XCTAssertEqual(client.captureKindSummary["historicalImuPacketCount"] as? Int, 0)
        }

        // After reset, new frames accumulate cleanly.
        manager.syncOnBleQueue {
            client.connectionManager(manager, didReceiveData: Self.imuFrame(type: 0x33))
            XCTAssertEqual(client.captureKindSummary["liveImuPacketCount"] as? Int, 1)
            client.connectionManager(manager, didReceiveData: Self.imuFrame(type: 0x33))
            client.connectionManagerDidDisconnect(
                manager, peripheralId: "11111111-1111-4111-8111-111111111111", error: nil
            )
            let events = manager.connectionDiagnostics.payload["events"] as? [[String: Any]] ?? []
            let counts = events.compactMap {
                ($0["captureSummary"] as? [String: Any])?["liveImuPacketCount"] as? Int
            }
            XCTAssertEqual(counts, [1, 2])
        }
    }

    private static func commandPayloads(_ peripheral: TestWhoopPeripheralConnection, after count: Int) -> [[UInt8]] {
        peripheral.writes.dropFirst(count).map { Array($0.0.dropFirst(10).prefix(6)) }
    }

    private static func imuFrame(type: UInt8) -> Data {
        var payload = Data(count: 40)
        payload[0] = type
        payload[24] = 1
        payload[26] = 1
        var timestamp = UInt32(1_798_041_600).littleEndian
        withUnsafeBytes(of: &timestamp) { payload.replaceSubrange(7..<11, with: $0) }
        var header = Data([0xAA, 1, 44, 0, 1, 0])
        var headerCrc = WhoopBleFrameParser.crc16modbus(header).littleEndian
        header.append(withUnsafeBytes(of: &headerCrc) { Data($0) })
        var payloadCrc = WhoopBleFrameParser.crc32ieee(payload).littleEndian
        return header + payload + withUnsafeBytes(of: &payloadCrc) { Data($0) }
    }
}
