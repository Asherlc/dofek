#if canImport(CFNetwork)
import CFNetwork
#endif
import Foundation
import Security

struct WhoopUploadTiming {
    let taskCreatedAtMs: Int64
    let fetchStartedAtMs: Int64?
    let requestStartedAtMs: Int64?
    var transaction: WhoopUploadTransaction?
    var networkPathChange: WhoopUploadNetworkPathChange?

    var requestStartDelayMs: Int64? {
        guard let requestStartedAtMs, requestStartedAtMs >= taskCreatedAtMs else { return nil }
        return requestStartedAtMs - taskCreatedAtMs
    }
}

struct WhoopUploadTransaction {
    let count: Int
    let fetchStartedAtMs: Int64?
    let requestStartedAtMs: Int64?
    let requestEndedAtMs: Int64?
    let responseStartedAtMs: Int64?
    let responseEndedAtMs: Int64?
    let requestBodyBytesSent: Int64
    let responseBodyBytesReceived: Int64
    let networkProtocol: String?
    let reusedConnection: Bool
    let cellular: Bool
    let domainLookupStartedAtMs: Int64?
    let domainLookupEndedAtMs: Int64?
    let connectStartedAtMs: Int64?
    let connectEndedAtMs: Int64?
    let secureConnectionStartedAtMs: Int64?
    let secureConnectionEndedAtMs: Int64?
    let requestHeaderBytesSent: Int64
    let responseHeaderBytesReceived: Int64

    var sentryData: [String: Any] {
        var data: [String: Any] = [
            "transactionCount": count,
            "requestBodyBytesSent": requestBodyBytesSent,
            "responseBodyBytesReceived": responseBodyBytesReceived,
            "requestHeaderBytesSent": requestHeaderBytesSent,
            "responseHeaderBytesReceived": responseHeaderBytesReceived,
            "reusedConnection": reusedConnection,
            "cellular": cellular,
        ]
        data["domainLookupStartedAtMs"] = domainLookupStartedAtMs
        data["domainLookupEndedAtMs"] = domainLookupEndedAtMs
        data["connectStartedAtMs"] = connectStartedAtMs
        data["connectEndedAtMs"] = connectEndedAtMs
        data["secureConnectionStartedAtMs"] = secureConnectionStartedAtMs
        data["secureConnectionEndedAtMs"] = secureConnectionEndedAtMs
        data["requestEndedAtMs"] = requestEndedAtMs
        data["responseStartedAtMs"] = responseStartedAtMs
        data["responseEndedAtMs"] = responseEndedAtMs
        data["networkProtocol"] = networkProtocol
        return data
    }
}

struct WhoopUploadNetworkPath: Equatable {
    let status: String
    let interface: String
}

struct WhoopUploadNetworkPathChange {
    let previous: WhoopUploadNetworkPath
    let current: WhoopUploadNetworkPath
    let observedAtMs: Int64

    static func latest(in changes: [Self], startedAtMs: Int64, endedAtMs: Int64) -> Self? {
        changes.last { $0.observedAtMs >= startedAtMs && $0.observedAtMs <= endedAtMs }
    }
}

struct WhoopUploadAttempt {
    let id: String
    var timing: WhoopUploadTiming?
    var executionInterruptedAtMs: Int64?
    var networkPathStatusAtSubmission: String?
}

struct WhoopUploadCompletionContext {
    let attempt: Int?
    let responseURL: URL?
    let taskIdentifier: Int?
    let transportPath: String?
    var acceptsGzip = false
    var sentGzip = false
    var timing: WhoopUploadTiming?
    var uploadAttempt: WhoopUploadAttempt?
    var cloudflareMarker: WhoopUploadConflictEvidence?
}
typealias WhoopUploadCompletion = (
    String, Int?, Data, WhoopUploadCompletionContext, Error?
) -> Void

struct WhoopUploadOutcome {
    let batchIdentity: String
    let stream: String
    let route: String
    var stage: String
    let statusCode: Int?
    var responseOriginValidated: Bool?
    var acknowledgmentValidated: Bool
    var outboxState: String
    let batchSampleCount: Int?
    let attempt: Int?
    let taskIdentifier: Int?
    let transportPath: String?
    let occurredAt: String
    var transportConnectionLost = false
    var connectionLossRecoveryDuration: Duration?
    var timing: WhoopUploadTiming?
    var uploadAttempt: WhoopUploadAttempt?
    var recoveredFromUploadAttemptId: String?
    var transportErrorDomain: String?
    var transportErrorCode: Int?
    var secureConnectionPhase: String?
    var secureConnectionErrorCategory: String?
    var conflictEvidence: WhoopUploadConflictEvidence?

    var reportsFailedUploadAttempt: Bool {
        uploadAttempt != nil && (outboxState == "pending" || outboxState == "unknown")
    }

    static func isNetworkConnectionLost(_ error: Error?) -> Bool {
        guard let error else { return false }
        let networkError = error as NSError
        return networkError.domain == NSURLErrorDomain && networkError.code == NSURLErrorNetworkConnectionLost
    }

    var isTransportTimeout: Bool {
        stage == "transport_error" && transportErrorDomain == NSURLErrorDomain
            && transportErrorCode == NSURLErrorTimedOut
    }

    var isExpectedConnectionInterruption: Bool {
        if isTransportTimeout { return true }
        guard let domain = transportErrorDomain,
              let code = transportErrorCode,
              stage == "transport_error",
              domain == NSURLErrorDomain else { return false }
        return code == NSURLErrorNetworkConnectionLost || code == NSURLErrorNotConnectedToInternet
    }

    var isValidatedHttp5xxRejection: Bool {
        responseOriginValidated == true && stage == "http_status_rejected" &&
            statusCode.map { (500..<600).contains($0) } == true
    }

    var isValidatedHttp408Rejection: Bool {
        responseOriginValidated == true && stage == "http_status_rejected" &&
            statusCode == 408
    }

    var sentryData: [String: Any] {
        var data: [String: Any] = [
            "batchIdentity": batchIdentity,
            "stream": stream,
            "route": route,
            "stage": stage,
            "acknowledgmentValidated": acknowledgmentValidated,
            "outboxState": outboxState,
            "occurredAt": occurredAt,
        ]
        if let statusCode { data["statusCode"] = statusCode }
        if let responseOriginValidated { data["responseOriginValidated"] = responseOriginValidated }
        if let batchSampleCount { data["batchSampleCount"] = batchSampleCount }
        if let attempt { data["attempt"] = attempt }
        if let taskIdentifier { data["taskIdentifier"] = taskIdentifier }
        if let transportPath { data["transportPath"] = transportPath }
        if let conflictEvidence { data["conflictEvidence"] = conflictEvidence.rawValue }
        if let secureConnectionPhase { data["secureConnectionPhase"] = secureConnectionPhase }
        if let secureConnectionErrorCategory { data["secureConnectionErrorCategory"] = secureConnectionErrorCategory }
        if let timing {
            data["taskCreatedAtMs"] = timing.taskCreatedAtMs
            if let fetchStartedAtMs = timing.fetchStartedAtMs { data["fetchStartedAtMs"] = fetchStartedAtMs }
            if let requestStartedAtMs = timing.requestStartedAtMs { data["requestStartedAtMs"] = requestStartedAtMs }
        }
        return data
    }

    var attemptLogData: [String: Any]? {
        guard let uploadAttempt, reportsFailedUploadAttempt || recoveredFromUploadAttemptId != nil ||
            (transportConnectionLost && acknowledgmentValidated && outboxState == "retired") else { return nil }
        var data = sentryData
        let transaction = uploadAttempt.timing?.transaction
        data["taskCreatedAtMs"] = uploadAttempt.timing?.taskCreatedAtMs
        data["fetchStartedAtMs"] = transaction?.fetchStartedAtMs
        data["requestStartedAtMs"] = transaction?.requestStartedAtMs
        data["uploadAttemptId"] = uploadAttempt.id
        data["recoveredFromUploadAttemptId"] = recoveredFromUploadAttemptId
        data["transportErrorDomain"] = transportErrorDomain
        data["transportErrorCode"] = transportErrorCode
        let pathChange = uploadAttempt.timing?.networkPathChange
        data["networkPathStatus"] = pathChange?.current.status
        data["networkPathInterface"] = pathChange?.current.interface
        data["previousNetworkPathStatus"] = pathChange?.previous.status
        data["previousNetworkPathInterface"] = pathChange?.previous.interface
        data["networkPathChangedAtMs"] = pathChange?.observedAtMs
        data["networkPathStatusAtSubmission"] = uploadAttempt.networkPathStatusAtSubmission
        data["executionInterruptedAtMs"] = uploadAttempt.executionInterruptedAtMs
        if let transaction {
            data.merge(transaction.sentryData) { _, value in value }
        }
        return data
    }

    static func received(
        identity: String,
        batch: WhoopStoredBatch,
        response: WhoopUploadResponse,
        context: WhoopUploadCompletionContext,
        occurredAt: String
    ) -> Self {
        let interruption = response.error as? WhoopUploadExecutionError
        let transportError = response.error as NSError?
        let secureError = transportError.flatMap { Self.isSecureConnectionFailure($0) ? $0 : nil }
        let transaction = context.timing?.transaction ?? context.uploadAttempt?.timing?.transaction
        return Self(
            batchIdentity: identity, stream: batch.stream.rawValue, route: batch.stream.route,
            stage: interruption?.rawValue ?? (response.error == nil ? "response_received" : "transport_error"),
            statusCode: response.status,
            responseOriginValidated: nil, acknowledgmentValidated: false, outboxState: "pending",
            batchSampleCount: batch.sampleCount, attempt: context.attempt,
            taskIdentifier: context.taskIdentifier, transportPath: context.transportPath,
            occurredAt: occurredAt,
            transportConnectionLost: isNetworkConnectionLost(response.error), uploadAttempt: context.uploadAttempt,
            transportErrorDomain: transportError?.domain, transportErrorCode: transportError?.code,
            secureConnectionPhase: secureError == nil ? nil : transaction.map(Self.securePhase) ?? "missing_transaction",
            secureConnectionErrorCategory: secureError.map(Self.secureCategory))
    }

    static func isSecureConnectionFailure(_ error: NSError) -> Bool {
        error.domain == NSURLErrorDomain && error.code == NSURLErrorSecureConnectionFailed
    }

    private static func securePhase(_ transaction: WhoopUploadTransaction) -> String {
        if transaction.responseStartedAtMs != nil { return "response_started" }
        if transaction.requestStartedAtMs != nil { return "request_started" }
        if transaction.secureConnectionEndedAtMs != nil { return "secure_ended" }
        if transaction.secureConnectionStartedAtMs != nil { return "secure_started" }
        if transaction.connectStartedAtMs != nil { return "connect_started" }
        if transaction.domainLookupStartedAtMs != nil { return "lookup_started" }
        if transaction.fetchStartedAtMs != nil { return "fetch_started" }
        return "no_phase"
    }

    private static func secureCategory(_ error: NSError) -> String {
        guard let underlying = error.userInfo[NSUnderlyingErrorKey] as? NSError else { return "absent" }
        #if canImport(CFNetwork)
        guard underlying.domain == (kCFErrorDomainCFNetwork as String) else { return "other" }
        let info = underlying.userInfo
        let domain = info["_kCFStreamErrorDomainKey"] as? Int
        let code = info["_kCFStreamErrorCodeKey"] as? Int
        guard domain == Int(kCFStreamErrorDomainSSL) else { return "cfnetwork" }
        return code == Int(errSSLClosedNoNotify) ? "closed_without_notify" : "other_ssl"
        #else
        return "other"
        #endif
    }

    static func batchNotFound(
        identity: String,
        status: Int?,
        context: WhoopUploadCompletionContext,
        occurredAt: String
    ) -> Self {
        Self(
            batchIdentity: identity, stream: "unknown", route: "unknown", stage: "batch_not_found",
            statusCode: status, responseOriginValidated: nil, acknowledgmentValidated: false,
            outboxState: "absent", batchSampleCount: nil, attempt: context.attempt,
            taskIdentifier: context.taskIdentifier, transportPath: context.transportPath,
            occurredAt: occurredAt)
    }
}

/// Queue-confined counters and recovery state for the pending durable reservations.
struct WhoopUploadMetrics {
    private let now: () -> ContinuousClock.Instant
    var acceptsUploadTiming = true
    private(set) var longestImuUploadTiming: WhoopUploadOutcome?
    private var http5xxResponseCount = 0
    private var http408ResponseCount = 0
    private var http408RecoveredBatchCount = 0
    private var http408BatchIdentities: Set<String> = []
    private var firstConnectionLoss: [WhoopUploadStream: (identity: String, instant: ContinuousClock.Instant)] = [:]
    private var failedUploadAttempts: [String: String] = [:]

    init(now: @escaping () -> ContinuousClock.Instant) {
        self.now = now
    }

    var counters: [String: Int] {
        [
            "http5xxResponseCount": http5xxResponseCount,
            "http408ResponseCount": http408ResponseCount,
            "http408RecoveredBatchCount": http408RecoveredBatchCount,
        ]
    }

    mutating func recordOperationalHTTPRejection(_ outcome: WhoopUploadOutcome?) -> Bool {
        guard let outcome else { return false }
        if outcome.isValidatedHttp5xxRejection {
            http5xxResponseCount += 1
            return true
        }
        if outcome.isValidatedHttp408Rejection {
            http408ResponseCount += 1
            http408BatchIdentities.insert(outcome.batchIdentity)
            return true
        }
        return false
    }

    mutating func recordConnectionLoss(_ outcome: WhoopUploadOutcome?, stream: WhoopUploadStream) {
        guard let outcome, outcome.transportConnectionLost,
              firstConnectionLoss[stream]?.identity != outcome.batchIdentity else { return }
        firstConnectionLoss[stream] = (outcome.batchIdentity, now())
    }

    mutating func recordFailedUploadAttempt(_ outcome: WhoopUploadOutcome) {
        guard outcome.reportsFailedUploadAttempt, let attempt = outcome.uploadAttempt else { return }
        failedUploadAttempts[outcome.batchIdentity] = attempt.id
    }

    mutating func removeFailedUploadAttempt(_ identity: String) -> String? {
        failedUploadAttempts.removeValue(forKey: identity)
    }

    mutating func finishReservation(_ identity: String, stream: WhoopUploadStream, retired: Bool) -> Duration? {
        let hadHTTP408 = http408BatchIdentities.remove(identity) != nil
        if retired, hadHTTP408 { http408RecoveredBatchCount += 1 }
        guard let loss = firstConnectionLoss[stream], loss.identity == identity else { return nil }
        firstConnectionLoss[stream] = nil
        return retired ? loss.instant.duration(to: now()) : nil
    }

    mutating func retainReservations(_ identities: Set<String>) {
        http408BatchIdentities.formIntersection(identities)
        firstConnectionLoss = firstConnectionLoss.filter { identities.contains($0.value.identity) }
        failedUploadAttempts = failedUploadAttempts.filter { identities.contains($0.key) }
    }

    mutating func recordUploadTiming(_ outcome: WhoopUploadOutcome) {
        let longestDelay = longestImuUploadTiming?.timing?.requestStartDelayMs
        if let delay = outcome.timing?.requestStartDelayMs, longestDelay.map({ delay > $0 }) ?? true {
            longestImuUploadTiming = outcome
        }
    }

    mutating func resetReservations() {
        acceptsUploadTiming = false
        longestImuUploadTiming = nil
        http408BatchIdentities.removeAll()
        firstConnectionLoss.removeAll()
        failedUploadAttempts.removeAll()
    }
}

enum WhoopUploadTelemetry {
    static let contextKey = "com.dofek.whoop_upload_context"

    static func adding(_ context: [String: Any], to error: Error, key: String = contextKey) -> NSError {
        let original = error as NSError
        var userInfo = original.userInfo
        if WhoopUploadOutcome.isSecureConnectionFailure(original) {
            userInfo = [:]
        }
        userInfo[key] = context
        return NSError(domain: original.domain, code: original.code, userInfo: userInfo)
    }
}
