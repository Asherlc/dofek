import Darwin
import XCTest
@testable import WhoopBLE

extension WhoopBleBackgroundUploaderTests {
    func testFiveWriteStagesBeginAndEndAroundRealUploadWorkflow() throws {
        let recorder = WriteIntervalRecorder()
        let (uploader, store, transport) = try setup(writeIntervalBegin: recorder.begin)
        try settle(uploader)
        recorder.clear()

        try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])
        try uploader.flush()
        try settle(uploader)
        XCTAssertEqual(transport.requests.count, 1)
        let requestIndex = try XCTUnwrap(transport.requests.indices.first)
        transport.complete(requestIndex)
        try settle(uploader)
        XCTAssertEqual(try store.statistics(stream: .realtime)["count"] as? Int, 0)

        let events = recorder.snapshot
        for stage in WhoopQueueWriteStage.allCases {
            let begins = events.filter { $0.stage == stage && $0.phase == "begin" }
            let ends = events.filter { $0.stage == stage && $0.phase == "end" }
            XCTAssertFalse(begins.isEmpty, "No \(stage.name) begin: \(events)")
            XCTAssertEqual(ends.count, begins.count, "Unbalanced \(stage.name): \(events)")
        }
        let firstBegin = { (stage: WhoopQueueWriteStage) in
            events.firstIndex { $0.stage == stage && $0.phase == "begin" }
        }
        let sample = try XCTUnwrap(firstBegin(.stageSamples))
        let drain = try XCTUnwrap(firstBegin(.drainInbox))
        let reserve = try XCTUnwrap(firstBegin(.reserveBatch))
        let body = try XCTUnwrap(firstBegin(.writeUploadBody))
        let acknowledge = try XCTUnwrap(firstBegin(.acknowledgeBatch))
        XCTAssertLessThan(sample, drain)
        XCTAssertLessThan(drain, reserve)
        XCTAssertLessThan(reserve, body)
        XCTAssertLessThan(body, acknowledge)

        var open: [(stage: WhoopQueueWriteStage, thread: UInt64)] = []
        for event in events where event.phase == "begin" || event.phase == "end" {
            if event.phase == "begin" {
                open.append((event.stage, event.thread))
            } else {
                let begin = try XCTUnwrap(open.popLast(), "End without begin: \(events)")
                XCTAssertEqual(begin.stage, event.stage, "Mismatched interval: \(events)")
                XCTAssertEqual(begin.thread, event.thread, "\(event.stage) crossed queues: \(events)")
            }
        }
        XCTAssertTrue(open.isEmpty, "Unclosed interval: \(events)")
    }

    func testErrorClosesWriteIntervalAndPreservesFailure() throws {
        let recorder = WriteIntervalRecorder()
        let (uploader, _, _) = try setup(writeIntervalBegin: recorder.begin)
        try uploader.disable()

        XCTAssertThrowsError(try uploader.append(deviceId: "a", samplesByStream: [.realtime: rows])) { error in
            XCTAssertTrue(error.localizedDescription.contains("Configure an authenticated WHOOP account"),
                          "Unexpected failure: \(error)")
        }
        let sampleEvents = recorder.snapshot.filter { $0.stage == .stageSamples }
        XCTAssertEqual(sampleEvents.map(\.phase), ["begin", "end"])
    }
}

private final class WriteIntervalRecorder {
    private let lock = NSLock()
    private var events: [(stage: WhoopQueueWriteStage, phase: String, thread: UInt64)] = []

    var begin: WhoopQueueWriteBegin {
        { [weak self] stage in
            guard let self else { return nil }
            self.add(stage, "begin")
            return { self.add(stage, "end") }
        }
    }

    private func add(_ stage: WhoopQueueWriteStage, _ phase: String) {
        lock.withLock {
            events.append((stage, phase, UInt64(pthread_mach_thread_np(pthread_self()))))
        }
    }

    func clear() { lock.withLock { events.removeAll() } }

    var snapshot: [(stage: WhoopQueueWriteStage, phase: String, thread: UInt64)] { lock.withLock { events } }
}
