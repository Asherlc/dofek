import Foundation
import Network
import os
import UIKit

/// Sends new reservations in the app process and reconciles background tasks submitted before upgrade.
final class WhoopURLSessionTransport: NSObject, WhoopUploadTransport, URLSessionDataDelegate {
    typealias BeginExecution = @MainActor (@escaping @MainActor @Sendable () -> Void) -> (@MainActor () -> Void)?

    var onCompletion: WhoopUploadCompletion?
    var onFinishEvents: (() -> Void)?

    private static let attemptHeader = "X-Dofek-Upload-Attempt-Id"

    private struct TaskKey: Hashable {
        let legacy: Bool
        let id: Int
    }

    private struct Interruption {
        let reason: WhoopUploadExecutionError
        let occurredAtMs: Int64
    }

    private final class Execution {
        private let interrupted = OSAllocatedUnfairLock<Interruption?>(initialState: nil)
        @MainActor private var end: (@MainActor () -> Void)?
        @MainActor private var finished = false

        var interruption: Interruption? { interrupted.withLock { $0 } }

        @MainActor
        func start(_ task: URLSessionTask, begin: BeginExecution) {
            guard task.state == .suspended else { return }
            let end = begin { [weak self, weak task] in
                guard let self, !self.finished else { return }
                self.interrupt(task, reason: .expired)
                self.finish()
            }
            guard !finished else {
                end?()
                return
            }
            guard let end else {
                interrupt(task, reason: .denied)
                return
            }
            self.end = end
            task.resume()
        }

        private func interrupt(_ task: URLSessionTask?, reason: WhoopUploadExecutionError) {
            guard let task, task.state == .running || task.state == .suspended else { return }
            let occurredAtMs = WhoopURLSessionTransport.milliseconds(Date())
            interrupted.withLock { $0 = Interruption(reason: reason, occurredAtMs: occurredAtMs) }
            task.cancel()
        }

        @MainActor
        func finish() {
            finished = true
            end?()
            end = nil
        }
    }

    private struct Submission {
        let request: URLRequest
        let file: URL
        let attempt: Int
    }

    private struct Delivery {
        let task: URLSessionTask
        let key: TaskKey
        let request: URLRequest?
        var attempt: Int?
        var execution: Execution?
        var cancelling = false
        var completed = false
        var replacement: Submission?
        var networkPathChanges: [WhoopUploadNetworkPathChange] = []
        var networkPathStatusAtSubmission: String?
    }

    private let queue = DispatchQueue(label: "app.dofek.whoop-ble.transport")
    private let networkMonitor = NWPathMonitor()
    private var networkPath: WhoopUploadNetworkPath?
    private let makeSession: (URLSessionConfiguration, URLSessionDelegate, OperationQueue) -> URLSession
    private let beginExecution: BeginExecution
    private var deliveries: [String: Delivery] = [:]
    private var retired: [TaskKey: String] = [:]
    // A legacy snapshot can still contain a task after its terminal callback.
    private var completedLegacyTasks = Set<Int>()
    private var responses: [TaskKey: Data] = [:]
    private var oversized = Set<TaskKey>()
    private var timingByTask: [TaskKey: WhoopUploadTiming] = [:]
    private var hasEnumeratedTasks = false
    private var liveSession: URLSession?
    private lazy var legacySession: URLSession = {
        let configuration = URLSessionConfiguration.background(withIdentifier: WhoopBleUploadRuntime.sessionIdentifier)
        configuration.sessionSendsLaunchEvents = true
        configuration.isDiscretionary = false
        return makeUploadSession(configuration)
    }()

    private func makeUploadSession(_ configuration: URLSessionConfiguration) -> URLSession {
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        let delegates = OperationQueue()
        delegates.maxConcurrentOperationCount = 1
        delegates.underlyingQueue = queue
        return makeSession(configuration, self, delegates)
    }

    init(
        beginExecution: @escaping BeginExecution = { expiration in
            let application = UIApplication.shared
            let id = application.beginBackgroundTask(withName: "WHOOP upload", expirationHandler: expiration)
            guard id != .invalid else { return nil }
            return { application.endBackgroundTask(id) }
        },
        makeSession: @escaping (URLSessionConfiguration, URLSessionDelegate, OperationQueue) -> URLSession = {
            URLSession(configuration: $0, delegate: $1, delegateQueue: $2)
        }
    ) {
        self.beginExecution = beginExecution
        self.makeSession = makeSession
        super.init()
        networkMonitor.pathUpdateHandler = { [weak self] path in self?.recordPath(path) }
        networkMonitor.start(queue: queue)
    }

    deinit { networkMonitor.cancel() }

    private func recordPath(_ path: NWPath) {
        let status: String
        switch path.status {
        case .satisfied: status = "satisfied"
        case .unsatisfied: status = "unsatisfied"
        case .requiresConnection: status = "requires_connection"
        @unknown default: status = "unknown"
        }
        let interface: String
        if path.usesInterfaceType(.wifi) {
            interface = "wifi"
        } else if path.usesInterfaceType(.cellular) {
            interface = "cellular"
        } else if path.usesInterfaceType(.wiredEthernet) {
            interface = "wired"
        } else {
            interface = "other"
        }
        let current = WhoopUploadNetworkPath(status: status, interface: interface)
        guard current != networkPath else { return }
        let previous = networkPath
        networkPath = current
        guard let previous else { return }
        let change = WhoopUploadNetworkPathChange(previous: previous, current: current, observedAtMs: Self.milliseconds(Date()))
        for (identity, delivery) in deliveries where !delivery.key.legacy && !delivery.completed && !delivery.cancelling {
            deliveries[identity]?.networkPathChanges.append(change)
        }
    }

    private func key(_ session: URLSession, _ task: URLSessionTask) -> TaskKey {
        TaskKey(legacy: session !== liveSession, id: task.taskIdentifier)
    }

    func allTasks(_ completion: @escaping (Set<String>) -> Void) {
        queue.async {
            self.legacySession.getAllTasks { tasks in
                self.queue.async {
                    for task in tasks where task.state != .completed {
                        let key = TaskKey(legacy: true, id: task.taskIdentifier)
                        guard self.retired[key] == nil, !self.completedLegacyTasks.contains(key.id),
                              let identity = task.taskDescription else { continue }
                        if let delivery = self.deliveries[identity] {
                            if delivery.key != key { self.retire(task, key: key, identity: identity) }
                        } else {
                            self.deliveries[identity] = Delivery(
                                task: task, key: key, request: task.originalRequest, cancelling: task.state == .canceling
                            )
                        }
                    }
                    self.hasEnumeratedTasks = true
                    let active = self.deliveries.compactMap { identity, delivery in
                        delivery.cancelling && delivery.replacement == nil ? nil : identity
                    }
                    completion(Set(active))
                }
            }
        }
    }

    @discardableResult
    func start(request: URLRequest, file: URL, identity: String, attempt: Int) -> Bool {
        // Reserve the transport identity before requesting an execution window on main.
        queue.sync {
            guard self.hasEnumeratedTasks else { return false }
            let submission = Submission(request: request, file: file, attempt: attempt)
            guard var delivery = self.deliveries[identity] else {
                guard !self.retired.values.contains(identity) else { return false }
                self.submit(submission, identity: identity)
                return true
            }
            guard !delivery.completed || delivery.cancelling else { return false }
            if !delivery.key.legacy, !delivery.cancelling, self.matchesActiveRequest(delivery.request, request) {
                delivery.attempt = attempt
                self.deliveries[identity] = delivery
            } else {
                // Wait for the superseded task's terminal callback before creating its replacement.
                self.cancel(delivery, identity: identity, replacement: submission)
            }
            return true
        }
    }

    private func matchesActiveRequest(_ active: URLRequest?, _ requested: URLRequest) -> Bool {
        // The same reservation can be projected as JSON or gzip after relaunch.
        var active = active
        var requested = requested
        active?.setValue(nil, forHTTPHeaderField: "Content-Encoding")
        requested.setValue(nil, forHTTPHeaderField: "Content-Encoding")
        return active == requested
    }

    private func submit(_ submission: Submission, identity: String) {
        let session = liveSession ?? makeUploadSession(.ephemeral)
        liveSession = session
        var request = submission.request
        request.setValue(UUID().uuidString.lowercased(), forHTTPHeaderField: Self.attemptHeader)
        let task = session.uploadTask(with: request, fromFile: submission.file)
        task.taskDescription = identity
        let execution = Execution()
        deliveries[identity] = Delivery(
            task: task, key: key(session, task), request: submission.request, attempt: submission.attempt,
            execution: execution, networkPathStatusAtSubmission: networkPath?.status
        )
        let begin = beginExecution
        Task { @MainActor in execution.start(task, begin: begin) }
    }

    /// The owner calls this after durable acknowledgment or account retirement.
    func cancel(identity: String) {
        queue.async {
            if let delivery = self.deliveries[identity] {
                self.cancel(delivery, identity: identity)
            } else {
                // A cold cancellation may precede the first restoration snapshot.
                self.legacySession.getAllTasks { tasks in
                    self.cancelRestoredTasks(tasks, identity: identity)
                }
            }
        }
    }

    private func cancel(_ delivery: Delivery, identity: String, replacement: Submission? = nil) {
        var cancelled = delivery
        cancelled.cancelling = true
        cancelled.replacement = replacement
        deliveries[identity] = cancelled
        if !delivery.cancelling {
            responses[delivery.key] = nil
            oversized.remove(delivery.key)
            timingByTask[delivery.key] = nil
            if !delivery.completed { delivery.task.cancel() }
            finishExecution(delivery)
        }
        finishCancellation(identity)
    }

    private func finishCancellation(_ identity: String) {
        // The adopted task and any canceled legacy duplicates must all finish before a replacement starts.
        guard let delivery = deliveries[identity], delivery.cancelling, delivery.completed,
              !retired.values.contains(identity) else { return }
        deliveries[identity] = nil
        if let replacement = delivery.replacement { submit(replacement, identity: identity) }
    }

    private func finishExecution(_ delivery: Delivery) {
        guard let execution = delivery.execution else { return }
        Task { @MainActor in execution.finish() }
    }

    func cancelRestoredTasks(_ tasks: [URLSessionTask], identity: String) {
        queue.async {
            for task in tasks where task.taskDescription == identity {
                guard task.state != .completed, task.state != .canceling else { continue }
                let key = TaskKey(legacy: true, id: task.taskIdentifier)
                if let current = self.deliveries[identity], current.key == key {
                    // A delayed enumeration cannot cancel a newer, locally submitted request.
                    guard !current.completed, current.attempt == nil, current.replacement == nil else { continue }
                    self.cancel(current, identity: identity)
                } else {
                    self.retire(task, key: key, identity: identity)
                }
            }
        }
    }

    private func retire(_ task: URLSessionTask, key: TaskKey, identity: String) {
        guard retired[key] == nil, !completedLegacyTasks.contains(key.id) else { return }
        retired[key] = identity
        responses[key] = nil
        oversized.remove(key)
        timingByTask[key] = nil
        task.cancel()
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let key = key(session, dataTask)
        guard retired[key] == nil, !oversized.contains(key), let identity = dataTask.taskDescription else { return }
        if let delivery = deliveries[identity], delivery.cancelling || delivery.key != key { return }
        guard (responses[key]?.count ?? 0) + data.count <= 65_536 else {
            responses[key] = nil
            oversized.insert(key)
            dataTask.cancel()
            return
        }
        responses[key, default: Data()].append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        let key = key(session, task)
        guard retired[key] == nil, let identity = task.taskDescription else { return }
        if let delivery = deliveries[identity] {
            guard delivery.key == key, !delivery.cancelling, !delivery.completed else { return }
        } else if hasEnumeratedTasks {
            return
        }
        // Restored tasks can report metrics before enumeration. Timing must not claim ownership of the reservation.
        let transaction = metrics.transactionMetrics.last.map {
            WhoopUploadTransaction(
                count: metrics.transactionMetrics.count,
                fetchStartedAtMs: $0.fetchStartDate.map(Self.milliseconds),
                requestStartedAtMs: $0.requestStartDate.map(Self.milliseconds),
                requestEndedAtMs: $0.requestEndDate.map(Self.milliseconds),
                responseStartedAtMs: $0.responseStartDate.map(Self.milliseconds),
                responseEndedAtMs: $0.responseEndDate.map(Self.milliseconds),
                requestBodyBytesSent: $0.countOfRequestBodyBytesSent,
                responseBodyBytesReceived: $0.countOfResponseBodyBytesReceived,
                networkProtocol: $0.networkProtocolName,
                reusedConnection: $0.isReusedConnection,
                cellular: $0.isCellular,
                domainLookupStartedAtMs: $0.domainLookupStartDate.map(Self.milliseconds),
                domainLookupEndedAtMs: $0.domainLookupEndDate.map(Self.milliseconds),
                connectStartedAtMs: $0.connectStartDate.map(Self.milliseconds),
                connectEndedAtMs: $0.connectEndDate.map(Self.milliseconds),
                secureConnectionStartedAtMs: $0.secureConnectionStartDate.map(Self.milliseconds),
                secureConnectionEndedAtMs: $0.secureConnectionEndDate.map(Self.milliseconds),
                requestHeaderBytesSent: $0.countOfRequestHeaderBytesSent,
                responseHeaderBytesReceived: $0.countOfResponseHeaderBytesReceived
            )
        }
        let taskCreatedAtMs = Self.milliseconds(metrics.taskInterval.start)
        let pathChange = WhoopUploadNetworkPathChange.latest(
            in: deliveries[identity]?.networkPathChanges ?? [],
            startedAtMs: taskCreatedAtMs, endedAtMs: Self.milliseconds(metrics.taskInterval.end)
        )
        timingByTask[key] = WhoopUploadTiming(
            taskCreatedAtMs: taskCreatedAtMs,
            fetchStartedAtMs: metrics.transactionMetrics.compactMap(\.fetchStartDate).min().map(Self.milliseconds),
            requestStartedAtMs: metrics.transactionMetrics.compactMap(\.requestStartDate).min().map(Self.milliseconds),
            transaction: transaction,
            networkPathChange: pathChange
        )
    }

    private static func milliseconds(_ date: Date) -> Int64 {
        Int64((date.timeIntervalSince1970 * 1_000).rounded())
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let key = key(session, task)
        if key.legacy, !completedLegacyTasks.insert(key.id).inserted { return }
        let data = responses.removeValue(forKey: key) ?? Data()
        let wasOversized = oversized.remove(key) != nil
        let timing = timingByTask.removeValue(forKey: key)
        if let retiredIdentity = retired.removeValue(forKey: key) {
            finishCancellation(retiredIdentity)
            return
        }
        guard let identity = task.taskDescription else { return }
        var delivery = deliveries[identity] ?? Delivery(task: task, key: key, request: task.originalRequest)
        guard delivery.key == key, !delivery.completed else { return }
        // Keep the reservation fenced until its owner applies this result.
        delivery.completed = true
        deliveries[identity] = delivery
        if delivery.cancelling {
            finishCancellation(identity)
            return
        }
        // OS-delivered completions are valid before the task is restored or React configures uploads.
        let response = task.response as? HTTPURLResponse
        let acceptedEncodings = response?.value(forHTTPHeaderField: "Accept-Encoding")?
            .lowercased().split(separator: ",") ?? []
        let acceptsGzip = acceptedEncodings.contains { encoding in
            let parts = encoding.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false)
            guard parts.first?.trimmingCharacters(in: .whitespaces) == "gzip" else { return false }
            guard let parameter = parts.dropFirst().first else { return true }
            let quality = parameter.trimmingCharacters(in: .whitespaces)
            guard quality.hasPrefix("q="), let weight = Double(quality.dropFirst(2)) else { return false }
            return weight > 0 && weight <= 1
        }
        let executionInterruption = delivery.execution?.interruption
        let uploadAttemptId = key.legacy ? nil : task.originalRequest?.value(forHTTPHeaderField: Self.attemptHeader)
        let uploadAttempt = uploadAttemptId.map {
            WhoopUploadAttempt(
                id: $0, timing: timing, executionInterruptedAtMs: executionInterruption?.occurredAtMs,
                networkPathStatusAtSubmission: delivery.networkPathStatusAtSubmission
            )
        }
        let context = WhoopUploadCompletionContext(
            attempt: delivery.attempt, responseURL: response?.url, taskIdentifier: key.id,
            transportPath: key.legacy ? "background" : "live",
            acceptsGzip: acceptsGzip,
            sentGzip: task.originalRequest?.value(forHTTPHeaderField: "Content-Encoding") == "gzip",
            timing: timing, uploadAttempt: uploadAttempt,
            cloudflareMarker: WhoopUploadConflictEvidence.extract(from: response)
        )
        let interruption: Error? = (error as? URLError)?.code == .cancelled ? executionInterruption?.reason : nil
        onCompletion?(identity, response?.statusCode, data, context,
                      wasOversized ? WhoopUploadError(message: "WHOOP upload response exceeds 64 KiB") : interruption ?? error)
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        // Initial enumeration can omit a completed restored task whose delegate callback is still queued.
        let ownedTasks = Set(deliveries.values.map(\.key))
        timingByTask = timingByTask.filter { !$0.key.legacy || ownedTasks.contains($0.key) }
        onFinishEvents?()
    }
}
