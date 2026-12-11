import XCTest
@testable import WhoopBLE

private struct SensorRecordsReceiptRejectionCase {
    let name: String
    let stream: WhoopUploadStream
    let status: Int
    let body: (WhoopStoredBatch) -> String
    let responseURL: (WhoopStoredBatch) -> URL?
    let error: Error
}

extension WhoopBleBackgroundUploaderTests {
    func sensorRecordsReceiptBody(_ batch: WhoopStoredBatch, inserted: Int = 1) -> String {
        sensorRecordsReceiptBody(
            batchId: batch.id, bufferInstanceId: batch.generation, inserted: inserted)
    }

    func sensorRecordsReceiptBody(batchId: String, bufferInstanceId: String, inserted: Int = 1) -> String {
        "{\"result\":{\"data\":{\"inserted\":\(inserted),"
            + "\"receipt\":{\"batchId\":\"\(batchId)\","
            + "\"bufferInstanceId\":\"\(bufferInstanceId)\"}}}}"
    }

    func testConnectionLostWithMatchingSensorRecordsReceiptRetiresBatchAndReportsTransportErrorOnce() throws {
        let instant = ContinuousClock.now
        var errors: [Error] = []
        var outcomes: [WhoopUploadOutcome] = []
        let (uploader, store, transport) = try setup(
            reportError: { errors.append($0) },
            reportUploadOutcome: { outcomes.append($0) },
            monotonicNow: { instant }
        )
        try uploader.append(deviceId: "a", samplesByStream: [.sensorRecords: rows])
        try uploader.flush()
        try settle(uploader)

        let batch = try XCTUnwrap(store.pendingBatches().first)
        let identity = batch.generation + "." + batch.id
        XCTAssertEqual(transport.requests.first?.2, identity)
        let attempt = WhoopUploadAttempt(id: UUID().uuidString.lowercased())
        let body = sensorRecordsReceiptBody(batch)
        transport.complete(
            0, status: 200, body: body,
            responseURL: URL(string: "https://example.com/api/trpc/whoopBleSync.pushSensorRecords"),
            uploadAttempt: attempt, error: URLError(.networkConnectionLost))
        try settle(uploader)

        XCTAssertTrue(try store.pendingBatches().isEmpty)
        XCTAssertEqual(try store.queuedCount(stream: .sensorRecords), 0)
        XCTAssertEqual(outcomes.count, 1)
        let outcome = try XCTUnwrap(outcomes.first)
        XCTAssertEqual(outcome.batchIdentity, identity)
        XCTAssertEqual(outcome.stage, "outbox_retired")
        XCTAssertEqual(outcome.statusCode, 200)
        XCTAssertEqual(outcome.responseOriginValidated, true)
        XCTAssertTrue(outcome.acknowledgmentValidated)
        XCTAssertEqual(outcome.outboxState, "retired")
        XCTAssertTrue(outcome.transportConnectionLost)
        XCTAssertEqual(outcome.connectionLossRecoveryDuration, .zero)
        XCTAssertEqual(errors.count, 1)
        let capturedError = try XCTUnwrap(errors.first as NSError?)
        XCTAssertEqual(capturedError.domain, NSURLErrorDomain)
        XCTAssertEqual(capturedError.code, NSURLErrorNetworkConnectionLost)
        let context = try XCTUnwrap(capturedError.userInfo[WhoopUploadTelemetry.contextKey] as? [String: Any])
        XCTAssertEqual(context["batchIdentity"] as? String, identity)
        XCTAssertEqual(context["stage"] as? String, "outbox_retired")
        XCTAssertEqual(context["statusCode"] as? Int, 200)
        XCTAssertEqual(context["responseOriginValidated"] as? Bool, true)
        XCTAssertEqual(context["acknowledgmentValidated"] as? Bool, true)
        XCTAssertEqual(context["outboxState"] as? String, "retired")
        XCTAssertEqual(outcome.attemptLogData?["uploadAttemptId"] as? String, attempt.id)
        XCTAssertEqual(outcome.attemptLogData?["transportErrorCode"] as? Int, NSURLErrorNetworkConnectionLost)
        XCTAssertNil(outcome.attemptLogData?["recoveredFromUploadAttemptId"] as? String)

        try uploader.flush()
        try settle(uploader)
        XCTAssertEqual(transport.requests.count, 1)
    }

    func testConnectionLostReceiptAfterEarlierFailureRecordsRecoveryFromFailedAttempt() throws {
        var instant = ContinuousClock.now
        var errors: [Error] = []
        var outcomes: [WhoopUploadOutcome] = []
        let (uploader, store, transport) = try setup(
            reportError: { errors.append($0) },
            reportUploadOutcome: { outcomes.append($0) },
            monotonicNow: { instant }
        )
        try uploader.append(deviceId: "a", samplesByStream: [.sensorRecords: rows])
        try uploader.flush()
        try settle(uploader)

        let batch = try XCTUnwrap(store.pendingBatches().first)
        let identity = batch.generation + "." + batch.id
        let failedAttempt = WhoopUploadAttempt(id: UUID().uuidString.lowercased())
        transport.fail(0, error: URLError(.networkConnectionLost), uploadAttempt: failedAttempt)
        try settle(uploader)
        XCTAssertEqual(try store.pendingBatches().map(\.id), [batch.id])
        XCTAssertEqual(errors.count, 1)

        instant = instant.advanced(by: .milliseconds(7_500))
        try uploader.flush()
        try settle(uploader)
        XCTAssertEqual(transport.requests.count, 2)
        let retryIndex = try XCTUnwrap(transport.requests.indices.last)
        XCTAssertEqual(retryIndex, 1)
        XCTAssertEqual(transport.requests[retryIndex].2, identity)
        let recoveredAttempt = WhoopUploadAttempt(id: UUID().uuidString.lowercased())
        let body = sensorRecordsReceiptBody(batch)
        transport.complete(
            retryIndex, status: 200, body: body,
            responseURL: URL(string: "https://example.com/api/trpc/whoopBleSync.pushSensorRecords"),
            uploadAttempt: recoveredAttempt, error: URLError(.networkConnectionLost))
        try settle(uploader)

        XCTAssertTrue(try store.pendingBatches().isEmpty)
        XCTAssertEqual(outcomes.map(\.stage), ["transport_error", "outbox_retired"])
        XCTAssertEqual(outcomes.last?.recoveredFromUploadAttemptId, failedAttempt.id)
        XCTAssertEqual(outcomes.last?.attemptLogData?["uploadAttemptId"] as? String, recoveredAttempt.id)
        XCTAssertEqual(outcomes.last?.attemptLogData?["recoveredFromUploadAttemptId"] as? String, failedAttempt.id)
        XCTAssertEqual(outcomes.last?.attemptLogData?["transportErrorCode"] as? Int, NSURLErrorNetworkConnectionLost)
        XCTAssertEqual(outcomes.compactMap(\.connectionLossRecoveryDuration), [.milliseconds(7_500)])
        XCTAssertEqual(errors.count, 2)
        for error in errors {
            let capturedError = try XCTUnwrap(error as NSError?)
            XCTAssertEqual(capturedError.domain, NSURLErrorDomain)
            XCTAssertEqual(capturedError.code, NSURLErrorNetworkConnectionLost)
        }

        try uploader.flush()
        try settle(uploader)
        XCTAssertEqual(transport.requests.count, 2)
    }

    func testConnectionLostReceiptCleanupFailureKeepsCleanupErrorAsLastError() throws {
        var errors: [Error] = []
        var outcomes: [WhoopUploadOutcome] = []
        let cleanupError = NSError(domain: "WhoopUploadTest", code: 1, userInfo: [
            NSLocalizedDescriptionKey: "cleanup failed",
        ])
        let (uploader, store, transport) = try setup(
            reportError: { errors.append($0) },
            reportUploadOutcome: { outcomes.append($0) },
            removeBodyFile: { _ in throw cleanupError }
        )
        try uploader.append(deviceId: "a", samplesByStream: [.sensorRecords: rows])
        try uploader.flush()
        try settle(uploader)

        let batch = try XCTUnwrap(store.pendingBatches().first)
        let body = sensorRecordsReceiptBody(batch)
        transport.complete(
            0, status: 200, body: body,
            responseURL: URL(string: "https://example.com/api/trpc/whoopBleSync.pushSensorRecords"),
            uploadAttempt: WhoopUploadAttempt(id: UUID().uuidString.lowercased()),
            error: URLError(.networkConnectionLost))
        try settle(uploader)

        XCTAssertTrue(try store.pendingBatches().isEmpty)
        XCTAssertEqual(outcomes.first?.stage, "outbox_retired_cleanup_failed")
        XCTAssertEqual(outcomes.first?.outboxState, "retired")
        XCTAssertTrue(outcomes.first?.acknowledgmentValidated == true)
        XCTAssertEqual(errors.count, 2)
        XCTAssertTrue(errors.contains { ($0 as NSError).domain == cleanupError.domain && ($0 as NSError).code == cleanupError.code })
        let transportError = try XCTUnwrap(errors.first { ($0 as NSError).code == NSURLErrorNetworkConnectionLost } as NSError?)
        XCTAssertEqual(transportError.domain, NSURLErrorDomain)
        let context = try XCTUnwrap(transportError.userInfo[WhoopUploadTelemetry.contextKey] as? [String: Any])
        XCTAssertEqual(context["stage"] as? String, "outbox_retired_cleanup_failed")
        XCTAssertEqual(context["outboxState"] as? String, "retired")
        XCTAssertEqual(try uploader.diagnostics()["lastUploadError"] as? String, "cleanup failed")
    }

    fileprivate func sensorRecordsReceiptRejectionCases() -> [SensorRecordsReceiptRejectionCase] {
        let connectionLost = URLError(.networkConnectionLost)
        let validBody: (WhoopStoredBatch) -> String = { self.sensorRecordsReceiptBody($0) }
        let correctURL: (WhoopStoredBatch) -> URL? = { URL(string: "https://example.com/api/trpc/" + $0.stream.route) }
        let queryURL: (WhoopStoredBatch) -> URL? = { URL(string: "https://example.com/api/trpc/" + $0.stream.route + "?batch=1") }
        let fragmentURL: (WhoopStoredBatch) -> URL? = { URL(string: "https://example.com/api/trpc/" + $0.stream.route + "#fragment") }
        return [
            SensorRecordsReceiptRejectionCase(name: "missing receipt", stream: .sensorRecords, status: 200,
                body: { _ in "{\"result\":{\"data\":{\"inserted\":1}}}" }, responseURL: correctURL, error: connectionLost),
            SensorRecordsReceiptRejectionCase(name: "malformed body", stream: .sensorRecords, status: 200,
                body: { _ in "{" }, responseURL: correctURL, error: connectionLost),
            SensorRecordsReceiptRejectionCase(name: "truncated receipt", stream: .sensorRecords, status: 200,
                body: { batch in "{\"result\":{\"data\":{\"inserted\":1,\"receipt\":{\"batchId\":\"\(batch.id)\"" },
                responseURL: correctURL, error: connectionLost),
            SensorRecordsReceiptRejectionCase(name: "mismatched batch", stream: .sensorRecords, status: 200,
                body: { batch in self.sensorRecordsReceiptBody(batchId: UUID().uuidString, bufferInstanceId: batch.generation) },
                responseURL: correctURL, error: connectionLost),
            SensorRecordsReceiptRejectionCase(name: "mismatched generation", stream: .sensorRecords, status: 200,
                body: { batch in self.sensorRecordsReceiptBody(batchId: batch.id, bufferInstanceId: UUID().uuidString) },
                responseURL: correctURL, error: connectionLost),
            SensorRecordsReceiptRejectionCase(name: "foreign origin", stream: .sensorRecords, status: 200, body: validBody,
                responseURL: { _ in URL(string: "https://other.example/api/trpc/whoopBleSync.pushSensorRecords") },
                error: connectionLost),
            SensorRecordsReceiptRejectionCase(name: "wrong path", stream: .sensorRecords, status: 200, body: validBody,
                responseURL: { _ in URL(string: "https://example.com/api/trpc/whoopBleSync.pushRealtimeData") },
                error: connectionLost),
            SensorRecordsReceiptRejectionCase(name: "same path with query", stream: .sensorRecords, status: 200, body: validBody,
                responseURL: queryURL, error: connectionLost),
            SensorRecordsReceiptRejectionCase(name: "same path with fragment", stream: .sensorRecords, status: 200, body: validBody,
                responseURL: fragmentURL, error: connectionLost),
            SensorRecordsReceiptRejectionCase(name: "percent-encoded route", stream: .sensorRecords, status: 200, body: validBody,
                responseURL: { _ in URL(string: "https://example.com/api/trpc/whoopBleSync%2epushSensorRecords") },
                error: connectionLost),
            SensorRecordsReceiptRejectionCase(name: "mismatched inserted count", stream: .sensorRecords, status: 200,
                body: { batch in self.sensorRecordsReceiptBody(batch, inserted: 0) }, responseURL: correctURL, error: connectionLost),
            SensorRecordsReceiptRejectionCase(name: "wrong status", stream: .sensorRecords, status: 500, body: validBody,
                responseURL: correctURL, error: connectionLost),
            SensorRecordsReceiptRejectionCase(name: "different transport error", stream: .sensorRecords, status: 200, body: validBody,
                responseURL: correctURL, error: URLError(.timedOut)),
            SensorRecordsReceiptRejectionCase(name: "non-sensorRecords stream", stream: .realtime, status: 200, body: validBody,
                responseURL: correctURL, error: connectionLost),
        ]
    }

    func testRejectedExceptionalReceiptsRetainReservationAndAllowRetry() throws {
        let cases = sensorRecordsReceiptRejectionCases()

        for rejection in cases {
            var errors: [Error] = []
            var outcomes: [WhoopUploadOutcome] = []
            let (uploader, store, transport) = try setup(
                reportError: { errors.append($0) },
                reportUploadOutcome: { outcomes.append($0) }
            )
            try uploader.append(deviceId: "a", samplesByStream: [rejection.stream: rows])
            try uploader.flush()
            try settle(uploader)

            let batch = try XCTUnwrap(store.pendingBatches().first, rejection.name)
            let identity = batch.generation + "." + batch.id
            transport.complete(
                0, status: rejection.status, body: rejection.body(batch),
                responseURL: rejection.responseURL(batch), error: rejection.error)
            try settle(uploader)

            XCTAssertEqual(try store.pendingBatches().map(\.id), [batch.id], rejection.name)
            XCTAssertEqual(
                try uploader.diagnostics()["blockedUploadStreams"] as? [String], [], rejection.name)
            let outcome = try XCTUnwrap(outcomes.first, rejection.name)
            XCTAssertEqual(outcome.stage, "transport_error", rejection.name)
            XCTAssertEqual(outcome.outboxState, "pending", rejection.name)
            XCTAssertFalse(outcome.acknowledgmentValidated, rejection.name)
            XCTAssertEqual(errors.count, 1, rejection.name)
            let capturedError = try XCTUnwrap(errors.first as NSError?, rejection.name)
            let expectedError = rejection.error as NSError
            XCTAssertEqual(capturedError.domain, expectedError.domain, rejection.name)
            XCTAssertEqual(capturedError.code, expectedError.code, rejection.name)

            try uploader.flush()
            try settle(uploader)
            XCTAssertEqual(transport.requests.count, 2, rejection.name)
            let retryIndex = try XCTUnwrap(transport.requests.indices.last, rejection.name)
            XCTAssertEqual(retryIndex, 1, rejection.name)
            XCTAssertEqual(transport.requests[retryIndex].2, identity, rejection.name)
            transport.complete(retryIndex)
            try settle(uploader)
            XCTAssertTrue(try store.pendingBatches().isEmpty, rejection.name)
        }
    }
}
