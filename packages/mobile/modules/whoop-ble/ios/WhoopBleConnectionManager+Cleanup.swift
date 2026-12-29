import CoreBluetooth

extension WhoopBleConnectionManager {
    func cleanup() {
        if let peripheral = connectedPeripheral {
            if peripheral.state == .connected {
                [dataCharacteristic, cmdResponseCharacteristic, batteryLevelCharacteristic, batteryEventCharacteristic]
                    .compactMap { $0 }
                    .filter(\.isNotifying)
                    .forEach { peripheral.setNotifyValue(false, for: $0) }
            }
            peripheral.delegate = nil
        }
        resetConnectionReferences()
    }

    /// Drop retained reconnect summaries without clearing generic connection
    /// events; full erasure still uses `connectionDiagnostics.clear()`.
    func clearHistorySummaries() {
        connectionDiagnostics.removeHistorySummaries()
    }
}
