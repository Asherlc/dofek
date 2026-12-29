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

    func testJavaScriptPhaseBoundariesOverlapAndRepeatWithLatestOffsets() {
        let start = ContinuousClock().now
        let timeline = AppHangTimeline(baseline: start)

        let javascriptStarted = timeline.recordPhase(
            .javascript, started: true, at: start + .milliseconds(100))
        let authenticationStarted = timeline.recordPhase(
            .authentication, started: true, at: start + .milliseconds(200))
        let authenticationFinished = timeline.recordPhase(
            .authentication, started: false, at: start + .milliseconds(350))

        XCTAssertEqual(javascriptStarted.breadcrumbData["event"] as? String, "javascript_phase_started")
        XCTAssertEqual(javascriptStarted.breadcrumbData["phase"] as? String, "javascript")
        XCTAssertEqual(javascriptStarted.breadcrumbData["elapsed_ms"] as? Int, 100)
        XCTAssertEqual(javascriptStarted.context["javascript_start_ms"] as? Int, 100)
        XCTAssertNil(javascriptStarted.context["authentication_start_ms"])
        XCTAssertEqual(authenticationStarted.context["javascript_start_ms"] as? Int, 100)
        XCTAssertEqual(authenticationStarted.context["authentication_start_ms"] as? Int, 200)
        XCTAssertNil(authenticationStarted.context["authentication_end_ms"])
        XCTAssertEqual(authenticationFinished.breadcrumbData["event"] as? String, "javascript_phase_finished")
        XCTAssertEqual(authenticationFinished.breadcrumbData["phase"] as? String, "authentication")
        XCTAssertEqual(authenticationFinished.breadcrumbData["elapsed_ms"] as? Int, 350)
        XCTAssertEqual(authenticationFinished.context["javascript_start_ms"] as? Int, 100)
        XCTAssertNil(authenticationFinished.context["javascript_end_ms"])
        XCTAssertEqual(authenticationFinished.context["authentication_start_ms"] as? Int, 200)
        XCTAssertEqual(authenticationFinished.context["authentication_end_ms"] as? Int, 350)

        let repeatedStart = timeline.recordPhase(.authentication, started: true, at: start + .milliseconds(500))
        // A repeat start clears the stale end from the previous run.
        XCTAssertEqual(repeatedStart.context["authentication_start_ms"] as? Int, 500)
        XCTAssertNil(repeatedStart.context["authentication_end_ms"])
        let repeatedFinished = timeline.recordPhase(
            .authentication, started: false, at: start + .milliseconds(650))
        // The earlier snapshot is a value copy: later repeats must not mutate it.
        XCTAssertEqual(authenticationFinished.context["authentication_end_ms"] as? Int, 350)
        XCTAssertEqual(repeatedFinished.context["authentication_start_ms"] as? Int, 500)
        XCTAssertEqual(repeatedFinished.context["authentication_end_ms"] as? Int, 650)

        let forbiddenKeys = ["outcome", "state", "status", "result"]
        for key in forbiddenKeys {
            XCTAssertNil(authenticationFinished.breadcrumbData[key], "breadcrumb must not carry \(key)")
            XCTAssertNil(authenticationFinished.context[key], "context must not carry \(key)")
        }
    }

    func testJavaScriptPhaseEndWithoutStartRecordsOnlyLatestEnd() {
        let start = ContinuousClock().now
        let timeline = AppHangTimeline(baseline: start)

        let update = timeline.recordPhase(
            .serviceBootstrap, started: false, at: start + .milliseconds(40))

        XCTAssertEqual(update.context["service_bootstrap_end_ms"] as? Int, 40)
        XCTAssertNil(update.context["service_bootstrap_start_ms"])
    }

    func testPostPhaseReceiptsAllowBothOrdersAndRejectStaleGenerationAtTiedTime() {
        let start = ContinuousClock().now
        let timeline = AppHangTimeline(baseline: start)
        _ = timeline.recordPhase(.foregroundFocus, started: true, at: start + .seconds(5))
        let firstEnd = timeline.recordPhase(
            .foregroundFocus,
            started: false,
            generation: 2,
            at: start + .seconds(5) + .milliseconds(14)
        )
        let firstMain = timeline.recordPostPhaseReceipt(
            .foregroundFocus,
            source: .mainQueue,
            generation: 2,
            at: start + .seconds(5) + .milliseconds(15)
        )
        let firstFrame = timeline.recordPostPhaseReceipt(
            .foregroundFocus,
            source: .animationFrame,
            generation: 2,
            at: start + .seconds(5) + .milliseconds(16)
        )
        _ = timeline.recordPhase(.foregroundFocus, started: true, at: start + .seconds(7))
        let secondEnd = timeline.recordPhase(
            .foregroundFocus,
            started: false,
            generation: 4,
            at: start + .seconds(7) + .milliseconds(14)
        )
        XCTAssertNil(
            timeline.recordPostPhaseReceipt(
                .foregroundFocus,
                source: .mainQueue,
                generation: 2,
                at: start + .seconds(7) + .milliseconds(14)
            )
        )
        let secondFrame = timeline.recordPostPhaseReceipt(
            .foregroundFocus,
            source: .animationFrame,
            generation: 4,
            at: start + .seconds(7) + .milliseconds(19)
        )
        let secondMain = timeline.recordPostPhaseReceipt(
            .foregroundFocus,
            source: .mainQueue,
            generation: 4,
            at: start + .seconds(7) + .milliseconds(20)
        )

        XCTAssertNil(firstEnd.context["foreground_focus_main_after_end_ms"])
        XCTAssertEqual(secondEnd.context["foreground_focus_end_ms"] as? Int, 7_014)
        XCTAssertEqual(firstMain?.context["foreground_focus_main_after_end_ms"] as? Int, 5_015)
        XCTAssertEqual(firstFrame?.context["foreground_focus_frame_after_end_ms"] as? Int, 5_016)
        XCTAssertEqual(secondFrame?.context["foreground_focus_frame_after_end_ms"] as? Int, 7_019)
        XCTAssertEqual(secondMain?.context["foreground_focus_main_after_end_ms"] as? Int, 7_020)
        XCTAssertLessThanOrEqual(secondMain?.context.count ?? 100, 26)
        XCTAssertNil(secondMain?.context["generation"])
        XCTAssertNil(secondMain?.breadcrumbData["generation"])
        XCTAssertNil(secondFrame?.breadcrumbData["generation"])
    }

    func testSecondTimelineDoesNotMutateFirstLaunchSnapshot() {
        let start = ContinuousClock().now
        let first = AppHangTimeline(baseline: start)
        let second = AppHangTimeline(baseline: start)

        let firstSnapshot = first.recordPhase(
            .authentication, started: true, at: start + .milliseconds(10))
        _ = second.recordPhase(.authentication, started: true, at: start + .milliseconds(999))
        let lateReport = second.recordPhase(
            .foregroundFocus, started: false, at: start + .milliseconds(1_000))

        XCTAssertNotEqual(first.launchId, second.launchId)
        XCTAssertEqual(firstSnapshot.context["launch_id"] as? String, first.launchId)
        XCTAssertEqual(firstSnapshot.context["authentication_start_ms"] as? Int, 10)
        XCTAssertNil(firstSnapshot.context["authentication_end_ms"])
        XCTAssertNil(firstSnapshot.context["foreground_focus_end_ms"])
        XCTAssertEqual(lateReport.context["launch_id"] as? String, second.launchId)
        XCTAssertEqual(lateReport.context["authentication_start_ms"] as? Int, 999)
        XCTAssertEqual(lateReport.context["foreground_focus_end_ms"] as? Int, 1_000)
    }

    func testJavaScriptPhaseContextStaysBoundedToAllowlistedKeys() {
        let start = ContinuousClock().now
        let timeline = AppHangTimeline(baseline: start)
        let phases: [AppHangJavaScriptPhase] = [
            .javascript, .authentication, .splashHide, .serviceBootstrap, .foregroundFocus,
        ]
        let milestones: [AppHangStartupMilestone] = [
            .firstMainQueueAfterLaunch, .firstMainQueueAfterBecomeActive,
            .firstWindowBecameVisible, .firstContentDidAppear,
        ]
        var update = timeline.recordLifecycle(.willEnterForeground, at: start)
        _ = timeline.recordLifecycle(.didBecomeActive, at: start)
        _ = timeline.recordLifecycle(.didEnterBackground, at: start)
        _ = timeline.recordRoute("activity/[id]", at: start)
        update = timeline.recordAccessibilityNotification(.voiceOverStatusChanged, at: start)
        for milestone in milestones {
            _ = timeline.recordStartupMilestone(milestone, at: start)
        }
        seedLaunchProbes(in: timeline, at: start)

        for index in 0..<50 {
            let receipt = start + .seconds(index)
            for phase in phases {
                _ = timeline.recordPhase(phase, started: true, at: receipt)
                update = timeline.recordPhase(phase, started: false, at: receipt)
            }
            for (phase, generation) in [
                (AppHangJavaScriptPhase.splashHide, index * 2 + 1),
                (.foregroundFocus, index * 2 + 2),
            ] {
                _ = timeline.recordPhase(phase, started: true, at: receipt)
                update = timeline.recordPhase(
                    phase,
                    started: false,
                    generation: generation,
                    at: receipt
                )
                for source in AppHangPostPhaseReceipt.allCases {
                    update = timeline.recordPostPhaseReceipt(
                        phase, source: source, generation: generation, at: receipt
                    ) ?? update
                }
            }
        }

        XCTAssertEqual(Set(update.context.keys), Self.allowedKeys)
        let forbiddenKeys: Set<String> = ["outcome", "state", "status", "result"]
        XCTAssertTrue(forbiddenKeys.isDisjoint(with: Set(update.context.keys)))
        XCTAssertTrue(forbiddenKeys.isDisjoint(with: Set(update.breadcrumbData.keys)))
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

    func testStartupMilestonesAreFirstOnlyLaunchScopedAndKeepExactContext() throws {
        let start = ContinuousClock().now
        let timeline = AppHangTimeline(baseline: start)
        let cases: [(AppHangStartupMilestone, String, Int)] = [
            (.firstMainQueueAfterLaunch, "first_main_queue_after_launch_ms", 40),
            (.firstMainQueueAfterBecomeActive, "first_main_queue_after_become_active_ms", 80),
            (.firstWindowBecameVisible, "first_window_became_visible_ms", 90),
            (.firstContentDidAppear, "first_content_did_appear_ms", 110),
        ]
        _ = timeline.recordLifecycle(.willEnterForeground, at: start)
        _ = timeline.recordLifecycle(.didBecomeActive, at: start)
        _ = timeline.recordLifecycle(.didEnterBackground, at: start)
        _ = timeline.recordRoute("activity/[id]", at: start)

        for (milestone, key, elapsed) in cases {
            let update = try XCTUnwrap(
                timeline.recordStartupMilestone(milestone, at: start + .milliseconds(elapsed))
            )
            XCTAssertEqual(update.breadcrumbData["event"] as? String, milestone.rawValue)
            XCTAssertEqual(update.breadcrumbData["elapsed_ms"] as? Int, elapsed)
            XCTAssertEqual(update.breadcrumbData["launch_id"] as? String, timeline.launchId)
            XCTAssertEqual(Set(update.breadcrumbData.keys), ["launch_id", "event", "elapsed_ms"])
            XCTAssertEqual(update.context[key] as? Int, elapsed)
            XCTAssertNil(timeline.recordStartupMilestone(milestone, at: start + .seconds(9)))
        }

        let later = timeline.recordLifecycle(.didBecomeActive, at: start + .seconds(10))
        XCTAssertEqual(later.context["did_become_active_ms"] as? Int, 10_000)
        for (_, key, elapsed) in cases {
            XCTAssertEqual(later.context[key] as? Int, elapsed)
        }
        let nextLaunch = AppHangTimeline(baseline: start)
        let resetContext = nextLaunch.recordLifecycle(.didFinishLaunching, at: start).context
        XCTAssertEqual(Set(resetContext.keys), ["launch_id"])
        XCTAssertEqual(resetContext["launch_id"] as? String, nextLaunch.launchId)
        for (_, key, _) in cases {
            XCTAssertNil(resetContext[key])
        }
    }
}

extension AppHangTimelineTests {
    private static var allowedKeys: Set<String> {
        [
            "launch_id",
            "will_enter_foreground_ms", "did_become_active_ms", "did_enter_background_ms",
            "first_main_queue_after_launch_ms", "first_main_queue_after_become_active_ms",
            "first_window_became_visible_ms", "first_content_did_appear_ms",
            "launch_probe_2s_submitted_ms", "launch_probe_2s_delivered_ms", "launch_probe_2s_app_state",
            "launch_probe_4s_submitted_ms", "launch_probe_4s_delivered_ms", "launch_probe_4s_app_state",
            "current_route", "route_changed_ms",
            "last_accessibility_notification", "last_accessibility_notification_ms",
            "javascript_start_ms", "javascript_end_ms",
            "authentication_start_ms", "authentication_end_ms",
            "splash_hide_start_ms", "splash_hide_end_ms",
            "service_bootstrap_start_ms", "service_bootstrap_end_ms",
            "foreground_focus_start_ms", "foreground_focus_end_ms",
            "splash_hide_main_after_end_ms", "splash_hide_frame_after_end_ms",
            "foreground_focus_main_after_end_ms", "foreground_focus_frame_after_end_ms",
        ]
    }

    private func seedLaunchProbes(in timeline: AppHangTimeline, at start: ContinuousClock.Instant) {
        for (probe, state) in [
            (AppHangLaunchProbe.twoSeconds, AppHangApplicationState.inactive),
            (.fourSeconds, .unknown),
        ] {
            _ = timeline.recordLaunchProbeSubmission(probe, at: start)
            _ = timeline.recordLaunchProbeDelivery(probe, applicationState: state, at: start)
        }
    }

    func testLaunchProbesRecordActualOffsetsStatesAndSuppressDuplicates() throws {
        XCTAssertEqual(AppHangLaunchProbe.twoSeconds.delay, .seconds(2))
        XCTAssertEqual(AppHangLaunchProbe.fourSeconds.delay, .seconds(4))

        let start = ContinuousClock().now
        let timeline = AppHangTimeline(baseline: start)
        let submit = try XCTUnwrap(timeline.recordLaunchProbeSubmission(
            .twoSeconds, at: start + .milliseconds(2_050)
        ))
        let prompt = try XCTUnwrap(timeline.recordLaunchProbeDelivery(
            .twoSeconds, applicationState: .inactive, at: start + .milliseconds(2_060)
        ))
        XCTAssertNil(timeline.recordLaunchProbeSubmission(.twoSeconds, at: start + .seconds(3)))
        XCTAssertNil(timeline.recordLaunchProbeDelivery(
            .twoSeconds, applicationState: .active, at: start + .seconds(3)
        ))

        XCTAssertEqual(submit.breadcrumbData["event"] as? String, "launch_probe_2s_submitted")
        XCTAssertEqual(Set(submit.breadcrumbData.keys), ["launch_id", "event", "elapsed_ms"])
        XCTAssertEqual(prompt.breadcrumbData["event"] as? String, "launch_probe_2s_delivered")
        XCTAssertEqual(Set(prompt.breadcrumbData.keys), ["launch_id", "event", "elapsed_ms", "app_state"])
        XCTAssertEqual(prompt.context["launch_probe_2s_submitted_ms"] as? Int, 2_050)
        XCTAssertEqual(prompt.context["launch_probe_2s_delivered_ms"] as? Int, 2_060)
        XCTAssertEqual(prompt.context["launch_probe_2s_app_state"] as? String, "inactive")
        XCTAssertNil(prompt.context["probe_id"])
        XCTAssertNil(prompt.breadcrumbData["probe_id"])
    }

    func testLaunchProbeDelayAndJavaScriptCutoffPreserveOnlyInFlightReceipt() throws {
        let start = ContinuousClock().now
        let timeline = AppHangTimeline(baseline: start)
        _ = timeline.recordLaunchProbeSubmission(.twoSeconds, at: start + .milliseconds(2_000))
        timeline.receivePhase(.javascript, started: true)
        _ = timeline.recordPhase(.javascript, started: true, at: start + .milliseconds(2_100))
        let delayed = try XCTUnwrap(timeline.recordLaunchProbeDelivery(
            .twoSeconds, applicationState: .background, at: start + .milliseconds(5_300)
        ))
        XCTAssertEqual(delayed.context["launch_probe_2s_submitted_ms"] as? Int, 2_000)
        XCTAssertEqual(delayed.context["launch_probe_2s_delivered_ms"] as? Int, 5_300)
        XCTAssertEqual(delayed.context["launch_probe_2s_app_state"] as? String, "background")

        let lateTimeline = AppHangTimeline(baseline: start)
        lateTimeline.receivePhase(.authentication, started: true)
        lateTimeline.receivePhase(.javascript, started: false)
        XCTAssertNotNil(lateTimeline.recordLaunchProbeSubmission(.twoSeconds, at: start + .milliseconds(2_600)))
        lateTimeline.receivePhase(.javascript, started: true)
        _ = lateTimeline.recordPhase(.javascript, started: true, at: start + .milliseconds(3_000))
        lateTimeline.receivePhase(.javascript, started: false)
        _ = lateTimeline.recordPhase(.javascript, started: false, at: start + .milliseconds(3_100))
        XCTAssertNil(lateTimeline.recordLaunchProbeSubmission(.fourSeconds, at: start + .seconds(4)))
        XCTAssertNil(lateTimeline.recordLaunchProbeDelivery(
            .fourSeconds, applicationState: .active, at: start + .milliseconds(4_020)
        ))
        let current = lateTimeline.recordLifecycle(.didBecomeActive, at: start + .seconds(5))
        XCTAssertNil(current.context["launch_probe_4s_submitted_ms"])
        XCTAssertNil(current.context["launch_probe_4s_delivered_ms"])
    }

    func testLateFourSecondSubmissionCanDeliverActivelyBeforeJavaScript() throws {
        let start = ContinuousClock().now
        let timeline = AppHangTimeline(baseline: start)

        let submission = try XCTUnwrap(timeline.recordLaunchProbeSubmission(
            .fourSeconds, at: start + .milliseconds(5_500)
        ))
        let delivery = try XCTUnwrap(timeline.recordLaunchProbeDelivery(
            .fourSeconds, applicationState: .active, at: start + .milliseconds(5_510)
        ))
        _ = timeline.recordPhase(.javascript, started: true, at: start + .milliseconds(6_000))

        XCTAssertEqual(submission.breadcrumbData["elapsed_ms"] as? Int, 5_500)
        XCTAssertEqual(delivery.context["launch_probe_4s_submitted_ms"] as? Int, 5_500)
        XCTAssertEqual(delivery.context["launch_probe_4s_delivered_ms"] as? Int, 5_510)
        XCTAssertEqual(delivery.context["launch_probe_4s_app_state"] as? String, "active")
    }

    func testProbeSubmissionIsRejectedWhenJavaScriptReceiptPrecedesQueueDrain() {
        let start = ContinuousClock().now
        let timeline = AppHangTimeline(baseline: start)
        let javascriptReceipt = start + .milliseconds(3_900)
        timeline.receivePhase(.javascript, started: true)
        // The timer is first queued work; the JavaScript timeline update waits behind it.
        XCTAssertNil(
            timeline.recordLaunchProbeSubmission(.fourSeconds, at: start + .milliseconds(4_100)),
            "a probe must not submit after JavaScript start was received"
        )
        _ = timeline.recordPhase(.javascript, started: true, at: javascriptReceipt)

        let marker = timeline.recordLifecycle(.didBecomeActive, at: start + .seconds(5))
        XCTAssertEqual(marker.context["javascript_start_ms"] as? Int, 3_900)
    }
}
