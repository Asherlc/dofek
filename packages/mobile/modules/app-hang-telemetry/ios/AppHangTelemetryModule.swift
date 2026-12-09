import ExpoModulesCore

/// Expo bridge for file-template route recording. The JavaScript side
/// passes a safe file template such as `"activity/[id]"`, never a
/// concrete pathname, so route parameters and deep-link payloads
/// cannot reach Sentry through here.
public class AppHangTelemetryModule: Module {
    public func definition() -> ModuleDefinition {
        Name("AppHangTelemetry")

        Function("recordRoute") { (route: String) in
            AppHangTelemetryRuntime.recordRoute(route)
        }
    }
}
