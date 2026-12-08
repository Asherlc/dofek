import { requireNativeModule } from "expo";
import { Platform } from "react-native";
import { captureException } from "../../lib/telemetry";

interface AppHangTelemetryNativeModule {
  recordRoute(routeTemplate: string): void;
}

// `undefined` means resolution has not been attempted, `null` means it
// failed for this JS runtime, and a value means the module is resolved.
let nativeModule: AppHangTelemetryNativeModule | null | undefined;

/**
 * Forward a safe route template to the native hang-timeline recorder.
 * Pass a file template from `useSegments()` (or `"/"` for root).
 * Never pass a concrete pathname. iOS only. The native module resolves
 * lazily after the iOS guard. A failed lookup is memoized per JS runtime
 * and reported once. Invocation failures report on each attempt.
 */
export function recordHangTelemetryRoute(routeTemplate: string): void {
  if (Platform.OS !== "ios") {
    return;
  }
  try {
    if (nativeModule === undefined) {
      nativeModule = null;
      nativeModule = requireNativeModule<AppHangTelemetryNativeModule>("AppHangTelemetry");
    }
    nativeModule?.recordRoute(routeTemplate);
  } catch (error: unknown) {
    captureException(error, { source: "app-hang-telemetry-route", route: routeTemplate });
  }
}
