import Foundation
import XCTest
@testable import WhoopBLE

private let conflictRoute = "whoopBleSync.pushRealtimeData"
private let validConflictBody =
    #"{"error":{"message":"conflict","data":{"code":"CONFLICT","httpStatus":409,"path":"whoopBleSync.pushRealtimeData"}}}"#

private func conflictResponse(body: String, status: Int = 409) throws -> WhoopUploadResponse {
    WhoopUploadResponse(
        status: status, data: Data(body.utf8),
        responseURL: try XCTUnwrap(URL(string: "https://example.com/api/trpc/" + conflictRoute)),
        error: nil)
}

private func httpResponse(status: Int, headers: [String: String] = [:]) throws -> HTTPURLResponse {
    try XCTUnwrap(HTTPURLResponse(
        url: XCTUnwrap(URL(string: "https://example.com/api/trpc/" + conflictRoute)),
        statusCode: status, httpVersion: nil, headerFields: headers))
}

extension WhoopBleBackgroundUploaderTests {
    fileprivate func runConflictCompletion(
        status: Int = 409,
        body: String = "",
        responseURL: URL? = nil,
        cloudflareMarker: WhoopUploadConflictEvidence? = nil,
        error: Error? = nil,
        uploadAttempt: WhoopUploadAttempt? = nil
    ) throws -> (
        outcome: WhoopUploadOutcome, errors: [Error],
        store: WhoopBleSampleStore, uploader: WhoopBleBackgroundUploader
    ) {
        var outcomes: [WhoopUploadOutcome] = []
        var errors: [Error] = []
        let (uploader, store, transport) = try setup(
            reportError: { errors.append($0) },
            reportUploadOutcome: { outcomes.append($0) }
        )
        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try uploader.flush()
        try settle(uploader)
        transport.complete(
            0, status: status, body: body, responseURL: responseURL,
            uploadAttempt: uploadAttempt, cloudflareMarker: cloudflareMarker, error: error)
        try settle(uploader)
        return (try XCTUnwrap(outcomes.first), errors, store, uploader)
    }

    func testValidatedHTTP409WithoutSignalsReportsUnknownConflictEvidenceAndKeepsReservationPending() throws {
        let result = try runConflictCompletion()

        XCTAssertEqual(result.outcome.stage, "http_status_rejected")
        XCTAssertEqual(result.outcome.statusCode, 409)
        XCTAssertEqual(result.outcome.responseOriginValidated, true)
        XCTAssertEqual(result.outcome.sentryData["conflictEvidence"] as? String, "unknown")
        XCTAssertEqual(result.outcome.outboxState, "pending")
        XCTAssertEqual(try result.store.pendingBatches().count, 1)
        XCTAssertEqual(try result.uploader.diagnostics()["blockedUploadStreams"] as? [String], ["realtime"])
        XCTAssertEqual(result.errors.count, 1)
    }

    func testValidatedHTTP409WithExactTRPCConflictEnvelopeReportsTRPCConflictEvidence() throws {
        let result = try runConflictCompletion(
            body: validConflictBody,
            uploadAttempt: WhoopUploadAttempt(id: "attempt-1", timing: nil, executionInterruptedAtMs: nil))

        XCTAssertEqual(result.outcome.sentryData["conflictEvidence"] as? String, "trpc_conflict")
        XCTAssertEqual(result.outcome.attemptLogData?["conflictEvidence"] as? String, "trpc_conflict")
        XCTAssertEqual(result.outcome.outboxState, "pending")
        XCTAssertEqual(try result.store.pendingBatches().count, 1)
        XCTAssertEqual(try result.uploader.diagnostics()["blockedUploadStreams"] as? [String], ["realtime"])
    }

    func testValidatedHTTP409WithWrongBarePathReportsUnknownConflictEvidence() throws {
        let wrongPathBody =
            #"{"error":{"message":"conflict","data":{"code":"CONFLICT","httpStatus":409,"path":"whoopBleSync.pushSensorRecords"}}}"#
        let result = try runConflictCompletion(body: wrongPathBody)

        XCTAssertEqual(result.outcome.sentryData["conflictEvidence"] as? String, "unknown")
        XCTAssertEqual(result.outcome.outboxState, "pending")
        XCTAssertEqual(try result.store.pendingBatches().count, 1)
    }

    func testValidatedHTTP409WithCloudflareMarkerThroughFakeCompletionReportsCloudflareEvidence() throws {
        let result = try runConflictCompletion(cloudflareMarker: .cloudflareDns1001)

        XCTAssertEqual(result.outcome.sentryData["conflictEvidence"] as? String, "cloudflare_dns_1001")
        XCTAssertEqual(result.outcome.outboxState, "pending")
        XCTAssertEqual(try result.store.pendingBatches().count, 1)
        XCTAssertEqual(try result.uploader.diagnostics()["blockedUploadStreams"] as? [String], ["realtime"])
    }

    func testNon409OutcomeOmitsConflictEvidence() throws {
        let result = try runConflictCompletion(
            status: 500, body: validConflictBody, cloudflareMarker: .cloudflareDns1001)

        XCTAssertNil(result.outcome.conflictEvidence)
        XCTAssertNil(result.outcome.sentryData["conflictEvidence"])
        XCTAssertEqual(result.outcome.outboxState, "pending")
        XCTAssertEqual(try result.store.pendingBatches().count, 1)
    }

    func testInvalidOrigin409OmitsConflictEvidence() throws {
        let result = try runConflictCompletion(
            body: validConflictBody,
            responseURL: try XCTUnwrap(URL(string: "https://other.example/api/trpc/" + conflictRoute)),
            cloudflareMarker: .cloudflareDns1001,
            uploadAttempt: WhoopUploadAttempt(id: "attempt-1", timing: nil, executionInterruptedAtMs: nil))

        XCTAssertEqual(result.outcome.stage, "response_origin_rejected")
        XCTAssertEqual(result.outcome.responseOriginValidated, false)
        XCTAssertNil(result.outcome.conflictEvidence)
        XCTAssertNil(result.outcome.sentryData["conflictEvidence"])
        XCTAssertNil(result.outcome.attemptLogData?["conflictEvidence"])
        XCTAssertEqual(result.outcome.outboxState, "pending")
        XCTAssertEqual(try result.store.pendingBatches().count, 1)
    }

    func testTransportErrorWith409StatusOmitsConflictEvidence() throws {
        let result = try runConflictCompletion(
            body: validConflictBody,
            cloudflareMarker: .cloudflareDns1001,
            error: URLError(.timedOut),
            uploadAttempt: WhoopUploadAttempt(id: "attempt-1", timing: nil, executionInterruptedAtMs: nil))

        XCTAssertEqual(result.outcome.stage, "transport_error")
        XCTAssertNil(result.outcome.conflictEvidence)
        XCTAssertNil(result.outcome.sentryData["conflictEvidence"])
        XCTAssertNil(result.outcome.attemptLogData?["conflictEvidence"])
        XCTAssertEqual(result.outcome.outboxState, "pending")
        XCTAssertEqual(try result.store.pendingBatches().count, 1)
    }

    func testValidatedHTTP409RedactsResponseSentinelsFromAllOutcomeSurfaces() throws {
        let messageSentinel = "SENTINEL-MESSAGE-409"
        let unknownFieldSentinel = "SENTINEL-UNKNOWN-FIELD-409"
        let headerSentinel = "SENTINEL-HEADER-ORIGIN-409"
        let marker = try XCTUnwrap(WhoopUploadConflictEvidence.extract(from: try httpResponse(
            status: 409, headers: ["cf-error-origin": headerSentinel, "cf-error-type": "9999"])))
        XCTAssertEqual(marker, .cloudflareError)
        XCTAssertFalse(marker.rawValue.contains(headerSentinel))

        let body =
            "{\"error\":{\"message\":\"\(messageSentinel)\",\"unexpected\":\"\(unknownFieldSentinel)\","
            + "\"data\":{\"code\":\"CONFLICT\",\"httpStatus\":409,"
            + "\"path\":\"\(conflictRoute)\",\"extra\":\"\(unknownFieldSentinel)\"}}}"
        let result = try runConflictCompletion(
            body: body, cloudflareMarker: marker,
            uploadAttempt: WhoopUploadAttempt(id: "attempt-1", timing: nil, executionInterruptedAtMs: nil))

        XCTAssertEqual(result.outcome.sentryData["conflictEvidence"] as? String, "unknown")
        XCTAssertEqual(result.outcome.attemptLogData?["conflictEvidence"] as? String, "unknown")
        let errorContext = try XCTUnwrap(
            result.errors.first as NSError?).userInfo[WhoopUploadTelemetry.contextKey] as? [String: Any]
        XCTAssertEqual(errorContext?["conflictEvidence"] as? String, "unknown")
        let attemptLogData = try XCTUnwrap(result.outcome.attemptLogData)
        let reportedContext = try XCTUnwrap(errorContext)
        let surfaces = [
            "\(result.outcome.sentryData)",
            "\(attemptLogData)",
            "\(reportedContext)",
        ]
        for sentinel in [messageSentinel, unknownFieldSentinel, headerSentinel] {
            for surface in surfaces {
                XCTAssertFalse(surface.contains(sentinel), "Sentinel leaked into outcome surface")
            }
        }
    }

    func testCloudflareMarkerExtractionIsStatusGatedAndRequiresPairedNonblankHeaders() throws {
        XCTAssertNil(WhoopUploadConflictEvidence.extract(from: nil))
        XCTAssertNil(WhoopUploadConflictEvidence.extract(from: try httpResponse(status: 200, headers: [
            "cf-error-origin": "synthetic-origin", "cf-error-type": "1001",
        ])))
        XCTAssertNil(WhoopUploadConflictEvidence.extract(from: try httpResponse(status: 409)))
        XCTAssertEqual(
            WhoopUploadConflictEvidence.extract(from: try httpResponse(status: 409, headers: [
                "cf-error-origin": "synthetic-origin",
            ])), .unknown)
        XCTAssertEqual(
            WhoopUploadConflictEvidence.extract(from: try httpResponse(status: 409, headers: [
                "cf-error-type": "1001",
            ])), .unknown)
        XCTAssertEqual(
            WhoopUploadConflictEvidence.extract(from: try httpResponse(status: 409, headers: [
                "cf-error-origin": "  ", "cf-error-type": "1001",
            ])), .unknown)
        XCTAssertEqual(
            WhoopUploadConflictEvidence.extract(from: try httpResponse(status: 409, headers: [
                "cf-error-origin": "synthetic-origin", "cf-error-type": "1001",
            ])), .cloudflareDns1001)
        XCTAssertEqual(
            WhoopUploadConflictEvidence.extract(from: try httpResponse(status: 409, headers: [
                "cf-error-origin": "other-origin", "cf-error-type": "1001",
            ])), .cloudflareDns1001)
        XCTAssertEqual(
            WhoopUploadConflictEvidence.extract(from: try httpResponse(status: 409, headers: [
                "cf-error-origin": "synthetic-origin", "cf-error-type": "1002",
            ])), .cloudflareError)
    }

    func testConflictClassifierRejectsFractionalHTTPStatusAndConflictingMarker() throws {
        XCTAssertNil(
            try conflictResponse(body: validConflictBody, status: 500)
                .classifyConflictEvidence(expectedRoute: conflictRoute, cloudflareMarker: .cloudflareDns1001))
        let fractionalBody =
            #"{"error":{"message":"conflict","data":{"code":"CONFLICT","httpStatus":409.5,"path":"whoopBleSync.pushRealtimeData"}}}"#
        XCTAssertEqual(
            try conflictResponse(body: fractionalBody)
                .classifyConflictEvidence(expectedRoute: conflictRoute, cloudflareMarker: nil),
            .unknown)
        XCTAssertEqual(
            try conflictResponse(body: validConflictBody)
                .classifyConflictEvidence(expectedRoute: conflictRoute, cloudflareMarker: .cloudflareError),
            .unknown)
        XCTAssertEqual(
            try conflictResponse(body: validConflictBody)
                .classifyConflictEvidence(expectedRoute: conflictRoute, cloudflareMarker: .unknown),
            .unknown)
        XCTAssertEqual(
            try conflictResponse(body: validConflictBody)
                .classifyConflictEvidence(expectedRoute: conflictRoute, cloudflareMarker: .cloudflareDns1001),
            .unknown)
        XCTAssertEqual(
            try conflictResponse(body: "")
                .classifyConflictEvidence(expectedRoute: conflictRoute, cloudflareMarker: .cloudflareError),
            .cloudflareError)
        let oversizedBody = validConflictBody + String(repeating: " ", count: 65_536)
        XCTAssertEqual(
            try conflictResponse(body: oversizedBody)
                .classifyConflictEvidence(expectedRoute: conflictRoute, cloudflareMarker: nil),
            .unknown)
        XCTAssertEqual(
            try conflictResponse(body: "not-json")
                .classifyConflictEvidence(expectedRoute: conflictRoute, cloudflareMarker: nil),
            .unknown)
    }
}
