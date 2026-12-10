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
    @ObservationIgnored private var streamTask: Task<Void, Never>?
    @ObservationIgnored private var pendingCapture = MotionCapture()
    @ObservationIgnored private var latestArrivalUptime: TimeInterval?
    @ObservationIgnored private var lastPublishUptime: TimeInterval?

    private(set) var capture = MotionCapture()
    private(set) var status = "Ready to scan"
    private(set) var canStart = true
    private(set) var canDisconnect = false

    func start() {
        guard canStart else { return }
        canStart = false
        pendingCapture = MotionCapture()
        capture = pendingCapture
        latestArrivalUptime = nil
        lastPublishUptime = nil
        status = "Scanning for WHOOP"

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
                try await client.startImuStreaming()
                self?.status = "Waiting for motion"
                self?.canDisconnect = true
                for await sample in samples {
                    guard !Task.isCancelled else { break }
                    self?.record(sample)
                }
            } catch {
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
        log.info("Disconnected after \(self.capture.count, privacy: .public) motion samples")
        status = "Disconnected"
        canDisconnect = false
        canStart = true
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

        if pendingCapture.count == 1 || pendingCapture.count.isMultiple(of: 500) {
            log.info(
                """
                Samples \(self.pendingCapture.count, privacy: .public), strap time \(sample.timestampSeconds, privacy: .public), \
                longest arrival gap \(self.pendingCapture.longestGap, privacy: .public)s
                """
            )
        }
        if lastPublishUptime.map({ uptime - $0 >= 1 }) ?? true {
            lastPublishUptime = uptime
            capture = pendingCapture
            status = "Receiving motion"
        }
    }

    private func fail(_ message: String) {
        client.disconnect()
        streamTask = nil
        status = message
        canStart = true
        log.error("Connection failed: \(message, privacy: .private)")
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
                LabeledContent("Received at", value: model.capture.receipt?.formatted(date: .omitted, time: .standard) ?? "—")
                LabeledContent("Longest gap", value: model.capture.longestGap.formatted(.number.precision(.fractionLength(2))) + " s")
                Button("Start streaming", action: model.start)
                    .disabled(!model.canStart)
                Button("Disconnect", action: model.disconnect)
                    .disabled(!model.canDisconnect)
            }
            .font(.caption)
        }
    }
}
