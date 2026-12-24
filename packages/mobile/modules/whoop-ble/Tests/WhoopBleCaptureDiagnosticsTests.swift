import XCTest
@testable import WhoopBLE

final class WhoopBleCaptureDiagnosticsTests: XCTestCase {
    func testNotificationDoesNotClaimParsedOrValidHeartRateCoverage() {
        var diagnostics = WhoopBleCaptureDiagnostics()
        diagnostics.recordNotification(at: Date(timeIntervalSince1970: 1_800_000_000))

        XCTAssertEqual(diagnostics.payload["lastDataNotificationAt"] as? String, "2027-01-15T08:00:00.000Z")
        XCTAssertTrue(diagnostics.payload["lastParsedImuAt"] is NSNull)
        XCTAssertTrue(diagnostics.payload["lastParsedRealtimeAt"] is NSNull)
        XCTAssertTrue(diagnostics.payload["lastValidHeartRateAt"] is NSNull)
    }

    func testParsedFrameSeparatesArrivalTimeFromValidHeartRateSampleTime() {
        var diagnostics = WhoopBleCaptureDiagnostics()
        let observed = Date(timeIntervalSince1970: 1_800_000_000)
        diagnostics.recordParsed(imuCount: 100, realtimeSamples: [sample(heartRate: 0)], at: observed)

        XCTAssertEqual(diagnostics.payload["lastParsedImuAt"] as? String, "2027-01-15T08:00:00.000Z")
        XCTAssertEqual(diagnostics.payload["lastParsedRealtimeAt"] as? String, "2027-01-15T08:00:00.000Z")
        XCTAssertTrue(diagnostics.payload["lastValidHeartRateAt"] is NSNull)

        diagnostics.recordParsed(imuCount: 0, realtimeSamples: [sample(heartRate: 60)], at: observed)
        XCTAssertEqual(diagnostics.payload["lastValidHeartRateAt"] as? String, "2024-03-21T05:46:40.500Z")
    }

    func testEmptyExtractionDoesNotAdvanceParsedTimestamps() {
        var diagnostics = WhoopBleCaptureDiagnostics()
        diagnostics.recordParsed(imuCount: 0, realtimeSamples: [])

        XCTAssertTrue(diagnostics.payload["lastParsedImuAt"] is NSNull)
        XCTAssertTrue(diagnostics.payload["lastParsedRealtimeAt"] is NSNull)
    }

    func testFutureDeviceClockDoesNotPoisonSubsequentValidHeartRateWatermark() {
        var diagnostics = WhoopBleCaptureDiagnostics()
        let observed = Date(timeIntervalSince1970: 1_800_000_000)
        diagnostics.recordParsed(
            imuCount: 0,
            realtimeSamples: [sample(heartRate: 60, timestampSeconds: UInt32.max)],
            at: observed
        )
        XCTAssertTrue(diagnostics.payload["lastValidHeartRateAt"] is NSNull)

        diagnostics.recordParsed(imuCount: 0, realtimeSamples: [sample(heartRate: 60)], at: observed)
        XCTAssertEqual(diagnostics.payload["lastValidHeartRateAt"] as? String, "2024-03-21T05:46:40.500Z")
    }

    func testValidHeartRateWatermarkAcceptsClockBoundariesAndRejectsOutsideThem() {
        var diagnostics = WhoopBleCaptureDiagnostics()
        let observed = Date(timeIntervalSince1970: 1_800_000_000)
        diagnostics.recordParsed(
            imuCount: 0,
            realtimeSamples: [sample(heartRate: 60, timestampSeconds: 946_684_799, subSeconds: 0)],
            at: observed
        )
        XCTAssertTrue(diagnostics.payload["lastValidHeartRateAt"] is NSNull)

        diagnostics.recordParsed(
            imuCount: 0,
            realtimeSamples: [sample(heartRate: 60, timestampSeconds: 946_684_800, subSeconds: 0)],
            at: observed
        )
        XCTAssertEqual(diagnostics.payload["lastValidHeartRateAt"] as? String, "2000-01-01T00:00:00.000Z")

        diagnostics.recordParsed(
            imuCount: 0,
            realtimeSamples: [sample(heartRate: 60, timestampSeconds: 1_800_000_300, subSeconds: 0)],
            at: observed
        )
        XCTAssertEqual(diagnostics.payload["lastValidHeartRateAt"] as? String, "2027-01-15T08:05:00.000Z")
        diagnostics.recordParsed(
            imuCount: 0,
            realtimeSamples: [sample(heartRate: 60, timestampSeconds: 1_800_000_300)],
            at: observed
        )
        XCTAssertEqual(diagnostics.payload["lastValidHeartRateAt"] as? String, "2027-01-15T08:05:00.000Z")
    }

    func testLiveAndHistoricalImuAreCountedSeparatelyWithSourceAndReceiptBounds() throws {
        var diagnostics = WhoopBleCaptureDiagnostics()
        let firstReceipt = Date(timeIntervalSince1970: 1_798_041_600)
        let laterReceipt = Date(timeIntervalSince1970: 1_798_041_605)
        diagnostics.recordImuFrame(
            liveImuFrame(timestamp: 1_798_041_590, subSeconds: 0),
            samples: [imuSample(timestamp: 1_798_041_590, subSeconds: 0)],
            receivedAt: firstReceipt
        )
        diagnostics.recordImuFrame(
            historicalImuFrame(timestamp: 1_798_041_000, subSeconds: 16_384),
            samples: [
                imuSample(timestamp: 1_798_041_000, subSeconds: 16_384),
                imuSample(timestamp: 1_798_041_000, subSeconds: 16_384, sampleIndex: 1),
            ],
            receivedAt: laterReceipt
        )
        diagnostics.recordImuFrame(
            WhoopFrame(
                packetType: 0x28, recordType: 0, dataTimestamp: 1_798_041_600,
                subSeconds: 0, payload: Data(), rawData: Data()
            ),
            samples: [],
            receivedAt: laterReceipt
        )

        let payload = diagnostics.payload
        XCTAssertEqual(payload["liveImuPacketCount"] as? Int, 1)
        XCTAssertEqual(payload["liveImuSampleCount"] as? Int, 1)
        XCTAssertEqual(payload["historicalImuPacketCount"] as? Int, 1)
        XCTAssertEqual(payload["historicalImuSampleCount"] as? Int, 2)
        XCTAssertEqual(payload["liveImuSourceOldestAt"] as? String, "2026-12-23T15:59:50.000Z")
        XCTAssertEqual(payload["liveImuSourceNewestAt"] as? String, "2026-12-23T15:59:50.000Z")
        XCTAssertEqual(payload["liveImuReceiptOldestAt"] as? String, "2026-12-23T16:00:00.000Z")
        XCTAssertEqual(payload["liveImuReceiptNewestAt"] as? String, "2026-12-23T16:00:00.000Z")
        XCTAssertEqual(payload["historicalImuSourceOldestAt"] as? String, "2026-12-23T15:50:00.500Z")
        XCTAssertEqual(payload["historicalImuSourceNewestAt"] as? String, "2026-12-23T15:50:01.000Z")
        XCTAssertEqual(payload["historicalImuReceiptOldestAt"] as? String, "2026-12-23T16:00:05.000Z")
        XCTAssertEqual(payload["historicalImuReceiptNewestAt"] as? String, "2026-12-23T16:00:05.000Z")
        XCTAssertNil(payload["accelerometerX"])
        XCTAssertNil(payload["heartRate"])
        XCTAssertFalse(String(describing: payload).contains("11111111"))
    }

    func testHistoricalR21UsesVerifiedPacketTypeAndLiveRawImuStaysLive() {
        var diagnostics = WhoopBleCaptureDiagnostics()
        let receipt = Date(timeIntervalSince1970: 1_798_041_600)
        diagnostics.recordImuFrame(
            liveR21Frame(timestamp: 1_798_041_590),
            samples: [imuSample(timestamp: 1_798_041_590)],
            receivedAt: receipt
        )
        diagnostics.recordImuFrame(
            historicalR21Frame(timestamp: 1_798_040_000),
            samples: [imuSample(timestamp: 1_798_040_000)],
            receivedAt: receipt
        )

        XCTAssertEqual(diagnostics.payload["liveImuPacketCount"] as? Int, 1)
        XCTAssertEqual(diagnostics.payload["historicalImuPacketCount"] as? Int, 1)
        XCTAssertEqual(diagnostics.captureKindSummary["liveImuPacketCount"] as? Int, 1)
        XCTAssertEqual(diagnostics.captureKindSummary["historicalImuPacketCount"] as? Int, 1)
    }

    func testEmptyAndLiveOnlySummariesOmitMissingBoundsWithoutNSNull() {
        let empty = WhoopBleCaptureDiagnostics()
        XCTAssertFalse(empty.captureKindSummary.values.contains { $0 is NSNull })
        XCTAssertNil(empty.captureKindSummary["liveImuSourceOldestAt"])
        XCTAssertNil(empty.captureKindSummary["historicalImuReceiptNewestAt"])

        var liveOnly = WhoopBleCaptureDiagnostics()
        liveOnly.recordImuFrame(
            liveImuFrame(timestamp: 1_798_041_600, subSeconds: 0),
            samples: [imuSample(timestamp: 1_798_041_600, subSeconds: 0)],
            receivedAt: Date(timeIntervalSince1970: 1_798_041_600)
        )
        XCTAssertFalse(liveOnly.captureKindSummary.values.contains { $0 is NSNull })
        XCTAssertEqual(liveOnly.captureKindSummary["liveImuPacketCount"] as? Int, 1)
        XCTAssertNil(liveOnly.captureKindSummary["historicalImuSourceOldestAt"])
        XCTAssertNil(liveOnly.captureKindSummary["historicalImuReceiptNewestAt"])
    }

    func testDiscardedCaptureKindSuppressesDisconnectSummaryUntilTheNextSession() {
        var diagnostics = WhoopBleCaptureDiagnostics()
        diagnostics.recordImuFrame(
            liveImuFrame(timestamp: 1_798_041_600, subSeconds: 0),
            samples: [imuSample(timestamp: 1_798_041_600, subSeconds: 0)],
            receivedAt: Date(timeIntervalSince1970: 1_798_041_600)
        )
        diagnostics.discardCaptureKind()
        XCTAssertEqual(diagnostics.captureKindSummary["liveImuPacketCount"] as? Int, 0)
        XCTAssertTrue(diagnostics.captureKindSummaryPublished)

        diagnostics.resetCaptureKind()
        XCTAssertFalse(diagnostics.captureKindSummaryPublished)
    }

    private func liveImuFrame(timestamp: UInt32, subSeconds: UInt16) -> WhoopFrame {
        imuFrame(packetType: WhoopBleConstants.packetTypeRealtimeIMU, timestamp: timestamp, subSeconds: subSeconds)
    }

    private func historicalImuFrame(timestamp: UInt32, subSeconds: UInt16) -> WhoopFrame {
        imuFrame(packetType: WhoopBleConstants.packetTypeHistoricalIMU, timestamp: timestamp, subSeconds: subSeconds)
    }

    private func imuFrame(packetType: UInt8, timestamp: UInt32, subSeconds: UInt16) -> WhoopFrame {
        WhoopFrame(
            packetType: packetType, recordType: 0, dataTimestamp: timestamp, subSeconds: subSeconds,
            payload: Data(count: 40), rawData: Data([0xAA, 1, 0, 0, 0, 0, 0, 0])
        )
    }

    private func liveR21Frame(timestamp: UInt32) -> WhoopFrame {
        WhoopFrame(
            packetType: WhoopBleConstants.packetTypeRealtimeRawData, recordType: 21,
            dataTimestamp: timestamp, subSeconds: 0, payload: Data(count: 1_236),
            rawData: Data([0xAA, 1]) + Data(count: 1_240)
        )
    }

    private func historicalR21Frame(timestamp: UInt32) -> WhoopFrame {
        var payload = Data(count: 1_236)
        payload[2] = 0x80
        var raw = Data([0xAA, 1])
        raw.append(Data(count: 1_240))
        return WhoopFrame(
            packetType: WhoopBleConstants.packetTypeHistoricalData, recordType: 21,
            dataTimestamp: timestamp, subSeconds: 0, payload: payload, rawData: raw
        )
    }

    private func imuSample(
        timestamp: UInt32, subSeconds: UInt16 = 0, sampleIndex: Int = 0
    ) -> WhoopImuSample {
        WhoopImuSample(
            timestampSeconds: timestamp, subSeconds: subSeconds, sampleIndex: sampleIndex, samplesInFrame: 2,
            accelerometerX: 0.1, accelerometerY: 0.2, accelerometerZ: 0.3,
            gyroscopeX: 0.4, gyroscopeY: 0.5, gyroscopeZ: 0.6
        )
    }

    private func sample(
        heartRate: UInt8,
        timestampSeconds: UInt32 = 1_711_000_000,
        subSeconds: UInt16 = 16_384
    ) -> WhoopRealtimeDataSample {
        WhoopRealtimeDataSample(
            timestampSeconds: timestampSeconds,
            subSeconds: subSeconds,
            heartRate: heartRate,
            rrIntervalMs: 0,
            quaternionW: 1,
            quaternionX: 0,
            quaternionY: 0,
            quaternionZ: 0,
            opticalBytes: Data()
        )
    }
}
