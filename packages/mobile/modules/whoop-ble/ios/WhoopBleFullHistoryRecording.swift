import Foundation

enum WhoopBleFullHistoryPreference: String {
    case enabled
    case disablePending
}

/// Tracks one session-saving command on the current BLE connection.
struct WhoopBleFullHistoryRecording {
    private static let command: UInt8 = 0x69

    enum Status: String {
        case off, queued, waiting, accepted, failed
    }

    struct Request {
        let id = UUID()
        let enabled: Bool
        let frame: Data

        var sequence: UInt8 { frame[WhoopBleConstants.maverickHeaderSize + 1] }
    }

    private(set) var status: Status = .off
    private(set) var error: String?
    private(set) var pending: Request?

    func status(for preference: WhoopBleFullHistoryPreference?) -> Status {
        status == .off && preference != nil ? .queued : status
    }

    mutating func start(enabled: Bool) -> Request {
        // Revision one, then the enabled byte and three bytes of frame alignment.
        let request = Request(enabled: enabled, frame: WhoopBleFrameParser.buildCommandData(
            command: Self.command, arguments: Data([1, enabled ? 1 : 0, 0, 0, 0])
        ))
        status = .waiting
        error = nil
        pending = request
        return request
    }

    /// Returns the request on a terminal reply so the caller can commit its result.
    mutating func receive(_ frame: WhoopFrame) -> Request? {
        guard let request = pending, frame.hasFormatOneHeader,
              frame.packetType == WhoopBleConstants.packetTypeCommandResponse,
              frame.payload.count >= 9, frame.payload[2] == Self.command,
              frame.payload[3] == request.sequence else { return nil }
        let reply = frame.payload[4]
        if reply == 2 { return nil }
        if reply == 1 {
            pending = nil
            status = .accepted
        } else {
            fail("WHOOP rejected the recording change (result \(reply)).")
        }
        return request
    }

    mutating func expire(_ id: UUID) -> Bool {
        guard pending?.id == id else { return false }
        fail("WHOOP did not confirm the recording change. Reconnect and try again.")
        return true
    }

    mutating func fail(_ message: String) {
        pending = nil
        status = .failed
        error = message
    }
}
