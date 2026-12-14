import XCTest
import CoreBluetooth
@testable import WhoopBLE

final class WhoopBleConnectionManagerDiagnosticsTests: XCTestCase {
    func testNativeSessionCentralStatesAndEmptyRestorationAreRecorded() {
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: UserDefaults(suiteName: UUID().uuidString)!)
        let manager = WhoopBleConnectionManager(connectionDiagnostics: journal)
        for state in [CBManagerState.unknown, .resetting, .unsupported, .unauthorized, .poweredOff, .poweredOn] {
            manager.handleCentralManagerStateUpdated(state)
        }
        manager.handleRestoration([])
        let events = journal.payload["events"] as? [[String: Any]] ?? []
        XCTAssertEqual(events.first?["event"] as? String, "native_session_start")
        XCTAssertEqual(events.filter { $0["event"] as? String == "central_state" }
            .compactMap { $0["centralState"] as? String },
            ["unknown", "resetting", "unsupported", "unauthorized", "poweredOff", "poweredOn"])
        XCTAssertEqual(events.last?["event"] as? String, "restoration")
        XCTAssertEqual(events.last?["restoredPeripheralCount"] as? Int, 0)
    }

    func testTimeoutRecordsStageAndReconnectIntentBeforeCleanup() throws {
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: UserDefaults(suiteName: UUID().uuidString)!)
        let manager = WhoopBleConnectionManager(connectTimeoutSeconds: 0.01, connectionDiagnostics: journal)
        let settled = expectation(description: "timeout settled")
        manager.autoReconnect = true
        manager.setState(.subscribing)
        manager.connectCompletion = { _ in settled.fulfill() }
        manager.startHandshakeTimeout(cancelPeripheral: {})
        wait(for: [settled], timeout: 1)
        let event = try XCTUnwrap((journal.payload["events"] as? [[String: Any]])?
            .first { $0["event"] as? String == "handshake_aborted" })
        XCTAssertEqual(event["connectionState"] as? String, "subscribing")
        XCTAssertEqual(event["reason"] as? String, "TIMEOUT")
        XCTAssertEqual(event["reconnectIntent"] as? Bool, true)
        XCTAssertNil(event["errorDomain"])
        XCTAssertFalse(manager.autoReconnect)
    }

    func testDisconnectRecordsOperatingSystemErrorAndAutomaticReconnect() throws {
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: UserDefaults(suiteName: UUID().uuidString)!)
        let manager = WhoopBleConnectionManager(connectionDiagnostics: journal)
        manager.setState(.streaming)
        manager.autoReconnect = true
        var reconnects = 0
        let peripheralId = "11111111-1111-4111-8111-111111111111"
        manager.handleDisconnection(peripheralId: peripheralId, error: NSError(domain: "CBErrorDomain", code: 7,
            userInfo: [NSLocalizedDescriptionKey: "Disconnected"])) { reconnects += 1 }
        let events = journal.payload["events"] as? [[String: Any]] ?? []
        let event = try XCTUnwrap(events.first { $0["event"] as? String == "disconnected" })
        XCTAssertEqual(event["connectionState"] as? String, "streaming")
        XCTAssertEqual(event["errorCode"] as? Int, 7)
        XCTAssertEqual(event["peripheralId"] as? String, peripheralId)
        XCTAssertEqual(events.last?["event"] as? String, "connect_requested")
        XCTAssertEqual(events.last?["reason"] as? String, "automatic_reconnect")
        XCTAssertEqual(reconnects, 1)
    }

    func testHandshakeFailureRetainsBluetoothErrorMetadataBeforeCancellation() throws {
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: UserDefaults(suiteName: UUID().uuidString)!)
        let manager = WhoopBleConnectionManager(connectionDiagnostics: journal)
        manager.setState(.discoveringServices)
        manager.autoReconnect = true
        let error = NSError(domain: "CBATTErrorDomain", code: 10,
                            userInfo: [NSLocalizedDescriptionKey: "Attribute not found"])
        manager.abortHandshake(with: .serviceDiscoveryFailed(error.localizedDescription), underlyingError: error) {
            let event = (journal.payload["events"] as? [[String: Any]])?
                .last { $0["event"] as? String == "handshake_aborted" }
            XCTAssertEqual(event?["event"] as? String, "handshake_aborted")
            XCTAssertEqual(event?["reconnectIntent"] as? Bool, true)
        }
        let event = try XCTUnwrap((journal.payload["events"] as? [[String: Any]])?
            .first { $0["event"] as? String == "handshake_aborted" })
        XCTAssertEqual(event["errorDomain"] as? String, "CBATTErrorDomain")
        XCTAssertEqual(event["errorCode"] as? Int, 10)
        XCTAssertEqual(event["errorDescription"] as? String, "Attribute not found")
        XCTAssertEqual(event["reason"] as? String, "SERVICE_DISCOVERY_FAILED")
    }

    func testIntentionalDisconnectCanClearJournalAfterCleanupAndCompletion() {
        let defaults = UserDefaults(suiteName: UUID().uuidString)!
        let journal = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        let manager = WhoopBleConnectionManager(connectionDiagnostics: journal)
        manager.setState(.streaming)
        let settled = expectation(description: "disconnect settled")
        manager.disconnect {
            XCTAssertTrue((journal.payload["events"] as? [[String: Any]] ?? [])
                .contains { $0["event"] as? String == "disconnect_requested" })
            XCTAssertEqual(manager.state, .idle)
            journal.clear()
            settled.fulfill()
        }
        wait(for: [settled], timeout: 1)
        let recreated = WhoopBleConnectionDiagnostics(diagnosticDefaults: defaults)
        XCTAssertEqual((recreated.payload["events"] as? [[String: Any]])?.count, 0)
    }
}

final class WhoopBleConnectionManagerTests: XCTestCase {
    func testDisconnectOnlyClassifiesCoreBluetoothConnectionTimeouts() {
        let cases: [(String, Int, String, ConnectionState)] = [
            (CBErrorDomain, CBError.Code.connectionTimeout.rawValue, "WHOOP_BLE_CONNECTION_TIMEOUT", .discoveringServices),
            (CBErrorDomain, CBError.Code.peripheralDisconnected.rawValue, "DISCONNECTED", .discoveringServices),
            (CBATTErrorDomain, CBError.Code.connectionTimeout.rawValue, "DISCONNECTED", .discoveringServices),
            (CBErrorDomain, CBError.Code.encryptionTimedOut.rawValue, "WHOOP_BLE_CONNECTION_TIMEOUT", .connecting),
            (CBErrorDomain, CBError.Code.peripheralDisconnected.rawValue, "DISCONNECTED", .connecting),
            (CBATTErrorDomain, CBError.Code.encryptionTimedOut.rawValue, "DISCONNECTED", .connecting),
        ]
        for (domain, code, expectedRejectionCode, state) in cases {
            let manager = WhoopBleConnectionManager()
            manager.syncOnBleQueue {
                manager.setState(state)
                manager.autoReconnect = true
                var rejectionCode: String?
                manager.connectCompletion = { result in
                    if case .failure(let error) = result { rejectionCode = error.rejection.code }
                }

                var reconnects = 0
                manager.handleDisconnection(peripheralId: "strap-id", error: NSError(domain: domain, code: code)) { reconnects += 1 }

                XCTAssertEqual(rejectionCode, expectedRejectionCode, "\(domain) \(code)")
                XCTAssertEqual(reconnects, 1)
                XCTAssertEqual(manager.state, .connecting)
            }
        }
    }

    func testDisconnectStopsBackgroundRetryScanBeforeCompletion() {
        let manager = WhoopBleConnectionManager()
        let central = TestWhoopCentralManager()
        manager.centralManager = central
        let retried = expectation(description: "background retry started a scan")
        manager.retryConnection { connected in
            XCTAssertFalse(connected)
            XCTAssertTrue(central.isScanning)
            retried.fulfill()
        }
        wait(for: [retried], timeout: 1)
        let disconnected = expectation(description: "scan cancelled on disconnect")

        manager.disconnect {
            XCTAssertFalse(central.isScanning)
            XCTAssertFalse(manager.autoReconnect)
            disconnected.fulfill()
        }

        wait(for: [disconnected], timeout: 1)
    }
    func testDisconnectRunsBeforeTeardownHookBeforeCleanupInSameOperation() {
        let manager = WhoopBleConnectionManager()
        manager.setState(.streaming)
        let settled = expectation(description: "disconnect settled")
        var stateAtTeardown: ConnectionState?
        manager.disconnect(beforeTeardown: { stateAtTeardown = manager.state }, completion: {
            XCTAssertEqual(stateAtTeardown, .streaming)
            XCTAssertEqual(manager.state, .idle)
            settled.fulfill()
        })
        wait(for: [settled], timeout: 1)
    }

    func testRestoredStreamingEmitsFinalStreamingSnapshotAfterReconnect() {
        let manager = WhoopBleConnectionManager()
        manager.setState(.ready)
        var snapshots: [ConnectionState] = [manager.state]

        WhoopBleStreamRestorer.restoreIfNeeded(
            wasStreaming: true,
            startStreaming: manager.startStreaming,
            activateImu: {},
            emitDeviceState: { snapshots.append(manager.state) }
        )

        XCTAssertEqual(manager.state, .streaming)
        XCTAssertEqual(snapshots, [.ready, .streaming])
    }

    func testRepeatedReconnectFailuresRestoreStreamingAfterReadiness() {
        let manager = WhoopBleConnectionManager()
        manager.syncOnBleQueue {
            manager.setState(.ready)
            XCTAssertTrue(manager.startStreaming())
            manager.autoReconnect = true
            var reconnectCount = 0

            for _ in 0..<3 {
                manager.handleDisconnection(
                    peripheralId: "strap-id",
                    error: NSError(domain: "CBErrorDomain", code: 6)
                ) {
                    reconnectCount += 1
                }
                XCTAssertEqual(manager.state, .connecting)
            }

            XCTAssertEqual(reconnectCount, 3)
            XCTAssertEqual(completeNotificationReadiness(for: manager), 1)
            XCTAssertEqual(manager.state, .streaming)
        }
    }

    func testStopDuringReconnectPreventsStreamingAfterReadiness() {
        let manager = WhoopBleConnectionManager()
        manager.syncOnBleQueue {
            manager.setState(.ready)
            XCTAssertTrue(manager.startStreaming())
            manager.autoReconnect = true
            manager.handleDisconnection(peripheralId: "strap-id", error: nil) {}
            XCTAssertEqual(manager.state, .connecting)
            XCTAssertNil(manager.cmdCharacteristic)

            manager.stopStreaming()

            XCTAssertEqual(manager.state, .connecting)
            XCTAssertEqual(completeNotificationReadiness(for: manager), 0)
            XCTAssertEqual(manager.state, .ready)
        }
    }

    func testDisconnectDuringReconnectPreventsStreamingAfterLaterReadiness() {
        let manager = WhoopBleConnectionManager()
        manager.syncOnBleQueue {
            manager.setState(.ready)
            XCTAssertTrue(manager.startStreaming())
            manager.autoReconnect = true
            manager.handleDisconnection(peripheralId: "strap-id", error: nil) {}
            XCTAssertEqual(manager.state, .connecting)
        }
        let disconnected = expectation(description: "intentional disconnect completed")

        manager.disconnect {
            XCTAssertEqual(manager.state, .idle)
            XCTAssertFalse(manager.autoReconnect)
            manager.setState(.connecting)
            XCTAssertEqual(self.completeNotificationReadiness(for: manager), 0)
            XCTAssertEqual(manager.state, .ready)
            disconnected.fulfill()
        }

        wait(for: [disconnected], timeout: 1)
    }

    func testSyncOnBleQueueRunsInlineWhenAlreadyOnBleQueue() {
        let manager = WhoopBleConnectionManager()
        let expectation = expectation(description: "ble queue work finished")

        manager.bleQueue.async {
            let value = manager.syncOnBleQueue {
                "executed"
            }

            XCTAssertEqual(value, "executed")
            expectation.fulfill()
        }

        waitForExpectations(timeout: 1)
    }

    func testNotificationSubscriptionFailureCancelsCleansUpAndSettlesConnect() {
        let manager = WhoopBleConnectionManager()
        var results: [Result<Bool, WhoopBleConnectionError>] = []
        var cancellationCount = 0
        manager.connectCompletion = { results.append($0) }
        manager.autoReconnect = true
        manager.setState(.subscribing)

        let previouslyStreaming = manager.settleNotificationSubscriptionUpdate(
            .failed,
            failureDetail: "DATA_FROM_STRAP rejected notifications"
        ) {
            cancellationCount += 1
        }
        _ = manager.settleNotificationSubscriptionUpdate(
            .ready,
            failureDetail: "late success"
        ) {
            cancellationCount += 1
        }

        XCTAssertNil(previouslyStreaming)
        XCTAssertEqual(cancellationCount, 1)
        XCTAssertFalse(manager.autoReconnect)
        XCTAssertEqual(manager.state, .idle)
        XCTAssertEqual(results.count, 1)
        guard case .failure(.notificationSubscriptionFailed(let message)) = results.first else {
            return XCTFail("Expected a typed notification-subscription failure")
        }
        XCTAssertEqual(message, "DATA_FROM_STRAP rejected notifications")
    }

    func testConfirmedSubscriptionsSettleConnectAndRestoreStreamingIntent() {
        let manager = WhoopBleConnectionManager()
        var results: [Result<Bool, WhoopBleConnectionError>] = []
        var cancellationCount = 0
        manager.connectCompletion = { results.append($0) }
        manager.wasStreaming = true
        manager.setState(.subscribing)

        let previouslyStreaming = manager.settleNotificationSubscriptionUpdate(
            .ready,
            failureDetail: "unused"
        ) {
            cancellationCount += 1
        }

        XCTAssertEqual(previouslyStreaming, true)
        XCTAssertEqual(cancellationCount, 0)
        XCTAssertFalse(manager.wasStreaming)
        XCTAssertEqual(manager.state, .ready)
        XCTAssertEqual(results.count, 1)
        guard case .success(true) = results.first else {
            return XCTFail("Expected confirmed subscriptions to complete the connection")
        }
    }

    func testPendingSubscriptionsDoNotSettleConnectOrAllowStreamingCommands() {
        let manager = WhoopBleConnectionManager()
        var results: [Result<Bool, WhoopBleConnectionError>] = []
        manager.connectCompletion = { results.append($0) }
        manager.setState(.subscribing)

        let ignoredResult = manager.settleNotificationSubscriptionUpdate(
            .ignored,
            failureDetail: "unused",
            cancelPeripheral: {
                XCTFail("Ignored subscriptions must not cancel the peripheral")
            }
        )
        let previouslyStreaming = manager.settleNotificationSubscriptionUpdate(
            .waiting,
            failureDetail: "unused",
            cancelPeripheral: {
                XCTFail("Waiting subscriptions must not cancel the peripheral")
            }
        )

        XCTAssertNil(ignoredResult)
        XCTAssertNil(previouslyStreaming)
        XCTAssertFalse(manager.startStreaming())
        XCTAssertEqual(manager.state, .subscribing)
        XCTAssertTrue(results.isEmpty)
    }

    func testConfirmedSubscriptionsPublishConnectedWithoutAnExpoDelegate() {
        let manager = WhoopBleConnectionManager()
        manager.setState(.subscribing)
        let delivery = connectionEventExpectation(state: "connected")

        _ = manager.settleNotificationSubscriptionUpdate(
            .ready,
            failureDetail: "unused",
            cancelPeripheral: { XCTFail("Successful subscriptions must not cancel the peripheral") }
        )

        wait(for: [delivery], timeout: 1)
        XCTAssertEqual(manager.state, .ready)
    }

    func testRestoredSubscriptionsPublishConnectedBeforeStreamingResumes() {
        let manager = WhoopBleConnectionManager()
        manager.setState(.subscribing)
        manager.wasStreaming = true
        let delivery = connectionEventExpectation(state: "connected")

        let previouslyStreaming = manager.settleNotificationSubscriptionUpdate(
            .ready,
            failureDetail: "unused",
            cancelPeripheral: { XCTFail("Restored subscriptions must not cancel the peripheral") }
        )

        wait(for: [delivery], timeout: 1)
        XCTAssertEqual(previouslyStreaming, true)
        XCTAssertEqual(manager.state, .ready)
    }

    func testIntentionalDisconnectPublishesAfterNativeCleanup() {
        let manager = WhoopBleConnectionManager()
        manager.setState(.streaming)
        manager.autoReconnect = true
        let delivery = connectionEventExpectation(state: "intentionallyDisconnected") { [weak manager] in
            XCTAssertEqual(manager?.state, .idle)
            XCTAssertEqual(manager?.autoReconnect, false)
        }

        manager.disconnect()

        wait(for: [delivery], timeout: 1)
    }

    func testUnexpectedDisconnectPublishesBeforeAutomaticReconnect() {
        let manager = WhoopBleConnectionManager()
        manager.setState(.streaming)
        manager.autoReconnect = true
        var didReconnect = false
        let delivery = connectionEventExpectation(state: "disconnected") { [weak manager] in
            XCTAssertEqual(manager?.state, .idle)
            XCTAssertFalse(didReconnect)
        }

        manager.handleDisconnection(peripheralId: "strap-id", error: nil) {
            didReconnect = true
        }

        wait(for: [delivery], timeout: 1)
        XCTAssertTrue(didReconnect)
        XCTAssertEqual(manager.state, .connecting)
        XCTAssertTrue(manager.wasStreaming)
    }

    func testActivitySnapshotIncludesOnlyNativeConnectionsThatAreCollecting() {
        let manager = WhoopBleConnectionManager()
        let cases: [(ConnectionState, [String])] = [
            (.idle, []),
            (.scanning, []),
            (.connecting, []),
            (.discoveringServices, []),
            (.subscribing, []),
            (.ready, ["whoop"]),
            (.streaming, ["whoop"]),
        ]

        for (state, expectedCollectors) in cases {
            manager.setState(state)
            let collectors = NSMutableSet()

            manager.syncOnBleQueue {
                NotificationCenter.default.post(
                    name: Notification.Name("Dofek.collectionActivityRequested"),
                    object: collectors
                )
            }

            XCTAssertEqual(collectors, NSSet(array: expectedCollectors), "state: \(state)")
        }
    }

    func testActivitySnapshotReflectsNativeDisconnect() {
        let manager = WhoopBleConnectionManager()
        manager.setState(.ready)
        let disconnected = expectation(description: "native disconnect completed")

        manager.disconnect {
            disconnected.fulfill()
        }
        wait(for: [disconnected], timeout: 1)

        let collectors = NSMutableSet()
        NotificationCenter.default.post(
            name: Notification.Name("Dofek.collectionActivityRequested"),
            object: collectors
        )

        XCTAssertFalse(collectors.contains("whoop"))
    }

    func testCollectionActivityObserverDoesNotRetainTheManager() {
        weak var retainedManager: WhoopBleConnectionManager?

        do {
            let manager = WhoopBleConnectionManager()
            manager.setState(.ready)
            retainedManager = manager
        }

        XCTAssertNil(retainedManager)
    }

    private func completeNotificationReadiness(for manager: WhoopBleConnectionManager) -> Int {
        manager.setState(.discoveringServices)
        manager.setState(.subscribing)
        let previouslyStreaming = manager.settleNotificationSubscriptionUpdate(
            .ready,
            failureDetail: "unused",
            cancelPeripheral: { XCTFail("Successful subscriptions must not cancel the peripheral") }
        )
        XCTAssertNotNil(previouslyStreaming)
        var imuActivationCount = 0
        WhoopBleStreamRestorer.restoreIfNeeded(
            wasStreaming: previouslyStreaming ?? false,
            startStreaming: manager.startStreaming,
            activateImu: { imuActivationCount += 1 },
            emitDeviceState: {}
        )
        return imuActivationCount
    }

    private func connectionEventExpectation(
        state: String,
        onDelivery: @escaping () -> Void = {}
    ) -> XCTestExpectation {
        expectation(
            forNotification: Notification.Name("WhoopBle.connectionStateChanged"),
            object: nil
        ) { notification in
            guard notification.userInfo?["state"] as? String == state else { return false }
            onDelivery()
            return true
        }
    }
}
