import Foundation
import XCTest
@testable import WhoopBLE

extension WhoopBleBackgroundUploaderTests {
    func testNetworkPathChangeUsesTheLastObservationInsideTheTaskInterval() {
        let wifi = WhoopUploadNetworkPath(status: "satisfied", interface: "wifi")
        let cellular = WhoopUploadNetworkPath(status: "satisfied", interface: "cellular")
        let changes = [
            WhoopUploadNetworkPathChange(previous: wifi, current: cellular, observedAtMs: 100),
            WhoopUploadNetworkPathChange(previous: cellular, current: wifi, observedAtMs: 180),
            WhoopUploadNetworkPathChange(previous: wifi, current: cellular, observedAtMs: 240),
            WhoopUploadNetworkPathChange(previous: cellular, current: wifi, observedAtMs: 300),
        ]

        let change = WhoopUploadNetworkPathChange.latest(in: changes, startedAtMs: 150, endedAtMs: 250)
        XCTAssertEqual(change?.observedAtMs, 240)
        XCTAssertEqual(change?.previous, wifi)
        XCTAssertEqual(change?.current, cellular)
        XCTAssertEqual(WhoopUploadNetworkPathChange.latest(in: changes, startedAtMs: 240, endedAtMs: 240)?.observedAtMs, 240)
        XCTAssertNil(WhoopUploadNetworkPathChange.latest(in: changes, startedAtMs: 110, endedAtMs: 170))
    }

    func testUnknownOutboxStateKeepsTheFailedAttemptUntilReconciliation() {
        let identity = "generation.batch"
        let attemptId = UUID().uuidString.lowercased()
        let outcome = WhoopUploadOutcome(
            batchIdentity: identity, stream: "imu", route: "inertialMeasurementUnitSync.pushSamples",
            stage: "transport_error", statusCode: nil, acknowledgmentValidated: false,
            outboxState: "unknown", batchSampleCount: 1, attempt: 1, taskIdentifier: 7,
            transportPath: "live", occurredAt: "2026-12-07T00:00:00Z", uploadAttempt: WhoopUploadAttempt(id: attemptId)
        )
        var metrics = WhoopUploadMetrics(now: { .now })

        metrics.recordFailedUploadAttempt(outcome)
        metrics.retainReservations([identity])
        XCTAssertEqual(metrics.removeFailedUploadAttempt(identity), attemptId)

        metrics.recordFailedUploadAttempt(outcome)
        metrics.retainReservations([])
        XCTAssertNil(metrics.removeFailedUploadAttempt(identity))
    }

    func testAttemptLogUsesFinalTransactionTimingAlongsideItsByteCounts() {
        let timing = WhoopUploadTiming(
            taskCreatedAtMs: 9, fetchStartedAtMs: 10, requestStartedAtMs: 11,
            transaction: WhoopUploadTransaction(
                count: 2, fetchStartedAtMs: 18, requestStartedAtMs: nil, requestEndedAtMs: nil,
                responseStartedAtMs: nil, responseEndedAtMs: nil, requestBodyBytesSent: 0,
                responseBodyBytesReceived: 0, networkProtocol: nil, reusedConnection: false, cellular: true,
                domainLookupStartedAtMs: nil, domainLookupEndedAtMs: nil, connectStartedAtMs: nil,
                connectEndedAtMs: nil, secureConnectionStartedAtMs: nil, secureConnectionEndedAtMs: nil,
                requestHeaderBytesSent: 0, responseHeaderBytesReceived: 0
            )
        )
        let outcome = WhoopUploadOutcome(
            batchIdentity: "generation.batch", stream: "imu", route: "inertialMeasurementUnitSync.pushSamples",
            stage: "transport_error", statusCode: nil, acknowledgmentValidated: false,
            outboxState: "pending", batchSampleCount: 1, attempt: 1, taskIdentifier: 7,
            transportPath: "live", occurredAt: "2026-12-07T00:00:00Z", timing: timing,
            uploadAttempt: WhoopUploadAttempt(id: UUID().uuidString.lowercased(), timing: timing)
        )

        XCTAssertEqual(outcome.sentryData["requestStartedAtMs"] as? Int64, 11)
        XCTAssertNil(outcome.sentryData["requestBodyBytesSent"])
        XCTAssertEqual(outcome.attemptLogData?["fetchStartedAtMs"] as? Int64, 18)
        XCTAssertNil(outcome.attemptLogData?["requestStartedAtMs"])
        XCTAssertEqual(outcome.attemptLogData?["requestBodyBytesSent"] as? Int64, 0)
        XCTAssertEqual(outcome.attemptLogData?["requestHeaderBytesSent"] as? Int64, 0)
    }

    func testAttemptLogIncludesPathStatusObservedWhenLiveTaskWasSubmitted() throws {
        let timing = WhoopUploadTiming(
            taskCreatedAtMs: 9, fetchStartedAtMs: 10, requestStartedAtMs: 11,
            transaction: nil
        )
        var outcome = WhoopUploadOutcome(
            batchIdentity: "generation.batch", stream: "imu", route: "inertialMeasurementUnitSync.pushSamples",
            stage: "transport_error", statusCode: nil, acknowledgmentValidated: false,
            outboxState: "pending", batchSampleCount: 1, attempt: 1, taskIdentifier: 7,
            transportPath: "live", occurredAt: "2026-12-19T00:00:00Z",
            timing: timing, uploadAttempt: WhoopUploadAttempt(id: "attempt-path", timing: timing)
        )
        let beforeSubmissionStatus = try XCTUnwrap(outcome.attemptLogData)
        outcome.uploadAttempt?.networkPathStatusAtSubmission = "unsatisfied"
        let withSubmissionStatus = try XCTUnwrap(outcome.attemptLogData)
        XCTAssertEqual(withSubmissionStatus["networkPathStatusAtSubmission"] as? String, "unsatisfied")
        XCTAssertEqual(Set(withSubmissionStatus.keys).subtracting(beforeSubmissionStatus.keys), ["networkPathStatusAtSubmission"])
        XCTAssertNil(withSubmissionStatus["networkPathStatus"])

        outcome.uploadAttempt?.timing?.networkPathChange = WhoopUploadNetworkPathChange(
            previous: WhoopUploadNetworkPath(status: "unsatisfied", interface: "other"),
            current: WhoopUploadNetworkPath(status: "satisfied", interface: "wifi"),
            observedAtMs: 20
        )
        let withFinalPathChange = try XCTUnwrap(outcome.attemptLogData)

        XCTAssertEqual(withFinalPathChange["networkPathStatusAtSubmission"] as? String, "unsatisfied")
        XCTAssertEqual(withFinalPathChange["networkPathStatus"] as? String, "satisfied")
    }

    private func uploadOutcome(
        transaction: WhoopUploadTransaction, succeeded: Bool = true
    ) -> WhoopUploadOutcome {
        let timing = WhoopUploadTiming(
            taskCreatedAtMs: 90, fetchStartedAtMs: transaction.fetchStartedAtMs,
            requestStartedAtMs: transaction.requestStartedAtMs, transaction: transaction)
        return WhoopUploadOutcome(
            batchIdentity: "generation.batch", stream: "imu", route: "inertialMeasurementUnitSync.pushSamples",
            stage: succeeded ? "outbox_retired" : "transport_error", statusCode: succeeded ? 200 : nil,
            responseOriginValidated: succeeded ? true : nil, acknowledgmentValidated: succeeded,
            outboxState: succeeded ? "retired" : "pending", batchSampleCount: 1, attempt: 2,
            taskIdentifier: 7, transportPath: "live", occurredAt: "2026-12-13T00:00:00Z", timing: timing,
            uploadAttempt: WhoopUploadAttempt(id: "attempt-current", timing: timing),
            transportErrorDomain: succeeded ? nil : NSURLErrorDomain,
            transportErrorCode: succeeded ? nil : NSURLErrorTimedOut)
    }

    func testAttemptLogProjectsCompleteTransactionPhasesAndHeaderBytesOnRecovery() throws {
        // Fetch precedes lookup; the secure handshake is nested inside connect.
        let transaction = WhoopUploadTransaction(
            count: 1, fetchStartedAtMs: 91, requestStartedAtMs: 98, requestEndedAtMs: 108,
            responseStartedAtMs: 109, responseEndedAtMs: 119, requestBodyBytesSent: 321,
            responseBodyBytesReceived: 654, networkProtocol: "h2", reusedConnection: false,
            cellular: false, domainLookupStartedAtMs: 92, domainLookupEndedAtMs: 93,
            connectStartedAtMs: 94, connectEndedAtMs: 97, secureConnectionStartedAtMs: 95,
            secureConnectionEndedAtMs: 96, requestHeaderBytesSent: 55, responseHeaderBytesReceived: 77)

        XCTAssertEqual(Set(transaction.sentryData.keys), [
            "cellular", "connectEndedAtMs", "connectStartedAtMs", "domainLookupEndedAtMs",
            "domainLookupStartedAtMs", "networkProtocol", "requestBodyBytesSent", "requestEndedAtMs",
            "requestHeaderBytesSent", "responseBodyBytesReceived", "responseEndedAtMs",
            "responseHeaderBytesReceived", "responseStartedAtMs", "reusedConnection",
            "secureConnectionEndedAtMs", "secureConnectionStartedAtMs", "transactionCount",
        ])

        let success = uploadOutcome(transaction: transaction)
        var recoveredSuccess = success
        recoveredSuccess.recoveredFromUploadAttemptId = "attempt-interrupted"
        let recovered = try XCTUnwrap(recoveredSuccess.attemptLogData)
        XCTAssertEqual(recovered["recoveredFromUploadAttemptId"] as? String, "attempt-interrupted")
        XCTAssertEqual(recovered["domainLookupStartedAtMs"] as? Int64, 92)
        XCTAssertEqual(recovered["domainLookupEndedAtMs"] as? Int64, 93)
        XCTAssertEqual(recovered["connectStartedAtMs"] as? Int64, 94)
        XCTAssertEqual(recovered["connectEndedAtMs"] as? Int64, 97)
        XCTAssertEqual(recovered["secureConnectionStartedAtMs"] as? Int64, 95)
        XCTAssertEqual(recovered["secureConnectionEndedAtMs"] as? Int64, 96)
        XCTAssertEqual(recovered["requestHeaderBytesSent"] as? Int64, 55)
        XCTAssertEqual(recovered["responseHeaderBytesReceived"] as? Int64, 77)
        XCTAssertEqual(recovered["requestBodyBytesSent"] as? Int64, 321)
        XCTAssertEqual(recovered["responseBodyBytesReceived"] as? Int64, 654)
        XCTAssertEqual(recovered["reusedConnection"] as? Bool, false)

        XCTAssertNil(success.attemptLogData)
        XCTAssertNil(success.sentryData["domainLookupStartedAtMs"])
        XCTAssertNil(success.sentryData["requestHeaderBytesSent"])
    }

    func testAttemptLogOmitsMissingPhasesForPartialAndReusedTransactions() throws {
        let partial = WhoopUploadTransaction(
            count: 1, fetchStartedAtMs: 100, requestStartedAtMs: nil, requestEndedAtMs: nil,
            responseStartedAtMs: nil, responseEndedAtMs: nil, requestBodyBytesSent: 0,
            responseBodyBytesReceived: 0, networkProtocol: nil, reusedConnection: false,
            cellular: false, domainLookupStartedAtMs: 101, domainLookupEndedAtMs: 102,
            connectStartedAtMs: 103, connectEndedAtMs: nil, secureConnectionStartedAtMs: nil,
            secureConnectionEndedAtMs: nil, requestHeaderBytesSent: 0, responseHeaderBytesReceived: 0)
        let interrupted = try XCTUnwrap(
            uploadOutcome(transaction: partial, succeeded: false).attemptLogData)
        XCTAssertEqual(interrupted["domainLookupStartedAtMs"] as? Int64, 101)
        XCTAssertEqual(interrupted["connectStartedAtMs"] as? Int64, 103)
        XCTAssertNil(interrupted["connectEndedAtMs"])
        XCTAssertNil(interrupted["secureConnectionStartedAtMs"])
        XCTAssertNil(interrupted["secureConnectionEndedAtMs"])
        XCTAssertNil(interrupted["requestStartedAtMs"])
        XCTAssertEqual(interrupted["requestHeaderBytesSent"] as? Int64, 0)
        XCTAssertEqual(interrupted["responseHeaderBytesReceived"] as? Int64, 0)
        XCTAssertEqual(Set(partial.sentryData.keys), [
            "cellular", "connectStartedAtMs", "domainLookupEndedAtMs", "domainLookupStartedAtMs",
            "requestBodyBytesSent", "requestHeaderBytesSent", "responseBodyBytesReceived",
            "responseHeaderBytesReceived", "reusedConnection", "transactionCount",
        ])

        let reused = WhoopUploadTransaction(
            count: 1, fetchStartedAtMs: 200, requestStartedAtMs: 201, requestEndedAtMs: 210,
            responseStartedAtMs: 211, responseEndedAtMs: 220, requestBodyBytesSent: 321,
            responseBodyBytesReceived: 654, networkProtocol: "h2", reusedConnection: true,
            cellular: false, domainLookupStartedAtMs: nil, domainLookupEndedAtMs: nil,
            connectStartedAtMs: nil, connectEndedAtMs: nil, secureConnectionStartedAtMs: nil,
            secureConnectionEndedAtMs: nil, requestHeaderBytesSent: 55, responseHeaderBytesReceived: 77)
        var recoveredSuccess = uploadOutcome(transaction: reused)
        recoveredSuccess.recoveredFromUploadAttemptId = "attempt-interrupted"
        let recovered = try XCTUnwrap(recoveredSuccess.attemptLogData)
        XCTAssertNil(recovered["domainLookupStartedAtMs"])
        XCTAssertNil(recovered["domainLookupEndedAtMs"])
        XCTAssertNil(recovered["connectStartedAtMs"])
        XCTAssertNil(recovered["connectEndedAtMs"])
        XCTAssertNil(recovered["secureConnectionStartedAtMs"])
        XCTAssertNil(recovered["secureConnectionEndedAtMs"])
        XCTAssertEqual(recovered["requestHeaderBytesSent"] as? Int64, 55)
        XCTAssertEqual(recovered["reusedConnection"] as? Bool, true)
    }

    func testOnlyValidatedOriginHttp5xxOutcomesAreSuppressed() {
        func outcome(stage: String, status: Int, originValidated: Bool?) -> WhoopUploadOutcome {
            WhoopUploadOutcome(
                batchIdentity: "generation.batch", stream: "imu", route: "inertialMeasurementUnitSync.pushSamples",
                stage: stage, statusCode: status, responseOriginValidated: originValidated,
                acknowledgmentValidated: false, outboxState: "pending", batchSampleCount: 1,
                attempt: 1, taskIdentifier: 7, transportPath: "background",
                occurredAt: "2026-11-16T00:00:00Z")
        }

        XCTAssertTrue(outcome(stage: "http_status_rejected", status: 503, originValidated: true).isValidatedHttp5xxRejection)
        XCTAssertFalse(outcome(stage: "response_origin_rejected", status: 503, originValidated: false).isValidatedHttp5xxRejection)
        XCTAssertFalse(outcome(stage: "transport_error", status: 503, originValidated: nil).isValidatedHttp5xxRejection)
    }

    func testTransportTimeoutKeepsReservationForRetryWithoutExceptionAndRetainsContext() throws {
        var errors: [Error] = []
        var outcomes: [WhoopUploadOutcome] = []
        let (uploader, store, transport) = try setup(
            reportError: { errors.append($0) },
            reportUploadOutcome: { outcomes.append($0) })
        try uploader.append(deviceId: "a", samplesByStream: [.imu: rows])
        try uploader.flush(); try settle(uploader)
        let identity = try XCTUnwrap(transport.requests.first?.2)
        let error = NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut, userInfo: [
            NSLocalizedDescriptionKey: "The request timed out.",
        ])
        let failedAttempt = WhoopUploadAttempt(id: "attempt-timeout")

        transport.fail(0, error: error, uploadAttempt: failedAttempt)
        try settle(uploader)

        XCTAssertTrue(errors.isEmpty, "An upload timeout should not send an exception")
        let outcome = try XCTUnwrap(outcomes.first)
        XCTAssertTrue(outcome.isTransportTimeout)
        XCTAssertTrue(outcome.isExpectedConnectionInterruption)
        XCTAssertEqual(outcome.sentryData["batchIdentity"] as? String, identity)
        XCTAssertEqual(outcome.attemptLogData?["uploadAttemptId"] as? String, failedAttempt.id)
        XCTAssertEqual(outcome.attemptLogData?["transportErrorDomain"] as? String, NSURLErrorDomain)
        XCTAssertEqual(outcome.attemptLogData?["transportErrorCode"] as? Int, NSURLErrorTimedOut)
        XCTAssertEqual(try store.pendingBatches().map { $0.generation + "." + $0.id }, [identity])
        XCTAssertNotNil(try uploader.diagnostics()["lastUploadError"] as? String)

        // The metric gate does not depend on attempt metadata, and an
        // HTTP 408 stage is not a transport timeout.
        var withoutAttempt = outcome
        withoutAttempt.uploadAttempt = nil
        XCTAssertTrue(withoutAttempt.isTransportTimeout)
        XCTAssertNil(withoutAttempt.attemptLogData)
        var http408 = outcome
        http408.stage = "http_status_rejected"
        XCTAssertFalse(http408.isTransportTimeout)

        try uploader.flush(); try settle(uploader)
        let retryIndex = try XCTUnwrap(transport.requests.indices.dropFirst().first)
        XCTAssertEqual(transport.requests[retryIndex].2, identity)
        let retryAttempt = WhoopUploadAttempt(id: "attempt-retry")
        transport.complete(retryIndex, uploadAttempt: retryAttempt)
        try settle(uploader)

        XCTAssertTrue(errors.isEmpty, "An upload timeout should not send an exception")
        XCTAssertEqual(outcomes.filter(\.isTransportTimeout).count, 1)
        XCTAssertEqual(outcomes.last?.stage, "outbox_retired")
        XCTAssertEqual(outcomes.last?.recoveredFromUploadAttemptId, failedAttempt.id)
        XCTAssertEqual(outcomes.last?.attemptLogData?["uploadAttemptId"] as? String, retryAttempt.id)
        XCTAssertEqual(outcomes.last?.attemptLogData?["recoveredFromUploadAttemptId"] as? String, failedAttempt.id)
        XCTAssertTrue(try store.pendingBatches().isEmpty)
    }

    func testTimedOutCodeInWrongDomainStillReportsExceptionWithContext() throws {
        var errors: [Error] = []
        var outcomes: [WhoopUploadOutcome] = []
        let (uploader, store, transport) = try setup(
            reportError: { errors.append($0) },
            reportUploadOutcome: { outcomes.append($0) })
        try uploader.append(deviceId: "a", samplesByStream: [.imu: rows])
        try uploader.flush(); try settle(uploader)
        let identity = try XCTUnwrap(transport.requests.first?.2)
        let error = NSError(domain: "WhoopUploadTestDomain", code: NSURLErrorTimedOut, userInfo: [
            NSLocalizedDescriptionKey: "Unexpected timed-out code.",
        ])

        transport.fail(0, error: error)
        try settle(uploader)

        let capturedError = try XCTUnwrap(errors.first as NSError?)
        let context = try XCTUnwrap(capturedError.userInfo["com.dofek.whoop_upload_context"] as? [String: Any])
        XCTAssertEqual(capturedError.domain, "WhoopUploadTestDomain")
        XCTAssertEqual(capturedError.code, NSURLErrorTimedOut)
        XCTAssertEqual(context["batchIdentity"] as? String, identity)
        XCTAssertEqual(context["stream"] as? String, "imu")
        XCTAssertEqual(context["batchSampleCount"] as? Int, 1)
        XCTAssertEqual(context["attempt"] as? Int, 1)
        XCTAssertEqual(context["taskIdentifier"] as? Int, 1)
        XCTAssertEqual(context["transportPath"] as? String, "test")
        XCTAssertEqual(context["stage"] as? String, "transport_error")
        XCTAssertEqual(context["route"] as? String, "inertialMeasurementUnitSync.pushSamples")
        XCTAssertEqual(context["outboxState"] as? String, "pending")
        XCTAssertEqual(outcomes.first?.isTransportTimeout, false)
        XCTAssertEqual(outcomes.first?.isExpectedConnectionInterruption, false)
        XCTAssertEqual(try store.pendingBatches().map { $0.generation + "." + $0.id }, [identity])
    }

    func testValidatedAcknowledgmentReportsBatchAndOutboxRetirement() throws {
        let (uploader, store, transport) = try setup()
        try uploader.append(deviceId: "a", samplesByStream: [.imu: rows])
        try uploader.flush(); try settle(uploader)
        let identity = try XCTUnwrap(transport.requests.first?.2)

        transport.complete(0)
        try settle(uploader)

        let outcome = try XCTUnwrap(uploader.diagnostics()["lastUploadOutcome"] as? [String: Any])
        XCTAssertEqual(outcome["stage"] as? String, "outbox_retired")
        XCTAssertEqual(outcome["batchIdentity"] as? String, identity)
        XCTAssertEqual(outcome["stream"] as? String, "imu")
        XCTAssertEqual(outcome["route"] as? String, "inertialMeasurementUnitSync.pushSamples")
        XCTAssertEqual(outcome["batchSampleCount"] as? Int, 1)
        XCTAssertEqual(outcome["statusCode"] as? Int, 200)
        XCTAssertEqual(outcome["responseOriginValidated"] as? Bool, true)
        XCTAssertEqual(outcome["acknowledgmentValidated"] as? Bool, true)
        XCTAssertEqual(outcome["outboxState"] as? String, "retired")
        XCTAssertEqual(outcome["taskIdentifier"] as? Int, 1)
        XCTAssertEqual(outcome["transportPath"] as? String, "test")
        XCTAssertTrue(try store.pendingBatches().isEmpty)
    }

    func testCompletionAfterPurgeReportsAbsentBatchWithoutCreatingAnError() throws {
        var errors: [Error] = []
        var outcomes: [WhoopUploadOutcome] = []
        let (uploader, store, transport) = try setup(
            reportError: { errors.append($0) }, reportUploadOutcome: { outcomes.append($0) })
        try uploader.append(deviceId: "a", samplesByStream: [.imu: rows])
        try uploader.flush(); try settle(uploader)
        let oldIdentity = try XCTUnwrap(transport.requests.first?.2)
        transport.fail(0, error: URLError(.networkConnectionLost))
        try settle(uploader)
        XCTAssertEqual(outcomes.filter(\.transportConnectionLost).count, 1)

        try uploader.purge(cutoff: Date(timeIntervalSince1970: 1_792_000_000))
        transport.complete(0)
        try settle(uploader)

        XCTAssertTrue(try store.pendingBatches().isEmpty)
        XCTAssertTrue(errors.isEmpty)
        XCTAssertEqual(outcomes.map(\.stage), ["transport_error"])

        try uploader.configure(userId: "bob", serverURL: "https://example.com", token: "token", headers: [:])
        try uploader.append(deviceId: "b", samplesByStream: [.imu: rows])
        try uploader.flush(); try settle(uploader)
        let newIndex = try XCTUnwrap(transport.requests.indices.dropFirst().last)
        XCTAssertNotEqual(transport.requests[newIndex].2, oldIdentity)
        transport.complete(newIndex)
        try settle(uploader)

        XCTAssertEqual(outcomes.last?.stage, "outbox_retired")
        XCTAssertTrue(outcomes.compactMap(\.connectionLossRecoveryDuration).isEmpty)
        XCTAssertTrue(try store.pendingBatches().isEmpty)
        XCTAssertTrue(errors.isEmpty)
    }

    func testAccountAndServerBindingRotationClearLastUploadOutcome() throws {
        let (uploader, _, transport) = try setup()
        try uploader.append(deviceId: "a", samplesByStream: [.imu: rows])
        try uploader.flush(); try settle(uploader)
        transport.complete(0)
        try settle(uploader)
        XCTAssertNotNil(try uploader.diagnostics()["lastUploadOutcome"] as? [String: Any])

        try uploader.configure(userId: "bob", serverURL: "https://example.com", token: "token", headers: [:])
        try settle(uploader)
        XCTAssertTrue(try uploader.diagnostics()["lastUploadOutcome"] is NSNull)

        try uploader.append(deviceId: "b", samplesByStream: [.imu: rows])
        try uploader.flush(); try settle(uploader)
        transport.complete(1)
        try settle(uploader)
        XCTAssertNotNil(try uploader.diagnostics()["lastUploadOutcome"] as? [String: Any])

        try uploader.configure(userId: "bob", serverURL: "https://other.example", token: "token", headers: [:])
        try settle(uploader)
        XCTAssertTrue(try uploader.diagnostics()["lastUploadOutcome"] is NSNull)
    }

    func testDisableClearsLastUploadOutcome() throws {
        let (uploader, _, transport) = try setup()
        try uploader.append(deviceId: "a", samplesByStream: [.imu: rows])
        try uploader.flush(); try settle(uploader)
        transport.complete(0)
        try settle(uploader)
        XCTAssertNotNil(try uploader.diagnostics()["lastUploadOutcome"] as? [String: Any])

        try uploader.disable(cutoff: Date(timeIntervalSince1970: 1_800_000_000))
        XCTAssertTrue(try uploader.diagnostics()["lastUploadOutcome"] is NSNull)
    }

    func testOldCompletionAfterPurgeDoesNotRestorePreviousGenerationOutcome() throws {
        let (uploader, _, transport) = try setup()
        try uploader.append(deviceId: "a", samplesByStream: [.imu: rows])
        try uploader.flush(); try settle(uploader)
        let oldIdentity = try XCTUnwrap(transport.requests.first?.2)

        try uploader.purge(cutoff: Date(timeIntervalSince1970: 1_800_000_000))
        transport.complete(0)
        try settle(uploader)

        let latest = try XCTUnwrap(uploader.diagnostics()["lastUploadOutcome"])
        XCTAssertTrue(latest is NSNull, "Late completion for \(oldIdentity) must not repopulate telemetry after purge")
    }

    func testPurgeCleanupFailureKeepsOutcomeClearedAfterGenerationRotates() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try FileManager.default.removeItem(at: directory) }
        let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: directory) }
        let transport = TestWhoopUploadTransport()
        let uploader = try WhoopBleBackgroundUploader(
            store: store, directory: directory.appendingPathComponent("bodies"), transport: transport,
            reportError: { _ in })
        try uploader.configure(userId: "alice", serverURL: "https://example.com", token: "token", headers: [:])
        try uploader.append(deviceId: "a", samplesByStream: [.imu: rows])
        try uploader.flush(); try settle(uploader)
        transport.complete(0)
        try settle(uploader)
        XCTAssertNotNil(try uploader.diagnostics()["lastUploadOutcome"] as? [String: Any])
        let generation = try store.generation

        try probe.withDeniedVacuum {
            XCTAssertThrowsError(try uploader.disable())
        }

        XCTAssertNotEqual(try store.generation, generation)
        XCTAssertTrue(try uploader.diagnostics()["lastUploadOutcome"] is NSNull)
    }

    func testFailedGenerationLookupDoesNotCreateCompletionErrorOrOutcome() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try FileManager.default.removeItem(at: directory) }
        let (store, probe) = try SQLiteWorkProbe.opening { try WhoopBleSampleStore(directory: directory) }
        var errors: [Error] = []
        var outcomes: [WhoopUploadOutcome] = []
        let transport = TestWhoopUploadTransport()
        let uploader = try WhoopBleBackgroundUploader(
            store: store, directory: directory.appendingPathComponent("bodies"), transport: transport,
            reportError: { errors.append($0) }, reportUploadOutcome: { outcomes.append($0) })
        try uploader.configure(userId: "alice", serverURL: "https://example.com", token: "token", headers: [:])
        try uploader.append(deviceId: "a", samplesByStream: [.imu: rows])
        try uploader.flush(); try settle(uploader)
        try uploader.purge(cutoff: Date(timeIntervalSince1970: 1_800_000_000))
        try probe.executeFixture("DELETE FROM metadata WHERE key = 'generation'")

        transport.complete(0)
        _ = try uploader.sampleCount(stream: .imu)

        XCTAssertTrue(errors.isEmpty)
        XCTAssertTrue(outcomes.isEmpty)
    }

    func testBodyFileCleanupFailureReportsRetiredOutcomeBeforeErrorOnce() throws {
        var errors: [Error] = []
        var outcomes: [WhoopUploadOutcome] = []
        var reportOrder: [String] = []
        let (uploader, store, transport) = try setup(
            reportError: { errors.append($0); reportOrder.append("error") },
            reportUploadOutcome: { outcomes.append($0); reportOrder.append("outcome") },
            removeBodyFile: { _ in throw NSError(domain: "WhoopUploadTest", code: 1) })
        try uploader.append(deviceId: "a", samplesByStream: [.imu: rows])
        try uploader.flush(); try settle(uploader)

        transport.complete(0)
        try settle(uploader)

        XCTAssertEqual(outcomes.count, 1)
        XCTAssertEqual(outcomes.first?.stage, "outbox_retired_cleanup_failed")
        XCTAssertEqual(outcomes.first?.outboxState, "retired")
        XCTAssertEqual(reportOrder, ["outcome", "error"])
        XCTAssertTrue(try store.pendingBatches().isEmpty)
        XCTAssertEqual(errors.count, 1)
    }
}
