import ExpoModulesCore

/// Expo bridge for file-template route recording. The JavaScript side
/// passes Expo Router `useSegments()` output (file templates such as
/// `["activity", "[id]"]`), never a concrete pathname, so route
/// parameters and deep-link payloads cannot reach Sentry through here.
public class AppHangTelemetryModule: Module {
    public func definition() -> ModuleDefinition {
        Name("AppHangTelemetry")

        Function("recordRoute") { (segments: [String]) in
            AppHangTelemetryRuntime.recordRoute(segments: segments)
        }
    }
}
