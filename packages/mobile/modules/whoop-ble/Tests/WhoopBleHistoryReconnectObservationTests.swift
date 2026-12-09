import XCTest
@testable import WhoopBLE

final class WhoopBleHistoryReconnectObservationTests: XCTestCase {
    private final class Clock {
        var current = Date(timeIntervalSince1970: 1_796_083_200)
        func now() -> Date { current }
        func advance(_ seconds: TimeInterval) { current = current.addingTimeInterval(seconds) }
    }

    private final class Timers {
        var pending: [(fire: () -> Void, cancelled: Bool)] = []

        func schedule(fire: @escaping () -> Void) -> WhoopBleHistoryReconnectObserver.DeadlineTimer {
            pending.append((fire: fire, cancelled: false))
            let index = pending.count - 1
            return { self.pending[index].cancelled = true }
        }

        func fireFirst() {
            guard let entry = pending.first else { return XCTFail("No deadline timer scheduled") }
            entry.fire()
        }

        func fireLast() {
            guard let entry = pending.last else { return XCTFail("No deadline timer scheduled") }
            entry.fire()
        }
    }

    func testDeadlineEmitsOneBoundedSummaryAndLateFinishIsIgnored() throws {
        let clock = Clock()
        let timers = Timers()
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: clock.now,
            schedule: { _, fire in timers.schedule(fire: fire) },
            publish: { summaries.append($0) }
        )
        observer.begin(managedHistorySupported: true, managedHistoryEnabled: true) {
            (true, .completed)
        }
        recordObserved(observer, r18Frame(timestamp: 1_796_083_200), r18SourceTime: 1_796_083_200)
        recordHistoricalImu(observer, count: 3)
        observer.recordAppend(WhoopBleHistoricalAppendResult(
            queuedSampleCount: 2,
            oldestTime: 1_796_083_201, newestTime: 1_796_083_203,
            oldestTimestamp: "2026-12-01T00:00:01.000Z",
            newestTimestamp: "2026-12-01T00:00:03.000Z"
        ))
        clock.advance(120)
        timers.fireFirst()
        observer.finish(reason: .disconnect)

        XCTAssertEqual(timers.pending.map(\.cancelled), [true])
        XCTAssertEqual(summaries.count, 1)
        let summary = try XCTUnwrap(summaries.first)
        XCTAssertEqual(summary.windowStartedAt, clock.current.addingTimeInterval(-120))
        XCTAssertEqual(summary.durationMs, 120_000)
        XCTAssertEqual(summary.endReason, .deadline)
        XCTAssertTrue(summary.managedHistorySupported)
        XCTAssertTrue(summary.managedHistoryEnabled)
        XCTAssertTrue(summary.historyRequestAttempted)
        XCTAssertEqual(summary.replayTerminalStatus, .completed)
        XCTAssertEqual(summary.biometricReplayFrameCount, 1)
        XCTAssertEqual(summary.historicalImuPacketCount, 1)
        XCTAssertEqual(summary.historicalImuDecodedSampleCount, 3)
        XCTAssertEqual(summary.historicalImuQueuedSampleCount, 2)
        XCTAssertEqual(summary.historicalImuQueuedOldestTimestamp, "2026-12-01T00:00:01.000Z")
        XCTAssertEqual(summary.historicalImuQueuedNewestTimestamp, "2026-12-01T00:00:03.000Z")
        XCTAssertEqual(summary.observationSource, .reconnectWindow)
    }

    func testStaleTimerCannotCloseNewerWindowOrExtendPastDeadline() throws {
        let clock = Clock()
        let timers = Timers()
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: clock.now,
            schedule: { _, fire in timers.schedule(fire: fire) },
            publish: { summaries.append($0) }
        )
        observer.begin(managedHistorySupported: false, managedHistoryEnabled: false) { (false, .unresolved) }
        clock.advance(60)
        observer.begin(managedHistorySupported: true, managedHistoryEnabled: false) {
            (true, .unresolved)
        }
        recordHistoricalImu(observer, count: 4)
        XCTAssertEqual(timers.pending.map(\.cancelled), [true, false])
        timers.fireFirst() // Simulate delivery of the cancelled callback.

        XCTAssertTrue(summaries.isEmpty)
        XCTAssertTrue(observer.isActive)

        clock.advance(140) // 200 s after the first window, 140 s after the second.
        timers.fireLast()

        XCTAssertEqual(summaries.count, 1)
        let summary = try XCTUnwrap(summaries.first)
        XCTAssertEqual(summary.durationMs, 120_000, "A late timer must clamp to the original deadline")
        XCTAssertEqual(summary.windowEndedAt, summary.windowStartedAt.addingTimeInterval(120))
        XCTAssertTrue(summary.managedHistorySupported)
        XCTAssertFalse(summary.managedHistoryEnabled)
        XCTAssertEqual(summary.historicalImuDecodedSampleCount, 4)
        XCTAssertEqual(summary.historicalImuPacketCount, 1)
    }

    func testInputAfterDeadlineClosesWindowBeforeItIsCounted() throws {
        let clock = Clock()
        let timers = Timers()
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: clock.now,
            schedule: { _, fire in timers.schedule(fire: fire) },
            publish: { summaries.append($0) }
        )
        observer.begin(managedHistorySupported: true, managedHistoryEnabled: true) { (true, .unresolved) }
        recordHistoricalImu(observer, count: 2)
        clock.advance(121) // Past the deadline, but the native timer has not fired yet.
        observer.closeIfExpired()
        // Through the production path this frame cannot count toward the closed
        // window; as valid late historical activity it opens a fresh observed
        // transfer instead (covered as its own summary below).
        recordHistoricalImu(observer, count: 5)
        observer.recordAppend(WhoopBleHistoricalAppendResult(
            queuedSampleCount: 9, oldestTime: 1_796_083_210, newestTime: 1_796_083_211,
            oldestTimestamp: "2026-12-01T00:00:10.000Z", newestTimestamp: "2026-12-01T00:00:11.000Z"
        ))
        XCTAssertEqual(timers.pending.map(\.cancelled), [true, false])
        XCTAssertEqual(summaries.count, 1)
        XCTAssertTrue(observer.isActive)

        let summary = try XCTUnwrap(summaries.first)
        XCTAssertEqual(summary.durationMs, 120_000)
        XCTAssertEqual(summary.endReason, .deadline)
        XCTAssertEqual(summary.historicalImuPacketCount, 1)
        XCTAssertEqual(summary.historicalImuDecodedSampleCount, 2)
        XCTAssertEqual(summary.historicalImuQueuedSampleCount, 0)

        observer.finish(reason: .disconnect)
        XCTAssertEqual(summaries.count, 2)
        let late = try XCTUnwrap(summaries.last)
        XCTAssertEqual(late.observationSource, .observedTransfer)
        XCTAssertEqual(late.historicalImuPacketCount, 1)
        XCTAssertEqual(late.historicalImuDecodedSampleCount, 5)
        XCTAssertEqual(late.historicalImuQueuedSampleCount, 9)
    }

    func testCommandBoundaryClosesExpiredWindowWithoutDoublePublish() throws {
        let clock = Clock()
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: clock.now,
            schedule: { _, _ in {} },
            publish: { summaries.append($0) }
        )
        observer.begin(managedHistorySupported: false, managedHistoryEnabled: false) { (false, .unresolved) }
        clock.advance(120)
        observer.closeIfExpired()
        observer.finish(reason: .disconnect)

        XCTAssertEqual(summaries.count, 1)
        XCTAssertEqual(try XCTUnwrap(summaries.first).endReason, .deadline)
        XCTAssertFalse(observer.isActive)
    }

    func testZeroHistoryStillReportsIncompleteObservation() throws {
        let clock = Clock()
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: clock.now,
            schedule: { _, _ in {} },
            publish: { summaries.append($0) }
        )
        observer.begin(managedHistorySupported: true, managedHistoryEnabled: false) {
            (false, .unresolved)
        }
        observer.finish(reason: .deadline)

        let summary = try XCTUnwrap(summaries.first)
        XCTAssertFalse(summary.historyRequestAttempted)
        XCTAssertEqual(summary.replayTerminalStatus, .unresolved)
        XCTAssertEqual(summary.biometricReplayFrameCount, 0)
        XCTAssertEqual(summary.historicalImuPacketCount, 0)
        XCTAssertEqual(summary.historicalImuDecodedSampleCount, 0)
        XCTAssertEqual(summary.historicalImuQueuedSampleCount, 0)
        XCTAssertNil(summary.historicalImuQueuedOldestTimestamp)
        XCTAssertNil(summary.historicalImuQueuedNewestTimestamp)
    }

    func testLiveAndHistoricalSamplesKeepDistinctCounts() throws {
        let clock = Clock()
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: clock.now,
            schedule: { _, _ in {} },
            publish: { summaries.append($0) }
        )
        observer.begin(managedHistorySupported: true, managedHistoryEnabled: true) { (true, .completed) }
        recordObserved(observer, WhoopFrame(
            packetType: WhoopBleConstants.packetTypeRealtimeIMU, recordType: 0,
            dataTimestamp: 1_796_083_200, subSeconds: 0, payload: Data(count: 40),
            rawData: Data([0xAA, 1, 0, 0, 0, 0, 0, 0])
        ), samples: imuSamples(count: 2))
        recordHistoricalImu(observer, count: 2)
        observer.recordAppend(nil)
        observer.finish(reason: .disconnect)

        let summary = try XCTUnwrap(summaries.first)
        XCTAssertEqual(summary.historicalImuPacketCount, 1)
        XCTAssertEqual(summary.historicalImuDecodedSampleCount, 2)
        XCTAssertEqual(summary.historicalImuQueuedSampleCount, 0, "Failed staging must not claim acceptance")
        XCTAssertNil(summary.historicalImuQueuedOldestTimestamp)
    }

    func testCaptureFailureEndsWindowWithIndependentEndReason() throws {
        let clock = Clock()
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: clock.now,
            schedule: { _, _ in {} },
            publish: { summaries.append($0) }
        )
        observer.begin(managedHistorySupported: true, managedHistoryEnabled: true) { (true, .failed) }
        observer.finish(reason: .captureFailure)

        let summary = try XCTUnwrap(summaries.first)
        XCTAssertEqual(summary.endReason, .captureFailure)
        XCTAssertEqual(summary.replayTerminalStatus, .failed)
    }

    func testAccountResetDropsInFlightWindowAndNextBeginStartsFresh() throws {
        let clock = Clock()
        let timers = Timers()
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: clock.now,
            schedule: { _, fire in timers.schedule(fire: fire) },
            publish: { summaries.append($0) }
        )
        observer.begin(managedHistorySupported: true, managedHistoryEnabled: true) { (true, .completed) }
        recordHistoricalImu(observer, count: 9)
        observer.reset()
        XCTAssertFalse(observer.isActive)
        XCTAssertTrue(summaries.isEmpty)
        XCTAssertEqual(timers.pending.map(\.cancelled), [true])

        observer.begin(managedHistorySupported: true, managedHistoryEnabled: false) { (false, .unresolved) }
        observer.finish(reason: .deadline)
        XCTAssertEqual(summaries.count, 1)
        XCTAssertEqual(try XCTUnwrap(summaries.first).historicalImuDecodedSampleCount, 0)
    }

    func testJournalPayloadContainsOnlyBoundedMetadataScalars() throws {
        let clock = Clock()
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: clock.now,
            schedule: { _, _ in {} },
            publish: { summaries.append($0) }
        )
        observer.begin(managedHistorySupported: true, managedHistoryEnabled: true) { (true, .completed) }
        recordHistoricalImu(observer, count: 1)
        observer.recordAppend(WhoopBleHistoricalAppendResult(
            queuedSampleCount: 1,
            oldestTime: 1_796_083_201, newestTime: 1_796_083_201,
            oldestTimestamp: "2026-12-01T00:00:01.000Z",
            newestTimestamp: "2026-12-01T00:00:01.000Z"
        ))
        observer.finish(reason: .deadline)

        let payload = try XCTUnwrap(summaries.first).journalPayload
        XCTAssertEqual(payload["observationEndReason"] as? String, "deadline")
        XCTAssertEqual(payload["historyRequestAttempted"] as? Bool, true)
        XCTAssertEqual(payload["historicalImuQueuedSampleCount"] as? Int, 1)
        XCTAssertTrue(payload.values.allSatisfy { value in
            value is String || value is Bool || value is Int || value is NSNull
        })
        XCTAssertFalse(String(describing: payload).contains("accelerometer"))
    }

    func testZeroImuSummaryCanBePersistedAndReopened() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: Date.init, schedule: { _, _ in {} }, publish: { summaries.append($0) }
        )
        observer.begin(managedHistorySupported: true, managedHistoryEnabled: true) { (true, .completed) }
        observer.finish(reason: .deadline)
        let payload = try XCTUnwrap(summaries.first).journalPayload
        guard PropertyListSerialization.propertyList(payload, isValidFor: .binary) else {
            return XCTFail("The summary cannot be persisted in UserDefaults")
        }
        WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults).record(
            event: "history_reconnect_summary", connectionState: "streaming",
            centralState: "poweredOn", reconnectIntent: true, historySummary: payload
        )
        let reopened = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        let events = try XCTUnwrap(reopened.payload["events"] as? [[String: Any]])
        let summary = try XCTUnwrap(events.first?["historySummary"] as? [String: Any])
        XCTAssertEqual(summary["historicalImuQueuedSampleCount"] as? Int, 0)
        XCTAssertNil(summary["historicalImuQueuedOldestTimestamp"])
        XCTAssertNil(summary["historicalImuQueuedNewestTimestamp"])
    }

    // MARK: - Late observed transfers

    private final class SummaryBox {
        var values: [WhoopBleHistoryReconnectSummary] = []
    }

    private func makeObserver(
        clock: Clock, timers: Timers, box: SummaryBox
    ) -> WhoopBleHistoryReconnectObserver {
        WhoopBleHistoryReconnectObserver(
            now: clock.now,
            schedule: { _, fire in timers.schedule(fire: fire) },
            publish: { box.values.append($0) }
        )
    }

    private func metadataFrame(marker: UInt8, payloadCount: Int) -> WhoopFrame {
        var payload = Data([WhoopBleConstants.packetTypeMetadata, 0, marker])
        payload.append(Data(count: max(0, payloadCount - payload.count)))
        return WhoopFrame(
            packetType: WhoopBleConstants.packetTypeMetadata, recordType: 0,
            dataTimestamp: 0, subSeconds: 0, payload: payload,
            rawData: Data([0xAA, 1, 0, 0, 0, 0, 0, 0])
        )
    }

    private func r18Frame(timestamp: UInt32, marker: UInt8 = 0x80) -> WhoopFrame {
        var payload = Data([WhoopBleConstants.packetTypeHistoricalData, 18, marker])
        payload.append(Data(count: 109))
        var raw = Data(count: 124)
        raw[1] = 1
        return WhoopFrame(
            packetType: WhoopBleConstants.packetTypeHistoricalData, recordType: 18,
            dataTimestamp: timestamp, subSeconds: 0, payload: payload, rawData: raw
        )
    }

    private func imuSample(timestamp: UInt32, subSeconds: UInt16 = 0, index: Int = 0, in frame: Int = 1) -> WhoopImuSample {
        WhoopImuSample(
            timestampSeconds: timestamp, subSeconds: subSeconds, sampleIndex: index, samplesInFrame: frame,
            accelerometerX: 0, accelerometerY: 0, accelerometerZ: 0,
            gyroscopeX: 0, gyroscopeY: 0, gyroscopeZ: 0
        )
    }

    private func historicalImuFrame(
        timestamp: UInt32 = 1_796_083_200, subSeconds: UInt16 = 0, payloadCount: Int = 40
    ) -> WhoopFrame {
        WhoopFrame(
            packetType: WhoopBleConstants.packetTypeHistoricalIMU, recordType: 0,
            dataTimestamp: timestamp, subSeconds: subSeconds, payload: Data(count: payloadCount),
            rawData: Data([0xAA, 1, 0, 0, 0, 0, 0, 0])
        )
    }

    private func imuSamples(count: Int, timestamp: UInt32 = 1_796_083_200) -> [WhoopImuSample] {
        (0..<count).map { imuSample(timestamp: timestamp, index: $0, in: max(count, 1)) }
    }

    private func recordObserved(
        _ observer: WhoopBleHistoryReconnectObserver, _ frame: WhoopFrame,
        samples: [WhoopImuSample] = [], r18SourceTime: TimeInterval? = nil
    ) {
        observer.recordObservedFrame(
            frame,
            isBiometricR18: WhoopBleSensorRecord.hasCapturedR18Layout(frame),
            r18SourceTime: r18SourceTime,
            historicalImuSamples: samples,
            context: WhoopBleHistoryObservationContext(
                managedHistorySupported: true,
                managedHistoryEnabled: false,
                receivedAt: Date(timeIntervalSince1970: 1_900_000_000),
                status: { (false, .unresolved) }
            )
        )
    }

    private func recordHistoricalImu(_ observer: WhoopBleHistoryReconnectObserver, count: Int) {
        recordObserved(observer, historicalImuFrame(), samples: imuSamples(count: count))
    }
}
