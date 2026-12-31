import Foundation
import RNSentry
import Sentry
import UIKit

/// Serializes timeline recording and Sentry writes for hang diagnostics.
///
/// Excluded from the standalone SwiftPM target because it depends on the
/// Expo/RNSentry runtime. Writes reuse the Sentry SDK that the app-delegate
/// plugin already started: one `app_hang` breadcrumb plus a bounded
/// `app_hang_timeline` scope context, set per key so JavaScript
/// initialization never resets it. The timeline exists only in this
/// process, so a MetricKit report captured by an earlier (terminated)
/// process omits the context; Sentry's same-process capture contract is
/// what lets a later same-process report carry it.
///
/// Receipt instants are taken with `ContinuousClock` synchronously by the
/// caller. One short lock covers taking the instant and enqueueing the
/// single FIFO write, so queue order matches receipt order even when
/// callers arrive from different threads; every Sentry write happens on
/// the serial queue, outside the lock.
enum AppHangTelemetryRuntime {
    static let contextKey = "app_hang_timeline"
    private static let breadcrumbCategory = "app_hang"

    private static let clock = ContinuousClock()
    private static let timeline = AppHangTimeline(baseline: clock.now)
    private static let queue = DispatchQueue(
        label: "app.dofek.app-hang-telemetry",
        qos: .utility
    )
    private static let receiptLock = NSLock()
    private static var phaseGeneration = 0
    private static let launchMainQueueCallback: Void = {
        DispatchQueue.main.async {
            recordStartupMilestone(.firstMainQueueAfterLaunch)
        }
    }()
    private static let becomeActiveMainQueueCallback: Void = {
        DispatchQueue.main.async {
            recordStartupMilestone(.firstMainQueueAfterBecomeActive)
        }
    }()
    private static let launchProbeCallbacks: Void = {
        for probe in AppHangLaunchProbe.allCases {
            queue.asyncAfter(deadline: .now() + probe.delay) {
                let update: AppHangTimelineUpdate? = receiptLock.withLock {
                    guard let update = timeline.recordLaunchProbeSubmission(probe, at: clock.now) else {
                        return nil
                    }
                    DispatchQueue.main.async {
                        let applicationState = appHangApplicationState(UIApplication.shared.applicationState)
                        enqueue { receipt in
                            timeline.recordLaunchProbeDelivery(
                                probe, applicationState: applicationState, at: receipt
                            )
                        }
                    }
                    return update
                }
                guard let update else {
                    return
                }
                write(update)
            }
        }
    }()
    private static let firstWindowReceipt: Void = recordStartupMilestone(.firstWindowBecameVisible)
    private static let firstContentReceipt: Void = recordStartupMilestone(.firstContentDidAppear)
    private static let accessibilityObservers: [NSObjectProtocol] = {
        let voiceOverObserver = NotificationCenter.default.addObserver(
            forName: UIAccessibility.voiceOverStatusDidChangeNotification,
            object: nil,
            queue: nil
        ) { _ in
            recordAccessibilityNotification(.voiceOverStatusChanged)
        }
        let switchControlObserver = NotificationCenter.default.addObserver(
            forName: UIAccessibility.switchControlStatusDidChangeNotification,
            object: nil,
            queue: nil
        ) { _ in
            recordAccessibilityNotification(.switchControlStatusChanged)
        }
        return [voiceOverObserver, switchControlObserver]
    }()
    // Observe public notifications from subscriber start. Closures ignore
    // the notification object and userInfo so no window, view, or payload
    // value is read.
    private static let startupObservers: [NSObjectProtocol] = {
        let windowObserver = NotificationCenter.default.addObserver(
            forName: UIWindow.didBecomeVisibleNotification,
            object: nil,
            queue: nil
        ) { _ in _ = firstWindowReceipt }
        let contentObserver = NotificationCenter.default.addObserver(
            forName: Notification.Name("RCTContentDidAppearNotification"),
            object: nil,
            queue: nil
        ) { _ in _ = firstContentReceipt }
        return [windowObserver, contentObserver]
    }()

    static func start() {
        // Anchor elapsed time during launch, before observers can deliver events.
        _ = timeline
        _ = accessibilityObservers
        _ = startupObservers
        _ = launchMainQueueCallback
        _ = launchProbeCallbacks
    }

    static func recordLifecycle(_ event: AppHangLifecycleEvent) {
        enqueue { receipt in
            timeline.recordLifecycle(event, at: receipt)
        }
        if event == .didBecomeActive {
            _ = becomeActiveMainQueueCallback
        }
    }

    static func recordRoute(_ route: String) {
        enqueue { receipt in
            timeline.recordRoute(route, at: receipt)
        }
    }

    static func recordPhase(_ phase: AppHangJavaScriptPhase, started: Bool) -> Int? {
        receiptLock.lock()
        timeline.receivePhase(phase, started: started)
        phaseGeneration += 1
        let generation = phaseGeneration
        let receipt = clock.now
        queue.async {
            let update = timeline.recordPhase(
                phase,
                started: started,
                generation: started ? nil : generation,
                at: receipt
            )
            write(update)
        }
        receiptLock.unlock()

        guard !started, phase.recordsPostEndReceipts else { return nil }
        DispatchQueue.main.async {
            recordPostPhaseReceipt(phase, source: .mainQueue, generation: generation)
        }
        return generation
    }

    static func recordPostPhaseAnimationFrame(_ phase: AppHangJavaScriptPhase, generation: Int) {
        recordPostPhaseReceipt(phase, source: .animationFrame, generation: generation)
    }

    private static func recordPostPhaseReceipt(
        _ phase: AppHangJavaScriptPhase,
        source: AppHangPostPhaseReceipt,
        generation: Int
    ) {
        enqueue { receipt in
            timeline.recordPostPhaseReceipt(phase, source: source, generation: generation, at: receipt)
        }
    }

    private static func recordAccessibilityNotification(
        _ notification: AppHangAccessibilityNotification
    ) {
        enqueue { receipt in
            timeline.recordAccessibilityNotification(notification, at: receipt)
        }
    }

    private static func recordStartupMilestone(_ milestone: AppHangStartupMilestone) {
        enqueue { receipt in
            timeline.recordStartupMilestone(milestone, at: receipt)
        }
    }

    private static func appHangApplicationState(_ state: UIApplication.State) -> AppHangApplicationState {
        switch state {
        case .active: .active
        case .inactive: .inactive
        case .background: .background
        @unknown default: .unknown
        }
    }

    /// Takes the receipt instant and enqueues the write under one short
    /// lock. Timeline and Sentry work run separately on the serial queue.
    private static func enqueue(
        _ record: @escaping (ContinuousClock.Instant) -> AppHangTimelineUpdate?
    ) {
        receiptLock.lock()
        let receipt = clock.now
        queue.async {
            guard let update = record(receipt) else { return }
            write(update)
        }
        receiptLock.unlock()
    }

    private static func write(_ update: AppHangTimelineUpdate) {
        // Publish the bounded context first so any event captured after
        // this point — including one racing the breadcrumb below — carries
        // the timeline snapshot.
        SentrySDK.configureScope { scope in
            scope.setContext(value: update.context, key: contextKey)
        }

        let breadcrumb = Breadcrumb(level: .info, category: breadcrumbCategory)
        breadcrumb.message = update.breadcrumbData["event"] as? String
        for (key, value) in update.breadcrumbData {
            breadcrumb.setData(value: value, key: key)
        }
        SentrySDK.addBreadcrumb(breadcrumb)
    }
}
