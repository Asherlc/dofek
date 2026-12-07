import XCTest
import CoreBluetooth
@testable import WhoopBLE

final class WhoopBleUnsupportedDeviceTests: XCTestCase {
    func testServiceNotFoundRecordsBoundedDiscoveryResults() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        let manager = WhoopBleConnectionManager(connectionDiagnostics: journal)
        let known = WhoopBleConstants.deviceInformationServiceUUID
        let battery = WhoopBleConstants.batteryServiceUUID
        let cases: [([CBService]?, String, Int?, [String])] = [
            (nil, "unavailable", nil, []),
            ([], "empty", 0, []),
            ([CBMutableService(type: battery, primary: true),
              CBMutableService(type: CBUUID(string: "DEAD"), primary: true),
              CBMutableService(type: known, primary: true)], "returned", 3, [known.uuidString, battery.uuidString]),
        ]

        try manager.syncOnBleQueue {
            for (services, result, count, knownUUIDs) in cases {
                let peripheral = TestWhoopPeripheralConnection()
                peripheral.services = services
                if result == "returned" {
                    manager.findCompletions.append { _ in }
                    manager.setState(.scanning)
                    manager.handlePeripheralDiscovered(
                        peripheral, advertisedServices: [WhoopBleConstants.gen4ServiceUUID, CBUUID(string: "DEAD")]
                    )
                }
                manager.setConnectedPeripheral(peripheral)
                manager.setState(.discoveringServices)
                manager.handleServicesDiscovered(peripheral)

                let events = try XCTUnwrap(journal.payload["events"] as? [[String: Any]])
                let entry = try XCTUnwrap(events.last { $0["reason"] as? String == "NO_SERVICE" })
                XCTAssertEqual(entry["serviceDiscoveryResult"] as? String, result)
                XCTAssertEqual(entry["discoveredServiceCount"] as? Int, count)
                XCTAssertEqual(entry["discoveredRequestedServiceUUIDs"] as? [String], knownUUIDs)
                XCTAssertEqual(entry["lastFindSource"] as? String, result == "returned" ? "scan" : nil)
                if result == "returned" {
                    let selected = try XCTUnwrap(events.last { $0["event"] as? String == "find_finished" })
                    XCTAssertEqual(selected["reason"] as? String, "scan")
                    XCTAssertEqual(selected["peripheralId"] as? String, entry["peripheralId"] as? String)
                    XCTAssertEqual(selected["scanServiceUUIDs"] as? [String],
                                   WhoopBleConstants.allServiceUUIDs.map(\.uuidString))
                    XCTAssertEqual(selected["advertisedWhoopServiceUUIDs"] as? [String],
                                   [WhoopBleConstants.gen4ServiceUUID.uuidString])
                }
                XCTAssertEqual(manager.state, .idle)
            }
        }
    }

    func testServiceNotFoundMarksUnsupportedDeviceAndPublishesEvenForPassiveFailures() {
        let manager = WhoopBleConnectionManager()
        let observer = UnsupportedDeviceObserver()
        manager.delegate = observer
        let rejectedId = UUID()
        let rejected = TestWhoopPeripheralConnection(identifier: rejectedId, name: nil)

        manager.syncOnBleQueue {
            manager.autoReconnect = true
            manager.setConnectedPeripheral(rejected)
            manager.setState(.discoveringServices)
            manager.abortHandshake(with: .serviceNotFound) {}
            XCTAssertTrue(manager.unsupportedDevice)
            XCTAssertEqual(manager.rejectedUnsupportedPeripheral?.id, rejectedId)
            XCTAssertNil(manager.rejectedUnsupportedPeripheral?.name)
            XCTAssertEqual(manager.state, .idle)
            XCTAssertNil(manager.connectedPeripheral)
            XCTAssertFalse(manager.autoReconnect)
            XCTAssertEqual(observer.updates, [true])
            XCTAssertEqual(observer.statesAtUpdate, [.idle])
        }
    }

    func testCharacteristicsNotFoundDoesNotMarkUnsupportedDevice() {
        let manager = WhoopBleConnectionManager()
        let observer = UnsupportedDeviceObserver()
        manager.delegate = observer
        let peripheral = TestWhoopPeripheralConnection()

        manager.syncOnBleQueue {
            manager.autoReconnect = true
            manager.setConnectedPeripheral(peripheral)
            manager.setState(.discoveringServices)
            manager.abortHandshake(with: .characteristicsNotFound) {}
            XCTAssertFalse(manager.unsupportedDevice)
            XCTAssertNil(manager.rejectedUnsupportedPeripheral)
            XCTAssertEqual(manager.state, .idle)
            XCTAssertTrue(observer.updates.isEmpty)
        }
    }

    func testNewConnectionAttemptClearsUnsupportedDevice() {
        let manager = WhoopBleConnectionManager()
        let observer = UnsupportedDeviceObserver()
        manager.delegate = observer
        let rejected = TestWhoopPeripheralConnection(name: nil)
        let nextAttempt = TestWhoopPeripheralConnection()

        manager.syncOnBleQueue {
            manager.autoReconnect = true
            manager.setConnectedPeripheral(rejected)
            manager.setState(.discoveringServices)
            manager.abortHandshake(with: .serviceNotFound) {}
            XCTAssertTrue(manager.unsupportedDevice)

            manager.setConnectedPeripheral(nextAttempt)
            XCTAssertFalse(manager.unsupportedDevice)
            XCTAssertNil(manager.rejectedUnsupportedPeripheral)
            XCTAssertEqual(observer.updates, [true, false])
        }
    }

    func testIntentionalDisconnectClearsUnsupportedDevice() {
        let manager = WhoopBleConnectionManager()
        let observer = UnsupportedDeviceObserver()
        manager.delegate = observer
        let rejected = TestWhoopPeripheralConnection(name: nil)
        let cleared = expectation(description: "intentional disconnect clears unsupported device")

        manager.syncOnBleQueue {
            manager.setConnectedPeripheral(rejected)
            manager.setState(.discoveringServices)
            manager.abortHandshake(with: .serviceNotFound) {}
            XCTAssertTrue(manager.unsupportedDevice)
        }
        manager.disconnect {
            XCTAssertFalse(manager.unsupportedDevice)
            XCTAssertNil(manager.rejectedUnsupportedPeripheral)
            XCTAssertEqual(observer.updates, [true, false])
            cleared.fulfill()
        }
        wait(for: [cleared], timeout: 1)
    }
}

private final class UnsupportedDeviceObserver: WhoopBleConnectionManagerDelegate {
    var updates: [Bool] = []
    var statesAtUpdate: [ConnectionState] = []

    func connectionManager(_ manager: WhoopBleConnectionManager, didUpdateUnsupportedDevice value: Bool) {
        updates.append(value)
        statesAtUpdate.append(manager.state)
    }

    func connectionManagerDidBecomeReady(
        _: WhoopBleConnectionManager,
        peripheral _: any WhoopBlePeripheralConnection,
        cmdCharacteristic _: CBCharacteristic,
        wasStreaming _: Bool
    ) {}

    func connectionManagerDidDisconnect(
        _: WhoopBleConnectionManager,
        peripheralId _: String,
        error _: Error?
    ) {}

    func connectionManager(_: WhoopBleConnectionManager, didReceiveData _: Data) {}
    func connectionManager(_: WhoopBleConnectionManager, didReceiveCommandResponse _: Data) {}
}
