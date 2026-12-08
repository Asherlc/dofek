import { requireNativeModule } from "expo";
import { Platform } from "react-native";
import { captureException } from "../../lib/telemetry";

interface AppHangTelemetryNativeModule {
  recordRoute(segments: readonly string[]): void;
}

let nativeModule: AppHangTelemetryNativeModule | null = null;

/**
 * Forward Expo Router file segments to the native hang-timeline recorder.
 *
 * `segments` must come from `useSegments()` so only file templates reach
 * telemetry — route parameters are never expanded into a pathname. iOS
 * only; a no-op on other platforms. The native module is resolved lazily
 * inside the iOS guard so importing this file off iOS never touches the
 * native bridge. The native side suppresses duplicate consecutive routes
 * and keeps a bounded current-launch context on the shared Sentry scope.
 */
export function recordHangTelemetryRoute(segments: readonly string[]): void {
  if (Platform.OS !== "ios") {
    return;
  }
  try {
    nativeModule ??= requireNativeModule<AppHangTelemetryNativeModule>("AppHangTelemetry");
    nativeModule.recordRoute(segments);
  } catch (error: unknown) {
    captureException(error, { source: "app-hang-telemetry-route" });
  }
}
