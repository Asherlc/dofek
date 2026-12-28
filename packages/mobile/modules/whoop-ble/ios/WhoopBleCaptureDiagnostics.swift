import Foundation

/// Queue-confined capture metadata. It never retains sensor values or sample payloads.
struct WhoopBleCaptureDiagnostics {
    private var lastDataNotificationAt: Date?
    private var lastParsedImuAt: Date?
    private var lastParsedRealtimeAt: Date?
    private var lastValidHeartRateAt: Date?
    private var liveImuPacketCount = 0
    private var liveImuSampleCount = 0
    private var historicalImuPacketCount = 0
    private var historicalImuSampleCount = 0
    private var liveImuSourceOldest: Date?
    private var liveImuSourceNewest: Date?
    private var liveImuReceiptOldest: Date?
    private var liveImuReceiptNewest: Date?
    private var historicalImuSourceOldest: Date?
    private var historicalImuSourceNewest: Date?
    private var historicalImuReceiptOldest: Date?
    private var historicalImuReceiptNewest: Date?
    private(set) var captureKindSummaryPublished = false

    mutating func recordNotification(at observedAt: Date = Date()) {
        lastDataNotificationAt = observedAt
    }

    mutating func resetCaptureKind() {
        liveImuPacketCount = 0
        liveImuSampleCount = 0
        historicalImuPacketCount = 0
        historicalImuSampleCount = 0
        liveImuSourceOldest = nil
        liveImuSourceNewest = nil
        liveImuReceiptOldest = nil
        liveImuReceiptNewest = nil
        historicalImuSourceOldest = nil
        historicalImuSourceNewest = nil
        historicalImuReceiptOldest = nil
        historicalImuReceiptNewest = nil
        captureKindSummaryPublished = false
    }

    mutating func markCaptureKindSummaryPublished() {
        captureKindSummaryPublished = true
    }

    /// Drop live/historical counts and suppress a later disconnect summary.
    mutating func discardCaptureKind() {
        resetCaptureKind()
        captureKindSummaryPublished = true
    }

    mutating func recordParsed(
        imuCount: Int,
        realtimeSamples: [WhoopRealtimeDataSample],
        at observedAt: Date = Date()
    ) {
        if imuCount > 0 { lastParsedImuAt = observedAt }
        if !realtimeSamples.isEmpty { lastParsedRealtimeAt = observedAt }
        for sample in realtimeSamples where sample.heartRate > 0 {
            let sampleDate = Date(
                timeIntervalSince1970:
                    TimeInterval(sample.timestampSeconds) + TimeInterval(sample.subSeconds) / 32_768.0
            )
            guard sampleDate.timeIntervalSince1970 >= 946_684_800,
                  sampleDate <= observedAt.addingTimeInterval(300) else { continue }
            lastValidHeartRateAt = lastValidHeartRateAt.map { max($0, sampleDate) } ?? sampleDate
        }
    }

    mutating func recordImuFrame(
        _ frame: WhoopFrame,
        samples: [WhoopImuSample],
        receivedAt: Date
    ) {
        if frame.isHistoricalImuPacket {
            historicalImuPacketCount += 1
            historicalImuSampleCount += samples.count
            updateBounds(samples: samples, receivedAt: receivedAt, historical: true)
        } else if frame.isLiveImuPacket {
            liveImuPacketCount += 1
            liveImuSampleCount += samples.count
            updateBounds(samples: samples, receivedAt: receivedAt, historical: false)
        }
    }

    var captureKindSummary: [String: Any] {
        let formatter = Self.formatter
        var summary: [String: Any] = [
            "liveImuPacketCount": liveImuPacketCount,
            "liveImuSampleCount": liveImuSampleCount,
            "historicalImuPacketCount": historicalImuPacketCount,
            "historicalImuSampleCount": historicalImuSampleCount,
        ]
        if let liveImuSourceOldest {
            summary["liveImuSourceOldestAt"] = formatter.string(from: liveImuSourceOldest)
        }
        if let liveImuSourceNewest {
            summary["liveImuSourceNewestAt"] = formatter.string(from: liveImuSourceNewest)
        }
        if let liveImuReceiptOldest {
            summary["liveImuReceiptOldestAt"] = formatter.string(from: liveImuReceiptOldest)
        }
        if let liveImuReceiptNewest {
            summary["liveImuReceiptNewestAt"] = formatter.string(from: liveImuReceiptNewest)
        }
        if let historicalImuSourceOldest {
            summary["historicalImuSourceOldestAt"] = formatter.string(from: historicalImuSourceOldest)
        }
        if let historicalImuSourceNewest {
            summary["historicalImuSourceNewestAt"] = formatter.string(from: historicalImuSourceNewest)
        }
        if let historicalImuReceiptOldest {
            summary["historicalImuReceiptOldestAt"] = formatter.string(from: historicalImuReceiptOldest)
        }
        if let historicalImuReceiptNewest {
            summary["historicalImuReceiptNewestAt"] = formatter.string(from: historicalImuReceiptNewest)
        }
        return summary
    }

    var payload: [String: Any] {
        let formatter = Self.formatter
        var payload: [String: Any] = [
            "lastDataNotificationAt": lastDataNotificationAt.map(formatter.string) ?? NSNull(),
            "lastParsedImuAt": lastParsedImuAt.map(formatter.string) ?? NSNull(),
            "lastParsedRealtimeAt": lastParsedRealtimeAt.map(formatter.string) ?? NSNull(),
            "lastValidHeartRateAt": lastValidHeartRateAt.map(formatter.string) ?? NSNull(),
        ]
        payload.merge(captureKindSummary) { _, captured in captured }
        return payload
    }

    private mutating func updateBounds(
        samples: [WhoopImuSample],
        receivedAt: Date,
        historical: Bool
    ) {
        if historical {
            historicalImuReceiptOldest = historicalImuReceiptOldest.map { min($0, receivedAt) } ?? receivedAt
            historicalImuReceiptNewest = historicalImuReceiptNewest.map { max($0, receivedAt) } ?? receivedAt
        } else {
            liveImuReceiptOldest = liveImuReceiptOldest.map { min($0, receivedAt) } ?? receivedAt
            liveImuReceiptNewest = liveImuReceiptNewest.map { max($0, receivedAt) } ?? receivedAt
        }
        for sample in samples where sample.timestampSeconds > 0 {
            let recorded = Date(timeIntervalSince1970: WhoopBleSampleSerializer.recordedTime(sample))
            if historical {
                historicalImuSourceOldest = historicalImuSourceOldest.map { min($0, recorded) } ?? recorded
                historicalImuSourceNewest = historicalImuSourceNewest.map { max($0, recorded) } ?? recorded
            } else {
                liveImuSourceOldest = liveImuSourceOldest.map { min($0, recorded) } ?? recorded
                liveImuSourceNewest = liveImuSourceNewest.map { max($0, recorded) } ?? recorded
            }
        }
    }

    private static var formatter: ISO8601DateFormatter {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }
}
