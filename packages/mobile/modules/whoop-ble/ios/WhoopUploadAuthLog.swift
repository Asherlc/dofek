import Foundation

/// Privacy-safe WHOOP upload-auth evidence emitted by the background uploader.
/// Correlation uses the opaque durable batch identity, the upload attempt ID,
/// and a random per-credential diagnostic ID — never credentials, URLs, or
/// sample payloads.
struct WhoopUploadAuthLog {
    let event: String
    var diagnosticId: String?
    var batchIdentity: String?
    var uploadAttemptId: String?
    /// Epoch of the credential that submitted the batch relative to the current
    /// one: `current`, `superseded`, or `unknown`.
    var credentialDisposition: String?
    /// Whether the stream is blocked or the batch is retrying: `blocked` or `retrying`.
    var streamDisposition: String?
    /// Configuration relative to the previous one: `first`, `same`, or `changed`.
    var configurationDisposition: String?

    /// Returns the value only when it is a well-formed UUID; anything else is dropped.
    static func validatedDiagnosticId(_ value: String?) -> String? {
        guard let value, UUID(uuidString: value) != nil else { return nil }
        return value
    }
}

typealias WhoopUploadAuthLogHandler = (WhoopUploadAuthLog) -> Void

/// One transport submission as recorded by the uploader. The diagnostic ID is
/// the submitting credential's, captured at submission time.
typealias WhoopUploadSubmission = (epoch: Int, attempt: Int, diagnosticId: String?)

/// Queue-confined WHOOP upload-auth telemetry state for the background uploader.
/// Tracks only reservations that need auth evidence: those that received a
/// validated 401 in this process or were pending at the first reconciliation.
/// Event construction and emission live here; callers pass the original
/// submission so `unauthorized` and `retired` carry the submitting
/// credential's diagnostic ID (absent when the submission is unknown), never
/// the credential configured at completion time.
struct WhoopUploadAuthTelemetry {
    private let log: WhoopUploadAuthLogHandler
    private(set) var diagnosticId: String?
    private var hasConfigured = false
    private var tracked: Set<String> = []
    private var seenFirstReconciliation = false

    init(log: @escaping WhoopUploadAuthLogHandler) {
        self.log = log
    }

    /// Records a configuration and emits `configured`. The disposition is by
    /// token value: `first`, `same`, or `changed`.
    mutating func logConfigured(previousToken: String?, newToken: String, diagnosticId: String?) {
        let disposition: String
        if !hasConfigured {
            disposition = "first"
        } else if previousToken != newToken {
            disposition = "changed"
        } else {
            disposition = "same"
        }
        self.diagnosticId = WhoopUploadAuthLog.validatedDiagnosticId(diagnosticId)
        hasConfigured = true
        log(WhoopUploadAuthLog(event: "configured", diagnosticId: self.diagnosticId,
            configurationDisposition: disposition))
    }

    /// Emits `account_rotated` for each identity cleared by a binding change,
    /// attributed to the previous credential, then drops tracked work.
    mutating func logRotation(_ identities: [String], previousDiagnosticId: String?) {
        for identity in identities {
            log(WhoopUploadAuthLog(event: "account_rotated", diagnosticId: previousDiagnosticId,
                batchIdentity: identity))
        }
        tracked.removeAll()
    }

    /// Emits `retry_submitted` when a tracked reservation is accepted by the
    /// transport for another attempt.
    mutating func logRetrySubmitted(_ identity: String) {
        guard tracked.contains(identity) else { return }
        log(WhoopUploadAuthLog(event: "retry_submitted", diagnosticId: diagnosticId,
            batchIdentity: identity, credentialDisposition: "current"))
    }

    /// Tracks a validated 401 and emits `unauthorized` with the submitting
    /// credential's diagnostic ID and disposition: `current` when the
    /// submission epoch is the current epoch, `superseded` for an older one,
    /// `unknown` (and no diagnostic ID) when there is no submission record.
    mutating func logUnauthorized(
        _ identity: String, submission: WhoopUploadSubmission?, epoch: Int,
        disposition: String, attemptId: String?
    ) {
        tracked.insert(identity)
        let credentialDisposition = submission.map { $0.epoch == epoch ? "current" : "superseded" } ?? "unknown"
        log(WhoopUploadAuthLog(event: "unauthorized", diagnosticId: submission?.diagnosticId,
            batchIdentity: identity, uploadAttemptId: attemptId,
            credentialDisposition: credentialDisposition, streamDisposition: disposition))
    }

    /// Emits `retired` once for a tracked retirement, attributed to the
    /// submitting credential. The event is emitted even when the submitting
    /// diagnostic ID is absent (unknown submission or unconfigured ID). A
    /// restored transfer may acknowledge before the first reconciliation
    /// snapshot returns — no new submission is possible until then — so an
    /// actual acknowledgment also emits before `seenFirstReconciliation`.
    mutating func logRetired(_ identity: String, submission: WhoopUploadSubmission?, attemptId: String?) {
        guard tracked.remove(identity) != nil || !seenFirstReconciliation else { return }
        log(WhoopUploadAuthLog(event: "retired", diagnosticId: submission?.diagnosticId,
            batchIdentity: identity, uploadAttemptId: attemptId))
    }

    /// Emits `purged` for each identity cleared by a successful store purge,
    /// attributed to the previous credential, then clears diagnostic and
    /// tracking state.
    mutating func logPurged(_ identities: [String], previousDiagnosticId: String?) {
        for identity in identities {
            log(WhoopUploadAuthLog(event: "purged", diagnosticId: previousDiagnosticId,
                batchIdentity: identity))
        }
        diagnosticId = nil
        hasConfigured = false
        tracked.removeAll()
    }

    /// Unions tracked work from the first reconciliation snapshot, then trims
    /// to the reservations still pending.
    mutating func retainReservations(_ known: Set<String>) {
        if !seenFirstReconciliation {
            seenFirstReconciliation = true
            tracked.formUnion(known)
        }
        tracked.formIntersection(known)
    }
}
