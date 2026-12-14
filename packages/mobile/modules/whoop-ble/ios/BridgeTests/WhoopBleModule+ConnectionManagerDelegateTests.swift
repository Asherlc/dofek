import CoreBluetooth
@testable import ExpoModulesCore
import ExpoModulesTestCore
import XCTest
@testable import ExpoWhoopBle

import SQLite3

final class WhoopBleModuleConnectionManagerDelegateTests: XCTestCase {
    func testCoreBluetoothTimeoutRejectsWithDistinctExpoErrorCode() async throws {
        try await assertConnectRejects(
            cbErrorCode: CBError.Code.connectionTimeout.rawValue,
            expectedCode: "WHOOP_BLE_CONNECTION_TIMEOUT"
        )
    }

    func testCoreBluetoothPeripheralDisconnectedRejectsWithDisconnectedCode() async throws {
        try await assertConnectRejects(
            cbErrorCode: CBError.Code.peripheralDisconnected.rawValue,
            expectedCode: "DISCONNECTED"
        )
    }

    private func assertConnectRejects(cbErrorCode: Int, expectedCode: String) async throws {
        let (context, module) = try makeModule()
        let manager = module.connectionManager
        let peripheral = BridgeTestPeripheral()
        let peripheralId = peripheral.identifier.uuidString
        manager.syncOnBleQueue {
            module.captureSuspended = false
            manager.centralManager = BridgeTestCentral()
            manager.setConnectedPeripheral(peripheral)
            manager.setState(.discoveringServices)
            manager.autoReconnect = true
            peripheral.onIdentifierRead = { [weak manager, weak peripheral] in
                guard let manager, let peripheral else { return }
                // Deliver the callback after the Expo caller joins the restored setup.
                manager.bleQueue.async {
                    manager.handlePeripheralDisconnected(
                        peripheral,
                        error: NSError(domain: CBErrorDomain, code: cbErrorCode)
                    )
                }
            }
        }

        let runtime = try context.runtime
        let rejection = try await runtime.evalAsync("""
            expo.modules.WhoopBle.connect('\(peripheralId)').then(
                () => 'unexpected success',
                error => error instanceof Error ? error.code : 'not an Error'
            )
            """).ref()
        let code = try await runtime.execute { try rejection.take().asString() }
        XCTAssertEqual(code, expectedCode)
    }

    func testBatterySnapshotPreservesExplicitNullZeroAndFalseAcrossExpo() async throws {
        let (context, module) = try makeModule()
        let runtime = try context.runtime
        let readBattery = """
            expo.modules.WhoopBle.getDeviceSummary().then(({ battery }) =>
                [battery.percentage, battery.isCharging]
                    .map(value => value === null ? 'null' : typeof value + ':' + String(value))
                    .join(',')
            )
            """

        let unknown = try await runtime.evalAsync(readBattery).ref()
        let unknownFacts = try await runtime.execute { try unknown.take().asString() }
        XCTAssertEqual(unknownFacts, "null,null")

        module.connectionManager.syncOnBleQueue {
            module.connectionManager.setBatteryStatus(WhoopBleBatteryStatus(percentage: 0, isCharging: false))
        }
        let empty = try await runtime.evalAsync(readBattery).ref()
        let emptyFacts = try await runtime.execute { try empty.take().asString() }
        XCTAssertEqual(emptyFacts, "number:0,boolean:false")
    }

    func testReadinessAfterCaptureFailureDoesNotPublishOrStartWatchdog() async throws {
        let (context, module) = try makeModule()
        module.failCapture(captureError)
        try await assertReadinessDoesNotActivate(module, context: context)
    }

    func testReadinessSnapshotFailureDoesNotPublishOrRestartWatchdog() async throws {
        let (context, module) = try makeModule()
        // OnCreate prepares asynchronously; fault injection needs the completed schema.
        try await Task.detached { _ = try WhoopBleUploadRuntime.shared() }.value
        let directory = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask,
            appropriateFor: nil, create: false
        )
        let path = directory.appendingPathComponent("WhoopBleUploads/samples.sqlite").path
        var database: OpaquePointer?
        XCTAssertEqual(
            sqlite3_open(path, &database), SQLITE_OK,
            String(cString: sqlite3_errmsg(database))
        )
        defer { sqlite3_close(database) }
        XCTAssertEqual(
            sqlite3_exec(database, "ALTER TABLE stats RENAME TO unavailable_stats", nil, nil, nil), SQLITE_OK,
            String(cString: sqlite3_errmsg(database))
        )
        defer {
            XCTAssertEqual(
                sqlite3_exec(database, "ALTER TABLE unavailable_stats RENAME TO stats", nil, nil, nil), SQLITE_OK,
                String(cString: sqlite3_errmsg(database))
            )
        }

        try await assertReadinessDoesNotActivate(module, context: context)
        module.connectionManager.syncOnBleQueue {
            XCTAssertTrue(module.captureFailure?.contains("stats") == true)
        }
    }

    private func assertReadinessDoesNotActivate(
        _ module: WhoopBleModule, context: TestAppContext
    ) async throws {
        let runtime = try context.runtime
        try await runtime.execute {
            _ = try runtime.eval("""
                globalThis.connectedEvents = 0;
                expo.modules.WhoopBle.addListener('onConnectionStateChanged', event => {
                    if (event.state === 'connected') globalThis.connectedEvents++;
                });
                """)
        }
        let silence = expectation(description: "Failed capture must not start its watchdog")
        silence.isInverted = true
        let observer = WatchdogSilenceObserver(expectation: silence)
        module.connectionManager.syncOnBleQueue {
            module.watchdog = WhoopBleDataWatchdog(queue: module.connectionManager.bleQueue, timeoutSeconds: 0.01)
            module.watchdog.delegate = observer
            module.captureSuspended = false
            module.connectionManager.setState(.ready)
            module.publishReadyConnection(peripheralId: "test-strap", peripheralName: "WHOOP", wasStreaming: false)
        }
        defer { module.connectionManager.syncOnBleQueue { module.watchdog.stop() } }
        await fulfillment(of: [silence], timeout: 0.1)
        await MainActor.run {}
        let connectedEvents = try await runtime.execute {
            try runtime.eval("String(globalThis.connectedEvents)").asString()
        }
        XCTAssertEqual(connectedEvents, "0")
        module.connectionManager.syncOnBleQueue {
            XCTAssertEqual(module.connectionManager.state, .idle)
            XCTAssertFalse(module.connectionManager.autoReconnect)
        }
    }

    // MARK: - Motion-only watchdog coverage

    func testRestoredStreamRetriesOnlyImuWhenLiveMotionStops() throws {
        let (context, module) = try makeModule()
        defer { withExtendedLifetime(context) {} }
        let uploader = try module.uploader
        try uploader.configure(
            userId: UUID().uuidString, serverURL: "https://example.com", token: "test", headers: [:]
        )
        defer { XCTAssertNoThrow(try uploader.disable()) }

        let manager = module.connectionManager
        let peripheral = BridgeTestPeripheral()
        let command = CBMutableCharacteristic(
            type: CBUUID(string: "FD4B"), properties: .write, value: nil, permissions: .writeable
        )
        var current: CFAbsoluteTime = 1_000
        try manager.syncOnBleQueue {
            defer { module.watchdog.stop() }
            module.captureSuspended = false
            manager.setConnectedPeripheral(peripheral)
            manager.setDiscoveredCharacteristics(
                cmdCharacteristic: command, cmdResponseCharacteristic: nil, dataCharacteristic: nil
            )
            manager.setState(.ready)
            module.watchdog = WhoopBleDataWatchdog(
                queue: manager.bleQueue, timeoutSeconds: 15, now: { current }
            )
            module.watchdog.delegate = module
            let deviceId = peripheral.identifier.uuidString
            module.publishReadyConnection(peripheralId: deviceId, peripheralName: nil, wasStreaming: false)
            XCTAssertEqual(peripheral.writes.map { $0[10] }, [0x03, 0x6C, 0x3F])

            // A notification-only connection has no IMU deadline.
            let heartRate = Self.frame(Self.heartRatePayload())
            current += 16
            module.connectionManager(manager, didReceiveData: heartRate)
            module.watchdog.checkNow()
            XCTAssertEqual(peripheral.writes.count, 3)

            module.connectionManagerDidDisconnect(manager, peripheralId: deviceId, error: nil)
            module.publishReadyConnection(peripheralId: deviceId, peripheralName: nil, wasStreaming: true)
            XCTAssertEqual(manager.state, .streaming)
            XCTAssertEqual(Array(peripheral.writes.suffix(4)).map { $0[10] }, [0x03, 0x6C, 0x3F, 0x6A])
            peripheral.writes.removeAll()

            // Live motion extends the deadline past the original restoration grace.
            current += 10
            module.connectionManager(manager, didReceiveData: Self.frame(Self.imuPayload(packetType: 0x33)))
            current += 6
            module.connectionManager(manager, didReceiveData: heartRate)
            module.watchdog.checkNow()
            XCTAssertTrue(peripheral.writes.isEmpty)

            // History and malformed data arrive just before the live IMU deadline.
            current += 8
            module.connectionManager(manager, didReceiveData: Self.frame(Self.imuPayload(packetType: 0x34)))
            module.connectionManager(manager, didReceiveData: Data([0x00, 0x01]))
            current += 2
            module.connectionManager(manager, didReceiveData: heartRate)
            module.watchdog.checkNow()
            XCTAssertEqual(peripheral.writes.map { $0[10] }, [0x6A])
            let enable = try XCTUnwrap(peripheral.writes.first)
            XCTAssertEqual(Array(enable[11...15]), [0x01, 0x01, 0x00, 0x00, 0x00])
        }
    }

    func testFullSilenceStillWritesTheActivationSet() throws {
        let (context, module) = try makeModule()
        defer { withExtendedLifetime(context) {} }
        let manager = module.connectionManager
        let peripheral = BridgeTestPeripheral()
        let command = CBMutableCharacteristic(
            type: CBUUID(string: "FD4B"), properties: .write, value: nil, permissions: .writeable
        )

        manager.syncOnBleQueue {
            module.captureSuspended = false
            manager.setConnectedPeripheral(peripheral)
            manager.setDiscoveredCharacteristics(
                cmdCharacteristic: command, cmdResponseCharacteristic: nil, dataCharacteristic: nil
            )
            manager.setState(.streaming)
            module.watchdogDidDetectSilence(module.watchdog, retryCount: 1, reason: .noData)
        }

        XCTAssertEqual(peripheral.writes.map { $0[10] }, [0x03, 0x6C, 0x3F, 0x6A])
    }

    private static func imuPayload(packetType: UInt8) -> Data {
        var payload = Data(count: 28 + 12)
        payload[0] = packetType
        payload[24] = 1
        payload[26] = 1
        return payload
    }

    private static func heartRatePayload() -> Data {
        var payload = Data(count: 20)
        payload[0] = WhoopBleConstants.packetTypeRealtimeData
        payload[1] = 0x02
        payload[8] = 64
        return payload
    }

    private static func frame(_ payload: Data) -> Data {
        var length = UInt16(payload.count + 4).littleEndian
        var header = Data([0xAA, 1]) + withUnsafeBytes(of: &length) { Data($0) } + Data([1, 0])
        var headerCrc = WhoopBleFrameParser.crc16modbus(header).littleEndian
        header.append(withUnsafeBytes(of: &headerCrc) { Data($0) })
        var payloadCrc = WhoopBleFrameParser.crc32ieee(payload).littleEndian
        return header + payload + withUnsafeBytes(of: &payloadCrc) { Data($0) }
    }
}

private final class BridgeTestPeripheral: WhoopBlePeripheralConnection {
    private let id = UUID()
    var onIdentifierRead: (() -> Void)?
    var identifier: UUID {
        let callback = onIdentifierRead
        onIdentifierRead = nil
        callback?()
        return id
    }
    var name: String? { "WHOOP" }
    var state: CBPeripheralState { .connected }
    var delegate: CBPeripheralDelegate?
    var services: [CBService]? { nil }
    var notificationSource: AnyObject { self }
    var writes: [Data] = []

    func connect() {}
    func cancelConnection() {}
    func discoverServices(_: [CBUUID]?) {}
    func discoverCharacteristics(_: [CBUUID]?, for _: CBService) {}
    func setNotifyValue(_: Bool, for _: CBCharacteristic) {}
    func readValue(for _: CBCharacteristic) {}
    func writeValue(_ data: Data, for _: CBCharacteristic, type _: CBCharacteristicWriteType) {
        writes.append(data)
    }
}

private final class BridgeTestCentral: WhoopBleCentralManaging {
    let state: CBManagerState = .poweredOn

    func scanForPeripherals(withServices _: [CBUUID]?, options _: [String: Any]?) {}
    func stopScan() {}
    func retrievePeripherals(withIdentifiers _: [UUID]) -> [CBPeripheral] { [] }
    func retrieveConnectedPeripherals(withServices _: [CBUUID]) -> [CBPeripheral] { [] }
    func connect(_: CBPeripheral, options _: [String: Any]?) {}
    func cancelPeripheralConnection(_: CBPeripheral) {}
}

private final class WatchdogSilenceObserver: WhoopBleDataWatchdogDelegate {
    private let expectation: XCTestExpectation

    init(expectation: XCTestExpectation) { self.expectation = expectation }

    func watchdogDidDetectSilence(
        _ watchdog: WhoopBleDataWatchdog,
        retryCount: UInt64,
        reason: WhoopBleDataWatchdogSilenceReason
    ) {
        expectation.fulfill()
    }
}
