import XCTest
@testable import WhoopBLE

extension WhoopBleSampleStoreTests {
    func testSmallerPagesReduceMultiStreamAppendWALBytes() throws {
        let candidateDirectory = try directory()
        let controlDirectory = try directory()
        let (candidate, candidateProbe) = try SQLiteWorkProbe.opening {
            try WhoopBleSampleStore(directory: candidateDirectory)
        }
        let (control, controlProbe) = try SQLiteWorkProbe.opening {
            try WhoopBleSampleStore(directory: controlDirectory)
        }
        try candidate.configure(owner)
        try control.configure(owner)
        try setFixturePageSize(1024, probe: controlProbe)
        XCTAssertEqual(try candidateProbe.integer("PRAGMA page_size"), 512)
        for probe in [candidateProbe, controlProbe] {
            try probe.executeFixture("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0")
        }

        let deviceId = "00000000-0000-4000-8000-000000000000"
        let transactionCount = 300
        for index in 1...transactionCount {
            let timestamp = String(format: "2026-12-01T00:%02d:%02d.000Z", (index / 60) % 60, index % 60)
            var realtime = samples([index])[0]
            realtime["timestamp"] = timestamp
            realtime["frameHex"] = syntheticFrame(index: index, count: 250)
            var sensor = realtime
            sensor["captureId"] = String(format: "capture-%04d", index)
            let batch: [WhoopUploadStream: [[String: Any]]] = [
                .realtime: [realtime],
                .sensorRecords: [sensor],
            ]
            try candidate.append(deviceId: deviceId, samplesByStream: batch)
            try control.append(deviceId: deviceId, samplesByStream: batch)
        }

        let candidateBytes = try walBytes(directory: candidateDirectory)
        let controlBytes = try walBytes(directory: controlDirectory)
        let candidatePayloadBytes = try candidateProbe.integer("SELECT SUM(length(payload)) FROM sample_chunks")
        let controlPayloadBytes = try controlProbe.integer("SELECT SUM(length(payload)) FROM sample_chunks")
        XCTAssertEqual(candidatePayloadBytes, controlPayloadBytes)
        XCTAssertGreaterThanOrEqual(candidatePayloadBytes / transactionCount, 1_000)
        XCTAssertLessThanOrEqual(candidatePayloadBytes / transactionCount, 1_400)
        XCTAssertEqual(try candidate.queuedCount(stream: .realtime), transactionCount)
        XCTAssertEqual(try control.queuedCount(stream: .realtime), transactionCount)
        XCTAssertEqual(try candidate.queuedCount(stream: .sensorRecords), transactionCount)
        XCTAssertEqual(try control.queuedCount(stream: .sensorRecords), transactionCount)
        XCTAssertLessThan(candidateBytes, controlBytes)
        print("WAL: \(candidateBytes) vs \(controlBytes) bytes; payload \(candidatePayloadBytes)")
    }

    func testAutomaticCheckpointRetainsFourMegabyteTarget() throws {
        let url = try directory()
        let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: url) }
        defer { withExtendedLifetime(store) {} }
        try probe.executeFixture("CREATE TABLE checkpoint_probe(payload BLOB NOT NULL)")
        try probe.executeFixture("PRAGMA wal_checkpoint(TRUNCATE)")
        let databasePath = url.appendingPathComponent("samples.sqlite")
        let initialSize = try Data(contentsOf: databasePath).count

        try probe.executeFixture("INSERT INTO checkpoint_probe VALUES (zeroblob(2 * 1024 * 1024))")
        XCTAssertEqual(try Data(contentsOf: databasePath).count, initialSize, "2 MiB should stay in the WAL")

        try probe.executeFixture("INSERT INTO checkpoint_probe VALUES (zeroblob(3 * 1024 * 1024))")
        XCTAssertGreaterThan(try Data(contentsOf: databasePath).count, 5 * 1024 * 1024)
    }

    func testFreshQueueWritesFewerWALBytesPerNotification() throws {
        let currentDirectory = try directory()
        let legacyDirectory = try directory()
        let (current, currentProbe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: currentDirectory) }
        let (legacy, legacyProbe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: legacyDirectory) }
        try setFixturePageSize(4096, probe: legacyProbe)
        for (store, probe) in [(current, currentProbe), (legacy, legacyProbe)] {
            try store.configure(owner)
            try probe.executeFixture("PRAGMA wal_checkpoint(TRUNCATE)")
            for second in 1...20 {
                let realtime = samples([second])
                var record = realtime[0]
                record["frameHex"] = String(repeating: "a1", count: 124)
                try store.append(deviceId: "watch", samplesByStream: [.sensorRecords: [record], .realtime: realtime])
            }
            XCTAssertEqual(try store.queuedCount(stream: .sensorRecords), 20)
            XCTAssertEqual(try store.queuedCount(stream: .realtime), 20)
        }

        let currentBytes = try walBytes(directory: currentDirectory)
        let legacyBytes = try walBytes(directory: legacyDirectory)
        XCTAssertLessThan(currentBytes, legacyBytes * 6 / 10)
    }

    func testPageUpgradePreservesPendingBatchesAndErasureState() throws {
        for pageSize in [4096, 1024, 512] {
            let url = try directory()
            let batch = try seedPageUpgradeFixture(directory: url, pageSize: pageSize)
            try assertUpgradedQueue(directory: url, original: batch)
        }
    }

    func testPageUpgradeResumesFromRollbackJournalOnEitherSideOfRebuild() throws {
        for pageSize in [4096, 1024, 512] {
            let url = try directory()
            let batch = try seedPageUpgradeFixture(directory: url, pageSize: pageSize, journalMode: "DELETE")
            try assertUpgradedQueue(directory: url, original: batch)
        }
    }

    func testPageUpgradeRetriesAfterReaderReleasesLegacyWAL() throws {
        let url = try directory()
        let batch = try seedPageUpgradeFixture(directory: url)
        try SQLiteWorkProbe.withReadSnapshot(directory: url) {
            XCTAssertThrowsError(try WhoopBleSampleStore(directory: url))
        }
        try assertUpgradedQueue(directory: url, original: batch)
    }

    private func seedPageUpgradeFixture(
        directory: URL,
        pageSize: Int = 4096,
        journalMode: String = "WAL"
    ) throws -> WhoopReservation {
        var store: WhoopBleSampleStore? = try WhoopBleSampleStore(directory: directory)
        let probe = try SQLiteWorkProbe.opening { try XCTUnwrap(store) }.1
        try setFixturePageSize(pageSize, probe: probe, journalMode: journalMode)
        try XCTUnwrap(store).configure(owner)
        let cutoff = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-10-28T00:00:02Z"))
        try XCTUnwrap(store).advanceErasureCutoff(to: cutoff)

        guard journalMode == "WAL" else { return try captureFixtureSamples(in: XCTUnwrap(store)) }
        try probe.executeFixture("PRAGMA wal_checkpoint(TRUNCATE)")
        let databasePath = directory.appendingPathComponent("samples.sqlite")
        let checkpointed = try Data(contentsOf: databasePath)
        // Keep a read-only snapshot of the empty queue until the writer closes.
        // Closing the last writable connection cannot checkpoint past the reader.
        let batch = try SQLiteWorkProbe.withReadSnapshot(directory: directory) {
            let batch = try captureFixtureSamples(in: XCTUnwrap(store))
            store = nil
            return batch
        }
        XCTAssertEqual(try Data(contentsOf: databasePath), checkpointed)
        XCTAssertGreaterThan(try walBytes(directory: directory), 32)
        return batch
    }

    private func captureFixtureSamples(in store: WhoopBleSampleStore) throws -> WhoopReservation {
        try store.append(deviceId: "watch", samplesByStream: [.realtime: samples([1, 3, 4])])
        return try XCTUnwrap(store.reserve(stream: .realtime, limit: 1))
    }

    private func assertUpgradedQueue(directory: URL, original: WhoopReservation) throws {
        let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: directory) }
        XCTAssertEqual(try probe.integer("PRAGMA page_size"), 512)
        XCTAssertEqual(try store.rows("PRAGMA journal_mode").first?["journal_mode"] as? String, "wal")
        XCTAssertEqual(try probe.integer("PRAGMA synchronous"), 2)
        XCTAssertEqual(try store.binding, owner)
        XCTAssertEqual(try store.generation, original.batch.generation)
        let (recovered, recoveredBody) = try XCTUnwrap(store.reserve(stream: .realtime))
        XCTAssertEqual(recovered.id, original.batch.id)
        XCTAssertEqual(recoveredBody, original.body)
        XCTAssertTrue(try store.acknowledge(id: recovered.id, generation: recovered.generation))
        XCTAssertEqual(try store.queuedCount(stream: .realtime), 1)
        try store.append(deviceId: "watch", samplesByStream: [.realtime: samples([2])])
        XCTAssertEqual(try store.queuedCount(stream: .realtime), 1)
        XCTAssertEqual(try store.statistics(stream: .realtime)["receivedCount"] as? Int, 4)
        XCTAssertEqual(try store.statistics(stream: .realtime)["erasureDiscardedCount"] as? Int, 2)
        let (_, remainingBody) = try XCTUnwrap(store.reserve(stream: .realtime))
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: remainingBody) as? [String: Any])
        let samples = try XCTUnwrap(body["samples"] as? [[String: Any]])
        XCTAssertEqual(samples.count, 1)
        XCTAssertEqual(samples.first?["timestamp"] as? String, "2026-10-28T00:00:04.000Z")
    }

    private func setFixturePageSize(_ size: Int, probe: SQLiteWorkProbe, journalMode: String = "WAL") throws {
        try probe.executeFixture("PRAGMA journal_mode = DELETE; PRAGMA page_size = \(size); VACUUM; PRAGMA journal_mode = \(journalMode)")
        XCTAssertEqual(try probe.integer("PRAGMA page_size"), size)
    }

    private func syntheticFrame(index: Int, count: Int) -> String {
        (0..<count).map { offset in
            var value = UInt32(truncatingIfNeeded: index * 1_664_525 + offset * 1_013_904_223)
            value ^= value << 13
            value ^= value >> 17
            value ^= value << 5
            return String(format: "%02x", value & 0xff)
        }.joined()
    }

    private func walBytes(directory: URL) throws -> Int {
        let wal = directory.appendingPathComponent("samples.sqlite-wal")
        return try XCTUnwrap(wal.resourceValues(forKeys: [.fileSizeKey]).fileSize)
    }
}
