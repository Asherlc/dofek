import Foundation
import RNSentry

extension WhoopBleModule {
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
