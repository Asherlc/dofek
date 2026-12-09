import Foundation
import XCTest
@testable import WhoopBLE

final class WhoopBleFullHistoryRecordingTests: XCTestCase {
    func testOnlyMatchingTerminalResponseConfirmsRecording() throws {
        var recording = WhoopBleFullHistoryRecording()
        let request = recording.start(enabled: true)
        XCTAssertEqual(request.frame.count, 20)
        XCTAssertEqual(Array(request.frame[10..<16]), [0x69, 1, 1, 0, 0, 0])
        XCTAssertNil(try recording.receive(reply(sequence: request.sequence &+ 1, result: 1)))
        XCTAssertNil(try recording.receive(reply(sequence: request.sequence, result: 2)))
        XCTAssertEqual(recording.status, .waiting)
        XCTAssertEqual(try recording.receive(reply(sequence: request.sequence, result: 1))?.id, request.id)
        XCTAssertEqual(recording.status, .accepted)
        XCTAssertFalse(recording.expire(request.id))
    }

    func testRequestMatchesTheCapturedCommandWithItsAssignedSequence() throws {
        var recording = WhoopBleFullHistoryRecording()
        let request = recording.start(enabled: true)
        // WHOOP MG capture at 17:16:03 UTC on December 9, 2026.
        // See the format-one probe entry in docs/production-incident-baseline.md.
        let captured = Data([
            0xAA, 1, 0x0C, 0, 0, 1, 0xE7, 0x41, 0x23, 2, 0x69, 1, 1, 0, 0, 0, 0xB2, 0xBB, 0x63, 0x2F,
        ])
        var normalizedRequest = request.frame
        normalizedRequest[9] = 2
        let checksum = WhoopBleFrameParser.crc32ieee(normalizedRequest[8..<16])
        var littleEndianChecksum = checksum.littleEndian
        withUnsafeBytes(of: &littleEndianChecksum) { normalizedRequest.replaceSubrange(16..<20, with: $0) }
        XCTAssertEqual(normalizedRequest, captured)
        XCTAssertNotNil(WhoopBleFrameParser.parseFrame(request.frame))
    }

    func testRejectionAndTimeoutAreUnconfirmed() throws {
        var recording = WhoopBleFullHistoryRecording()
        let enable = recording.start(enabled: true)
        let disable = recording.start(enabled: false)
        XCTAssertFalse(recording.expire(enable.id))
        XCTAssertEqual(try recording.receive(reply(sequence: disable.sequence, result: 3))?.id, disable.id)
        XCTAssertEqual(recording.status, .failed)
        XCTAssertNotNil(recording.error)

        let retry = recording.start(enabled: false)
        XCTAssertNil(recording.error)
        XCTAssertTrue(recording.expire(retry.id))
        XCTAssertEqual(recording.status, .failed)
        XCTAssertNil(try recording.receive(reply(sequence: retry.sequence, result: 1)))
    }

    func testSavedPreferenceWaitsForReconnectBeforeWaitingForAReply() {
        var recording = WhoopBleFullHistoryRecording()
        XCTAssertEqual(recording.status(for: nil), .off)
        XCTAssertEqual(recording.status(for: .disablePending), .queued)
        _ = recording.start(enabled: true)
        XCTAssertEqual(recording.status(for: .enabled), .waiting)
        recording = WhoopBleFullHistoryRecording()
        XCTAssertEqual(recording.status(for: .enabled), .queued)
    }

    private func reply(sequence: UInt8, result: UInt8) throws -> WhoopFrame {
        // The success reply from the same capture.
        var raw = Data([
            0xAA, 1, 0x0C, 0, 1, 0, 0x27, 0x11, 0x24, 0x36, 0x69, 2, 1, 1, 0, 0, 0x0D, 0x23, 0xE8, 0x3F,
        ])
        if sequence != 2 || result != 1 {
            raw[11] = sequence
            raw[12] = result
            var crc = WhoopBleFrameParser.crc32ieee(raw[8..<16]).littleEndian
            withUnsafeBytes(of: &crc) { raw.replaceSubrange(16..<20, with: $0) }
        }
        return try XCTUnwrap(WhoopBleFrameParser.parseFrame(raw))
    }
}
