import XCTest
@testable import WhoopBLE

final class WhoopBleConnectionDiagnosticsTests: XCTestCase {
    func testPeripheralIdentifiersAreCanonicalUUIDsAndInvalidTextIsNeverPersisted() throws {
        let defaults = UserDefaults(suiteName: UUID().uuidString)!
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        let identifier = "aBcDeF01-2345-4678-9aBc-dEf012345678"
        journal.record(event: "connect_requested", connectionState: "idle", centralState: "unknown",
                       reconnectIntent: false, peripheralId: "private-credential")
        journal.record(event: "connect_requested", connectionState: "idle", centralState: "unknown",
                       reconnectIntent: false, peripheralId: identifier)

        let events = try XCTUnwrap(journal.payload["events"] as? [[String: Any]])
        XCTAssertNil(events.first?["peripheralId"])
        XCTAssertEqual(events.last?["peripheralId"] as? String, "ABCDEF01-2345-4678-9ABC-DEF012345678")
        XCTAssertFalse(String(describing: defaults.dictionaryRepresentation()).contains("private-credential"))
        let recreated = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        let retained = try XCTUnwrap(recreated.payload["events"] as? [[String: Any]])
        XCTAssertNil(retained.first?["peripheralId"])
        XCTAssertEqual(retained.last?["peripheralId"] as? String, "ABCDEF01-2345-4678-9ABC-DEF012345678")
    }

    func testEventsSurviveRecreationWithStableIdentityAndNativeOccurrenceTime() throws {
        let defaults = UserDefaults(suiteName: UUID().uuidString)!
        let date = Date(timeIntervalSince1970: 1_792_800_000)
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults, now: { date })
        journal.record(event: "disconnected", connectionState: "streaming", centralState: "poweredOn",
                       reconnectIntent: true, peripheralId: "11111111-1111-4111-8111-111111111111", error: NSError(
                        domain: "CBErrorDomain", code: 6,
                        userInfo: [NSLocalizedDescriptionKey: "Connection timed out", "payload": "private"]
                       ))
        let original = try XCTUnwrap((journal.payload["events"] as? [[String: Any]])?.first)
        let recreated = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        let replay = try XCTUnwrap((recreated.payload["events"] as? [[String: Any]])?.first)
        XCTAssertEqual(replay["eventId"] as? String, original["eventId"] as? String)
        XCTAssertNotNil(UUID(uuidString: try XCTUnwrap(replay["nativeSessionId"] as? String)))
        XCTAssertEqual(replay["processId"] as? Int, Int(ProcessInfo.processInfo.processIdentifier))
        XCTAssertEqual(replay["occurredAt"] as? String, "2026-10-24T00:00:00.000Z")
        XCTAssertEqual(replay["errorDomain"] as? String, "CBErrorDomain")
        XCTAssertEqual(replay["errorCode"] as? Int, 6)
        XCTAssertEqual(replay["errorDescription"] as? String, "Connection timed out")
        XCTAssertFalse(String(describing: recreated.payload).contains("private"))
        XCTAssertEqual((recreated.payload["events"] as? [[String: Any]])?.count, 1)
    }

    func testHistorySummariesAreRemovedSelectivelyWithoutDroppingConnectionEvents() throws {
        let defaults = UserDefaults(suiteName: UUID().uuidString)!
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        journal.record(event: "connect_requested", connectionState: "idle", centralState: "poweredOn",
                       reconnectIntent: false, reason: "keep")
        journal.record(event: "history_reconnect_summary", connectionState: "streaming", centralState: "poweredOn",
                       reconnectIntent: true, historySummary: ["durationMs": 120_000])
        journal.record(event: "disconnected", connectionState: "idle", centralState: "poweredOn",
                       reconnectIntent: true, reason: "keep-too")

        journal.removeHistorySummaries()

        let events = try XCTUnwrap(journal.payload["events"] as? [[String: Any]])
        XCTAssertEqual(events.count, 2)
        XCTAssertTrue(events.allSatisfy { $0["event"] as? String != "history_reconnect_summary" })
        XCTAssertEqual(events.map { $0["reason"] as? String }, ["keep", "keep-too"])
        let recreated = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        let retained = try XCTUnwrap(recreated.payload["events"] as? [[String: Any]])
        XCTAssertEqual(retained.count, 2)
        XCTAssertTrue(retained.allSatisfy { $0["historySummary"] == nil })
    }

    func testHistoryIsBoundedAndReadsDoNotConsumeIt() {
        let defaults = UserDefaults(suiteName: UUID().uuidString)!
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        for index in 0..<67 {
            journal.record(event: "central_state", connectionState: "idle", centralState: "poweredOff",
                           reconnectIntent: false, reason: String(index))
        }
        let events = journal.payload["events"] as? [[String: Any]]
        XCTAssertEqual(events?.count, 64)
        XCTAssertEqual(events?.first?["reason"] as? String, "3")
        XCTAssertEqual(journal.payload["overflowCount"] as? Int, 3)
        let recreated = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        XCTAssertEqual((recreated.payload["events"] as? [[String: Any]])?.count, 64)
        XCTAssertEqual(recreated.payload["overflowCount"] as? Int, 3)
        journal.clear()
        let cleared = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        XCTAssertEqual((cleared.payload["events"] as? [[String: Any]])?.count, 0)
        XCTAssertEqual(cleared.payload["overflowCount"] as? Int, 0)
    }

    func testJournalRecordsReceiverAndNativeOccurrenceTimeForConnectionOutcomes() throws {
        let defaults = UserDefaults(suiteName: UUID().uuidString)!
        let date = Date(timeIntervalSince1970: 1_798_041_600)
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults, now: { date })
        journal.record(event: "connect_requested", connectionState: "connecting", centralState: "poweredOn",
                       reconnectIntent: true, reason: "explicit_connect")
        journal.record(event: "state_transition", connectionState: "ready", centralState: "poweredOn",
                       reconnectIntent: true, previousConnectionState: "subscribing")
        journal.record(event: "handshake_aborted", connectionState: "connecting", centralState: "poweredOn",
                       reconnectIntent: false, reason: "TIMEOUT")
        journal.record(event: "disconnected", connectionState: "idle", centralState: "poweredOn",
                       reconnectIntent: true)

        let events = try XCTUnwrap(journal.payload["events"] as? [[String: Any]])
        XCTAssertEqual(events.map { $0["event"] as? String }, [
            "connect_requested", "state_transition", "handshake_aborted", "disconnected",
        ])
        XCTAssertTrue(events.allSatisfy { $0["receiver"] as? String == "iphone" })
        XCTAssertTrue(events.allSatisfy { $0["occurredAt"] as? String == "2026-12-23T16:00:00.000Z" })
        XCTAssertFalse(String(describing: journal.payload).contains("accelerometer"))
        XCTAssertFalse(String(describing: journal.payload).contains("heartRate"))
    }

    func testCaptureKindSummariesAreRemovedWithHistorySummaries() throws {
        let defaults = UserDefaults(suiteName: UUID().uuidString)!
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        journal.record(event: "disconnected", connectionState: "idle", centralState: "poweredOn",
                       reconnectIntent: true, reason: "keep")
        journal.record(
            event: "capture_kind_summary", connectionState: "idle", centralState: "poweredOn",
            reconnectIntent: true, captureSummary: ["liveImuPacketCount": 4]
        )
        journal.record(event: "history_reconnect_summary", connectionState: "streaming",
                       centralState: "poweredOn", reconnectIntent: true,
                       historySummary: ["durationMs": 120_000])

        journal.removeHistorySummaries()

        let events = try XCTUnwrap(journal.payload["events"] as? [[String: Any]])
        XCTAssertEqual(events.map { $0["event"] as? String }, ["disconnected"])
        XCTAssertEqual(events.first?["reason"] as? String, "keep")
    }

    func testEmptyAndLiveOnlyCaptureSummariesRoundTripWithoutNSNullBounds() throws {
        let defaults = UserDefaults(suiteName: UUID().uuidString)!
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        let empty = WhoopBleCaptureDiagnostics()
        journal.record(
            event: "capture_kind_summary", connectionState: "idle", centralState: "poweredOn",
            reconnectIntent: false, captureSummary: empty.captureKindSummary
        )

        var liveOnly = WhoopBleCaptureDiagnostics()
        liveOnly.recordImuFrame(
            WhoopFrame(
                packetType: WhoopBleConstants.packetTypeRealtimeIMU, recordType: 0,
                dataTimestamp: 1_798_041_600, subSeconds: 0, payload: Data(count: 40),
                rawData: Data([0xAA, 1])
            ),
            samples: [
                WhoopImuSample(
                    timestampSeconds: 1_798_041_600, subSeconds: 0, sampleIndex: 0, samplesInFrame: 1,
                    accelerometerX: 0.1, accelerometerY: 0.2, accelerometerZ: 0.3,
                    gyroscopeX: 0.4, gyroscopeY: 0.5, gyroscopeZ: 0.6
                ),
            ],
            receivedAt: Date(timeIntervalSince1970: 1_798_041_600)
        )
        journal.record(
            event: "capture_kind_summary", connectionState: "idle", centralState: "poweredOn",
            reconnectIntent: false, captureSummary: liveOnly.captureKindSummary
        )

        let recreated = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        let events = try XCTUnwrap(recreated.payload["events"] as? [[String: Any]])
        XCTAssertEqual(events.count, 2)
        try assertCaptureSummaryHasNoNSNull(events[0]["captureSummary"])
        try assertCaptureSummaryHasNoNSNull(events[1]["captureSummary"])

        let emptySummary = try XCTUnwrap(events[0]["captureSummary"] as? [String: Any])
        XCTAssertEqual(emptySummary["liveImuPacketCount"] as? Int, 0)
        XCTAssertEqual(emptySummary["historicalImuPacketCount"] as? Int, 0)
        XCTAssertNil(emptySummary["liveImuSourceOldestAt"])
        XCTAssertNil(emptySummary["historicalImuReceiptNewestAt"])

        let liveSummary = try XCTUnwrap(events[1]["captureSummary"] as? [String: Any])
        XCTAssertEqual(liveSummary["liveImuPacketCount"] as? Int, 1)
        XCTAssertEqual(liveSummary["historicalImuPacketCount"] as? Int, 0)
        XCTAssertEqual(liveSummary["liveImuReceiptNewestAt"] as? String, "2026-12-23T16:00:00.000Z")
        XCTAssertNil(liveSummary["historicalImuSourceOldestAt"])
        XCTAssertNil(liveSummary["historicalImuReceiptOldestAt"])
        XCTAssertFalse(String(describing: defaults.dictionary(forKey: "com.dofek.whoop-ble.connection-diagnostics")).contains("NSNull"))
    }

    func testClearedCaptureSummariesDoNotReappearAfterLateDisconnectRecord() throws {
        let defaults = UserDefaults(suiteName: UUID().uuidString)!
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        journal.record(
            event: "capture_kind_summary", connectionState: "idle", centralState: "poweredOn",
            reconnectIntent: false, captureSummary: ["liveImuPacketCount": 4, "liveImuSampleCount": 40]
        )
        journal.removeHistorySummaries()
        journal.record(event: "disconnected", connectionState: "idle", centralState: "poweredOn",
                       reconnectIntent: false)

        let events = try XCTUnwrap(journal.payload["events"] as? [[String: Any]])
        XCTAssertEqual(events.map { $0["event"] as? String }, ["disconnected"])
        XCTAssertTrue(events.allSatisfy { $0["captureSummary"] == nil })
        let recreated = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        let retained = try XCTUnwrap(recreated.payload["events"] as? [[String: Any]])
        XCTAssertEqual(retained.map { $0["event"] as? String }, ["disconnected"])
    }

    private func assertCaptureSummaryHasNoNSNull(_ value: Any?) throws {
        let summary = try XCTUnwrap(value as? [String: Any])
        XCTAssertFalse(summary.values.contains { $0 is NSNull })
        for nested in summary.values {
            if let dictionary = nested as? [String: Any] {
                XCTAssertFalse(dictionary.values.contains { $0 is NSNull })
            }
        }
    }
}
