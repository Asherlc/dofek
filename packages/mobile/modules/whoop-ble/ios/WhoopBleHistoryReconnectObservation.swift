import Foundation

/// Why the bounded observation stopped. Independent of what the replay protocol
/// itself observed: a deadline can close a completed or an unresolved replay.
enum WhoopBleHistoryObservationEndReason: String {
    case deadline
    case disconnect
    case replacement
    case captureFailure
}

/// One metadata-only summary per reconnect window. No samples, packet bytes,
/// acknowledgment tokens, or new device identifiers are carried here.
struct WhoopBleHistoryReconnectSummary: Equatable {
    let windowStartedAt: Date
    let windowEndedAt: Date
    let durationMs: Int
    let managedHistorySupported: Bool
    let managedHistoryEnabled: Bool
    let historyRequestAttempted: Bool
    let replayTerminalStatus: WhoopBleReplayTerminalStatus
    let endReason: WhoopBleHistoryObservationEndReason
    let biometricReplayFrameCount: Int
    let historicalImuPacketCount: Int
    let historicalImuDecodedSampleCount: Int
    let historicalImuQueuedSampleCount: Int
    let historicalImuQueuedOldestTimestamp: String?
    let historicalImuQueuedNewestTimestamp: String?

    var journalPayload: [String: Any] {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var payload: [String: Any] = [
            "windowStartedAt": formatter.string(from: windowStartedAt),
            "windowEndedAt": formatter.string(from: windowEndedAt),
            "durationMs": durationMs,
            "managedHistorySupported": managedHistorySupported,
            "managedHistoryEnabled": managedHistoryEnabled,
            "historyRequestAttempted": historyRequestAttempted,
            "replayTerminalStatus": replayTerminalStatus.rawValue,
            "observationEndReason": endReason.rawValue,
            "biometricReplayFrameCount": biometricReplayFrameCount,
            "historicalImuPacketCount": historicalImuPacketCount,
            "historicalImuDecodedSampleCount": historicalImuDecodedSampleCount,
            "historicalImuQueuedSampleCount": historicalImuQueuedSampleCount,
        ]
        payload["historicalImuQueuedOldestTimestamp"] = historicalImuQueuedOldestTimestamp
        payload["historicalImuQueuedNewestTimestamp"] = historicalImuQueuedNewestTimestamp
        return payload
    }
}

/// BLE-queue-confined observation of a two-minute window opened when a
/// previously streaming link becomes ready. Late or stale deadline callbacks are
/// keyed to a generation so they cannot close a newer window or extend the
/// eligible observation beyond its original deadline.
final class WhoopBleHistoryReconnectObserver {
    typealias DeadlineTimer = () -> Void
    typealias StatusProvider = () -> (attempted: Bool, terminal: WhoopBleReplayTerminalStatus)

    private static let windowSeconds: TimeInterval = 120

    private let now: () -> Date
    private let schedule: (TimeInterval, @escaping () -> Void) -> DeadlineTimer
    private let publish: (WhoopBleHistoryReconnectSummary) -> Void

    private var generation = 0
    private var active = false
    private var startedAt = Date()
    private var deadline = Date()
    private var timer: DeadlineTimer?
    private var status: StatusProvider?
    private var managedHistorySupported = false
    private var managedHistoryEnabled = false
    private var biometricFrames = 0
    private var historicalPackets = 0
    private var decodedHistoricalSamples = 0
    private var queuedHistoricalSamples = 0
    private var queuedOldest: (time: Double, timestamp: String)?
    private var queuedNewest: (time: Double, timestamp: String)?

    convenience init(queue: DispatchQueue, publish: @escaping (WhoopBleHistoryReconnectSummary) -> Void) {
        self.init(
            now: Date.init,
            schedule: { delay, work in
                // asyncAfter already runs on the BLE queue; do not dispatch a second time.
                let item = DispatchWorkItem(block: work)
                queue.asyncAfter(deadline: .now() + delay, execute: item)
                return { item.cancel() }
            },
            publish: publish
        )
    }

    init(
        now: @escaping () -> Date,
        schedule: @escaping (TimeInterval, @escaping () -> Void) -> DeadlineTimer,
        publish: @escaping (WhoopBleHistoryReconnectSummary) -> Void
    ) {
        self.now = now
        self.schedule = schedule
        self.publish = publish
    }

    var isActive: Bool { active }

    func begin(
        managedHistorySupported: Bool,
        managedHistoryEnabled: Bool,
        status: @escaping StatusProvider
    ) {
        reset()
        generation += 1
        let token = generation
        active = true
        startedAt = now()
        deadline = startedAt.addingTimeInterval(Self.windowSeconds)
        self.status = status
        self.managedHistorySupported = managedHistorySupported
        self.managedHistoryEnabled = managedHistoryEnabled
        timer = schedule(Self.windowSeconds) { [weak self] in
            self?.fireDeadline(token)
        }
    }

    /// A delayed native timer must not let post-deadline notification or command
    /// processing count toward a window that was already eligible to close.
    func closeIfExpired() {
        guard active, now() >= deadline else { return }
        finish(reason: .deadline)
    }

    func recordFrame(packetType: UInt8, isBiometricR18: Bool, historicalImuSampleCount: Int) {
        guard active else { return }
        if isBiometricR18 { biometricFrames += 1 }
        if packetType == WhoopBleConstants.packetTypeHistoricalIMU {
            historicalPackets += 1
            decodedHistoricalSamples += historicalImuSampleCount
        }
    }

    func recordAppend(_ result: WhoopBleHistoricalAppendResult?) {
        guard active, let result else { return }
        queuedHistoricalSamples += result.queuedSampleCount
        if let oldTime = result.oldestTime, let oldest = result.oldestTimestamp {
            if let current = queuedOldest {
                if oldTime < current.time { queuedOldest = (oldTime, oldest) }
            } else {
                queuedOldest = (oldTime, oldest)
            }
        }
        if let newTime = result.newestTime, let newest = result.newestTimestamp {
            if let current = queuedNewest {
                if newTime > current.time { queuedNewest = (newTime, newest) }
            } else {
                queuedNewest = (newTime, newest)
            }
        }
    }

    func finish(reason: WhoopBleHistoryObservationEndReason) {
        guard active else { return }
        let endedAt = max(startedAt, min(now(), deadline))
        let observedStatus = status?() ?? (false, .unresolved)
        let summary = WhoopBleHistoryReconnectSummary(
            windowStartedAt: startedAt,
            windowEndedAt: endedAt,
            durationMs: max(0, Int(endedAt.timeIntervalSince(startedAt) * 1000)),
            managedHistorySupported: managedHistorySupported,
            managedHistoryEnabled: managedHistoryEnabled,
            historyRequestAttempted: observedStatus.attempted,
            replayTerminalStatus: observedStatus.terminal,
            endReason: reason,
            biometricReplayFrameCount: biometricFrames,
            historicalImuPacketCount: historicalPackets,
            historicalImuDecodedSampleCount: decodedHistoricalSamples,
            historicalImuQueuedSampleCount: queuedHistoricalSamples,
            historicalImuQueuedOldestTimestamp: queuedOldest?.timestamp,
            historicalImuQueuedNewestTimestamp: queuedNewest?.timestamp
        )
        reset()
        publish(summary)
    }

    /// Account suspension or erasure discards an in-flight observation.
    func reset() {
        generation += 1
        active = false
        timer?()
        timer = nil
        status = nil
        biometricFrames = 0
        historicalPackets = 0
        decodedHistoricalSamples = 0
        queuedHistoricalSamples = 0
        queuedOldest = nil
        queuedNewest = nil
    }

    private func fireDeadline(_ token: Int) {
        guard active, token == generation else { return }
        finish(reason: .deadline)
    }
}
