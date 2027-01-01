import RNSentry
import XCTest
@testable import ExpoWhoopBle

extension WhoopBleModuleTests {
    func testUploadAttemptAttributionRemovesAccountAttributesFromTheFilteredLog() throws {
        let options = Sentry.Options()
        let attempt = SentryLog(level: .info, body: "WHOOP upload attempt", attributes: [
            "operation": .init(string: "whoop_upload_attempt"),
            "user.id": .init(string: "account-A"),
            "user.name": .init(string: "Synthetic account-A"),
            "user.email": .init(string: "account-A@sentry.example"),
        ])
        let replacement = SentryLog(level: .info, body: attempt.body, attributes: [
            "uploadAttemptId": .init(string: "5469db30-09c7-4121-91de-65e8adfbe2a0"),
            "user.id": .init(string: "account-B"),
            "user.name": .init(string: "Synthetic account-B"),
            "user.email": .init(string: "account-B@sentry.example"),
        ])
        options.beforeSendLog = { input in
            XCTAssertNil(input.attributes["user.id"])
            XCTAssertNil(input.attributes["user.name"])
            XCTAssertNil(input.attributes["user.email"])
            return replacement
        }
        WhoopBleModule.configureCleanupLogAttribution(options)

        let filtered = try XCTUnwrap(options.beforeSendLog?(attempt))
        XCTAssertEqual(Set(filtered.attributes.keys), ["uploadAttemptId"])
    }

    func testCleanupLogAttributionPreservesCallbackResults() throws {
        let options = Sentry.Options()
        let log = SentryLog(level: .info, body: "WHOOP cleanup stage", attributes: [
            "operation": .init(string: "disableUploads"),
            "user.id": .init(string: "account-B")
        ])
        WhoopBleModule.configureCleanupLogAttribution(options)
        let unfiltered = try XCTUnwrap(options.beforeSendLog?(log))
        XCTAssertTrue(unfiltered === log)
        XCTAssertNil(unfiltered.attributes["user.id"])

        options.beforeSendLog = { _ in nil }
        WhoopBleModule.configureCleanupLogAttribution(options)
        XCTAssertNil(options.beforeSendLog?(log))

        let replacement = SentryLog(level: .warn, body: "Filtered cleanup", attributes: [
            "retained": .init(boolean: true)
        ])
        options.beforeSendLog = { _ in replacement }
        WhoopBleModule.configureCleanupLogAttribution(options)
        let filtered = try XCTUnwrap(options.beforeSendLog?(log))
        XCTAssertTrue(filtered === replacement)
        XCTAssertEqual(filtered.attributes["retained"]?.value as? Bool, true)
    }

    func testWriteSummaryLogAttributionIsAnonymousAndPreservesOtherLogs() throws {
        let options = Sentry.Options()
        let summary = SentryLog(level: .info, body: "WHOOP queue write summary", attributes: [
            "operation": .init(string: "whoop_queue_write_summary"),
            "stage": .init(string: "stage_samples")
        ])
        let replacement = SentryLog(level: .info, body: summary.body, attributes: [
            "operation": .init(string: "whoop_queue_write_summary"),
            "user.id": .init(string: "account-B"),
            "user.name": .init(string: "Synthetic account-B"),
            "user.email": .init(string: "account-B@sentry.example"),
            "sentry.replay_id": .init(string: "active-replay"),
            "custom.account": .init(string: "account-B"),
            "sentry.release": .init(string: "test-release"),
            "app_logical_write_bytes": .init(double: 456),
            "stage": .init(string: "stage_samples")
        ])
        let activeTrace = SentryId()
        replacement.traceId = activeTrace
        replacement.spanId = SpanId()
        let control = SentryLog(level: .info, body: "Unrelated", attributes: [
            "user.id": .init(string: "account-B")
        ])
        options.beforeSendLog = { $0 === summary ? replacement : $0 }
        WhoopBleModule.configureCleanupLogAttribution(options)

        let filtered = try XCTUnwrap(options.beforeSendLog?(summary))
        XCTAssertTrue(filtered === replacement)
        XCTAssertEqual(Set(filtered.attributes.keys), ["operation", "sentry.release", "app_logical_write_bytes", "stage"])
        XCTAssertEqual(filtered.attributes["stage"]?.value as? String, "stage_samples")
        XCTAssertNotEqual(filtered.traceId, activeTrace)
        XCTAssertNotEqual(filtered.traceId, .empty)
        XCTAssertNil(filtered.spanId)

        XCTAssertNotNil(options.beforeSendLog?(control))
        XCTAssertEqual(control.attributes["user.id"]?.value as? String, "account-B")

        options.beforeSendLog = { _ in nil }
        WhoopBleModule.configureCleanupLogAttribution(options)
        XCTAssertNil(options.beforeSendLog?(summary))
    }

    func testWriteUnavailableLogAllowlistAppliesToCallbackReplacementAndNil() throws {
        let options = Sentry.Options()
        let input = SentryLog(level: .info, body: "WHOOP queue write data unavailable", attributes: [
            "operation": .init(string: "whoop_queue_write_unavailable"),
            "reason": .init(string: "missing_writes"),
            "stage": .init(string: "stage_samples"),
            "period_start": .init(string: "2026-12-26T08:00:00Z"),
            "period_end": .init(string: "2026-12-27T08:00:00Z"),
            "app_logical_write_bytes": .init(double: 456)
        ])
        let replacement = SentryLog(level: .info, body: input.body, attributes: [
            "operation": .init(string: "whoop_queue_write_unavailable"),
            "reason": .init(string: "missing_writes"),
            "stage": .init(string: "stage_samples"),
            "logical_write_bytes": .init(double: 99),
            "app_logical_write_bytes": .init(double: 456),
            "user.id": .init(string: "account-B")
        ])
        let activeTrace = SentryId()
        replacement.traceId = activeTrace
        replacement.spanId = SpanId()
        options.beforeSendLog = { _ in replacement }
        WhoopBleModule.configureCleanupLogAttribution(options)

        let filtered = try XCTUnwrap(options.beforeSendLog?(input))
        XCTAssertTrue(filtered === replacement)
        XCTAssertEqual(Set(filtered.attributes.keys), ["operation", "reason", "stage"])
        XCTAssertNotEqual(filtered.traceId, activeTrace)
        XCTAssertNotEqual(filtered.traceId, .empty)
        XCTAssertNil(filtered.spanId)

        let mixed = SentryLog(level: .info, body: input.body, attributes: [
            "operation": .init(string: "whoop_queue_write_unavailable"),
            "reason": .init(string: "mixed_versions"),
            "period_start": .init(string: "2026-12-26T08:00:00Z"),
            "period_end": .init(string: "2026-12-27T08:00:00Z")
        ])
        let mixedReplacement = SentryLog(level: .info, body: mixed.body, attributes: [
            "operation": .init(string: "whoop_queue_write_unavailable"),
            "stage": .init(string: "stage_samples"),
            "report_build": .init(string: "test-build"),
            "logical_write_bytes": .init(double: 99),
            "app_logical_write_bytes": .init(double: 456),
            "signpost_count": .init(integer: 3)
        ])
        options.beforeSendLog = { _ in mixedReplacement }
        WhoopBleModule.configureCleanupLogAttribution(options)
        let filteredMixed = try XCTUnwrap(options.beforeSendLog?(mixed))
        XCTAssertTrue(filteredMixed === mixedReplacement)
        XCTAssertEqual(Set(filteredMixed.attributes.keys), ["operation"])

        options.beforeSendLog = { _ in nil }
        WhoopBleModule.configureCleanupLogAttribution(options)
        XCTAssertNil(options.beforeSendLog?(input))
    }

    func testUploadAuthLogAttributionStripsAccountAttributesAndAllowlistsAttributes() throws {
        let options = Sentry.Options()
        let authLog = SentryLog(level: .info, body: "WHOOP upload auth", attributes: [
            "operation": .init(string: "whoop_upload_auth"),
            "event": .init(string: "unauthorized"),
            "user.id": .init(string: "account-A"),
            "user.name": .init(string: "Synthetic account-A"),
            "user.email": .init(string: "account-A@sentry.example"),
        ])
        let replacement = SentryLog(level: .info, body: authLog.body, attributes: [
            "operation": .init(string: "whoop_upload_auth"),
            "event": .init(string: "unauthorized"),
            "diagnosticId": .init(string: "5469db30-09c7-4121-91de-65e8adfbe2a0"),
            "batchIdentity": .init(string: "generation.batch"),
            "uploadAttemptId": .init(string: "attempt-1"),
            "user.id": .init(string: "account-B"),
            "user.name": .init(string: "Synthetic account-B"),
            "user.email": .init(string: "account-B@sentry.example"),
            "custom.account": .init(string: "account-B"),
            "sentry.release": .init(string: "test-release"),
        ])
        let activeTrace = SentryId()
        replacement.traceId = activeTrace
        replacement.spanId = SpanId()
        options.beforeSendLog = { input in
            XCTAssertNil(input.attributes["user.id"])
            XCTAssertNil(input.attributes["user.name"])
            XCTAssertNil(input.attributes["user.email"])
            return replacement
        }
        WhoopBleModule.configureCleanupLogAttribution(options)

        let filtered = try XCTUnwrap(options.beforeSendLog?(authLog))
        XCTAssertTrue(filtered === replacement)
        XCTAssertEqual(
            Set(filtered.attributes.keys),
            ["operation", "event", "diagnosticId", "batchIdentity", "uploadAttemptId", "sentry.release"])
        XCTAssertNotEqual(filtered.traceId, activeTrace)
        XCTAssertNotEqual(filtered.traceId, .empty)
        XCTAssertNil(filtered.spanId)
    }

    func testUploadAuthLoggerIgnoresUnknownEventsAndInvalidDiagnosticIDs() {
        let diagnosticId = UUID().uuidString
        let verified = WhoopBleUploadRuntime.makeLifecycleLog(event: "verified", diagnosticId: diagnosticId)
        XCTAssertEqual(verified?.event, "verified")
        XCTAssertEqual(verified?.diagnosticId, diagnosticId)
        let logout = WhoopBleUploadRuntime.makeLifecycleLog(event: "logout", diagnosticId: nil)
        XCTAssertEqual(logout?.event, "logout")
        XCTAssertNil(logout?.diagnosticId)
        XCTAssertNil(WhoopBleUploadRuntime.makeLifecycleLog(event: "unexpected", diagnosticId: diagnosticId))
        XCTAssertNil(WhoopBleUploadRuntime.makeLifecycleLog(event: "verified", diagnosticId: "not-a-uuid"))
        XCTAssertNil(WhoopBleUploadRuntime.makeLifecycleLog(event: "", diagnosticId: diagnosticId))
        WhoopBleUploadRuntime.logWhoopUploadAuth(event: "verified", diagnosticId: diagnosticId)
        WhoopBleUploadRuntime.logWhoopUploadAuth(event: "logout", diagnosticId: nil)
    }
}
