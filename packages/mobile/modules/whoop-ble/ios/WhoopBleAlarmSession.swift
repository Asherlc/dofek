import CoreBluetooth
import Foundation

/// Errors reported while programming, reading, or stopping a strap alarm.
public enum WhoopBleAlarmError: Error, LocalizedError, Sendable {
    case notReady
    case unsupportedTransport
    case invalidDate
    case operationInProgress
    case disconnected
    case timedOut(command: UInt8)
    case rejected(command: UInt8, result: UInt8)
    case invalidResponse(command: UInt8)
    case verificationFailed
    case alarmStateUnknown

    public var errorDescription: String? {
        switch self {
        case .notReady:
            "Connect to your WHOOP and wait for the command channel to become ready."
        case .unsupportedTransport:
            "Alarm control is unavailable on this WHOOP Bluetooth transport."
        case .invalidDate:
            "Choose a future alarm time the strap can represent."
        case .operationInProgress:
            "Another WHOOP alarm operation is in progress."
        case .disconnected:
            "The WHOOP disconnected during the alarm operation."
        case .timedOut(let command):
            "The WHOOP did not confirm alarm command \(command)."
        case .rejected(let command, let result):
            "The WHOOP rejected alarm command \(command) with result \(result)."
        case .invalidResponse(let command):
            "The WHOOP returned an unrecognized response to alarm command \(command)."
        case .verificationFailed:
            "The alarm state reported by the WHOOP differs from the requested state."
        case .alarmStateUnknown:
            "The WHOOP did not report a wake time. Its alarm state is unknown."
        }
    }
}

/// Owns alarm operations and subscribers for one client. Mutable state is confined to the BLE queue.
final class WhoopBleAlarmSession: @unchecked Sendable {
    private struct PendingRequest {
        let id: UUID
        let command: WhoopBleAlarmCommand
        let sequence: UInt8
        let timeout: DispatchWorkItem
        let continuation: CheckedContinuation<Data, Error>
    }

    private let manager: WhoopBleConnectionManager
    private var operationID: UUID?
    private var pendingRequest: PendingRequest?
    private var eventContinuations: [UUID: AsyncStream<WhoopBleAlarmEvent>.Continuation] = [:]

    init(connectionManager: WhoopBleConnectionManager) {
        manager = connectionManager
    }

    func setAlarm(at date: Date) async throws {
        let seconds = date.timeIntervalSince1970.rounded(.down)
        guard let epoch = UInt32(exactly: seconds), seconds > Date().timeIntervalSince1970 else {
            throw WhoopBleAlarmError.invalidDate
        }
        try await perform { id in
            _ = try await request(.set, WhoopBleAlarmProtocol.setArguments(epoch: epoch), operation: id)
            guard try await readAlarm(operation: id) == .scheduled(epoch: epoch) else {
                throw WhoopBleAlarmError.verificationFailed
            }
        }
    }

    func scheduledAlarm() async throws -> Date {
        try await perform { id in
            guard case .scheduled(let epoch) = try await readAlarm(operation: id) else {
                throw WhoopBleAlarmError.alarmStateUnknown
            }
            return Date(timeIntervalSince1970: TimeInterval(epoch))
        }
    }

    func clearScheduledAlarm() async throws {
        try await perform { id in
            let response = try await request(.clear, WhoopBleAlarmProtocol.clearArguments, operation: id)
            guard WhoopBleAlarmProtocol.isClearAcknowledgement(response) else {
                throw WhoopBleAlarmError.invalidResponse(command: WhoopBleAlarmCommand.clear.rawValue)
            }
            // The positive DISABLE response acknowledges the clear. A zero read is inconclusive.
            guard try await readAlarm(operation: id) == .unknown else {
                throw WhoopBleAlarmError.verificationFailed
            }
        }
    }

    func stopAlarmVibration() async throws {
        try await perform { id in
            let response = try await request(.stop, WhoopBleAlarmProtocol.stopArguments, operation: id)
            guard response.first == 0x01 else {
                throw WhoopBleAlarmError.invalidResponse(command: WhoopBleAlarmCommand.stop.rawValue)
            }
        }
    }

    var eventsAvailable: Bool {
        manager.syncOnBleQueue {
            manager.connectedPeripheral?.state == .connected
                && manager.whoopService?.uuid == WhoopBleConstants.maverickServiceUUID
                && manager.batteryEventCharacteristic?.isNotifying == true
        }
    }

    func events() -> AsyncStream<WhoopBleAlarmEvent> {
        let id = UUID()
        return AsyncStream(bufferingPolicy: .bufferingNewest(32)) { continuation in
            continuation.onTermination = { [weak self] _ in
                self?.manager.bleQueue.async { [weak self] in
                    self?.eventContinuations.removeValue(forKey: id)
                }
            }
            manager.syncOnBleQueue {
                eventContinuations[id] = continuation
            }
        }
    }

    func finishEvents() {
        eventContinuations.values.forEach { $0.finish() }
        eventContinuations.removeAll()
    }

    func connectionEnded() {
        operationID = nil
        finishRequest(.failure(WhoopBleAlarmError.disconnected))
    }

    func receiveEvent(_ frame: WhoopFrame) {
        guard manager.whoopService?.uuid == WhoopBleConstants.maverickServiceUUID,
              let id = manager.connectedPeripheral?.identifier,
              let event = WhoopBleAlarmEvent(frame, peripheralID: id) else { return }
        for continuation in eventContinuations.values {
            continuation.yield(event)
        }
    }

    func receiveResponse(_ frame: WhoopFrame) {
        guard let pending = pendingRequest, let reply = WhoopBleAlarmReply(frame),
              reply.command == pending.command, reply.originSequence == pending.sequence else { return }
        switch reply.result {
        case 1:
            finishRequest(.success(reply.body))
        case 2:
            break
        default:
            finishRequest(.failure(WhoopBleAlarmError.rejected(command: pending.command.rawValue, result: reply.result)))
        }
    }

    private func perform<T>(_ action: (UUID) async throws -> T) async throws -> T {
        try Task.checkCancellation()
        let id = try manager.syncOnBleQueue {
            try requireReady()
            guard operationID == nil else { throw WhoopBleAlarmError.operationInProgress }
            let id = UUID()
            operationID = id
            return id
        }
        defer {
            manager.syncOnBleQueue {
                if operationID == id { operationID = nil }
            }
        }
        return try await action(id)
    }

    private func requireReady() throws {
        guard manager.state == .ready || manager.state == .streaming,
              manager.connectedPeripheral?.state == .connected,
              manager.cmdCharacteristic != nil,
              manager.cmdResponseCharacteristic?.isNotifying == true else { throw WhoopBleAlarmError.notReady }
        guard manager.whoopService?.uuid == WhoopBleConstants.maverickServiceUUID else {
            throw WhoopBleAlarmError.unsupportedTransport
        }
    }

    private func readAlarm(operation id: UUID) async throws -> WhoopBleAlarmRead {
        let response = try await request(.read, WhoopBleAlarmProtocol.readArguments, operation: id)
        guard let schedule = WhoopBleAlarmProtocol.readSchedule(from: response) else {
            throw WhoopBleAlarmError.invalidResponse(command: WhoopBleAlarmCommand.read.rawValue)
        }
        return schedule
    }

    private func request(_ command: WhoopBleAlarmCommand, _ arguments: Data, operation operationID: UUID) async throws -> Data {
        let requestID = UUID()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                manager.syncOnBleQueue {
                    do {
                        try Task.checkCancellation()
                        guard self.operationID == operationID else { throw WhoopBleAlarmError.disconnected }
                        try requireReady()
                        startRequest(command, arguments, id: requestID, continuation: continuation)
                    } catch {
                        continuation.resume(throwing: error)
                    }
                }
            }
        } onCancel: {
            self.manager.bleQueue.async {
                self.finishRequest(.failure(CancellationError()), id: requestID)
            }
        }
    }

    private func startRequest(
        _ command: WhoopBleAlarmCommand,
        _ arguments: Data,
        id: UUID,
        continuation: CheckedContinuation<Data, Error>
    ) {
        let frame = command.frame(arguments: arguments)
        let timeout = DispatchWorkItem { [weak self] in
            self?.finishRequest(.failure(WhoopBleAlarmError.timedOut(command: command.rawValue)), id: id)
        }
        pendingRequest = PendingRequest(
            id: id, command: command, sequence: frame[WhoopBleConstants.maverickHeaderSize + 1],
            timeout: timeout, continuation: continuation
        )
        manager.bleQueue.asyncAfter(deadline: .now() + 5, execute: timeout)
        manager.writeToStrap(frame)
    }

    private func finishRequest(_ result: Result<Data, Error>, id: UUID? = nil) {
        guard let pending = pendingRequest, id == nil || pending.id == id else { return }
        pendingRequest = nil
        pending.timeout.cancel()
        pending.continuation.resume(with: result)
    }
}
