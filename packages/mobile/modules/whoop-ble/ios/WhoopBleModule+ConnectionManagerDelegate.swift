import CoreBluetooth
import Foundation

// MARK: - WhoopBleConnectionManagerDelegate

private struct WhoopNotificationSamples {
    var imu: [WhoopImuSample] = []
    var receivedLiveImu = false
    var realtime: [WhoopRealtimeDataSample] = []
    var records: [WhoopBleSensorRecord] = []
    var retainedHistoricalFrames = IndexSet()
    var historicalImuIndices = IndexSet()
}

extension WhoopBleModule: WhoopBleConnectionManagerDelegate {
    func connectionManagerDidSelectPeripheral(_: WhoopBleConnectionManager) {
        historyObserver.finish(reason: .replacement)
        frameParser.reset()
        cmdFrameParser.reset()
        managedHistoryPeripheralId = nil
        historyOffload.reset()
        fullHistoryRecording = WhoopBleFullHistoryRecording()
    }

    func connectionManagerDidBecomeReady(
        _ manager: WhoopBleConnectionManager,
        peripheral: any WhoopBlePeripheralConnection,
        cmdCharacteristic: CBCharacteristic,
        wasStreaming: Bool
    ) {
        let service = cmdCharacteristic.service?.uuid
        let supportsManagedHistory = manager.hasCmdResponseCharacteristic && (
            service == WhoopBleConstants.maverickServiceUUID || service == WhoopBleConstants.puffinServiceUUID
        )
        publishReadyConnection(
            peripheralId: peripheral.identifier.uuidString,
            peripheralName: peripheral.name,
            wasStreaming: wasStreaming,
            supportsManagedHistory: supportsManagedHistory,
            supportsFullHistory: manager.hasCmdResponseCharacteristic && service == WhoopBleConstants.maverickServiceUUID
        )
    }

    /// Publish and activate notification readiness on the connection manager's BLE queue.
    func publishReadyConnection(
        peripheralId: String, peripheralName: String?, wasStreaming: Bool, supportsManagedHistory: Bool = false,
        supportsFullHistory: Bool = false
    ) {
        guard !captureSuspended, captureFailure == nil else {
            connectionManager.disconnect()
            return
        }
        lastKnownDeviceId = peripheralId
        lastKnownDeviceName = peripheralName
        lastKnownHistorySupported = supportsManagedHistory
        lastKnownFullHistorySupported = supportsFullHistory
        if supportsManagedHistory, let identifier = UUID(uuidString: peripheralId) {
            do {
                if try uploader.isManagedHistoryEnabled(for: identifier) { managedHistoryPeripheralId = identifier }
            } catch {
                failCapture(error)
                return
            }
        }
        captureDiagnostics.resetCaptureKind()
        emitDeviceState()
        guard !captureSuspended, captureFailure == nil else { return }
        MainThreadEventEmitter.emit([
            "state": "connected",
            "peripheralId": peripheralId,
        ]) { [weak self] payload in
            self?.sendEvent("onConnectionStateChanged", payload)
        }
        sendActivationCommands(includeImu: false)
        watchdog.start()

        WhoopBleStreamRestorer.restoreIfNeeded(
            wasStreaming: wasStreaming,
            startStreaming: connectionManager.startStreaming,
            activateImu: sendImuEnableCommand,
            emitDeviceState: { [self] in
                emitDeviceState()
            }
        )
        if connectionManager.state == .streaming {
            // A restored stream restarts the motion grace; raw bytes alone do not.
            watchdog.setImuExpected(true)
        }
        applyFullHistoryRecording()
        if fullHistoryRecording.status == .waiting { emitDeviceState() }
        if wasStreaming {
            startManagedHistoryIfEnabled()
            historyObserver.begin(
                managedHistorySupported: supportsManagedHistory,
                managedHistoryEnabled: managedHistoryPeripheralId != nil
            ) { [weak self] in
                guard let self else { return (false, .unresolved) }
                return (self.historyOffload.didRequestHistory, self.historyOffload.terminalStatus)
            }
        }
    }

    func connectionManagerDidDisconnect(
        _ manager: WhoopBleConnectionManager,
        peripheralId: String,
        error: Error?
    ) {
        watchdog.stop()
        stopManagedHistory()
        fullHistoryRecording = WhoopBleFullHistoryRecording()
        historyObserver.finish(reason: .disconnect)
        publishCaptureKindSummary()
        frameParser.reset()
        cmdFrameParser.reset()

        MainThreadEventEmitter.emit([
            "state": "disconnected",
            "peripheralId": peripheralId,
            "error": error?.localizedDescription,
        ]) { [weak self] payload in
            self?.sendEvent("onConnectionStateChanged", payload)
        }
        emitDeviceState()
    }

    func connectionManager(_: WhoopBleConnectionManager, didUpdateBatteryStatus _: WhoopBleBatteryStatus) {
        emitDeviceState()
    }

    func connectionManager(_: WhoopBleConnectionManager, didUpdateUnsupportedDevice _: Bool) {
        emitDeviceState()
    }

    func deviceSummaryPayload() throws -> [String: Any] {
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

    func connectionManager(
        _ manager: WhoopBleConnectionManager,
        didReceiveData data: Data
    ) {
        let receivedAt = Date()
        historyObserver.closeIfExpired()
        guard !captureSuspended, captureFailure == nil else {
            // A restored link can deliver data before the outbox is ready.
            // It may already have a history transfer we couldn't observe.
            historyOffload.stop()
            return
        }
        guard let deviceId = manager.connectedPeripheral?.identifier.uuidString else { return }

        dataNotificationCount += 1
        captureDiagnostics.recordNotification()
        watchdog.recordDataReceived()

        let malformedBeforeFeed = frameParser.malformedFrameCount
        let frames = frameParser.feed(data)
        if frameParser.malformedFrameCount != malformedBeforeFeed { stopManagedHistory() }
        totalFramesParsed += UInt64(frames.count)

        var deviceInfo = manager.deviceInfo
        if let name = manager.connectedPeripheral?.name, !name.isEmpty { deviceInfo["name"] = String(name.prefix(200)) }
        let batch = collectNotificationSamples(frames, deviceInfo: deviceInfo, receivedAt: receivedAt)
        if batch.receivedLiveImu { watchdog.recordImuReceived() }
        captureDiagnostics.recordParsed(
            imuCount: batch.imu.count - batch.historicalImuIndices.count, realtimeSamples: batch.realtime
        )

        do {
            try persistSamples(
                deviceId: deviceId, imu: batch.imu, realtime: batch.realtime,
                records: batch.records, historicalImuIndices: batch.historicalImuIndices
            )
        } catch {
            failCapture(error)
            return
        }

        for (index, frame) in frames.enumerated() {
            historyOffload.receiveCommittedFrame(
                frame, historicalRecordRetained: batch.retainedHistoricalFrames.contains(index),
                send: sendHistoryCommand
            )
        }
        // Persistence and this notification's whole frame loop have run, so a
        // wire-completed observed transfer counts same-notification appends.
        historyObserver.closeOnWireCompletionIfObserved()
        startManagedHistoryIfEnabled()
    }

    /// One serialization pass: each parsed frame is classified once, keeping the
    /// existing index identity into the array later staged in the durable inbox.
    private func collectNotificationSamples(
        _ frames: [WhoopFrame], deviceInfo: [String: String], receivedAt: Date
    ) -> WhoopNotificationSamples {
        var batch = WhoopNotificationSamples()
        for (index, frame) in frames.enumerated() {
            let isBiometricR18 = WhoopBleSensorRecord.hasCapturedR18Layout(frame)
            let sensorRecord = WhoopBleSensorRecord.serialize(
                frame: frame, deviceInfo: deviceInfo, receivedAt: receivedAt
            )
            if let sensorRecord {
                batch.records.append(sensorRecord)
                if WhoopBleSensorRecord.hasCapturedHistoricalLayout(frame) { batch.retainedHistoricalFrames.insert(index) }
            }
            packetTypeCounts[frame.packetType, default: 0] += 1
            if packetTypeCounts[frame.packetType] == 1 {
                NSLog(
                    "[WhoopBLE] first packet of type 0x%02X (record=%d, payload=%d bytes)",
                    frame.packetType,
                    frame.recordType,
                    frame.payload.count
                )
            }

            let samples = WhoopBleFrameParser.extractImuSamples(from: frame)
            captureDiagnostics.recordImuFrame(frame, samples: samples, receivedAt: receivedAt)
            if !samples.isEmpty, !frame.isHistoricalImuPacket {
                batch.receivedLiveImu = true
            }

            let imuStart = batch.imu.count
            batch.imu.append(contentsOf: samples)
            // Observe before selecting historical indices: a late valid frame can
            // open an observed-transfer window, and its decoded IMU must then be
            // durably queued and counted like reconnect-window traffic.
            historyObserver.recordObservedFrame(
                frame,
                isBiometricR18: isBiometricR18,
                // The serialized record's existing source time; the observer
                // gates bounds on positive source seconds.
                r18SourceTime: isBiometricR18 ? sensorRecord?.sourceTime : nil,
                historicalImuSamples: samples,
                context: WhoopBleHistoryObservationContext(
                    managedHistorySupported: lastKnownHistorySupported,
                    managedHistoryEnabled: managedHistoryPeripheralId != nil,
                    receivedAt: receivedAt,
                    status: { [weak self] in
                        guard let self else { return (false, .unresolved) }
                        return (self.historyOffload.didRequestHistory, self.historyOffload.terminalStatus)
                    }
                )
            )
            if frame.isHistoricalImuPacket, !samples.isEmpty {
                batch.historicalImuIndices.insert(integersIn: imuStart..<(imuStart + samples.count))
            }
            if let realtimeData = WhoopBleFrameParser.extractRealtimeData(from: frame) {
                batch.realtime.append(realtimeData)
            }
        }
        return batch
    }

    private func persistSamples(
        deviceId: String, imu: [WhoopImuSample], realtime: [WhoopRealtimeDataSample],
        records: [WhoopBleSensorRecord], historicalImuIndices: IndexSet
    ) throws {
        guard !imu.isEmpty || !realtime.isEmpty || !records.isEmpty else {
            emptyExtractions += 1
            return
        }
        totalSamplesExtracted += UInt64(imu.count)
        if historicalImuIndices.isEmpty {
            publishOrientation(imu)
        } else if historicalImuIndices.count < imu.count {
            publishOrientation(imu.enumerated().compactMap { index, sample in
                historicalImuIndices.contains(index) ? nil : sample
            })
        }
        let historicalResult = try uploader.append(deviceId: deviceId, samplesByStream: [
            .realtime: WhoopBleSampleSerializer.realtime(realtime),
            .imu: WhoopBleSampleSerializer.imu(imu),
        ], sensorRecords: records, historicalImuIndices: historicalImuIndices)
        historyObserver.recordAppend(historicalResult)
        scheduleDeviceStatePublication()
    }

    private func publishOrientation(_ samples: [WhoopImuSample]) {
        orientationProcessor.processSamples(samples) { [weak self] quaternion, euler in
            MainThreadEventEmitter.emit([
                "w": quaternion.w,
                "x": quaternion.x,
                "y": quaternion.y,
                "z": quaternion.z,
                "roll": euler.roll,
                "pitch": euler.pitch,
                "yaw": euler.yaw,
            ]) { payload in
                self?.sendEvent("onOrientation", payload)
            }
        }
    }

    func connectionManager(
        _ manager: WhoopBleConnectionManager,
        didReceiveCommandResponse data: Data
    ) {
        historyObserver.closeIfExpired()
        cmdNotificationCount += 1

        let frames = cmdFrameParser.feed(data)
        for frame in frames {
            receiveFullHistoryRecordingReply(frame)
            if !captureSuspended, captureFailure == nil {
                historyOffload.receiveCommandResponse(frame, send: sendHistoryCommand)
            } else {
                historyOffload.stop()
            }
            let responseHex = String(format: "0x%02X", frame.packetType)

            if frame.payload.count >= 3 {
                let commandByte = frame.payload[frame.payload.startIndex + 2]
                let commandHex = String(format: "0x%02X", commandByte)

                if frame.payload.count >= 5 {
                    let statusByte = frame.payload[frame.payload.startIndex + 3]
                    let statusHex = String(format: "0x%02X", statusByte)
                    lastCommandResponse = "\(responseHex) cmd=\(commandHex) status=\(statusHex)"
                    NSLog(
                        "[WhoopBLE] command response: type=%@ cmd=%@ status=%@ payload=%d bytes",
                        responseHex,
                        commandHex,
                        statusHex,
                        frame.payload.count
                    )
                } else {
                    lastCommandResponse = "\(responseHex) cmd=\(commandHex)"
                    NSLog(
                        "[WhoopBLE] command response: type=%@ cmd=%@ payload=%d bytes",
                        responseHex,
                        commandHex,
                        frame.payload.count
                    )
                }
            } else {
                lastCommandResponse = "\(responseHex) (\(frame.payload.count) bytes)"
                NSLog(
                    "[WhoopBLE] command response: type=%@ payload=%d bytes",
                    responseHex,
                    frame.payload.count
                )
            }
        }
        startManagedHistoryIfEnabled()
    }
}

// MARK: - WhoopBleDataWatchdogDelegate

extension WhoopBleModule: WhoopBleDataWatchdogDelegate {
    func watchdogDidDetectSilence(
        _ watchdog: WhoopBleDataWatchdog,
        retryCount: UInt64,
        reason: WhoopBleDataWatchdogSilenceReason
    ) {
        guard connectionManager.state == .ready || connectionManager.state == .streaming else {
            watchdog.stop()
            return
        }
        guard connectionManager.cmdCharacteristic != nil else {
            watchdog.stop()
            return
        }
        switch reason {
        case .noData:
            sendActivationCommands(includeImu: connectionManager.state == .streaming)
        case .imuOnly:
            // Motion recovery is only valid while the current intent is streaming.
            guard connectionManager.state == .streaming else { return }
            sendImuEnableCommand()
        }
    }
}
