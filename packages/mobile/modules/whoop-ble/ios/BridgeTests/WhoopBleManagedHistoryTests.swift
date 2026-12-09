import CoreBluetooth
@testable import ExpoModulesCore
import XCTest
@testable import ExpoWhoopBle

final class WhoopBleManagedHistoryTests: XCTestCase {
    func testFullHistoryRecordingSetterIsPublishedThroughExpo() async throws {
        let (context, _) = try makeModule()
        let runtime = try context.runtime
        let setter = try await runtime.execute {
            try runtime.eval("typeof expo.modules.WhoopBle.setFullHistoryRecordingEnabled").asString()
        }
        XCTAssertEqual(setter, "function")
    }

    func testSharedCaptureStoresHistoryWithoutRequestingOrAcknowledgingIt() throws {
        try exerciseHistory(managed: false, storageAvailable: true)
    }

    func testManagedCaptureAcknowledgesAfterCommittingRecords() throws {
        try exerciseHistory(managed: true, storageAvailable: true)
    }

    func testHistoricalR21StagesSamplesForPassiveAndManagedTransfers() throws {
        for managed in [false, true] {
            try exerciseHistory(managed: managed, storageAvailable: true, historicalLayouts: [18, 21, 26])
        }
    }

    func testFullHistoryRecordingReappliesOnlyAnExplicitStrapPreference() throws {
        let (context, module) = try makeModule()
        defer { withExtendedLifetime(context) {} }
        let uploader = try module.uploader
        try uploader.configure(userId: UUID().uuidString, serverURL: "https://example.com", token: "test", headers: [:])
        defer { XCTAssertNoThrow(try uploader.disable()) }
        let peripheral = HistoryTestPeripheral()
        let otherPeripheral = HistoryTestPeripheral()
        let manager = module.connectionManager
        try manager.syncOnBleQueue {
            defer { module.watchdog.stop() }
            module.captureSuspended = false
            let command = CBMutableCharacteristic(type: CBUUID(string: "FD4B"), properties: .write,
                                                  value: nil, permissions: .writeable)
            let response = CBMutableCharacteristic(type: CBUUID(string: "FD4C"), properties: .notify,
                                                   value: nil, permissions: .readable)
            func ready(_ strap: HistoryTestPeripheral) {
                manager.setConnectedPeripheral(strap)
                manager.setDiscoveredCharacteristics(cmdCharacteristic: command,
                                                     cmdResponseCharacteristic: response, dataCharacteristic: nil)
                manager.setState(.ready)
                module.publishReadyConnection(peripheralId: strap.identifier.uuidString, peripheralName: nil,
                                              wasStreaming: false, supportsFullHistory: true)
            }
            func disconnect(_ strap: HistoryTestPeripheral) {
                manager.setConnectedPeripheral(nil)
                manager.setState(.idle)
                module.connectionManagerDidDisconnect(manager, peripheralId: strap.identifier.uuidString, error: nil)
            }

            ready(peripheral)
            XCTAssertTrue(peripheral.writes.allSatisfy { $0[10] != 0x69 })
            try module.setFullHistoryRecordingEnabled(peripheralId: peripheral.identifier.uuidString, enabled: true)
            let enable = try XCTUnwrap(peripheral.writes.last)
            XCTAssertEqual(Array(enable[10..<16]), [0x69, 1, 1, 0, 0, 0])
            XCTAssertEqual(module.fullHistoryRecording.status, .waiting)
            module.connectionManager(manager, didReceiveCommandResponse: Self.recordingReply(to: enable, result: 1))
            XCTAssertEqual(module.fullHistoryRecording.status, .accepted)
            XCTAssertFalse(try uploader.isManagedHistoryEnabled(for: peripheral.identifier))

            disconnect(peripheral)
            ready(otherPeripheral)
            XCTAssertTrue(otherPeripheral.writes.allSatisfy { $0[10] != 0x69 })
            disconnect(otherPeripheral)
            ready(peripheral)
            XCTAssertEqual(peripheral.writes.filter { $0[10] == 0x69 }.count, 2)
            XCTAssertEqual(module.fullHistoryRecording.status, .waiting)
            disconnect(peripheral)
            try module.setFullHistoryRecordingEnabled(peripheralId: peripheral.identifier.uuidString, enabled: false)
            XCTAssertEqual(peripheral.writes.filter { $0[10] == 0x69 }.count, 2)
            XCTAssertEqual(try uploader.fullHistoryPreference(for: peripheral.identifier), .disablePending)

            ready(peripheral)
            let disable = try XCTUnwrap(peripheral.writes.last)
            XCTAssertEqual(Array(disable[10..<16]), [0x69, 1, 0, 0, 0, 0])
            module.connectionManager(manager, didReceiveCommandResponse: Self.recordingReply(to: disable, result: 1))
            XCTAssertEqual(module.fullHistoryRecording.status, .accepted)
            XCTAssertNil(try uploader.fullHistoryPreference(for: peripheral.identifier))
            disconnect(peripheral)
            ready(peripheral)
            XCTAssertEqual(peripheral.writes.filter { $0[10] == 0x69 }.count, 3)
        }
    }

    func testFailedNotificationCommitDoesNotAcknowledgeHistory() throws {
        try exerciseHistory(managed: true, storageAvailable: false)
    }

    func testFragmentedHistoryOnRestoredLinkVetoesManagedOffload() throws {
        try exerciseHistory(managed: true, storageAvailable: true, otherSyncDuringRestoration: true)
    }

    func testReconnectSummaryCountsPassiveBiometricAndHistoricalImuInNativeJournal() throws {
        let (context, module) = try makeModule()
        defer { withExtendedLifetime(context) {} }
        let uploader = try module.uploader
        try uploader.configure(userId: UUID().uuidString, serverURL: "https://example.com", token: "test", headers: [:])
        defer { XCTAssertNoThrow(try uploader.disable()) }
        let peripheral = HistoryTestPeripheral()
        let command = CBMutableCharacteristic(type: CBUUID(string: "FD4B"), properties: .write,
                                              value: nil, permissions: .writeable)
        let manager = module.connectionManager
        try manager.syncOnBleQueue {
            defer { module.watchdog.stop() }
            module.captureSuspended = false
            manager.setConnectedPeripheral(peripheral)
            manager.setDiscoveredCharacteristics(cmdCharacteristic: command, cmdResponseCharacteristic: nil,
                                                  dataCharacteristic: nil)
            manager.setState(.subscribing)
            manager.setState(.ready)
            module.publishReadyConnection(peripheralId: peripheral.identifier.uuidString, peripheralName: nil,
                                           wasStreaming: true, supportsManagedHistory: false)

            var record = Data([0x2F, 18, 0x80]) + Data(count: 109)
            var seconds = UInt32(Date().timeIntervalSince1970).littleEndian
            withUnsafeBytes(of: &seconds) { record.replaceSubrange(7..<11, with: $0) }
            var historicalImu = Data([0x34, 0]) + Data(count: 22)
            withUnsafeBytes(of: &seconds) { historicalImu.replaceSubrange(7..<11, with: $0) }
            historicalImu.append(contentsOf: [1, 0, 1, 0])
            historicalImu += Data(count: 12)
            module.connectionManager(manager, didReceiveData: Self.frame(record) + Self.frame(historicalImu))

            XCTAssertEqual(try uploader.sampleCount(stream: .sensorRecords), 2)
            XCTAssertEqual(try uploader.sampleCount(stream: .imu), 1)
            module.historyObserver.finish(reason: .deadline)
            let events = manager.connectionDiagnostics.payload["events"] as? [[String: Any]]
            let event = try XCTUnwrap(events?.last { $0["event"] as? String == "history_reconnect_summary" })
            let summary = try XCTUnwrap(event["historySummary"] as? [String: Any])
            XCTAssertEqual(event["reason"] as? String, "deadline")
            XCTAssertEqual(summary["managedHistorySupported"] as? Bool, false)
            XCTAssertEqual(summary["historyRequestAttempted"] as? Bool, false)
            XCTAssertEqual(summary["biometricReplayFrameCount"] as? Int, 1)
            XCTAssertEqual(summary["historicalImuPacketCount"] as? Int, 1)
            XCTAssertEqual(summary["historicalImuDecodedSampleCount"] as? Int, 1)
            XCTAssertEqual(summary["historicalImuQueuedSampleCount"] as? Int, 1)
            XCTAssertNotNil(summary["historicalImuQueuedOldestTimestamp"] as? String)
            XCTAssertEqual(peripheral.writes.filter { $0[10] == 0x22 || $0[10] == 0x16 }.count, 0)
        }
    }

    /// A transfer arriving after the reconnect window (wasStreaming false, so no
    /// window was opened) still opens a bounded observed-transfer summary, and
    /// wire completion closes it only after the whole notification persisted.
    func testLateObservedTransferClosesOnWireCompletionInNativeJournal() throws {
        let (context, module) = try makeModule()
        defer { withExtendedLifetime(context) {} }
        let uploader = try module.uploader
        try uploader.configure(userId: UUID().uuidString, serverURL: "https://example.com", token: "test", headers: [:])
        defer { XCTAssertNoThrow(try uploader.disable()) }
        let peripheral = HistoryTestPeripheral()
        let command = CBMutableCharacteristic(type: CBUUID(string: "FD4B"), properties: .write,
                                              value: nil, permissions: .writeable)
        let manager = module.connectionManager
        try manager.syncOnBleQueue {
            defer { module.watchdog.stop() }
            module.captureSuspended = false
            manager.setConnectedPeripheral(peripheral)
            manager.setDiscoveredCharacteristics(cmdCharacteristic: command, cmdResponseCharacteristic: nil,
                                                  dataCharacteristic: nil)
            manager.setState(.subscribing)
            manager.setState(.ready)
            module.publishReadyConnection(peripheralId: peripheral.identifier.uuidString, peripheralName: nil,
                                           wasStreaming: false, supportsManagedHistory: false)
            XCTAssertFalse(module.historyObserver.isActive)

            var record = Data([0x2F, 18, 0x80]) + Data(count: 109)
            var seconds = UInt32(Date().timeIntervalSince1970).littleEndian
            withUnsafeBytes(of: &seconds) { record.replaceSubrange(7..<11, with: $0) }
            var historicalImu = Data([0x34, 0]) + Data(count: 22)
            withUnsafeBytes(of: &seconds) { historicalImu.replaceSubrange(7..<11, with: $0) }
            historicalImu.append(contentsOf: [1, 0, 1, 0])
            historicalImu += Data(count: 12)
            let start = Data([0x31, 0, 1]) + Data(count: 37)
            let complete = Data([0x31, 0, 3]) + Data(count: 4)
            // The frame after HISTORY_COMPLETE is in the same notification and
            // must count toward the wire-completed summary.
            module.connectionManager(
                manager,
                didReceiveData: Self.frame(start) + Self.frame(record) + Self.frame(historicalImu)
                    + Self.frame(complete) + Self.frame(record)
            )

            XCTAssertFalse(module.historyObserver.isActive)
            // Both R18 frames plus the raw 0x34 frame serialize as sensor records.
            XCTAssertEqual(try uploader.sampleCount(stream: .sensorRecords), 3)
            XCTAssertEqual(try uploader.sampleCount(stream: .imu), 1)
            let events = manager.connectionDiagnostics.payload["events"] as? [[String: Any]]
            let event = try XCTUnwrap(events?.last { $0["event"] as? String == "history_reconnect_summary" })
            let summary = try XCTUnwrap(event["historySummary"] as? [String: Any])
            XCTAssertEqual(event["reason"] as? String, "wireCompletion")
            XCTAssertEqual(summary["observationSource"] as? String, "observedTransfer")
            XCTAssertEqual(summary["observationEndReason"] as? String, "wireCompletion")
            XCTAssertEqual(summary["historyStartMarkerCount"] as? Int, 1)
            XCTAssertEqual(summary["historyEndMarkerCount"] as? Int, 0)
            XCTAssertEqual(summary["historyCompleteMarkerCount"] as? Int, 1)
            XCTAssertEqual(summary["biometricReplayFrameCount"] as? Int, 2)
            XCTAssertEqual(summary["historicalImuDecodedSampleCount"] as? Int, 1)
            XCTAssertEqual(summary["historicalImuQueuedSampleCount"] as? Int, 1)
            XCTAssertNotNil(summary["biometricRecordedOldestTimestamp"] as? String)
            XCTAssertNotNil(summary["historicalImuRecordedOldestTimestamp"] as? String)
            XCTAssertEqual(peripheral.writes.filter { $0[10] == 0x22 || $0[10] == 0x16 || $0[10] == 0x17 }.count, 0)
        }
    }

    /// History arriving before restored readiness opens an observed transfer;
    /// the later reconnect `begin()` must journal it with `.replacement`
    /// instead of discarding the already-committed samples.
    func testPreReadyHistoryIsReplacementFinishedWhenReconnectWindowBegins() throws {
        let (context, module) = try makeModule()
        defer { withExtendedLifetime(context) {} }
        let uploader = try module.uploader
        try uploader.configure(userId: UUID().uuidString, serverURL: "https://example.com", token: "test", headers: [:])
        defer { XCTAssertNoThrow(try uploader.disable()) }
        let peripheral = HistoryTestPeripheral()
        let command = CBMutableCharacteristic(type: CBUUID(string: "FD4B"), properties: .write,
                                              value: nil, permissions: .writeable)
        let manager = module.connectionManager
        try manager.syncOnBleQueue {
            defer { module.watchdog.stop() }
            module.captureSuspended = false
            manager.setConnectedPeripheral(peripheral)
            manager.setDiscoveredCharacteristics(cmdCharacteristic: command, cmdResponseCharacteristic: nil,
                                                  dataCharacteristic: nil)
            manager.setState(.subscribing)
            // Samples arrive while still subscribing, before restored
            // readiness: no reconnect window is open yet.
            XCTAssertFalse(module.historyObserver.isActive)

            var record = Data([0x2F, 18, 0x80]) + Data(count: 109)
            var seconds = UInt32(Date().timeIntervalSince1970).littleEndian
            withUnsafeBytes(of: &seconds) { record.replaceSubrange(7..<11, with: $0) }
            var historicalImu = Data([0x34, 0]) + Data(count: 22)
            withUnsafeBytes(of: &seconds) { historicalImu.replaceSubrange(7..<11, with: $0) }
            historicalImu.append(contentsOf: [1, 0, 1, 0])
            historicalImu += Data(count: 12)
            module.connectionManager(manager, didReceiveData: Self.frame(record) + Self.frame(historicalImu))

            XCTAssertTrue(module.historyObserver.isActive)
            XCTAssertEqual(try uploader.sampleCount(stream: .sensorRecords), 2)
            XCTAssertEqual(try uploader.sampleCount(stream: .imu), 1)

            manager.setState(.ready)
            // Restored readiness arrives: opening the reconnect window
            // journals the observed transfer as replaced, committed data intact.
            module.publishReadyConnection(peripheralId: peripheral.identifier.uuidString, peripheralName: nil,
                                          wasStreaming: true, supportsManagedHistory: false)
            XCTAssertTrue(module.historyObserver.isActive)
            XCTAssertEqual(try uploader.sampleCount(stream: .sensorRecords), 2)
            XCTAssertEqual(try uploader.sampleCount(stream: .imu), 1)

            func summaries() throws -> [[String: Any]] {
                let events = manager.connectionDiagnostics.payload["events"] as? [[String: Any]] ?? []
                return try events.filter {
                    $0["event"] as? String == "history_reconnect_summary"
                        && $0["peripheralId"] as? String == peripheral.identifier.uuidString
                }
                .map { try XCTUnwrap($0["historySummary"] as? [String: Any]) }
            }
            let summariesAfterReady = try summaries()
            XCTAssertEqual(summariesAfterReady.count, 1)
            let replaced = try XCTUnwrap(summariesAfterReady.first)
            XCTAssertEqual(replaced["observationSource"] as? String, "observedTransfer")
            XCTAssertEqual(replaced["observationEndReason"] as? String, "replacement")
            XCTAssertEqual(replaced["biometricReplayFrameCount"] as? Int, 1)
            XCTAssertEqual(replaced["historicalImuDecodedSampleCount"] as? Int, 1)
            XCTAssertEqual(replaced["historicalImuQueuedSampleCount"] as? Int, 1)

            module.historyObserver.finish(reason: .deadline)
            let summariesAfterReconnect = try summaries()
            XCTAssertEqual(summariesAfterReconnect.count, 2)
            let reconnect = try XCTUnwrap(summariesAfterReconnect.last)
            XCTAssertEqual(reconnect["observationSource"] as? String, "reconnectWindow")
            XCTAssertEqual(reconnect["biometricReplayFrameCount"] as? Int, 0)
            XCTAssertEqual(reconnect["historicalImuPacketCount"] as? Int, 0)
        }
    }

    func testExplicitDisconnectFinishesReconnectObservation() async throws {
        let (context, module) = try makeModule()
        let manager = module.connectionManager
        let peripheral = HistoryTestPeripheral()
        manager.syncOnBleQueue {
            manager.setConnectedPeripheral(peripheral)
            manager.setState(.ready)
            module.historyObserver.begin(managedHistorySupported: true, managedHistoryEnabled: true) {
                (true, .unresolved)
            }
        }
        defer { manager.syncOnBleQueue { module.historyObserver.reset() } }

        let runtime = try context.runtime
        try await runtime.execute {
            _ = try runtime.eval("expo.modules.WhoopBle.disconnect()")
        }

        try manager.syncOnBleQueue {
            XCTAssertFalse(module.historyObserver.isActive)
            let events = try XCTUnwrap(manager.connectionDiagnostics.payload["events"] as? [[String: Any]])
            let event = try XCTUnwrap(events.last {
                $0["event"] as? String == "history_reconnect_summary"
                    && $0["peripheralId"] as? String == peripheral.identifier.uuidString
            })
            XCTAssertEqual(event["reason"] as? String, "disconnect")
        }
    }

    func testDisablingUploadsRemovesRetainedHistorySummaries() throws {
        let (context, module) = try makeModule()
        defer { withExtendedLifetime(context) {} }
        let manager = module.connectionManager
        try manager.syncOnBleQueue {
            manager.recordConnectionEvent("connect_requested", reason: "keep")
            manager.recordConnectionEvent(
                "history_reconnect_summary", reason: "deadline",
                historySummary: ["windowStartedAt": "2026-12-01T00:00:00.000Z"]
            )
            let events = manager.connectionDiagnostics.payload["events"] as? [[String: Any]]
            XCTAssertTrue(events?.contains { $0["event"] as? String == "history_reconnect_summary" } == true)
        }

        try module.disableUploads()

        try manager.syncOnBleQueue {
            let events = try XCTUnwrap(manager.connectionDiagnostics.payload["events"] as? [[String: Any]])
            XCTAssertTrue(events.contains { $0["reason"] as? String == "keep" })
            XCTAssertFalse(events.contains { $0["historySummary"] != nil })
        }
    }

    private func exerciseHistory(
        managed: Bool, storageAvailable: Bool, otherSyncDuringRestoration: Bool = false,
        historicalLayouts: [UInt8] = [18]
    ) throws {
        let (context, module) = try makeModule()
        defer { withExtendedLifetime(context) {} }
        let uploader = try module.uploader
        try uploader.configure(userId: UUID().uuidString, serverURL: "https://example.com", token: "test", headers: [:])
        defer { XCTAssertNoThrow(try uploader.disable()) }
        let peripheral = HistoryTestPeripheral()
        let command = CBMutableCharacteristic(type: CBUUID(string: "FD4B"), properties: .write,
                                              value: nil, permissions: .writeable)
        if managed { try uploader.setManagedHistoryEnabled(true, for: peripheral.identifier) }
        let expectedImu = historicalLayouts.contains(21) ? 100 : 0
        peripheral.onWrite = { data in
            if data[10] == 0x17 {
                XCTAssertEqual(try? uploader.sampleCount(stream: .sensorRecords), historicalLayouts.count)
                XCTAssertEqual(try? uploader.sampleCount(stream: .imu), expectedImu)
            }
        }

        let manager = module.connectionManager
        let start = Self.frame(Data([0x31, 0, 1]) + Data(count: 37))
        let splitIndex = 17
        let expectedToRequest = managed && !otherSyncDuringRestoration
        try manager.syncOnBleQueue {
            defer { module.watchdog.stop() }
            module.captureSuspended = false
            if otherSyncDuringRestoration {
                manager.handleRestoration([peripheral])
                module.connectionManager(manager, didReceiveData: start.prefix(splitIndex))
            } else {
                manager.setConnectedPeripheral(peripheral)
            }
            manager.setDiscoveredCharacteristics(cmdCharacteristic: command, cmdResponseCharacteristic: nil,
                                                 dataCharacteristic: nil)
            manager.setState(.subscribing)
            manager.setState(.ready)
            module.publishReadyConnection(peripheralId: peripheral.identifier.uuidString, peripheralName: nil,
                                          wasStreaming: true, supportsManagedHistory: true)

            if expectedToRequest {
                let range = try XCTUnwrap(peripheral.writes.first { $0[10] == 0x22 })
                let reply = Data([0x24, 0, 0x22, range[9], 1, 1]) + Data(count: 66)
                module.connectionManager(manager, didReceiveCommandResponse: Self.frame(reply))
                let request = try XCTUnwrap(peripheral.writes.first { $0[10] == 0x16 })
                module.connectionManager(manager, didReceiveCommandResponse: Self.frame(Data([0x24, 0, 0x16, request[9], 1, 0, 0, 0])))
            }

            if !storageAvailable { try uploader.disable() }
            let seconds = UInt32(Date().timeIntervalSince1970)
            let records = try historicalLayouts.reduce(into: Data()) { data, layout in
                data += try Self.historicalRecord(layout: layout, seconds: seconds)
            }
            var end = Data([0x31, 0, 2]) + Data(count: 21)
            end[9] = UInt8(historicalLayouts.count)
            end[13] = 4 // A normal, nonempty trim cursor.
            let nextData = otherSyncDuringRestoration ? start.dropFirst(splitIndex) : start
            module.connectionManager(manager, didReceiveData: nextData + records + Self.frame(end))

            let historyCommands = peripheral.writes.map { $0[10] }.filter { [0x16, 0x17, 0x22].contains($0) }
            XCTAssertEqual(historyCommands, expectedToRequest ? (storageAvailable ? [0x22, 0x16, 0x17] : [0x22, 0x16]) : [])
            XCTAssertEqual(try uploader.sampleCount(stream: .sensorRecords), storageAvailable ? historicalLayouts.count : 0)
            XCTAssertEqual(try uploader.sampleCount(stream: .imu), storageAvailable ? expectedImu : 0)
        }
    }

    private static func historicalRecord(layout: UInt8, seconds: UInt32) throws -> Data {
        let bodyLength = try XCTUnwrap([18: 112, 21: 1232, 26: 76][Int(layout)])
        var body = Data([0x2F, layout, 0x80]) + Data(count: bodyLength - 3)
        // In the capture R18 and R21 share an index and R26 may carry an earlier one.
        body[3] = layout == 26 ? 1 : 2
        var recordedAt = seconds.littleEndian
        withUnsafeBytes(of: &recordedAt) { body.replaceSubrange(7..<11, with: $0) }
        if layout == 21 {
            body[16] = 100
            body[622] = 100
        }
        return frame(body)
    }

    private static func recordingReply(to request: Data, result: UInt8) -> Data {
        frame(Data([0x24, 0x36, 0x69, request[9], result, request[12], 0, 0]))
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

private final class HistoryTestPeripheral: WhoopBlePeripheralConnection {
    let identifier = UUID()
    var name: String? { nil }
    var state: CBPeripheralState { .connected }
    var delegate: CBPeripheralDelegate?
    var services: [CBService]? { nil }
    var notificationSource: AnyObject { self }
    var writes: [Data] = []
    var onWrite: ((Data) -> Void)?

    func connect() {}
    func cancelConnection() {}
    func discoverServices(_ serviceUUIDs: [CBUUID]?) {}
    func discoverCharacteristics(_ characteristicUUIDs: [CBUUID]?, for service: CBService) {}
    func setNotifyValue(_ enabled: Bool, for characteristic: CBCharacteristic) {}
    func readValue(for characteristic: CBCharacteristic) {}
    func writeValue(_ data: Data, for characteristic: CBCharacteristic, type: CBCharacteristicWriteType) {
        XCTAssertEqual(type, .withResponse)
        writes.append(data)
        onWrite?(data)
    }
}
