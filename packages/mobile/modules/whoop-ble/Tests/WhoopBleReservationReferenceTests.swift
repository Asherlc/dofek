import XCTest
@testable import WhoopBLE

/// A new reservation must be a reference-only zero-length BLOB in the durable
/// queue. The request body is rebuilt from the tagged source rows when a
/// pending reservation is retried after a store reopen.
extension WhoopBleSampleStoreTests {
    func testReservationAndAcknowledgmentStayWithinBatchWriteBudgetAfterLegacyReopen() throws {
        let url = try directory()
        let referenceIdentity: String
        let referenceBody: Data
        let legacyIdentity: String
        let legacyBody: Data
        do {
            let store = try WhoopBleSampleStore(directory: url)
            try store.configure(owner)
            try store.execute("DROP TABLE batches")
            try store.execute("""
                CREATE TABLE batches (
                    id TEXT PRIMARY KEY, generation TEXT NOT NULL, stream TEXT NOT NULL UNIQUE,
                    device TEXT NOT NULL, body BLOB NOT NULL, count INTEGER NOT NULL)
                """)
            try store.append(deviceId: "a", samplesByStream: [.realtime: samples([1])])
            let (referenceBatch, body) = try XCTUnwrap(store.reserve(stream: .realtime))
            referenceIdentity = referenceBatch.generation + "." + referenceBatch.id
            referenceBody = body
            try store.append(deviceId: "a", samplesByStream: [.imu: samples([2])])
            let (legacyBatch, legacyReservationBody) = try XCTUnwrap(store.reserve(stream: .imu))
            legacyIdentity = legacyBatch.generation + "." + legacyBatch.id
            legacyBody = try JSONSerialization.data(
                withJSONObject: JSONSerialization.jsonObject(with: legacyReservationBody),
                options: [.prettyPrinted, .sortedKeys]
            )
            try store.execute("UPDATE batches SET body = ? WHERE id = ?", [legacyBody, legacyBatch.id])
        }

        let (migrated, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: url) }
        let (referenceRetry, retriedReferenceBody) = try XCTUnwrap(migrated.reserve(stream: .realtime))
        let (legacyRetry, retriedLegacyBody) = try XCTUnwrap(migrated.reserve(stream: .imu))
        XCTAssertEqual(referenceRetry.generation + "." + referenceRetry.id, referenceIdentity)
        XCTAssertEqual(retriedReferenceBody, referenceBody)
        XCTAssertEqual(legacyRetry.generation + "." + legacyRetry.id, legacyIdentity)
        XCTAssertEqual(retriedLegacyBody, legacyBody)

        XCTAssertTrue(try migrated.acknowledge(id: referenceRetry.id, generation: referenceRetry.generation))
        let cutoff = try XCTUnwrap(migrated.formatter.date(from: Self.reservationTimestamp(2)))
        try migrated.advanceErasureCutoff(to: cutoff)
        try migrated.append(deviceId: "a", samplesByStream: [.sensorRecords: samples([3])])
        let reserveStart = probe.cacheWrites
        let (newBatch, _) = try XCTUnwrap(migrated.reserve(stream: .sensorRecords))
        let reserveWrites = probe.cacheWrites - reserveStart
        XCTAssertLessThanOrEqual(reserveWrites, 6, "A fresh reservation rewrote more than six cache pages")
        let ackStart = probe.cacheWrites
        XCTAssertTrue(try migrated.acknowledge(id: newBatch.id, generation: newBatch.generation))
        let ackWrites = probe.cacheWrites - ackStart
        XCTAssertLessThanOrEqual(ackWrites, 6, "Acknowledging a fresh batch rewrote more than six cache pages")
        let reopened = try WhoopBleSampleStore(directory: url)
        XCTAssertNil(try reopened.reserve(stream: .realtime))
        XCTAssertNil(try reopened.reserve(stream: .imu))
    }

    func testNewChunkReservationStoresNoBodyAndRecoversIdenticalBodyAfterReopen() throws {
        let url = try directory()
        let storedLength: Int
        let storedType: String
        let originalBody: Data
        let originalIdentity: String
        do {
            let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: url) }
            try store.configure(owner)
            try store.append(deviceId: "a", samplesByStream: [.realtime: samples([1, 2])])
            try store.append(deviceId: "a", samplesByStream: [.realtime: samples([3])])
            let (batch, body) = try XCTUnwrap(store.reserve(stream: .realtime, limit: 2))
            originalBody = body
            originalIdentity = batch.generation + "." + batch.id
            storedLength = try probe.integer("SELECT length(body) FROM batches WHERE id = '\(batch.id)'")
            storedType = try store.field("type", in: XCTUnwrap(store.rows(
                "SELECT typeof(body) AS type FROM batches WHERE id = ?", [batch.id]
            ).first))
        }

        let reopened = try WhoopBleSampleStore(directory: url)
        try reopened.append(deviceId: "a", samplesByStream: [.realtime: samples([9])])
        let (recovered, recoveredBody) = try XCTUnwrap(reopened.reserve(stream: .realtime))
        XCTAssertEqual(storedType, "blob")
        XCTAssertEqual(
            storedLength, 0,
            "A new reservation duplicated the request body into SQLite; expected a reference-only zeroblob(0)"
        )
        XCTAssertEqual(recovered.generation + "." + recovered.id, originalIdentity)
        XCTAssertEqual(recovered.sampleCount, 2)
        XCTAssertEqual(recoveredBody, originalBody)
        XCTAssertEqual(try reservationTimestamps(recoveredBody), [1, 2].map(Self.reservationTimestamp))
    }

    func testNewIndexedReservationStoresNoBodyAndRecoversIdenticalBodyAfterReopen() throws {
        let url = try directory()
        let storedLength: Int
        let originalBody: Data
        let originalIdentity: String
        do {
            let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: url) }
            try store.configure(owner)
            try seedPersistedSamples(1, stream: .realtime, second: 1, probe: probe)
            try seedPersistedSamples(1, stream: .realtime, second: 2, probe: probe)
            let (batch, body) = try XCTUnwrap(store.reserve(stream: .realtime, limit: 2))
            originalBody = body
            originalIdentity = batch.generation + "." + batch.id
            storedLength = try probe.integer("SELECT length(body) FROM batches WHERE id = '\(batch.id)'")
        }

        let reopened = try WhoopBleSampleStore(directory: url)
        try reopened.append(deviceId: "a", samplesByStream: [.realtime: samples([9])])
        let (recovered, recoveredBody) = try XCTUnwrap(reopened.reserve(stream: .realtime))
        XCTAssertEqual(
            storedLength, 0,
            "A new indexed reservation duplicated the request body into SQLite; expected a reference-only zeroblob(0)"
        )
        XCTAssertEqual(recovered.generation + "." + recovered.id, originalIdentity)
        XCTAssertEqual(recovered.sampleCount, 2)
        XCTAssertEqual(recoveredBody, originalBody)
        XCTAssertEqual(try reservationTimestamps(recoveredBody), [1, 2].map(Self.reservationTimestamp))
    }

    func testLegacyNonemptyStoredBodyReturnsByteForByteOnRetry() throws {
        let url = try directory()
        let seededBody: Data
        let originalIdentity: String
        do {
            let store = try WhoopBleSampleStore(directory: url)
            try store.configure(owner)
            try store.append(deviceId: "a", samplesByStream: [.realtime: samples([1, 2])])
            let (batch, body) = try XCTUnwrap(store.reserve(stream: .realtime))
            originalIdentity = batch.generation + "." + batch.id
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            seededBody = try JSONSerialization.data(withJSONObject: json, options: [.prettyPrinted, .sortedKeys])
            XCTAssertNotEqual(seededBody, body, "The legacy fixture needs distinct whitespace")
            try store.execute("UPDATE batches SET body = ? WHERE id = ?", [seededBody, batch.id])
        }

        let reopened = try WhoopBleSampleStore(directory: url)
        let (recovered, recoveredBody) = try XCTUnwrap(reopened.reserve(stream: .realtime))
        XCTAssertEqual(recovered.generation + "." + recovered.id, originalIdentity)
        XCTAssertEqual(recoveredBody, seededBody)
    }

    func testReferenceOnlyChunkRetryFailsWhenItsSourceRowsAreMissing() throws {
        let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: directory()) }
        try store.configure(owner)
        try store.append(deviceId: "a", samplesByStream: [.realtime: samples([1, 2])])
        let (batch, _) = try XCTUnwrap(store.reserve(stream: .realtime))
        try probe.executeFixture("""
            DELETE FROM sample_chunks WHERE batch = '\(batch.id)';
            """)

        XCTAssertThrowsError(try store.reserve(stream: .realtime)) { error in
            XCTAssertEqual(
                (error as? WhoopBleSampleStore.StoreError)?.errorDescription,
                "WHOOP reservation has no source rows"
            )
        }
        XCTAssertEqual(try store.pendingBatches().map(\.id), [batch.id])
    }

    func testReferenceOnlyIndexedRetryFailsOnSourceCountMismatch() throws {
        let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: directory()) }
        try store.configure(owner)
        try seedPersistedSamples(2, stream: .realtime, second: 1, probe: probe)
        let (batch, _) = try XCTUnwrap(store.reserve(stream: .realtime, limit: 2))
        try probe.executeFixture("""
            DELETE FROM samples WHERE batch = '\(batch.id)'
                AND id = (SELECT MIN(id) FROM samples WHERE batch = '\(batch.id)');
            """)

        XCTAssertThrowsError(try store.reserve(stream: .realtime)) { error in
            XCTAssertEqual(
                (error as? WhoopBleSampleStore.StoreError)?.errorDescription,
                "WHOOP reservation source count does not match its body"
            )
        }
        XCTAssertEqual(try store.pendingBatches().map(\.id), [batch.id])
    }

    func testReferenceOnlyChunkRetryRejectsRetaggedForeignDevice() throws {
        let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: directory()) }
        try store.configure(owner)
        try store.append(deviceId: "a", samplesByStream: [.realtime: samples([1, 2])])
        try store.append(deviceId: "b", samplesByStream: [.realtime: samples([3, 4])])
        let (batch, _) = try XCTUnwrap(store.reserve(stream: .realtime, limit: 2))
        // Equal count: swapping the tagged source must not silently change the body.
        try probe.executeFixture("""
            DELETE FROM sample_chunks WHERE batch = '\(batch.id)';
            UPDATE sample_chunks SET batch = '\(batch.id)'
                WHERE id = (SELECT MIN(id) FROM sample_chunks WHERE device = 'b');
            """)

        XCTAssertThrowsError(try store.reserve(stream: .realtime)) { error in
            XCTAssertEqual(
                (error as? WhoopBleSampleStore.StoreError)?.errorDescription,
                "WHOOP reservation source identity does not match"
            )
        }
        XCTAssertEqual(try store.pendingBatches().map(\.id), [batch.id])
    }

    func testReferenceOnlyIndexedRetryRejectsRetaggedForeignStream() throws {
        let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: directory()) }
        try store.configure(owner)
        try seedPersistedSamples(2, stream: .realtime, second: 1, probe: probe)
        try seedPersistedSamples(2, stream: .imu, second: 2, probe: probe)
        let (batch, _) = try XCTUnwrap(store.reserve(stream: .realtime, limit: 2))
        try probe.executeFixture("""
            DELETE FROM samples WHERE batch = '\(batch.id)';
            UPDATE samples SET batch = '\(batch.id)'
                WHERE id IN (SELECT id FROM samples WHERE stream = 'imu' ORDER BY id LIMIT 2);
            """)

        XCTAssertThrowsError(try store.reserve(stream: .realtime)) { error in
            XCTAssertEqual(
                (error as? WhoopBleSampleStore.StoreError)?.errorDescription,
                "WHOOP reservation source identity does not match"
            )
        }
        XCTAssertEqual(try store.pendingBatches().map(\.id), [batch.id])
    }

    func testReferenceOnlyRetryRejectsOutOfRangeCountBeforeReadingSources() throws {
        let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: directory()) }
        try store.configure(owner)
        try seedPersistedSamples(2, stream: .realtime, second: 1, probe: probe)
        let (batch, _) = try XCTUnwrap(store.reserve(stream: .realtime, limit: 2))
        // Safely above the limit; Int.max would trap the pre-fix allocation.
        let invalidCount = WhoopUploadStream.realtime.batchLimit + 1
        try probe.executeFixture("UPDATE batches SET count = \(invalidCount) WHERE id = '\(batch.id)'")
        try probe.executeFixture("ALTER TABLE samples RENAME TO unavailable_samples")

        XCTAssertThrowsError(try store.reserve(stream: .realtime)) { error in
            XCTAssertEqual(
                (error as? WhoopBleSampleStore.StoreError)?.errorDescription,
                "WHOOP reservation has an invalid count"
            )
        }
        XCTAssertEqual(try store.pendingBatches().map(\.id), [batch.id])
    }

    private func reservationTimestamps(_ body: Data) throws -> [String] {
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        let rows = try XCTUnwrap(json["samples"] as? [[String: Any]])
        return try rows.map { try XCTUnwrap($0["timestamp"] as? String) }
    }

    private static func reservationTimestamp(_ second: Int) -> String {
        String(format: "2026-10-28T00:00:%02d.000Z", second)
    }
}
