import Foundation
import RNSentry

extension WhoopBleModule {
    func setFullHistoryRecordingEnabled(peripheralId: String, enabled: Bool) throws {
        try connectionManager.syncOnBleQueue {
            guard !captureSuspended, captureFailure == nil, lastKnownFullHistorySupported,
                  lastKnownDeviceId == peripheralId,
                  (connectionManager.connectedPeripheral?.identifier.uuidString ?? peripheralId) == peripheralId,
                  let identifier = UUID(uuidString: peripheralId) else {
                throw WhoopUploadError(message: "Motion recording requires the current supported WHOOP strap")
            }
            let uploader = try self.uploader
            if enabled {
                try uploader.setFullHistoryPreference(.enabled, for: identifier)
            } else if try uploader.fullHistoryPreference(for: identifier) != nil {
                try uploader.setFullHistoryPreference(.disablePending, for: identifier)
            }
            fullHistoryRecording = WhoopBleFullHistoryRecording()
            applyFullHistoryRecording()
            emitDeviceState()
        }
    }

    func applyFullHistoryRecording() {
        guard !captureSuspended, captureFailure == nil, lastKnownFullHistorySupported,
              let identifier = connectionManager.connectedPeripheral?.identifier,
              lastKnownDeviceId == identifier.uuidString,
              connectionManager.state == .ready || connectionManager.state == .streaming,
              connectionManager.hasCmdCharacteristic, connectionManager.hasCmdResponseCharacteristic else { return }
        do {
            guard let preference = try uploader.fullHistoryPreference(for: identifier) else { return }
            let request = fullHistoryRecording.start(enabled: preference == .enabled)
            connectionManager.writeToStrap(request.frame)
            connectionManager.bleQueue.asyncAfter(deadline: .now() + 5) { [weak self] in
                guard let self, self.fullHistoryRecording.expire(request.id) else { return }
                self.emitDeviceState()
            }
        } catch {
            SentrySDK.capture(error: error)
            fullHistoryRecording.fail(error.localizedDescription)
            emitDeviceState()
        }
    }

    func receiveFullHistoryRecordingReply(_ frame: WhoopFrame) {
        guard !captureSuspended, captureFailure == nil,
              let identifier = connectionManager.connectedPeripheral?.identifier, lastKnownDeviceId == identifier.uuidString,
              let request = fullHistoryRecording.receive(frame) else { return }
        if fullHistoryRecording.status == .accepted, !request.enabled {
            do {
                try uploader.setFullHistoryPreference(nil, for: identifier)
            } catch {
                SentrySDK.capture(error: error)
                fullHistoryRecording.fail(error.localizedDescription)
            }
        }
        emitDeviceState()
    }

    static func makeHistoryObserver(
        for module: WhoopBleModule, queue: DispatchQueue
    ) -> WhoopBleHistoryReconnectObserver {
        // The purge stores the monotonic erasure cutoff in UserDefaults (and
        // mirrors it into SQLite); the observer reads it once per window.
        WhoopBleHistoryReconnectObserver(
            queue: queue,
            deviceErasureCutoff: {
                (UserDefaults.standard.object(forKey: deviceErasureCutoffKey) as? Date)?
                    .timeIntervalSince1970
            },
            publish: { [weak module] in module?.recordHistoryReconnectSummary($0) }
        )
    }

    func setManagedHistoryEnabled(peripheralId: String, enabled: Bool) throws {
        try self.connectionManager.syncOnBleQueue {
            guard !self.captureSuspended, self.lastKnownHistorySupported,
                  self.lastKnownDeviceId == peripheralId,
                  (self.connectionManager.connectedPeripheral?.identifier.uuidString ?? peripheralId) == peripheralId,
                  let identifier = UUID(uuidString: peripheralId) else {
                throw WhoopUploadError(message: "History sync settings require the current supported WHOOP strap")
            }
            if !enabled { self.stopManagedHistory() }
            do {
                try self.uploader.setManagedHistoryEnabled(enabled, for: identifier)
            } catch {
                SentrySDK.capture(error: error)
                throw error
            }
            self.emitDeviceState()
        }
    }

    internal func startManagedHistoryIfEnabled() {
        guard managedHistoryPeripheralId != nil, connectionManager.state == .streaming,
              !frameParser.hasIncompleteFrame, !cmdFrameParser.hasIncompleteFrame else { return }
        historyOffload.start(send: sendHistoryCommand)
    }

    internal func stopManagedHistory() {
        managedHistoryPeripheralId = nil
        historyOffload.stop()
    }

    /// A reconnect summary carries sample-time bounds from the previous binding.
    /// Drop retained summaries when uploads are disabled or the account/server
    /// binding changes. Generic connection events keep their own lifecycle.
    internal func dropRetainedHistorySummaries() {
        connectionManager.syncOnBleQueue {
            connectionManager.clearHistorySummaries()
        }
    }

    internal func publishCaptureKindSummary() {
        guard !captureDiagnostics.captureKindSummaryPublished else { return }
        connectionManager.recordConnectionEvent(
            "capture_kind_summary",
            reason: "disconnect",
            captureSummary: captureDiagnostics.captureKindSummary
        )
        captureDiagnostics.markCaptureKindSummaryPublished()
    }

    internal func recordHistoryReconnectSummary(_ summary: WhoopBleHistoryReconnectSummary) {
        connectionManager.recordConnectionEvent(
            "history_reconnect_summary",
            reason: summary.endReason.rawValue,
            historySummary: summary.journalPayload
        )
    }

    internal func sendHistoryCommand(_ command: UInt8, _ arguments: Data) -> UInt8? {
        guard !captureSuspended, captureFailure == nil,
              let managedHistoryPeripheralId,
              connectionManager.connectedPeripheral?.identifier == managedHistoryPeripheralId,
              connectionManager.state == .ready || connectionManager.state == .streaming,
              connectionManager.hasCmdCharacteristic else { return nil }
        let data = WhoopBleFrameParser.buildCommandData(command: command, arguments: arguments)
        connectionManager.writeToStrap(data)
        return data[WhoopBleConstants.maverickHeaderSize + 1]
    }
}
