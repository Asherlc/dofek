import Foundation

struct WhoopUploadError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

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
    private var wantsIndexing = false
    private var completionHandler: (() -> Void)?
    private var finishedEventsPending = false
    private var lastError: String?
    private var lastUploadOutcome: WhoopUploadOutcome?
    private var metrics: WhoopUploadMetrics
    private var tokenEpoch = 0
    private var submitted: [String: (epoch: Int, attempt: Int)] = [:]
    private var submissionSequence = 0
    private var authRetriedEpoch: [String: Int] = [:]
    private var lastCaptureSchedule: Date?
    private var reservationWriteSummary = WhoopReservationWriteSummary()
    private let skipStartupInboxIndexing: Bool
    private let createdAt = Date()

    init(store: WhoopBleSampleStore, directory: URL, transport: WhoopUploadTransport,
         reportError: @escaping (Error) -> Void,
         reportUploadOutcome: @escaping (WhoopUploadOutcome) -> Void = { _ in },
         removeBodyFile: @escaping (URL) throws -> Void = { try FileManager.default.removeItem(at: $0) },
         now: @escaping () -> Date = Date.init,
         monotonicNow: @escaping () -> ContinuousClock.Instant = { .now },
         skipStartupInboxIndexing: Bool = false,
         writeIntervalBegin: WhoopQueueWriteBegin? = nil) throws {
        self.skipStartupInboxIndexing = skipStartupInboxIndexing
        self.store = store; self.directory = directory; self.transport = transport; self.reportError = reportError
        self.reportUploadOutcome = reportUploadOutcome
        self.removeBodyFile = removeBodyFile
        self.writeIntervalBegin = writeIntervalBegin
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
        queue.async { self.schedule(partial: false, index: !self.skipStartupInboxIndexing) }
    }

    func configure(userId: String, serverURL: String, token: String, headers: [String: String]) throws {
        let origin = try WhoopUploadResponse.validatedOrigin(serverURL)
        guard !userId.isEmpty, !token.isEmpty, !token.contains("\r"), !token.contains("\n") else {
            throw WhoopUploadError(message: "WHOOP upload requires a user ID and session token")
        }
        let forbidden = Set([
            "authorization", "host", "cookie", "content-length", "content-type", "content-encoding", "connection", "transfer-encoding",
        ])
        guard headers.allSatisfy({
            !forbidden.contains($0.key.lowercased()) && !$0.key.contains("\r") && !$0.key.contains("\n") &&
                !$0.value.contains("\r") && !$0.value.contains("\n")
        }) else {
            throw WhoopUploadError(message: "WHOOP upload headers contain a reserved or invalid header")
        }
        try queue.sync {
            let binding = WhoopUploadBinding(userId: userId, serverURL: origin)
            let bindingChanged = try store.binding != binding
            if bindingChanged {
                lastUploadOutcome = nil
                metrics.resetReservations()
                gzipSupport.removeAll()
                self.token = nil; self.headers = [:]
                try cancelOwnedTasks()
                active.removeAll(); submitted.removeAll(); authRetriedEpoch.removeAll()
                try removeBodies()
            }
            try store.configure(binding)
            if bindingChanged { lastUploadOutcome = nil }
            metrics.acceptsUploadTiming = true
            tokenEpoch += 1
            self.token = token; self.headers = headers
            blocked.removeAll(); retryAfter.removeAll(); lastError = nil
            schedule(partial: true, refreshActive: true, index: true)
        }
    }

    func append(
        deviceId: String, samplesByStream: [WhoopUploadStream: [[String: Any]]], sensorRecords: [WhoopBleSensorRecord] = []
    ) throws {
        try queue.sync {
            try measureWhoopQueueWrite(.stageSamples, begin: writeIntervalBegin) {
                try store.append(deviceId: deviceId, samplesByStream: samplesByStream, sensorRecords: sensorRecords)
            }
            for (stream, samples) in samplesByStream where !samples.isEmpty && firstArrival[stream] == nil {
                firstArrival[stream] = now()
            }
            if !sensorRecords.isEmpty && firstArrival[.sensorRecords] == nil {
                firstArrival[.sensorRecords] = now()
            }
            // Capture stays synchronous/durable; only scheduling work is coalesced.
            if lastCaptureSchedule.map({ now().timeIntervalSince($0) >= 5 }) ?? true {
                lastCaptureSchedule = now()
                schedule(partial: false, index: true)
            }
        }
    }

    func isManagedHistoryEnabled(for peripheralId: UUID) throws -> Bool {
        try queue.sync { try store.isManagedHistoryEnabled(for: peripheralId) }
    }

    func setManagedHistoryEnabled(_ enabled: Bool, for peripheralId: UUID) throws {
        try queue.sync { try store.setManagedHistoryEnabled(enabled, for: peripheralId) }
    }

    func flush() throws {
        try queue.sync {
            // Validate storage synchronously so callers receive storage failures.
            _ = try store.generation
            retryAfter.removeAll()
            schedule(partial: true, index: true)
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
        try cancelOwnedTasks()
        if let cutoff {
            onStage(WhoopCleanupStage("uploader_advance_erasure_cutoff"))
            // Whole-account erase must cover staged rows even when malformed.
            try store.advanceErasureCutoff(to: cutoff, discardInbox: true)
        }
        active.removeAll()
        gzipSupport.removeAll()
        tokenEpoch += 1; submitted.removeAll()
        authRetriedEpoch.removeAll()
        retryAfter.removeAll()
        firstArrival.removeAll()
        lastSubmission.removeAll()
        lastCaptureSchedule = nil
        wantsIndexing = false
        // Invalidate persisted completion identity even if file cleanup fails.
        onStage(WhoopCleanupStage("uploader_store_purge"))
        try store.purge(onStage: onStage)
        onStage(WhoopCleanupStage("uploader_remove_bodies"))
        try removeBodies()
    }

    func purge(cutoff: Date) throws {
        try queue.sync {
            try disableLocked(cutoff: cutoff, onStage: { _ in })
        }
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
            result["reservationWriteSummary"] = reservationWriteSummary.asDictionary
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

    private func cancelOwnedTasks() throws {
        // Capture identities before purging. URLSession enumeration may finish after a new owner starts work.
        for identity in active { transport.cancel(identity: identity) }
        for batch in try store.pendingBatches() where !active.contains(identity(batch)) {
            transport.cancel(identity: identity(batch))
        }
    }

    private func schedule(partial: Bool, refreshActive: Bool = false, index: Bool = false) {
        wantsPartial = wantsPartial || partial
        wantsActiveRefresh = wantsActiveRefresh || refreshActive
        wantsIndexing = wantsIndexing || index
        if reconciling { rerun = true; return }
        reconciling = true
        transport.allTasks { [weak self] identities in
            guard let self else { return }
            self.queue.async {
                self.active = identities
                let partial = self.wantsPartial
                let refreshActive = self.wantsActiveRefresh
                let index = self.wantsIndexing
                self.wantsPartial = false
                self.wantsActiveRefresh = false
                self.wantsIndexing = false
                do {
                    // Indexing is requested by startup/configure/flush and the
                    // coalesced capture trigger, never by an ACK-only callback.
                    if index {
                        do {
                            _ = try measureWhoopQueueWrite(.drainInbox, begin: self.writeIntervalBegin) {
                                try self.store.drainInbox()
                            }
                        } catch { self.record(error) }
                    }
                    let known = Set(try self.store.pendingBatches().map(self.identity))
                    self.metrics.retainReservations(known)
                    for identity in identities where !known.contains(identity) {
                        self.transport.cancel(identity: identity)
                        self.active.remove(identity)
                    }
                    do {
                        for file in try FileManager.default.contentsOfDirectory(at: self.directory, includingPropertiesForKeys: nil)
                        where !known.contains(file.deletingPathExtension().lastPathComponent) {
                        do { try FileManager.default.removeItem(at: file) } catch { self.record(error) }
                        }
                    } catch { self.record(error) }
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
                let count = try store.queuedCount(stream: stream, limit: stream.batchLimit, includeInbox: false)
                let since = lastSubmission[stream] ?? firstArrival[stream] ?? now()
                guard count >= stream.batchLimit || partial || now().timeIntervalSince(since) >= 30 else { continue }
                guard let batch = try measureWhoopQueueWrite(.reserveBatch, begin: writeIntervalBegin, {
                    try store.reserve(stream: stream, includeInbox: false, reportWrites: recordReservationWrites)
                }) else { continue }
                let identity = identity(batch)
                guard !active.contains(identity) || refreshActive else { continue }
                let route = stream.route
                guard let url = URL(string: binding.serverURL + "/api/trpc/" + route) else {
                    throw WhoopUploadError(message: "Invalid WHOOP upload URL")
                }
                var request = URLRequest(url: url)
                request.httpMethod = "POST"
                for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
                let (file, isGzip) = try WhoopUploadBody.write(
                    batch.body, to: directory.appendingPathComponent(identity), gzipSupported: gzipSupport[stream] == true,
                    writeIntervalBegin: writeIntervalBegin, reportCompressionError: { record($0) }
                )
                if isGzip { request.setValue("gzip", forHTTPHeaderField: "Content-Encoding") }
                submissionSequence += 1
                guard transport.start(request: request, file: file, identity: identity, attempt: submissionSequence) else { continue }
                active.insert(identity); lastSubmission[stream] = now()
                submitted[identity] = (tokenEpoch, submissionSequence)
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
                try store.acknowledge(id: batch.id, generation: batch.generation)
            }
            outcome?.stage = retired ? "outbox_retired" : "outbox_already_absent"
            outcome?.outboxState = retired ? "retired" : "absent"
            authRetriedEpoch[identity] = nil
            outcome?.connectionLossRecoveryDuration = metrics.finishReservation(identity, stream: batch.stream, retired: retired)
            let bodyFiles = ["json", "gz"].map { directory.appendingPathComponent(identity + "." + $0) }
            for file in bodyFiles where FileManager.default.fileExists(atPath: file.path) {
                do { try removeBodyFile(file) } catch {
                    outcome?.stage = "outbox_retired_cleanup_failed"
                    cleanupError = error
                }
            }
            retryAfter[batch.stream] = nil
            nextPartial = false
        } catch {
            let operationalHTTPRejection = metrics.recordOperationalHTTPRejection(outcome)
            reportCompletionFailure(
                identity: identity, error: error, outcome: &outcome,
                reportToSentry: !operationalHTTPRejection)
        }
        if let outcome, outcome.stage == "outbox_retired" || outcome.stage == "outbox_already_absent" {
            reportOutcome(outcome)
        }
        if let cleanupError {
            if let outcome { reportOutcome(outcome) }
            record(cleanupError, outcome: outcome)
        }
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
        reservationWriteSummary.record(measurement)
    }
    private func identity(_ batch: WhoopStoredBatch) -> String { batch.generation + "." + batch.id }
    private func removeBodies() throws {
        for file in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) {
            try FileManager.default.removeItem(at: file)
        }
    }
    private static func iso(_ date: Date) -> String { ISO8601DateFormatter().string(from: date) }
}

private extension WhoopBleBackgroundUploader {
    func reportOutcome(_ outcome: WhoopUploadOutcome) {
        lastUploadOutcome = outcome
        metrics.recordUploadTiming(outcome)
        reportUploadOutcome(outcome)
    }

    func validateResponse(
        batch: WhoopStoredBatch,
        response: WhoopUploadResponse,
        context: WhoopUploadCompletionContext,
        outcome: inout WhoopUploadOutcome?,
        nextPartial: inout Bool?
    ) throws -> Bool {
        if let error = response.error { throw error }
        let validatedResponseOrigin: String?
        if let responseOrigin = response.originString {
            validatedResponseOrigin = try? WhoopUploadResponse.validatedOrigin(responseOrigin)
        } else {
            validatedResponseOrigin = nil
        }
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
                    if let outcome { reportOutcome(outcome) }
                    record(WhoopUploadError(message: "WHOOP upload used an expired session token"), outcome: outcome)
                    nextPartial = true
                    return false
                }
                blocked.insert(batch.stream)
            }
            throw WhoopUploadError(message: "WHOOP \(batch.stream.rawValue) upload returned HTTP \(response.status ?? 0)")
        }
        guard response.hasValidAcknowledgment else {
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
