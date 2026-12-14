import Foundation
import XCTest
@testable import ExpoWhoopBle

extension WhoopURLSessionTransportTests {
    func reconcileTransport(_ transport: WhoopURLSessionTransport) async {
        let reconciled = expectation(description: "Legacy session reconciled")
        transport.allTasks { _ in reconciled.fulfill() }
        await fulfillment(of: [reconciled], timeout: 3)
    }

    func makeTransport(
        restored: Int = 0,
        requestHeaders: [String: String] = [:],
        beginExecution: @escaping WhoopURLSessionTransport.BeginExecution = { _ in {} },
        makeBackgroundSession: ((URLSessionConfiguration, URLSessionDelegate, OperationQueue) -> URLSession)? = nil,
        onCreateLiveSession: ((URLSession) -> Void)? = nil,
        handler: @escaping (WhoopTransportURLProtocol) -> Void
    ) throws -> (WhoopURLSessionTransport, URLRequest, URL) {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("body.json")
        try Data("{}".utf8).write(to: file)
        var request = URLRequest(url: URL(string: "https://whoop-transport.invalid/" + UUID().uuidString)!)
        request.httpMethod = "POST"
        for (name, value) in requestHeaders { request.setValue(value, forHTTPHeaderField: name) }
        WhoopTransportURLProtocol.handler = handler
        addTeardownBlock {
            WhoopTransportURLProtocol.handler = nil
            WhoopTransportURLProtocol.stopped = nil
        }
        let transport = WhoopURLSessionTransport(beginExecution: beginExecution) { configuration, delegate, queue in
            XCTAssertNil(configuration.httpCookieStorage)
            XCTAssertFalse(configuration.httpShouldSetCookies)
            XCTAssertNil(configuration.urlCredentialStorage)
            XCTAssertNil(configuration.urlCache)
            let legacy = configuration.identifier != nil
            if legacy {
                XCTAssertTrue(configuration.sessionSendsLaunchEvents)
                XCTAssertFalse(configuration.isDiscretionary)
            }
            let test = URLSessionConfiguration.ephemeral
            test.protocolClasses = [WhoopTransportURLProtocol.self]
            test.httpAdditionalHeaders = ["X-Test-Delivery": legacy ? "background" : "ordinary"]
            let session: URLSession
            if legacy, let makeBackgroundSession {
                session = makeBackgroundSession(test, delegate, queue)
            } else {
                session = URLSession(configuration: test, delegate: delegate, delegateQueue: queue)
                if !legacy { onCreateLiveSession?(session) }
            }
            self.addTeardownBlock { session.invalidateAndCancel() }
            if legacy {
                for _ in 0..<restored {
                    let task = session.uploadTask(with: request, fromFile: file)
                    task.taskDescription = "generation.batch"
                    task.resume()
                }
            }
            return session
        }
        return (transport, request, file)
    }
}

final class WhoopLegacyCompletionGate: NSObject, URLSessionDataDelegate {
    typealias Release = (@escaping @Sendable () -> Void) -> Void

    private let forward: URLSessionDelegate
    private let hold: (@escaping Release) -> Void

    init(forward: URLSessionDelegate, hold: @escaping (@escaping Release) -> Void) {
        self.forward = forward
        self.hold = hold
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        hold { forwarded in
            session.delegateQueue.addOperation {
                (self.forward as? URLSessionTaskDelegate)?.urlSession?(session, task: task, didCompleteWithError: error)
                forwarded()
            }
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        (forward as? URLSessionDataDelegate)?.urlSession?(session, dataTask: dataTask, didReceive: data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        (forward as? URLSessionTaskDelegate)?.urlSession?(session, task: task, didFinishCollecting: metrics)
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        forward.urlSessionDidFinishEvents?(forBackgroundURLSession: session)
    }
}

final class WhoopTransportURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var startHandler: ((WhoopTransportURLProtocol) -> Void)?
    private static var stopHandler: ((WhoopTransportURLProtocol) -> Void)?
    static var handler: ((WhoopTransportURLProtocol) -> Void)? {
        get { lock.withLock { startHandler } }
        set { lock.withLock { startHandler = newValue } }
    }
    static var stopped: ((WhoopTransportURLProtocol) -> Void)? {
        get { lock.withLock { stopHandler } }
        set { lock.withLock { stopHandler = newValue } }
    }
    private let diagnosticLabel = String(UUID().uuidString.prefix(8))
    private var taskObservation: NSKeyValueObservation?
    var isBackground: Bool { request.value(forHTTPHeaderField: "X-Test-Delivery") == "background" }
    override static func canInit(with request: URLRequest) -> Bool { true }
    override static func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        NSLog("WHOOP bridge transport \(diagnosticLabel) startLoading")
        if let task {
            let label = diagnosticLabel
            taskObservation = task.observe(\.state, options: [.initial, .new]) { observedTask, _ in
                NSLog("WHOOP bridge transport \(label) taskState=\(observedTask.state.rawValue)")
            }
        }
        Self.handler?(self)
    }
    override func stopLoading() {
        NSLog("WHOOP bridge transport \(diagnosticLabel) stopLoading")
        Self.stopped?(self)
    }
    func succeed(_ data: Data, headers: [String: String] = [:]) {
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
        NSLog("WHOOP bridge transport \(diagnosticLabel) responseFinished")
    }
}
