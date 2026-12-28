import CoreBluetooth
import Foundation

/// A WHOOP strap discovered over Bluetooth.
public struct WhoopDevice: Hashable, Sendable {
    public let id: UUID
    public let name: String?

    public init(id: UUID, name: String?) {
        self.id = id
        self.name = name
    }
}

/// The current WHOOP connection lifecycle state.
public enum WhoopBleClientState: String, Sendable {
    case idle
    case scanning
    case connecting
    case discoveringServices
    case subscribing
    case ready
    case streaming

    init(_ state: ConnectionState) {
        switch state {
        case .idle:
            self = .idle
        case .scanning:
            self = .scanning
        case .connecting, .disconnecting:
            self = .connecting
        case .discoveringServices:
            self = .discoveringServices
        case .subscribing:
            self = .subscribing
        case .ready:
            self = .ready
        case .streaming:
            self = .streaming
        }
    }
}

/// Native Swift interface to the reverse-engineered WHOOP BLE protocol.
///
/// Subscribe to the sample streams before starting the corresponding stream so
/// no samples are missed.
public final class WhoopBleClient: @unchecked Sendable {
    private let connectionManager: WhoopBleConnectionManager
    private let alarms: WhoopBleAlarmSession
    private let frameParser = WhoopBleFrameParser()
    private let commandFrameParser = WhoopBleFrameParser()
    private let watchdog: WhoopBleDataWatchdog
    private var captureDiagnostics = WhoopBleCaptureDiagnostics()

    private var realtimeContinuations:
        [UUID: AsyncStream<WhoopRealtimeDataSample>.Continuation] = [:]
    private var imuContinuations:
        [UUID: AsyncStream<WhoopImuSample>.Continuation] = [:]
    private var isRealtimeStreaming = false
    private var isImuStreaming = false

    public convenience init() {
        let manager = WhoopBleConnectionManager()
        self.init(connectionManager: manager, watchdog: WhoopBleDataWatchdog(queue: manager.bleQueue))
    }

    init(connectionManager: WhoopBleConnectionManager, watchdog: WhoopBleDataWatchdog) {
        self.connectionManager = connectionManager
        self.watchdog = watchdog
        alarms = WhoopBleAlarmSession(connectionManager: connectionManager)
        connectionManager.delegate = self
        watchdog.delegate = self
    }

    deinit {
        connectionManager.syncOnBleQueue {
            watchdog.stop()
            alarms.finishEvents()
            realtimeContinuations.values.forEach { $0.finish() }
            imuContinuations.values.forEach { $0.finish() }
        }
    }

    public var state: WhoopBleClientState {
        connectionManager.syncOnBleQueue {
            WhoopBleClientState(connectionManager.state)
        }
    }

    public var bluetoothState: String {
        connectionManager.syncOnBleQueue {
            connectionManager.bluetoothState
        }
    }

    public var isBluetoothAvailable: Bool {
        connectionManager.syncOnBleQueue {
            connectionManager.isBluetoothAvailable
        }
    }

    /// Metadata-only live and historical IMU counts with source and receipt bounds.
    public var captureKindSummary: [String: Any] {
        connectionManager.syncOnBleQueue {
            captureDiagnostics.captureKindSummary
        }
    }

    /// Finds a connected or nearby WHOOP strap.
    public func discover() async -> WhoopDevice? {
        await withCheckedContinuation { continuation in
            connectionManager.findWhoop { result in
                guard
                    let identifier = result?["id"] as? String,
                    let id = UUID(uuidString: identifier)
                else {
                    continuation.resume(returning: nil)
                    return
                }

                continuation.resume(returning: WhoopDevice(
                    id: id,
                    name: result?["name"] as? String
                ))
            }
        }
    }

    /// Connects to a device returned by ``discover()``.
    public func connect(to device: WhoopDevice) async throws {
        try await withCheckedThrowingContinuation { continuation in
            connectionManager.connect(peripheralId: device.id.uuidString) { result in
                switch result {
                case .success:
                    continuation.resume()
                case .failure(let error):
                    continuation.resume(throwing: Self.publicError(from: error))
                }
            }
        }
    }

    /// Disconnects and disables automatic reconnection.
    public func disconnect() {
        connectionManager.syncOnBleQueue {
            isRealtimeStreaming = false
            isImuStreaming = false
            alarms.connectionEnded()
            watchdog.stop()
            publishCaptureKindSummary()
            frameParser.reset()
            commandFrameParser.reset()
        }
        connectionManager.disconnect()
    }

    /// Returns a stream of parsed realtime heart-beat, orientation, and optical samples.
    public func realtimeSamples() -> AsyncStream<WhoopRealtimeDataSample> {
        let id = UUID()
        return AsyncStream { [weak self] continuation in
            guard let self else {
                continuation.finish()
                return
            }
            continuation.onTermination = { [weak self] _ in
                self?.connectionManager.bleQueue.async { [weak self] in
                    self?.realtimeContinuations.removeValue(forKey: id)
                }
            }
            connectionManager.syncOnBleQueue {
                self.realtimeContinuations[id] = continuation
            }
        }
    }

    /// Returns a stream of parsed accelerometer and gyroscope samples.
    public func imuSamples() -> AsyncStream<WhoopImuSample> {
        let id = UUID()
        return AsyncStream { [weak self] continuation in
            guard let self else {
                continuation.finish()
                return
            }
            continuation.onTermination = { [weak self] _ in
                self?.connectionManager.bleQueue.async { [weak self] in
                    self?.imuContinuations.removeValue(forKey: id)
                }
            }
            connectionManager.syncOnBleQueue {
                self.imuContinuations[id] = continuation
            }
        }
    }

    /// Starts WHOOP realtime heart-beat, orientation, and optical notifications.
    public func startRealtimeStreaming() async throws {
        try await performOnBleQueue { [self] in
            guard self.connectionManager.cmdCharacteristic != nil else {
                throw WhoopBleError.notReady(
                    state: WhoopBleClientState(self.connectionManager.state)
                )
            }
            guard !self.isRealtimeStreaming else { return }

            self.sendActivationCommands(includeImu: false)
            self.isRealtimeStreaming = true
            self.watchdog.start()
        }
    }

    /// Starts WHOOP accelerometer and gyroscope notifications.
    public func startImuStreaming() async throws {
        try await performOnBleQueue { [self] in
            guard self.connectionManager.cmdCharacteristic != nil else {
                throw WhoopBleError.notReady(
                    state: WhoopBleClientState(self.connectionManager.state)
                )
            }
            guard !self.isImuStreaming else { return }
            guard self.connectionManager.startStreaming() else {
                throw WhoopBleError.notReady(
                    state: WhoopBleClientState(self.connectionManager.state)
                )
            }

            if !self.isRealtimeStreaming {
                self.sendActivationCommands(includeImu: false)
                self.isRealtimeStreaming = true
            }
            self.sendCommand(WhoopBleConstants.commandToggleImuMode)
            self.isImuStreaming = true
            self.captureDiagnostics.resetCaptureKind()
            self.frameParser.reset()
            self.watchdog.start()
            self.watchdog.setImuExpected(true)
        }
    }

    /// Stops active realtime and IMU streams while keeping the strap connected.
    public func stopStreaming() async {
        await withCheckedContinuation { continuation in
            connectionManager.bleQueue.async { [self] in
                if connectionManager.cmdCharacteristic != nil {
                    if isImuStreaming {
                        sendCommand(WhoopBleConstants.commandStopRawData)
                    }
                    if isRealtimeStreaming {
                        sendCommand(WhoopBleConstants.commandToggleRealtimeHr)
                        sendCommand(WhoopBleConstants.commandToggleOpticalMode)
                    }
                }

                isRealtimeStreaming = false
                isImuStreaming = false
                connectionManager.stopStreaming()
                watchdog.stop()
                frameParser.reset()
                continuation.resume()
            }
        }
    }

    private func performOnBleQueue(
        _ operation: @escaping @Sendable () throws -> Void
    ) async throws {
        try await withCheckedThrowingContinuation { continuation in
            connectionManager.bleQueue.async {
                do {
                    try operation()
                    continuation.resume()
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private func sendActivationCommands(includeImu: Bool) {
        sendCommand(WhoopBleConstants.commandToggleRealtimeHr)
        sendCommand(WhoopBleConstants.commandToggleOpticalMode)
        sendCommand(WhoopBleConstants.commandSendR10R11Realtime)
        if includeImu { sendCommand(WhoopBleConstants.commandToggleImuMode) }
    }

    private func sendCommand(_ command: UInt8) {
        connectionManager.writeToStrap(WhoopBleFrameParser.buildCommandData(command: command))
    }

    private static func publicError(from error: WhoopBleConnectionError) -> WhoopBleError {
        switch error {
        case .invalidPeripheralId(let identifier):
            .connectionFailed("The device identifier \(identifier) is invalid.")
        case .peripheralNotFound(let identifier):
            UUID(uuidString: identifier).map { .deviceNotFound(id: $0) }
                ?? .connectionFailed("The device identifier \(identifier) is invalid.")
        case .timeout:
            .connectionTimedOut
        case .serviceDiscoveryFailed(let detail):
            .serviceDiscoveryFailed(detail)
        case .characteristicDiscoveryFailed(let detail):
            .characteristicDiscoveryFailed(detail)
        case .serviceNotFound:
            .serviceNotFound
        case .characteristicsNotFound:
            .characteristicsNotFound
        case .notificationSubscriptionFailed(let detail):
            .notificationSubscriptionFailed(detail)
        case .coreBluetoothTimeout(let detail):
            .disconnected(detail)
        case .cancelled:
            .disconnected(nil)
        case .disconnected(let detail):
            .disconnected(detail)
        }
    }
}

extension WhoopBleClient {
    /// Programs one wake instant on the connected WHOOP 5.0 or MG and verifies it by reading the slot back.
    public func setAlarm(at date: Date) async throws {
        try await alarms.setAlarm(at: date)
    }

    /// Reads the programmed wake instant. A zero-time reply throws `WhoopBleAlarmError.alarmStateUnknown`.
    public func scheduledAlarm() async throws -> Date {
        try await alarms.scheduledAlarm()
    }

    /// Clears the client’s slot and awaits the strap’s acknowledgement.
    /// A wake time still reported after the acknowledgement causes verification to fail.
    public func clearScheduledAlarm() async throws {
        try await alarms.clearScheduledAlarm()
    }

    /// Stops the strap's active vibration.
    public func stopAlarmVibration() async throws {
        try await alarms.stopAlarmVibration()
    }

    /// Reports whether the connected alarm event channel is currently notifying.
    public var alarmEventsAvailable: Bool { alarms.eventsAvailable }

    /// Receives live alarm and double-tap events. Check `alarmEventsAvailable` for subscription status.
    public func alarmEvents() -> AsyncStream<WhoopBleAlarmEvent> {
        alarms.events()
    }
}

extension WhoopBleClient: WhoopBleConnectionManagerDelegate {
    func connectionManagerDidSelectPeripheral(_: WhoopBleConnectionManager) {
        alarms.connectionEnded()
        commandFrameParser.reset()
    }

    func connectionManagerDidBecomeReady(
        _ manager: WhoopBleConnectionManager,
        peripheral _: any WhoopBlePeripheralConnection,
        cmdCharacteristic _: CBCharacteristic,
        wasStreaming: Bool
    ) {
        captureDiagnostics.resetCaptureKind()
        if wasStreaming || isImuStreaming {
            sendActivationCommands(includeImu: true)
            _ = manager.startStreaming()
            isRealtimeStreaming = true
            isImuStreaming = true
            watchdog.start()
            watchdog.setImuExpected(true)
        } else if isRealtimeStreaming {
            sendActivationCommands(includeImu: false)
            watchdog.start()
        }
    }

    func connectionManagerDidDisconnect(
        _: WhoopBleConnectionManager,
        peripheralId _: String,
        error _: Error?
    ) {
        watchdog.stop()
        alarms.connectionEnded()
        publishCaptureKindSummary()
        frameParser.reset()
        commandFrameParser.reset()
    }

    func connectionManager(
        _: WhoopBleConnectionManager,
        didReceiveData data: Data
    ) {
        watchdog.recordDataReceived()
        let receivedAt = Date()

        for frame in frameParser.feed(data) {
            if isImuStreaming {
                let samples = WhoopBleFrameParser.extractImuSamples(from: frame)
                captureDiagnostics.recordImuFrame(frame, samples: samples, receivedAt: receivedAt)
                if !samples.isEmpty, !frame.isHistoricalImuPacket {
                    watchdog.recordImuReceived()
                }
                for sample in samples {
                    for continuation in imuContinuations.values {
                        continuation.yield(sample)
                    }
                }
            }

            if isRealtimeStreaming,
               let sample = WhoopBleFrameParser.extractRealtimeData(from: frame) {
                for continuation in realtimeContinuations.values {
                    continuation.yield(sample)
                }
            }
        }
    }

    private func publishCaptureKindSummary() {
        guard !captureDiagnostics.captureKindSummaryPublished else { return }
        connectionManager.recordConnectionEvent(
            "capture_kind_summary",
            reason: "disconnect",
            captureSummary: captureDiagnostics.captureKindSummary
        )
        captureDiagnostics.markCaptureKindSummaryPublished()
    }

    func connectionManager(_: WhoopBleConnectionManager, didReceiveCommandResponse data: Data) {
        for frame in commandFrameParser.feed(data) {
            alarms.receiveResponse(frame)
        }
    }

    func connectionManager(_: WhoopBleConnectionManager, didReceiveEventFrame frame: WhoopFrame) {
        alarms.receiveEvent(frame)
    }
}

extension WhoopBleClient: WhoopBleDataWatchdogDelegate {
    func watchdogDidDetectSilence(_: WhoopBleDataWatchdog, retryCount _: UInt64, reason: WhoopBleDataWatchdogSilenceReason) {
        guard connectionManager.cmdCharacteristic != nil else {
            watchdog.stop()
            return
        }
        switch reason {
        case .noData:
            sendActivationCommands(includeImu: isImuStreaming)
        case .imuOnly:
            guard isImuStreaming else { return }
            sendCommand(WhoopBleConstants.commandToggleImuMode)
        }
    }
}
