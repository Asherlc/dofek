import XCTest
@testable import WhoopBLE

extension WhoopBleSampleStoreTests {
    func testUnknownRecordMarkerDoesNotAcquireAnUnverifiedErasureClock() throws {
        let store = try WhoopBleSampleStore(directory: directory())
        try store.configure(owner)
        try store.advanceErasureCutoff(to: XCTUnwrap(ISO8601DateFormatter().date(from: "2026-10-28T00:00:00Z")))
        var bytes = try capturedWhoopR18Data()
        bytes[10] = 0x81
        let crc = WhoopBleFrameParser.crc32ieee(Data(bytes[8..<(bytes.count - 4)]))
        for index in 0..<4 { bytes[bytes.count - 4 + index] = UInt8(truncatingIfNeeded: crc >> (index * 8)) }
        let frame = try XCTUnwrap(WhoopBleFrameParser.parseFrame(bytes))
        let record = try XCTUnwrap(WhoopBleSensorRecord.serialize(
            frame: frame, deviceInfo: [:], receivedAt: Date(timeIntervalSince1970: 1_800_000_000)))
        try store.append(deviceId: "a", samplesByStream: [:], sensorRecords: [record])
        XCTAssertEqual(try store.queuedCount(stream: .sensorRecords), 1)
    }

    func testLateHistoricalTemperatureCannotResurrectDataBeforeErasure() throws {
        let store = try WhoopBleSampleStore(directory: directory())
        try store.configure(owner)
        try store.advanceErasureCutoff(to: XCTUnwrap(ISO8601DateFormatter().date(from: "2026-10-28T00:00:00Z")))
        let frame = try XCTUnwrap(WhoopBleFrameParser.parseFrame(capturedWhoopR18Data()))
        let record = try XCTUnwrap(WhoopBleSensorRecord.serialize(
            frame: frame, deviceInfo: [:], receivedAt: Date(timeIntervalSince1970: 1_800_000_000)))
        try store.append(deviceId: "a", samplesByStream: [:], sensorRecords: [record])
        XCTAssertEqual(try store.queuedCount(stream: .sensorRecords), 0)
        XCTAssertEqual(try store.statistics(stream: .sensorRecords)["erasureDiscardedCount"] as? Int, 1)
    }

    func testLateHistoricalImuPacketCannotRestoreDataBeforeErasure() throws {
        let store = try WhoopBleSampleStore(directory: directory())
        try store.configure(owner)
        // Use the captured source clock in a constructed historical IMU envelope.
        var bytes = try capturedWhoopR18Data()
        bytes[8] = 0x34
        let crc = WhoopBleFrameParser.crc32ieee(Data(bytes[8..<(bytes.count - 4)]))
        for index in 0..<4 { bytes[bytes.count - 4 + index] = UInt8(truncatingIfNeeded: crc >> (index * 8)) }
        let frame = try XCTUnwrap(WhoopBleFrameParser.parseFrame(bytes))
        let sourceTime = TimeInterval(frame.dataTimestamp) + TimeInterval(frame.subSeconds) / 32_768
        let receipt = Date(timeIntervalSince1970: 1_800_000_000)
        let record = try XCTUnwrap(WhoopBleSensorRecord.serialize(frame: frame, deviceInfo: [:], receivedAt: receipt))
        XCTAssertEqual(record.sourceTime, sourceTime)
        try store.advanceErasureCutoff(to: Date(timeIntervalSince1970: sourceTime))
        try store.append(deviceId: "a", samplesByStream: [:], sensorRecords: [record])
        XCTAssertEqual(try store.queuedCount(stream: .sensorRecords), 0)
        XCTAssertEqual(try store.statistics(stream: .sensorRecords)["erasureDiscardedCount"] as? Int, 1)
    }

    func testSensorRecordCutoffCapsFutureDeviceClockAtReceipt() throws {
        let store = try WhoopBleSampleStore(directory: directory())
        try store.configure(owner)
        let receipt = Date(timeIntervalSince1970: 1)
        let frame = try XCTUnwrap(WhoopBleFrameParser.parseFrame(capturedWhoopR18Data()))
        let record = try XCTUnwrap(WhoopBleSensorRecord.serialize(frame: frame, deviceInfo: [:], receivedAt: receipt))
        XCTAssertGreaterThan(try XCTUnwrap(record.sourceTime), receipt.timeIntervalSince1970)
        try store.advanceErasureCutoff(to: receipt)
        try store.append(deviceId: "a", samplesByStream: [:], sensorRecords: [record])
        XCTAssertEqual(try store.queuedCount(stream: .sensorRecords), 0)
        XCTAssertEqual(try store.statistics(stream: .sensorRecords)["erasureDiscardedCount"] as? Int, 1)
    }
}
