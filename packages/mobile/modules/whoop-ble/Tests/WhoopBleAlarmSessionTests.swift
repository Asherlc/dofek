import CoreBluetooth
import Foundation
import XCTest
@testable import WhoopBLE

final class WhoopBleAlarmSessionTests: XCTestCase {
    func testPublishesAlarmEventOnlyForMaverickService() async throws {
        let manager = WhoopBleConnectionManager()
        let session = WhoopBleAlarmSession(connectionManager: manager)
        let peripheral = TestWhoopPeripheralConnection()

        // The known-valid double-tap frame from WhoopBleAlarmProtocolTests.
        let bytes = try XCTUnwrap(Data(hexString: "aa0110000100208130000e0000f1536500000000d173f468"))
        let frame = try XCTUnwrap(WhoopBleFrameParser.parseFrame(bytes))
        let events = session.events()

        manager.syncOnBleQueue {
            manager.setConnectedPeripheral(peripheral)
            for service in [
                CBMutableService(type: WhoopBleConstants.gen4ServiceUUID, primary: true),
                CBMutableService(type: WhoopBleConstants.puffinServiceUUID, primary: true),
                nil,
                CBMutableService(type: WhoopBleConstants.maverickServiceUUID, primary: true),
            ] {
                manager.whoopService = service
                session.receiveEvent(frame)
            }
            session.finishEvents()
        }

        var published: [WhoopBleAlarmEvent] = []
        for await event in events { published.append(event) }

        XCTAssertEqual(published.count, 1)
        XCTAssertEqual(published.first?.kind, .doubleTap)
        XCTAssertEqual(published.first?.peripheralID, peripheral.identifier)
        XCTAssertEqual(published.first?.timestamp, Date(timeIntervalSince1970: 1_700_000_000))
    }
}
