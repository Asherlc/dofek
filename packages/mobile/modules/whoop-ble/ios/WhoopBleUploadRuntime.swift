import Foundation
import MetricKit
import RNSentry
import Sentry
import os

/// Dofek application bootstrap; excluded from the standalone protocol package.
enum WhoopBleUploadRuntime {
    static let sessionIdentifier = "app.dofek.whoop-ble.upload.v1"
    static let uploadAttemptLogOperation = "whoop_upload_attempt"
    static let uploadAuthLogOperation = "whoop_upload_auth"
    static let uploadAuthLogAttributes: Set<String> = [
        "operation", "event", "diagnosticId", "batchIdentity", "uploadAttemptId",
        "credentialDisposition", "streamDisposition", "configurationDisposition",
        "sentry.release", "sentry.environment", "sentry.sdk.name",
        "sentry.sdk.version"
    ]
    private static let uploadAuthEvents: Set<String> = ["restored_cached", "verified", "rejected", "logout"]
    private static let bootstrap = WhoopBleUploadBootstrap(makeUploader: { try makeUploader() }, reportError: reportNativeError)

    static func shared() throws -> WhoopBleBackgroundUploader {
        try bootstrap.shared()
    }

    /// Cold whole-account cleanup cannot decode a staged chunk on reopen. The
    /// bootstrap builds a cleanup-only service when none is cached and caches
    /// it only after the operation succeeds.
    static func withUploaderForCleanup<T>(_ operation: (WhoopBleBackgroundUploader) throws -> T) throws -> T {
        try bootstrap.withUploaderForCleanup(
            makeCleanupUploader: { try makeUploader(forCleanup: true) },
            operation: operation
        )
    }

    static func prepare(onFailure: @escaping (Error) -> Void) {
        bootstrap.prepare(onFailure: onFailure)
    }

    static func handleBackgroundEvents(completionHandler: @escaping () -> Void) {
        bootstrap.handleBackgroundEvents(completionHandler: completionHandler)
    }

    private static func makeUploader(forCleanup: Bool = false) throws -> WhoopBleBackgroundUploader {
        WhoopQueueWriteMetrics.install()
        let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("WhoopBleUploads", isDirectory: true)
        let store = try WhoopBleSampleStore(directory: base, skipInboxCutoffReconciliation: forCleanup)
        if !forCleanup,
           let cutoff = UserDefaults.standard.object(forKey: "dofek_device_erasure_cutoff_v1") as? Date {
            try store.advanceErasureCutoff(to: cutoff)
        }
        return try WhoopBleBackgroundUploader(
            store: store,
            directory: base.appendingPathComponent("bodies", isDirectory: true),
            transport: WhoopURLSessionTransport(), reportError: reportNativeError,
            reportUploadOutcome: reportNativeUploadOutcome,
            writeIntervalBegin: WhoopQueueWriteMetrics.begin,
            reportUploadAuthLog: reportUploadAuthLog
        )
    }

    static func reportNativeError(_ error: Error) {
        let context = (error as NSError).userInfo[WhoopUploadTelemetry.contextKey] as? [String: Any]
        SentrySDK.capture(error: error) { scope in
            if let context { scope.setContext(value: context, key: "whoop_upload") }
        }
    }

    private static func reportNativeUploadOutcome(_ outcome: WhoopUploadOutcome) {
        if let attemptLogData = outcome.attemptLogData {
            var attributes = attemptLogData.compactMapValues { value -> SentryAttribute? in
                switch value {
                case let boolean as Bool: return .init(boolean: boolean)
                case let number as Int64: return .init(integer: Int(clamping: number))
                case let number as Int: return .init(integer: number)
                case let string as String: return .init(string: string)
                default: return nil
                }
            }
            attributes["operation"] = .init(string: uploadAttemptLogOperation)
            attributes["result"] = .init(string: outcome.reportsFailedUploadAttempt ? "failed" : "recovered")
            SentrySDK.logger.info("WHOOP upload attempt", attributes: attributes)
        }
        if outcome.isValidatedHttp5xxRejection { return }
        let breadcrumb = Breadcrumb(level: .info, category: "whoop.upload")
        breadcrumb.message = outcome.stage
        breadcrumb.data = outcome.sentryData
        SentrySDK.addBreadcrumb(breadcrumb)
        reportConnectionLossMetrics(outcome)
        reportTransportTimeoutMetric(outcome)
    }

    /// Builds the lifecycle log for a JS auth event, or nil for an unknown
    /// event or a malformed diagnostic ID. Pure and synchronous so the
    /// bridge seam can be verified without a Sentry backend.
    static func makeLifecycleLog(event: String, diagnosticId: String?) -> WhoopUploadAuthLog? {
        guard uploadAuthEvents.contains(event) else { return nil }
        if let diagnosticId, WhoopUploadAuthLog.validatedDiagnosticId(diagnosticId) == nil { return nil }
        return WhoopUploadAuthLog(event: event, diagnosticId: diagnosticId)
    }

    /// Synchronous Expo bridge seam for JS auth-lifecycle evidence. Unknown
    /// events and malformed diagnostic IDs are dropped, never fatal.
    static func logWhoopUploadAuth(event: String, diagnosticId: String?) {
        guard let log = makeLifecycleLog(event: event, diagnosticId: diagnosticId) else { return }
        reportUploadAuthLog(log)
    }

    private static func reportUploadAuthLog(_ log: WhoopUploadAuthLog) {
        var attributes: [String: SentryAttribute] = [
            "operation": .init(string: uploadAuthLogOperation),
            "event": .init(string: log.event)
        ]
        if let diagnosticId = log.diagnosticId {
            attributes["diagnosticId"] = .init(string: diagnosticId)
        }
        if let batchIdentity = log.batchIdentity {
            attributes["batchIdentity"] = .init(string: batchIdentity)
        }
        if let uploadAttemptId = log.uploadAttemptId {
            attributes["uploadAttemptId"] = .init(string: uploadAttemptId)
        }
        if let credentialDisposition = log.credentialDisposition {
            attributes["credentialDisposition"] = .init(string: credentialDisposition)
        }
        if let streamDisposition = log.streamDisposition {
            attributes["streamDisposition"] = .init(string: streamDisposition)
        }
        if let configurationDisposition = log.configurationDisposition {
            attributes["configurationDisposition"] = .init(string: configurationDisposition)
        }
        SentrySDK.logger.info("WHOOP upload auth", attributes: attributes)
    }

    private static func reportTransportTimeoutMetric(_ outcome: WhoopUploadOutcome) {
        guard outcome.isTransportTimeout else { return }
        var attributes: [String: SentryAttributeValue] = [
            "stream": outcome.stream,
        ]
        if let path = outcome.transportPath, path == "live" || path == "background" {
            attributes["transport_path"] = path
        }
        SentrySDK.metrics.count("whoop.upload.timeout", value: 1,
                                options: SentryMetricOptions(attributes: attributes))
    }

    private static func reportConnectionLossMetrics(_ outcome: WhoopUploadOutcome) {
        guard outcome.transportConnectionLost || outcome.connectionLossRecoveryDuration != nil else { return }
        let attributes: [String: SentryAttributeValue] = [
            "stream": outcome.stream,
            "cause": "network_connection_lost",
        ]
        if outcome.transportConnectionLost {
            var dropAttributes = attributes
            if let path = outcome.transportPath, path == "live" || path == "background" {
                dropAttributes["transport_path"] = path
            }
            SentrySDK.metrics.count("whoop.upload.connection_loss", value: 1,
                                    options: SentryMetricOptions(attributes: dropAttributes))
        }
        if let duration = outcome.connectionLossRecoveryDuration {
            let components = duration.components
            let seconds = Double(components.seconds) + Double(components.attoseconds) / 1e18
            SentrySDK.metrics.count("whoop.upload.connection_loss.recovered", value: 1,
                                    options: SentryMetricOptions(attributes: attributes))
            SentrySDK.metrics.distribution("whoop.upload.connection_loss.recovery_duration", value: seconds,
                                           options: SentryMetricOptions(unit: .second, attributes: attributes))
        }
    }
}

/// Expo-only bridge from the uploader's interval seam to MetricKit signposts and
/// daily Sentry write summaries. Kept out of the standalone SwiftPM target so
/// the protocol package has no MetricKit or Sentry dependency.
private enum WhoopQueueWriteMetrics {
    static let operation = "whoop_queue_write_summary"
    static let unavailableOperation = "whoop_queue_write_unavailable"
    static let summaryLogAttributes: Set<String> = [
        "operation", "stage", "logical_write_bytes", "signpost_count", "app_logical_write_bytes",
        "period_start", "period_end", "report_build",
        "sentry.release", "sentry.environment", "sentry.sdk.name", "sentry.sdk.version"
    ]
    static let unavailableLogAttributes: Set<String> = [
        "operation", "reason", "stage", "period_start", "period_end", "report_build",
        "sentry.release", "sentry.environment", "sentry.sdk.name", "sentry.sdk.version"
    ]
    static let mixedLogAttributes: Set<String> = [
        "operation", "reason", "period_start", "period_end",
        "sentry.release", "sentry.environment", "sentry.sdk.name", "sentry.sdk.version"
    ]

    private static let logHandle = MXMetricManager.makeLogHandle(category: WhoopQueueWriteReport.category)
    private static let subscriber: WhoopQueueWriteDailySubscriber = {
        let subscriber = WhoopQueueWriteDailySubscriber()
        MXMetricManager.shared.add(subscriber)
        return subscriber
    }()

    /// One process-lifetime registration, done when the native uploader is made
    /// so MetricKit callbacks still arrive without JavaScript or foreground UI.
    static func install() { _ = subscriber }

    /// MetricKit requires static signpost names and a paired begin/end on the
    /// same queue that performed the measured operation.
    static func begin(_ stage: WhoopQueueWriteStage) -> (() -> Void)? {
        let name = stage.signpostName
        let id = OSSignpostID(log: logHandle)
        mxSignpost(.begin, log: logHandle, name: name, signpostID: id)
        return {
            mxSignpost(.end, log: logHandle, name: name, signpostID: id)
        }
    }
}

private final class WhoopQueueWriteDailySubscriber: NSObject, MXMetricManagerSubscriber {
    func didReceive(_ payloads: [MXMetricPayload]) {
        let formatter = ISO8601DateFormatter()
        for payload in payloads {
            let periodStart = formatter.string(from: payload.timeStampBegin)
            let periodEnd = formatter.string(from: payload.timeStampEnd)
            var sharedAttributes: [String: SentryAttribute] = [
                "period_start": .init(string: periodStart),
                "period_end": .init(string: periodEnd)
            ]
            if !payload.includesMultipleApplicationVersions,
               let reportBuild = payload.metaData?.applicationBuildVersion, !reportBuild.isEmpty {
                sharedAttributes["report_build"] = .init(string: reportBuild)
            }
            var report = WhoopQueueWriteReport(
                mixedVersions: payload.includesMultipleApplicationVersions,
                appLogicalWriteBytes: payload.diskIOMetrics?.cumulativeLogicalWrites.converted(to: .bytes).value
            )
            if !payload.includesMultipleApplicationVersions {
                for metric in payload.signpostMetrics ?? [] {
                    let bytes = metric.signpostIntervalData?.cumulativeLogicalWrites?.converted(to: .bytes).value
                    guard report.accept(category: metric.signpostCategory, stage: metric.signpostName, bytes: bytes),
                          let bytes else { continue }
                    var attributes = sharedAttributes
                    attributes["operation"] = .init(string: WhoopQueueWriteMetrics.operation)
                    attributes["stage"] = .init(string: metric.signpostName)
                    attributes["logical_write_bytes"] = .init(double: bytes)
                    attributes["signpost_count"] = .init(integer: Int(metric.totalCount))
                    if let appLogicalWriteBytes = report.appLogicalWriteBytes {
                        attributes["app_logical_write_bytes"] = .init(double: appLogicalWriteBytes)
                    }
                    SentrySDK.logger.info("WHOOP queue write summary", attributes: attributes)
                }
            }
            for unavailable in report.unavailableReasons {
                var attributes = sharedAttributes
                attributes["operation"] = .init(string: WhoopQueueWriteMetrics.unavailableOperation)
                attributes["reason"] = .init(string: unavailable.reason.rawValue)
                if let stage = unavailable.stage { attributes["stage"] = .init(string: stage) }
                SentrySDK.logger.info("WHOOP queue write data unavailable", attributes: attributes)
            }
        }
    }
}

extension WhoopBleModule {
    /// Install during native Sentry initialization to scrub account attribution
    /// from cleanup, upload attempt, and daily write logs.
    public static func configureCleanupLogAttribution(_ options: Sentry.Options) {
        let beforeSendLog = options.beforeSendLog
        options.beforeSendLog = { log in
            let operation = log.attributes["operation"]?.value as? String
            let isMixedWriteReport = operation == WhoopQueueWriteMetrics.unavailableOperation &&
                (log.attributes["reason"]?.value as? String) == WhoopQueueWriteUnavailable.Reason.mixedVersions.rawValue
            let isUploadAttempt = operation == WhoopBleUploadRuntime.uploadAttemptLogOperation
            let isUploadAuth = operation == WhoopBleUploadRuntime.uploadAuthLogOperation
            let accountAttributes = ["user.id", "user.name", "user.email"]
            if operation == "disableUploads" || isUploadAttempt || isUploadAuth {
                for key in accountAttributes {
                    log.attributes.removeValue(forKey: key)
                }
            }
            let filtered: SentryLog
            if let beforeSendLog {
                guard let result = beforeSendLog(log) else { return nil }
                filtered = result
            } else {
                filtered = log
            }
            if isUploadAttempt || isUploadAuth {
                for key in accountAttributes {
                    filtered.attributes.removeValue(forKey: key)
                }
            }
            if isUploadAuth {
                filtered.attributes = filtered.attributes.filter {
                    WhoopBleUploadRuntime.uploadAuthLogAttributes.contains($0.key)
                }
                filtered.traceId = SentryId()
                filtered.spanId = nil
            }
            if operation == WhoopQueueWriteMetrics.operation {
                filtered.attributes = filtered.attributes.filter { WhoopQueueWriteMetrics.summaryLogAttributes.contains($0.key) }
                filtered.traceId = SentryId()
                filtered.spanId = nil
            }
            if operation == WhoopQueueWriteMetrics.unavailableOperation {
                let allowed = isMixedWriteReport
                    ? WhoopQueueWriteMetrics.mixedLogAttributes
                    : WhoopQueueWriteMetrics.unavailableLogAttributes
                filtered.attributes = filtered.attributes.filter { allowed.contains($0.key) }
                filtered.traceId = SentryId()
                filtered.spanId = nil
            }
            return filtered
        }
    }
}
