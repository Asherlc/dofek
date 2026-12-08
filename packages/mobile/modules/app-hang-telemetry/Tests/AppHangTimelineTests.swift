import XCTest
@testable import AppHangTelemetryLib

final class AppHangTimelineTests: XCTestCase {
    func testLaunchIdIsStablePerTimelineAndUniqueAcrossInstances() {
        let start = ContinuousClock().now
        let first = AppHangTimeline(baseline: start)
        let second = AppHangTimeline(baseline: start)

        XCTAssertFalse(first.launchId.isEmpty)
        XCTAssertNotEqual(first.launchId, second.launchId)

        let update = first.recordLifecycle(.didFinishLaunching, at: start)
        XCTAssertEqual(update.breadcrumbData["launch_id"] as? String, first.launchId)
        XCTAssertEqual(update.context["launch_id"] as? String, first.launchId)
    }

    func testLifecycleBreadcrumbsCarryLaunchCorrelationAndMonotonicElapsed() {
        let start = ContinuousClock().now
        let timeline = AppHangTimeline(baseline: start)

        let launch = timeline.recordLifecycle(.didFinishLaunching, at: start + .milliseconds(120))
        let foreground = timeline.recordLifecycle(.willEnterForeground, at: start + .seconds(5))
        let active = timeline.recordLifecycle(.didBecomeActive, at: start + .milliseconds(5_120))

        XCTAssertEqual(launch.breadcrumbData["event"] as? String, "did_finish_launching")
        XCTAssertEqual(launch.breadcrumbData["elapsed_ms"] as? Int, 120)
        XCTAssertEqual(foreground.breadcrumbData["event"] as? String, "will_enter_foreground")
        XCTAssertEqual(foreground.breadcrumbData["elapsed_ms"] as? Int, 5_000)
        XCTAssertEqual(active.breadcrumbData["event"] as? String, "did_become_active")
        XCTAssertEqual(active.breadcrumbData["elapsed_ms"] as? Int, 5_120)
        XCTAssertEqual(active.breadcrumbData["launch_id"] as? String, timeline.launchId)
        XCTAssertNil(active.context["did_finish_launching_ms"])
    }

    func testContextRetainsMostRecentLifecycleTimestamps() {
        let start = ContinuousClock().now
        let timeline = AppHangTimeline(baseline: start)

        _ = timeline.recordLifecycle(.didFinishLaunching, at: start + .milliseconds(100))
        _ = timeline.recordLifecycle(.willEnterForeground, at: start + .seconds(5))
        _ = timeline.recordLifecycle(.didBecomeActive, at: start + .milliseconds(5_100))
        let backgrounded = timeline.recordLifecycle(.didEnterBackground, at: start + .seconds(9))
        let resumed = timeline.recordLifecycle(.willEnterForeground, at: start + .seconds(20))

        XCTAssertEqual(backgrounded.context["did_enter_background_ms"] as? Int, 9_000)
        XCTAssertNil(resumed.context["did_finish_launching_ms"])
        XCTAssertEqual(resumed.context["will_enter_foreground_ms"] as? Int, 20_000)
        XCTAssertEqual(resumed.context["did_become_active_ms"] as? Int, 5_100)
        XCTAssertEqual(resumed.context["did_enter_background_ms"] as? Int, 9_000)
    }

    func testRouteRecordingSuppressesDuplicatesAndEmptyRoutes() {
        let start = ContinuousClock().now
        let timeline = AppHangTimeline(baseline: start)
        let firstRoute = start + .milliseconds(450)

        let route = timeline.recordRoute("activity/[id]", at: firstRoute)
        XCTAssertEqual(route?.breadcrumbData["event"] as? String, "route_changed")
        XCTAssertEqual(route?.breadcrumbData["route"] as? String, "activity/[id]")
        XCTAssertEqual(route?.breadcrumbData["elapsed_ms"] as? Int, 450)
        XCTAssertEqual(route?.context["current_route"] as? String, "activity/[id]")
        XCTAssertEqual(route?.context["route_changed_ms"] as? Int, 450)

        XCTAssertNil(timeline.recordRoute("activity/[id]", at: firstRoute))
        XCTAssertNil(timeline.recordRoute("", at: firstRoute))

        let next = timeline.recordRoute("(tabs)/index", at: start + .milliseconds(800))
        XCTAssertEqual(next?.breadcrumbData["route"] as? String, "(tabs)/index")
        XCTAssertEqual(next?.context["current_route"] as? String, "(tabs)/index")
        XCTAssertEqual(next?.context["route_changed_ms"] as? Int, 800)

        let root = timeline.recordRoute("/", at: start + .milliseconds(900))
        XCTAssertEqual(root?.breadcrumbData["route"] as? String, "/")
        XCTAssertEqual(root?.context["current_route"] as? String, "/")
    }

    func testAccessibilityNotificationRecordsTypeWithoutAnyStateValue() {
        let start = ContinuousClock().now
        let timeline = AppHangTimeline(baseline: start)

        let update = timeline.recordAccessibilityNotification(
            .voiceOverStatusChanged,
            at: start + .milliseconds(700)
        )

        XCTAssertEqual(
            update.breadcrumbData["event"] as? String,
            "voice_over_status_changed"
        )
        XCTAssertEqual(update.context["last_accessibility_notification"] as? String, "voice_over_status_changed")
        XCTAssertEqual(update.context["last_accessibility_notification_ms"] as? Int, 700)

        let stateKeys = ["state", "value", "enabled", "isVoiceOverRunning", "isSwitchControlRunning"]
        for key in stateKeys {
            XCTAssertNil(update.breadcrumbData[key], "breadcrumb must not carry \(key)")
            XCTAssertNil(update.context[key], "context must not carry \(key)")
        }
    }

    func testContextSnapshotStaysBoundedAcrossManyEvents() {
        let start = ContinuousClock().now
        let timeline = AppHangTimeline(baseline: start)

        _ = timeline.recordLifecycle(.didFinishLaunching, at: start)
        _ = timeline.recordLifecycle(.willEnterForeground, at: start)
        _ = timeline.recordLifecycle(.didBecomeActive, at: start)
        _ = timeline.recordLifecycle(.didEnterBackground, at: start)
        _ = timeline.recordRoute("activity/[id]", at: start)
        var update = timeline.recordAccessibilityNotification(.switchControlStatusChanged, at: start)
        let keysAfterFirstCycle = Set(update.context.keys)

        for index in 0..<200 {
            let receipt = start + .seconds(index)
            let route = index.isMultiple(of: 2) ? "settings" : "activity/[id]"
            _ = timeline.recordLifecycle(.willEnterForeground, at: receipt)
            _ = timeline.recordRoute(route, at: receipt)
            update = timeline.recordAccessibilityNotification(.voiceOverStatusChanged, at: receipt)
        }

        XCTAssertLessThanOrEqual(update.context.count, 8)
        XCTAssertNil(update.context["did_finish_launching_ms"])
        XCTAssertEqual(Set(update.context.keys), keysAfterFirstCycle)
        XCTAssertEqual(update.context["last_accessibility_notification"] as? String, "voice_over_status_changed")
    }

    func testReceiptBeforeBaselineIsClampedToZero() {
        let start = ContinuousClock().now
        let timeline = AppHangTimeline(baseline: start)

        let update = timeline.recordAccessibilityNotification(
            .switchControlStatusChanged,
            at: start - .milliseconds(50)
        )

        XCTAssertEqual(update.breadcrumbData["elapsed_ms"] as? Int, 0)
        XCTAssertEqual(update.context["last_accessibility_notification_ms"] as? Int, 0)
    }
}
