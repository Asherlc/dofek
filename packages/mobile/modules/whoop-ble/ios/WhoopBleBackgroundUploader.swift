import Foundation

/// Native owner of the durable outbox. React and the Expo module are clients of this service.
final class WhoopBleBackgroundUploader: NSObject {
    private let store: WhoopBleSampleStore
    var sqliteCacheWritePages: Int? { store.cacheWritePages }
    private let directory: URL
    private let transport: WhoopUploadTransport
    private let reportError: (Error) -> Void
    private let reportUploadOutcome: (WhoopUploadOutcome) -> Void
    private let removeBodyFile: (URL) throws -> Void
    private let writeIntervalBegin: WhoopQueueWriteBegin?
    private let now: () -> Date
    private let queue = DispatchQueue(label: "app.dofek.whoop-ble.upload")
    private var token: String?
    private var headers: [String: String] = [:]
    private var active = Set<String>()
    private var gzipSupport: [WhoopUploadStream: Bool] = [:]
    private var blocked = Set<WhoopUploadStream>()
    private var retryAfter: [WhoopUploadStream: Date] = [:]
    private var lastSubmission: [WhoopUploadStream: Date] = [:]
    private var firstArrival: [WhoopUploadStream: Date] = [:]
    private var reconciling = false
    private var rerun = false
    private var wantsPartial = false
    private var wantsActiveRefresh = false
    private var completionHandler: (() -> Void)?
    private var finishedEventsPending = false
    private var lastError: String?
    private var lastUploadOutcome: WhoopUploadOutcome?
    private var metrics: WhoopUploadMetrics
    private var telemetry: WhoopUploadAuthTelemetry
    private var tokenEpoch = 0
    private var submitted: [String: WhoopUploadSubmission] = [:]
    private var submissionSequence = 0
    private var authRetriedEpoch: [String: Int] = [:]
    private var lastCaptureSchedule: Date?
    private var queueWriteSummary = WhoopQueueWriteSummary()
    private let createdAt = Date()

    init(store: WhoopBleSampleStore, directory: URL, transport: WhoopUploadTransport,
         reportError: @escaping (Error) -> Void,
         reportUploadOutcome: @escaping (WhoopUploadOutcome) -> Void = { _ in },
         removeBodyFile: @escaping (URL) throws -> Void = { try FileManager.default.removeItem(at: $0) },
         now: @escaping () -> Date = Date.init,
         monotonicNow: @escaping () -> ContinuousClock.Instant = { .now },
         writeIntervalBegin: WhoopQueueWriteBegin? = nil,
         reportUploadAuthLog: @escaping WhoopUploadAuthLogHandler = { _ in }) throws {
        self.store = store; self.directory = directory; self.transport = transport; self.reportError = reportError
        self.reportUploadOutcome = reportUploadOutcome
        self.removeBodyFile = removeBodyFile
        self.writeIntervalBegin = writeIntervalBegin
        self.telemetry = WhoopUploadAuthTelemetry(log: reportUploadAuthLog)
        self.now = now
        self.metrics = WhoopUploadMetrics(now: monotonicNow)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var directory = directory
        var resources = URLResourceValues(); resources.isExcludedFromBackup = true
        try directory.setResourceValues(resources)
        #if os(iOS)
        try FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: directory.path)
        #endif
        super.init()
        transport.onCompletion = { [weak self] identity, status, data, context, error in
            self?.queue.async { self?.completed(identity: identity, status: status, data: data, context: context, error: error) }
        }
        transport.onFinishEvents = { [weak self] in
            self?.queue.async {
                guard let self else { return }
                self.finishedEventsPending = true
                self.finishBackgroundEventsIfReady()
            }
        }
        // Reattach the session before React is mounted. No token is needed to acknowledge old tasks.
        queue.async { self.schedule(partial: false) }
    }

    @discardableResult
    func configure(userId: String, serverURL: String, token: String, headers: [String: String],
                   diagnosticId: String? = nil) throws -> Bool {
        let origin = try WhoopUploadRequest.validatedOrigin(serverURL, userId: userId, token: token, headers: headers)
        return try queue.sync {
            let binding = WhoopUploadBinding(userId: userId, serverURL: origin)
            let existingBinding = try store.binding
            let changed = existingBinding != binding
            let previousToken = self.token
            let previousDiagnosticId = telemetry.diagnosticId
            var rotatedIdentities: [String] = []
            if changed {
                lastUploadOutcome = nil; metrics.resetReservations(); gzipSupport.removeAll()
                self.token = nil; self.headers = [:]
                // Capture identities to clear before store.configure purges them.
                rotatedIdentities = try cancelOwnedTasks()
                active.removeAll(); submitted.removeAll(); authRetriedEpoch.removeAll()
                try removeBodies()
            }
            try store.configure(binding)
            if changed && existingBinding != nil {
                telemetry.logRotation(rotatedIdentities, previousDiagnosticId: previousDiagnosticId)
            }
            telemetry.logConfigured(previousToken: previousToken, newToken: token, diagnosticId: diagnosticId)
            metrics.acceptsUploadTiming = true
            tokenEpoch += 1
            self.token = token; self.headers = headers
            blocked.removeAll(); retryAfter.removeAll(); lastError = nil
            schedule(partial: true, refreshActive: true)
            return changed
        }
    }

    @discardableResult
    func append(
        deviceId: String,
        samplesByStream: [WhoopUploadStream: [[String: Any]]],
        sensorRecords: [WhoopBleSensorRecord] = [],
        historicalImuIndices: IndexSet = []
    ) throws -> WhoopBleHistoricalAppendResult? {
        try queue.sync {
            let sampleCount = samplesByStream.values.reduce(0) { $0 + $1.count } + sensorRecords.count
            let history = try measureWhoopQueueWrite(.stageSamples, begin: writeIntervalBegin) {
                try store.append(
                    deviceId: deviceId, samplesByStream: samplesByStream,
                    sensorRecords: sensorRecords, historicalImuIndices: historicalImuIndices,
                    reportWrites: { measurement in
                        self.recordAppendWrites(measurement, sampleCount: sampleCount)
                    }
                )
            }
            for (stream, samples) in samplesByStream where !samples.isEmpty && firstArrival[stream] == nil {
                firstArrival[stream] = now()
            }
            if !sensorRecords.isEmpty && firstArrival[.sensorRecords] == nil {
                firstArrival[.sensorRecords] = now()
            }
            // Capture stays synchronous/durable; only scheduling work is coalesced.
            if lastCaptureSchedule.map({ now().timeIntervalSince($0) >= 5 }) ?? true {
                lastCaptureSchedule = now(); schedule(partial: false)
            }
            return history
        }
    }

    func isManagedHistoryEnabled(for peripheralId: UUID) throws -> Bool {
        try queue.sync { try store.isManagedHistoryEnabled(for: peripheralId) }
    }

    func setManagedHistoryEnabled(_ enabled: Bool, for peripheralId: UUID) throws {
        try queue.sync { try store.setManagedHistoryEnabled(enabled, for: peripheralId) }
    }

    func fullHistoryPreference(for peripheralId: UUID) throws -> WhoopBleFullHistoryPreference? {
        try queue.sync { try store.fullHistoryPreference(for: peripheralId) }
    }

    func setFullHistoryPreference(_ preference: WhoopBleFullHistoryPreference?, for peripheralId: UUID) throws {
        try queue.sync { try store.setFullHistoryPreference(preference, for: peripheralId) }
    }

    func flush() throws {
        try queue.sync {
            // Validate storage synchronously so callers receive storage failures.
            _ = try store.generation
            retryAfter.removeAll()
            schedule(partial: true)
        }
    }

    func disable(cutoff: Date? = nil, onStage: WhoopCleanupStageHandler = { _ in }) throws {
        onStage(WhoopCleanupStage("uploader_queue_wait"))
        try queue.sync { try disableLocked(cutoff: cutoff, onStage: onStage) }
    }

    private func disableLocked(cutoff: Date? = nil, onStage: WhoopCleanupStageHandler) throws {
        lastUploadOutcome = nil
        metrics.resetReservations()
        token = nil; headers = [:]; blocked.removeAll()
        onStage(WhoopCleanupStage("uploader_cancel_tasks"))
        // Capture identities to clear before the store purge removes them.
        let purgedIdentities = try cancelOwnedTasks()
        let previousDiagnosticId = telemetry.diagnosticId
        if let cutoff {
            onStage(WhoopCleanupStage("uploader_advance_erasure_cutoff"))
            // Whole-account erase must cover staged rows even when malformed.
            try store.advanceErasureCutoff(to: cutoff, discardInbox: true)
        }
        active.removeAll(); gzipSupport.removeAll()
        tokenEpoch += 1; submitted.removeAll(); authRetriedEpoch.removeAll()
        retryAfter.removeAll()
        firstArrival.removeAll()
        lastSubmission.removeAll()
        lastCaptureSchedule = nil
        // Invalidate persisted completion identity even if file cleanup fails.
        onStage(WhoopCleanupStage("uploader_store_purge"))
        try store.purge(onStage: onStage)
        telemetry.logPurged(purgedIdentities, previousDiagnosticId: previousDiagnosticId)
        onStage(WhoopCleanupStage("uploader_remove_bodies"))
        try removeBodies()
    }

    func purge(cutoff: Date) throws {
        try queue.sync { try disableLocked(cutoff: cutoff, onStage: { _ in }) }
    }

    func sampleCount(stream: WhoopUploadStream) throws -> Int {
        try queue.sync { try store.queuedCount(stream: stream, limit: Int.max) }
    }

    func diagnostics() throws -> [String: Any] {
        try queue.sync {
            var result: [String: Any] = [
                "bufferInstanceId": try store.generation,
                "bufferCreatedAt": Self.iso(createdAt), "checkpointAt": Self.iso(now()),
                "imu": try store.statistics(stream: .imu), "realtime": try store.statistics(stream: .realtime),
                "sensorRecords": try store.statistics(stream: .sensorRecords),
                "activeUploadCount": active.count, "blockedUploadStreams": blocked.map(\.rawValue)
            ]
            result.merge(metrics.counters) { _, count in count }
            result["reservationWriteSummary"] = queueWriteSummary.reservationAsDictionary
            result["queueWriteSummary"] = queueWriteSummary.dictionary(nativeBuild: Self.nativeBuild)
            result["lastUploadError"] = lastError.map { $0 as Any } ?? NSNull()
            result["lastUploadOutcome"] = lastUploadOutcome?.sentryData ?? NSNull()
            result["longestImuUploadTiming"] = metrics.longestImuUploadTiming?.sentryData
            return result
        }
    }

    func handleBackgroundEvents(completionHandler: @escaping () -> Void) {
        queue.async {
            self.completionHandler = completionHandler
            self.finishBackgroundEventsIfReady()
        }
    }

    private func finishBackgroundEventsIfReady() {
        guard !reconciling, finishedEventsPending, let completion = completionHandler else { return }
        finishedEventsPending = false
        completionHandler = nil
        DispatchQueue.main.async(execute: completion)
    }

    @discardableResult
    private func cancelOwnedTasks() throws -> [String] {
        // Capture identities before purging. URLSession enumeration may finish after a new owner starts work.
        for identity in active { transport.cancel(identity: identity) }
        let pending = try store.pendingBatches()
        for batch in pending where !active.contains(identity(batch)) {
            transport.cancel(identity: identity(batch))
        }
        return pending.map { identity($0) }
    }

    private func schedule(partial: Bool, refreshActive: Bool = false) {
        wantsPartial = wantsPartial || partial
        wantsActiveRefresh = wantsActiveRefresh || refreshActive
        if reconciling { rerun = true; return }
        reconciling = true
        transport.allTasks { [weak self] identities in
            guard let self else { return }
            self.queue.async {
                self.active = identities
                let partial = self.wantsPartial
                let refreshActive = self.wantsActiveRefresh
                self.wantsPartial = false
                self.wantsActiveRefresh = false
                do {
                    let known = Set(try self.store.pendingBatches().map(self.identity))
                    self.metrics.retainReservations(known)
                    self.telemetry.retainReservations(known)
                    for identity in identities where !known.contains(identity) {
                        self.transport.cancel(identity: identity)
                        self.active.remove(identity)
                    }
                    WhoopUploadBody.removeOrphanedBodies(in: self.directory, known: known) { self.record($0) }
                    try self.submitAvailable(partial: partial, refreshActive: refreshActive)
                } catch { self.record(error) }
                self.reconciling = false
                if self.rerun { self.rerun = false; self.schedule(partial: false) }
                self.finishBackgroundEventsIfReady()
            }
        }
    }

    private func submitAvailable(partial: Bool, refreshActive: Bool) throws {
        guard let token, let binding = try store.binding else { return }
        let pending = try store.pendingBatches()
        for stream in WhoopUploadStream.allCases {
            do {
                guard !blocked.contains(stream), retryAfter[stream].map({ $0 <= now() }) ?? true else { continue }
                if let batch = pending.first(where: { $0.stream == stream }),
                   active.contains(identity(batch)), !refreshActive { continue }
                let count = try store.queuedCount(stream: stream, limit: stream.batchLimit)
                let since = lastSubmission[stream] ?? firstArrival[stream] ?? now()
                guard count >= stream.batchLimit || partial || now().timeIntervalSince(since) >= 30 else { continue }
                guard let reservation = try measureWhoopQueueWrite(.reserveBatch, begin: writeIntervalBegin, {
                    try store.reserve(stream: stream, reportWrites: recordReservationWrites)
                }) else { continue }
                let batch = reservation.batch
                let identity = identity(batch)
                guard !active.contains(identity) || refreshActive else { continue }
                let (request, file) = try WhoopUploadRequest.prepare(WhoopUploadRequest.Submission(
                    serverURL: binding.serverURL, route: stream.route, token: token, headers: headers,
                    body: reservation.body, directory: directory, identity: identity,
                    gzipSupported: gzipSupport[stream] == true, writeIntervalBegin: writeIntervalBegin,
                    reportCompressionError: { self.record($0) }))
                submissionSequence += 1
                guard transport.start(request: request, file: file, identity: identity, attempt: submissionSequence) else { continue }
                active.insert(identity); lastSubmission[stream] = now()
                submitted[identity] = (tokenEpoch, submissionSequence, telemetry.diagnosticId)
                telemetry.logRetrySubmitted(identity)
            } catch {
                retryAfter[stream] = now().addingTimeInterval(30)
                record(error)
            }
        }
    }

    private func isSuperseded(_ identity: String, attempt: Int?) -> Bool {
        guard let latest = submitted[identity] else { return false }
        return latest.attempt != attempt
    }

    private func completed(identity: String, status: Int?, data: Data,
                           context: WhoopUploadCompletionContext, error: Error?) {
        guard !isSuperseded(identity, attempt: context.attempt) else { return }
        var nextPartial: Bool?
        var outcome: WhoopUploadOutcome?
        defer {
            submitted.removeValue(forKey: identity)
            transport.cancel(identity: identity)
            if let partial = nextPartial { schedule(partial: partial) }
        }
        active.remove(identity)
        let response = WhoopUploadResponse(
            status: status, data: data, responseURL: context.responseURL, error: error)
        var cleanupError: Error?
        do {
            guard let batch = try store.pendingBatches().first(where: { self.identity($0) == identity }) else {
                guard let generation = try? store.generation,
                      identity.hasPrefix(generation + ".") else { return }
                reportOutcome(WhoopUploadOutcome.batchNotFound(
                    identity: identity, status: status, context: context, occurredAt: Self.iso(now())))
                return
            }
            outcome = WhoopUploadOutcome.received(
                identity: identity, batch: batch, response: response, context: context,
                occurredAt: Self.iso(now()))
            if batch.stream == .imu, metrics.acceptsUploadTiming { outcome?.timing = context.timing }
            metrics.recordConnectionLoss(outcome, stream: batch.stream)
            guard try validateResponse(
                batch: batch, response: response, context: context,
                outcome: &outcome, nextPartial: &nextPartial) else { return }
            gzipSupport[batch.stream] = context.acceptsGzip && context.responseURL?.path == "/api/trpc/" + batch.stream.route
            let retired = try measureWhoopQueueWrite(.acknowledgeBatch, begin: writeIntervalBegin) {
                try store.acknowledge(id: batch.id, generation: batch.generation, reportWrites: { measurement in
                    self.recordAcknowledgeWrites(measurement, sampleCount: batch.sampleCount)
                })
            }
            outcome?.stage = retired ? "outbox_retired" : "outbox_already_absent"
            outcome?.outboxState = retired ? "retired" : "absent"
            authRetriedEpoch[identity] = nil
            outcome?.connectionLossRecoveryDuration = metrics.finishReservation(identity, stream: batch.stream, retired: retired)
            let failedAttemptId = metrics.removeFailedUploadAttempt(identity)
            if retired, outcome?.uploadAttempt != nil { outcome?.recoveredFromUploadAttemptId = failedAttemptId }
            cleanupError = WhoopUploadBody.removeRetiredBodies(in: directory, identity: identity, remove: removeBodyFile)
            if cleanupError != nil { outcome?.stage = "outbox_retired_cleanup_failed" }
            retryAfter[batch.stream] = nil
            nextPartial = false
        } catch {
            let operationalHTTPRejection = metrics.recordOperationalHTTPRejection(outcome)
            reportCompletionFailure(
                identity: identity, error: error, outcome: &outcome,
                reportToSentry: !operationalHTTPRejection && !(error is WhoopUploadExecutionError))
        }
        if let outcome, outcome.stage == "outbox_retired" || outcome.stage == "outbox_already_absent" {
            reportOutcome(outcome)
        }
        if let cleanupError {
            if let outcome { reportOutcome(outcome) }
            record(cleanupError, outcome: outcome)
        }
        if let error = outcome?.acknowledgedTransportError(error) { reportError(error) }
    }

    private func record(_ error: Error, outcome: WhoopUploadOutcome? = nil, reportToSentry: Bool = true) {
        lastError = error.localizedDescription
        guard reportToSentry else { return }
        if let outcome {
            reportError(WhoopUploadTelemetry.adding(outcome.sentryData, to: error))
        } else {
            reportError(error)
        }
    }
    private func recordReservationWrites(_ measurement: WhoopSQLiteWriteMeasurement?) {
        queueWriteSummary.recordReservation(
            measurement: measurement,
            checkpointObservation: checkpointObservation(for: measurement))
    }
    private func recordAppendWrites(_ measurement: WhoopSQLiteWriteMeasurement?, sampleCount: Int) {
        queueWriteSummary.recordAppend(
            measurement: measurement, sampleCount: sampleCount,
            checkpointObservation: checkpointObservation(for: measurement))
    }
    private func recordAcknowledgeWrites(_ measurement: WhoopSQLiteWriteMeasurement?, sampleCount: Int) {
        queueWriteSummary.recordAcknowledge(
            measurement: measurement, sampleCount: sampleCount,
            checkpointObservation: checkpointObservation(for: measurement))
    }
    /// Store write callbacks run under the store lock after commit, which is
    /// the only context where the unlocked checkpoint read is safe.
    private func checkpointObservation(for measurement: WhoopSQLiteWriteMeasurement?) -> WhoopCheckpointObservation? {
        guard let measurement, measurement.walPagesWritten > 0 else { return nil }
        return store.observeWalCheckpoint()
    }
    private func identity(_ batch: WhoopStoredBatch) -> String { batch.generation + "." + batch.id }
    private func removeBodies() throws {
        for file in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) {
            try FileManager.default.removeItem(at: file)
        }
    }
    private static func iso(_ date: Date) -> String { ISO8601DateFormatter().string(from: date) }
    private static var nativeBuild: String? {
        guard let version = Bundle.main.infoDictionary?["CFBundleVersion"] as? String,
              !version.isEmpty else { return nil }
        return version
    }
}

private extension WhoopBleBackgroundUploader {
    func reportOutcome(_ outcome: WhoopUploadOutcome) {
        if outcome.outboxState == "retired" {
            telemetry.logRetired(outcome.batchIdentity, submission: submitted[outcome.batchIdentity],
                attemptId: outcome.uploadAttempt?.id)
        }
        lastUploadOutcome = outcome
        metrics.recordUploadTiming(outcome)
        metrics.recordFailedUploadAttempt(outcome)
        reportUploadOutcome(outcome)
    }

    func logUnauthorized(identity: String, disposition: String, context: WhoopUploadCompletionContext) {
        telemetry.logUnauthorized(identity, submission: submitted[identity], epoch: tokenEpoch,
            disposition: disposition, attemptId: context.uploadAttempt?.id)
    }

    func validateResponse(
        batch: WhoopStoredBatch,
        response: WhoopUploadResponse,
        context: WhoopUploadCompletionContext,
        outcome: inout WhoopUploadOutcome?,
        nextPartial: inout Bool?
    ) throws -> Bool {
        let validatedResponseOrigin = response.originString.flatMap {
            try? WhoopUploadResponse.validatedOrigin($0)
        }
        if let error = response.error,
           !response.acceptsSensorRecordsReceipt(
               for: batch, validatedOrigin: validatedResponseOrigin) { throw error }
        guard validatedResponseOrigin == batch.binding.serverURL else {
            outcome?.stage = "response_origin_rejected"
            outcome?.responseOriginValidated = false
            blocked.insert(batch.stream)
            throw WhoopUploadError(message: "WHOOP upload response changed origin")
        }
        outcome?.responseOriginValidated = true
        guard response.status == 200 else {
            outcome?.stage = "http_status_rejected"
            if context.sentGzip, !context.acceptsGzip, response.status == 400 || response.status == 415 {
                // The server may have rolled back since it last offered gzip.
                gzipSupport[batch.stream] = false
                if let outcome { reportOutcome(outcome) }
                record(WhoopUploadError(message: "WHOOP upload endpoint rejected gzip"), outcome: outcome, reportToSentry: false)
                nextPartial = true
                return false
            }
            if let status = response.status, (400..<500).contains(status), status != 408, status != 429 {
                let identity = self.identity(batch)
                if status == 401 || status == 403, token != nil,
                   submitted[identity]?.epoch != tokenEpoch,
                   authRetriedEpoch[identity] != tokenEpoch {
                    authRetriedEpoch[identity] = tokenEpoch
                    if status == 401 { logUnauthorized(identity: identity, disposition: "retrying", context: context) }
                    if let outcome { reportOutcome(outcome) }
                    record(WhoopUploadError(message: "WHOOP upload used an expired session token"), outcome: outcome)
                    nextPartial = true
                    return false
                }
                if status == 401 { logUnauthorized(identity: identity, disposition: "blocked", context: context) }
                blocked.insert(batch.stream)
            }
            throw WhoopUploadError(message: "WHOOP \(batch.stream.rawValue) upload returned HTTP \(response.status ?? 0)")
        }
        guard response.error != nil || response.hasValidAcknowledgment else {
            outcome?.stage = "acknowledgment_invalid"
            blocked.insert(batch.stream)
            throw WhoopUploadError(message: "WHOOP upload returned an invalid acknowledgment")
        }
        outcome?.stage = "acknowledgment_validated"
        outcome?.acknowledgmentValidated = true
        return true
    }

    func reportCompletionFailure(
        identity: String,
        error: Error,
        outcome: inout WhoopUploadOutcome?,
        reportToSentry: Bool = true
    ) {
        var stateError: Error?
        do {
            let pendingBatch = try store.pendingBatches().first(where: { self.identity($0) == identity })
            outcome?.outboxState = pendingBatch == nil ? "absent" : "pending"
            if let batch = pendingBatch { retryAfter[batch.stream] = now().addingTimeInterval(30) }
        } catch {
            outcome?.outboxState = "unknown"
            stateError = error
        }
        if let outcome { reportOutcome(outcome) }
        if let stateError { record(stateError) }
        record(error, outcome: outcome, reportToSentry: reportToSentry)
    }
}
