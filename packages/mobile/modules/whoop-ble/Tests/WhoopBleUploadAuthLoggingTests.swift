import XCTest
@testable import WhoopBLE

final class WhoopUploadAuthLogRecorder {
    private let lock = NSLock()
    private var logs: [WhoopUploadAuthLog] = []

    func append(_ log: WhoopUploadAuthLog) {
        lock.withLock { logs.append(log) }
    }

    var snapshot: [WhoopUploadAuthLog] {
        lock.withLock { logs }
    }

    func events(named name: String) -> [WhoopUploadAuthLog] {
        snapshot.filter { $0.event == name }
    }
}

extension WhoopBleBackgroundUploaderTests {
    func authLogSetup(
    ) throws -> (WhoopBleBackgroundUploader, WhoopBleSampleStore, TestWhoopUploadTransport, WhoopUploadAuthLogRecorder) {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try FileManager.default.removeItem(at: directory) }
        let store = try WhoopBleSampleStore(directory: directory)
        let transport = TestWhoopUploadTransport()
        let recorder = WhoopUploadAuthLogRecorder()
        let uploader = try WhoopBleBackgroundUploader(
            store: store, directory: directory.appendingPathComponent("bodies"), transport: transport,
            reportError: { _ in }, reportUploadAuthLog: { recorder.append($0) }
        )
        return (uploader, store, transport, recorder)
    }

    func testConfigureLogsFirstSameAndChangedDispositionsByTokenValue() throws {
        let (uploader, _, _, recorder) = try authLogSetup()
        let diagnosticA = UUID().uuidString
        let diagnosticB = UUID().uuidString

        try uploader.configure(
            userId: "alice", serverURL: "https://example.com", token: "token-1", headers: [:],
            diagnosticId: diagnosticA)
        // Same token value with a new diagnostic ID is still the same configuration.
        try uploader.configure(
            userId: "alice", serverURL: "https://example.com", token: "token-1", headers: [:],
            diagnosticId: diagnosticB)
        try uploader.configure(
            userId: "alice", serverURL: "https://example.com", token: "token-2", headers: [:],
            diagnosticId: diagnosticB)
        try uploader.configure(
            userId: "bob", serverURL: "https://example.com", token: "token-3", headers: [:],
            diagnosticId: diagnosticB)

        let configured = recorder.events(named: "configured")
        XCTAssertEqual(configured.map(\.configurationDisposition), ["first", "same", "changed", "changed"])
        XCTAssertEqual(configured.map(\.diagnosticId), [diagnosticA, diagnosticB, diagnosticB, diagnosticB])
    }

    func testNormalUploadDoesNotLogRetryOrRetirement() throws {
        let (uploader, _, transport, recorder) = try authLogSetup()
        try uploader.configure(
            userId: "alice", serverURL: "https://example.com", token: "token", headers: [:],
            diagnosticId: UUID().uuidString)
        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try uploader.flush()
        try settle(uploader)
        XCTAssertEqual(transport.requests.count, 1)

        transport.complete(0, uploadAttempt: WhoopUploadAttempt(id: "attempt-normal"))
        try settle(uploader)

        XCTAssertEqual(try uploader.sampleCount(stream: .realtime), 0)
        XCTAssertTrue(recorder.events(named: "retry_submitted").isEmpty)
        XCTAssertTrue(recorder.events(named: "retired").isEmpty)
        XCTAssertTrue(recorder.events(named: "unauthorized").isEmpty)
    }

    func testCurrent401BlocksThenReconfigureRetriesAndRetires() throws {
        let (uploader, _, transport, recorder) = try authLogSetup()
        let diagnosticOld = UUID().uuidString
        let diagnosticNew = UUID().uuidString
        try uploader.configure(
            userId: "alice", serverURL: "https://example.com", token: "old-token", headers: [:],
            diagnosticId: diagnosticOld)
        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try uploader.flush()
        try settle(uploader)
        let identity = try XCTUnwrap(transport.requests.first?.2)

        transport.complete(0, status: 401, body: "", uploadAttempt: WhoopUploadAttempt(id: "attempt-blocked"))
        try settle(uploader)

        let unauthorized = try XCTUnwrap(recorder.events(named: "unauthorized").first)
        XCTAssertEqual(unauthorized.batchIdentity, identity)
        XCTAssertEqual(unauthorized.uploadAttemptId, "attempt-blocked")
        XCTAssertEqual(unauthorized.credentialDisposition, "current")
        XCTAssertEqual(unauthorized.streamDisposition, "blocked")
        XCTAssertEqual(unauthorized.diagnosticId, diagnosticOld)
        XCTAssertEqual(try uploader.diagnostics()["blockedUploadStreams"] as? [String], ["realtime"])
        XCTAssertTrue(recorder.events(named: "retry_submitted").isEmpty)
        XCTAssertTrue(recorder.events(named: "retired").isEmpty)

        try uploader.configure(
            userId: "alice", serverURL: "https://example.com", token: "new-token", headers: [:],
            diagnosticId: diagnosticNew)
        try settle(uploader)

        XCTAssertEqual(transport.requests.count, 2)
        XCTAssertEqual(transport.requests.last?.2, identity)
        XCTAssertEqual(
            transport.requests.last?.0.value(forHTTPHeaderField: "Authorization"), "Bearer new-token")
        let submitted = try XCTUnwrap(recorder.events(named: "retry_submitted").first)
        XCTAssertEqual(submitted.batchIdentity, identity)
        XCTAssertEqual(submitted.diagnosticId, diagnosticNew)
        XCTAssertTrue(recorder.events(named: "retired").isEmpty)

        transport.complete(1, uploadAttempt: WhoopUploadAttempt(id: "attempt-new"))
        try settle(uploader)

        let retired = try XCTUnwrap(recorder.events(named: "retired").first)
        XCTAssertEqual(retired.batchIdentity, identity)
        XCTAssertEqual(retired.uploadAttemptId, "attempt-new")
        XCTAssertEqual(retired.diagnosticId, diagnosticNew)
        XCTAssertEqual(try uploader.sampleCount(stream: .realtime), 0)
    }

    func testSuperseded401KeepsSubmittedDiagnosticAndRetriesAfterPendingResult() throws {
        let (uploader, _, transport, recorder) = try authLogSetup()
        let diagnosticOld = UUID().uuidString
        let diagnosticNew = UUID().uuidString
        try uploader.configure(
            userId: "alice", serverURL: "https://example.com", token: "old-token", headers: [:],
            diagnosticId: diagnosticOld)
        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try uploader.flush()
        try settle(uploader)
        let identity = try XCTUnwrap(transport.requests.first?.2)

        // The queued 401 result wins over the fresh configuration; its retry is
        // refused until the pending terminal result clears.
        transport.terminalResultPending = true
        transport.beforeAllTasks = {
            transport.beforeAllTasks = nil
            transport.complete(0, status: 401, body: "", uploadAttempt: WhoopUploadAttempt(id: "attempt-old"))
        }
        try uploader.configure(
            userId: "alice", serverURL: "https://example.com", token: "new-token", headers: [:],
            diagnosticId: diagnosticNew)
        try settle(uploader)

        let unauthorized = try XCTUnwrap(recorder.events(named: "unauthorized").first)
        XCTAssertEqual(unauthorized.batchIdentity, identity)
        XCTAssertEqual(unauthorized.uploadAttemptId, "attempt-old")
        XCTAssertEqual(unauthorized.credentialDisposition, "superseded")
        XCTAssertEqual(unauthorized.streamDisposition, "retrying")
        XCTAssertEqual(unauthorized.diagnosticId, diagnosticOld)
        XCTAssertEqual(transport.requests.count, 1)
        XCTAssertTrue(recorder.events(named: "retry_submitted").isEmpty)

        transport.terminalResultPending = false
        try uploader.flush()
        try settle(uploader)

        XCTAssertEqual(transport.requests.count, 2)
        XCTAssertEqual(transport.requests.last?.2, identity)
        XCTAssertEqual(
            transport.requests.last?.0.value(forHTTPHeaderField: "Authorization"), "Bearer new-token")
        let submitted = try XCTUnwrap(recorder.events(named: "retry_submitted").first)
        XCTAssertEqual(submitted.batchIdentity, identity)
        XCTAssertEqual(submitted.diagnosticId, diagnosticNew)

        transport.complete(1, uploadAttempt: WhoopUploadAttempt(id: "attempt-new"))
        try settle(uploader)

        let retired = try XCTUnwrap(recorder.events(named: "retired").first)
        XCTAssertEqual(retired.batchIdentity, identity)
        XCTAssertEqual(retired.uploadAttemptId, "attempt-new")
        XCTAssertEqual(retired.diagnosticId, diagnosticNew)
        XCTAssertEqual(try uploader.sampleCount(stream: .realtime), 0)
    }

    func testPurgeLogsEachIdentityWithoutRetirement() throws {
        let (uploader, _, transport, recorder) = try authLogSetup()
        let diagnosticId = UUID().uuidString
        try uploader.configure(
            userId: "alice", serverURL: "https://example.com", token: "token", headers: [:],
            diagnosticId: diagnosticId)
        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try uploader.flush()
        try settle(uploader)
        let identity = try XCTUnwrap(transport.requests.first?.2)

        try uploader.purge(cutoff: Date(timeIntervalSince1970: 1_800_000_000))
        try settle(uploader)

        let purged = recorder.events(named: "purged")
        XCTAssertEqual(purged.map(\.batchIdentity), [identity])
        XCTAssertEqual(purged.first?.diagnosticId, diagnosticId)
        XCTAssertTrue(recorder.events(named: "retired").isEmpty)
    }

    func testPurgeLogsIdentitiesEvenWhenBodyRemovalFails() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try FileManager.default.removeItem(at: directory) }
        let store = try WhoopBleSampleStore(directory: directory)
        let transport = TestWhoopUploadTransport()
        let recorder = WhoopUploadAuthLogRecorder()
        let bodies = directory.appendingPathComponent("bodies")
        let uploader = try WhoopBleBackgroundUploader(
            store: store, directory: bodies, transport: transport,
            reportError: { _ in }, reportUploadAuthLog: { recorder.append($0) })
        let diagnosticId = UUID().uuidString
        try uploader.configure(
            userId: "alice", serverURL: "https://example.com", token: "token", headers: [:],
            diagnosticId: diagnosticId)
        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try uploader.flush()
        try settle(uploader)
        let identity = try XCTUnwrap(transport.requests.first?.2)
        try obstructRemoval(at: bodies)

        XCTAssertThrowsError(try uploader.purge(cutoff: Date(timeIntervalSince1970: 1_800_000_000)))

        let purged = recorder.events(named: "purged")
        XCTAssertEqual(purged.map(\.batchIdentity), [identity])
        XCTAssertEqual(purged.first?.diagnosticId, diagnosticId)
    }

    func testReopenedUploaderTracksPendingReservationFromFirstReconciliation() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try FileManager.default.removeItem(at: directory) }
        let firstStore = try WhoopBleSampleStore(directory: directory)
        let firstTransport = TestWhoopUploadTransport()
        var firstUploader: WhoopBleBackgroundUploader? = try WhoopBleBackgroundUploader(
            store: firstStore, directory: directory.appendingPathComponent("bodies"), transport: firstTransport,
            reportError: { _ in })
        try firstUploader?.configure(
            userId: "alice", serverURL: "https://example.com", token: "token", headers: [:])
        try firstUploader?.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try firstUploader?.flush()
        if let firstUploader { try settle(firstUploader) }
        let identity = try XCTUnwrap(firstTransport.requests.first?.2)
        firstUploader = nil

        let reopenedStore = try WhoopBleSampleStore(directory: directory)
        let recorder = WhoopUploadAuthLogRecorder()
        let secondTransport = TestWhoopUploadTransport()
        secondTransport.tasks = [identity]
        let secondUploader = try WhoopBleBackgroundUploader(
            store: reopenedStore,
            directory: directory.appendingPathComponent("bodies"), transport: secondTransport,
            reportError: { _ in }, reportUploadAuthLog: { recorder.append($0) })
        let diagnosticId = UUID().uuidString
        try secondUploader.configure(
            userId: "alice", serverURL: "https://example.com", token: "token", headers: [:],
            diagnosticId: diagnosticId)
        try settle(secondUploader)
        XCTAssertEqual(secondTransport.requests.first?.2, identity)

        let submitted = try XCTUnwrap(recorder.events(named: "retry_submitted").first)
        XCTAssertEqual(submitted.batchIdentity, identity)
        XCTAssertEqual(submitted.diagnosticId, diagnosticId)

        secondTransport.complete(0, uploadAttempt: WhoopUploadAttempt(id: "attempt-reopened"))
        try settle(secondUploader)

        let retired = try XCTUnwrap(recorder.events(named: "retired").first)
        XCTAssertEqual(retired.batchIdentity, identity)
        XCTAssertEqual(retired.uploadAttemptId, "attempt-reopened")
        XCTAssertEqual(retired.diagnosticId, diagnosticId)
    }

    func testAccountRotationLogsEachIdentityUnderPreviousDiagnostic() throws {
        let (uploader, _, transport, recorder) = try authLogSetup()
        let diagnosticA = UUID().uuidString
        let diagnosticB = UUID().uuidString
        try uploader.configure(
            userId: "alice", serverURL: "https://example.com", token: "token-1", headers: [:],
            diagnosticId: diagnosticA)
        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try uploader.flush()
        try settle(uploader)
        let identity = try XCTUnwrap(transport.requests.first?.2)

        try uploader.configure(
            userId: "bob", serverURL: "https://example.com", token: "token-2", headers: [:],
            diagnosticId: diagnosticB)
        try settle(uploader)

        let rotated = recorder.events(named: "account_rotated")
        XCTAssertEqual(rotated.map(\.batchIdentity), [identity])
        XCTAssertEqual(rotated.first?.diagnosticId, diagnosticA)
        XCTAssertEqual(recorder.events(named: "configured").last?.diagnosticId, diagnosticB)

        transport.complete(0)
        try settle(uploader)
        XCTAssertTrue(recorder.events(named: "retired").allSatisfy { $0.batchIdentity != identity })
    }

    func reopenedAuthUploader(
    ) throws -> (WhoopBleBackgroundUploader, TestWhoopUploadTransport, String, WhoopUploadAuthLogRecorder) {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try FileManager.default.removeItem(at: directory) }
        let firstStore = try WhoopBleSampleStore(directory: directory)
        let firstTransport = TestWhoopUploadTransport()
        var firstUploader: WhoopBleBackgroundUploader? = try WhoopBleBackgroundUploader(
            store: firstStore, directory: directory.appendingPathComponent("bodies"), transport: firstTransport,
            reportError: { _ in })
        try firstUploader?.configure(
            userId: "alice", serverURL: "https://example.com", token: "old-token", headers: [:])
        try firstUploader?.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try firstUploader?.flush()
        if let firstUploader { try settle(firstUploader) }
        let identity = try XCTUnwrap(firstTransport.requests.first?.2)
        firstUploader = nil

        let reopenedStore = try WhoopBleSampleStore(directory: directory)
        let recorder = WhoopUploadAuthLogRecorder()
        let transport = TestWhoopUploadTransport()
        transport.tasks = [identity]
        let uploader = try WhoopBleBackgroundUploader(
            store: reopenedStore, directory: directory.appendingPathComponent("bodies"), transport: transport,
            reportError: { _ in }, reportUploadAuthLog: { recorder.append($0) })
        try settle(uploader)
        return (uploader, transport, identity, recorder)
    }

    func testTrackedRetirementEmitsEvenWithoutDiagnosticId() throws {
        let (uploader, _, transport, recorder) = try authLogSetup()
        try uploader.configure(userId: "alice", serverURL: "https://example.com", token: "old-token", headers: [:])
        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try uploader.flush()
        try settle(uploader)
        let identity = try XCTUnwrap(transport.requests.first?.2)

        transport.complete(0, status: 401, body: "", uploadAttempt: WhoopUploadAttempt(id: "attempt-blocked"))
        try settle(uploader)
        try uploader.configure(userId: "alice", serverURL: "https://example.com", token: "new-token", headers: [:])
        try settle(uploader)
        XCTAssertEqual(transport.requests.count, 2)
        transport.complete(1, uploadAttempt: WhoopUploadAttempt(id: "attempt-new"))
        try settle(uploader)

        let retired = try XCTUnwrap(recorder.events(named: "retired").first)
        XCTAssertEqual(retired.batchIdentity, identity)
        XCTAssertEqual(retired.uploadAttemptId, "attempt-new")
        XCTAssertNil(retired.diagnosticId)
        XCTAssertEqual(try uploader.sampleCount(stream: .realtime), 0)
    }

    func testRestored401WithoutSubmissionIsNotAttributedToCurrentCredential() throws {
        let (uploader, transport, identity, recorder) = try reopenedAuthUploader()
        let diagnosticNew = UUID().uuidString
        transport.terminalResultPending = true
        try uploader.configure(
            userId: "alice", serverURL: "https://example.com", token: "new-token", headers: [:],
            diagnosticId: diagnosticNew)
        try settle(uploader)

        transport.onCompletion?(identity, 401, Data(), WhoopUploadCompletionContext(
            attempt: nil, responseURL: URL(string: "https://example.com/api/trpc/whoopBleSync.pushRealtimeData"),
            taskIdentifier: nil, transportPath: nil, uploadAttempt: WhoopUploadAttempt(id: "attempt-restored")), nil)
        try settle(uploader)

        let unauthorized = try XCTUnwrap(recorder.events(named: "unauthorized").first)
        XCTAssertEqual(unauthorized.batchIdentity, identity)
        XCTAssertEqual(unauthorized.uploadAttemptId, "attempt-restored")
        XCTAssertEqual(unauthorized.credentialDisposition, "unknown")
        XCTAssertEqual(unauthorized.streamDisposition, "retrying")
        XCTAssertNil(unauthorized.diagnosticId)
    }

    func testRestoredRetirementWithoutSubmissionIsNotAttributedToCurrentCredential() throws {
        let (uploader, transport, identity, recorder) = try reopenedAuthUploader()
        let diagnosticNew = UUID().uuidString
        transport.terminalResultPending = true
        try uploader.configure(
            userId: "alice", serverURL: "https://example.com", token: "new-token", headers: [:],
            diagnosticId: diagnosticNew)
        try settle(uploader)

        transport.onCompletion?(
            identity, 200, Data("{\"result\":{\"data\":{\"inserted\":1}}}".utf8),
            WhoopUploadCompletionContext(
                attempt: nil,
                responseURL: URL(string: "https://example.com/api/trpc/whoopBleSync.pushRealtimeData"),
                taskIdentifier: nil, transportPath: nil,
                uploadAttempt: WhoopUploadAttempt(id: "attempt-restored-ok")), nil)
        try settle(uploader)

        let retired = try XCTUnwrap(recorder.events(named: "retired").first)
        XCTAssertEqual(retired.batchIdentity, identity)
        XCTAssertEqual(retired.uploadAttemptId, "attempt-restored-ok")
        XCTAssertNil(retired.diagnosticId)
        XCTAssertEqual(try uploader.sampleCount(stream: .realtime), 0)
    }

    func testRestoredRetirementBeforeFirstSnapshotIsNotAttributedToCurrentCredential() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try FileManager.default.removeItem(at: directory) }
        let firstStore = try WhoopBleSampleStore(directory: directory)
        let firstTransport = TestWhoopUploadTransport()
        var firstUploader: WhoopBleBackgroundUploader? = try WhoopBleBackgroundUploader(
            store: firstStore, directory: directory.appendingPathComponent("bodies"), transport: firstTransport,
            reportError: { _ in })
        try firstUploader?.configure(
            userId: "alice", serverURL: "https://example.com", token: "old-token", headers: [:])
        try firstUploader?.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try firstUploader?.flush()
        if let firstUploader { try settle(firstUploader) }
        let identity = try XCTUnwrap(firstTransport.requests.first?.2)
        firstUploader = nil

        let reopenedStore = try WhoopBleSampleStore(directory: directory)
        let recorder = WhoopUploadAuthLogRecorder()
        let transport = TestWhoopUploadTransport()
        transport.tasks = [identity]
        let handoff = expectation(description: "First task snapshot held")
        var releaseSnapshot: (() -> Void)?
        transport.holdTaskSnapshot = { release in
            transport.holdTaskSnapshot = nil
            releaseSnapshot = release
            handoff.fulfill()
        }
        let uploader = try WhoopBleBackgroundUploader(
            store: reopenedStore, directory: directory.appendingPathComponent("bodies"), transport: transport,
            reportError: { _ in }, reportUploadAuthLog: { recorder.append($0) })
        wait(for: [handoff], timeout: 2)
        let diagnosticNew = UUID().uuidString
        try uploader.configure(
            userId: "alice", serverURL: "https://example.com", token: "new-token", headers: [:],
            diagnosticId: diagnosticNew)

        // The restored transfer acknowledges before the first snapshot returns.
        transport.onCompletion?(
            identity, 200, Data("{\"result\":{\"data\":{\"inserted\":1}}}".utf8),
            WhoopUploadCompletionContext(
                attempt: nil,
                responseURL: URL(string: "https://example.com/api/trpc/whoopBleSync.pushRealtimeData"),
                taskIdentifier: nil, transportPath: nil,
                uploadAttempt: WhoopUploadAttempt(id: "attempt-early-restored")), nil)
        try settle(uploader)

        let retired = try XCTUnwrap(recorder.events(named: "retired").first)
        XCTAssertEqual(retired.batchIdentity, identity)
        XCTAssertEqual(retired.uploadAttemptId, "attempt-early-restored")
        XCTAssertNil(retired.diagnosticId)
        XCTAssertEqual(try uploader.sampleCount(stream: .realtime), 0)

        try XCTUnwrap(releaseSnapshot)()
        try settle(uploader)
        XCTAssertEqual(recorder.events(named: "retired").count, 1)
    }
}
