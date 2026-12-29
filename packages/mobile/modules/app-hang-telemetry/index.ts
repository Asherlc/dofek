import { requireNativeModule } from "expo";
import { Platform } from "react-native";
import { captureException } from "../../lib/telemetry";

const APP_HANG_PHASES = [
  "javascript",
  "authentication",
  "splash-hide",
  "service-bootstrap",
  "foreground-focus",
] as const;

type AppHangPhase = (typeof APP_HANG_PHASES)[number];

interface AppHangTelemetryNativeModule {
  recordRoute(routeTemplate: string): void;
  recordPhase(phase: AppHangPhase, started: boolean): number | null;
  recordPostPhaseAnimationFrame(phase: AppHangPhase, generation: number): void;
}

// Runtime phase values are validated against the fixed allowlist above
// before forwarding, so arbitrary values are dropped without being
// reflected in native calls or error reports.
const PHASE_ALLOWLIST: ReadonlySet<string> = new Set(APP_HANG_PHASES);

// `undefined` means resolution has not been attempted, `null` means it
// failed for this JS runtime, and a value means the module is resolved.
let nativeModule: AppHangTelemetryNativeModule | null | undefined;

function resolveNativeModule(): AppHangTelemetryNativeModule | null {
  if (nativeModule === undefined) {
    nativeModule = null;
    nativeModule = requireNativeModule<AppHangTelemetryNativeModule>("AppHangTelemetry");
  }
  return nativeModule;
}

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
    resolveNativeModule()?.recordRoute(routeTemplate);
  } catch (error: unknown) {
    captureException(error, { source: "app-hang-telemetry-route", route: routeTemplate });
  }
}

/**
 * Forward one JavaScript phase boundary to the native hang-timeline
 * recorder. Only fixed allowlisted phase names are forwarded; any other
 * runtime value is silently dropped. iOS only. A failed native lookup is
 * memoized per JS runtime and reported once. Native failures are reported
 * with a fixed message and source only, so an arbitrary native error
 * message or the phase value never reaches Sentry through here.
 */
export function recordHangTelemetryPhase(phase: AppHangPhase, boundary: "start" | "end"): void {
  if (Platform.OS !== "ios") {
    return;
  }
  if (!PHASE_ALLOWLIST.has(phase)) {
    return;
  }
  try {
    const generation = resolveNativeModule()?.recordPhase(phase, boundary === "start");
    if (
      boundary === "end" &&
      generation != null &&
      (phase === "splash-hide" || phase === "foreground-focus")
    ) {
      try {
        requestAnimationFrame(() => {
          try {
            resolveNativeModule()?.recordPostPhaseAnimationFrame(phase, generation);
          } catch {
            captureException(new Error("App hang telemetry frame recording failed"), {
              source: "app-hang-telemetry-frame",
            });
          }
        });
      } catch {
        captureException(new Error("App hang telemetry frame scheduling failed"), {
          source: "app-hang-telemetry-frame",
        });
      }
    }
  } catch {
    captureException(new Error("App hang telemetry phase recording failed"), {
      source: "app-hang-telemetry-phase",
    });
  }
}
