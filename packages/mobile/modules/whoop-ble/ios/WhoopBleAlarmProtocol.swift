import Foundation

/// A live notification from the strap's alarm or haptic motor.
public struct WhoopBleAlarmEvent: Equatable, Sendable {
    public enum Kind: UInt8, Sendable {
        case doubleTap = 14
        case scheduled = 56
        case fired = 57
        case cleared = 59
        case hapticsFired = 60
        case hapticsTerminated = 100
    }

    public let kind: Kind
    public let timestamp: Date
    public let peripheralID: UUID

    init?(_ frame: WhoopFrame, peripheralID: UUID) {
        let payload = frame.payload
        guard frame.hasFormatOneHeader, frame.packetType == WhoopBleConstants.packetTypeEvent,
              payload.count >= 16,
              let kind = Kind(rawValue: payload[payload.startIndex + 2]) else { return nil }
        self.kind = kind
        self.timestamp = Date(timeIntervalSince1970: TimeInterval(payload.readUInt32LE(at: payload.startIndex + 4)))
        self.peripheralID = peripheralID
    }
}

enum WhoopBleAlarmCommand: UInt8 {
    case set = 66
    case read = 67
    case clear = 69
    case stop = 122

    func frame(arguments: Data) -> Data {
        let commandPrefixLength = 3 // Packet type, sequence, and command number.
        let padding = (4 - (commandPrefixLength + arguments.count) % 4) % 4
        return WhoopBleFrameParser.buildCommandData(command: rawValue, arguments: arguments + Data(count: padding))
    }
}

enum WhoopBleAlarmRead: Equatable {
    case unknown
    case scheduled(epoch: UInt32)
}

enum WhoopBleAlarmProtocol {
    private static let revision: UInt8 = 4
    private static let slot: UInt8 = 1
    private static let clearRevision: UInt8 = 2

    static let readArguments = Data([revision, slot])
    static let clearArguments = Data([clearRevision, slot])
    static let stopArguments = Data([1])

    static func setArguments(epoch: UInt32) -> Data {
        let seconds = withUnsafeBytes(of: epoch.littleEndian) { Data($0) }
        // Fractional ticks, eight effects, effect-loop control, repeats, duration, and crescendo.
        let haptics = Data([0, 0, 47, 152, 0, 0, 0, 0, 0, 0, 0, 0, 7, 30, 0])
        return readArguments + seconds + haptics
    }

    static func isClearAcknowledgement(_ body: Data) -> Bool {
        body.first == clearRevision
    }

    static func readSchedule(from body: Data) -> WhoopBleAlarmRead? {
        let recordLength = 21
        let paddedLength = 23
        guard body.count == recordLength || body.count == paddedLength,
              body.starts(with: readArguments),
              body.dropFirst(recordLength).allSatisfy({ $0 == 0 }) else { return nil }
        let epoch = body.readUInt32LE(at: body.startIndex + 2)
        // The firmware uses this same record for an empty alarm and a failed storage read.
        return epoch == 0 ? .unknown : .scheduled(epoch: epoch)
    }
}

struct WhoopBleAlarmReply {
    let command: WhoopBleAlarmCommand
    let originSequence: UInt8
    let result: UInt8
    let body: Data

    init?(_ frame: WhoopFrame) {
        let payload = frame.payload
        let start = payload.startIndex
        let prefixLength = 5
        let checksumLength = 4
        guard frame.hasFormatOneHeader, frame.packetType == WhoopBleConstants.packetTypeCommandResponse,
              payload.count >= prefixLength + checksumLength,
              let command = WhoopBleAlarmCommand(rawValue: payload[start + 2]) else { return nil }
        self.command = command
        self.originSequence = payload[start + 3]
        self.result = payload[start + 4]
        self.body = Data(payload.dropFirst(prefixLength).dropLast(checksumLength))
    }
}
