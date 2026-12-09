import Foundation

/// What the offload protocol itself observed, independent of why an observation
/// window ended. `unresolved` never means "no retained history".
enum WhoopBleReplayTerminalStatus: String {
    case unresolved
    case completed
    case failed
}

/// One format-1 history offload on the current BLE link. Feed data frames only
/// after the notification's capture writes have returned successfully.
struct WhoopBleHistoryOffload {
    typealias Send = (UInt8, Data) -> UInt8?

    /// A metadata frame that passes the same length checks `receiveMetadata`
    /// applies before acting on it. Classification only; it sends nothing.
    enum MetadataMarker {
        case start
        case end
        case complete
    }

    static func validatedMetadataMarker(for frame: WhoopFrame) -> MetadataMarker? {
        guard frame.packetType == WhoopBleConstants.packetTypeMetadata,
              frame.hasFormatOneHeader, frame.payload.count >= 7 else { return nil }
        switch frame.payload[2] {
        case 1: return frame.payload.count == 44 ? .start : nil
        case 2: return frame.payload.count == 28 ? .end : nil
        case 3: return .complete
        default: return nil
        }
    }

    private enum Phase {
        case idle
        case range(UInt8)
        case request(UInt8)
        case betweenChunks
        case chunk(frameCount: UInt32, lastRecordIndex: UInt32?)
        case acknowledging(UInt8, token: Data)
        case stopped
    }

    private var phase = Phase.idle
    private var lastAcknowledgedToken: Data?
    private var sawHistoryStart = false

    /// `GET_DATA_RANGE (0x22)` was sent by this offload. A passive WHOOP history
    /// transfer does not set it, so passive traffic is never a failed managed replay.
    private(set) var didQueryRange = false
    /// `SEND_HISTORICAL_DATA (0x16)` was sent by this offload. This is the actual
    /// history request, distinct from the preliminary range query.
    private(set) var didRequestHistory = false
    private(set) var terminalStatus: WhoopBleReplayTerminalStatus = .unresolved

    mutating func reset() {
        phase = .idle
        lastAcknowledgedToken = nil
        sawHistoryStart = false
        didQueryRange = false
        didRequestHistory = false
        terminalStatus = .unresolved
    }
    /// External cancellation or passive traffic. It never turns an unobserved
    /// attempt into a failure or rewrites an already observed terminal status.
    mutating func stop() { phase = .stopped }

    /// A known protocol failure of an attempt Dofek actually started.
    private mutating func fail() {
        if case .stopped = phase { return }
        if didQueryRange, terminalStatus == .unresolved { terminalStatus = .failed }
        phase = .stopped
    }

    mutating func start(send: Send) {
        guard case .idle = phase else { return }
        guard let sequence = send(WhoopBleConstants.commandGetDataRange, Data([0])) else {
            stop()
            return
        }
        didQueryRange = true
        phase = .range(sequence)
    }

    mutating func receiveCommandResponse(_ frame: WhoopFrame, send: Send) {
        guard frame.hasFormatOneHeader, frame.packetType == WhoopBleConstants.packetTypeCommandResponse,
              frame.payload.count >= 9 else { return }
        let command = frame.payload[2]
        let sequence = frame.payload[3]
        let result = frame.payload[4]

        switch (phase, command) {
        case (.range(let expected), WhoopBleConstants.commandGetDataRange) where sequence == expected:
            if result == 2 { return }
            // The complete range response in the iOS capture has revision 1 and a 76-byte payload including CRC.
            guard result == 1, frame.payload.count == 76, frame.payload[5] == 1 else { fail(); return }
            guard let sequence = send(WhoopBleConstants.commandSendHistoricalData, Data([0])) else {
                stop()
                return
            }
            didRequestHistory = true
            phase = .request(sequence)
        case (.request(let expected), WhoopBleConstants.commandSendHistoricalData) where sequence == expected:
            if result == 2 { return }
            guard result == 1, frame.payload.count == 12 else { fail(); return }
            phase = .betweenChunks
        case (.acknowledging(let expected, let token), WhoopBleConstants.commandHistoricalDataResult) where sequence == expected:
            if result == 2 { return }
            guard result == 1, frame.payload.count == 12 else { fail(); return }
            lastAcknowledgedToken = token
            phase = .betweenChunks
        case (_, WhoopBleConstants.commandSendHistoricalData), (_, WhoopBleConstants.commandHistoricalDataResult):
            // The response belongs to an offload Dofek didn't start or acknowledge.
            // Passive traffic is not a failure of a managed replay.
            stop()
        default:
            break
        }
    }

    mutating func receiveCommittedFrame(_ frame: WhoopFrame, historicalRecordRetained: Bool, send: Send) {
        switch frame.packetType {
        case WhoopBleConstants.packetTypeMetadata:
            guard frame.hasFormatOneHeader else { fail(); return }
            receiveMetadata(frame, send: send)
        case WhoopBleConstants.packetTypeHistoricalData:
            guard frame.hasFormatOneHeader, historicalRecordRetained,
                  frame.payload.count >= 11, case .chunk(let count, let previousIndex) = phase else {
                fail()
                return
            }
            let index = frame.payload.readUInt32LE(at: 3)
            if let previousIndex {
                let advance = index &- previousIndex
                guard advance > 0, advance <= UInt32.max / 2 else { fail(); return }
            }
            phase = .chunk(frameCount: count + 1, lastRecordIndex: index)
        case WhoopBleConstants.packetTypeHistoricalIMU:
            // A passive 0x34 arrival vetoes managed history; it is not a protocol failure.
            stop()
        case WhoopBleConstants.packetTypeEvent, WhoopBleConstants.packetTypeConsole:
            // These are also included in the captured HISTORY_END packet count.
            if case .chunk(let count, let previousIndex) = phase {
                guard frame.hasFormatOneHeader else { fail(); return }
                phase = .chunk(frameCount: count + 1, lastRecordIndex: previousIndex)
            }
        default:
            break
        }
    }

    private mutating func receiveMetadata(_ frame: WhoopFrame, send: Send) {
        // The same validated marker the history observer classifies with, so
        // observed and managed handling cannot drift. Frames the marker
        // rejects (short payload, wrong start/end length, unknown kind) fail
        // here exactly as the previous inline guards did.
        guard let marker = Self.validatedMetadataMarker(for: frame) else { fail(); return }
        switch marker {
        case .start:
            sawHistoryStart = true
            guard case .betweenChunks = phase else { fail(); return }
            phase = .chunk(frameCount: 0, lastRecordIndex: nil)
        case .end:
            acknowledgeEnd(frame.payload, send: send)
        case .complete:
            // HISTORY_COMPLETE is a wire-level end signal, not a capture guarantee.
            if sawHistoryStart, terminalStatus == .unresolved { terminalStatus = .completed }
            stop()
        }
    }

    private mutating func acknowledgeEnd(_ payload: Data, send: Send) {
        // `WhoopFrame.payload` includes four CRC bytes after the actual fields.
        guard payload.count == 28 else { fail(); return }
        let token = payload.subdata(in: 13..<21)
        if token == lastAcknowledgedToken { return }
        let cursor = token.readUInt32LE(at: 0)
        let specialCursor = [0xFFFFFFFF, 0xFEFEFEFE, 0xFDFDFDFD].contains(cursor)
        let reportedCount = payload.readUInt32LE(at: 9)
        switch phase {
        case .acknowledging(_, let previousToken) where token == previousToken:
            return
        case .chunk(let count, _) where count > 0 && count == reportedCount:
            // Empty history and special cursor controls never require a normal trim acknowledgment.
            guard !specialCursor,
                  let sequence = send(WhoopBleConstants.commandHistoricalDataResult, Data([1]) + token) else {
                stop()
                return
            }
            phase = .acknowledging(sequence, token: token)
        case .chunk(let count, _) where count == 0 && count == reportedCount && token.allSatisfy({ $0 == 0xFF }):
            // Known empty-history terminal: no trim ACK; the wire replay did complete.
            terminalStatus = .completed
            stop()
        default:
            fail()
        }
    }
}
