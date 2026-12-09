import Foundation

/// Why the bounded observation stopped. Independent of what the replay protocol
/// itself observed: a deadline can close a completed or an unresolved replay.
enum WhoopBleHistoryObservationEndReason: String {
    case deadline
    case disconnect
    case replacement
    case captureFailure
    case wireCompletion
}

/// Whether a window was opened by the reconnect itself, or later by observed
/// valid historical activity after that window had already closed.
enum WhoopBleHistoryObservationSource: String {
    case reconnectWindow
    case observedTransfer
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
    let observationSource: WhoopBleHistoryObservationSource
    let historyStartMarkerCount: Int
    let historyEndMarkerCount: Int
    let historyCompleteMarkerCount: Int
    let biometricRecordedOldestTimestamp: String?
    let biometricRecordedNewestTimestamp: String?
    let historicalImuRecordedOldestTimestamp: String?
    let historicalImuRecordedNewestTimestamp: String?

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
            "observationSource": observationSource.rawValue,
            "historyStartMarkerCount": historyStartMarkerCount,
            "historyEndMarkerCount": historyEndMarkerCount,
            "historyCompleteMarkerCount": historyCompleteMarkerCount,
        ]
        payload["historicalImuQueuedOldestTimestamp"] = historicalImuQueuedOldestTimestamp
        payload["historicalImuQueuedNewestTimestamp"] = historicalImuQueuedNewestTimestamp
        payload["biometricRecordedOldestTimestamp"] = biometricRecordedOldestTimestamp
        payload["biometricRecordedNewestTimestamp"] = biometricRecordedNewestTimestamp
        payload["historicalImuRecordedOldestTimestamp"] = historicalImuRecordedOldestTimestamp
        payload["historicalImuRecordedNewestTimestamp"] = historicalImuRecordedNewestTimestamp
        return payload
    }
}

/// Link-scoped settings captured with each observed frame so the recorder
/// stays a single-purpose entry point. For an observed transfer these values
/// describe the current link only; they never attribute the sender.
struct WhoopBleHistoryObservationContext {
    let managedHistorySupported: Bool
    let managedHistoryEnabled: Bool
    let receivedAt: Date
    let status: WhoopBleHistoryReconnectObserver.StatusProvider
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
    private let deviceErasureCutoff: () -> TimeInterval?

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
    private var observationSource: WhoopBleHistoryObservationSource = .reconnectWindow
    private var historyStartMarkers = 0
    private var historyEndMarkers = 0
    private var historyCompleteMarkers = 0
    private var sawHistoryStart = false
    private var sawCompleteAfterStart = false
    // Recorded bounds stay numeric while capturing on the BLE queue; ISO8601
    // formatting happens once, when the summary is published.
    private var biometricOldest: TimeInterval?
    private var biometricNewest: TimeInterval?
    private var imuRecordedOldest: TimeInterval?
    private var imuRecordedNewest: TimeInterval?
    // Read once when a window opens (the purge that advances the cutoff also
    // resets the observer), so recording never queries storage per frame.
    private var erasureCutoffSeconds: TimeInterval?

    convenience init(
        queue: DispatchQueue,
        deviceErasureCutoff: @escaping () -> TimeInterval? = { nil },
        publish: @escaping (WhoopBleHistoryReconnectSummary) -> Void
    ) {
        self.init(
            now: Date.init,
            schedule: { delay, work in
                // asyncAfter already runs on the BLE queue; do not dispatch a second time.
                let item = DispatchWorkItem(block: work)
                queue.asyncAfter(deadline: .now() + delay, execute: item)
                return { item.cancel() }
            },
            publish: publish,
            deviceErasureCutoff: deviceErasureCutoff
        )
    }

    init(
        now: @escaping () -> Date,
        schedule: @escaping (TimeInterval, @escaping () -> Void) -> DeadlineTimer,
        publish: @escaping (WhoopBleHistoryReconnectSummary) -> Void,
        deviceErasureCutoff: @escaping () -> TimeInterval? = { nil }
    ) {
        self.now = now
        self.schedule = schedule
        self.publish = publish
        self.deviceErasureCutoff = deviceErasureCutoff
    }

    var isActive: Bool { active }

    func begin(
        managedHistorySupported: Bool,
        managedHistoryEnabled: Bool,
        status: @escaping StatusProvider
    ) {
        // History can arrive before restored readiness and commit samples in
        // an observed-transfer window. Journal that window as replaced
        // instead of discarding it when the reconnect window opens; a prior
        // reconnect window keeps its existing silent-replacement semantics.
        if active, observationSource == .observedTransfer {
            finish(reason: .replacement)
        }
        open(
            source: .reconnectWindow,
            managedHistorySupported: managedHistorySupported,
            managedHistoryEnabled: managedHistoryEnabled,
            status: status
        )
    }

    private func open(
        source: WhoopBleHistoryObservationSource,
        managedHistorySupported: Bool,
        managedHistoryEnabled: Bool,
        status: @escaping StatusProvider
    ) {
        reset()
        generation += 1
        let token = generation
        active = true
        observationSource = source
        startedAt = now()
        deadline = startedAt.addingTimeInterval(Self.windowSeconds)
        self.status = status
        self.managedHistorySupported = managedHistorySupported
        self.managedHistoryEnabled = managedHistoryEnabled
        erasureCutoffSeconds = deviceErasureCutoff()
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

    /// Record one committed frame. Outside a reconnect window, only validated
    /// historical activity (a metadata marker, a captured R18 frame, or a
    /// correctly framed historical IMU packet — even one that decodes to zero
    /// samples, so the packet-versus-decoder gap stays observable) opens a
    /// bounded observed-transfer window; live, invalid, and malformed frames
    /// never do. Callers must invoke this before selecting historical IMU
    /// samples for durable queuing so a late-opened frame counts.
    func recordObservedFrame(
        _ frame: WhoopFrame,
        isBiometricR18: Bool,
        r18SourceTime: TimeInterval?,
        historicalImuSamples: [WhoopImuSample],
        context: WhoopBleHistoryObservationContext
    ) {
        let marker = frame.metadataMarker
        let isHistoricalImu = frame.packetType == WhoopBleConstants.packetTypeHistoricalIMU
        if !active {
            // Full stream framing only gates opening a window; once active,
            // any parser-accepted `0x34` counts by packet type.
            guard marker != nil || isBiometricR18
                || WhoopBleFrameParser.hasHistoricalImuFraming(frame) else { return }
            open(source: .observedTransfer, managedHistorySupported: context.managedHistorySupported,
                 managedHistoryEnabled: context.managedHistoryEnabled, status: context.status)
        }
        switch marker {
        case .start:
            historyStartMarkers += 1
            sawHistoryStart = true
        case .end:
            historyEndMarkers += 1
        case .complete:
            historyCompleteMarkers += 1
            // Wire completion needs an actual start-before-complete order in
            // this window; a complete that arrives first never qualifies,
            // even if a start follows it later.
            if sawHistoryStart { sawCompleteAfterStart = true }
        case nil: break
        }
        if isBiometricR18 {
            biometricFrames += 1
            // Bounds come from the device clock only: the caller passes the
            // serialized R18 source time, gated here on positive source
            // seconds so receipt time is never substituted. Durable staging
            // erases on min(receipt, source), so a receipt at or before the
            // cutoff forms no bound either; the frame count still stands.
            let receiptTime = context.receivedAt.timeIntervalSince1970
            if frame.dataTimestamp > 0, clearsErasureCutoff(receiptTime) {
                recordBound(r18SourceTime, intoOldest: &biometricOldest, intoNewest: &biometricNewest)
            }
        }
        if isHistoricalImu {
            historicalPackets += 1
            decodedHistoricalSamples += historicalImuSamples.count
            for sample in historicalImuSamples where sample.timestampSeconds > 0 {
                recordBound(WhoopBleSampleSerializer.recordedTime(sample),
                            intoOldest: &imuRecordedOldest, intoNewest: &imuRecordedNewest)
            }
        }
    }

    /// Close a late observed transfer once its HISTORY_COMPLETE has been seen
    /// after a history start. The reconnect window keeps its deadline/disconnect
    /// lifecycle and is never closed early by wire completion. Callers invoke
    /// this only after capture persistence, so frames batched after the complete
    /// marker in the same notification are already counted.
    func closeOnWireCompletionIfObserved() {
        guard active, observationSource == .observedTransfer,
              sawCompleteAfterStart else { return }
        finish(reason: .wireCompletion)
    }

    private func resetCounters() {
        biometricFrames = 0
        historicalPackets = 0
        decodedHistoricalSamples = 0
        queuedHistoricalSamples = 0
        queuedOldest = nil
        queuedNewest = nil
        historyStartMarkers = 0
        historyEndMarkers = 0
        historyCompleteMarkers = 0
        sawHistoryStart = false
        sawCompleteAfterStart = false
        biometricOldest = nil
        biometricNewest = nil
        imuRecordedOldest = nil
        imuRecordedNewest = nil
        erasureCutoffSeconds = nil
    }

    /// Whether `time` clears the device erasure cutoff: strictly after it,
    /// and — within 1 ms after it — still after it when reparsed from the
    /// emitted millisecond string, since durable staging reparses that
    /// string (`.123291` against a `.123` cutoff emits `.123` and is erased).
    /// Numeric rounding only approximates the formatter (`100000000.0005`
    /// predicts `.001` but emits `.000`), so the near-boundary case uses the
    /// exact shared-formatter roundtrip; later times clear the cutoff under
    /// either reading and keep capture numeric without formatting per frame.
    /// With no cutoff, every time clears it.
    private func clearsErasureCutoff(_ time: TimeInterval) -> Bool {
        guard let erasureCutoffSeconds else { return true }
        guard time > erasureCutoffSeconds else { return false }
        if time - erasureCutoffSeconds <= 0.001 {
            return Self.reparsedEmission(of: time) > erasureCutoffSeconds
        }
        return true
    }

    private func recordBound(
        _ time: TimeInterval?,
        intoOldest oldest: inout TimeInterval?,
        intoNewest newest: inout TimeInterval?
    ) {
        guard let time, time > 0, time.isFinite else { return }
        // Erased recorded times stay out of the extrema; packet/sample counts
        // are kept independently.
        guard clearsErasureCutoff(time) else { return }
        oldest = oldest.map { Swift.min($0, time) } ?? time
        newest = newest.map { Swift.max($0, time) } ?? time
    }

    private static let timestampFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private static func timestampString(_ time: TimeInterval?) -> String? {
        time.map { timestampFormatter.string(from: Date(timeIntervalSince1970: $0)) }
    }

    /// The source time as durable staging will reparse it from the emitted
    /// millisecond string. Parsing this formatter's own output cannot fail;
    /// `-.infinity` merely fails closed if that ever changes.
    private static func reparsedEmission(of time: TimeInterval) -> TimeInterval {
        let emitted = timestampFormatter.string(from: Date(timeIntervalSince1970: time))
        return timestampFormatter.date(from: emitted)?.timeIntervalSince1970 ?? -.infinity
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
            historicalImuQueuedNewestTimestamp: queuedNewest?.timestamp,
            observationSource: observationSource,
            historyStartMarkerCount: historyStartMarkers,
            historyEndMarkerCount: historyEndMarkers,
            historyCompleteMarkerCount: historyCompleteMarkers,
            biometricRecordedOldestTimestamp: Self.timestampString(biometricOldest),
            biometricRecordedNewestTimestamp: Self.timestampString(biometricNewest),
            historicalImuRecordedOldestTimestamp: Self.timestampString(imuRecordedOldest),
            historicalImuRecordedNewestTimestamp: Self.timestampString(imuRecordedNewest)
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
        resetCounters()
    }

    private func fireDeadline(_ token: Int) {
        guard active, token == generation else { return }
        finish(reason: .deadline)
    }
}
