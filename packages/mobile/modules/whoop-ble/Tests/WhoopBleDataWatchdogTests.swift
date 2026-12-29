import XCTest
@testable import WhoopBLE

final class WhoopBleDataWatchdogTests: XCTestCase {

    private var watchdog: WhoopBleDataWatchdog!
    private var delegateHandler: MockWatchdogDelegate!
    private var queue: DispatchQueue!

    override func setUp() {
        super.setUp()
        queue = DispatchQueue(label: "test.watchdog")
        watchdog = WhoopBleDataWatchdog(queue: queue, timeoutSeconds: 0.3)
        delegateHandler = MockWatchdogDelegate()
        watchdog.delegate = delegateHandler
    }

    override func tearDown() {
        watchdog.stop()
        watchdog = nil
        delegateHandler = nil
        queue = nil
        super.tearDown()
    }

    func testDetectsSilenceAfterTimeout() {
        let expectation = expectation(description: "watchdog fires")
        delegateHandler.onSilence = { _, _, _ in
            expectation.fulfill()
        }

        queue.async { self.watchdog.start() }
        waitForExpectations(timeout: 2)

        XCTAssertEqual(watchdog.retryCount, 1)
    }

    func testRecordDataReceivedResetsTimer() throws {
        let watchdog = try XCTUnwrap(watchdog)
        let queue = try XCTUnwrap(queue)
        let silenceExpectation = expectation(description: "silence after the latest heartbeat")
        var lastHeartbeatAt = CFAbsoluteTimeGetCurrent()
        let heartbeat = DispatchWorkItem {
            lastHeartbeatAt = CFAbsoluteTimeGetCurrent()
            watchdog.recordDataReceived()
        }
        delegateHandler.onSilence = { watchdog, _, _ in
            watchdog.stop()
            heartbeat.cancel()
            XCTAssertGreaterThanOrEqual(CFAbsoluteTimeGetCurrent() - lastHeartbeatAt, 0.3)
            silenceExpectation.fulfill()
        }

        queue.async {
            watchdog.start()
            queue.asyncAfter(deadline: .now() + 0.1, execute: heartbeat)
        }

        // Observe the actual silence deadline, even when the test waiter resumes late.
        waitForExpectations(timeout: 2)
    }

    func testStopPreventsCallback() {
        let expectation = expectation(description: "watchdog should not fire")
        expectation.isInverted = true
        delegateHandler.onSilence = { _, _, _ in
            expectation.fulfill()
        }

        queue.async {
            self.watchdog.start()
            self.watchdog.stop()
        }

        waitForExpectations(timeout: 0.6)
        XCTAssertEqual(watchdog.retryCount, 0)
    }

    func testRetryCountIncrements() {
        let expectation = expectation(description: "watchdog fires twice")
        expectation.expectedFulfillmentCount = 2
        delegateHandler.onSilence = { _, _, _ in
            expectation.fulfill()
        }

        queue.async { self.watchdog.start() }
        waitForExpectations(timeout: 2)

        XCTAssertEqual(watchdog.retryCount, 2)
    }

    func testRetryCountPassedToDelegate() {
        var receivedCounts: [UInt64] = []
        let expectation = expectation(description: "watchdog fires twice")
        expectation.expectedFulfillmentCount = 2
        delegateHandler.onSilence = { _, count, _ in
            receivedCounts.append(count)
            expectation.fulfill()
        }

        queue.async { self.watchdog.start() }
        waitForExpectations(timeout: 2)

        XCTAssertEqual(receivedCounts, [1, 2])
    }

    func testStartResetsTimestamp() {
        // Start, let it fire once, stop, start again — retry count continues
        let firstFire = expectation(description: "first fire")
        delegateHandler.onSilence = { _, _, _ in
            firstFire.fulfill()
        }

        queue.async { self.watchdog.start() }
        waitForExpectations(timeout: 1)

        queue.sync { self.watchdog.stop() }

        let secondFire = expectation(description: "second fire")
        delegateHandler.onSilence = { _, _, _ in
            secondFire.fulfill()
        }

        queue.async { self.watchdog.start() }
        waitForExpectations(timeout: 1)

        XCTAssertEqual(watchdog.retryCount, 2)
    }

    // MARK: - Motion-only silence (deterministic clock)

    func testMotionOnlySilenceTriggersImuRecoveryWhileGenericDataContinues() {
        queue.sync {
            var current: CFAbsoluteTime = 1_000
            let watchdog = WhoopBleDataWatchdog(queue: queue, now: { current })
            let reasons = ReasonRecorder()
            watchdog.delegate = reasons
            defer { watchdog.stop() }

            watchdog.start()
            watchdog.setImuExpected(true)

            // Generic notifications keep arriving well inside the generic deadline,
            // but no live IMU packet arrives.
            for _ in 0..<14 {
                current += 1
                watchdog.recordDataReceived()
            }
            XCTAssertTrue(reasons.values.isEmpty)

            // The IMU grace expires even though generic notification health is fresh.
            current += 2
            watchdog.checkNow()

            XCTAssertEqual(reasons.values, [.imuOnly])
        }
    }

    func testLiveImuSampleRefreshesImuGrace() {
        queue.sync {
            var current: CFAbsoluteTime = 1_000
            let watchdog = WhoopBleDataWatchdog(queue: queue, now: { current })
            let reasons = ReasonRecorder()
            watchdog.delegate = reasons
            defer { watchdog.stop() }

            watchdog.start()
            watchdog.setImuExpected(true)

            current += 10
            watchdog.recordImuReceived()

            for _ in 0..<13 {
                current += 1
                watchdog.recordDataReceived()
            }
            watchdog.checkNow()
            XCTAssertTrue(reasons.values.isEmpty, "A recent live IMU sample must keep the motion grace open")

            current += 3
            watchdog.checkNow()
            XCTAssertEqual(reasons.values, [.imuOnly])
        }
    }

    func testFullSilenceTakesPrecedenceOverMotionOnly() {
        queue.sync {
            var current: CFAbsoluteTime = 1_000
            let watchdog = WhoopBleDataWatchdog(queue: queue, now: { current })
            let reasons = ReasonRecorder()
            watchdog.delegate = reasons
            defer { watchdog.stop() }

            watchdog.start()
            watchdog.setImuExpected(true)

            current += 20
            watchdog.checkNow()

            XCTAssertEqual(reasons.values, [.noData])
            XCTAssertEqual(watchdog.retryCount, 1)
        }
    }

    func testRestartAfterStopDoesNotLeakOldMotionExpectation() {
        queue.sync {
            var current: CFAbsoluteTime = 1_000
            let watchdog = WhoopBleDataWatchdog(queue: queue, now: { current })
            let reasons = ReasonRecorder()
            watchdog.delegate = reasons
            defer { watchdog.stop() }

            // Start, request IMU, then stop
            watchdog.start()
            watchdog.setImuExpected(true)
            watchdog.stop()

            // Advance time enough to make the old motion expectation stale (20s > 15s timeout)
            current += 20

            // Start again — IMU is no longer expected
            watchdog.start()

            // Feed a generic notification well inside the generic deadline
            current += 5
            watchdog.recordDataReceived()
            watchdog.checkNow()

            // Motion-only recovery must not fire — the old IMU expectation was cleared by stop
            XCTAssertTrue(reasons.values.isEmpty, "Old motion expectation must not leak across stop/start")

            // Advance past the generic timeout to ensure only noData could fire
            current += 20
            watchdog.checkNow()

            XCTAssertEqual(reasons.values, [.noData])
        }
    }

    func testStoppingImuKeepsNotificationRecoveryActive() {
        queue.sync {
            var current: CFAbsoluteTime = 1_000
            let watchdog = WhoopBleDataWatchdog(queue: queue, now: { current })
            let reasons = ReasonRecorder()
            watchdog.delegate = reasons
            defer { watchdog.stop() }

            watchdog.start()
            watchdog.setImuExpected(true)
            watchdog.setImuExpected(false)

            current += 20
            watchdog.recordDataReceived()
            watchdog.checkNow()
            XCTAssertTrue(reasons.values.isEmpty)

            current += 20
            watchdog.checkNow()
            XCTAssertEqual(reasons.values, [.noData])
        }
    }
}

// MARK: - Mocks

private final class ReasonRecorder: WhoopBleDataWatchdogDelegate {
    private(set) var values: [WhoopBleDataWatchdogSilenceReason] = []

    func watchdogDidDetectSilence(
        _: WhoopBleDataWatchdog,
        retryCount _: UInt64,
        reason: WhoopBleDataWatchdogSilenceReason
    ) {
        values.append(reason)
    }
}

private final class MockWatchdogDelegate: WhoopBleDataWatchdogDelegate {
    var onSilence: ((WhoopBleDataWatchdog, UInt64, WhoopBleDataWatchdogSilenceReason) -> Void)?

    func watchdogDidDetectSilence(
        _ watchdog: WhoopBleDataWatchdog,
        retryCount: UInt64,
        reason: WhoopBleDataWatchdogSilenceReason
    ) {
        onSilence?(watchdog, retryCount, reason)
    }
}
