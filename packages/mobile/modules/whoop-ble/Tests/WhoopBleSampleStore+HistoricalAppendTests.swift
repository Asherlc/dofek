import XCTest
@testable import WhoopBLE

extension WhoopBleSampleStoreTests {
    private func historicalImuRows(_ seconds: [Int]) -> [[String: Any]] {
        let samples = seconds.enumerated().map { index, second in
            WhoopImuSample(
                timestampSeconds: UInt32(second), subSeconds: 0,
                sampleIndex: index, samplesInFrame: seconds.count,
                accelerometerX: Float(index) / 4096, accelerometerY: 0, accelerometerZ: 1,
                gyroscopeX: 0, gyroscopeY: 0, gyroscopeZ: 0
            )
        }
        return WhoopBleSampleSerializer.imu(samples)
    }

    func testHistoricalAppendReportsQueuedCountAndExactSourceBoundsAfterCommit() throws {
        let store = try WhoopBleSampleStore(directory: directory())
        try store.configure(owner)
        let rows = historicalImuRows([1_800_000_001, 1_800_000_002, 1_800_000_003])

        let result = try XCTUnwrap(store.append(
            deviceId: "watch", samplesByStream: [.imu: rows], historicalImuIndices: IndexSet([1, 2])
        ))

        XCTAssertEqual(result.queuedSampleCount, 2)
        XCTAssertEqual(try XCTUnwrap(result.oldestTime), 1_800_000_002, accuracy: 1)
        XCTAssertEqual(try XCTUnwrap(result.newestTime), 1_800_000_003, accuracy: 1)
        XCTAssertEqual(result.oldestTimestamp, rows[1]["timestamp"] as? String)
        XCTAssertEqual(result.newestTimestamp, rows[2]["timestamp"] as? String)
        XCTAssertEqual(try store.queuedCount(stream: .imu), 3, "All samples keep the existing queue semantics")
    }

    func testErasedHistoricalRowsAreExcludedFromCountAndBounds() throws {
        let store = try WhoopBleSampleStore(directory: directory())
        try store.configure(owner)
        try store.advanceErasureCutoff(to: Date(timeIntervalSince1970: 1_800_000_003))
        let rows = historicalImuRows([1_800_000_001, 1_800_000_002, 1_800_000_003])

        let result = try XCTUnwrap(store.append(
            deviceId: "watch", samplesByStream: [.imu: rows], historicalImuIndices: IndexSet([0, 1])
        ))

        XCTAssertEqual(result.queuedSampleCount, 0)
        XCTAssertNil(result.oldestTime)
        XCTAssertNil(result.newestTime)
        XCTAssertNil(result.oldestTimestamp)
        XCTAssertNil(result.newestTimestamp)
        XCTAssertEqual(try store.queuedCount(stream: .imu), 1)
        XCTAssertEqual(try store.statistics(stream: .imu)["erasureDiscardedCount"] as? Int, 2)
    }

    func testHistoricalAppendResultIsNilWithoutSelectedRowsOrOnRollback() throws {
        let store = try WhoopBleSampleStore(directory: directory())
        try store.configure(owner)
        let rows = historicalImuRows([1_800_000_001])

        XCTAssertNil(try store.append(deviceId: "watch", samplesByStream: [.imu: rows]))
        XCTAssertThrowsError(try store.append(
            deviceId: "watch",
            samplesByStream: [.imu: rows, .sensorRecords: [["timestamp": "bad"]]],
            historicalImuIndices: IndexSet([0])
        ))
        XCTAssertEqual(try store.queuedCount(stream: .imu), 1)
    }
}
