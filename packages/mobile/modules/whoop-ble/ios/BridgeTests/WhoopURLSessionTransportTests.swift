import Foundation
import XCTest
@testable import ExpoWhoopBle

final class WhoopURLSessionTransportTests: XCTestCase {
    func testOneOrdinaryTransferSurvivesRepeatedSubmission() async throws {
        try await verifySingleTransfer(acceptedEncodings: "br, GZIP", gzipAccepted: true)
        try await verifySingleTransfer(acceptedEncodings: "br, gzip;q=0.8", gzipAccepted: true)
        try await verifySingleTransfer(acceptedEncodings: "br, gzip;q=0", gzipAccepted: false)
    }

    private func verifySingleTransfer(acceptedEncodings: String, gzipAccepted: Bool) async throws {
        let started = expectation(description: "One ordinary transfer starts")
        started.assertForOverFulfill = true
        let completion = expectation(description: "Current attempt receives the acknowledgment")
        let enumerated = expectation(description: "The reservation remains active")
        let lock = NSLock()
        var source: WhoopTransportURLProtocol?
        let (transport, request, file) = try makeTransport { upload in
            XCTAssertEqual(upload.request.value(forHTTPHeaderField: "X-Test-Delivery"), "ordinary")
            let attemptId = upload.request.value(forHTTPHeaderField: "X-Dofek-Upload-Attempt-Id")
            XCTAssertNotNil(attemptId.flatMap(UUID.init(uuidString:)))
            XCTAssertEqual(attemptId, attemptId?.lowercased())
            lock.withLock { source = upload }
            started.fulfill()
        }
        transport.onCompletion = { identity, status, data, context, error in
            XCTAssertEqual(identity, "generation.batch")
            XCTAssertEqual(status, 200)
            XCTAssertNil(error)
            XCTAssertEqual(data, Data("durable".utf8))
            XCTAssertEqual(context.attempt, 2)
            XCTAssertEqual(context.responseURL, request.url)
            XCTAssertEqual(context.transportPath, "live")
            XCTAssertEqual(context.acceptsGzip, gzipAccepted)
            XCTAssertNotNil(context.taskIdentifier)
            let requestAttemptId = lock.withLock {
                source?.request.value(forHTTPHeaderField: "X-Dofek-Upload-Attempt-Id")
            }
            XCTAssertEqual(context.uploadAttempt?.id, requestAttemptId)
            completion.fulfill()
        }

        await reconcileTransport(transport)
        transport.start(request: request, file: file, identity: "generation.batch", attempt: 1)
        transport.start(request: request, file: file, identity: "generation.batch", attempt: 2)
        transport.allTasks { identities in
            XCTAssertEqual(identities, ["generation.batch"])
            enumerated.fulfill()
        }
        await fulfillment(of: [started, enumerated], timeout: 3)
        lock.withLock { source }?.succeed(Data("durable".utf8), headers: ["Accept-Encoding": acceptedEncodings])
        await fulfillment(of: [completion], timeout: 3)
    }

    func testChangedCredentialsCancelRestoredTaskBeforeStartingReplacement() async throws {
        let oldStarted = expectation(description: "Restored old credential request")
        let oldCanceled = expectation(description: "Old credential request canceled")
        let completion = expectation(description: "Only current credential completion")
        completion.assertForOverFulfill = true
        let lock = NSLock()
        var oldStopped = false
        let (transport, request, file) = try makeTransport(restored: 1) { source in
            if source.request.value(forHTTPHeaderField: "X-Test-Credential") == "current" {
                XCTAssertTrue(lock.withLock { oldStopped })
                source.succeed(Data("current".utf8))
            } else {
                oldStarted.fulfill()
            }
        }
        WhoopTransportURLProtocol.stopped = { source in
            if source.request.url == request.url && source.request.value(forHTTPHeaderField: "X-Test-Credential") == nil {
                lock.withLock { oldStopped = true }
                oldCanceled.fulfill()
            }
        }
        let restored = expectation(description: "Old request adopted")
        transport.allTasks { identities in
            XCTAssertEqual(identities, ["generation.batch"])
            restored.fulfill()
        }
        await fulfillment(of: [restored, oldStarted], timeout: 3)
        transport.onCompletion = { _, status, data, context, error in
            XCTAssertEqual(status, 200)
            XCTAssertEqual(data, Data("current".utf8))
            XCTAssertEqual(context.attempt, 1)
            XCTAssertEqual(context.transportPath, "live")
            XCTAssertNil(error)
            completion.fulfill()
        }
        var current = request
        current.setValue("current", forHTTPHeaderField: "X-Test-Credential")
        transport.start(request: current, file: file, identity: "generation.batch", attempt: 1)
        await fulfillment(of: [oldCanceled, completion], timeout: 3, enforceOrder: true)
    }

    @MainActor
    func testAcknowledgmentRemainsOwnedUntilTheUploaderRetiresIt() async throws {
        let completed = expectation(description: "The network acknowledgment is waiting for the uploader")
        let released = expectation(description: "Acknowledgment releases the execution window")
        var didRelease = false
        let (transport, request, file) = try makeTransport(
            beginExecution: { _ in
                return {
                    didRelease = true
                    released.fulfill()
                }
            },
            handler: { $0.succeed(Data("durable".utf8)) }
        )
        transport.onCompletion = { _, _, _, _, _ in completed.fulfill() }
        await reconcileTransport(transport)
        transport.start(request: request, file: file, identity: "generation.batch", attempt: 1)
        await fulfillment(of: [completed], timeout: 3)

        XCTAssertFalse(transport.start(request: request, file: file, identity: "generation.batch", attempt: 2))
        XCTAssertFalse(didRelease)
        transport.cancel(identity: "generation.batch")
        await fulfillment(of: [released], timeout: 3)
    }

    func testMatchingCredentialsMoveARestoredGzipTaskToOrdinarySession() async throws {
        let restored = expectation(description: "Task restored")
        let duplicateHeld = expectation(description: "Duplicate legacy completion is held")
        let adoptedHeld = expectation(description: "Adopted legacy completion is held")
        let adoptedForwarded = expectation(description: "Only the adopted completion reached the transport")
        let completed = expectation(description: "The ordinary task provides the acknowledgment")
        let lock = NSLock()
        var held: [WhoopLegacyCompletionGate.Release] = []
        var ordinaryCreated = false
        let (transport, request, file) = try makeTransport(
            restored: 2, requestHeaders: ["Content-Encoding": "gzip"],
            makeBackgroundSession: { configuration, delegate, queue in
                let gate = WhoopLegacyCompletionGate(forward: delegate) { completion in
                    let count = lock.withLock { () -> Int in
                        held.append(completion)
                        return held.count
                    }
                    (count == 1 ? duplicateHeld : adoptedHeld).fulfill()
                }
                return URLSession(configuration: configuration, delegate: gate, delegateQueue: queue)
            },
            onCreateLiveSession: { _ in lock.withLock { ordinaryCreated = true } },
            handler: { upload in
                if !upload.isBackground {
                    XCTAssertNil(upload.request.value(forHTTPHeaderField: "Content-Encoding"))
                    upload.succeed(Data("durable".utf8))
                }
            }
        )
        transport.allTasks { _ in restored.fulfill() }
        // Reconciliation cancels only the duplicate. We cancel the adopted task below, after this callback is held.
        await fulfillment(of: [restored, duplicateHeld], timeout: 3)
        transport.onCompletion = { identity, status, data, context, error in
            XCTAssertEqual(identity, "generation.batch")
            XCTAssertEqual(status, 200)
            XCTAssertEqual(data, Data("durable".utf8))
            XCTAssertFalse(context.sentGzip)
            XCTAssertEqual(context.attempt, 1)
            XCTAssertEqual(context.transportPath, "live")
            XCTAssertNil(error)
            completed.fulfill()
        }
        var plain = request
        plain.setValue(nil, forHTTPHeaderField: "Content-Encoding")
        transport.start(request: plain, file: file, identity: "generation.batch", attempt: 1)
        await fulfillment(of: [adoptedHeld], timeout: 3)
        let releases = lock.withLock { held }
        (try XCTUnwrap(releases.last)) { adoptedForwarded.fulfill() }
        await fulfillment(of: [adoptedForwarded], timeout: 3)
        XCTAssertFalse(lock.withLock { ordinaryCreated })
        (try XCTUnwrap(releases.first)) {}
        await fulfillment(of: [completed], timeout: 3)
    }

    func testRestoredBackgroundCompletionDoesNotRequireConfiguration() async throws {
        let completion = expectation(description: "Background completion delivered")
        let (transport, _, _) = try makeTransport(restored: 1) { source in
            XCTAssertTrue(source.isBackground)
            source.succeed(Data("durable".utf8))
        }
        transport.onCompletion = { identity, status, data, context, error in
            XCTAssertEqual(identity, "generation.batch")
            XCTAssertEqual(status, 200)
            XCTAssertEqual(data, Data("durable".utf8))
            XCTAssertNil(context.attempt)
            XCTAssertEqual(context.transportPath, "background")
            XCTAssertNil(error)
            completion.fulfill()
        }
        transport.allTasks { _ in }
        await fulfillment(of: [completion], timeout: 3)
    }

    func testAccountCancellationRetiresTheTaskWithoutDeliveringCompletion() async throws {
        let started = expectation(description: "File-backed request active")
        let canceled = expectation(description: "Account task canceled")
        let completion = expectation(description: "Retired task cannot complete current work")
        completion.isInverted = true
        let (transport, request, file) = try makeTransport { _ in started.fulfill() }
        WhoopTransportURLProtocol.stopped = { source in
            if source.request.url == request.url { canceled.fulfill() }
        }
        transport.onCompletion = { _, _, _, _, _ in completion.fulfill() }
        await reconcileTransport(transport)
        transport.start(request: request, file: file, identity: "generation.batch", attempt: 1)
        await fulfillment(of: [started], timeout: 3)
        transport.cancel(identity: "generation.batch")
        await fulfillment(of: [canceled, completion], timeout: 1)
    }

    func testOversizedResponseRemainsAnExplicitFailure() async throws {
        let completion = expectation(description: "Oversized response rejected")
        let (transport, request, file) = try makeTransport { source in
            source.succeed(Data(repeating: 1, count: 65_537))
        }
        transport.onCompletion = { _, _, data, _, error in
            XCTAssertTrue(data.isEmpty)
            XCTAssertTrue(error?.localizedDescription.contains("64 KiB") == true)
            completion.fulfill()
        }
        await reconcileTransport(transport)
        transport.start(request: request, file: file, identity: "generation.batch", attempt: 1)
        await fulfillment(of: [completion], timeout: 3)
    }

    func testDelayedCancellationStillCancelsAnAdoptedRestoredTask() async throws {
        let started = expectation(description: "Restored background request active")
        let adopted = expectation(description: "Restoration adopts task before cancellation snapshot returns")
        let canceled = expectation(description: "Retired request canceled despite adoption")
        let enumerated = expectation(description: "Delayed cancellation receives real session tasks")
        let lock = NSLock()
        var background: URLSession?
        let (transport, request, _) = try makeTransport(restored: 1, makeBackgroundSession: { configuration, delegate, queue in
            let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: queue)
            lock.withLock { background = session }
            return session
        }, handler: { _ in started.fulfill() })
        WhoopTransportURLProtocol.stopped = { source in
            if source.request.url == request.url { canceled.fulfill() }
        }
        transport.onCompletion = { _, _, _, _, _ in XCTFail("Intentional cancellation is not a delivery completion") }
        transport.allTasks { identities in
            XCTAssertEqual(identities, ["generation.batch"])
            adopted.fulfill()
        }
        await fulfillment(of: [started, adopted], timeout: 3)
        lock.withLock { background }?.getAllTasks { tasks in
            XCTAssertEqual(tasks.count, 1)
            transport.cancelRestoredTasks(tasks, identity: "generation.batch")
            enumerated.fulfill()
        }
        await fulfillment(of: [enumerated, canceled], timeout: 3)
    }

    func testLegacyCancellationDoesNotCancelOrdinaryTaskWithSameTaskIdentifier() async throws {
        let legacyStarted = expectation(description: "Legacy task is waiting for reconciliation")
        let legacyStopped = expectation(description: "The stale snapshot canceled the legacy task")
        let started = expectation(description: "Replacement active")
        let enumerated = expectation(description: "Late snapshot reaches cancellation phase")
        let completion = expectation(description: "Replacement completes")
        let lock = NSLock()
        var background: URLSession?
        var upload: WhoopTransportURLProtocol?
        let (transport, request, file) = try makeTransport(restored: 1, makeBackgroundSession: { configuration, delegate, queue in
            let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: queue)
            lock.withLock { background = session }
            return session
        }, handler: { source in
            if source.isBackground {
                legacyStarted.fulfill()
                return
            }
            lock.withLock { upload = source }
            started.fulfill()
        })
        WhoopTransportURLProtocol.stopped = { source in
            if source.isBackground && source.request.url == request.url { legacyStopped.fulfill() }
        }
        transport.onCompletion = { _, status, data, context, error in
            XCTAssertEqual(status, 200)
            XCTAssertEqual(data, Data("replacement".utf8))
            XCTAssertEqual(context.taskIdentifier, 1)
            XCTAssertEqual(context.attempt, 1)
            XCTAssertNil(error)
            completion.fulfill()
        }
        // Attach the legacy session without adopting the task, as a cold cancel would.
        transport.cancel(identity: "generation.unrelated")
        await fulfillment(of: [legacyStarted], timeout: 3)
        let admittedBeforeReconciliation = transport.start(request: request, file: file, identity: "generation.batch", attempt: 1)
        XCTAssertFalse(admittedBeforeReconciliation)
        guard !admittedBeforeReconciliation else { return }
        await reconcileTransport(transport)
        transport.start(request: request, file: file, identity: "generation.live", attempt: 1)
        await fulfillment(of: [started], timeout: 3)
        lock.withLock { background }?.getAllTasks { tasks in
            XCTAssertEqual(tasks.map(\.taskIdentifier), [1])
            transport.cancelRestoredTasks(tasks, identity: "generation.batch")
            // A second snapshot runs after the delayed cancellation on the transport queue.
            transport.allTasks { identities in
                XCTAssertEqual(identities, ["generation.live"])
                enumerated.fulfill()
            }
        }
        await fulfillment(of: [enumerated, legacyStopped], timeout: 3)
        lock.withLock { upload }?.succeed(Data("replacement".utf8))
        await fulfillment(of: [completion], timeout: 3)
    }
}

extension WhoopURLSessionTransportTests {
    func testLateLegacySnapshotDoesNotReAdoptATaskAfterItsTerminalCallback() async throws {
        let started = expectation(description: "Legacy task appears in snapshots")
        let completed = expectation(description: "Legacy terminal callback reaches uploader")
        let enumerated = expectation(description: "Previously completed task stays unowned")
        let lock = NSLock()
        var background: URLSession?
        let (transport, _, _) = try makeTransport(restored: 1, makeBackgroundSession: { configuration, delegate, queue in
            let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: queue)
            lock.withLock { background = session }
            return session
        }, handler: { _ in started.fulfill() })
        transport.onCompletion = { _, _, _, _, _ in completed.fulfill() }
        transport.cancel(identity: "generation.unrelated")
        await fulfillment(of: [started], timeout: 3)

        let session = try XCTUnwrap(lock.withLock { background })
        session.getAllTasks { tasks in
            guard let task = tasks.first else { return XCTFail("Legacy fixture task is missing") }
            // Leave the fixture visible after forwarding a terminal event to simulate a stale legacy snapshot.
            session.delegateQueue.addOperation {
                transport.urlSession(session, task: task, didCompleteWithError: URLError(.cancelled))
            }
        }
        await fulfillment(of: [completed], timeout: 3)
        transport.cancel(identity: "generation.batch")
        transport.allTasks { identities in
            XCTAssertTrue(identities.isEmpty)
            enumerated.fulfill()
        }
        await fulfillment(of: [enumerated], timeout: 3)
    }

    @MainActor
    func testExpiredWindowReleasesOnceAndLeavesReplacementAndOtherStreamRunning() async throws {
        let expired = expectation(description: "Expired transfer reports a retryable network failure")
        let completed = expectation(description: "Other stream and replacement complete")
        completed.expectedFulfillmentCount = 2
        let firstStarted = expectation(description: "Original transfer starts")
        let otherStarted = expectation(description: "Other stream starts concurrently")
        let replacementStarted = expectation(description: "Replacement is active before stale expiration")
        let lock = NSLock()
        var other: WhoopTransportURLProtocol?
        var replacementUpload: WhoopTransportURLProtocol?
        var expirations: [@MainActor @Sendable () -> Void] = []
        var releases = 0
        let (transport, request, file) = try makeTransport(
            beginExecution: { expire in
                expirations.append(expire)
                return { releases += 1 }
            },
            handler: { source in
                switch source.request.value(forHTTPHeaderField: "X-Test-Credential") {
                case "other":
                    lock.withLock { other = source }
                    otherStarted.fulfill()
                case "replacement":
                    lock.withLock { replacementUpload = source }
                    replacementStarted.fulfill()
                default: firstStarted.fulfill()
                }
            }
        )
        transport.onCompletion = { _, status, _, context, error in
            if context.attempt == 1 {
                XCTAssertEqual(error as? WhoopUploadExecutionError, .expired)
                expired.fulfill()
            } else {
                XCTAssertEqual(status, 200)
                XCTAssertNil(error)
                completed.fulfill()
            }
        }
        await reconcileTransport(transport)
        XCTAssertTrue(transport.start(request: request, file: file, identity: "generation.batch", attempt: 1))
        await fulfillment(of: [firstStarted], timeout: 3)
        var otherRequest = request
        otherRequest.setValue("other", forHTTPHeaderField: "X-Test-Credential")
        XCTAssertTrue(transport.start(request: otherRequest, file: file, identity: "generation.other", attempt: 2))
        await fulfillment(of: [otherStarted], timeout: 3)
        let expire = try XCTUnwrap(expirations.first)
        expire()
        XCTAssertEqual(releases, 1)
        await fulfillment(of: [expired], timeout: 3)
        transport.cancel(identity: "generation.batch")

        var replacement = request
        replacement.setValue("replacement", forHTTPHeaderField: "X-Test-Credential")
        XCTAssertTrue(transport.start(request: replacement, file: file, identity: "generation.batch", attempt: 3))
        await fulfillment(of: [replacementStarted], timeout: 3)
        expire()
        lock.withLock { other }?.succeed(Data("other".utf8))
        lock.withLock { replacementUpload }?.succeed(Data("replacement".utf8))
        await fulfillment(of: [completed], timeout: 3)
        XCTAssertEqual(releases, 1)
    }

    func testDeniedWindowReportsFailureWithoutStartingNetworkRequest() async throws {
        let completed = expectation(description: "Denied execution reports a retryable failure")
        let (transport, request, file) = try makeTransport(
            beginExecution: { _ in nil },
            handler: { _ in XCTFail("A denied execution window must not send a request") }
        )
        transport.onCompletion = { identity, status, _, context, error in
            XCTAssertEqual(identity, "generation.batch")
            XCTAssertNil(status)
            XCTAssertEqual(context.attempt, 1)
            XCTAssertEqual(error as? WhoopUploadExecutionError, .denied)
            XCTAssertNotNil(context.uploadAttempt?.executionInterruptedAtMs)
            completed.fulfill()
        }
        await reconcileTransport(transport)
        XCTAssertTrue(transport.start(request: request, file: file, identity: "generation.batch", attempt: 1))
        await fulfillment(of: [completed], timeout: 3)
        transport.cancel(identity: "generation.batch")
    }

    @MainActor
    func testExpiryDoesNotRelabelAnExistingURLSessionCancellation() async throws {
        let started = expectation(description: "Ordinary request started")
        let enumerated = expectation(description: "The ordinary task is available to cancel")
        let completed = expectation(description: "Original URLSession cancellation is reported")
        let lock = NSLock()
        var liveSession: URLSession?
        var liveTask: URLSessionTask?
        var expire: (@MainActor @Sendable () -> Void)?
        let (transport, request, file) = try makeTransport(
            beginExecution: { expiration in
                expire = expiration
                return {}
            },
            onCreateLiveSession: { session in lock.withLock { liveSession = session } },
            handler: { _ in started.fulfill() }
        )
        transport.onCompletion = { _, _, _, _, error in
            XCTAssertEqual((error as? URLError)?.code, .cancelled)
            completed.fulfill()
        }
        await reconcileTransport(transport)
        transport.start(request: request, file: file, identity: "generation.batch", attempt: 1)
        await fulfillment(of: [started], timeout: 3)
        let session = try XCTUnwrap(lock.withLock { liveSession })
        session.getAllTasks { tasks in
            lock.withLock { liveTask = tasks.first }
            enumerated.fulfill()
        }
        await fulfillment(of: [enumerated], timeout: 3)
        let task = try XCTUnwrap(lock.withLock { liveTask })
        let expireWindow = try XCTUnwrap(expire)
        session.delegateQueue.isSuspended = true
        task.cancel()
        XCTAssertTrue(task.state == .canceling || task.state == .completed)
        expireWindow()
        session.delegateQueue.isSuspended = false
        await fulfillment(of: [completed], timeout: 3)
    }
}
