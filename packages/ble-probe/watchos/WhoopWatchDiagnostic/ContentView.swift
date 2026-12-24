import Foundation
import OSLog
import SwiftUI
import WhoopBLE

@main
struct WhoopWatchDiagnosticApp: App {
    var body: some Scene {
        WindowGroup {
            DiagnosticScreen()
        }
    }
}

private struct MotionCapture {
    var count = 0
    var sourceSeconds: UInt32?
    var receipt: Date?
    var longestGap: TimeInterval = 0
}

@MainActor
@Observable
private final class DiagnosticModel {
    private let client = WhoopBleClient()
    private let log = Logger(subsystem: "com.dofek.whoop-watch-diagnostic", category: "handoff")
    private let receiver = "apple_watch"
    @ObservationIgnored private var streamTask: Task<Void, Never>?
    @ObservationIgnored private var connectionObserver: (any NSObjectProtocol)?
    @ObservationIgnored private var pendingCapture = MotionCapture()
    @ObservationIgnored private var latestArrivalUptime: TimeInterval?
    @ObservationIgnored private var lastPublishUptime: TimeInterval?
    @ObservationIgnored private var sessionActive = false
    @ObservationIgnored private var pendingConnection = false

    private(set) var capture = MotionCapture()
    private(set) var status = "Ready to scan"
    private(set) var canStart = true
    private(set) var canDisconnect = false

    init() {
        connectionObserver = NotificationCenter.default.addObserver(
            forName: WhoopBleConnectionEvent.name,
            object: nil,
            queue: nil
        ) { [weak self] notification in
            guard let rawState = notification.userInfo?["state"] as? String else { return }
            let occurredAt = Date()
            Task { @MainActor [weak self] in
                self?.handleConnectionEvent(rawState: rawState, occurredAt: occurredAt)
            }
        }
    }

    deinit {
        if let connectionObserver {
            NotificationCenter.default.removeObserver(connectionObserver)
        }
    }

    func start() {
        guard canStart else { return }
        canStart = false
        sessionActive = true
        pendingConnection = true
        pendingCapture = MotionCapture()
        capture = pendingCapture
        latestArrivalUptime = nil
        lastPublishUptime = nil
        status = "Scanning for WHOOP"
        logConnection(event: "connect_requested")

        let client = self.client
        let samples = client.imuSamples()
        streamTask = Task { [weak self] in
            do {
                guard let device = await client.discover() else {
                    self?.fail("No WHOOP detected")
                    return
                }
                self?.status = "Connecting"
                try await client.connect(to: device)
                self?.pendingConnection = false
                self?.logConnection(event: "connect_succeeded")
                try await client.startImuStreaming()
                self?.status = "Waiting for motion"
                self?.canDisconnect = true
                for await sample in samples {
                    guard !Task.isCancelled else { break }
                    self?.record(sample)
                }
            } catch {
                guard !Task.isCancelled else { return }
                self?.fail(error.localizedDescription)
            }
        }
    }

    func disconnect() {
        guard canDisconnect else { return }
        streamTask?.cancel()
        streamTask = nil
        client.disconnect()
        capture = pendingCapture
        status = "Disconnecting"
        canDisconnect = false
    }

    private func record(_ sample: WhoopImuSample) {
        let uptime = ProcessInfo.processInfo.systemUptime
        if let latestArrivalUptime {
            pendingCapture.longestGap = max(pendingCapture.longestGap, uptime - latestArrivalUptime)
        }
        latestArrivalUptime = uptime
        pendingCapture.count += 1
        pendingCapture.sourceSeconds = sample.timestampSeconds
        pendingCapture.receipt = Date()

        if pendingCapture.count == 1 {
            logCaptureSummary(reason: "first_sample")
        }
        if lastPublishUptime.map({ uptime - $0 >= 1 }) ?? true {
            lastPublishUptime = uptime
            capture = pendingCapture
            status = "Receiving motion"
            logCaptureSummary(reason: "streaming")
        }
    }

    private func fail(_ message: String) {
        if pendingConnection {
            pendingConnection = false
            logConnection(event: "connect_failed")
        }
        sessionActive = false
        streamTask?.cancel()
        streamTask = nil
        client.disconnect()
        status = message
        canStart = true
        canDisconnect = false
        log.error("Connection failed: \(message, privacy: .private)")
    }

    private func handleConnectionEvent(rawState: String, occurredAt: Date) {
        guard sessionActive,
              let event = WhoopBleConnectionEvent(rawValue: rawState)
        else { return }

        switch event {
        case .connected:
            return
        case .disconnected:
            if pendingConnection {
                pendingConnection = false
                logConnection(event: "connect_failed", occurredAt: Self.nativeTimestamp(from: occurredAt))
            }
            finishSession(event: event.rawValue, occurredAt: occurredAt, tearDownClient: true)
        case .intentionallyDisconnected:
            finishSession(event: event.rawValue, occurredAt: occurredAt, tearDownClient: false)
        }
    }

    private func finishSession(event: String, occurredAt: Date, tearDownClient: Bool) {
        let timestamp = Self.nativeTimestamp(from: occurredAt)
        sessionActive = false
        pendingConnection = false
        streamTask?.cancel()
        streamTask = nil
        if tearDownClient {
            client.disconnect()
        }
        logCaptureSummary(reason: "disconnect", occurredAt: timestamp)
        logConnection(event: event, occurredAt: timestamp)
        capture = pendingCapture
        status = "Disconnected"
        canDisconnect = false
        canStart = true
    }

    private func logConnection(event: String, occurredAt: String? = nil) {
        log.info(
            """
            receiver=\(self.receiver, privacy: .public) event=\(event, privacy: .public) \
            occurredAt=\(occurredAt ?? Self.nativeTimestamp(), privacy: .public)
            """
        )
    }

    private func logCaptureSummary(reason: String, occurredAt: String? = nil) {
        let summary = client.captureKindSummary
        log.info(
            """
            receiver=\(self.receiver, privacy: .public) event=capture_kind_summary \
            reason=\(reason, privacy: .public) occurredAt=\(occurredAt ?? Self.nativeTimestamp(), privacy: .public) \
            livePackets=\(Self.intValue(summary["liveImuPacketCount"]), privacy: .public) \
            liveSamples=\(Self.intValue(summary["liveImuSampleCount"]), privacy: .public) \
            historicalPackets=\(Self.intValue(summary["historicalImuPacketCount"]), privacy: .public) \
            historicalSamples=\(Self.intValue(summary["historicalImuSampleCount"]), privacy: .public) \
            liveSource=\(Self.stringValue(summary["liveImuSourceOldestAt"]), privacy: .public)\
            /\(Self.stringValue(summary["liveImuSourceNewestAt"]), privacy: .public) \
            liveReceipt=\(Self.stringValue(summary["liveImuReceiptOldestAt"]), privacy: .public)\
            /\(Self.stringValue(summary["liveImuReceiptNewestAt"]), privacy: .public) \
            historicalSource=\(Self.stringValue(summary["historicalImuSourceOldestAt"]), privacy: .public)\
            /\(Self.stringValue(summary["historicalImuSourceNewestAt"]), privacy: .public) \
            historicalReceipt=\(Self.stringValue(summary["historicalImuReceiptOldestAt"]), privacy: .public)\
            /\(Self.stringValue(summary["historicalImuReceiptNewestAt"]), privacy: .public)
            """
        )
    }

    private static func nativeTimestamp(from date: Date = Date()) -> String {
        ISO8601DateFormatter.string(
            from: date,
            timeZone: TimeZone(secondsFromGMT: 0) ?? .gmt,
            formatOptions: [.withInternetDateTime, .withFractionalSeconds]
        )
    }

    private static func intValue(_ value: Any?) -> Int {
        value as? Int ?? 0
    }

    private static func stringValue(_ value: Any?) -> String {
        value as? String ?? "none"
    }
}

private struct DiagnosticScreen: View {
    @State private var model = DiagnosticModel()

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                Text(model.status)
                LabeledContent("Motion samples", value: model.capture.count.formatted())
                LabeledContent("Strap time", value: model.capture.sourceSeconds.map { timestamp in
                    Date(timeIntervalSince1970: TimeInterval(timestamp)).formatted(date: .omitted, time: .standard)
                } ?? "—")
                LabeledContent(
                    "Received at",
                    value: model.capture.receipt?.formatted(date: .omitted, time: .standard) ?? "—"
                )
                LabeledContent(
                    "Longest gap",
                    value: model.capture.longestGap.formatted(.number.precision(.fractionLength(2))) + " s"
                )
                Button("Start streaming", action: model.start)
                    .disabled(!model.canStart)
                Button("Disconnect", action: model.disconnect)
                    .disabled(!model.canDisconnect)
            }
            .font(.caption)
        }
    }
}
