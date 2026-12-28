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
        onCreateBackgroundSession: ((URLSession) -> Void)? = nil,
        holdLegacyCompletion: ((@escaping WhoopSessionDelegateGate.Release) -> Void)? = nil,
        onCreateLiveSession: ((URLSession) -> Void)? = nil,
        onStop: ((WhoopTransportURLProtocol) -> Void)? = nil,
        handler: @escaping (WhoopTransportURLProtocol) -> Void
    ) throws -> (WhoopURLSessionTransport, URLRequest, URL) {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("body.json")
        try Data("{}".utf8).write(to: file)
        let mutableRequest = NSMutableURLRequest(url: URL(string: "https://whoop-transport.invalid/" + UUID().uuidString)!)
        mutableRequest.httpMethod = "POST"
        for (name, value) in requestHeaders { mutableRequest.setValue(value, forHTTPHeaderField: name) }
        URLProtocol.setProperty(
            WhoopTransportURLProtocol.Handlers(url: mutableRequest.url!, start: handler, stop: onStop),
            forKey: WhoopTransportURLProtocol.handlersPropertyKey,
            in: mutableRequest
        )
        let request = mutableRequest as URLRequest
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
            let invalidated = XCTestExpectation(description: "Fixture session invalidated")
            let gate = WhoopSessionDelegateGate(
                forward: delegate,
                invalidated: invalidated,
                hold: legacy ? holdLegacyCompletion : nil
            )
            let session = URLSession(configuration: test, delegate: gate, delegateQueue: queue)
            if legacy {
                onCreateBackgroundSession?(session)
            } else {
                onCreateLiveSession?(session)
            }
            self.addTeardownBlock {
                session.invalidateAndCancel()
                await self.fulfillment(of: [invalidated], timeout: 3)
            }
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

final class WhoopSessionDelegateGate: NSObject, URLSessionDataDelegate {
    typealias Release = (@escaping @Sendable () -> Void) -> Void

    private let forward: URLSessionDelegate
    private let invalidated: XCTestExpectation
    private let hold: ((@escaping Release) -> Void)?

    init(forward: URLSessionDelegate, invalidated: XCTestExpectation, hold: ((@escaping Release) -> Void)?) {
        self.forward = forward
        self.invalidated = invalidated
        self.hold = hold
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let hold else {
            (forward as? URLSessionTaskDelegate)?.urlSession?(session, task: task, didCompleteWithError: error)
            return
        }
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

    func urlSession(_ session: URLSession, didBecomeInvalidWithError error: Error?) {
        forward.urlSession?(session, didBecomeInvalidWithError: error)
        invalidated.fulfill()
    }
}

final class WhoopTransportURLProtocol: URLProtocol {
    static let handlersPropertyKey = "WhoopTransportURLProtocol.handlers"

    struct Handlers {
        let url: URL
        let start: (WhoopTransportURLProtocol) -> Void
        let stop: ((WhoopTransportURLProtocol) -> Void)?
    }

    private var handlers: Handlers? {
        URLProtocol.property(forKey: Self.handlersPropertyKey, in: request) as? Handlers
    }

    var isBackground: Bool { request.value(forHTTPHeaderField: "X-Test-Delivery") == "background" }
    override static func canInit(with request: URLRequest) -> Bool { true }
    override static func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let handlers else {
            XCTFail("Fixture request is missing its URL protocol handlers")
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        XCTAssertTrue(request.url == handlers.url, "Fixture URL does not match its request")
        handlers.start(self)
    }
    override func stopLoading() {
        guard let handlers else {
            XCTFail("Fixture request is missing its URL protocol handlers")
            return
        }
        XCTAssertTrue(request.url == handlers.url, "Fixture URL does not match its request")
        handlers.stop?(self)
    }
    func succeed(_ data: Data, headers: [String: String] = [:]) {
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
}
