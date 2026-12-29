import ExpoModulesCore

/// Expo bridge for file-template route recording. The JavaScript side
/// passes a safe file template such as `"activity/[id]"`, never a
/// concrete pathname, so route parameters and deep-link payloads
/// cannot reach Sentry through here. JavaScript phase boundaries pass
/// only a fixed allowlisted phase name and a start/end flag; anything
/// else is dropped.
public class AppHangTelemetryModule: Module {
    public func definition() -> ModuleDefinition {
        Name("AppHangTelemetry")

        Function("recordRoute") { (route: String) in
            AppHangTelemetryRuntime.recordRoute(route)
        }

        Function("recordPhase") { (phase: String, started: Bool) -> Int? in
            guard let phase = AppHangJavaScriptPhase(rawValue: phase) else { return nil }
            return AppHangTelemetryRuntime.recordPhase(phase, started: started)
        }

        Function("recordPostPhaseAnimationFrame") { (phase: String, generation: Int) in
            guard let phase = AppHangJavaScriptPhase(rawValue: phase) else { return }
            AppHangTelemetryRuntime.recordPostPhaseAnimationFrame(phase, generation: generation)
        }
    }
}
