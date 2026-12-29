import SQLite3
import XCTest
@testable import WhoopBLE

extension WhoopBleBackgroundUploaderTests {
    func testAppendSummaryIncludesCompressedInboxBytesAndSaturates() {
        var summary = WhoopQueueWriteSummary()
        summary.recordAppend(measurement: nil, sampleCount: 2, checkpointObservation: nil, compressedInboxBytes: 0,
                             insertedChunkCount: 0)
        XCTAssertEqual(summary.asDictionary["appendCompressedInboxBytes"], 0)
        summary.recordAppend(measurement: nil, sampleCount: 1, checkpointObservation: nil, compressedInboxBytes: Int.max,
                             insertedChunkCount: 1)
        XCTAssertEqual(summary.asDictionary["appendCompressedInboxBytes"], 0)
        summary.recordAppend(measurement: WhoopSQLiteWriteMeasurement(walPagesWritten: 3, walPagesSpilled: 0),
                             sampleCount: 2, checkpointObservation: nil, compressedInboxBytes: 19, insertedChunkCount: 0)
        XCTAssertEqual(summary.asDictionary["appendCompressedInboxBytes"], 19)
        summary.recordAppend(measurement: WhoopSQLiteWriteMeasurement(walPagesWritten: 1, walPagesSpilled: 0),
                             sampleCount: 0, checkpointObservation: nil, compressedInboxBytes: Int.max, insertedChunkCount: 0)
        XCTAssertEqual(summary.asDictionary["appendCompressedInboxBytes"], Int.max)
        summary.recordAppend(measurement: WhoopSQLiteWriteMeasurement(walPagesWritten: 1, walPagesSpilled: 0),
                             sampleCount: 0, checkpointObservation: nil, compressedInboxBytes: 0, insertedChunkCount: 0)
        XCTAssertEqual(summary.asDictionary["appendCompressedInboxBytes"], Int.max)
    }

    func testAppendSummarySeparatesCommittedChunkShapesAt512ByteBoundary() {
        var summary = WhoopQueueWriteSummary()
        summary.recordAppend(
            measurement: WhoopSQLiteWriteMeasurement(walPagesWritten: 2, walPagesSpilled: 0),
            sampleCount: 1, checkpointObservation: nil, compressedInboxBytes: 200,
            insertedChunkCount: 1
        )
        summary.recordAppend(
            measurement: WhoopSQLiteWriteMeasurement(walPagesWritten: 4, walPagesSpilled: 1),
            sampleCount: 1, checkpointObservation: nil, compressedInboxBytes: 512,
            insertedChunkCount: 1
        )
        summary.recordAppend(
            measurement: WhoopSQLiteWriteMeasurement(walPagesWritten: 5, walPagesSpilled: 2),
            sampleCount: 1, checkpointObservation: nil, compressedInboxBytes: 513,
            insertedChunkCount: 1
        )
        summary.recordAppend(
            measurement: WhoopSQLiteWriteMeasurement(walPagesWritten: 7, walPagesSpilled: 2),
            sampleCount: 2, checkpointObservation: nil, compressedInboxBytes: 350,
            insertedChunkCount: 2
        )

        XCTAssertEqual(summary.asDictionary["appendSingleSmallChunkCount"], 2)
        XCTAssertEqual(summary.asDictionary["appendSingleSmallChunkWalPagesWritten"], 6)
        XCTAssertEqual(summary.asDictionary["appendSingleSmallChunkCompressedBytes"], 712)
        XCTAssertEqual(summary.asDictionary["appendSingleLargeChunkCount"], 1)
        XCTAssertEqual(summary.asDictionary["appendSingleLargeChunkWalPagesWritten"], 5)
        XCTAssertEqual(summary.asDictionary["appendSingleLargeChunkCompressedBytes"], 513)
        XCTAssertEqual(summary.asDictionary["appendMultipleChunksCount"], 1)
        XCTAssertEqual(summary.asDictionary["appendMultipleChunksWalPagesWritten"], 7)
        XCTAssertEqual(summary.asDictionary["appendMultipleChunksCompressedBytes"], 350)

        summary.recordAppend(
            measurement: nil, sampleCount: 1, checkpointObservation: nil, compressedInboxBytes: 900,
            insertedChunkCount: 1
        )
        XCTAssertEqual(summary.asDictionary["appendSingleLargeChunkCount"], 1)
        XCTAssertEqual(summary.asDictionary["appendSingleLargeChunkCompressedBytes"], 513)
    }

    func testIMUBodyWriteFailureStillSubmitsRealtimeAndReportsError() throws {
        var errors: [Error] = []
        let (uploader, store, transport) = try setup(reportError: { errors.append($0) })
        try uploader.append(deviceId: "a", samplesByStream: [.imu: rows])
        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try settle(uploader)
        let (batch, _) = try XCTUnwrap(store.reserve(stream: .imu))
        // A directory at the exact output path makes atomic file replacement fail.
        try uploader.flush(); try settle(uploader)
        let imuRequest = try XCTUnwrap(transport.requests.first { $0.0.url?.path.contains("inertial") == true })
        transport.complete(try XCTUnwrap(transport.requests.firstIndex { $0.2 == imuRequest.2 }), status: 500)
        try settle(uploader)
        try FileManager.default.removeItem(at: imuRequest.1)
        try FileManager.default.createDirectory(at: imuRequest.1, withIntermediateDirectories: true)
        // Leave realtime available while forcing the earlier IMU stream to fail.
        transport.complete(try XCTUnwrap(transport.requests.firstIndex { $0.0.url?.path.contains("Realtime") == true }), status: 500)
        try settle(uploader)
        let before = transport.requests.count
        let errorsBefore = errors.count
        let writesBefore = try queueWriteSummary(uploader)
        try uploader.flush(); try settle(uploader)
        XCTAssertEqual(transport.requests.count, before + 1)
        XCTAssertTrue(transport.requests.last?.0.url?.path.contains("Realtime") == true)
        XCTAssertGreaterThan(errors.count, errorsBefore)
        XCTAssertEqual(try store.pendingBatches().first { $0.stream == .imu }?.id, batch.id)
        let writesAfter = try queueWriteSummary(uploader)
        XCTAssertEqual(try queueWriteValue(writesAfter, "newReservationBodyWriteCount"),
                       try queueWriteValue(writesBefore, "newReservationBodyWriteCount"))
        XCTAssertEqual(try queueWriteValue(writesAfter, "existingReservationBodyWriteCount"),
                       try queueWriteValue(writesBefore, "existingReservationBodyWriteCount") + 1)
        let successfulFile = try XCTUnwrap(transport.requests.last?.1)
        XCTAssertEqual(try queueWriteValue(writesAfter, "existingReservationBodyBytes") -
                       queueWriteValue(writesBefore, "existingReservationBodyBytes"),
                       try XCTUnwrap(successfulFile.resourceValues(forKeys: [.fileSizeKey]).fileSize))
    }

    func testUploadBodyWriteCountersSplitNewReservationsFromExistingAndSaturate() {
        var summary = WhoopQueueWriteSummary()
        summary.recordUploadBodyWrite(isNewReservation: true, byteCount: 17)
        summary.recordUploadBodyWrite(isNewReservation: false, byteCount: 23)

        XCTAssertEqual(summary.asDictionary["newReservationBodyWriteCount"], 1)
        XCTAssertEqual(summary.asDictionary["newReservationBodyBytes"], 17)
        XCTAssertEqual(summary.asDictionary["existingReservationBodyWriteCount"], 1)
        XCTAssertEqual(summary.asDictionary["existingReservationBodyBytes"], 23)

        summary.recordUploadBodyWrite(isNewReservation: true, byteCount: Int.max)
        XCTAssertEqual(summary.asDictionary["newReservationBodyBytes"], Int.max)
    }

    func testUploadBodyReportsWrittenBytesForCompressedAndPlainFiles() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try FileManager.default.removeItem(at: directory) }
        let body = Data(String(repeating: "body", count: 500).utf8)

        let (compressedFile, isGzip, compressedBytes) = try WhoopUploadBody.write(
            body, to: directory.appendingPathComponent("compressed"), gzipSupported: true,
            writeIntervalBegin: nil, reportCompressionError: { XCTFail($0.localizedDescription) })
        XCTAssertTrue(isGzip)
        XCTAssertEqual(compressedBytes, try Data(contentsOf: compressedFile).count)
        XCTAssertLessThan(compressedBytes, body.count)

        let (plainFile, plainIsGzip, plainBytes) = try WhoopUploadBody.write(
            body, to: directory.appendingPathComponent("plain"), gzipSupported: false,
            writeIntervalBegin: nil, reportCompressionError: { XCTFail($0.localizedDescription) })
        XCTAssertFalse(plainIsGzip)
        XCTAssertEqual(plainBytes, body.count)
        XCTAssertEqual(plainBytes, try Data(contentsOf: plainFile).count)
    }

    func queueWriteSummary(_ uploader: WhoopBleBackgroundUploader) throws -> [String: Any] {
        try XCTUnwrap(try uploader.diagnostics()["queueWriteSummary"] as? [String: Any])
    }

    func queueWriteValue(_ summary: [String: Any], _ key: String) throws -> Int {
        try XCTUnwrap(summary[key] as? Int)
    }

    func storedCompressedInboxBytes(_ store: WhoopBleSampleStore) throws -> Int {
        try store.synchronized {
            let row = try XCTUnwrap(store.rows(
                "SELECT COALESCE(SUM(length(payload)), 0) AS bytes FROM sample_chunks"
            ).first)
            let bytes: Int = try store.field("bytes", in: row)
            return bytes
        }
    }

    func testQueueWriteSummaryExistsAfterAppend() throws {
        let (uploader, _, _) = try setup()

        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try settle(uploader)

        let summary = try queueWriteSummary(uploader)
        XCTAssertEqual(try queueWriteValue(summary, "appendTransactionCount"), 1)
        XCTAssertEqual(try queueWriteValue(summary, "appendSampleCount"), 1)
        XCTAssertGreaterThan(try queueWriteValue(summary, "appendWalPagesWritten"), 0)
        XCTAssertEqual(try queueWriteValue(summary, "appendMeasurementFailureCount"), 0)
        XCTAssertEqual(try queueWriteValue(summary, "appendSingleSmallChunkCount"), 1)
        XCTAssertGreaterThanOrEqual(
            try XCTUnwrap(uploader.sqliteCacheWritePages),
            try queueWriteValue(summary, "appendWalPagesWritten")
        )
    }

    func testAppendSummaryCountsCombinedInputsIncludingSensorRecordsAndImmediatelyErased() throws {
        let (uploader, store, _) = try setup()
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        try store.advanceErasureCutoff(to: try XCTUnwrap(formatter.date(from: "2026-10-28T00:00:02.000Z")))

        func sample(_ second: Int) -> [String: Any] {
            ["timestamp": String(format: "2026-10-28T00:00:%02d.000Z", second), "heartRateBpm": 70]
        }
        try uploader.append(
            deviceId: "a",
            samplesByStream: [.imu: [sample(1), sample(2)], .realtime: [sample(3)]],
            sensorRecords: [WhoopBleSensorRecord(payload: sample(3), sourceTime: nil)]
        )
        try settle(uploader)

        let summary = try queueWriteSummary(uploader)
        XCTAssertEqual(try queueWriteValue(summary, "appendTransactionCount"), 1)
        XCTAssertEqual(try queueWriteValue(summary, "appendSampleCount"), 4)
        let firstStoredBytes = try storedCompressedInboxBytes(store)
        XCTAssertGreaterThan(firstStoredBytes, 0)
        XCTAssertEqual(try queueWriteValue(summary, "appendCompressedInboxBytes"), firstStoredBytes)
        XCTAssertEqual(try queueWriteValue(summary, "appendMultipleChunksCount"), 1)
        XCTAssertEqual(try queueWriteValue(summary, "appendMultipleChunksCompressedBytes"), firstStoredBytes)

        try uploader.append(deviceId: "a", samplesByStream: [.realtime: [sample(1)]],
                            sensorRecords: [WhoopBleSensorRecord(payload: sample(2), sourceTime: nil)])
        try settle(uploader)
        let afterErasedAppend = try queueWriteSummary(uploader)
        XCTAssertEqual(try queueWriteValue(afterErasedAppend, "appendTransactionCount"), 2)
        XCTAssertEqual(try queueWriteValue(afterErasedAppend, "appendSampleCount"), 6)
        XCTAssertEqual(try storedCompressedInboxBytes(store), firstStoredBytes)
        XCTAssertEqual(try queueWriteValue(afterErasedAppend, "appendCompressedInboxBytes"), firstStoredBytes)
        XCTAssertEqual(try queueWriteValue(afterErasedAppend, "appendMultipleChunksCount"), 1)
    }

    func testUploaderAppendGroupsCountOnlyRetainedInsertedChunks() throws {
        let (uploader, store, _) = try setup()
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        try store.advanceErasureCutoff(to: try XCTUnwrap(formatter.date(from: "2026-10-28T00:00:02.000Z")))
        func sample(_ second: Int) -> [String: Any] {
            ["timestamp": String(format: "2026-10-28T00:00:%02d.000Z", second), "heartRateBpm": 70]
        }

        try uploader.append(deviceId: "a", samplesByStream: [.realtime: [sample(3)]])
        try settle(uploader)
        let afterSingle = try queueWriteSummary(uploader)
        XCTAssertEqual(try queueWriteValue(afterSingle, "appendSingleSmallChunkCount"), 1)

        try uploader.append(deviceId: "a", samplesByStream: [.imu: [sample(1)], .realtime: [sample(3)]])
        try settle(uploader)
        let afterPartialErasure = try queueWriteSummary(uploader)
        XCTAssertEqual(try queueWriteValue(afterPartialErasure, "appendSingleSmallChunkCount"), 2)

        try uploader.append(deviceId: "a", samplesByStream: [.realtime: [sample(1)]])
        try settle(uploader)
        let afterAllErased = try queueWriteSummary(uploader)
        XCTAssertEqual(try queueWriteValue(afterAllErased, "appendSingleSmallChunkCount"), 2)
        XCTAssertEqual(try queueWriteValue(afterAllErased, "appendMultipleChunksCount"), 0)
        XCTAssertEqual(try queueWriteValue(afterAllErased, "appendTransactionCount"), 3)
    }

    func testRolledBackAppendIsNotCounted() throws {
        let (uploader, store, _) = try setup()

        XCTAssertThrowsError(
            try uploader.append(deviceId: "a", samplesByStream: [
                .imu: rows, .realtime: [["timestamp": "bad"]],
            ])
        )
        try settle(uploader)
        let afterRollback = try queueWriteSummary(uploader)
        XCTAssertEqual(try queueWriteValue(afterRollback, "appendTransactionCount"), 0)
        XCTAssertEqual(try queueWriteValue(afterRollback, "appendCompressedInboxBytes"), 0)
        XCTAssertEqual(try queueWriteValue(afterRollback, "appendSingleSmallChunkCount"), 0)
        XCTAssertEqual(try queueWriteValue(afterRollback, "appendSingleLargeChunkCount"), 0)
        XCTAssertEqual(try queueWriteValue(afterRollback, "appendMultipleChunksCount"), 0)
        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try settle(uploader)

        let summary = try queueWriteSummary(uploader)
        XCTAssertEqual(try queueWriteValue(summary, "appendTransactionCount"), 1)
        XCTAssertEqual(try queueWriteValue(summary, "appendSampleCount"), 1)
        let storedBytes = try storedCompressedInboxBytes(store)
        XCTAssertEqual(try queueWriteValue(summary, "appendCompressedInboxBytes"), storedBytes)
        XCTAssertEqual(try queueWriteValue(summary, "appendSingleSmallChunkCount"), 1)
    }

    func testAcknowledgeAndReservationAreCountedSeparatelyFromAppend() throws {
        let (uploader, _, transport) = try setup()

        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try uploader.flush()
        try settle(uploader)
        transport.complete(0)
        try settle(uploader)

        let summary = try queueWriteSummary(uploader)
        XCTAssertEqual(try queueWriteValue(summary, "appendTransactionCount"), 1)
        XCTAssertEqual(try queueWriteValue(summary, "reservationTransactionCount"), 1)
        XCTAssertGreaterThan(try queueWriteValue(summary, "reservationWalPagesWritten"), 0)
        XCTAssertEqual(try queueWriteValue(summary, "acknowledgeTransactionCount"), 1)
        XCTAssertEqual(try queueWriteValue(summary, "acknowledgeSampleCount"), 1)
        XCTAssertGreaterThan(try queueWriteValue(summary, "acknowledgeWalPagesWritten"), 0)
        XCTAssertEqual(try queueWriteValue(summary, "newReservationBodyWriteCount"), 1)
        XCTAssertGreaterThan(try queueWriteValue(summary, "newReservationBodyBytes"), 0)
        XCTAssertEqual(try queueWriteValue(summary, "existingReservationBodyWriteCount"), 0)
        if sqlite3_libversion_number() >= 3_053_000 {
            XCTAssertEqual(try queueWriteValue(summary, "reservationCheckpointUnavailableReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "reservationCheckpointUnsupportedReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "reservationCheckpointEmptyReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "reservationCheckpointErrorReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "reservationCheckpointInvalidReads"), 0)
            XCTAssertGreaterThanOrEqual(try queueWriteValue(summary, "reservationCheckpointNotFullObservations"), 1)
        } else {
            XCTAssertGreaterThanOrEqual(try queueWriteValue(summary, "reservationCheckpointUnavailableReads"), 1)
            XCTAssertEqual(try queueWriteValue(summary, "reservationCheckpointUnsupportedReads"),
                           try queueWriteValue(summary, "reservationCheckpointUnavailableReads"))
            XCTAssertEqual(try queueWriteValue(summary, "reservationCheckpointEmptyReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "reservationCheckpointErrorReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "reservationCheckpointInvalidReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "reservationCheckpointFullObservations"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "reservationCheckpointNotFullObservations"), 0)
        }
    }

    func testPreviouslyReservedBatchCountsAsExistingReservationBodyWrite() throws {
        let (uploader, store, transport) = try setup()
        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        _ = try store.reserve(stream: .realtime)
        try uploader.flush()
        try settle(uploader)

        let summary = try queueWriteSummary(uploader)
        XCTAssertEqual(try queueWriteValue(summary, "newReservationBodyWriteCount"), 0)
        XCTAssertEqual(try queueWriteValue(summary, "existingReservationBodyWriteCount"), 1)
        XCTAssertGreaterThan(try queueWriteValue(summary, "existingReservationBodyBytes"), 0)
        XCTAssertEqual(transport.requests.count, 1)
    }

    func testNormalAppendRecordsKnownNotFullCheckpointWhenSupported() throws {
        let (uploader, _, _) = try setup()

        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try settle(uploader)

        let summary = try queueWriteSummary(uploader)
        if sqlite3_libversion_number() >= 3_053_000 {
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointUnavailableReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointUnsupportedReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointEmptyReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointErrorReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointInvalidReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointFullObservations"), 0)
            XCTAssertGreaterThanOrEqual(try queueWriteValue(summary, "appendCheckpointNotFullObservations"), 1)
        } else {
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointFullObservations"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointNotFullObservations"), 0)
            XCTAssertGreaterThanOrEqual(try queueWriteValue(summary, "appendCheckpointUnavailableReads"), 1)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointUnsupportedReads"),
                           try queueWriteValue(summary, "appendCheckpointUnavailableReads"))
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointEmptyReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointErrorReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointInvalidReads"), 0)
        }
    }

    func testAutoCheckpointYieldsRealFullObservationWhenSupported() throws {
        let (uploader, store, _) = try setup()
        try store.synchronized { try store.execute("PRAGMA wal_autocheckpoint = 1") }

        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try settle(uploader)

        let summary = try queueWriteSummary(uploader)
        if sqlite3_libversion_number() >= 3_053_000 {
            XCTAssertGreaterThanOrEqual(try queueWriteValue(summary, "appendCheckpointFullObservations"), 1)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointUnavailableReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointUnsupportedReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointEmptyReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointErrorReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointInvalidReads"), 0)
        } else {
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointFullObservations"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointNotFullObservations"), 0)
            XCTAssertGreaterThanOrEqual(try queueWriteValue(summary, "appendCheckpointUnavailableReads"), 1)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointUnsupportedReads"),
                           try queueWriteValue(summary, "appendCheckpointUnavailableReads"))
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointEmptyReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointErrorReads"), 0)
            XCTAssertEqual(try queueWriteValue(summary, "appendCheckpointInvalidReads"), 0)
        }
    }

    func testObservationLeavesMainDatabaseUnchangedWithAutocheckpointDisabled() throws {
        let (uploader, store, _) = try setup()
        try store.synchronized { try store.execute("PRAGMA wal_autocheckpoint = 0") }
        let databases = try store.synchronized { try store.rows("PRAGMA database_list") }
        let main = try XCTUnwrap(databases.first { $0["name"] as? String == "main" })
        let databaseURL = URL(fileURLWithPath: try XCTUnwrap(main["file"] as? String))
        let before = try Data(contentsOf: databaseURL)

        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try settle(uploader)

        let summary = try queueWriteSummary(uploader)
        XCTAssertGreaterThan(try queueWriteValue(summary, "appendWalPagesWritten"), 0)
        XCTAssertTrue(before == (try Data(contentsOf: databaseURL)))
    }

    func testQueueWriteSummaryResetsForNewUploader() throws {
        let (uploader, _, _) = try setup()
        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])

        let (fresh, _, _) = try setup()
        let summary = try queueWriteSummary(fresh)
        XCTAssertEqual(try queueWriteValue(summary, "appendTransactionCount"), 0)
        XCTAssertEqual(try queueWriteValue(summary, "appendSampleCount"), 0)
    }

    func testQueueWriteSummaryPreservesMissingVersusMeasuredZero() {
        var summary = WhoopQueueWriteSummary()
        summary.recordAppend(
            measurement: nil, sampleCount: 3, checkpointObservation: nil, compressedInboxBytes: 41,
            insertedChunkCount: 1)
        summary.recordAppend(
            measurement: WhoopSQLiteWriteMeasurement(walPagesWritten: 0, walPagesSpilled: 0),
            sampleCount: 0, checkpointObservation: nil, compressedInboxBytes: 0, insertedChunkCount: 0)
        summary.recordAppend(
            measurement: WhoopSQLiteWriteMeasurement(walPagesWritten: 2, walPagesSpilled: 0),
            sampleCount: 1, checkpointObservation: .invalid, compressedInboxBytes: 19, insertedChunkCount: 1)
        summary.recordAppend(
            measurement: WhoopSQLiteWriteMeasurement(walPagesWritten: 1, walPagesSpilled: 0),
            sampleCount: 1, checkpointObservation: .notFullyCheckpointed, compressedInboxBytes: 7,
            insertedChunkCount: 1)
        summary.recordReservation(
            measurement: WhoopSQLiteWriteMeasurement(walPagesWritten: 3, walPagesSpilled: 1),
            checkpointObservation: .notFullyCheckpointed)

        let dictionary = summary.asDictionary
        XCTAssertEqual(dictionary["appendTransactionCount"], 3)
        XCTAssertEqual(dictionary["appendSampleCount"], 5)
        XCTAssertEqual(dictionary["appendCompressedInboxBytes"], 26)
        XCTAssertEqual(dictionary["appendWalPagesWritten"], 3)
        XCTAssertEqual(dictionary["appendMeasurementFailureCount"], 1)
        XCTAssertEqual(dictionary["appendCheckpointFullObservations"], 0)
        XCTAssertEqual(dictionary["appendCheckpointNotFullObservations"], 1)
        XCTAssertEqual(dictionary["appendCheckpointUnavailableReads"], 1)
        XCTAssertEqual(dictionary["appendCheckpointUnsupportedReads"], 0)
        XCTAssertEqual(dictionary["appendCheckpointEmptyReads"], 0)
        XCTAssertEqual(dictionary["appendCheckpointErrorReads"], 0)
        XCTAssertEqual(dictionary["appendCheckpointInvalidReads"], 1)
        XCTAssertEqual(dictionary["reservationTransactionCount"], 1)
        XCTAssertEqual(dictionary["reservationCheckpointNotFullObservations"], 1)
        XCTAssertEqual(dictionary["reservationCheckpointUnsupportedReads"], 0)
        XCTAssertEqual(dictionary["reservationCheckpointEmptyReads"], 0)
        XCTAssertEqual(dictionary["reservationCheckpointErrorReads"], 0)
        XCTAssertEqual(dictionary["reservationCheckpointInvalidReads"], 0)
        XCTAssertNil(dictionary["reservationSampleCount"])
        XCTAssertEqual(summary.reservationAsDictionary["measuredReservationCount"], 1)
        XCTAssertEqual(summary.reservationAsDictionary["maxWalPagesWritten"], 3)
    }

    func testQueueWriteSummaryCountsEachUnavailableReasonInItsBucketAndAggregate() {
        var summary = WhoopQueueWriteSummary()
        let measurement = WhoopSQLiteWriteMeasurement(walPagesWritten: 1, walPagesSpilled: 0)
        for observation in [WhoopCheckpointObservation.unsupported, .empty, .error, .invalid] {
            summary.recordAppend(measurement: measurement, sampleCount: 1, checkpointObservation: observation,
                                 compressedInboxBytes: 0, insertedChunkCount: 0)
            summary.recordAcknowledge(measurement: measurement, sampleCount: 1, checkpointObservation: observation)
            summary.recordReservation(measurement: measurement, checkpointObservation: observation)
        }

        let dictionary = summary.asDictionary
        for stage in ["append", "acknowledge", "reservation"] {
            for reason in ["Unsupported", "Empty", "Error", "Invalid"] {
                XCTAssertEqual(dictionary["\(stage)Checkpoint\(reason)Reads"], 1)
            }
            XCTAssertEqual(dictionary["\(stage)CheckpointUnavailableReads"], 4)
            XCTAssertEqual(dictionary["\(stage)TransactionCount"], 4)
        }
    }

    func testCheckpointObservationSkipsMissingAndZeroPageMeasurements() throws {
        let (_, store, _) = try setup()
        store.synchronized {
            XCTAssertNil(store.checkpointObservation(for: nil))
            XCTAssertNil(
                store.checkpointObservation(
                    for: WhoopSQLiteWriteMeasurement(walPagesWritten: 0, walPagesSpilled: 1)))
        }
    }

    func testCheckpointObservationClassifiesFramePairsWithoutActiveCheckpoints() {
        XCTAssertEqual(WhoopCheckpointObservation(log: 0, checkpointed: 0), .empty)
        XCTAssertEqual(WhoopCheckpointObservation(log: -1, checkpointed: -1), .invalid)
        XCTAssertEqual(WhoopCheckpointObservation(log: 0, checkpointed: 1), .invalid)
        XCTAssertEqual(WhoopCheckpointObservation(log: 1, checkpointed: -1), .invalid)
        XCTAssertEqual(WhoopCheckpointObservation(log: 1, checkpointed: 2), .invalid)
        XCTAssertEqual(WhoopCheckpointObservation(log: 1, checkpointed: 0), .notFullyCheckpointed)
        XCTAssertEqual(WhoopCheckpointObservation(log: 2, checkpointed: 1), .notFullyCheckpointed)
        XCTAssertEqual(WhoopCheckpointObservation(log: 1, checkpointed: 1), .fullyCheckpointed)
    }

    func testCheckpointObservationClassifiesLockedReadAsErrorOnRealSQLite() throws {
        guard sqlite3_libversion_number() >= 3_053_000 else { return }
        let (_, store, _) = try setup()
        let measurement = WhoopSQLiteWriteMeasurement(walPagesWritten: 1, walPagesSpilled: 0)
        try store.synchronized {
            try store.transactionLocked {
                // The same connection holds the write transaction, so the
                // NOOP read cannot take its lock and reports a bounded error.
                XCTAssertEqual(store.checkpointObservation(for: measurement), .error)
            }
        }
    }
}
