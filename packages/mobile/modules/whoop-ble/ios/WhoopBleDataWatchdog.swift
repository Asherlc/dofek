import Foundation

/// Why the watchdog detected data silence.
enum WhoopBleDataWatchdogSilenceReason: Equatable {
    /// No BLE notification of any kind arrived before the deadline.
    case noData
    /// IMU streaming was requested, but no live IMU packet arrived before the deadline.
    case imuOnly
}

/// Callback when the watchdog detects data silence.
protocol WhoopBleDataWatchdogDelegate: AnyObject {
    func watchdogDidDetectSilence(
        _ watchdog: WhoopBleDataWatchdog,
        retryCount: UInt64,
        reason: WhoopBleDataWatchdogSilenceReason
    )
}

/// Monitors BLE notifications and, when requested, the live IMU stream on one schedule.
final class WhoopBleDataWatchdog {
    weak var delegate: WhoopBleDataWatchdogDelegate?

    private let queue: DispatchQueue
    private let timeoutSeconds: TimeInterval
    private let now: () -> CFAbsoluteTime

    private var lastDataReceivedAt: CFAbsoluteTime = 0
    // Holds the start of the grace window or the latest parsed live IMU receipt.
    // A nil timestamp means IMU streaming is not expected.
    private var imuActivityAt: CFAbsoluteTime?
    private var active = false
    private(set) var retryCount: UInt64 = 0
    private var workItem: DispatchWorkItem?

    init(
        queue: DispatchQueue,
        timeoutSeconds: TimeInterval = 15,
        now: @escaping () -> CFAbsoluteTime = CFAbsoluteTimeGetCurrent
    ) {
        self.queue = queue
        self.timeoutSeconds = timeoutSeconds
        self.now = now
    }

    func start() {
        active = true
        lastDataReceivedAt = now()
        imuActivityAt = nil
        scheduleCheck()
    }

    func stop() {
        active = false
        imuActivityAt = nil
        workItem?.cancel()
        workItem = nil
    }

    /// Begin or reset the grace window for an explicitly requested IMU stream.
    func setImuExpected(_ expected: Bool) {
        imuActivityAt = expected ? now() : nil
    }

    /// Call when any BLE data notification is received to reset the silence timer.
    func recordDataReceived() {
        lastDataReceivedAt = now()
    }

    /// Call when a live IMU packet was successfully extracted from a notification.
    func recordImuReceived() {
        guard imuActivityAt != nil else { return }
        imuActivityAt = now()
    }

    /// Evaluate the current deadlines on the BLE queue.
    func checkNow() {
        guard active else { return }

        let current = now()
        let dataSilenceSeconds = current - lastDataReceivedAt
        if dataSilenceSeconds >= timeoutSeconds {
            fire(reason: .noData, silenceSeconds: dataSilenceSeconds)
            return
        }

        guard let imuActivityAt else { return }
        let imuSilenceSeconds = current - imuActivityAt
        if imuSilenceSeconds >= timeoutSeconds {
            fire(reason: .imuOnly, silenceSeconds: imuSilenceSeconds)
        }
    }

    private func scheduleCheck() {
        workItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.checkNow()
            if self.active { self.scheduleCheck() }
        }
        workItem = item
        queue.asyncAfter(deadline: .now() + timeoutSeconds, execute: item)
    }

    private func fire(reason: WhoopBleDataWatchdogSilenceReason, silenceSeconds: TimeInterval) {
        retryCount += 1
        NSLog(
            "[WhoopBLE] watchdog: no %@ for %.0fs, triggering resend (retry #%llu)",
            reason == .noData ? "data notifications" : "live IMU samples",
            silenceSeconds,
            retryCount
        )
        delegate?.watchdogDidDetectSilence(self, retryCount: retryCount, reason: reason)
    }
}
