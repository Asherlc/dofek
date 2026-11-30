import Foundation
import XCTest
@testable import WhoopBLE

final class WhoopBleAlarmProtocolTests: XCTestCase {
    func testSetFramePacksTheDocumentedRevisionFourRecord() throws {
        let bytes = WhoopBleAlarmCommand.set.frame(arguments: WhoopBleAlarmProtocol.setArguments(epoch: 1_700_000_000))
        let header = try XCTUnwrap(Data(hexString: "aa011c000001e381"))
        let record = try XCTUnwrap(Data(hexString: "040100f1536500002f980000000000000000071e00"))
        let frame = try XCTUnwrap(WhoopBleFrameParser.parseFrame(bytes))

        XCTAssertEqual(bytes.count, 36)
        XCTAssertEqual(Data(bytes.prefix(8)), header)
        XCTAssertEqual(frame.packetType, 35)
        XCTAssertEqual(frame.payload[2], 66)
        XCTAssertEqual(Data(frame.payload.dropFirst(3).dropLast(4)), record)
    }

    func testReadClearAndStopUseTheExpectedCommandsAndPadding() throws {
        let commands: [(WhoopBleAlarmCommand, Data, [UInt8])] = [
            (.read, WhoopBleAlarmProtocol.readArguments, [67, 4, 1, 0, 0, 0]),
            (.clear, WhoopBleAlarmProtocol.clearArguments, [69, 2, 1, 0, 0, 0]),
            (.stop, WhoopBleAlarmProtocol.stopArguments, [122, 1]),
        ]

        for (command, arguments, expectedBytes) in commands {
            let frame = try XCTUnwrap(WhoopBleFrameParser.parseFrame(command.frame(arguments: arguments)))
            XCTAssertEqual(Array(frame.payload.dropFirst(2).dropLast(4)), expectedBytes)
        }
    }

    func testReadReplyMatchesTheOriginatingSequenceAndDecodesTheEpoch() throws {
        // Synthetic frame built independently with CRC16-Modbus and zlib CRC32.
        let bytes = try XCTUnwrap(Data(hexString: "aa01200001002f81245b432a01040100f1536500002f980000000000000000071e000000c41e0ca6"))
        let frame = try XCTUnwrap(WhoopBleFrameParser.parseFrame(bytes))
        let reply = try XCTUnwrap(WhoopBleAlarmReply(frame))

        XCTAssertEqual(reply.command, .read)
        XCTAssertEqual(reply.originSequence, 42)
        XCTAssertEqual(reply.result, 1)
        XCTAssertEqual(reply.body.count, 23)
        XCTAssertEqual(WhoopBleAlarmProtocol.readSchedule(from: reply.body), .scheduled(epoch: 1_700_000_000))
    }

    func testReadReplyPreservesZeroTimeAsUnknown() {
        let empty = Data([4, 1] + [UInt8](repeating: 0, count: 21))
        var otherSlot = empty
        otherSlot[1] = 2
        var invalidPadding = empty
        invalidPadding[22] = 1

        XCTAssertEqual(WhoopBleAlarmProtocol.readSchedule(from: empty), .unknown)
        XCTAssertNil(WhoopBleAlarmProtocol.readSchedule(from: otherSlot))
        XCTAssertNil(WhoopBleAlarmProtocol.readSchedule(from: invalidPadding))
        XCTAssertNil(WhoopBleAlarmProtocol.readSchedule(from: Data(empty.prefix(10))))
    }

    func testClearAcknowledgementRequiresTheDocumentedRevision() {
        XCTAssertTrue(WhoopBleAlarmProtocol.isClearAcknowledgement(Data([2, 0, 0])))
        XCTAssertFalse(WhoopBleAlarmProtocol.isClearAcknowledgement(Data([1, 0, 0])))
        XCTAssertFalse(WhoopBleAlarmProtocol.isClearAcknowledgement(Data()))
    }

    func testPendingStopReplyPreservesItsStatus() throws {
        let bytes = try XCTUnwrap(Data(hexString: "aa010c0001002711245b7a2a0201000036b5cfb3"))
        let frame = try XCTUnwrap(WhoopBleFrameParser.parseFrame(bytes))
        let reply = try XCTUnwrap(WhoopBleAlarmReply(frame))

        XCTAssertEqual(reply.command, .stop)
        XCTAssertEqual(reply.originSequence, 42)
        XCTAssertEqual(reply.result, 2)
    }

    func testDoubleTapIncludesStrapTimeAndRejectsTruncatedEvent() throws {
        let device = UUID()
        let bytes = try XCTUnwrap(Data(hexString: "aa0110000100208130000e0000f1536500000000d173f468"))
        let incomplete = try XCTUnwrap(Data(hexString: "aa010c000100271130000e0000f15365c36fadc2"))
        let frame = try XCTUnwrap(WhoopBleFrameParser.parseFrame(bytes))
        let shortFrame = try XCTUnwrap(WhoopBleFrameParser.parseFrame(incomplete))
        let event = try XCTUnwrap(WhoopBleAlarmEvent(frame, peripheralID: device))

        XCTAssertEqual(event.kind, .doubleTap)
        XCTAssertEqual(event.timestamp, Date(timeIntervalSince1970: 1_700_000_000))
        XCTAssertEqual(event.peripheralID, device)
        XCTAssertNil(WhoopBleAlarmEvent(shortFrame, peripheralID: device))
        XCTAssertNil(WhoopBleAlarmReply(frame))
    }
}
