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

    static func start() {
        // Anchor elapsed time during launch, before observers can deliver events.
        _ = timeline
        _ = accessibilityObservers
    }

    static func recordLifecycle(_ event: AppHangLifecycleEvent) {
        enqueue { receipt in
            timeline.recordLifecycle(event, at: receipt)
        }
    }

    static func recordRoute(_ route: String) {
        enqueue { receipt in
            timeline.recordRoute(route, at: receipt)
        }
    }

    static func recordPhase(_ phase: AppHangJavaScriptPhase, started: Bool) {
        enqueue { receipt in
            timeline.recordPhase(phase, started: started, at: receipt)
        }
    }

    private static func recordAccessibilityNotification(
        _ notification: AppHangAccessibilityNotification
    ) {
        enqueue { receipt in
            timeline.recordAccessibilityNotification(notification, at: receipt)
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
