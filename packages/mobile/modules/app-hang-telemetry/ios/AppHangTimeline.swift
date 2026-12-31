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

/// One-shot startup/activation milestones. The raw value is the stable
/// event name; the scope-context key appends `_ms`. Only the first
/// receipt of each milestone is retained for the launch.
enum AppHangStartupMilestone: String {
    case firstMainQueueAfterLaunch = "first_main_queue_after_launch"
    case firstMainQueueAfterBecomeActive = "first_main_queue_after_become_active"
    case firstWindowBecameVisible = "first_window_became_visible"
    case firstContentDidAppear = "first_content_did_appear"

    var contextKey: String { "\(rawValue)_ms" }
}

/// One fixed launch-time responsiveness probe slot.
enum AppHangLaunchProbe: String, CaseIterable {
    case twoSeconds = "2s"
    case fourSeconds = "4s"

    var delay: DispatchTimeInterval {
        self == .twoSeconds ? .seconds(2) : .seconds(4)
    }

    var submittedContextKey: String { "launch_probe_\(rawValue)_submitted_ms" }
    var deliveredContextKey: String { "launch_probe_\(rawValue)_delivered_ms" }
    var stateContextKey: String { "launch_probe_\(rawValue)_app_state" }
}

/// Fixed UIApplication lifecycle states; no arbitrary values are retained.
enum AppHangApplicationState: String {
    case active
    case inactive
    case background
    case unknown
}

/// JavaScript startup/foreground phases reported by the JS bridge. The raw
/// value is the stable kebab-case phase name carried by the breadcrumb;
/// the scope context keys normalize dashes to underscores and append
/// `_start_ms` / `_end_ms`, keeping only the latest offset per boundary.
enum AppHangJavaScriptPhase: String {
    case javascript
    case authentication
    case splashHide = "splash-hide"
    case serviceBootstrap = "service-bootstrap"
    case foregroundFocus = "foreground-focus"

    private var contextPrefix: String {
        rawValue.replacingOccurrences(of: "-", with: "_")
    }

    var startContextKey: String { "\(contextPrefix)_start_ms" }
    var endContextKey: String { "\(contextPrefix)_end_ms" }
    var mainAfterEndContextKey: String { "\(contextPrefix)_main_after_end_ms" }
    var frameAfterEndContextKey: String { "\(contextPrefix)_frame_after_end_ms" }
    var recordsPostEndReceipts: Bool { self == .splashHide || self == .foregroundFocus }
}

enum AppHangPostPhaseReceipt: String, CaseIterable {
    case mainQueue = "main_queue"
    case animationFrame = "animation_frame"
}

private struct PhaseOffsets {
    var startMs: Int?
    var endMs: Int?
    var generation: Int?
    var mainAfterEndMs: Int?
    var frameAfterEndMs: Int?

    mutating func resetPostEndReceipts() {
        mainAfterEndMs = nil
        frameAfterEndMs = nil
    }
}

/// Foundation-only timeline for the current app launch.
///
/// Callers serialize timeline writes through one runtime queue. The runtime's
/// receipt lock also protects the synchronous JavaScript-start latch and its
/// probe-submission check; no Sentry work runs under that lock. Every update carries
/// the same per-process `launchId` and a monotonic `elapsed_ms` measured
/// from timeline creation with `ContinuousClock`, which keeps counting
/// across system sleep. The context snapshot is bounded to 32 keys: the
/// launch ID, the three most recent lifecycle timestamps after launch
/// completion, the four first-only startup milestone timestamps, the
/// current file-template route and its change time, the last
/// accessibility notification type and time, two launch probe slots, and
/// the latest start/end offsets for each JavaScript phase. Launch completion
/// is measured from the app-delegate baseline and is therefore near zero, so it is
/// carried only by its breadcrumb. The specific event is carried by
/// the breadcrumb payload, not duplicated into the context.
final class AppHangTimeline {
    let launchId: String

    private let baseline: ContinuousClock.Instant

    private var nativeMilliseconds: [String: Int] = [:]
    private var currentRoute: String?
    private var routeChangedMilliseconds: Int?
    private var lastAccessibilityNotification: String?
    private var lastAccessibilityNotificationMs: Int?
    private var phaseOffsets: [AppHangJavaScriptPhase: PhaseOffsets] = [:]
    private var probeStates: [AppHangLaunchProbe: AppHangApplicationState] = [:]
    private var javascriptStartReceived = false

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
            nativeMilliseconds[event.contextKey] = elapsed
        }

        return makeUpdate(event: event.rawValue, elapsedMilliseconds: elapsed)
    }

    /// Records the first receipt of a startup milestone. Later repeats
    /// return `nil` and leave the original offset unchanged.
    func recordStartupMilestone(
        _ milestone: AppHangStartupMilestone,
        at receipt: ContinuousClock.Instant
    ) -> AppHangTimelineUpdate? {
        guard nativeMilliseconds[milestone.contextKey] == nil else {
            return nil
        }

        let elapsed = elapsedMilliseconds(at: receipt)
        nativeMilliseconds[milestone.contextKey] = elapsed
        return makeUpdate(event: milestone.rawValue, elapsedMilliseconds: elapsed)
    }

    func receivePhase(_ phase: AppHangJavaScriptPhase, started: Bool) {
        if phase == .javascript && started {
            javascriptStartReceived = true
        }
    }

    func recordLaunchProbeSubmission(
        _ probe: AppHangLaunchProbe,
        at submission: ContinuousClock.Instant
    ) -> AppHangTimelineUpdate? {
        guard !javascriptStartReceived,
              nativeMilliseconds[probe.submittedContextKey] == nil else { return nil }

        let elapsed = elapsedMilliseconds(at: submission)
        nativeMilliseconds[probe.submittedContextKey] = elapsed
        return makeUpdate(
            event: "launch_probe_\(probe.rawValue)_submitted",
            elapsedMilliseconds: elapsed
        )
    }

    func recordLaunchProbeDelivery(
        _ probe: AppHangLaunchProbe,
        applicationState: AppHangApplicationState,
        at receipt: ContinuousClock.Instant
    ) -> AppHangTimelineUpdate? {
        guard nativeMilliseconds[probe.submittedContextKey] != nil,
              nativeMilliseconds[probe.deliveredContextKey] == nil else { return nil }

        let elapsed = elapsedMilliseconds(at: receipt)
        nativeMilliseconds[probe.deliveredContextKey] = elapsed
        probeStates[probe] = applicationState
        return makeUpdate(
            event: "launch_probe_\(probe.rawValue)_delivered",
            elapsedMilliseconds: elapsed,
            extraBreadcrumbData: ["app_state": applicationState.rawValue]
        )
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

    /// Records the latest boundary for a JavaScript phase. Phases may
    /// overlap and repeat; each start overwrites the previous start and
    /// clears any stale end, so an open interval never pairs with an
    /// earlier run's end.
    func recordPhase(
        _ phase: AppHangJavaScriptPhase,
        started: Bool,
        generation: Int? = nil,
        at receipt: ContinuousClock.Instant
    ) -> AppHangTimelineUpdate {
        let elapsed = elapsedMilliseconds(at: receipt)
        var offsets = phaseOffsets[phase] ?? PhaseOffsets()
        if started {
            offsets.startMs = elapsed
            offsets.endMs = nil
            offsets.generation = nil
            offsets.resetPostEndReceipts()
        } else {
            offsets.endMs = elapsed
            offsets.resetPostEndReceipts()
            offsets.generation = phase.recordsPostEndReceipts ? generation : nil
        }
        phaseOffsets[phase] = offsets

        return makeUpdate(
            event: started ? "javascript_phase_started" : "javascript_phase_finished",
            elapsedMilliseconds: elapsed,
            extraBreadcrumbData: ["phase": phase.rawValue]
        )
    }

    func recordPostPhaseReceipt(
        _ phase: AppHangJavaScriptPhase,
        source: AppHangPostPhaseReceipt,
        generation: Int,
        at receipt: ContinuousClock.Instant
    ) -> AppHangTimelineUpdate? {
        guard phase.recordsPostEndReceipts,
              var offsets = phaseOffsets[phase],
              offsets.generation == generation else { return nil }
        let elapsed = elapsedMilliseconds(at: receipt)
        switch source {
        case .mainQueue: offsets.mainAfterEndMs = elapsed
        case .animationFrame: offsets.frameAfterEndMs = elapsed
        }
        phaseOffsets[phase] = offsets
        return makeUpdate(
            event: "javascript_phase_post_end_\(source.rawValue)",
            elapsedMilliseconds: elapsed,
            extraBreadcrumbData: ["phase": phase.rawValue]
        )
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
        for (key, value) in nativeMilliseconds {
            context[key] = value
        }
        for (probe, state) in probeStates {
            context[probe.stateContextKey] = state.rawValue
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
        for (phase, offsets) in phaseOffsets {
            if let startMs = offsets.startMs {
                context[phase.startContextKey] = startMs
            }
            if let endMs = offsets.endMs {
                context[phase.endContextKey] = endMs
            }
            if let mainAfterEndMs = offsets.mainAfterEndMs {
                context[phase.mainAfterEndContextKey] = mainAfterEndMs
            }
            if let frameAfterEndMs = offsets.frameAfterEndMs {
                context[phase.frameAfterEndContextKey] = frameAfterEndMs
            }
        }
        return context
    }
}
