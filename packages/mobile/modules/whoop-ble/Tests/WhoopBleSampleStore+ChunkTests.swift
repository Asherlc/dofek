import XCTest
@testable import WhoopBLE

extension WhoopBleSampleStoreTests {
    func testChunkReservationKeepsStableBodyAndPreviousBinaryCanAcknowledge() throws {
        let url = try directory()
        var store: WhoopBleSampleStore? = try WhoopBleSampleStore(directory: url)
        let probe = try SQLiteWorkProbe.opening { try XCTUnwrap(store) }.1
        try store!.configure(owner)
        try store!.append(deviceId: "a", samplesByStream: [.realtime: samples([1, 2])])
        try store!.append(deviceId: "a", samplesByStream: [.realtime: samples([3])])
        let (batch, bodyData) = try XCTUnwrap(store!.reserve(stream: .realtime, limit: 2))

        XCTAssertEqual(try probe.integer("SELECT COUNT(*) FROM samples"), 0)
        XCTAssertEqual(try probe.integer("SELECT SUM(count) FROM incoming_samples"), 1)
        XCTAssertEqual(try probe.integer("SELECT received FROM stats WHERE stream = 'realtime'"), 2)
        let snapshot = try store!.statistics(stream: .realtime)
        XCTAssertEqual(snapshot["count"] as? Int, 3)
        XCTAssertEqual(snapshot["oldestTimestamp"] as? String, "2026-10-28T00:00:01.000Z")
        XCTAssertEqual(snapshot["newestTimestamp"] as? String, "2026-10-28T00:00:03.000Z")
        store = nil

        let reopened = try WhoopBleSampleStore(directory: url)
        let (recovered, recoveredBody) = try XCTUnwrap(reopened.reserve(stream: .realtime, limit: 1))
        XCTAssertEqual(recovered.id, batch.id)
        XCTAssertEqual(recoveredBody, bodyData)
        try reopened.execute("""
            CREATE TABLE IF NOT EXISTS incoming_samples (
                id INTEGER PRIMARY KEY, stream TEXT NOT NULL, device TEXT NOT NULL,
                count INTEGER NOT NULL, oldest REAL NOT NULL, newest REAL NOT NULL, payload BLOB NOT NULL)
            """)
        try reopened.transaction {
            try reopened.execute("DELETE FROM samples WHERE batch = ?", [batch.id])
            try reopened.execute("DELETE FROM batches WHERE id = ?", [batch.id])
            try reopened.execute("UPDATE stats SET confirmed = confirmed + 2 WHERE stream = 'realtime'")
        }

        XCTAssertFalse(try reopened.acknowledge(id: batch.id, generation: batch.generation))
        let remaining = try XCTUnwrap(reopened.rows("SELECT COUNT(*) AS total FROM sample_chunks").first)
        XCTAssertEqual(remaining["total"] as? Int, 1)
        XCTAssertEqual(try reopened.queuedCount(stream: .realtime), 1)
    }

    func testPreviousBinaryCutoffReleasesAllChunksInOverlappingBatch() throws {
        let url = try directory()
        var store: WhoopBleSampleStore? = try WhoopBleSampleStore(directory: url)
        try store!.configure(owner)
        try store!.append(deviceId: "a", samplesByStream: [.realtime: samples([1, 3])])
        try store!.append(deviceId: "a", samplesByStream: [.realtime: samples([4])])
        let (batch, _) = try XCTUnwrap(store!.reserve(stream: .realtime))
        let cutoff = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-10-28T00:00:02Z"))
        try store!.setMetadata("cutoff", String(cutoff.timeIntervalSince1970))

        XCTAssertTrue(try store!.pendingBatches().isEmpty)
        XCTAssertEqual(try store!.rows("SELECT id FROM incoming_samples ORDER BY id").compactMap { $0["id"] as? Int }, [1, 2])
        store = nil

        let reopened = try WhoopBleSampleStore(directory: url)
        XCTAssertFalse(try reopened.acknowledge(id: batch.id, generation: batch.generation))
        let stats = try reopened.statistics(stream: .realtime)
        XCTAssertEqual(stats["receivedCount"] as? Int, 3)
        XCTAssertEqual(stats["erasureDiscardedCount"] as? Int, 1)
        let (next, nextBody) = try XCTUnwrap(reopened.reserve(stream: .realtime))
        XCTAssertNotEqual(next.id, batch.id)
        XCTAssertEqual(try uploadTimestamps(nextBody), [3, 4].map(timestamp))
    }

    func testChunkReservationPreservesPerDeviceFIFOAndSplitsOnlyOversizedHead() throws {
        let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: directory()) }
        try store.configure(owner)
        try store.append(deviceId: "a", samplesByStream: [.realtime: samples([1, 2, 3])])
        try store.append(deviceId: "b", samplesByStream: [.realtime: samples([4])])
        try store.append(deviceId: "a", samplesByStream: [.realtime: samples([5])])
        let (first, firstBody) = try XCTUnwrap(store.reserve(stream: .realtime, limit: 2))
        XCTAssertEqual(first.deviceId, "a")
        XCTAssertEqual(try uploadTimestamps(firstBody), [1, 2].map(timestamp))
        XCTAssertEqual(try probe.integer("SELECT COUNT(*) FROM samples"), 3)
        XCTAssertEqual(try probe.integer("SELECT COUNT(*) FROM incoming_samples"), 2)
        XCTAssertTrue(try store.acknowledge(id: first.id, generation: first.generation))

        for (device, second) in [("a", 3), ("b", 4), ("a", 5)] {
            let (next, nextBody) = try XCTUnwrap(store.reserve(stream: .realtime))
            XCTAssertEqual(next.deviceId, device)
            XCTAssertEqual(try uploadTimestamps(nextBody), [timestamp(second)])
            XCTAssertTrue(try store.acknowledge(id: next.id, generation: next.generation))
        }
        XCTAssertEqual(try store.queuedCount(stream: .realtime), 0)
    }

    func testSensorRecordByteLimitMaterializesOnlyTheOversizedChunk() throws {
        let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: directory()) }
        try store.configure(owner)
        let large = samples([1, 2, 3]).map { $0.merging(["frameHex": String(repeating: "ab", count: 50_000)]) { _, new in new } }
        try store.append(deviceId: "a", samplesByStream: [.sensorRecords: large])
        try store.append(deviceId: "a", samplesByStream: [.sensorRecords: samples([4])])
        let (limited, limitedBody) = try XCTUnwrap(store.reserve(stream: .sensorRecords))
        XCTAssertEqual(try uploadTimestamps(limitedBody), [1, 2].map(timestamp))
        XCTAssertLessThanOrEqual(limitedBody.count, WhoopUploadStream.sensorRecords.bodyLimit)
        XCTAssertEqual(try probe.integer("SELECT COUNT(*) FROM samples"), 3)
        XCTAssertEqual(try probe.integer("SELECT COUNT(*) FROM incoming_samples"), 1)
        XCTAssertTrue(try store.acknowledge(id: limited.id, generation: limited.generation))

        let (legacyTail, legacyTailBody) = try XCTUnwrap(store.reserve(stream: .sensorRecords))
        XCTAssertEqual(try uploadTimestamps(legacyTailBody), [timestamp(3)])
        XCTAssertTrue(try store.acknowledge(id: legacyTail.id, generation: legacyTail.generation))
        let (_, chunkBody) = try XCTUnwrap(store.reserve(stream: .sensorRecords))
        XCTAssertEqual(try uploadTimestamps(chunkBody), [timestamp(4)])
    }

    func testWholeEraseRetiresCorruptReservedChunksNewerThanCutoff() throws {
        let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: directory()) }
        try store.configure(owner)
        try store.append(deviceId: "a", samplesByStream: [.realtime: samples([3, 4])])
        let (batch, _) = try XCTUnwrap(store.reserve(stream: .realtime))
        try probe.executeFixture("UPDATE sample_chunks SET payload = X'00010203'")
        let cutoff = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-10-28T00:00:02Z"))
        try store.advanceErasureCutoff(to: cutoff)
        XCTAssertEqual(try store.pendingBatches().first?.id, batch.id)

        try store.advanceErasureCutoff(to: cutoff, discardInbox: true)
        XCTAssertFalse(try store.acknowledge(id: batch.id, generation: batch.generation))
        XCTAssertEqual(try probe.integer("SELECT COUNT(*) FROM sample_chunks"), 0)
        let stats = try store.statistics(stream: .realtime)
        XCTAssertEqual(stats["count"] as? Int, 0)
        XCTAssertEqual(stats["receivedCount"] as? Int, 2)
        XCTAssertEqual(stats["erasureDiscardedCount"] as? Int, 2)
    }

    func testLimitedQueueCountAndCorruptChunkReservationRollback() throws {
        let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: directory()) }
        try store.configure(owner)
        try store.append(deviceId: "a", samplesByStream: [.realtime: samples([1])])
        try duplicateChunk(id: 1, probe: probe)
        try probe.executeFixture("UPDATE sample_chunks SET count = 2 WHERE id = 2")
        XCTAssertEqual(try probe.withInstructionLimit(1_000) { try store.queuedCount(stream: .realtime, limit: 16) }, 16)
        XCTAssertThrowsError(try store.reserve(stream: .realtime))
        XCTAssertTrue(try store.pendingBatches().isEmpty)
        XCTAssertEqual(try probe.integer("SELECT COUNT(*) FROM sample_chunks WHERE batch IS NULL"), 10_001)
        XCTAssertEqual(try probe.integer("SELECT received FROM stats WHERE stream = 'realtime'"), 0)
    }

    func testExactQueueCountUsesConstantSQLiteWorkWithLargeChunkBacklog() throws {
        let url = try directory()
        do {
            let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: url) }
            try store.configure(owner)
            try store.append(deviceId: "a", samplesByStream: [.realtime: samples([1, 3])])
            try store.append(deviceId: "a", samplesByStream: [.realtime: samples([4])])
            try duplicateChunk(id: 2, probe: probe)

            let initialCount = try probe.withInstructionLimit(1_000) { try store.queuedCount(stream: .realtime, limit: Int.max) }
            XCTAssertEqual(initialCount, 10_003)
            let (original, _) = try XCTUnwrap(store.reserve(stream: .realtime, limit: 2))
            XCTAssertEqual(try store.queuedCount(stream: .realtime, limit: Int.max), 10_003)

            let cutoff = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-10-28T00:00:02Z"))
            try store.advanceErasureCutoff(to: cutoff)
            XCTAssertFalse(try store.acknowledge(id: original.id, generation: original.generation))
            XCTAssertEqual(try store.queuedCount(stream: .realtime, limit: Int.max), 10_002)

            let (batch, batchBody) = try XCTUnwrap(store.reserve(stream: .realtime, limit: 2))
            XCTAssertEqual(try uploadTimestamps(batchBody), [3, 4].map(timestamp))
            XCTAssertTrue(try probe.withInstructionLimit(2_000) {
                try store.acknowledge(id: batch.id, generation: batch.generation)
            })
            XCTAssertEqual(try store.queuedCount(stream: .realtime, limit: Int.max), 10_000)
        }

        let (reopened, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: url) }
        let reopenedCount = try probe.withInstructionLimit(1_000) { try reopened.queuedCount(stream: .realtime, limit: Int.max) }
        XCTAssertEqual(reopenedCount, 10_000)
        let stats = try reopened.statistics(stream: .realtime)
        XCTAssertEqual(stats["count"] as? Int, 10_000)
        XCTAssertEqual(stats["receivedCount"] as? Int, 10_003)
        XCTAssertEqual(stats["confirmedCount"] as? Int, 2)
        XCTAssertEqual(stats["erasureDiscardedCount"] as? Int, 1)
    }

    func testOwnerChangeClearsLargeChunkBacklogWithinSQLiteInstructionBudget() throws {
        let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: directory()) }
        try store.configure(owner)
        try store.append(deviceId: "a", samplesByStream: [.realtime: samples([1])])
        try duplicateChunk(id: 1, probe: probe)
        XCTAssertEqual(try store.queuedCount(stream: .realtime, limit: Int.max), 10_001)

        let nextOwner = WhoopUploadBinding(userId: "bob", serverURL: owner.serverURL)
        try probe.withInstructionLimit(4_000) { try store.configure(nextOwner) }
        XCTAssertEqual(try store.binding, nextOwner)
        XCTAssertEqual(try probe.integer("SELECT COUNT(*) FROM sample_chunks"), 0)
        XCTAssertEqual(try store.queuedCount(stream: .realtime), 0)

        try store.append(deviceId: "a", samplesByStream: [.realtime: samples([1])])
        let (batch, _) = try XCTUnwrap(store.reserve(stream: .realtime))
        try store.append(deviceId: "a", samplesByStream: [.realtime: samples([2])])
        XCTAssertTrue(try store.acknowledge(id: batch.id, generation: batch.generation))
        XCTAssertEqual(try store.queuedCount(stream: .realtime), 1)
        let cutoff = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-10-28T00:00:02Z"))
        try store.advanceErasureCutoff(to: cutoff)
        XCTAssertEqual(try store.queuedCount(stream: .realtime), 0)
    }

    private func duplicateChunk(id: Int, probe: SQLiteWorkProbe) throws {
        try probe.executeFixture("""
            WITH RECURSIVE sequence(value) AS (
                VALUES(1) UNION ALL SELECT value + 1 FROM sequence LIMIT 10000
            )
            INSERT INTO sample_chunks(stream, device, count, oldest, newest, payload)
                SELECT stream, device, count, oldest, newest, payload FROM sample_chunks, sequence WHERE id = \(id);
            """)
    }

    private func uploadTimestamps(_ bodyData: Data) throws -> [String] {
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: bodyData) as? [String: Any])
        let rows = try XCTUnwrap(body["samples"] as? [[String: Any]])
        return try rows.map { try XCTUnwrap($0["timestamp"] as? String) }
    }

    private func timestamp(_ second: Int) -> String {
        String(format: "2026-10-28T00:00:%02d.000Z", second)
    }
}
