import ExpoModulesCore
import UIKit

/// Records sparse native lifecycle timing for iOS hang diagnostics.
///
/// On physical devices, the native Sentry SDK has already started at the
/// top of the Swift AppDelegate (see the `with-whoop-cleanup-logging`
/// plugin; simulator builds compile that initialization out), before
/// `super` runs, so breadcrumbs and the bounded scope context written
/// here attach to the same SDK instance MetricKit events use. This
/// observer is passive: Expo's subscriber manager ignores the
/// `didFinishLaunchingWithOptions` result, and nothing here alters
/// launch behavior.
public class AppHangTelemetryAppDelegateSubscriber: ExpoAppDelegateSubscriber {

    public func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        AppHangTelemetryRuntime.start()
        AppHangTelemetryRuntime.recordLifecycle(.didFinishLaunching)
        return true
    }

    public func applicationWillEnterForeground(_ application: UIApplication) {
        AppHangTelemetryRuntime.recordLifecycle(.willEnterForeground)
    }

    public func applicationDidBecomeActive(_ application: UIApplication) {
        AppHangTelemetryRuntime.recordLifecycle(.didBecomeActive)
    }

    public func applicationDidEnterBackground(_ application: UIApplication) {
        AppHangTelemetryRuntime.recordLifecycle(.didEnterBackground)
    }
}
