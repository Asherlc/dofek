import XCTest
@testable import WhoopBLE

final class WhoopBleSensorRecordTests: XCTestCase {
    func testImuPacketsRetainExactBytesAndReceiptEvenWithoutDecodedSamples() throws {
        let receivedAt = Date(timeIntervalSince1970: 1_800_000_000)
        for payload in [Data([0x33]), Data([0x34]), Data([0x2B, 21])] {
            let bytes = wireFrame(payload)
            let parser = WhoopBleFrameParser()
            XCTAssertTrue(parser.feed(bytes.prefix(9)).isEmpty)
            let frame = try XCTUnwrap(parser.feed(Data(bytes.dropFirst(9))).first)
            XCTAssertTrue(WhoopBleFrameParser.extractImuSamples(from: frame).isEmpty)
            let record = try XCTUnwrap(WhoopBleSensorRecord.serialize(
                frame: frame, deviceInfo: [:], receivedAt: receivedAt
            ))
            XCTAssertEqual(record.payload["timestamp"] as? String, "2027-01-15T08:00:00.000Z")
            XCTAssertEqual(record.payload["frameHex"] as? String, bytes.map { String(format: "%02x", $0) }.joined())
            XCTAssertNil(record.sourceTime)
        }
    }

    func testImuErasureClockNeverReadsThePayloadChecksumAsTimestamp() throws {
        // The seconds word is present, but the fraction lies in the checksum.
        let payload = Data([0x34]) + Data(count: 6) + Data([1, 0, 0, 0])
        let frame = try XCTUnwrap(WhoopBleFrameParser.parseFrame(wireFrame(payload)))
        let receipt = Date(timeIntervalSince1970: 1_800_000_000)
        let record = try XCTUnwrap(WhoopBleSensorRecord.serialize(frame: frame, deviceInfo: [:], receivedAt: receipt))
        XCTAssertNil(record.sourceTime)
    }

    func testCompleteImuClockWithZeroSecondsHasNoVerifiedSourceTime() throws {
        let payload = Data([0x34]) + Data(count: 12)
        let frame = try XCTUnwrap(WhoopBleFrameParser.parseFrame(wireFrame(payload)))
        let record = try XCTUnwrap(WhoopBleSensorRecord.serialize(frame: frame, deviceInfo: [:]))
        XCTAssertNil(record.sourceTime)
    }

    func testUnsupportedImuPacketLayoutsStayOutOfTheUploadBatch() throws {
        let wrongVersion = try XCTUnwrap(WhoopBleFrameParser.parseFrame(wireFrame(Data([0x33, 0]), version: 2)))
        let unrecognizedR21 = try XCTUnwrap(WhoopBleFrameParser.parseFrame(wireFrame(Data([0x2F, 21]))))
        XCTAssertNil(WhoopBleSensorRecord.serialize(frame: wrongVersion, deviceInfo: [:]))
        XCTAssertNil(WhoopBleSensorRecord.serialize(frame: unrecognizedR21, deviceInfo: [:]))
    }

    private func wireFrame(_ payload: Data, version: UInt8 = 1) -> Data {
        var bytes = Data([0xAA, version, UInt8(payload.count + 4), 0, 0, 1])
        let headerCrc = WhoopBleFrameParser.crc16modbus(bytes)
        bytes.append(contentsOf: [UInt8(truncatingIfNeeded: headerCrc), UInt8(headerCrc >> 8)])
        bytes.append(payload)
        let payloadCrc = WhoopBleFrameParser.crc32ieee(payload)
        for index in 0..<4 { bytes.append(UInt8(truncatingIfNeeded: payloadCrc >> (index * 8))) }
        return bytes
    }

    func testAdditionalSensorFramesRequireBothPacketTypeAndLayoutBytes() throws {
        for packetType: UInt8 in [43, 47] {
            for payload in [Data([packetType]), Data([packetType, 18])] {
                let bytes = wireFrame(payload)
                let frame = try XCTUnwrap(WhoopBleFrameParser.parseFrame(bytes))
                let record = WhoopBleSensorRecord.serialize(frame: frame, deviceInfo: [:])
                if bytes.count == 13 {
                    XCTAssertNil(record, "A CRC-valid frame without a layout must not poison an upload batch")
                } else {
                    XCTAssertEqual(bytes.count, 14)
                    XCTAssertNotNil(record, "The minimum server-accepted sensor frame must be retained")
                }
            }
        }
    }

    func testFullRealtimeFramesRetainTheirOtherwiseDiscardedOpticalRegion() throws {
        // A constructed transport-route variant, not a new optical field map.
        var bytes = try capturedWhoopR18Data()
        bytes[8] = 40
        let crc = WhoopBleFrameParser.crc32ieee(Data(bytes[8..<(bytes.count - 4)]))
        for index in 0..<4 { bytes[bytes.count - 4 + index] = UInt8(truncatingIfNeeded: crc >> (index * 8)) }
        let frame = try XCTUnwrap(WhoopBleFrameParser.parseFrame(bytes))
        let record = try XCTUnwrap(WhoopBleSensorRecord.serialize(frame: frame, deviceInfo: [:]))
        XCTAssertEqual(record.payload["frameHex"] as? String, bytes.map { String(format: "%02x", $0) }.joined())
    }
    func testFragmentedCaptureRetainsExactFrameAndIndependentReceptionTime() throws {
        let original = try capturedWhoopR18Data()
        let parser = WhoopBleFrameParser()
        XCTAssertTrue(parser.feed(Data(original.prefix(30))).isEmpty)
        let frame = try XCTUnwrap(parser.feed(Data(original.dropFirst(30))).first)
        XCTAssertEqual(frame.rawData, original)
        let record = try XCTUnwrap(WhoopBleSensorRecord.serialize(
            frame: frame, deviceInfo: ["name": "WHOOP", "firmware": "50.42.1.0"],
            receivedAt: Date(timeIntervalSince1970: 1_800_000_000)
        ))
        XCTAssertEqual(record.payload["timestamp"] as? String, "2027-01-15T08:00:00.000Z")
        XCTAssertEqual(record.payload["frameHex"] as? String, original.map { String(format: "%02x", $0) }.joined())
        XCTAssertNotNil(UUID(uuidString: try XCTUnwrap(record.payload["captureId"] as? String)))
        XCTAssertEqual((record.payload["deviceInfo"] as? [String: String])?["firmware"], "50.42.1.0")
    }

    func testDeviceInformationReadsKeepReportedValuesAndIgnoreOtherCharacteristics() {
        let manager = WhoopBleConnectionManager()
        XCTAssertTrue(manager.recordDeviceInformation(uuid: "2A26", data: Data("50.42.1.0".utf8)))
        XCTAssertTrue(manager.recordDeviceInformation(uuid: "2A24", data: Data("WHOOP MG".utf8)))
        XCTAssertFalse(manager.recordDeviceInformation(uuid: "FFFF", data: Data("unused".utf8)))
        XCTAssertEqual(manager.deviceInfo, ["firmware": "50.42.1.0", "model": "WHOOP MG"])
        manager.resetConnectionReferences()
        XCTAssertTrue(manager.deviceInfo.isEmpty)
    }
}
