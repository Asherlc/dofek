import CFNetwork
import Foundation
import Security
import XCTest
@testable import WhoopBLE

// Bounded telemetry for observed secure connection failures. No arbitrary
// error text or nested userInfo is ever copied into these fields.
extension WhoopBleBackgroundUploaderTests {
    // Synthetic marker used to verify that error info is bounded and does not
    // leak into diagnostics.
    private var secureSecret: String {
        "dofek-secure-connection-marker"
    }

    private func secureConnectionError(
        streamDomain: NSNumber? = NSNumber(value: kCFStreamErrorDomainSSL),
        streamCode: NSNumber? = NSNumber(value: errSSLClosedNoNotify),
        underlyingDomain: String = kCFErrorDomainCFNetwork as String,
        includeUnderlying: Bool = true,
        topDomain: String = NSURLErrorDomain,
        topCode: Int = NSURLErrorSecureConnectionFailed
    ) -> NSError {
        var info: [String: Any] = [NSLocalizedDescriptionKey: secureSecret]
        if includeUnderlying {
            var nested: [String: Any] = [NSLocalizedDescriptionKey: secureSecret]
            if let streamDomain { nested["_kCFStreamErrorDomainKey"] = streamDomain }
            if let streamCode { nested["_kCFStreamErrorCodeKey"] = streamCode }
            info[NSUnderlyingErrorKey] = NSError(domain: underlyingDomain, code: 1, userInfo: nested)
        }
        return NSError(domain: topDomain, code: topCode, userInfo: info)
    }

    private func secureTransaction(
        fetch: Int64? = nil, lookup: Int64? = nil, connect: Int64? = nil,
        secureStart: Int64? = nil, secureEnd: Int64? = nil,
        request: Int64? = nil, response: Int64? = nil
    ) -> WhoopUploadTransaction {
        WhoopUploadTransaction(
            count: 1, fetchStartedAtMs: fetch, requestStartedAtMs: request,
            requestEndedAtMs: nil, responseStartedAtMs: response, responseEndedAtMs: nil,
            requestBodyBytesSent: 0, responseBodyBytesReceived: 0, networkProtocol: nil,
            reusedConnection: false, cellular: false,
            domainLookupStartedAtMs: lookup, domainLookupEndedAtMs: nil,
            connectStartedAtMs: connect, connectEndedAtMs: nil,
            secureConnectionStartedAtMs: secureStart, secureConnectionEndedAtMs: secureEnd,
            requestHeaderBytesSent: 0, responseHeaderBytesReceived: 0)
    }

    private func secureTiming(_ transaction: WhoopUploadTransaction) -> WhoopUploadTiming {
        WhoopUploadTiming(
            taskCreatedAtMs: 9, fetchStartedAtMs: transaction.fetchStartedAtMs,
            requestStartedAtMs: transaction.requestStartedAtMs, transaction: transaction)
    }

    private func secureOutcome(error: NSError, transaction: WhoopUploadTransaction?) throws -> WhoopUploadOutcome {
        let batch = WhoopStoredBatch(
            id: "batch", generation: "gen",
            binding: WhoopUploadBinding(userId: "u", serverURL: "https://example.invalid"),
            stream: .imu, deviceId: "a", sampleCount: 1)
        let timing = transaction.map(secureTiming)
        let context = WhoopUploadCompletionContext(
            attempt: 1, responseURL: nil, taskIdentifier: 7, transportPath: "test",
            timing: nil, uploadAttempt: WhoopUploadAttempt(id: "attempt-secure", timing: timing))
        let response = WhoopUploadResponse(status: nil, data: Data(), responseURL: nil, error: error)
        return WhoopUploadOutcome.received(
            identity: "gen.batch", batch: batch, response: response, context: context,
            occurredAt: "2026-12-17T00:00:00Z")
    }

    func testSecureFailureAddsOnlyBoundedPhaseAndCategoryStrings() throws {
        let outcome = try secureOutcome(
            error: secureConnectionError(), transaction: secureTransaction(fetch: 10))
        let sentry = outcome.sentryData
        XCTAssertEqual(sentry["secureConnectionPhase"] as? String, "fetch_started")
        XCTAssertEqual(sentry["secureConnectionErrorCategory"] as? String, "closed_without_notify")
        let log = try XCTUnwrap(outcome.attemptLogData)
        XCTAssertEqual(log["secureConnectionPhase"] as? String, "fetch_started")
        XCTAssertEqual(log["secureConnectionErrorCategory"] as? String, "closed_without_notify")
        XCTAssertFalse("\(sentry)".contains(secureSecret))
        XCTAssertFalse("\(log)".contains(secureSecret))
    }

    func testSecurePhaseUsesTheLastObservedFinalTransactionMilestone() throws {
        let cases: [(WhoopUploadTransaction?, String)] = [
            (secureTransaction(fetch: 1, lookup: 2, connect: 3, secureStart: 4, secureEnd: 5,
                               request: 6, response: 7), "response_started"),
            (secureTransaction(fetch: 1, secureStart: 2, secureEnd: 3, request: 4), "request_started"),
            (secureTransaction(fetch: 1, secureStart: 2, secureEnd: 3), "secure_ended"),
            (secureTransaction(fetch: 1, secureStart: 2), "secure_started"),
            (secureTransaction(fetch: 1, connect: 2), "connect_started"),
            (secureTransaction(fetch: 1, lookup: 2), "lookup_started"),
            (secureTransaction(fetch: 1), "fetch_started"),
            (secureTransaction(), "no_phase"),
            (nil, "missing_transaction"),
        ]
        for (transaction, expected) in cases {
            let outcome = try secureOutcome(error: secureConnectionError(), transaction: transaction)
            XCTAssertEqual(outcome.sentryData["secureConnectionPhase"] as? String, expected)
        }
    }

    func testSecureCategoryDistinguishesFixedNestedErrorClasses() throws {
        func category(_ error: NSError) throws -> String? {
            try secureOutcome(error: error, transaction: secureTransaction(fetch: 1))
                .sentryData["secureConnectionErrorCategory"] as? String
        }
        XCTAssertEqual(try category(secureConnectionError()), "closed_without_notify")
        XCTAssertEqual(try category(secureConnectionError(streamCode: NSNumber(value: -9800))), "other_ssl")
        XCTAssertEqual(try category(secureConnectionError(streamDomain: NSNumber(value: 1))), "cfnetwork")
        XCTAssertEqual(try category(secureConnectionError(underlyingDomain: "OtherDomain")), "other")
        XCTAssertEqual(try category(secureConnectionError(includeUnderlying: false)), "absent")
    }

    func testWrongDomainOrCodeDoesNotCarrySecureTelemetry() throws {
        for error in [
            secureConnectionError(topDomain: "WhoopUploadTestDomain"),
            secureConnectionError(topCode: NSURLErrorTimedOut),
        ] {
            let outcome = try secureOutcome(error: error, transaction: secureTransaction(fetch: 1))
            XCTAssertNil(outcome.sentryData["secureConnectionPhase"])
            XCTAssertNil(outcome.sentryData["secureConnectionErrorCategory"])
            XCTAssertNil(outcome.attemptLogData?["secureConnectionPhase"])
        }
    }

    func testSecureReportingStripsOriginalUserInfoButKeepsDomainCodeAndContext() {
        let reported = WhoopUploadTelemetry.adding(
            ["batchIdentity": "gen.batch", "stage": "transport_error"],
            to: secureConnectionError())
        XCTAssertEqual(reported.domain, NSURLErrorDomain)
        XCTAssertEqual(reported.code, NSURLErrorSecureConnectionFailed)
        let context = reported.userInfo[WhoopUploadTelemetry.contextKey] as? [String: Any]
        XCTAssertEqual(context?["batchIdentity"] as? String, "gen.batch")
        XCTAssertNil(reported.userInfo[NSUnderlyingErrorKey])
        XCTAssertNil(reported.userInfo[NSLocalizedDescriptionKey])
        XCTAssertFalse("\(reported.userInfo)".contains(secureSecret))

        let timeout = NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut,
                              userInfo: [NSLocalizedDescriptionKey: "keep-this-description"])
        let kept = WhoopUploadTelemetry.adding(["stage": "transport_error"], to: timeout)
        XCTAssertEqual(kept.userInfo[NSLocalizedDescriptionKey] as? String, "keep-this-description")
    }

    func testSecureFailureReportsOnceAndRetriesTheSamePendingReservationUntilAcknowledged() throws {
        var errors: [Error] = []
        var outcomes: [WhoopUploadOutcome] = []
        let (uploader, store, transport) = try setup(
            reportError: { errors.append($0) },
            reportUploadOutcome: { outcomes.append($0) })
        try uploader.append(deviceId: "a", samplesByStream: [.imu: rows])
        try uploader.flush(); try settle(uploader)
        let identity = try XCTUnwrap(transport.requests.first?.2)
        let attempt = WhoopUploadAttempt(
            id: "attempt-secure", timing: secureTiming(secureTransaction(fetch: 12)))

        transport.fail(0, error: secureConnectionError(), uploadAttempt: attempt)
        try settle(uploader)
        let lastError = try XCTUnwrap(uploader.diagnostics()["lastUploadError"] as? String)
        XCTAssertFalse(lastError.contains(secureSecret))

        XCTAssertEqual(errors.count, 1)
        let reported = try XCTUnwrap(errors.first as NSError?)
        XCTAssertEqual(reported.domain, NSURLErrorDomain)
        XCTAssertEqual(reported.code, NSURLErrorSecureConnectionFailed)
        XCTAssertNil(reported.userInfo[NSUnderlyingErrorKey])
        XCTAssertFalse("\(reported.userInfo)".contains(secureSecret))
        let outcome = try XCTUnwrap(outcomes.first)
        XCTAssertEqual(outcome.sentryData["secureConnectionPhase"] as? String, "fetch_started")
        XCTAssertEqual(outcome.sentryData["secureConnectionErrorCategory"] as? String, "closed_without_notify")
        let log = try XCTUnwrap(outcome.attemptLogData)
        XCTAssertFalse("\(log)".contains(secureSecret))
        XCTAssertEqual(log["transportErrorDomain"] as? String, NSURLErrorDomain)
        XCTAssertEqual(log["transportErrorCode"] as? Int, NSURLErrorSecureConnectionFailed)
        XCTAssertEqual(try store.pendingBatches().map { $0.generation + "." + $0.id }, [identity])

        try uploader.flush(); try settle(uploader)
        let retryIndex = try XCTUnwrap(transport.requests.indices.dropFirst().first)
        XCTAssertEqual(transport.requests[retryIndex].2, identity)
        transport.complete(retryIndex, uploadAttempt: WhoopUploadAttempt(id: "attempt-retry"))
        try settle(uploader)

        XCTAssertEqual(errors.count, 1)
        XCTAssertEqual(outcomes.last?.stage, "outbox_retired")
        XCTAssertEqual(outcomes.last?.recoveredFromUploadAttemptId, attempt.id)
        XCTAssertTrue(try store.pendingBatches().isEmpty)
    }
}
