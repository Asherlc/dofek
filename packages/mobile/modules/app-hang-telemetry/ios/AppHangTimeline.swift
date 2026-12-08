import Foundation

/// One recorded timeline update: the breadcrumb payload plus the bounded
/// scope-context snapshot that must be retained on the current launch.
struct AppHangTimelineUpdate {
    let breadcrumbData: [String: Any]
    let context: [String: Any]
}

/// Sparse native lifecycle events. The raw value is the stable event name;
/// the scope-context key appends `_ms` to the same value, so one mapping
/// serves both payloads.
enum AppHangLifecycleEvent: String {
    case didFinishLaunching = "did_finish_launching"
    case willEnterForeground = "will_enter_foreground"
    case didBecomeActive = "did_become_active"
    case didEnterBackground = "did_enter_background"

    var contextKey: String { "\(rawValue)_ms" }
}

/// Public UIKit accessibility status-change notifications. Only the stable
/// notification type (the raw value) is recorded; the current
/// assistive-setting value is never read here or included in any payload.
enum AppHangAccessibilityNotification: String {
    case voiceOverStatusChanged = "voice_over_status_changed"
    case switchControlStatusChanged = "switch_control_status_changed"
}

/// Foundation-only timeline for the current app launch.
///
/// Callers serialize every write (the runtime uses one serial queue), so
/// this type carries no synchronization of its own. Every update carries
/// the same per-process `launchId` and a monotonic `elapsed_ms` measured
/// from timeline creation with `ContinuousClock`, which keeps counting
/// across system sleep. The context snapshot is bounded to 8 keys: the
/// launch ID, the three most recent lifecycle timestamps after launch
/// completion, the current file-template route and its change time, and
/// the last accessibility notification type and time. Launch completion
/// is measured from the app-delegate baseline and is therefore near
/// zero, so it is carried only by its breadcrumb. The specific event is
/// carried by the breadcrumb payload, not duplicated into the context.
final class AppHangTimeline {
    let launchId: String

    private let baseline: ContinuousClock.Instant

    private var lifecycleMilliseconds: [String: Int] = [:]
    private var currentRoute: String?
    private var routeChangedMilliseconds: Int?
    private var lastAccessibilityNotification: String?
    private var lastAccessibilityNotificationMs: Int?

    init(baseline: ContinuousClock.Instant) {
        self.baseline = baseline
        self.launchId = UUID().uuidString
    }

    func recordLifecycle(
        _ event: AppHangLifecycleEvent,
        at receipt: ContinuousClock.Instant
    ) -> AppHangTimelineUpdate {
        let elapsed = elapsedMilliseconds(at: receipt)
        // The launch-completion breadcrumb retains the event, but its
        // near-zero offset from the app-delegate baseline adds no scope
        // information, so it is omitted from the context.
        if event != .didFinishLaunching {
            lifecycleMilliseconds[event.contextKey] = elapsed
        }

        return makeUpdate(event: event.rawValue, elapsedMilliseconds: elapsed)
    }

    /// Records an Expo Router file-template route. Returns `nil` for an
    /// empty route or when the route is unchanged, so duplicate route
    /// effects never emit duplicate breadcrumbs.
    func recordRoute(
        _ route: String,
        at receipt: ContinuousClock.Instant
    ) -> AppHangTimelineUpdate? {
        guard !route.isEmpty else { return nil }
        guard route != currentRoute else { return nil }

        let elapsed = elapsedMilliseconds(at: receipt)
        currentRoute = route
        routeChangedMilliseconds = elapsed

        return makeUpdate(
            event: "route_changed",
            elapsedMilliseconds: elapsed,
            extraBreadcrumbData: ["route": route]
        )
    }

    func recordAccessibilityNotification(
        _ notification: AppHangAccessibilityNotification,
        at receipt: ContinuousClock.Instant
    ) -> AppHangTimelineUpdate {
        let elapsed = elapsedMilliseconds(at: receipt)
        lastAccessibilityNotification = notification.rawValue
        lastAccessibilityNotificationMs = elapsed

        return makeUpdate(event: notification.rawValue, elapsedMilliseconds: elapsed)
    }

    private func makeUpdate(
        event: String,
        elapsedMilliseconds elapsed: Int,
        extraBreadcrumbData: [String: Any] = [:]
    ) -> AppHangTimelineUpdate {
        var breadcrumbData: [String: Any] = [
            "launch_id": launchId,
            "event": event,
            "elapsed_ms": elapsed,
        ]
        for (key, value) in extraBreadcrumbData {
            breadcrumbData[key] = value
        }

        return AppHangTimelineUpdate(
            breadcrumbData: breadcrumbData,
            context: contextSnapshot()
        )
    }

    private func elapsedMilliseconds(at receipt: ContinuousClock.Instant) -> Int {
        let duration = baseline.duration(to: receipt)
        guard duration > .zero else { return 0 }

        let components = duration.components
        return Int(components.seconds * 1_000 + components.attoseconds / 1_000_000_000_000_000)
    }

    private func contextSnapshot() -> [String: Any] {
        var context: [String: Any] = ["launch_id": launchId]
        for (key, value) in lifecycleMilliseconds {
            context[key] = value
        }
        if let currentRoute {
            context["current_route"] = currentRoute
        }
        if let routeChangedMilliseconds {
            context["route_changed_ms"] = routeChangedMilliseconds
        }
        if let lastAccessibilityNotification {
            context["last_accessibility_notification"] = lastAccessibilityNotification
        }
        if let lastAccessibilityNotificationMs {
            context["last_accessibility_notification_ms"] = lastAccessibilityNotificationMs
        }
        return context
    }
}
