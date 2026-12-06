import CoreBluetooth

extension WhoopBleConnectionManager {
    func peripheralConnection(_ peripheral: CBPeripheral) -> any WhoopBlePeripheralConnection {
        WhoopBleCoreBluetoothPeripheral(peripheral, central: ensureCentralManager())
    }

    @discardableResult
    func ensureCentralManager() -> any WhoopBleCentralManaging {
        if let existing = centralManager {
            return existing
        }

        let manager = CBCentralManager(
            delegate: bleDelegate,
            queue: bleQueue,
            options: [
                CBCentralManagerOptionShowPowerAlertKey: false,
                CBCentralManagerOptionRestoreIdentifierKey: Self.restoreIdentifier,
            ]
        )
        centralManager = manager
        return manager
    }

    func performFind(
        manager: any WhoopBleCentralManaging,
        completion: @escaping ([String: Any?]?) -> Void
    ) {
        connectionDiagnostics.lastFindResult = nil
        if let peripheral = connectedPeripheral {
            recordFindSelection(peripheralId: peripheral.identifier, source: .activeConnection)
            completion([
                "id": peripheral.identifier.uuidString,
                "name": peripheral.name,
            ])
            return
        }

        NSLog("[WhoopBLE] performFind: checking already-connected peripherals")
        for serviceUUID in WhoopBleConstants.allServiceUUIDs {
            let connected = manager.retrieveConnectedPeripherals(withServices: [serviceUUID])
            if let peripheral = connected.first {
                recordFindSelection(peripheralId: peripheral.identifier, source: .systemConnected)
                NSLog("[WhoopBLE] performFind: found connected peripheral %@ (%@)",
                      peripheral.identifier.uuidString, peripheral.name ?? "unnamed")
                completion([
                    "id": peripheral.identifier.uuidString,
                    "name": peripheral.name,
                ])
                return
            }
        }

        NSLog("[WhoopBLE] performFind: no connected peripheral found, scanning for 5s")
        findCompletion = completion
        setState(.scanning)
        manager.scanForPeripherals(
            withServices: WhoopBleConstants.allServiceUUIDs,
            options: nil
        )

        bleQueue.asyncAfter(deadline: .now() + 5) {
            if self.state == .scanning {
                NSLog("[WhoopBLE] performFind: scan timed out, no WHOOP found")
                self.recordConnectionEvent("find_finished", reason: "scan_timeout", scan: WhoopBleScanDiagnostics())
                manager.stopScan()
                self.setState(.idle)
                self.findCompletion?(nil)
                self.findCompletion = nil
            }
        }
    }

    func recordFindSelection(peripheralId: UUID, source: WhoopBleFindSource, scan: WhoopBleScanDiagnostics? = nil) {
        connectionDiagnostics.lastFindResult = (peripheralId, source)
        recordConnectionEvent("find_finished", peripheralId: peripheralId.uuidString, reason: source.rawValue, scan: scan)
    }
}
