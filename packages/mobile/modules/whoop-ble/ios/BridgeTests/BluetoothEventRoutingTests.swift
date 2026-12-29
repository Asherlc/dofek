import ExpoBleHeartRate
@testable import ExpoModulesCore
import ExpoModulesTestCore
import XCTest
@testable import ExpoWhoopBle

final class BluetoothEventRoutingTests: XCTestCase {
    @MainActor
    func testDeviceAndConnectionEventsReachOnlyTheirOwnModule() async throws {
        let context = TestAppContext()
        context.registerNativeModules(provider: BluetoothEventModulesProvider())
        let whoop = try XCTUnwrap(context.moduleRegistry.get(moduleWithName: "WhoopBle") as? WhoopBleModule)
        let monitor = try XCTUnwrap(context.moduleRegistry.get(moduleWithName: "BleHeartRate") as? BleHeartRateModule)
        let monitorEvents = monitor.definition().eventNames
        let deviceEvent = try XCTUnwrap(monitorEvents.first { $0.hasSuffix("DeviceStateChanged") })
        let connectionEvent = try XCTUnwrap(monitorEvents.first { $0.hasSuffix("ConnectionStateChanged") })
        let runtime = try context.runtime

        try await runtime.execute {
            _ = try runtime.eval("""
                globalThis.whoopDevices = [];
                globalThis.whoopConnections = [];
                globalThis.monitorDevices = [];
                globalThis.monitorConnections = [];
                expo.modules.WhoopBle.addListener('onDeviceStateChanged', event => whoopDevices.push(event.id));
                expo.modules.WhoopBle.addListener('onConnectionStateChanged', event => whoopConnections.push(event.peripheralId));
                expo.modules.BleHeartRate.addListener('\(deviceEvent)', event => monitorDevices.push(event.id));
                expo.modules.BleHeartRate.addListener('\(connectionEvent)', event => monitorConnections.push(event.peripheralId));
                """)
        }

        whoop.connectionManager.syncOnBleQueue {
            whoop.connectionManagerDidDisconnect(whoop.connectionManager, peripheralId: "whoop", error: nil)
        }
        // The WHOOP delegate publishes asynchronously on the main queue from the BLE queue.
        await withCheckedContinuation { continuation in
            DispatchQueue.main.async { continuation.resume() }
        }
        monitor.sendEvent(deviceEvent, ["id": "monitor", "connectionState": "connected"])
        monitor.sendEvent(connectionEvent, ["peripheralId": "monitor", "state": "connected"])

        let deliveries = try await runtime.execute {
            try runtime.eval("""
                JSON.stringify([whoopDevices, whoopConnections, monitorDevices, monitorConnections])
                """).asString()
        }
        XCTAssertEqual(deliveries, #"[[null],["whoop"],["monitor"],["monitor"]]"#)
    }
}

private final class BluetoothEventModulesProvider: ModulesProvider {
    override func getModuleClasses() -> [ExpoModuleTupleType] {
        [(WhoopBleModule.self, "WhoopBle"), (BleHeartRateModule.self, "BleHeartRate")]
    }
}
