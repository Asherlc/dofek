import XCTest
@testable import WhoopBLE

final class WhoopBleHistoryObservedTransferTests: XCTestCase {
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

    private final class SummaryBox {
        var values: [WhoopBleHistoryReconnectSummary] = []
    }

    private func makeObserver(
        clock: Clock, timers: Timers, box: SummaryBox, erasureCutoff: TimeInterval? = nil
    ) -> WhoopBleHistoryReconnectObserver {
        WhoopBleHistoryReconnectObserver(
            now: clock.now,
            schedule: { _, fire in timers.schedule(fire: fire) },
            publish: { box.values.append($0) },
            deviceErasureCutoff: { erasureCutoff }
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
        samples: [WhoopImuSample] = [], r18SourceTime: TimeInterval? = nil,
        receivedAt: Date = Date(timeIntervalSince1970: 1_900_000_000)
    ) {
        observer.recordObservedFrame(
            frame,
            isBiometricR18: WhoopBleSensorRecord.hasCapturedR18Layout(frame),
            r18SourceTime: r18SourceTime,
            historicalImuSamples: samples,
            context: WhoopBleHistoryObservationContext(
                managedHistorySupported: true,
                managedHistoryEnabled: false,
                receivedAt: receivedAt,
                status: { (false, .unresolved) }
            )
        )
    }

    private func recordHistoricalImu(_ observer: WhoopBleHistoryReconnectObserver, count: Int) {
        recordObserved(observer, historicalImuFrame(), samples: imuSamples(count: count))
    }

    func testLateValidHistoricalActivityOpensObservedTransferWithIndependentBounds() throws {
        let clock = Clock()
        let timers = Timers()
        let box = SummaryBox()
        let observer = makeObserver(clock: clock, timers: timers, box: box)
        XCTAssertFalse(observer.isActive)

        // Reproduce a late transfer: decoded raw IMU arrives with no reconnect window open.
        let firstSamples = [
            imuSample(timestamp: 1_796_083_200, subSeconds: 16_384, index: 0, in: 2),
            imuSample(timestamp: 1_796_083_200, subSeconds: 16_384, index: 1, in: 2),
        ]
        recordObserved(observer, historicalImuFrame(timestamp: 1_796_083_200, subSeconds: 16_384), samples: firstSamples)
        XCTAssertTrue(observer.isActive)

        recordObserved(observer, metadataFrame(marker: 1, payloadCount: 44))
        recordObserved(observer, r18Frame(timestamp: 1_796_083_210), r18SourceTime: 1_796_083_210)
        recordObserved(observer, historicalImuFrame(timestamp: 1_796_083_300), samples: [imuSample(timestamp: 1_796_083_300)])
        recordObserved(observer, metadataFrame(marker: 2, payloadCount: 28))
        observer.recordAppend(WhoopBleHistoricalAppendResult(
            queuedSampleCount: 2,
            oldestTime: 1_796_083_250, newestTime: 1_796_083_260,
            oldestTimestamp: "2026-12-01T00:00:50.000Z", newestTimestamp: "2026-12-01T00:01:00.000Z"
        ))

        clock.advance(120)
        timers.fireFirst()
        observer.finish(reason: .disconnect)

        XCTAssertEqual(box.values.count, 1)
        let summary = try XCTUnwrap(box.values.first)
        XCTAssertEqual(summary.observationSource, .observedTransfer)
        XCTAssertEqual(summary.endReason, .deadline)
        XCTAssertEqual(summary.durationMs, 120_000)
        XCTAssertEqual(summary.historyStartMarkerCount, 1)
        XCTAssertEqual(summary.historyEndMarkerCount, 1)
        XCTAssertEqual(summary.historyCompleteMarkerCount, 0)
        XCTAssertEqual(summary.biometricReplayFrameCount, 1)
        XCTAssertEqual(summary.biometricRecordedOldestTimestamp, "2026-12-01T00:00:10.000Z")
        XCTAssertEqual(summary.biometricRecordedNewestTimestamp, "2026-12-01T00:00:10.000Z")
        XCTAssertEqual(summary.historicalImuPacketCount, 2)
        XCTAssertEqual(summary.historicalImuDecodedSampleCount, 3)
        XCTAssertEqual(summary.historicalImuRecordedOldestTimestamp, "2026-12-01T00:00:00.500Z")
        XCTAssertEqual(summary.historicalImuRecordedNewestTimestamp, "2026-12-01T00:01:40.000Z")
        XCTAssertEqual(summary.historicalImuQueuedSampleCount, 2)
        XCTAssertEqual(summary.historicalImuQueuedOldestTimestamp, "2026-12-01T00:00:50.000Z")
        XCTAssertEqual(summary.historicalImuQueuedNewestTimestamp, "2026-12-01T00:01:00.000Z")

        let payload = summary.journalPayload
        XCTAssertEqual(payload["observationSource"] as? String, "observedTransfer")
        XCTAssertEqual(payload["historyStartMarkerCount"] as? Int, 1)
        XCTAssertEqual(payload["biometricRecordedOldestTimestamp"] as? String, "2026-12-01T00:00:10.000Z")
        XCTAssertEqual(payload["historicalImuRecordedNewestTimestamp"] as? String, "2026-12-01T00:01:40.000Z")
        XCTAssertTrue(payload.values.allSatisfy { value in
            value is String || value is Bool || value is Int || value is NSNull
        })
    }

    func testWireCompletionClosesObservedTransferOnlyAfterSameNotificationAppend() throws {
        let clock = Clock()
        let timers = Timers()
        let box = SummaryBox()
        let observer = makeObserver(clock: clock, timers: timers, box: box)

        recordObserved(observer, metadataFrame(marker: 1, payloadCount: 44))
        recordObserved(observer, metadataFrame(marker: 3, payloadCount: 7))
        // Frames after HISTORY_COMPLETE in the same notification still count.
        recordObserved(observer, r18Frame(timestamp: 1_796_083_205), r18SourceTime: 1_796_083_205)
        recordObserved(
            observer, historicalImuFrame(timestamp: 1_796_083_206),
            samples: [imuSample(timestamp: 1_796_083_206)]
        )
        // Recording the marker alone must not close before persistence appends land.
        XCTAssertTrue(box.values.isEmpty)
        XCTAssertTrue(observer.isActive)

        observer.recordAppend(WhoopBleHistoricalAppendResult(
            queuedSampleCount: 1,
            oldestTime: 1_796_083_206, newestTime: 1_796_083_206,
            oldestTimestamp: "2026-12-01T00:00:06.000Z", newestTimestamp: "2026-12-01T00:00:06.000Z"
        ))
        clock.advance(5)
        observer.closeOnWireCompletionIfObserved()

        XCTAssertEqual(box.values.count, 1)
        let summary = try XCTUnwrap(box.values.first)
        XCTAssertEqual(summary.observationSource, .observedTransfer)
        XCTAssertEqual(summary.endReason, .wireCompletion)
        XCTAssertEqual(summary.durationMs, 5_000)
        XCTAssertEqual(summary.historyCompleteMarkerCount, 1)
        XCTAssertEqual(summary.biometricReplayFrameCount, 1)
        XCTAssertEqual(summary.historicalImuDecodedSampleCount, 1)
        XCTAssertEqual(summary.historicalImuQueuedSampleCount, 1)
        XCTAssertFalse(observer.isActive)
    }

    func testWireCompletionDoesNotCloseReconnectWindowEarly() throws {
        let clock = Clock()
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: clock.now, schedule: { _, _ in {} }, publish: { summaries.append($0) }
        )
        observer.begin(managedHistorySupported: true, managedHistoryEnabled: true) { (true, .completed) }
        recordObserved(observer, metadataFrame(marker: 1, payloadCount: 44))
        recordObserved(observer, metadataFrame(marker: 3, payloadCount: 7))
        observer.closeOnWireCompletionIfObserved()

        XCTAssertTrue(summaries.isEmpty)
        XCTAssertTrue(observer.isActive)

        observer.finish(reason: .deadline)
        let summary = try XCTUnwrap(summaries.first)
        XCTAssertEqual(summary.observationSource, .reconnectWindow)
        XCTAssertEqual(summary.endReason, .deadline)
        XCTAssertEqual(summary.historyStartMarkerCount, 1)
        XCTAssertEqual(summary.historyCompleteMarkerCount, 1)
    }

    func testCompleteBeforeStartDoesNotWireCompleteObservedTransfer() throws {
        let clock = Clock()
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: clock.now, schedule: { _, _ in {} }, publish: { summaries.append($0) }
        )

        // HISTORY_COMPLETE opens the late window, but a start arriving afterward
        // in a later notification is not wire completion of that start.
        recordObserved(observer, metadataFrame(marker: 3, payloadCount: 7))
        recordObserved(observer, metadataFrame(marker: 1, payloadCount: 44))
        observer.closeOnWireCompletionIfObserved()

        XCTAssertTrue(summaries.isEmpty)
        XCTAssertTrue(observer.isActive)

        observer.finish(reason: .deadline)
        let summary = try XCTUnwrap(summaries.first)
        XCTAssertEqual(summary.endReason, .deadline)
        XCTAssertEqual(summary.historyStartMarkerCount, 1)
        XCTAssertEqual(summary.historyCompleteMarkerCount, 1)
    }

    func testInvalidAndLiveFramesDoNotOpenObservedTransfer() {
        let clock = Clock()
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: clock.now, schedule: { _, _ in {} }, publish: { summaries.append($0) }
        )

        recordObserved(observer, WhoopFrame(
            packetType: WhoopBleConstants.packetTypeRealtimeIMU, recordType: 0,
            dataTimestamp: 1_796_083_200, subSeconds: 0, payload: Data(count: 28),
            rawData: Data([0xAA, 1, 0, 0, 0, 0, 0, 0])
        ), samples: [imuSample(timestamp: 1_796_083_200)])
        recordObserved(observer, metadataFrame(marker: 1, payloadCount: 10)) // Wrong length for HISTORY_START.
        recordObserved(observer, metadataFrame(marker: 9, payloadCount: 44)) // Unknown marker kind.
        // Too short to carry the IMU stream header the decoder reads.
        recordObserved(observer, historicalImuFrame(payloadCount: 28), samples: [])
        // Right length, but no format-1 header.
        recordObserved(observer, WhoopFrame(
            packetType: WhoopBleConstants.packetTypeHistoricalIMU, recordType: 0,
            dataTimestamp: 1_796_083_200, subSeconds: 0, payload: Data(count: 40),
            rawData: Data([0xAA, 0, 0, 0, 0, 0, 0, 0])
        ), samples: [])
        recordObserved(observer, r18Frame(timestamp: 1_796_083_200, marker: 0), r18SourceTime: 1_796_083_200)

        XCTAssertFalse(observer.isActive)
        XCTAssertTrue(summaries.isEmpty)

        recordObserved(observer, r18Frame(timestamp: 1_796_083_200), r18SourceTime: 1_796_083_200)
        XCTAssertTrue(observer.isActive)
    }

    func testCorrectlyFramedHistoricalImuWithZeroDecodedSamplesOpensObservedTransfer() throws {
        let clock = Clock()
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: clock.now, schedule: { _, _ in {} }, publish: { summaries.append($0) }
        )

        // Stream framing is intact but the decoder yields nothing (e.g. zero
        // counts): the packet-versus-decoder gap must stay observable.
        recordObserved(observer, historicalImuFrame(), samples: [])
        XCTAssertTrue(observer.isActive)

        observer.finish(reason: .deadline)
        let summary = try XCTUnwrap(summaries.first)
        XCTAssertEqual(summary.observationSource, .observedTransfer)
        XCTAssertEqual(summary.historicalImuPacketCount, 1)
        XCTAssertEqual(summary.historicalImuDecodedSampleCount, 0)
        XCTAssertNil(summary.historicalImuRecordedOldestTimestamp)
        XCTAssertNil(summary.historicalImuRecordedNewestTimestamp)
    }

    func testRecordedBoundsRequirePositiveSourceSeconds() throws {
        let clock = Clock()
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: clock.now, schedule: { _, _ in {} }, publish: { summaries.append($0) }
        )
        observer.begin(managedHistorySupported: true, managedHistoryEnabled: true) { (true, .unresolved) }

        // Zero source seconds: fractions alone must never form a bound
        // (receipt time is not a substitute device clock).
        recordObserved(observer, r18Frame(timestamp: 0), r18SourceTime: 0.5)
        recordObserved(observer, historicalImuFrame(timestamp: 0), samples: [
            imuSample(timestamp: 0, subSeconds: 16_384),
            imuSample(timestamp: 1_796_083_210),
        ])
        observer.finish(reason: .disconnect)

        let summary = try XCTUnwrap(summaries.first)
        XCTAssertEqual(summary.biometricReplayFrameCount, 1)
        XCTAssertNil(summary.biometricRecordedOldestTimestamp)
        XCTAssertNil(summary.biometricRecordedNewestTimestamp)
        XCTAssertEqual(summary.historicalImuDecodedSampleCount, 2)
        XCTAssertEqual(summary.historicalImuRecordedOldestTimestamp, "2026-12-01T00:00:10.000Z")
        XCTAssertEqual(summary.historicalImuRecordedNewestTimestamp, "2026-12-01T00:00:10.000Z")
    }

    func testBeginFinishesActiveObservedTransferWithReplacementBeforeOpeningReconnectWindow() throws {
        let clock = Clock()
        let timers = Timers()
        let box = SummaryBox()
        let observer = makeObserver(clock: clock, timers: timers, box: box)

        // Valid history arrives before restored readiness: it opens an
        // observed transfer and commits samples to the durable queue.
        recordObserved(observer, r18Frame(timestamp: 1_796_083_210), r18SourceTime: 1_796_083_210)
        recordObserved(observer, historicalImuFrame(timestamp: 1_796_083_220),
                       samples: [imuSample(timestamp: 1_796_083_220)])
        observer.recordAppend(WhoopBleHistoricalAppendResult(
            queuedSampleCount: 1,
            oldestTime: 1_796_083_220, newestTime: 1_796_083_220,
            oldestTimestamp: "2026-12-01T00:00:20.000Z", newestTimestamp: "2026-12-01T00:00:20.000Z"
        ))
        XCTAssertTrue(observer.isActive)
        XCTAssertTrue(box.values.isEmpty)

        clock.advance(10)
        observer.begin(managedHistorySupported: true, managedHistoryEnabled: true) { (true, .completed) }

        // The observed transfer is journaled (not silently discarded) and the
        // reconnect window is now the active one.
        XCTAssertEqual(box.values.count, 1)
        let replaced = try XCTUnwrap(box.values.first)
        XCTAssertEqual(replaced.observationSource, .observedTransfer)
        XCTAssertEqual(replaced.endReason, .replacement)
        XCTAssertEqual(replaced.durationMs, 10_000)
        XCTAssertEqual(replaced.biometricReplayFrameCount, 1)
        XCTAssertEqual(replaced.historicalImuDecodedSampleCount, 1)
        XCTAssertEqual(replaced.historicalImuQueuedSampleCount, 1)
        XCTAssertEqual(replaced.historicalImuQueuedOldestTimestamp, "2026-12-01T00:00:20.000Z")
        XCTAssertTrue(observer.isActive)

        observer.finish(reason: .deadline)
        XCTAssertEqual(box.values.count, 2)
        let reconnect = try XCTUnwrap(box.values.last)
        XCTAssertEqual(reconnect.observationSource, .reconnectWindow)
        XCTAssertEqual(reconnect.endReason, .deadline)
        XCTAssertEqual(reconnect.biometricReplayFrameCount, 0)
        XCTAssertEqual(reconnect.historicalImuPacketCount, 0)
    }

    func testResetDropsLateObservedTransferAndNextValidFrameStartsFresh() throws {
        let clock = Clock()
        var summaries: [WhoopBleHistoryReconnectSummary] = []
        let observer = WhoopBleHistoryReconnectObserver(
            now: clock.now, schedule: { _, _ in {} }, publish: { summaries.append($0) }
        )
        recordObserved(observer, r18Frame(timestamp: 1_796_083_200), r18SourceTime: 1_796_083_200)
        observer.reset()
        XCTAssertFalse(observer.isActive)
        XCTAssertTrue(summaries.isEmpty)

        recordObserved(observer, r18Frame(timestamp: 1_796_083_300), r18SourceTime: 1_796_083_300)
        observer.finish(reason: .disconnect)

        XCTAssertEqual(summaries.count, 1)
        let summary = try XCTUnwrap(summaries.first)
        XCTAssertEqual(summary.observationSource, .observedTransfer)
        XCTAssertEqual(summary.endReason, .disconnect)
        XCTAssertEqual(summary.biometricReplayFrameCount, 1)
        XCTAssertEqual(summary.biometricRecordedOldestTimestamp, "2026-12-01T00:01:40.000Z")
    }

    func testRecordedExtremaExcludeSamplesAtOrBeforeErasureCutoffButCountsStand() throws {
        let clock = Clock()
        let timers = Timers()
        let box = SummaryBox()
        // Cutoff is 2026-12-01T00:00:00Z; extrema keep only strictly later times.
        let observer = makeObserver(clock: clock, timers: timers, box: box, erasureCutoff: 1_796_083_200)

        for timestamp in [1_796_083_190, 1_796_083_200, 1_796_083_210] as [UInt32] {
            recordObserved(observer, historicalImuFrame(timestamp: timestamp), samples: [imuSample(timestamp: timestamp)])
            recordObserved(observer, r18Frame(timestamp: timestamp), r18SourceTime: TimeInterval(timestamp))
        }
        recordObserved(observer, r18Frame(timestamp: 1_796_083_230), r18SourceTime: 1_796_083_230)
        recordObserved(observer, r18Frame(timestamp: 1_796_083_240), r18SourceTime: 1_796_083_240,
                       receivedAt: Date(timeIntervalSince1970: 1_796_083_200))
        observer.finish(reason: .deadline)

        let summary = try XCTUnwrap(box.values.first)
        XCTAssertEqual(summary.historicalImuPacketCount, 3)
        XCTAssertEqual(summary.historicalImuDecodedSampleCount, 3)
        XCTAssertEqual(summary.historicalImuRecordedOldestTimestamp, "2026-12-01T00:00:10.000Z")
        XCTAssertEqual(summary.historicalImuRecordedNewestTimestamp, "2026-12-01T00:00:10.000Z")
        XCTAssertEqual(summary.biometricReplayFrameCount, 5)
        XCTAssertEqual(summary.biometricRecordedOldestTimestamp, "2026-12-01T00:00:10.000Z")
        XCTAssertEqual(summary.biometricRecordedNewestTimestamp, "2026-12-01T00:00:30.000Z")
    }

    func testSubmillisecondRecordedTimesGateExtremaAgainstEmittedMillisecondPrecision() throws {
        let clock = Clock()
        let timers = Timers()
        let box = SummaryBox()
        // Cutoff at .123 exactly. A source at .123291 passes the raw comparison
        // but the ISO formatter emits .123, and durable IMU staging reparses
        // that string and rejects it as at the cutoff, so it must not form an
        // extremum. A source at .1239 rounds to .124 when emitted, reparses
        // strictly after the cutoff, and does form an extremum.
        let observer = makeObserver(clock: clock, timers: timers, box: box, erasureCutoff: 1_796_083_200.123)

        // 4040/32768 = .123291015625; 4060/32768 = .1239013671875.
        recordObserved(observer, historicalImuFrame(timestamp: 1_796_083_200, subSeconds: 4040),
                       samples: [imuSample(timestamp: 1_796_083_200, subSeconds: 4040)])
        recordObserved(observer, r18Frame(timestamp: 1_796_083_200), r18SourceTime: 1_796_083_200.123291)
        recordObserved(observer, historicalImuFrame(timestamp: 1_796_083_200, subSeconds: 4060),
                       samples: [imuSample(timestamp: 1_796_083_200, subSeconds: 4060)])
        recordObserved(observer, r18Frame(timestamp: 1_796_083_200), r18SourceTime: 1_796_083_200.1239)
        observer.finish(reason: .deadline)

        let summary = try XCTUnwrap(box.values.first)
        XCTAssertEqual(summary.historicalImuPacketCount, 2)
        XCTAssertEqual(summary.historicalImuDecodedSampleCount, 2)
        XCTAssertEqual(summary.historicalImuRecordedOldestTimestamp, "2026-12-01T00:00:00.124Z")
        XCTAssertEqual(summary.historicalImuRecordedNewestTimestamp, "2026-12-01T00:00:00.124Z")
        XCTAssertEqual(summary.biometricReplayFrameCount, 2)
        XCTAssertEqual(summary.biometricRecordedOldestTimestamp, "2026-12-01T00:00:00.124Z")
        XCTAssertEqual(summary.biometricRecordedNewestTimestamp, "2026-12-01T00:00:00.124Z")

        // Exact formatter mismatch: Foundation emits .000 for 100000000.0005
        // although numeric rounding predicts .001, so against a 100000000
        // cutoff that sample reparses at the cutoff and must not form an
        // extremum, while 100000000.001 emits .001 and does.
        let mismatchBox = SummaryBox()
        let mismatchObserver = makeObserver(clock: clock, timers: timers, box: mismatchBox, erasureCutoff: 100_000_000)
        recordObserved(mismatchObserver, r18Frame(timestamp: 100_000_000), r18SourceTime: 100_000_000.0005)
        recordObserved(mismatchObserver, r18Frame(timestamp: 100_000_000), r18SourceTime: 100_000_000.001)
        mismatchObserver.finish(reason: .deadline)
        let mismatchSummary = try XCTUnwrap(mismatchBox.values.first)
        XCTAssertEqual(mismatchSummary.biometricReplayFrameCount, 2)
        XCTAssertEqual(mismatchSummary.biometricRecordedOldestTimestamp, "1973-03-03T09:46:40.001Z")
        XCTAssertEqual(mismatchSummary.biometricRecordedNewestTimestamp, "1973-03-03T09:46:40.001Z")
    }

    func testRecordedExtremaNilWhenAllSamplesAtOrBeforeErasureCutoff() throws {
        let clock = Clock()
        let timers = Timers()
        let box = SummaryBox()
        let observer = makeObserver(clock: clock, timers: timers, box: box, erasureCutoff: 1_796_083_200)

        for timestamp in [1_796_083_190, 1_796_083_200] as [UInt32] {
            recordObserved(observer, historicalImuFrame(timestamp: timestamp), samples: [imuSample(timestamp: timestamp)])
            recordObserved(observer, r18Frame(timestamp: timestamp), r18SourceTime: TimeInterval(timestamp))
        }
        observer.finish(reason: .deadline)

        let summary = try XCTUnwrap(box.values.first)
        XCTAssertEqual(summary.historicalImuPacketCount, 2)
        XCTAssertEqual(summary.historicalImuDecodedSampleCount, 2)
        XCTAssertNil(summary.historicalImuRecordedOldestTimestamp)
        XCTAssertNil(summary.historicalImuRecordedNewestTimestamp)
        XCTAssertEqual(summary.biometricReplayFrameCount, 2)
        XCTAssertNil(summary.biometricRecordedOldestTimestamp)
        XCTAssertNil(summary.biometricRecordedNewestTimestamp)
    }
}
