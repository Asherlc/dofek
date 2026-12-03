import CoreBluetooth
import XCTest
@testable import WhoopBLE

final class WhoopBleClientTests: XCTestCase {
    func testRequestedImuRecoversWhenHeartRateContinues() async throws {
        let manager = WhoopBleConnectionManager()
        var current: CFAbsoluteTime = 1_000
        let watchdog = WhoopBleDataWatchdog(queue: manager.bleQueue, now: { current })
        let client = WhoopBleClient(connectionManager: manager, watchdog: watchdog)
        let peripheral = TestWhoopPeripheralConnection()
        let command = CBMutableCharacteristic(
            type: CBUUID(string: "FD4B"), properties: .write, value: nil, permissions: .writeable
        )
        // Compact HR notification from the imu-activation-capture.tsv fixture.
        let heartRate = try XCTUnwrap(Data(hexString: "aa011800010022e128021d45c9690a373c01b00300000000000001000655e2c5"))
        manager.syncOnBleQueue {
            manager.setConnectedPeripheral(peripheral)
            manager.setDiscoveredCharacteristics(
                cmdCharacteristic: command, cmdResponseCharacteristic: nil, dataCharacteristic: nil
            )
            manager.setState(.ready)
        }

        try await client.startImuStreaming()
        manager.syncOnBleQueue {
            let initialWrites = peripheral.writes.count
            current += 10
            client.connectionManager(manager, didReceiveData: Self.imuFrame(type: 0x33))
            current += 6
            client.connectionManager(manager, didReceiveData: heartRate)
            watchdog.checkNow()
            XCTAssertEqual(peripheral.writes.count, initialWrites)

            current += 8
            client.connectionManager(manager, didReceiveData: Self.imuFrame(type: 0x34))
            current += 2
            client.connectionManager(manager, didReceiveData: heartRate)
            watchdog.checkNow()
            XCTAssertEqual(Self.commandPayloads(peripheral, after: initialWrites), [[0x6A, 1, 1, 0, 0, 0]])
        }

        await client.stopStreaming()
        try await client.startRealtimeStreaming()
        manager.syncOnBleQueue {
            let initialWrites = peripheral.writes.count
            current += 20
            client.connectionManager(manager, didReceiveData: heartRate)
            watchdog.checkNow()
            XCTAssertEqual(peripheral.writes.count, initialWrites)
        }
    }

    private static func commandPayloads(_ peripheral: TestWhoopPeripheralConnection, after count: Int) -> [[UInt8]] {
        peripheral.writes.dropFirst(count).map { Array($0.0.dropFirst(10).prefix(6)) }
    }

    private static func imuFrame(type: UInt8) -> Data {
        var payload = Data(count: 40)
        payload[0] = type
        payload[24] = 1
        payload[26] = 1
        var header = Data([0xAA, 1, 44, 0, 1, 0])
        var headerCrc = WhoopBleFrameParser.crc16modbus(header).littleEndian
        header.append(withUnsafeBytes(of: &headerCrc) { Data($0) })
        var payloadCrc = WhoopBleFrameParser.crc32ieee(payload).littleEndian
        return header + payload + withUnsafeBytes(of: &payloadCrc) { Data($0) }
    }
}
