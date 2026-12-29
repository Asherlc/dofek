import XCTest
import CoreBluetooth
@testable import WhoopBLE

final class WhoopBleConnectionManagerDiscoveryTests: XCTestCase {
    func testFindRecordsWhyItFinishedWithoutAPeripheral() throws {
        for (state, reason, centralState) in [
            (CBManagerState.unauthorized, "bluetooth_unavailable", "unauthorized"),
            (.poweredOn, "scan_timeout", "poweredOn"),
        ] {
            let suite = UUID().uuidString
            let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
            defer { defaults.removePersistentDomain(forName: suite) }
            let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
            let manager = WhoopBleConnectionManager(connectionDiagnostics: journal)
            let central = TestWhoopCentralManager()
            manager.syncOnBleQueue {
                central.state = state
                manager.centralManager = central
                if state == .unauthorized {
                    manager.setConnectedPeripheral(TestWhoopPeripheralConnection())
                }
                manager.handleCentralManagerStateUpdated(state)
            }
            let finished = expectation(description: reason)
            manager.findWhoop { result in
                XCTAssertNil(result)
                finished.fulfill()
            }
            wait(for: [finished], timeout: 7)
            let events = manager.syncOnBleQueue { journal.payload["events"] as? [[String: Any]] ?? [] }
            let event = try XCTUnwrap(events.last { $0["event"] as? String == "find_finished" })
            XCTAssertEqual(event["reason"] as? String, reason)
            XCTAssertEqual(event["centralState"] as? String, centralState)
            XCTAssertNil(event["peripheralId"])
            XCTAssertEqual(event["scanServiceUUIDs"] as? [String],
                           state == .poweredOn ? WhoopBleConstants.allServiceUUIDs.map(\.uuidString) : nil)
        }
    }

    func testOverlappingFindsShareOneSelectedPeripheral() throws {
        for initialState in [CBManagerState.poweredOn, .unknown] {
            let suite = UUID().uuidString
            let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
            defer { defaults.removePersistentDomain(forName: suite) }
            let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
            let manager = WhoopBleConnectionManager(connectionDiagnostics: journal)
            let central = TestWhoopCentralManager()
            let peripheral = TestWhoopPeripheralConnection()
            central.state = initialState
            manager.centralManager = central
            let callers = expectation(description: "both callers receive the selected peripheral")
            callers.expectedFulfillmentCount = 2
            for _ in 0..<2 {
                manager.findWhoop { result in
                    XCTAssertEqual(result?["id"] as? String, peripheral.identifier.uuidString)
                    callers.fulfill()
                }
            }
            manager.syncOnBleQueue {
                if initialState == .unknown {
                    central.state = .poweredOn
                    manager.handleCentralManagerStateUpdated(.poweredOn)
                }
                XCTAssertEqual(central.scanCount, 1)
                manager.handlePeripheralDiscovered(peripheral, advertisedServices: nil)
            }
            wait(for: [callers], timeout: 1)
            let events = manager.syncOnBleQueue { journal.payload["events"] as? [[String: Any]] ?? [] }
            XCTAssertEqual(events.filter { $0["event"] as? String == "find_finished" }.count, 1)
        }
    }

    func testPowerLossDuringScanReportsBluetoothUnavailable() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        let manager = WhoopBleConnectionManager(connectionDiagnostics: journal)
        let central = TestWhoopCentralManager()
        manager.centralManager = central
        let finished = expectation(description: "Bluetooth loss finishes the search")
        manager.findWhoop { result in
            XCTAssertNil(result)
            finished.fulfill()
        }
        manager.syncOnBleQueue {
            XCTAssertTrue(central.isScanning)
            central.state = .poweredOff
            manager.handleCentralManagerStateUpdated(.poweredOff)
        }
        wait(for: [finished], timeout: 1)
        let events = manager.syncOnBleQueue { journal.payload["events"] as? [[String: Any]] ?? [] }
        let event = try XCTUnwrap(events.last { $0["event"] as? String == "find_finished" })
        XCTAssertEqual(event["reason"] as? String, "bluetooth_unavailable")
        XCTAssertNil(event["peripheralId"])
        XCTAssertEqual(event["centralState"] as? String, "poweredOff")
        XCTAssertEqual(event["scanServiceUUIDs"] as? [String], WhoopBleConstants.allServiceUUIDs.map(\.uuidString))
    }

    func testFindLabelsRetainedPeripheralAccordingToBluetoothConnectionState() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        let manager = WhoopBleConnectionManager(connectionDiagnostics: journal)
        manager.centralManager = TestWhoopCentralManager()
        let peripheral = TestWhoopPeripheralConnection()
        for (state, reason) in [(CBPeripheralState.connecting, "retained_peripheral"), (.connected, "active_connection")] {
            manager.syncOnBleQueue {
                peripheral.state = state
                manager.setConnectedPeripheral(peripheral)
            }
            let finished = expectation(description: reason)
            manager.findWhoop { result in
                XCTAssertEqual(result?["id"] as? String, peripheral.identifier.uuidString)
                finished.fulfill()
            }
            wait(for: [finished], timeout: 1)
            let events = manager.syncOnBleQueue { journal.payload["events"] as? [[String: Any]] ?? [] }
            XCTAssertEqual(events.last?["reason"] as? String, reason)
        }
    }

    func testDisconnectFinishesAllSearchCallers() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        let manager = WhoopBleConnectionManager(connectionDiagnostics: journal)
        let central = TestWhoopCentralManager()
        manager.centralManager = central
        let found = expectation(description: "both pending callers settle")
        found.expectedFulfillmentCount = 2
        for _ in 0..<2 {
            manager.findWhoop { result in
                XCTAssertNil(result)
                found.fulfill()
            }
        }
        let disconnected = expectation(description: "disconnect settled")
        manager.disconnect { disconnected.fulfill() }
        wait(for: [found, disconnected], timeout: 1)
        let events = manager.syncOnBleQueue { journal.payload["events"] as? [[String: Any]] ?? [] }
        let outcomes = events.filter { $0["event"] as? String == "find_finished" }
        XCTAssertEqual(outcomes.count, 1)
        XCTAssertEqual(outcomes.first?["reason"] as? String, "cancelled")
        XCTAssertEqual(outcomes.first?["connectionState"] as? String, "idle")
        XCTAssertFalse(central.isScanning)
    }
}
