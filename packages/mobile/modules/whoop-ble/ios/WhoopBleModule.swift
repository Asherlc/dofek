import CoreBluetooth
import Darwin
import ExpoModulesCore
import Foundation
import RNSentry

/// Expo native module that connects to a WHOOP strap via CoreBluetooth
/// and streams raw IMU (accelerometer + gyroscope) data.
///
/// This is the coordinator — it wires together the connection manager,
/// sample buffer, orientation processor, and data watchdog, and exposes
/// them as Expo functions/events to the JS layer.
public class WhoopBleModule: Module {
    static let deviceErasureCutoffKey = "dofek_device_erasure_cutoff_v1"

    private let moduleQueue = DispatchQueue(label: "com.dofek.whoop-ble.module")
    internal let connectionManager = WhoopBleConnectionManager()
    internal var captureFailure: String?
    internal var captureSuspended = true
    var cleanupFailure: String?
    internal var uploader: WhoopBleBackgroundUploader {
        get throws { try WhoopBleUploadRuntime.shared() }
    }
    internal let orientationProcessor = WhoopBleOrientationProcessor()
    internal lazy var watchdog = WhoopBleDataWatchdog(queue: connectionManager.bleQueue)

    internal let frameParser = WhoopBleFrameParser()
    internal let cmdFrameParser = WhoopBleFrameParser()
    internal var lastKnownDeviceId: String?
    internal var lastKnownDeviceName: String?
    internal var lastKnownHistorySupported = false
    internal var lastKnownFullHistorySupported = false
    internal var fullHistoryRecording = WhoopBleFullHistoryRecording()
    internal var managedHistoryPeripheralId: UUID?
    internal var historyOffload = WhoopBleHistoryOffload()
    internal lazy var historyObserver = Self.makeHistoryObserver(for: self, queue: connectionManager.bleQueue)
    internal var deviceStatePublicationScheduled = false

    // MARK: - Diagnostic counters

    internal var dataNotificationCount: UInt64 = 0
    internal var cmdNotificationCount: UInt64 = 0
    internal var totalFramesParsed: UInt64 = 0
    internal var totalSamplesExtracted: UInt64 = 0
    internal var emptyExtractions: UInt64 = 0
    internal var packetTypeCounts: [UInt8: UInt64] = [:]
    internal var lastCommandResponse: String = "none"
    internal var captureDiagnostics = WhoopBleCaptureDiagnostics()

    // swiftlint:disable:next function_body_length
    public func definition() -> ModuleDefinition {
        Name("WhoopBle")

        Events("onConnectionStateChanged", "onDeviceStateChanged", "onOrientation", "onCaptureError")

        OnCreate {
            self.connectionManager.delegate = self
            self.watchdog.delegate = self
            WhoopBleUploadRuntime.prepare { [weak self] error in
                self?.connectionManager.bleQueue.async { [weak self] in self?.failCapture(error) }
            }
        }

        // MARK: - Availability

        Function("isBluetoothAvailable") { () -> Bool in
            self.connectionManager.isBluetoothAvailable
        }

        // MARK: - Discovery

        AsyncFunction("findWhoop") { (promise: Promise) in
            self.connectionManager.findWhoop { result in
                promise.resolve(result)
            }
        }

        // MARK: - Connection

        AsyncFunction("connect") { (peripheralId: String, promise: Promise) in
            self.connect(peripheralId: peripheralId, promise: promise)
        }

        // MARK: - IMU streaming

        AsyncFunction("startImuStreaming") { (promise: Promise) in
            self.connectionManager.bleQueue.async {
                if self.connectionManager.state == .streaming {
                    NSLog("[WhoopBLE] startImuStreaming: already streaming, returning success")
                    self.emitDeviceState()
                    promise.resolve(true)
                    return
                }

                guard self.connectionManager.startStreaming() else {
                    let state = self.connectionManager.state.rawValue
                    let peripheralStatus = self.connectionManager.connectedPeripheral == nil ? "nil" : "set"
                    let cmdCharStatus = self.connectionManager.cmdCharacteristic == nil ? "nil" : "set"
                    let detail = "state=\(state) peripheral=\(peripheralStatus) cmdChar=\(cmdCharStatus)"
                    NSLog("[WhoopBLE] startImuStreaming: NOT_READY (%@)", detail)
                    promise.reject("NOT_READY", "Not ready: \(detail)")
                    return
                }

                NSLog("[WhoopBLE] startImuStreaming: sending TOGGLE_IMU_MODE (0x6A)")
                self.sendImuEnableCommand()

                // Start the motion grace on a successful start; sending the command
                // is intent, not parsed IMU health.
                self.watchdog.setImuExpected(true)
                self.orientationProcessor.reset()
                self.startManagedHistoryIfEnabled()

                NSLog("[WhoopBLE] startImuStreaming: now streaming")
                self.emitDeviceState()
                promise.resolve(true)
            }
        }

        AsyncFunction("stopImuStreaming") { (promise: Promise) in
            self.connectionManager.bleQueue.async {
                self.connectionManager.stopStreaming()
                self.watchdog.setImuExpected(false)
                self.stopManagedHistory()
                if self.connectionManager.cmdCharacteristic != nil {
                    let commandData = WhoopBleFrameParser.buildCommandData(
                        command: WhoopBleConstants.commandStopRawData
                    )
                    self.connectionManager.writeToStrap(commandData)
                    self.applyFullHistoryRecording()
                }

                self.emitDeviceState()
                promise.resolve(true)
            }
        }

        // MARK: - Diagnostics

        Function("getConnectionState") { () -> String in
            self.connectionManager.syncOnBleQueue {
                self.connectionManager.state.rawValue
            }
        }

        Function("getBluetoothState") { () -> String in
            self.connectionManager.syncOnBleQueue {
                self.connectionManager.bluetoothState
            }
        }

        Function("getBufferedSampleCount") { () -> Int in
            try self.uploader.sampleCount(stream: .imu)
        }

        AsyncFunction("getDeviceSummary") { () -> [String: Any] in
            try self.deviceSummaryPayload()
        }.runOnQueue(self.moduleQueue)

        AsyncFunction("setManagedHistoryEnabled") { (peripheralId: String, enabled: Bool) in
            try self.setManagedHistoryEnabled(peripheralId: peripheralId, enabled: enabled)
        }.runOnQueue(self.moduleQueue)

        AsyncFunction("setFullHistoryRecordingEnabled") { (peripheralId: String, enabled: Bool) in
            try self.setFullHistoryRecordingEnabled(peripheralId: peripheralId, enabled: enabled)
        }.runOnQueue(self.moduleQueue)

        AsyncFunction("getDataPathStats") { () -> [String: Any] in
            try self.connectionManager.syncOnBleQueue {
                let packetTypeSummary = self.packetTypeCounts
                    .sorted(by: { $0.key < $1.key })
                    .map { String(format: "0x%02X:%llu", $0.key, $0.value) }
                    .joined(separator: ", ")

                var stats: [String: Any] = [
                    "dataNotificationCount": Int(self.dataNotificationCount),
                    "cmdNotificationCount": Int(self.cmdNotificationCount),
                    "totalFramesParsed": Int(self.totalFramesParsed),
                    "totalSamplesExtracted": Int(self.totalSamplesExtracted),
                    "emptyExtractions": Int(self.emptyExtractions),
                    "bufferOverflows": 0,
                    "packetTypes": packetTypeSummary,
                    "lastCommandResponse": self.lastCommandResponse,
                    "connectionState": self.connectionManager.state.rawValue,
                    "lastKnownDeviceId": self.lastKnownDeviceId ?? NSNull(),
                    "hasDataCharacteristic": self.connectionManager.hasDataCharacteristic,
                    "isNotifying": self.connectionManager.isNotifying,
                    "hasCmdCharacteristic": self.connectionManager.hasCmdCharacteristic,
                    "hasCmdResponseCharacteristic": self.connectionManager.hasCmdResponseCharacteristic,
                    "lastWriteError": self.connectionManager.lastWriteError ?? "none",
                    "realtimeBufferCount": try self.uploader.sampleCount(stream: .realtime),
                    "watchdogRetryCount": Int(self.watchdog.retryCount),
                    "malformedFrames": Int(self.frameParser.malformedFrameCount),
                    "malformedCmdFrames": Int(self.cmdFrameParser.malformedFrameCount),
                    "coalescedFrames": Int(self.frameParser.coalescedFrameCount),
                    "coalescedCmdFrames": Int(self.cmdFrameParser.coalescedFrameCount),
                    "buffers": try self.uploader.diagnostics(),
                    "connectionDiagnostics": self.connectionManager.connectionDiagnostics.payload,
                ]
                stats.merge(self.captureDiagnostics.payload) { _, captured in captured }
                return stats
            }
        }.runOnQueue(self.moduleQueue)

        // MARK: - Realtime HR / Optical commands

        AsyncFunction("startRealtimeHr") { (promise: Promise) in
            self.connectionManager.bleQueue.async {
                guard self.connectionManager.cmdCharacteristic != nil else {
                    promise.resolve(false)
                    return
                }
                let commandData = WhoopBleFrameParser.buildCommandData(
                    command: WhoopBleConstants.commandToggleRealtimeHr
                )
                NSLog("[WhoopBLE] sending TOGGLE_REALTIME_HR (0x03)")
                self.connectionManager.writeToStrap(commandData)
                promise.resolve(true)
            }
        }

        AsyncFunction("startOpticalMode") { (promise: Promise) in
            self.connectionManager.bleQueue.async {
                guard self.connectionManager.cmdCharacteristic != nil else {
                    promise.resolve(false)
                    return
                }
                let commandData = WhoopBleFrameParser.buildCommandData(
                    command: WhoopBleConstants.commandToggleOpticalMode
                )
                NSLog("[WhoopBLE] sending TOGGLE_OPTICAL_MODE (0x6C)")
                self.connectionManager.writeToStrap(commandData)
                promise.resolve(true)
            }
        }

        // MARK: - Durable capture and native background delivery

        AsyncFunction("configureUpload") { (context: [String: Any]) in
            guard let userId = context["userId"] as? String,
                  let serverURL = context["serverURL"] as? String,
                  let token = context["token"] as? String,
                  let headers = context["headers"] as? [String: String] else {
                throw WhoopUploadError(message: "WHOOP upload configuration is incomplete")
            }
            if let cleanupFailure = self.cleanupFailure {
                throw WhoopUploadError(
                    message: "WHOOP upload configuration is blocked because cleanup failed: \(cleanupFailure)"
                )
            }
            do {
                self.connectionManager.syncOnBleQueue {
                    self.captureSuspended = true
                    self.stopManagedHistory()
                    self.historyObserver.reset()
                }
                let bindingChanged = try self.uploader.configure(
                    userId: userId, serverURL: serverURL, token: token, headers: headers
                )
                if bindingChanged { self.dropRetainedHistorySummaries() }
                self.connectionManager.syncOnBleQueue {
                    if bindingChanged { self.fullHistoryRecording = WhoopBleFullHistoryRecording() }
                    self.captureFailure = nil
                    self.captureSuspended = false
                }
            } catch {
                SentrySDK.capture(error: error)
                throw error
            }
        }.runOnQueue(self.moduleQueue)

        AsyncFunction("flushUploads") {
            do { try self.uploader.flush() } catch {
                SentrySDK.capture(error: error)
                throw error
            }
        }.runOnQueue(self.moduleQueue)

        AsyncFunction("disableUploads") {
            try self.disableUploads()
        }.runOnQueue(self.moduleQueue)

        // MARK: - Background reconnection

        AsyncFunction("retryConnection") { (promise: Promise) in
            self.retryConnection(promise: promise)
        }

        // MARK: - Disconnect

        Function("disconnect") { [self] in
            // Observer finish and managed-history stop run inside the
            // manager's teardown operation, so an already-queued
            // notification cannot reopen an observed transfer in between.
            self.connectionManager.disconnect(
                beforeTeardown: { [weak self] in
                    guard let self else { return }
                    self.historyObserver.finish(reason: .disconnect)
                    self.stopManagedHistory()
                    self.fullHistoryRecording = WhoopBleFullHistoryRecording()
                },
                completion: { [weak self] in
                    self?.emitDeviceState()
                }
            )
        }

        AsyncFunction("purgeAccountState") { [self] (cutoffString: String, promise: Promise) in
            guard let cutoff = self.parseIsoDate(cutoffString) else {
                promise.reject(
                    "WHOOP_BLE_INVALID_ERASURE_CUTOFF",
                    "Invalid device erasure cutoff"
                )
                return
            }
            let retainedCutoff =
                (UserDefaults.standard.object(forKey: Self.deviceErasureCutoffKey) as? Date)
                .map { max($0, cutoff) } ?? cutoff
            UserDefaults.standard.set(
                retainedCutoff,
                forKey: Self.deviceErasureCutoffKey
            )

            do {
                try self.connectionManager.syncOnBleQueue {
                    self.captureSuspended = true
                    self.stopManagedHistory()
                    self.historyObserver.reset()
                    self.watchdog.stop()
                    try WhoopBleUploadRuntime.withUploaderForCleanup { uploader in
                        try uploader.purge(cutoff: retainedCutoff)
                    }
                    self.frameParser.reset()
                    self.cmdFrameParser.reset()
                    self.orientationProcessor.reset()
                    self.dataNotificationCount = 0
                    self.cmdNotificationCount = 0
                    self.totalFramesParsed = 0
                    self.totalSamplesExtracted = 0
                    self.emptyExtractions = 0
                    self.packetTypeCounts.removeAll()
                    self.lastCommandResponse = "none"
                    self.captureDiagnostics = WhoopBleCaptureDiagnostics()
                    self.lastKnownDeviceId = nil
                    self.lastKnownDeviceName = nil
                    self.lastKnownHistorySupported = false
                    self.lastKnownFullHistorySupported = false
                    self.fullHistoryRecording = WhoopBleFullHistoryRecording()
                    self.connectionManager.disconnect { [weak self] in
                        self?.connectionManager.connectionDiagnostics.clear()
                        self?.emitDeviceState()
                        promise.resolve(true)
                    }
                }
            } catch {
                self.cleanupFailure = error.localizedDescription
                SentrySDK.capture(error: error) { scope in scope.setUser(nil) }
                promise.reject("WHOOP_BLE_PURGE_FAILED", error.localizedDescription)
            }
        }.runOnQueue(self.moduleQueue)
    }

    private func connect(peripheralId: String, promise: Promise) {
        connectionManager.syncOnBleQueue {
            guard !rejectUnavailableCapture(promise) else { return }
            connectionManager.connect(peripheralId: peripheralId) { result in
                self.emitDeviceState()
                guard !self.rejectUnavailableCapture(promise) else { return }
                switch result {
                case .success(let value):
                    promise.resolve(value)
                case .failure(let error):
                    let rejection = error.rejection
                    promise.reject(rejection.code, rejection.message)
                }
            }
        }
    }

    private func retryConnection(promise: Promise) {
        connectionManager.syncOnBleQueue {
            guard !rejectUnavailableCapture(promise) else { return }
            connectionManager.retryConnection { success in
                guard !self.rejectUnavailableCapture(promise) else { return }
                promise.resolve(success)
            }
        }
    }

    /// Read capture eligibility on the BLE queue, including when a queued request settles.
    private func rejectUnavailableCapture(_ promise: Promise) -> Bool {
        if let captureFailure {
            promise.reject("WHOOP_BLE_CAPTURE_FAILED", captureFailure)
            return true
        }
        if captureSuspended {
            promise.reject(
                "WHOOP_BLE_CAPTURE_SUSPENDED",
                "WHOOP capture is suspended. Configure uploads before reconnecting."
            )
            return true
        }
        return false
    }

    private func deviceSummaryPayload() throws -> [String: Any] {
        try connectionManager.syncOnBleQueue {
            let connectedPeripheral = connectionManager.connectedPeripheral
            let rejected = connectionManager.rejectedUnsupportedPeripheral
            let peripheralId: String?
            let peripheralName: String?
            if let rejected {
                peripheralId = rejected.id.uuidString
                peripheralName = rejected.name
            } else {
                peripheralId = connectedPeripheral?.identifier.uuidString ?? lastKnownDeviceId
                peripheralName = connectedPeripheral?.name ?? lastKnownDeviceName
            }
            let battery = connectionManager.batteryStatus
            var summary: [String: Any] = [
                "id": (peripheralId as Any?) ?? NSNull(),
                "name": (peripheralName as Any?) ?? NSNull(),
                "connectionState": connectionManager.state.rawValue,
                "imuBufferedSamples": try uploader.sampleCount(stream: .imu),
                "realtimeBufferedSamples": try uploader.sampleCount(stream: .realtime),
                "battery": [
                    "percentage": (battery.percentage as Any?) ?? NSNull(),
                    "isCharging": (battery.isCharging as Any?) ?? NSNull(),
                ],
                "unsupportedDevice": connectionManager.unsupportedDevice,
            ]
            if lastKnownHistorySupported, let peripheralId, peripheralId == lastKnownDeviceId,
               let identifier = UUID(uuidString: peripheralId) {
                summary["managedHistoryEnabled"] = try uploader.isManagedHistoryEnabled(for: identifier)
            }
            if lastKnownFullHistorySupported, let peripheralId, peripheralId == lastKnownDeviceId,
               let identifier = UUID(uuidString: peripheralId) {
                let preference = try uploader.fullHistoryPreference(for: identifier)
                summary["fullHistoryRecordingEnabled"] = preference == .enabled
                summary["fullHistoryRecordingStatus"] = fullHistoryRecording.status(for: preference).rawValue
                summary["fullHistoryRecordingError"] = fullHistoryRecording.error
            }
            return summary
        }
    }

    internal func emitDeviceState() {
        do {
            let payload = try deviceSummaryPayload()
            MainThreadEventEmitter.emit(payload) { [weak self] payload in
                self?.sendEvent("onDeviceStateChanged", payload)
            }
        } catch { failCapture(error) }
    }

    /// Buffer-count changes arrive at packet rate; publish them at a bounded cadence.
    /// Lifecycle transitions continue to call `emitDeviceState()` immediately.
    internal func scheduleDeviceStatePublication() {
        guard !deviceStatePublicationScheduled else { return }
        deviceStatePublicationScheduled = true
        connectionManager.bleQueue.asyncAfter(deadline: .now() + 5) { [weak self] in
            guard let self else { return }
            self.deviceStatePublicationScheduled = false
            self.emitDeviceState()
        }
    }

    internal func failCapture(_ error: Error) {
        connectionManager.syncOnBleQueue {
            guard captureFailure == nil else { return }
            captureFailure = error.localizedDescription
            stopManagedHistory()
            fullHistoryRecording = WhoopBleFullHistoryRecording()
            historyObserver.finish(reason: .captureFailure)
            SentrySDK.capture(error: error)
            watchdog.stop()
            connectionManager.disconnect()
            MainThreadEventEmitter.emit(["message": error.localizedDescription]) { [weak self] payload in
                self?.sendEvent("onCaptureError", payload)
            }
        }
    }

    // MARK: - Activation commands

    /// Send the standard activation commands to the strap.
    /// Called on initial connect and by the watchdog on data silence.
    internal func sendActivationCommands(includeImu: Bool) {
        NSLog("[WhoopBLE] sending activation commands (includeImu=%@)", includeImu ? "true" : "false")
        connectionManager.writeToStrap(
            WhoopBleFrameParser.buildCommandData(command: WhoopBleConstants.commandToggleRealtimeHr)
        )
        connectionManager.writeToStrap(
            WhoopBleFrameParser.buildCommandData(command: WhoopBleConstants.commandToggleOpticalMode)
        )
        connectionManager.writeToStrap(
            WhoopBleFrameParser.buildCommandData(command: WhoopBleConstants.commandSendR10R11Realtime)
        )
        if includeImu { sendImuEnableCommand() }
    }

    internal func sendImuEnableCommand() {
        // The captured 0x6A payload uses revision 1 and enable 1.
        connectionManager.writeToStrap(
            WhoopBleFrameParser.buildCommandData(command: WhoopBleConstants.commandToggleImuMode)
        )
    }
}
